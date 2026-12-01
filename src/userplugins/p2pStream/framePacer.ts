/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export interface PaceableFrame {
    readonly timestamp: number;
    close(): void;
}

export interface FramePacerOptions {
    targetFps: number;
    isPreview: boolean;
}

const MAX_QUEUE_FRAMES = 6;
const DRIFT_HARD_RESET_MS = 180;
const MAX_SLEW_PER_FRAME_MS = 0.25;

/**
 * Adaptive PTS jitter buffer + VSync frame pacer for WebCodecs `VideoFrame` output.
 * Holds a small cushion to absorb pipe/network burst arrivals, snaps each frame to
 * the closest display VSync (`rafNowMs + vsyncMs / 2`), and always `.close()`s every
 * superseded, dropped, overflowed, or cleared frame so GPU surfaces never leak.
 */
export class FramePacer<T extends PaceableFrame> {
    private readonly targetBufferMs: number;
    private queue: T[] = [];
    private clockInitialized = false;
    private baselineArrivalOffsetMs = 0;
    private clockOffsetMs = 0;
    private lastMediaMs = 0;
    private hasPresentedFirst = false;
    private vsyncMs = 16.667;
    private lastRafMs = 0;
    private rafSamples = 0;

    constructor(opts: FramePacerOptions) {
        const clampedFps = Math.max(15, Math.min(120, opts.targetFps || 60));
        const frameIntervalMs = 1000 / clampedFps;
        this.targetBufferMs = opts.isPreview
            ? Math.round(Math.min(36, Math.max(18, frameIntervalMs * 1.25)))
            : Math.round(Math.min(48, Math.max(24, frameIntervalMs * 1.6)));
    }

    get size(): number {
        return this.queue.length;
    }

    get bufferTargetMs(): number {
        return this.targetBufferMs;
    }

    enqueue(frame: T, nowMs: number, hidden: boolean): void {
        if (hidden) {
            for (const queued of this.queue) {
                queued.close();
            }
            this.queue = [frame];
            this.clockInitialized = false;
            this.hasPresentedFirst = false;
            this.lastMediaMs = frame.timestamp / 1000;
            return;
        }

        const mediaMs = frame.timestamp / 1000;
        const arrivalOffset = nowMs - mediaMs;

        if (!this.clockInitialized || mediaMs < this.lastMediaMs - 50 || mediaMs - this.lastMediaMs > 1000) {
            if (!this.clockInitialized || mediaMs < this.lastMediaMs - 50) {
                for (const queued of this.queue) {
                    queued.close();
                }
                this.queue = [];
            }
            this.baselineArrivalOffsetMs = arrivalOffset;
            this.clockOffsetMs = arrivalOffset + this.targetBufferMs;
            this.clockInitialized = true;
        } else {
            if (arrivalOffset < this.baselineArrivalOffsetMs) {
                this.baselineArrivalOffsetMs += (arrivalOffset - this.baselineArrivalOffsetMs) * 0.15;
            } else {
                this.baselineArrivalOffsetMs += (arrivalOffset - this.baselineArrivalOffsetMs) * 0.005;
            }
            const desiredOffset = this.baselineArrivalOffsetMs + this.targetBufferMs;
            const err = desiredOffset - this.clockOffsetMs;
            if (Math.abs(err) > DRIFT_HARD_RESET_MS) {
                this.clockOffsetMs = desiredOffset;
            } else {
                this.clockOffsetMs += Math.max(-MAX_SLEW_PER_FRAME_MS, Math.min(MAX_SLEW_PER_FRAME_MS, err * 0.05));
            }
        }

        this.lastMediaMs = mediaMs;
        this.queue.push(frame);

        if (this.queue.length > MAX_QUEUE_FRAMES) {
            while (this.queue.length > 2) {
                const dropped = this.queue.shift();
                dropped?.close();
            }
            this.clockOffsetMs = this.baselineArrivalOffsetMs + this.targetBufferMs;
        }
    }

    popFrameForVsync(rafNowMs: number): T | null {
        if (this.lastRafMs > 0) {
            const dt = rafNowMs - this.lastRafMs;
            if (dt >= 2 && dt <= 40) {
                this.vsyncMs =
                    this.rafSamples === 0
                        ? dt
                        : this.rafSamples < 8
                          ? this.vsyncMs * 0.5 + dt * 0.5
                          : this.vsyncMs * 0.9 + dt * 0.1;
                this.rafSamples++;
            }
        }
        this.lastRafMs = rafNowMs;

        if (this.queue.length === 0) return null;

        if (!this.hasPresentedFirst) {
            this.hasPresentedFirst = true;
            return this.queue.shift() ?? null;
        }

        const halfVsync = this.vsyncMs * 0.5;
        const first = this.queue[0];
        if (first.timestamp / 1000 + this.clockOffsetMs > rafNowMs + halfVsync) {
            return null;
        }

        let selected = this.queue.shift()!;
        // Only drop a frame to catch up if the NEXT frame is already meaningfully overdue
        // (avoids 1-frame drops when slow clock slewing crosses a VSync phase boundary at 60Hz).
        const catchupCutoffMs = rafNowMs - Math.max(4, halfVsync * 0.5);
        while (this.queue.length > 0) {
            const next = this.queue[0];
            if (next.timestamp / 1000 + this.clockOffsetMs <= catchupCutoffMs) {
                selected.close();
                selected = this.queue.shift()!;
            } else {
                break;
            }
        }

        return selected;
    }

    clear(): void {
        for (const queued of this.queue) {
            queued.close();
        }
        this.queue = [];
        this.clockInitialized = false;
        this.hasPresentedFirst = false;
        this.lastRafMs = 0;
        this.rafSamples = 0;
    }
}
