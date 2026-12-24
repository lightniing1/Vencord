/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { DYNAMIC_FPS } from "./protocol";

export interface PaceableFrame {
    readonly timestamp: number;
    close(): void;
}

export interface FramePacerOptions {
    targetFps: number;
    isPreview: boolean;
    hasBFrames?: boolean;
}

const DRIFT_HARD_RESET_MS = 180;
const MAX_SLEW_PER_FRAME_MS = 0.25;
const MAX_QUEUE_SPAN_MS = 220;

/**
 * Adaptive PTS jitter buffer + VSync frame pacer for WebCodecs `VideoFrame` output.
 * Supports both fixed target FPS (15–240) and Dynamic/Uncapped VFR (`targetFps === 0`)
 * where buffer headroom adapts automatically to observed inter-frame cadence.
 * Always `.close()`s every superseded, dropped, overflowed, or cleared frame.
 */
export class FramePacer<T extends PaceableFrame> {
    private readonly isDynamic: boolean;
    private readonly isPreview: boolean;
    private readonly hasBFrames: boolean;
    private readonly baseFrameIntervalMs: number;
    private readonly initialBufferMs: number;
    private readonly maxQueueFrames: number;
    private targetBufferMs: number;
    private observedIntervalMs = 0;
    private jitterMs = 0;
    private lastArrivalMs = 0;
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
        this.isPreview = opts.isPreview;
        this.hasBFrames = Boolean(opts.hasBFrames);
        this.isDynamic = opts.targetFps === DYNAMIC_FPS;
        if (this.isDynamic) {
            this.baseFrameIntervalMs = 1000 / 60;
            this.targetBufferMs = this.hasBFrames
                ? opts.isPreview
                    ? 44
                    : 56
                : opts.isPreview
                  ? 20
                  : 28;
            this.maxQueueFrames = this.hasBFrames ? 28 : 20;
        } else {
            const clampedFps = Math.max(15, Math.min(240, opts.targetFps || 60));
            const frameIntervalMs = 1000 / clampedFps;
            this.baseFrameIntervalMs = frameIntervalMs;
            const minBuf = clampedFps > 60 ? (opts.isPreview ? 14 : 18) : opts.isPreview ? 18 : 24;
            const baseTarget = opts.isPreview
                ? Math.round(Math.min(36, Math.max(minBuf, frameIntervalMs * 1.25)))
                : Math.round(Math.min(48, Math.max(minBuf, frameIntervalMs * 1.6)));
            this.targetBufferMs = this.hasBFrames
                ? Math.max(baseTarget, Math.min(90, Math.round(frameIntervalMs * 2.5)))
                : baseTarget;
            const baseMaxQueue = Math.max(6, Math.min(24, Math.ceil(clampedFps * 0.1)));
            this.maxQueueFrames = this.hasBFrames ? Math.max(10, baseMaxQueue) : baseMaxQueue;
        }
        this.initialBufferMs = this.targetBufferMs;
    }

    /** Returns the shared media playout clock for A/V lip-sync once initialized. */
    getPlayoutClock(nowMs = performance.now()): { mediaPtsMs: number; perfNowMs: number } | null {
        if (!this.clockInitialized) return null;
        return { mediaPtsMs: nowMs - this.clockOffsetMs, perfNowMs: nowMs };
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
            this.jitterMs = 0;
            this.lastArrivalMs = 0;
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
            this.observedIntervalMs = 0;
            this.jitterMs = 0;
            this.targetBufferMs = this.initialBufferMs;
            this.baselineArrivalOffsetMs = arrivalOffset;
            this.clockOffsetMs = arrivalOffset + this.targetBufferMs;
            this.clockInitialized = true;
        } else {
            const rawDt = mediaMs - this.lastMediaMs;
            if (rawDt >= 3 && rawDt <= 80) {
                this.observedIntervalMs =
                    this.observedIntervalMs === 0
                        ? rawDt
                        : this.observedIntervalMs * 0.85 + rawDt * 0.15;
            }
            const cadenceBufferMs =
                this.isDynamic && this.observedIntervalMs > 0
                    ? this.hasBFrames
                        ? Math.round(Math.min(90, Math.max(this.isPreview ? 36 : 44, this.observedIntervalMs * 2.5)))
                        : this.isPreview
                          ? Math.round(Math.min(34, Math.max(14, this.observedIntervalMs * 1.25)))
                          : Math.round(Math.min(46, Math.max(20, this.observedIntervalMs * 1.6)))
                    : this.initialBufferMs;
            if (arrivalOffset < this.baselineArrivalOffsetMs) {
                this.baselineArrivalOffsetMs += (arrivalOffset - this.baselineArrivalOffsetMs) * 0.15;
            } else {
                this.baselineArrivalOffsetMs += (arrivalOffset - this.baselineArrivalOffsetMs) * 0.005;
            }
            const maxJitterCapMs = this.hasBFrames ? 240 : 120;
            const rawExcess = Math.max(0, Math.min(maxJitterCapMs, arrivalOffset - this.baselineArrivalOffsetMs));
            const arrivalDt = this.lastArrivalMs > 0 ? Math.max(0, nowMs - this.lastArrivalMs) : 0;
            if (!this.isPreview || this.hasBFrames) {
                if (rawExcess > this.jitterMs) {
                    this.jitterMs += (rawExcess - this.jitterMs) * 0.5;
                } else if (arrivalDt > 4) {
                    this.jitterMs *= Math.exp(-Math.min(100, arrivalDt) / 3000);
                }
                const jitterTarget = this.jitterMs > 6 ? this.jitterMs + 22 : 0;
                const cap = this.isPreview ? 160 : maxJitterCapMs;
                this.targetBufferMs = Math.round(Math.min(cap, Math.max(cadenceBufferMs, jitterTarget)));
            } else {
                this.targetBufferMs = cadenceBufferMs;
            }
            const desiredOffset = this.baselineArrivalOffsetMs + this.targetBufferMs;
            const err = desiredOffset - this.clockOffsetMs;
            if (Math.abs(err) > DRIFT_HARD_RESET_MS) {
                this.clockOffsetMs = desiredOffset;
            } else {
                const dtMedia = Math.max(4, Math.min(33.333, rawDt));
                if (err > 0) {
                    const maxSlewUp = Math.min(8.0, 4.0 * (dtMedia / 16.667));
                    this.clockOffsetMs += Math.min(maxSlewUp, err * 0.35);
                } else {
                    const maxSlewDown = Math.min(0.5, MAX_SLEW_PER_FRAME_MS * (dtMedia / 16.667));
                    this.clockOffsetMs += Math.max(-maxSlewDown, err * 0.05);
                }
            }
        }

        this.lastArrivalMs = nowMs;
        this.lastMediaMs = mediaMs;
        this.queue.push(frame);

        const spanMs =
            this.queue.length > 4
                ? (this.queue[this.queue.length - 1].timestamp - this.queue[0].timestamp) / 1000
                : 0;
        const maxSpanMs =
            this.isPreview && !this.hasBFrames
                ? MAX_QUEUE_SPAN_MS
                : Math.max(MAX_QUEUE_SPAN_MS, this.targetBufferMs + 160);
        const effectiveMaxQueue =
            this.isPreview && !this.hasBFrames
                ? this.maxQueueFrames
                : Math.max(
                      this.maxQueueFrames,
                      Math.min(
                          this.hasBFrames ? 36 : 28,
                          Math.ceil(
                              (this.targetBufferMs + 50) /
                                  Math.max(4, this.isDynamic ? this.observedIntervalMs || 16.667 : this.baseFrameIntervalMs)
                          )
                      )
                  );
        if (this.queue.length > effectiveMaxQueue || spanMs > maxSpanMs) {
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
        this.observedIntervalMs = 0;
        this.jitterMs = 0;
        this.lastArrivalMs = 0;
        this.targetBufferMs = this.initialBufferMs;
        this.lastRafMs = 0;
        this.rafSamples = 0;
    }
}
