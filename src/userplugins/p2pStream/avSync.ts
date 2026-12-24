/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export interface VideoPlayoutClock {
    /** Media presentation timestamp (ms) currently aligned with `perfNowMs`. */
    mediaPtsMs: number;
    /** `performance.now()` (ms) corresponding to `mediaPtsMs`. */
    perfNowMs: number;
}

export interface AudioSyncPlan {
    action: "play" | "drop";
    playTimeSec: number;
    playbackRate: number;
    applyFadeIn: boolean;
    hardResync: boolean;
    driftMs: number;
}

export interface AudioSyncOptions {
    hasBFrames?: boolean;
    deadbandMs?: number;
    hardResyncMs?: number;
    maxBufferSec?: number;
    initialCushionSec?: number;
    maxRateDelta?: number;
}

/**
 * Pure A/V lip-sync scheduler aligning decoded Opus packets onto `AudioContext.currentTime`
 * against the video renderer's shared presentation clock (`FramePacer.getPlayoutClock()`).
 *
 * Follows ITU-R BT.1359 tolerances:
 * - ±40 ms deadband: zero intervention (bit-exact `playbackRate = 1.0`).
 * - 40..140 ms drift: gentle ±1.5% rate nudge (inaudible pitch, avoids clicks/pops).
 * - >140 ms drift or underrun: hard re-anchor with a 2 ms fade-in ramp.
 * - Static VFR pauses: advances smoothly via `perfNowMs` extrapolation without stalling audio.
 */
export class AudioSyncScheduler {
    private readonly deadbandSec: number;
    private readonly hardResyncSec: number;
    private readonly maxBufferSec: number;
    private readonly initialCushionSec: number;
    private readonly maxRateDelta: number;
    private nextPlayTimeSec = 0;

    constructor(opts: AudioSyncOptions = {}) {
        const hasBFrames = Boolean(opts.hasBFrames);
        this.deadbandSec = (opts.deadbandMs ?? 40) / 1000;
        this.hardResyncSec = (opts.hardResyncMs ?? 140) / 1000;
        this.maxBufferSec = opts.maxBufferSec ?? (hasBFrames ? 1.1 : 0.45);
        this.initialCushionSec = opts.initialCushionSec ?? (hasBFrames ? 0.16 : 0.045);
        this.maxRateDelta = opts.maxRateDelta ?? 0.015;
    }

    get scheduledPlayTimeSec(): number {
        return this.nextPlayTimeSec;
    }

    planPacket(
        audioPtsMs: number,
        durationSec: number,
        ctxNowSec: number,
        perfNowMs: number,
        outputLatencySec: number,
        videoClock: VideoPlayoutClock | null
    ): AudioSyncPlan {
        const safeDur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0.02;
        const safeOutLat =
            Number.isFinite(outputLatencySec) && outputLatencySec > 0
                ? Math.min(0.25, outputLatencySec)
                : 0;

        if (videoClock === null) {
            if (this.nextPlayTimeSec > ctxNowSec + this.maxBufferSec) {
                return { action: "drop", playTimeSec: 0, playbackRate: 1, applyFadeIn: false, hardResync: false, driftMs: 0 };
            }
            let applyFadeIn = false;
            if (this.nextPlayTimeSec === 0 || this.nextPlayTimeSec < ctxNowSec + 0.005) {
                this.nextPlayTimeSec = ctxNowSec + this.initialCushionSec;
                applyFadeIn = true;
            }
            const playTimeSec = this.nextPlayTimeSec;
            this.nextPlayTimeSec += safeDur;
            return { action: "play", playTimeSec, playbackRate: 1, applyFadeIn, hardResync: false, driftMs: 0 };
        }

        const screenVideoPtsMs = videoClock.mediaPtsMs + Math.max(0, perfNowMs - videoClock.perfNowMs);
        const mediaLeadSec = (audioPtsMs - screenVideoPtsMs) / 1000;

        // Check media staleness BEFORE subtracting outputLatency so high Bluetooth latency hits the 35 ms floor instead of dropping to silence.
        if (mediaLeadSec < -0.15) {
            return {
                action: "drop",
                playTimeSec: 0,
                playbackRate: 1,
                applyFadeIn: false,
                hardResync: false,
                driftMs: Math.round(mediaLeadSec * 1000),
            };
        }

        const desiredSec = ctxNowSec + mediaLeadSec - safeOutLat;
        if (desiredSec > ctxNowSec + this.maxBufferSec) {
            return {
                action: "drop",
                playTimeSec: 0,
                playbackRate: 1,
                applyFadeIn: false,
                hardResync: false,
                driftMs: Math.round((desiredSec - ctxNowSec) * 1000),
            };
        }

        // Keep at least 35 ms scheduling floor so high Bluetooth outputLatency never triggers clicky underruns.
        const clampedTargetSec = Math.max(ctxNowSec + 0.035, Math.min(ctxNowSec + this.maxBufferSec, desiredSec));
        let applyFadeIn = false;
        let hardResync = false;
        let playbackRate = 1;
        let driftSec = 0;

        const isHardDrift =
            this.nextPlayTimeSec > 0 && Math.abs(clampedTargetSec - this.nextPlayTimeSec) > this.hardResyncSec;
        if (this.nextPlayTimeSec === 0 || this.nextPlayTimeSec < ctxNowSec + 0.005 || isHardDrift) {
            hardResync = isHardDrift;
            this.nextPlayTimeSec = clampedTargetSec;
            applyFadeIn = true;
            driftSec = 0;
        } else {
            driftSec = clampedTargetSec - this.nextPlayTimeSec;
            if (Math.abs(driftSec) > this.deadbandSec) {
                // desiredSec > nextPlayTimeSec (audio running early) -> slow slightly (<1.0) so playout moves later.
                // desiredSec < nextPlayTimeSec (audio running late)  -> speed slightly (>1.0) so playout catches up.
                playbackRate = driftSec > 0 ? 1 - this.maxRateDelta : 1 + this.maxRateDelta;
            }
        }

        const playTimeSec = this.nextPlayTimeSec;
        this.nextPlayTimeSec += safeDur / playbackRate;
        return {
            action: "play",
            playTimeSec,
            playbackRate,
            applyFadeIn,
            hardResync,
            driftMs: Math.round(driftSec * 1000),
        };
    }

    reset(): void {
        this.nextPlayTimeSec = 0;
    }
}
