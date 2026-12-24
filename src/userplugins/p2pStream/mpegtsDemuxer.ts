/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Transform, type TransformCallback } from "node:stream";

import { isH264Keyframe, isHevcKeyframe } from "./hevcFramer";
import {
    FRAME_FLAG_AUDIO,
    FRAME_FLAG_H264,
    FRAME_FLAG_KEYFRAME,
    FRAME_HEADER_BYTES,
    MAX_AUDIO_PACKET_BYTES,
    MAX_FRAME_BYTES,
} from "./protocol";

/**
 * Demuxes a live MPEG-TS stream (carrying HEVC/H.264 video + optional DVB-encapsulated Opus audio)
 * directly into atomic 13-byte framed Access Units in `objectMode`:
 *
 *   [0]      uint8    flags (bit 0 = video keyframe, bit 1 = audio packet, bit 2 = H.264 video)
 *   [1..8]   BigUInt64LE timestamp in microseconds (shared A/V PTS baseline, monotonic >= 0)
 *   [9..12]  uint32LE payload byte length
 *   [13..]   Annex-B HEVC/H.264 Access Unit OR raw Opus frame
 */
export interface FramedMediaPacket {
    data: Buffer;
    isKeyframe: boolean;
    isAudio: boolean;
}

const TS_PACKET_BYTES = 188;
const TS_SYNC_BYTE = 0x47;
const PID_PAT = 0x0000;
const STREAM_TYPE_H264 = 0x1b;
const STREAM_TYPE_HEVC = 0x24;
const STREAM_TYPE_PRIVATE_PES = 0x06;
const MAX_AUDIO_PES_BYTES = 65_536;
const PTS_WRAP_90K = 0x200000000n; // 2^33 in 90 kHz ticks

function parsePesPts90k(pes: Buffer): bigint | null {
    if (pes.length < 14 || pes[0] !== 0x00 || pes[1] !== 0x00 || pes[2] !== 0x01) {
        return null;
    }
    if ((pes[7] & 0x80) === 0 || pes[8] < 5) return null;
    const p0 = BigInt((pes[9] >> 1) & 0x07);
    const p1 = BigInt((pes[10] << 7) | (pes[11] >> 1));
    const p2 = BigInt((pes[12] << 7) | (pes[13] >> 1));
    return (p0 << 30n) | (p1 << 15n) | p2;
}

/**
 * Unpacks DVB-encapsulated Opus Access Units carried inside MPEG-TS private_stream_1 (0xBD) PES payloads.
 * Specification: ETSI TS 101 154 / FFmpeg `mpegtsenc.c`:
 *   11-bit sync `0x3FF` (top 11 bits of uint16 == `0x7FE0`), `start_trim_flag` (0x10),
 *   `end_trim_flag` (0x08), `control_extension_flag` (0x04), variable-length payload size.
 */
export function extractDvbOpusPackets(body: Buffer): Buffer[] {
    const packets: Buffer[] = [];
    let pos = 0;

    while (pos + 2 <= body.length) {
        const hdr = (body[pos] << 8) | body[pos + 1];
        if ((hdr & 0xffe0) !== 0x7fe0) break;

        const hasStartTrim = (hdr & 0x10) !== 0;
        const hasEndTrim = (hdr & 0x08) !== 0;
        const hasControlExt = (hdr & 0x04) !== 0;
        pos += 2;

        let payloadSize = 0;
        let badVarint = false;
        while (pos < body.length) {
            const b = body[pos++];
            payloadSize += b;
            if (payloadSize > MAX_AUDIO_PACKET_BYTES) {
                badVarint = true;
                break;
            }
            if (b !== 0xff) break;
        }
        if (badVarint) break;

        if (hasStartTrim) pos += 2;
        if (hasEndTrim) pos += 2;
        if (hasControlExt) {
            if (pos >= body.length) break;
            const extLen = body[pos++];
            pos += extLen;
        }

        if (pos + payloadSize > body.length) break;
        if (payloadSize > 0) {
            packets.push(body.subarray(pos, pos + payloadSize));
        }
        pos += payloadSize;
    }

    return packets;
}

export class MpegTsMediaDemuxer extends Transform {
    private pending: Buffer = Buffer.alloc(0);
    private pmtPid: number | null = null;
    private videoPid: number | null = null;
    private videoCodec: "hevc" | "h264" = "hevc";
    private audioPid: number | null = null;

    private videoPesChunks: Buffer[] = [];
    private videoPesBytes = 0;
    private videoPesAppendedInChunk = false;
    private videoFlushTimer: ReturnType<typeof setTimeout> | null = null;
    private audioPesChunks: Buffer[] = [];
    private audioPesBytes = 0;

    private basePts90k: bigint | null = null;
    private baseLockedByVideo = false;
    private lastRawPts90k: bigint | null = null;
    private wrapOffset90k = 0n;
    private maxTimestampUs = 0n;

    constructor() {
        super({ readableObjectMode: true });
    }

    private ptsToRelativeUs(rawPts90k: bigint | null, isVideo: boolean): bigint {
        if (rawPts90k === null) return this.maxTimestampUs;
        let effectiveWrap = this.wrapOffset90k;
        if (this.lastRawPts90k !== null) {
            const diff = rawPts90k - this.lastRawPts90k;
            // Handle forward 33-bit PTS wrap and out-of-order pre-wrap B-frame/audio packets cleanly
            if (diff < -(PTS_WRAP_90K / 2n)) {
                this.wrapOffset90k += PTS_WRAP_90K;
                effectiveWrap = this.wrapOffset90k;
                this.lastRawPts90k = rawPts90k;
            } else if (diff > PTS_WRAP_90K / 2n && this.wrapOffset90k >= PTS_WRAP_90K) {
                effectiveWrap = this.wrapOffset90k - PTS_WRAP_90K;
            } else if (diff < -450_000n) {
                // Backward jump >5s (impossible for B-frame reorder, not a 33-bit wrap): capture restarted.
                this.wrapOffset90k = 0n;
                this.lastRawPts90k = rawPts90k;
                this.basePts90k = rawPts90k;
                this.baseLockedByVideo = isVideo;
                this.maxTimestampUs = 0n;
                return 0n;
            } else if (diff > 0n) {
                // Only advance high-water mark on forward progress so B-frame backward PTS stays safe
                this.lastRawPts90k = rawPts90k;
            }
        } else {
            this.lastRawPts90k = rawPts90k;
        }
        const unwrapped = rawPts90k + effectiveWrap;
        if (this.basePts90k === null) {
            this.basePts90k = unwrapped;
            this.baseLockedByVideo = isVideo;
        } else if (isVideo && !this.baseLockedByVideo) {
            // Audio PES may flush before the first video IDR; re-anchor origin to video so I0 isn't clamped to 0.
            this.baseLockedByVideo = true;
            if (unwrapped < this.basePts90k) {
                this.basePts90k = unwrapped;
                if (this.wrapOffset90k === 0n && this.lastRawPts90k !== null && rawPts90k < this.lastRawPts90k) {
                    this.lastRawPts90k = rawPts90k;
                }
            }
        }
        const deltaTicks = unwrapped > this.basePts90k ? unwrapped - this.basePts90k : 0n;
        const tsUs = (deltaTicks * 1_000_000n) / 90_000n;
        if (tsUs > this.maxTimestampUs) {
            this.maxTimestampUs = tsUs;
        }
        return tsUs;
    }

    /**
     * Maps an external raw 90 kHz PTS (from the decoupled audio encoder) onto this demuxer's
     * active video-anchored microsecond timeline without mutating wrap/high-water state.
     * Returns `null` until the first video PES has locked `basePts90k`.
     */
    mapExternalPts90kToRelativeUs(rawPts90k: bigint): bigint | null {
        if (this.basePts90k === null || !this.baseLockedByVideo) return null;
        let effectiveWrap = this.wrapOffset90k;
        if (this.lastRawPts90k !== null) {
            const diff = rawPts90k - this.lastRawPts90k;
            if (diff < -(PTS_WRAP_90K / 2n)) {
                effectiveWrap = this.wrapOffset90k + PTS_WRAP_90K;
            } else if (diff > PTS_WRAP_90K / 2n && this.wrapOffset90k >= PTS_WRAP_90K) {
                effectiveWrap = this.wrapOffset90k - PTS_WRAP_90K;
            }
        }
        const unwrapped = rawPts90k + effectiveWrap;
        const deltaTicks = unwrapped > this.basePts90k ? unwrapped - this.basePts90k : 0n;
        return (deltaTicks * 1_000_000n) / 90_000n;
    }

    private pushPacket(flags: number, timestampUs: bigint, payload: Buffer, isKeyframe: boolean, isAudio: boolean): void {
        const packet = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length);
        packet.writeUInt8(flags, 0);
        packet.writeBigUInt64LE(timestampUs, 1);
        packet.writeUInt32LE(payload.length, 9);
        payload.copy(packet, FRAME_HEADER_BYTES);
        const frame: FramedMediaPacket = { data: packet, isKeyframe, isAudio };
        this.push(frame);
    }

    private clearVideoFlushTimer(): void {
        if (this.videoFlushTimer !== null) {
            clearTimeout(this.videoFlushTimer);
            this.videoFlushTimer = null;
        }
    }

    clearPendingVideo(): void {
        this.clearVideoFlushTimer();
        this.videoPesChunks = [];
        this.videoPesBytes = 0;
        this.videoPesAppendedInChunk = false;
    }

    /** Resets PTS origin/wrap state on capture process restarts while preserving PID tables once re-learned. */
    resetTimeline(): void {
        this.clearPendingVideo();
        this.audioPesChunks = [];
        this.audioPesBytes = 0;
        this.basePts90k = null;
        this.baseLockedByVideo = false;
        this.lastRawPts90k = null;
        this.wrapOffset90k = 0n;
        this.maxTimestampUs = 0n;
    }

    private armVideoFlushTimer(): void {
        this.clearVideoFlushTimer();
        if (this.destroyed || this.readableEnded || this.videoPesChunks.length === 0) return;
        this.videoFlushTimer = setTimeout(() => {
            this.videoFlushTimer = null;
            if (!this.destroyed && !this.readableEnded && this.videoPesChunks.length > 0) {
                this.flushVideoPes();
            }
        }, 75);
        this.videoFlushTimer.unref?.();
    }

    private flushVideoPes(): void {
        this.clearVideoFlushTimer();
        if (this.videoPesChunks.length === 0) return;
        const pes = this.videoPesChunks.length === 1 ? this.videoPesChunks[0] : Buffer.concat(this.videoPesChunks);
        this.videoPesChunks = [];
        this.videoPesBytes = 0;
        this.videoPesAppendedInChunk = false;

        if (pes.length < 9 || pes[0] !== 0x00 || pes[1] !== 0x00 || pes[2] !== 0x01) return;
        const streamId = pes[3];
        if (streamId < 0xe0 || streamId > 0xef) return;

        const bodyStart = 9 + pes[8];
        if (bodyStart >= pes.length) return;
        const body = pes.subarray(bodyStart);
        if (body.length === 0 || body.length > MAX_FRAME_BYTES) return;

        const tsUs = this.ptsToRelativeUs(parsePesPts90k(pes), true);
        const isKey = this.videoCodec === "h264" ? isH264Keyframe(body) : isHevcKeyframe(body);
        const flags = (isKey ? FRAME_FLAG_KEYFRAME : 0) | (this.videoCodec === "h264" ? FRAME_FLAG_H264 : 0);
        this.pushPacket(flags, tsUs, body, isKey, false);
    }

    private flushAudioPes(): void {
        if (this.audioPesChunks.length === 0) return;
        const pes = this.audioPesChunks.length === 1 ? this.audioPesChunks[0] : Buffer.concat(this.audioPesChunks);
        this.audioPesChunks = [];
        this.audioPesBytes = 0;

        if (pes.length < 9 || pes[0] !== 0x00 || pes[1] !== 0x00 || pes[2] !== 0x01) return;
        // Opus inside MPEG-TS uses private_stream_1 (0xBD)
        if (pes[3] !== 0xbd) return;

        const bodyStart = 9 + pes[8];
        if (bodyStart >= pes.length) return;
        const body = pes.subarray(bodyStart);
        const baseTsUs = this.ptsToRelativeUs(parsePesPts90k(pes), false);

        const opusFrames = extractDvbOpusPackets(body);
        for (let i = 0; i < opusFrames.length; i++) {
            const frame = opusFrames[i];
            if (frame.length > 0 && frame.length <= MAX_AUDIO_PACKET_BYTES) {
                this.pushPacket(FRAME_FLAG_AUDIO, baseTsUs + BigInt(i) * 20_000n, frame, false, true);
            }
        }
    }

    private parsePatSection(payload: Buffer, pusi: boolean): void {
        if (!pusi || payload.length < 1) return;
        const pointer = payload[0];
        const secStart = 1 + pointer;
        if (secStart + 12 > payload.length || payload[secStart] !== 0x00) return;

        const secLen = ((payload[secStart + 1] & 0x0f) << 8) | payload[secStart + 2];
        const end = Math.min(payload.length, secStart + 3 + secLen - 4);
        let pos = secStart + 8;

        while (pos + 4 <= end) {
            const programNum = (payload[pos] << 8) | payload[pos + 1];
            const pid = ((payload[pos + 2] & 0x1f) << 8) | payload[pos + 3];
            if (programNum !== 0) {
                this.pmtPid = pid;
                return;
            }
            pos += 4;
        }
    }

    private parsePmtSection(payload: Buffer, pusi: boolean): void {
        if (!pusi || payload.length < 1) return;
        const pointer = payload[0];
        const secStart = 1 + pointer;
        if (secStart + 16 > payload.length || payload[secStart] !== 0x02) return;

        const secLen = ((payload[secStart + 1] & 0x0f) << 8) | payload[secStart + 2];
        const end = Math.min(payload.length, secStart + 3 + secLen - 4);
        const progInfoLen = ((payload[secStart + 10] & 0x0f) << 8) | payload[secStart + 11];
        let pos = secStart + 12 + progInfoLen;

        while (pos + 5 <= end) {
            const streamType = payload[pos];
            const esPid = ((payload[pos + 1] & 0x1f) << 8) | payload[pos + 2];
            const esInfoLen = ((payload[pos + 3] & 0x0f) << 8) | payload[pos + 4];
            const descStart = pos + 5;
            const descEnd = Math.min(end, descStart + esInfoLen);

            if (streamType === STREAM_TYPE_HEVC) {
                if (this.videoPid !== esPid || this.videoCodec !== "hevc") {
                    this.clearPendingVideo();
                }
                this.videoPid = esPid;
                this.videoCodec = "hevc";
            } else if (streamType === STREAM_TYPE_H264) {
                if (this.videoPid !== esPid || this.videoCodec !== "h264") {
                    this.clearPendingVideo();
                }
                this.videoPid = esPid;
                this.videoCodec = "h264";
            } else if (streamType === STREAM_TYPE_PRIVATE_PES) {
                let isOpus = false;
                let dPos = descStart;
                while (dPos + 2 <= descEnd) {
                    const tag = payload[dPos];
                    const len = payload[dPos + 1];
                    const dataPos = dPos + 2;
                    if (dataPos + len > descEnd) break;
                    // Registration descriptor "Opus" OR DVB extension descriptor 0x7F ext_tag 0x80
                    if (tag === 0x05 && len >= 4 && payload.subarray(dataPos, dataPos + 4).toString("ascii") === "Opus") {
                        isOpus = true;
                        break;
                    }
                    if (tag === 0x7f && len >= 1 && payload[dataPos] === 0x80) {
                        isOpus = true;
                        break;
                    }
                    dPos += 2 + len;
                }
                if (isOpus) {
                    this.audioPid = esPid;
                }
            }

            pos = descStart + esInfoLen;
        }
    }

    private handleTsPacket(pkt: Buffer): void {
        const pusi = (pkt[1] & 0x40) !== 0;
        const pid = ((pkt[1] & 0x1f) << 8) | pkt[2];
        const afc = (pkt[3] >> 4) & 0x03;
        if (afc !== 1 && afc !== 3) return;

        let off = 4;
        if (afc === 3) {
            const afLen = pkt[4];
            off = 5 + afLen;
        }
        if (off >= TS_PACKET_BYTES) return;
        const payload = pkt.subarray(off, TS_PACKET_BYTES);

        if (pid === PID_PAT) {
            this.parsePatSection(payload, pusi);
            return;
        }
        if (this.pmtPid !== null && pid === this.pmtPid) {
            this.parsePmtSection(payload, pusi);
            return;
        }

        if (pid === this.videoPid) {
            if (pusi) this.flushVideoPes();
            if (pusi || this.videoPesChunks.length > 0) {
                this.videoPesBytes += payload.length;
                if (this.videoPesBytes > MAX_FRAME_BYTES + 1024) {
                    this.clearVideoFlushTimer();
                    this.videoPesChunks = [];
                    this.videoPesBytes = 0;
                    this.videoPesAppendedInChunk = false;
                } else {
                    this.videoPesChunks.push(Buffer.from(payload));
                    this.videoPesAppendedInChunk = true;
                }
            }
            return;
        }

        if (pid === this.audioPid) {
            if (pusi) this.flushAudioPes();
            if (pusi || this.audioPesChunks.length > 0) {
                this.audioPesBytes += payload.length;
                if (this.audioPesBytes > MAX_AUDIO_PES_BYTES) {
                    this.audioPesChunks = [];
                    this.audioPesBytes = 0;
                } else {
                    this.audioPesChunks.push(Buffer.from(payload));
                }
            }
        }
    }

    override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
        this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
        this.videoPesAppendedInChunk = false;

        let offset = 0;
        while (offset + TS_PACKET_BYTES <= this.pending.length) {
            if (this.pending[offset] !== TS_SYNC_BYTE) {
                const resync = this.pending.indexOf(TS_SYNC_BYTE, offset + 1);
                if (resync === -1) {
                    offset = this.pending.length;
                    break;
                }
                offset = resync;
                continue;
            }
            if (offset + TS_PACKET_BYTES < this.pending.length && this.pending[offset + TS_PACKET_BYTES] !== TS_SYNC_BYTE) {
                const resync = this.pending.indexOf(TS_SYNC_BYTE, offset + 1);
                if (resync === -1) {
                    offset = this.pending.length;
                    break;
                }
                offset = resync;
                continue;
            }
            this.handleTsPacket(this.pending.subarray(offset, offset + TS_PACKET_BYTES));
            offset += TS_PACKET_BYTES;
        }

        if (this.videoPesAppendedInChunk && this.videoPesChunks.length > 0) {
            this.armVideoFlushTimer();
        }
        this.videoPesAppendedInChunk = false;
        this.pending = offset < this.pending.length ? Buffer.from(this.pending.subarray(offset)) : Buffer.alloc(0);
        callback();
    }

    override _flush(callback: TransformCallback): void {
        this.clearVideoFlushTimer();
        this.flushVideoPes();
        this.flushAudioPes();
        this.pending = Buffer.alloc(0);
        callback();
    }

    override _destroy(err: Error | null, callback: (error?: Error | null) => void): void {
        this.clearVideoFlushTimer();
        this.videoPesChunks = [];
        this.audioPesChunks = [];
        this.pending = Buffer.alloc(0);
        super._destroy(err, callback);
    }
}
