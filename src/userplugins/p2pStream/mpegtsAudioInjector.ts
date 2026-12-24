/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const TS_PACKET_BYTES = 188;
const TS_SYNC_BYTE = 0x47;
const PID_PAT = 0x0000;
const STREAM_TYPE_H264 = 0x1b;
const STREAM_TYPE_HEVC = 0x24;
const STREAM_TYPE_PRIVATE_PES = 0x06;
export const PTS_MOD_90K = 0x200000000n; // 2^33

const CRC32_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let crc = i << 24;
        for (let b = 0; b < 8; b++) {
            crc = (crc & 0x80000000) !== 0 ? ((crc << 1) ^ 0x04c11db7) >>> 0 : (crc << 1) >>> 0;
        }
        tbl[i] = crc;
    }
    return tbl;
})();

export function mpeg2Crc32(buf: Buffer): number {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc = ((crc << 8) ^ CRC32_TABLE[((crc >>> 24) ^ buf[i]) & 0xff]) >>> 0;
    }
    return crc;
}

function parseVideoPesPts(pkt: Buffer): bigint | null {
    const pusi = (pkt[1] & 0x40) !== 0;
    if (!pusi) return null;
    const afc = (pkt[3] >> 4) & 0x03;
    if (afc !== 1 && afc !== 3) return null;
    let off = 4;
    if (afc === 3) off = 5 + pkt[4];
    if (off + 14 > TS_PACKET_BYTES) return null;
    if (pkt[off] !== 0x00 || pkt[off + 1] !== 0x00 || pkt[off + 2] !== 0x01) return null;
    if ((pkt[off + 7] & 0x80) === 0 || pkt[off + 8] < 5) return null;

    const p0 = BigInt((pkt[off + 9] >> 1) & 0x07);
    const p1 = BigInt((pkt[off + 10] << 7) | (pkt[off + 11] >> 1));
    const p2 = BigInt((pkt[off + 12] << 7) | (pkt[off + 13] >> 1));
    return (p0 << 30n) | (p1 << 15n) | p2;
}

/**
 * Decoupled MPEG-TS audio PID injector for Tier 1 SRT relays:
 * Keeps video encoding (`captureProc`) 100% pure video (`-an`), rewrites each PMT packet to
 * preserve the video stream type (HEVC `0x24` or H.264 `0x1b`) and advertise DVB Opus (`0x06`),
 * and packetizes 20 ms Opus frames on PID `0x0101` locked to the video 90 kHz PTS clock.
 */
export class MpegTsAudioInjector {
    private pmtPid = 0x1000;
    private programNumber = 1;
    private videoPid = 0x0100;
    private videoStreamType = STREAM_TYPE_HEVC;
    private pmtVersion = 0;
    private audioPid = 0x0101;
    private audioCc = 0;
    private latestVideoPts90k: bigint | null = null;
    private videoAdvancedCount = 0;
    private lastVideoAdvanceOnAudio = 0;
    private audioPts90k: bigint | null = null;
    private pacedAudioPts90k: bigint | null = null;
    private audioLeadOffset90k = 0n;

    get latestVideoPts(): bigint | null {
        return this.latestVideoPts90k;
    }

    setAudioLeadOffsetMs(offsetMs: number): void {
        const clamped = Number.isFinite(offsetMs) ? Math.max(0, Math.min(600, Math.round(offsetMs))) : 0;
        this.audioLeadOffset90k = BigInt(clamped) * 90n;
    }

    private learnPat(pkt: Buffer): void {
        const pusi = (pkt[1] & 0x40) !== 0;
        const afc = (pkt[3] >> 4) & 0x03;
        if (!pusi || (afc !== 1 && afc !== 3)) return;
        const off = afc === 3 ? 5 + pkt[4] : 4;
        if (off >= TS_PACKET_BYTES) return;
        const payload = pkt.subarray(off, TS_PACKET_BYTES);
        if (payload.length < 1) return;
        const secStart = 1 + payload[0];
        if (secStart + 12 > payload.length || payload[secStart] !== 0x00) return;

        const secLen = ((payload[secStart + 1] & 0x0f) << 8) | payload[secStart + 2];
        const end = Math.min(payload.length, secStart + 3 + secLen - 4);
        let pos = secStart + 8;
        while (pos + 4 <= end) {
            const prog = (payload[pos] << 8) | payload[pos + 1];
            const pid = ((payload[pos + 2] & 0x1f) << 8) | payload[pos + 3];
            if (prog !== 0) {
                this.programNumber = prog;
                this.pmtPid = pid;
                return;
            }
            pos += 4;
        }
    }

    private learnPmt(pkt: Buffer): void {
        const pusi = (pkt[1] & 0x40) !== 0;
        const afc = (pkt[3] >> 4) & 0x03;
        if (!pusi || (afc !== 1 && afc !== 3)) return;
        const off = afc === 3 ? 5 + pkt[4] : 4;
        if (off >= TS_PACKET_BYTES) return;
        const payload = pkt.subarray(off, TS_PACKET_BYTES);
        if (payload.length < 1) return;
        const secStart = 1 + payload[0];
        if (secStart + 16 > payload.length || payload[secStart] !== 0x02) return;

        const secLen = ((payload[secStart + 1] & 0x0f) << 8) | payload[secStart + 2];
        const end = Math.min(payload.length, secStart + 3 + secLen - 4);
        const progInfoLen = ((payload[secStart + 10] & 0x0f) << 8) | payload[secStart + 11];
        let pos = secStart + 12 + progInfoLen;
        while (pos + 5 <= end) {
            const streamType = payload[pos];
            const esPid = ((payload[pos + 1] & 0x1f) << 8) | payload[pos + 2];
            const esInfoLen = ((payload[pos + 3] & 0x0f) << 8) | payload[pos + 4];
            if (streamType === STREAM_TYPE_HEVC || streamType === STREAM_TYPE_H264) {
                if (this.videoStreamType !== streamType) {
                    this.pmtVersion = (this.pmtVersion + 1) & 0x1f;
                }
                this.videoStreamType = streamType;
                this.videoPid = esPid;
                this.audioPid = esPid === 0x0101 ? 0x0102 : 0x0101;
                return;
            }
            pos += 5 + esInfoLen;
        }
    }

    private buildPmtPacket(cc: number): Buffer {
        const pkt = Buffer.alloc(TS_PACKET_BYTES, 0xff);
        pkt[0] = TS_SYNC_BYTE;
        pkt[1] = 0x40 | ((this.pmtPid >> 8) & 0x1f);
        pkt[2] = this.pmtPid & 0xff;
        pkt[3] = 0x10 | (cc & 0x0f);
        pkt[4] = 0x00; // pointer_field

        // PMT section body:
        // table_id(1)=0x02 + section_len(2) + prog_num(2) + ver/curr(1)=0xc1 + sec_num(1)=0 + last_sec(1)=0
        // + pcr_pid(2) + prog_info_len(2)=0
        // + video entry (5 bytes, es_info_len=0)
        // + audio entry (5 bytes + 10 bytes descriptors: 0x05 'Opus' (6B) + 0x7f ext 0x80 stereo (4B))
        // + CRC32 (4 bytes)
        const sectionPayload = Buffer.from([
            0x02,
            0x00, 0x00, // patched below
            (this.programNumber >> 8) & 0xff,
            this.programNumber & 0xff,
            0xc1 | ((this.pmtVersion & 0x1f) << 1),
            0x00,
            0x00,
            0xe0 | ((this.videoPid >> 8) & 0x1f),
            this.videoPid & 0xff,
            0xf0,
            0x00,
            // Video elementary stream (HEVC 0x24 or H.264 0x1b)
            this.videoStreamType,
            0xe0 | ((this.videoPid >> 8) & 0x1f),
            this.videoPid & 0xff,
            0xf0,
            0x00,
            // Opus audio elementary stream (DVB private PES + registration + DVB Opus extension descriptor)
            STREAM_TYPE_PRIVATE_PES,
            0xe0 | ((this.audioPid >> 8) & 0x1f),
            this.audioPid & 0xff,
            0xf0,
            0x0a,
            0x05, 0x04, 0x4f, 0x70, 0x75, 0x73, // "Opus" registration descriptor
            0x7f, 0x02, 0x80, 0x02, // DVB extension tag 0x80, channel_config=2 (stereo)
        ]);

        const sectionLen = sectionPayload.length - 3 + 4; // excludes first 3 bytes, includes CRC32
        sectionPayload[1] = 0xb0 | ((sectionLen >> 8) & 0x0f);
        sectionPayload[2] = sectionLen & 0xff;

        const crc = mpeg2Crc32(sectionPayload);
        sectionPayload.copy(pkt, 5);
        pkt.writeUInt32BE(crc, 5 + sectionPayload.length);
        return pkt;
    }

    private recordVideoPts(pts: bigint): boolean {
        if (this.latestVideoPts90k === null) {
            this.latestVideoPts90k = pts;
            this.videoAdvancedCount++;
            return true;
        }
        const forwardDelta = (pts - this.latestVideoPts90k + PTS_MOD_90K) % PTS_MOD_90K;
        if (forwardDelta > PTS_MOD_90K / 2n) {
            if (PTS_MOD_90K - forwardDelta > 450_000n) {
                // Capture restarted (video PTS jumped backwards >5s): re-lock audio immediately.
                this.audioPts90k = null;
                this.latestVideoPts90k = pts;
                this.videoAdvancedCount++;
                return true;
            }
            // Otherwise normal B-frame backward PTS reorder: preserve monotonic high-water mark.
            return false;
        }
        if (forwardDelta > 0n) {
            this.latestVideoPts90k = pts;
            this.videoAdvancedCount++;
            return true;
        }
        return false;
    }

    /**
     * Zero-copy scan of PAT/PMT/video-PTS metadata without rewriting PMT packets.
     * Used when no SRT relays are attached so the unified 90 kHz A/V clock stays anchored.
     */
    observeVideoTsChunk(tsChunk: Buffer): boolean {
        let advanced = false;
        for (let off = 0; off + TS_PACKET_BYTES <= tsChunk.length; off += TS_PACKET_BYTES) {
            if (tsChunk[off] !== TS_SYNC_BYTE) continue;
            const pid = ((tsChunk[off + 1] & 0x1f) << 8) | tsChunk[off + 2];
            if (pid === PID_PAT) {
                this.learnPat(tsChunk.subarray(off, off + TS_PACKET_BYTES));
            } else if (pid === this.pmtPid) {
                this.learnPmt(tsChunk.subarray(off, off + TS_PACKET_BYTES));
            } else if (pid === this.videoPid) {
                const pts = parseVideoPesPts(tsChunk.subarray(off, off + TS_PACKET_BYTES));
                if (pts !== null && this.recordVideoPts(pts)) {
                    advanced = true;
                }
            }
        }
        return advanced;
    }

    /**
     * Scans a 188-byte aligned video MPEG-TS chunk for PAT/PMT/video-PTS metadata and rewrites
     * PMT packets to advertise the parallel Opus PID for SRT viewers. Zero-copy when no PMT is present.
     */
    processVideoTsChunk(tsChunk: Buffer): Buffer {
        let copyBuf: Buffer | null = null;
        for (let off = 0; off + TS_PACKET_BYTES <= tsChunk.length; off += TS_PACKET_BYTES) {
            if (tsChunk[off] !== TS_SYNC_BYTE) continue;
            const pid = ((tsChunk[off + 1] & 0x1f) << 8) | tsChunk[off + 2];

            if (pid === PID_PAT) {
                this.learnPat(tsChunk.subarray(off, off + TS_PACKET_BYTES));
            } else if (pid === this.pmtPid) {
                const pkt = tsChunk.subarray(off, off + TS_PACKET_BYTES);
                this.learnPmt(pkt);
                if ((pkt[1] & 0x40) !== 0) {
                    if (!copyBuf) copyBuf = Buffer.from(tsChunk);
                    const cc = pkt[3] & 0x0f;
                    this.buildPmtPacket(cc).copy(copyBuf, off);
                }
            } else if (pid === this.videoPid) {
                const pts = parseVideoPesPts(tsChunk.subarray(off, off + TS_PACKET_BYTES));
                if (pts !== null) {
                    this.recordVideoPts(pts);
                }
            }
        }
        return copyBuf ?? tsChunk;
    }

    resetAudioContinuity(): void {
        this.audioPts90k = null;
        this.audioCc = 0;
    }

    reset(): void {
        this.latestVideoPts90k = null;
        this.videoAdvancedCount = 0;
        this.lastVideoAdvanceOnAudio = 0;
        this.audioPts90k = null;
        this.pacedAudioPts90k = null;
        this.audioCc = 0;
    }

    /**
     * Advances a monotonic 90 kHz audio PTS clock by 20 ms (`1800` ticks) per Opus frame so
     * burst-delivered packets never share identical wall-clock timestamps, while slewing gently
     * (±1 ms per packet) outside the ±40 ms ITU-R BT.1359 deadband.
     */
    paceExternalAudioPts90k(targetPts90k: bigint): bigint {
        const wrappedTarget = targetPts90k % PTS_MOD_90K;
        if (this.pacedAudioPts90k === null) {
            this.pacedAudioPts90k = wrappedTarget;
            return wrappedTarget;
        }
        const candidate = (this.pacedAudioPts90k + 1800n) % PTS_MOD_90K;
        const signedDelta = (wrappedTarget - candidate + PTS_MOD_90K) % PTS_MOD_90K;
        const lag = signedDelta < PTS_MOD_90K / 2n ? signedDelta : 0n;
        const lead = signedDelta >= PTS_MOD_90K / 2n ? PTS_MOD_90K - signedDelta : 0n;
        let pts: bigint;
        if (lag > 22_500n) {
            pts = wrappedTarget;
        } else if (lag > 3_600n) {
            pts = (candidate + 90n) % PTS_MOD_90K;
        } else if (lead > 22_500n) {
            pts = (this.pacedAudioPts90k + 900n) % PTS_MOD_90K;
        } else if (lead > 3_600n) {
            pts = (candidate - 90n + PTS_MOD_90K) % PTS_MOD_90K;
        } else {
            pts = candidate;
        }
        this.pacedAudioPts90k = pts;
        return pts;
    }

    /** Wraps one raw Opus frame into DVB-Opus PES + 188-byte MPEG-TS packets on `audioPid`. */
    packetizeOpusPacket(opusPayload: Buffer, fallbackPts90k: bigint, externalAudioPts90k?: bigint): Buffer {
        if (this.latestVideoPts90k === null && externalAudioPts90k === undefined) {
            // Wait until first video PES PTS is observed (~1.4s MPEG-TS offset) so A/V clocks never start 1.4s apart
            return Buffer.alloc(0);
        }
        const targetPts90k =
            externalAudioPts90k !== undefined
                ? externalAudioPts90k % PTS_MOD_90K
                : (this.latestVideoPts90k! + this.audioLeadOffset90k) % PTS_MOD_90K;
        let pts: bigint;
        if (this.audioPts90k === null) {
            pts = targetPts90k;
        } else {
            const candidate = (this.audioPts90k + 1800n) % PTS_MOD_90K; // exact 20 ms @ 90 kHz
            const signedDelta = (targetPts90k - candidate + PTS_MOD_90K) % PTS_MOD_90K;
            const lag = signedDelta < PTS_MOD_90K / 2n ? signedDelta : 0n;
            const lead = signedDelta >= PTS_MOD_90K / 2n ? PTS_MOD_90K - signedDelta : 0n;
            const canAdjustActive =
                externalAudioPts90k !== undefined || this.videoAdvancedCount > this.lastVideoAdvanceOnAudio;
            if (lag > 22_500n) {
                // Audio lagged >250 ms behind target clock: jump forward monotonically.
                pts = targetPts90k;
            } else if (externalAudioPts90k !== undefined && lag > 3_600n) {
                // Gentle +1 ms catch-up outside ±40 ms deadband when locked to unified external clock.
                pts = (candidate + 90n) % PTS_MOD_90K;
            } else if (lead > 22_500n && canAdjustActive) {
                // Pull back gently (0.5x) on WASAPI burst / active-video drift, never during static VFR pauses.
                pts = (this.audioPts90k + 900n) % PTS_MOD_90K;
            } else if (externalAudioPts90k !== undefined && lead > 3_600n) {
                // Gentle -1 ms pull-back outside ±40 ms deadband when locked to unified external clock.
                pts = (candidate - 90n + PTS_MOD_90K) % PTS_MOD_90K;
            } else {
                // Keep 1.0x real-time monotonic audio PTS during normal playout and static VFR pauses.
                pts = candidate;
            }
        }
        this.lastVideoAdvanceOnAudio = this.videoAdvancedCount;
        void fallbackPts90k;
        this.audioPts90k = pts;

        // DVB Opus AU header: 11-bit sync 0x7FE0 + 1-byte/multi-byte size varint
        const lenBytes: number[] = [];
        let remLen = opusPayload.length;
        while (remLen >= 0xff) {
            lenBytes.push(0xff);
            remLen -= 0xff;
        }
        lenBytes.push(remLen);

        const pesBodyLen = 2 + lenBytes.length + opusPayload.length;
        const pesPacketLen = 3 + 5 + pesBodyLen; // optional PES header + 5-byte PTS + payload
        const pes = Buffer.allocUnsafe(6 + pesPacketLen);

        pes[0] = 0x00;
        pes[1] = 0x00;
        pes[2] = 0x01;
        pes[3] = 0xbd; // private_stream_1
        pes.writeUInt16BE(pesPacketLen <= 0xffff ? pesPacketLen : 0, 4);
        pes[6] = 0x80; // marker bits
        pes[7] = 0x80; // PTS present
        pes[8] = 0x05; // PES_header_data_length = 5

        // Encode 33-bit PTS
        const pts33 = pts & (PTS_MOD_90K - 1n);
        pes[9] = 0x21 | (Number((pts33 >> 30n) & 0x07n) << 1);
        pes[10] = Number((pts33 >> 22n) & 0xffn);
        pes[11] = 0x01 | (Number((pts33 >> 15n) & 0x7fn) << 1);
        pes[12] = Number((pts33 >> 7n) & 0xffn);
        pes[13] = 0x01 | (Number(pts33 & 0x7fn) << 1);

        // DVB Opus Access Unit header + payload
        pes[14] = 0x7f;
        pes[15] = 0xe0;
        for (let i = 0; i < lenBytes.length; i++) {
            pes[16 + i] = lenBytes[i];
        }
        opusPayload.copy(pes, 16 + lenBytes.length);

        const tsPackets: Buffer[] = [];
        let pesPos = 0;
        let firstPkt = true;

        while (pesPos < pes.length) {
            const pkt = Buffer.alloc(TS_PACKET_BYTES, 0xff);
            const remaining = pes.length - pesPos;
            const cc = this.audioCc;
            this.audioCc = (this.audioCc + 1) & 0x0f;

            pkt[0] = TS_SYNC_BYTE;
            pkt[1] = (firstPkt ? 0x40 : 0x00) | ((this.audioPid >> 8) & 0x1f);
            pkt[2] = this.audioPid & 0xff;
            firstPkt = false;

            if (remaining >= 184) {
                pkt[3] = 0x10 | cc;
                pes.copy(pkt, 4, pesPos, pesPos + 184);
                pesPos += 184;
            } else {
                const stuffing = 184 - remaining;
                pkt[3] = 0x30 | cc;
                pkt[4] = stuffing - 1;
                if (stuffing >= 2) {
                    pkt[5] = 0x00;
                }
                pes.copy(pkt, 4 + stuffing, pesPos, pes.length);
                pesPos = pes.length;
            }
            tsPackets.push(pkt);
        }

        return tsPackets.length === 1 ? tsPackets[0] : Buffer.concat(tsPackets);
    }
}
