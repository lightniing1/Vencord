import { Transform, type TransformCallback } from "node:stream";
import { FRAME_FLAG_KEYFRAME, FRAME_HEADER_BYTES, MAX_FRAME_BYTES } from "./protocol";

/**
 * Splits a continuous Annex-B HEVC byte stream (from `ffmpeg -bsf:v hevc_metadata=aud=insert -f hevc pipe:1`)
 * into atomic framed Access Units emitted in `objectMode` so downstream backpressure logic can NEVER
 * split or drop a 13-byte header separately from its payload:
 *
 *   [0]      uint8    flags (bit 0 = keyframe: BLA/IDR/CRA NAL type 16..21)
 *   [1..8]   BigUInt64LE timestamp in microseconds (monotonic from stream start)
 *   [9..12]  uint32LE payload byte length
 *   [13..]   Annex-B HEVC Access Unit bytes (including VPS/SPS/PPS on keyframes)
 */

export interface FramedHevcAccessUnit {
    data: Buffer;
    isKeyframe: boolean;
}

const NAL_TYPE_AUD = 35;

/** Finds the next valid HEVC Access Unit Delimiter (`00 00 01 <AUD>` or `00 00 00 01 <AUD>`). */
function findNextAud(buf: Buffer, fromIndex: number): number {
    const len = buf.length;
    // Need 3-byte start code + 2-byte HEVC NAL unit header
    for (let i = fromIndex; i <= len - 5; i++) {
        if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
            const b0 = buf[i + 3];
            // HEVC forbidden_zero_bit (MSB) must be 0
            if ((b0 & 0x80) !== 0) continue;
            const nalType = (b0 >> 1) & 0x3f;
            if (nalType === NAL_TYPE_AUD) {
                return i > 0 && buf[i - 1] === 0 ? i - 1 : i;
            }
        }
    }
    return -1;
}

/** Scans NAL units inside a single Access Unit (handles both 3-byte and 4-byte start codes). */
export function isHevcKeyframe(au: Buffer): boolean {
    const len = au.length;
    for (let i = 0; i <= len - 5; i++) {
        if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1) {
            const b0 = au[i + 3];
            if ((b0 & 0x80) !== 0) continue;
            const nalType = (b0 >> 1) & 0x3f;
            // IRAP NAL types in HEVC: BLA (16..18), IDR (19..20), CRA (21)
            if (nalType >= 16 && nalType <= 21) return true;
        }
    }
    return false;
}

/** Scans H.264 Annex-B NAL units inside an Access Unit for IDR slices (NAL type 5). */
export function isH264Keyframe(au: Buffer): boolean {
    const len = au.length;
    for (let i = 0; i <= len - 4; i++) {
        if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1) {
            const b0 = au[i + 3];
            // H.264 forbidden_zero_bit (MSB) must be 0
            if ((b0 & 0x80) !== 0) continue;
            if ((b0 & 0x1f) === 5) return true;
        }
    }
    return false;
}

export class HevcAuFramer extends Transform {
    private pending: Buffer = Buffer.alloc(0);
    private readonly startNs = process.hrtime.bigint();
    private seenFirstAud = false;

    constructor() {
        super({ readableObjectMode: true });
    }

    private emitAu(au: Buffer): void {
        if (au.length === 0 || au.length > MAX_FRAME_BYTES) return;
        const isKeyframe = isHevcKeyframe(au);
        const timestampUs = (process.hrtime.bigint() - this.startNs) / 1000n;

        const packet = Buffer.allocUnsafe(FRAME_HEADER_BYTES + au.length);
        packet.writeUInt8(isKeyframe ? FRAME_FLAG_KEYFRAME : 0, 0);
        packet.writeBigUInt64LE(timestampUs, 1);
        packet.writeUInt32LE(au.length, 9);
        au.copy(packet, FRAME_HEADER_BYTES);

        const frame: FramedHevcAccessUnit = { data: packet, isKeyframe };
        this.push(frame);
    }

    override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
        this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);

        if (this.pending.length > MAX_FRAME_BYTES * 2) {
            this.pending = Buffer.from(this.pending.subarray(this.pending.length - MAX_FRAME_BYTES));
            this.seenFirstAud = false;
        }

        if (!this.seenFirstAud) {
            const firstAud = findNextAud(this.pending, 0);
            if (firstAud === -1) {
                if (this.pending.length > 5) {
                    this.pending = Buffer.from(this.pending.subarray(this.pending.length - 5));
                }
                callback();
                return;
            }
            if (firstAud > 0) {
                this.pending = Buffer.from(this.pending.subarray(firstAud));
            }
            this.seenFirstAud = true;
        }

        let start = 0;
        while (true) {
            const nextAud = findNextAud(this.pending, start + 5);
            if (nextAud === -1) break;
            this.emitAu(this.pending.subarray(start, nextAud));
            start = nextAud;
        }

        if (start > 0) {
            this.pending = Buffer.from(this.pending.subarray(start));
        }

        callback();
    }

    override _flush(callback: TransformCallback): void {
        if (this.seenFirstAud && this.pending.length >= 5) {
            this.emitAu(this.pending);
        }
        this.pending = Buffer.alloc(0);
        callback();
    }
}
