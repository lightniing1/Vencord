/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Transform, type TransformCallback } from "node:stream";
import { MAX_AUDIO_PACKET_BYTES } from "./protocol";

const OGG_MAGIC_0 = 0x4f; // 'O'
const OGG_MAGIC_1 = 0x67; // 'g'
const OGG_MAGIC_2 = 0x67; // 'g'
const OGG_MAGIC_3 = 0x53; // 'S'
const OPUS_HEAD_PREFIX = Buffer.from("OpusHead", "ascii");
const OPUS_TAGS_PREFIX = Buffer.from("OpusTags", "ascii");
const MAX_PENDING_BYTES = 1024 * 1024;

function isOpusHeaderPacket(pkt: Buffer): boolean {
    if (pkt.length >= 8 && pkt.subarray(0, 8).equals(OPUS_HEAD_PREFIX)) return true;
    if (pkt.length >= 8 && pkt.subarray(0, 8).equals(OPUS_TAGS_PREFIX)) return true;
    return false;
}

/**
 * Extracts individual raw Opus frames from an Ogg Opus byte stream (`ffmpeg -f ogg -page_duration 20000 -flush_packets 1`)
 * in `objectMode` with zero 100 ms PES coalescing delay.
 */
export class OggOpusExtractor extends Transform {
    private pending: Buffer = Buffer.alloc(0);
    private curChunks: Buffer[] = [];
    private curBytes = 0;
    private droppingOversize = false;

    constructor() {
        super({ readableObjectMode: true });
    }

    private resetPacket(): void {
        this.curChunks = [];
        this.curBytes = 0;
        this.droppingOversize = false;
    }

    override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
        this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
        if (this.pending.length > MAX_PENDING_BYTES) {
            this.pending = Buffer.from(this.pending.subarray(this.pending.length - 65_536));
            this.resetPacket();
        }

        let offset = 0;
        while (offset + 27 <= this.pending.length) {
            if (
                this.pending[offset] !== OGG_MAGIC_0 ||
                this.pending[offset + 1] !== OGG_MAGIC_1 ||
                this.pending[offset + 2] !== OGG_MAGIC_2 ||
                this.pending[offset + 3] !== OGG_MAGIC_3
            ) {
                const next = this.pending.indexOf(OGG_MAGIC_0, offset + 1);
                if (next === -1) {
                    offset = this.pending.length;
                    break;
                }
                offset = next;
                this.resetPacket();
                continue;
            }

            const numSegments = this.pending[offset + 26];
            const headerLen = 27 + numSegments;
            if (offset + headerLen > this.pending.length) break;

            let bodyLen = 0;
            for (let i = 0; i < numSegments; i++) {
                bodyLen += this.pending[offset + 27 + i];
            }
            if (offset + headerLen + bodyLen > this.pending.length) break;

            const headerFlags = this.pending[offset + 5];
            const isContinuedPage = (headerFlags & 0x01) !== 0;
            if (!isContinuedPage && (this.curChunks.length > 0 || this.droppingOversize)) {
                this.resetPacket();
            } else if (isContinuedPage && this.curChunks.length === 0 && !this.droppingOversize) {
                this.droppingOversize = true;
            }

            let bodyPos = offset + headerLen;
            for (let i = 0; i < numSegments; i++) {
                const segLen = this.pending[offset + 27 + i];
                if (!this.droppingOversize && segLen > 0) {
                    if (this.curBytes + segLen > MAX_AUDIO_PACKET_BYTES) {
                        this.curChunks = [];
                        this.curBytes = 0;
                        this.droppingOversize = true;
                    } else {
                        this.curChunks.push(Buffer.from(this.pending.subarray(bodyPos, bodyPos + segLen)));
                        this.curBytes += segLen;
                    }
                }
                bodyPos += segLen;

                if (segLen < 255) {
                    if (!this.droppingOversize && this.curBytes > 0) {
                        const pkt =
                            this.curChunks.length === 1 ? this.curChunks[0] : Buffer.concat(this.curChunks);
                        if (!isOpusHeaderPacket(pkt)) {
                            this.push(pkt);
                        }
                    }
                    this.resetPacket();
                }
            }

            offset += headerLen + bodyLen;
        }

        this.pending = offset < this.pending.length ? Buffer.from(this.pending.subarray(offset)) : Buffer.alloc(0);
        callback();
    }

    override _flush(callback: TransformCallback): void {
        this.pending = Buffer.alloc(0);
        this.resetPacket();
        callback();
    }
}
