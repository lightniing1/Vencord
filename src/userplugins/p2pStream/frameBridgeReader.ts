/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { FRAME_HEADER_BYTES, MAX_FRAME_BYTES } from "./protocol";

/** Fast growable byte accumulator for parsing 13-byte length-prefixed local HTTP frame bridge streams. */
export class ByteAccumulator {
    private buf: Uint8Array = new Uint8Array(0);
    private start = 0;
    private end = 0;

    get length(): number {
        return this.end - this.start;
    }

    append(chunk: Uint8Array): void {
        const needed = this.length + chunk.byteLength;
        if (this.buf.byteLength - this.end >= chunk.byteLength) {
            this.buf.set(chunk, this.end);
            this.end += chunk.byteLength;
            return;
        }
        if (this.start > 0 && this.buf.byteLength >= needed) {
            this.buf.copyWithin(0, this.start, this.end);
            this.end -= this.start;
            this.start = 0;
            this.buf.set(chunk, this.end);
            this.end += chunk.byteLength;
            return;
        }
        let nextCap = Math.max(65536, this.buf.byteLength * 2);
        while (nextCap < needed) nextCap *= 2;
        const next = new Uint8Array(nextCap);
        if (this.length > 0) next.set(this.buf.subarray(this.start, this.end), 0);
        next.set(chunk, this.length);
        this.end = needed;
        this.start = 0;
        this.buf = next;
    }

    peekHeaderView(): DataView {
        return new DataView(this.buf.buffer, this.buf.byteOffset + this.start, FRAME_HEADER_BYTES);
    }

    subarray(offset: number, length: number): Uint8Array {
        return this.buf.subarray(this.start + offset, this.start + offset + length);
    }

    consume(bytes: number): void {
        this.start += bytes;
        if (this.start >= this.end) {
            this.start = 0;
            this.end = 0;
        }
    }
}

export interface LocalFrameBridgePacket {
    flags: number;
    timestampUs: number;
    payload: Uint8Array;
}

/**
 * Fetches an authenticated local HTTP frame bridge stream and invokes `onPacket` for each
 * framed Access Unit or Opus packet until EOF, abort, or `shouldContinue()` returns false.
 * Returns `true` when the stream ended at a clean EOF rather than aborting early.
 */
export async function readLocalFrameBridge(
    url: string,
    token: string,
    signal: AbortSignal,
    shouldContinue: () => boolean,
    onPacket: (pkt: LocalFrameBridgePacket) => void,
    onReader?: (reader: ReadableStreamDefaultReader<Uint8Array>) => void
): Promise<boolean> {
    const res = await fetch(url, {
        headers: { "x-stream-token": token },
        signal,
    });
    if (!res.ok || !res.body) {
        throw new Error(`Local stream bridge returned HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    onReader?.(reader);
    const pending = new ByteAccumulator();

    try {
        while (shouldContinue() && !signal.aborted) {
            const { done, value } = await reader.read();
            if (done) {
                return true;
            }
            if (!value || value.byteLength === 0) continue;

            pending.append(value);
            while (shouldContinue() && !signal.aborted && pending.length >= FRAME_HEADER_BYTES) {
                const view = pending.peekHeaderView();
                const flags = view.getUint8(0);
                const timestampUs = Number(view.getBigUint64(1, true));
                const payloadLen = view.getUint32(9, true);

                if (payloadLen === 0 || payloadLen > MAX_FRAME_BYTES) {
                    throw new Error("Stream framing desynchronized (invalid frame length).");
                }
                if (pending.length < FRAME_HEADER_BYTES + payloadLen) break;

                onPacket({
                    flags,
                    timestampUs,
                    payload: pending.subarray(FRAME_HEADER_BYTES, payloadLen),
                });
                pending.consume(FRAME_HEADER_BYTES + payloadLen);
            }
        }
        return false;
    } finally {
        await reader.cancel().catch(() => {});
    }
}
