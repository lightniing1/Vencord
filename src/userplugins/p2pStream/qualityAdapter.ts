/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
    nextHigherQuality,
    QUALITY_MAXRATE_KBPS,
    QUALITY_RANK,
    type StreamQualityPreset,
} from "./protocol";

export const DC_FRAG_MAGIC = 0x5032;
export const DC_MSG_TYPE_PROBE = 5;

export interface ResolvedQualityAdaptConfig {
    backoffMs: readonly number[];
    cleanWindowMs: number;
    fastCleanWindowMs: number;
    checkIntervalMs: number;
    cooldownMs: number;
    regressionWindowMs: number;
    minPeerAgeMs: number;
    videoRateWindowMs: number;
    probeDurationMs: number;
    probeTickMs: number;
    probeSettleMs: number;
    probeRateMultiplier: number;
    probeChunkBytes: number;
    probeMinBytesPerTick: number;
    probeOverheadKbps: number;
    probePreMaxBufferedBytes: number;
    probeAbortQueueMs: number;
    probeDrainQueueMs: number;
    probeAbortMinBytes: number;
    probeAbortMaxBytes: number;
    probeDrainMinBytes: number;
    probeDrainMaxBytes: number;
    probeAbortBufferedBytes?: number;
    probeDrainMaxBufferedBytes?: number;
    probeRttRelTolerance: number;
    probeRttAbsToleranceMs: number;
}

export type QualityAdaptConfig = Partial<ResolvedQualityAdaptConfig>;

export const DEFAULT_QUALITY_ADAPT_CONFIG: ResolvedQualityAdaptConfig = {
    backoffMs: [60_000, 180_000, 600_000],
    cleanWindowMs: 60_000,
    fastCleanWindowMs: 8_000,
    checkIntervalMs: 5_000,
    cooldownMs: 20_000,
    regressionWindowMs: 45_000,
    minPeerAgeMs: 5_000,
    videoRateWindowMs: 2_000,
    probeDurationMs: 500,
    probeTickMs: 20,
    probeSettleMs: 40,
    probeRateMultiplier: 1.05,
    probeChunkBytes: 12_000,
    probeMinBytesPerTick: 2_500,
    probeOverheadKbps: 250,
    probePreMaxBufferedBytes: 131_072,
    probeAbortQueueMs: 160,
    probeDrainQueueMs: 65,
    probeAbortMinBytes: 140_000,
    probeAbortMaxBytes: 655_360,
    probeDrainMinBytes: 65_536,
    probeDrainMaxBytes: 262_144,
    probeRttRelTolerance: 1.5,
    probeRttAbsToleranceMs: 40,
};

const PROBE_BDP_MAX_RTT_MS = 250;
const PROBE_BDP_ABORT_MAX_BYTES = 1_572_864; // 1.5 MiB (< 2.5 MiB DC_BACKPRESSURE_LIMIT_BYTES)
const PROBE_BDP_DRAIN_MAX_BYTES = 1_048_576; // 1.0 MiB
const PROBE_PRE_BDP_MAX_BYTES = 524_288; // 512 KiB

/** Computes bitrate- and RTT/BDP-scaled DataChannel abort and drain thresholds for a target quality tier. */
export function computeProbeBufferLimits(
    targetQuality: StreamQualityPreset,
    config: ResolvedQualityAdaptConfig = DEFAULT_QUALITY_ADAPT_CONFIG,
    rttMs?: number
): { abortBytes: number; drainBytes: number } {
    const bytesPerMs = QUALITY_MAXRATE_KBPS[targetQuality] / 8;
    const baseAbort = Math.max(
        config.probeAbortMinBytes,
        Math.min(config.probeAbortMaxBytes, Math.round(bytesPerMs * config.probeAbortQueueMs))
    );
    const baseDrain = Math.max(
        config.probeDrainMinBytes,
        Math.min(config.probeDrainMaxBytes, Math.round(bytesPerMs * config.probeDrainQueueMs))
    );
    let bdpAbort = baseAbort;
    let bdpDrain = baseDrain;
    if (typeof rttMs === "number" && Number.isFinite(rttMs) && rttMs > 0) {
        const bdpBytes = bytesPerMs * Math.min(PROBE_BDP_MAX_RTT_MS, rttMs);
        const abortCap =
            config.probeAbortMaxBytes === DEFAULT_QUALITY_ADAPT_CONFIG.probeAbortMaxBytes
                ? PROBE_BDP_ABORT_MAX_BYTES
                : config.probeAbortMaxBytes;
        const drainCap =
            config.probeDrainMaxBytes === DEFAULT_QUALITY_ADAPT_CONFIG.probeDrainMaxBytes
                ? PROBE_BDP_DRAIN_MAX_BYTES
                : config.probeDrainMaxBytes;
        bdpAbort = Math.max(baseAbort, Math.min(abortCap, Math.round(bdpBytes * 2.0)));
        bdpDrain = Math.max(baseDrain, Math.min(drainCap, Math.round(bdpBytes * 1.25)));
    }
    const abortBytes = config.probeAbortBufferedBytes ?? bdpAbort;
    const drainBytes = config.probeDrainMaxBufferedBytes ?? bdpDrain;
    return { abortBytes, drainBytes };
}

/** Computes the pre-probe idle buffer ceiling, scaled up for high-RTT/BDP links when using default config. */
export function computePreProbeMaxBufferedBytes(
    currentQuality: StreamQualityPreset | null,
    config: ResolvedQualityAdaptConfig = DEFAULT_QUALITY_ADAPT_CONFIG,
    rttMs?: number | null
): number {
    const base = config.probePreMaxBufferedBytes;
    if (
        base !== DEFAULT_QUALITY_ADAPT_CONFIG.probePreMaxBufferedBytes ||
        !currentQuality ||
        typeof rttMs !== "number" ||
        !Number.isFinite(rttMs) ||
        rttMs <= 0
    ) {
        return base;
    }
    const bytesPerMs = QUALITY_MAXRATE_KBPS[currentQuality] / 8;
    const bdpBytes = bytesPerMs * Math.min(PROBE_BDP_MAX_RTT_MS, rttMs);
    return Math.max(base, Math.min(PROBE_PRE_BDP_MAX_BYTES, Math.round(bdpBytes * 1.1)));
}

export interface ProbePeerHandle {
    viewerId: string;
    connectedAt: number;
    isHealthy(): boolean;
    isConnecting(): boolean;
    getBufferedAmount(): number;
    getBackpressureDrops(): number;
    sendProbePacket(pkt: Uint8Array<ArrayBuffer>): boolean;
    getRttMs(): Promise<number | null>;
    getBaselineRttMs(): number | null;
    updateRttSample(rttMs: number | null): void;
    resetBaselineRtt(rttMs: number): void;
}

export type ProbeResult =
    | {
          ok: true;
          fromQuality: StreamQualityPreset;
          targetQuality: StreamQualityPreset;
          maxBuffered: number;
          maxRttMs: number | null;
      }
    | {
          ok: false;
          cancelled: boolean;
          reason: string;
          targetQuality: StreamQualityPreset | null;
          maxBuffered: number;
          maxRttMs: number | null;
      };

/** Builds a disposable DataChannel padding packet with magic header and incompressible pattern bytes. */
export function buildProbeChunk(sizeBytes: number): Uint8Array<ArrayBuffer> {
    const len = Math.max(4, Math.trunc(sizeBytes));
    const pkt = new Uint8Array(len);
    pkt[0] = DC_FRAG_MAGIC & 0xff;
    pkt[1] = (DC_FRAG_MAGIC >>> 8) & 0xff;
    pkt[2] = 0x00;
    pkt[3] = DC_MSG_TYPE_PROBE;
    for (let i = 4; i < len; i++) {
        pkt[i] = (i * 31 + 17) & 0xff;
    }
    return pkt;
}

/** Calculates per-tick dummy probe bytes needed to bring total send rate up to the target tier. */
export function computeProbeBytesPerTick(
    fromQuality: StreamQualityPreset,
    targetQuality: StreamQualityPreset,
    measuredVideoKbps: number,
    tickMs: number,
    rateMultiplier = DEFAULT_QUALITY_ADAPT_CONFIG.probeRateMultiplier,
    minBytesPerTick = DEFAULT_QUALITY_ADAPT_CONFIG.probeMinBytesPerTick,
    overheadKbps = DEFAULT_QUALITY_ADAPT_CONFIG.probeOverheadKbps
): number {
    const targetProbeKbps = QUALITY_MAXRATE_KBPS[targetQuality] * rateMultiplier + Math.max(0, overheadKbps);
    const deltaKbps = Math.max(0, QUALITY_MAXRATE_KBPS[targetQuality] - QUALITY_MAXRATE_KBPS[fromQuality]);
    const minFloorKbps = Math.max(1_000, Math.min(deltaKbps * 0.25, 2_000));
    const probeAddKbps = Math.max(minFloorKbps, targetProbeKbps - Math.max(0, measuredVideoKbps));
    return Math.max(minBytesPerTick, Math.round(((probeAddKbps * 1000) / 8) * (tickMs / 1000)));
}

/** Updates a baseline RTT estimate while flooring tiny/0ms values so normal jitter doesn't falsely fail probes. */
export function updateBaselineRttValue(prev: number | null, sampleMs: number | null): number | null {
    if (sampleMs === null || !Number.isFinite(sampleMs)) return prev;
    const eff = Math.max(5, sampleMs);
    if (prev === null) return eff;
    return eff < prev ? eff : prev + (eff - prev) * 0.05;
}

/** Returns true when current RTT exceeds the baseline by more than both relative and absolute tolerances. */
export function isRttElevated(
    currentRttMs: number | null,
    baselineRttMs: number | null,
    relTol = DEFAULT_QUALITY_ADAPT_CONFIG.probeRttRelTolerance,
    absTolMs = DEFAULT_QUALITY_ADAPT_CONFIG.probeRttAbsToleranceMs
): boolean {
    if (currentRttMs === null || baselineRttMs === null) return false;
    return currentRttMs > Math.max(baselineRttMs * relTol, baselineRttMs + absTolMs);
}

/**
 * Pure state machine + DataChannel pre-probe runner for automatic stream quality recovery.
 * Enforces hysteresis clean windows, capped exponential backoff, bottleneck-viewer-left fast recovery,
 * and a silent padding burst before requesting an FFmpeg quality step-up.
 */
export class QualityUpgradeController {
    private readonly config: ResolvedQualityAdaptConfig;
    private readonly nowFn: () => number;
    private readonly sleepFn: (ms: number) => Promise<void>;

    private currentQuality: StreamQualityPreset | null = null;
    private initialQuality: StreamQualityPreset | null = null;
    private lastQualityAdaptAt = 0;
    private lastStepUpAt = 0;
    private lastCongestionAt = 0;
    private upgradeFailCount = 0;
    private nextUpgradeEligibleAt = 0;
    private fastRecoveryPending = false;
    private probeRunning = false;
    private probeGen = 0;
    private recentVideoBytes: Array<{ t: number; bytes: number }> = [];
    private lastPreRttByPeer = new Map<string, number>();

    constructor(
        config?: QualityAdaptConfig,
        nowFn: () => number = () => performance.now(),
        sleepFn: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))
    ) {
        this.config = { ...DEFAULT_QUALITY_ADAPT_CONFIG, ...config };
        this.nowFn = nowFn;
        this.sleepFn = sleepFn;
    }

    /** Seeds missing quality fields from async status without overwriting authoritative controller state. */
    syncQuality(current: StreamQualityPreset | null, initial: StreamQualityPreset | null): void {
        if (this.currentQuality === null && current !== null) {
            this.currentQuality = current;
        }
        if (this.initialQuality === null && initial !== null) {
            this.initialQuality = initial;
        }
    }

    getCurrentQuality(): StreamQualityPreset | null {
        return this.currentQuality;
    }

    getInitialQuality(): StreamQualityPreset | null {
        return this.initialQuality;
    }

    getUpgradeFailCount(): number {
        return this.upgradeFailCount;
    }

    getNextUpgradeEligibleAt(): number {
        return this.nextUpgradeEligibleAt;
    }

    isFastRecoveryPending(): boolean {
        return this.fastRecoveryPending;
    }

    isProbeRunning(): boolean {
        return this.probeRunning;
    }

    getNextTargetQuality(): StreamQualityPreset | null {
        if (!this.currentQuality || !this.initialQuality) return null;
        const next = nextHigherQuality(this.currentQuality);
        if (!next) return null;
        return QUALITY_RANK[next] <= QUALITY_RANK[this.initialQuality] ? next : null;
    }

    isSteppedDown(): boolean {
        return this.getNextTargetQuality() !== null;
    }

    recordVideoBytes(bytes: number, now = this.nowFn()): void {
        if (bytes > 0) {
            this.recentVideoBytes.push({ t: now, bytes });
        }
        this.pruneVideoBytes(now);
    }

    getMeasuredVideoKbps(now = this.nowFn()): number {
        this.pruneVideoBytes(now);
        if (this.recentVideoBytes.length === 0) return 0;
        let sumBytes = 0;
        for (const entry of this.recentVideoBytes) {
            sumBytes += entry.bytes;
        }
        const spanMs = Math.min(this.config.videoRateWindowMs, Math.max(500, now - this.recentVideoBytes[0].t));
        return (sumBytes * 8) / spanMs;
    }

    private pruneVideoBytes(now: number): void {
        const cutoff = now - this.config.videoRateWindowMs;
        while (this.recentVideoBytes.length > 0 && this.recentVideoBytes[0].t < cutoff) {
            this.recentVideoBytes.shift();
        }
    }

    recordCongestionSignal(now = this.nowFn()): void {
        this.lastCongestionAt = now;
        this.fastRecoveryPending = false;
    }

    onStepDown(fromQuality: StreamQualityPreset, toQuality: StreamQualityPreset, now = this.nowFn()): void {
        this.probeGen++;
        if (!this.initialQuality) {
            this.initialQuality = fromQuality;
        }
        this.currentQuality = toQuality;
        this.lastCongestionAt = now;
        this.lastQualityAdaptAt = now;
        this.fastRecoveryPending = false;

        if (this.lastStepUpAt > 0 && now - this.lastStepUpAt < this.config.regressionWindowMs) {
            this.upgradeFailCount = Math.min(this.upgradeFailCount + 1, this.config.backoffMs.length - 1);
        } else {
            this.upgradeFailCount = 0;
        }
        this.nextUpgradeEligibleAt = now + this.config.backoffMs[this.upgradeFailCount];
    }

    onStepUp(fromQuality: StreamQualityPreset, toQuality: StreamQualityPreset, now = this.nowFn()): void {
        void fromQuality;
        this.currentQuality = toQuality;
        this.lastQualityAdaptAt = now;
        this.lastStepUpAt = now;
        this.fastRecoveryPending = false;

        if (this.getNextTargetQuality() !== null) {
            this.nextUpgradeEligibleAt = now + this.config.backoffMs[0];
        } else {
            // Keep upgradeFailCount until regressionWindowMs elapses cleanly so quick regressions keep escalating.
            this.nextUpgradeEligibleAt = 0;
        }
    }

    onIdleReset(restoredQuality: StreamQualityPreset | null): void {
        this.probeGen++;
        this.currentQuality = restoredQuality ?? this.initialQuality;
        this.upgradeFailCount = 0;
        this.nextUpgradeEligibleAt = 0;
        this.fastRecoveryPending = false;
        this.lastStepUpAt = 0;
        this.lastCongestionAt = 0;
        this.lastQualityAdaptAt = 0;
        this.lastPreRttByPeer.clear();
    }

    onBottleneckPeerLeft(remainingHasBottleneck: boolean, now = this.nowFn()): void {
        if (!remainingHasBottleneck && this.isSteppedDown()) {
            this.upgradeFailCount = 0;
            this.fastRecoveryPending = true;
            this.nextUpgradeEligibleAt = now + this.config.fastCleanWindowMs;
        }
    }

    prunePeer(viewerId: string): void {
        this.lastPreRttByPeer.delete(viewerId);
    }

    cancelProbe(): void {
        this.probeGen++;
    }

    applyBackoff(): void {
        this.upgradeFailCount = Math.min(this.upgradeFailCount + 1, this.config.backoffMs.length - 1);
        this.nextUpgradeEligibleAt = this.nowFn() + this.config.backoffMs[this.upgradeFailCount];
    }

    canStartProbe(peers: readonly ProbePeerHandle[], now = this.nowFn()): boolean {
        if (this.probeRunning || !this.isSteppedDown()) return false;
        if (now < this.nextUpgradeEligibleAt) return false;

        const minCooldown = this.fastRecoveryPending ? this.config.fastCleanWindowMs : this.config.cooldownMs;
        if (this.lastQualityAdaptAt > 0 && now - this.lastQualityAdaptAt < minCooldown) {
            return false;
        }

        const requiredClean = this.fastRecoveryPending ? this.config.fastCleanWindowMs : this.config.cleanWindowMs;
        if (this.lastCongestionAt > 0 && now - this.lastCongestionAt < requiredClean) {
            return false;
        }

        if (peers.length === 0) return false;
        for (const peer of peers) {
            if (peer.isConnecting()) return false;
            if (!peer.isHealthy()) return false;
            if (now - peer.connectedAt < this.config.minPeerAgeMs) return false;
            const preMaxBytes = computePreProbeMaxBufferedBytes(
                this.currentQuality,
                this.config,
                peer.getBaselineRttMs()
            );
            if (peer.getBufferedAmount() > preMaxBytes) return false;
        }
        return true;
    }

    private recordProbeFailure(reason: string, targetQuality: StreamQualityPreset, maxBuffered: number, maxRttMs: number | null): ProbeResult {
        this.upgradeFailCount = Math.min(this.upgradeFailCount + 1, this.config.backoffMs.length - 1);
        this.nextUpgradeEligibleAt = this.nowFn() + this.config.backoffMs[this.upgradeFailCount];
        return { ok: false, cancelled: false, reason, targetQuality, maxBuffered, maxRttMs };
    }

    async runProbe(peers: readonly ProbePeerHandle[], isStillActive: () => boolean): Promise<ProbeResult> {
        const fromQuality = this.currentQuality;
        const targetQuality = this.getNextTargetQuality();
        if (this.probeRunning || !fromQuality || !targetQuality || peers.length === 0) {
            return { ok: false, cancelled: true, reason: "not_eligible", targetQuality, maxBuffered: 0, maxRttMs: null };
        }

        this.probeRunning = true;
        const myGen = ++this.probeGen;
        const isCancelled = () => myGen !== this.probeGen || !isStillActive();
        const wasFastRecovery = this.fastRecoveryPending;
        const congestionBefore = this.lastCongestionAt;
        let maxBuffered = 0;
        let maxRttMs: number | null = null;
        let maxBaselineRttMs = 0;

        const cancelledResult = (reason: string): ProbeResult => {
            if (wasFastRecovery && this.lastCongestionAt === congestionBefore) {
                this.fastRecoveryPending = true;
            }
            return { ok: false, cancelled: true, reason, targetQuality, maxBuffered, maxRttMs };
        };

        try {
            if (this.lastStepUpAt > 0 && this.nowFn() - this.lastStepUpAt >= this.config.regressionWindowMs) {
                this.upgradeFailCount = 0;
                this.lastStepUpAt = 0;
            }
            this.fastRecoveryPending = false;

            const startDrops = new Map<string, number>();
            for (const peer of peers) {
                startDrops.set(peer.viewerId, peer.getBackpressureDrops());
            }

            // Pre-probe RTT check: avoid bursting if any peer already shows elevated latency
            const peerPreRttMs = new Map<string, number>();
            for (const peer of peers) {
                const rtt = await peer.getRttMs();
                if (isCancelled()) {
                    return cancelledResult("cancelled");
                }
                if (rtt !== null) {
                    peerPreRttMs.set(peer.viewerId, rtt);
                    if (maxRttMs === null || rtt > maxRttMs) {
                        maxRttMs = rtt;
                    }
                }
                const prevBaseline = peer.getBaselineRttMs();
                const elevated =
                    prevBaseline !== null &&
                    isRttElevated(
                        rtt,
                        prevBaseline,
                        this.config.probeRttRelTolerance,
                        this.config.probeRttAbsToleranceMs
                    );
                if (elevated && rtt !== null) {
                    const prevPreRtt = this.lastPreRttByPeer.get(peer.viewerId);
                    this.lastPreRttByPeer.set(peer.viewerId, rtt);
                    const preMaxBytes = computePreProbeMaxBufferedBytes(
                        this.currentQuality,
                        this.config,
                        Math.max(prevBaseline, rtt)
                    );
                    // Stable elevated RTT across consecutive clean pre-probes indicates a permanent route shift (e.g. VPN)
                    if (
                        prevPreRtt !== undefined &&
                        peer.getBufferedAmount() <= preMaxBytes &&
                        Math.abs(rtt - prevPreRtt) <= Math.max(15, prevPreRtt * 0.25)
                    ) {
                        peer.resetBaselineRtt(rtt);
                    } else {
                        return this.recordProbeFailure("rtt_elevated_pre_probe", targetQuality, maxBuffered, maxRttMs);
                    }
                } else {
                    if (rtt !== null) {
                        this.lastPreRttByPeer.set(peer.viewerId, rtt);
                    }
                    peer.updateRttSample(rtt);
                }
                const curBaseline = peer.getBaselineRttMs();
                if (curBaseline !== null && curBaseline > maxBaselineRttMs) {
                    maxBaselineRttMs = curBaseline;
                }
            }

            const peerLimits = new Map<string, { abortBytes: number; drainBytes: number }>();
            for (const peer of peers) {
                const peerRttMs = peer.getBaselineRttMs() ?? peerPreRttMs.get(peer.viewerId) ?? undefined;
                peerLimits.set(peer.viewerId, computeProbeBufferLimits(targetQuality, this.config, peerRttMs));
            }
            const effectiveRttMs = maxBaselineRttMs > 0 ? maxBaselineRttMs : (maxRttMs ?? 0);

            const measuredVideoKbps = this.getMeasuredVideoKbps(this.nowFn());
            const bytesPerTick = computeProbeBytesPerTick(
                fromQuality,
                targetQuality,
                measuredVideoKbps,
                this.config.probeTickMs,
                this.config.probeRateMultiplier,
                this.config.probeMinBytesPerTick,
                this.config.probeOverheadKbps
            );
            const chunkSize = Math.max(4, this.config.probeChunkBytes);
            const fullChunks = Math.floor(bytesPerTick / chunkSize);
            const remainder = bytesPerTick % chunkSize;
            const fullPacket = fullChunks > 0 ? buildProbeChunk(chunkSize) : null;
            const remPacket = remainder > 0 ? buildProbeChunk(Math.max(4, remainder)) : null;

            const ticks = Math.max(1, Math.round(this.config.probeDurationMs / this.config.probeTickMs));
            const probeStart = this.nowFn();
            let sentTicks = 0;
            for (let tick = 0; tick < ticks; tick++) {
                if (tick > 0 && this.nowFn() - probeStart >= this.config.probeDurationMs + this.config.probeTickMs * 2) {
                    if (sentTicks < Math.ceil(ticks * 0.75)) {
                        return cancelledResult("probe_stalled");
                    }
                    break;
                }
                if (isCancelled()) {
                    return cancelledResult("cancelled");
                }

                for (const peer of peers) {
                    if (!peer.isHealthy()) {
                        return cancelledResult("peer_unhealthy");
                    }
                    const dropsBefore = startDrops.get(peer.viewerId) ?? 0;
                    if (peer.getBackpressureDrops() > dropsBefore) {
                        return this.recordProbeFailure("video_drop_during_probe", targetQuality, maxBuffered, maxRttMs);
                    }
                    const buffered = peer.getBufferedAmount();
                    if (buffered > maxBuffered) maxBuffered = buffered;
                    const limits = peerLimits.get(peer.viewerId)!;
                    if (buffered > limits.abortBytes) {
                        return this.recordProbeFailure("buffer_backpressure", targetQuality, maxBuffered, maxRttMs);
                    }
                }

                for (const peer of peers) {
                    if (fullPacket) {
                        for (let c = 0; c < fullChunks; c++) {
                            if (!peer.sendProbePacket(fullPacket)) {
                                return this.recordProbeFailure("send_error", targetQuality, maxBuffered, maxRttMs);
                            }
                        }
                    }
                    if (remPacket && !peer.sendProbePacket(remPacket)) {
                        return this.recordProbeFailure("send_error", targetQuality, maxBuffered, maxRttMs);
                    }
                }
                sentTicks++;

                if (tick < ticks - 1) {
                    const nextTickAt = probeStart + (tick + 1) * this.config.probeTickMs;
                    const waitMs = nextTickAt - this.nowFn();
                    if (waitMs > 0) {
                        await this.sleepFn(waitMs);
                    }
                }
            }

            const settleMs = Math.max(
                this.config.probeSettleMs,
                Math.min(250, Math.round(effectiveRttMs * 1.25))
            );
            await this.sleepFn(settleMs);
            if (isCancelled()) {
                return cancelledResult("cancelled");
            }

            for (const peer of peers) {
                if (!peer.isHealthy()) {
                    return cancelledResult("peer_unhealthy");
                }
                const dropsBefore = startDrops.get(peer.viewerId) ?? 0;
                if (peer.getBackpressureDrops() > dropsBefore) {
                    return this.recordProbeFailure("video_drop_during_probe", targetQuality, maxBuffered, maxRttMs);
                }
                const buffered = peer.getBufferedAmount();
                if (buffered > maxBuffered) maxBuffered = buffered;
                const limits = peerLimits.get(peer.viewerId)!;
                if (buffered > limits.drainBytes) {
                    return this.recordProbeFailure("buffer_did_not_drain", targetQuality, maxBuffered, maxRttMs);
                }

                const postRtt = await peer.getRttMs();
                if (isCancelled()) {
                    return cancelledResult("cancelled");
                }
                if (postRtt !== null && (maxRttMs === null || postRtt > maxRttMs)) {
                    maxRttMs = postRtt;
                }
                const elevated = isRttElevated(
                    postRtt,
                    peer.getBaselineRttMs(),
                    this.config.probeRttRelTolerance,
                    this.config.probeRttAbsToleranceMs
                );
                if (!elevated) {
                    peer.updateRttSample(postRtt);
                } else {
                    return this.recordProbeFailure("rtt_spike", targetQuality, maxBuffered, maxRttMs);
                }
            }

            return { ok: true, fromQuality, targetQuality, maxBuffered, maxRttMs };
        } finally {
            this.probeRunning = false;
        }
    }
}
