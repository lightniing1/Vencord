/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";

import { readLocalFrameBridge } from "./frameBridgeReader";
import {
    type CodecSwitchResult,
    decodeQualityCode,
    DEFAULT_H264_CODEC,
    encodeQualityCode,
    FRAME_FLAG_AUDIO,
    FRAME_FLAG_BFRAMES,
    FRAME_FLAG_H264,
    FRAME_FLAG_KEYFRAME,
    type IceServersResponse,
    MAX_AUDIO_PACKET_BYTES,
    MAX_FRAME_BYTES,
    type PendingWebRtcJoin,
    type PollStreamOptions,
    type QualityStepDownResult,
    type StreamQualityPreset,
    type TransportTier,
    type VideoCodecKind,
    type WebRtcWatchOptions,
} from "./protocol";
import {
    DC_FRAG_MAGIC,
    DC_MSG_TYPE_PROBE,
    DEFAULT_QUALITY_ADAPT_CONFIG,
    type ProbePeerHandle,
    type QualityAdaptConfig,
    QualityUpgradeController,
    updateBaselineRttValue,
} from "./qualityAdapter";
import { p2pTelemetry } from "./telemetry";

const logger = new Logger("P2PStream:WebRTC");

// 20-byte DataChannel fragment header:
//   [0..1]   uint16 magic 0x5032 ("P2")
//   [2]      uint8  flags (bit 0 = keyframe)
//   [3]      uint8  msgType (0 = video fragment, 1 = EOS, 2 = audio, 3 = notice, 4 = req H.264, 5 = bandwidth probe)
//   [4..7]   uint32LE frameSeq
//   [8..9]   uint16LE fragIdx
//   [10..11] uint16LE fragCount (1..525)
//   [12..19] BigUInt64LE timestampUs
const DC_FRAG_HEADER_BYTES = 20;
const DC_AUDIO_HEADER_BYTES = 12;
const DC_MSG_TYPE_VIDEO = 0;
const DC_MSG_TYPE_EOS = 1;
const DC_MSG_TYPE_AUDIO = 2;
const DC_MSG_TYPE_NOTICE = 3;
const DC_MSG_TYPE_REQ_H264 = 4;
const DC_NOTICE_QUALITY_DOWNGRADED = 1;
const DC_NOTICE_CODEC_H264 = 2;
const DC_NOTICE_QUALITY_UPGRADED = 3;
const DC_NOTICE_WINDOW_STATE = 4;
const DC_EOS_PACKET = new Uint8Array([0x32, 0x50, 0x00, DC_MSG_TYPE_EOS]);
const DC_REQ_H264_PACKET = new Uint8Array([0x32, 0x50, 0x00, DC_MSG_TYPE_REQ_H264]);

function buildCodecH264Packet(hasBFrames?: boolean): Uint8Array<ArrayBuffer> {
    const bframeByte = hasBFrames === true ? 2 : hasBFrames === false ? 1 : 0;
    return new Uint8Array([0x32, 0x50, DC_NOTICE_CODEC_H264, DC_MSG_TYPE_NOTICE, bframeByte, 0]);
}

function buildWindowStatePacket(minimized: boolean): Uint8Array<ArrayBuffer> {
    return new Uint8Array([0x32, 0x50, DC_NOTICE_WINDOW_STATE, DC_MSG_TYPE_NOTICE, minimized ? 1 : 0, 0]);
}
const DC_MAX_PAYLOAD_BYTES = 16_000;
const DC_MAX_FRAGS_PER_FRAME = Math.ceil(MAX_FRAME_BYTES / DC_MAX_PAYLOAD_BYTES);
const DC_BACKPRESSURE_LIMIT_BYTES = 2_621_440;
const DC_BACKPRESSURE_RESUME_BYTES = 1_048_576;
const DC_AUDIO_BACKPRESSURE_LIMIT_BYTES = 65_536;
const MAX_HOST_WEBRTC_VIEWERS = 8;
const ADAPT_WINDOW_MS = 15_000;
const ADAPT_MIN_DROPS_PER_PEER = 3;
const ADAPT_MIN_SPAN_MS = 4_000;
const ADAPT_COOLDOWN_MS = 20_000;

function buildQualityNoticePacket(
    noticeType: number,
    toQuality: StreamQualityPreset,
    fromQuality: StreamQualityPreset
): Uint8Array<ArrayBuffer> {
    const pkt = new Uint8Array(6);
    const dv = new DataView(pkt.buffer, pkt.byteOffset, 6);
    dv.setUint16(0, DC_FRAG_MAGIC, true);
    dv.setUint8(2, noticeType);
    dv.setUint8(3, DC_MSG_TYPE_NOTICE);
    dv.setUint8(4, encodeQualityCode(toQuality));
    dv.setUint8(5, encodeQualityCode(fromQuality));
    return pkt;
}

function buildQualityDowngradedPacket(toQuality: StreamQualityPreset, fromQuality: StreamQualityPreset): Uint8Array<ArrayBuffer> {
    return buildQualityNoticePacket(DC_NOTICE_QUALITY_DOWNGRADED, toQuality, fromQuality);
}

function buildQualityUpgradedPacket(toQuality: StreamQualityPreset, fromQuality: StreamQualityPreset): Uint8Array<ArrayBuffer> {
    return buildQualityNoticePacket(DC_NOTICE_QUALITY_UPGRADED, toQuality, fromQuality);
}

export interface WebRtcMetaSnapshot {
    tier: TransportTier;
    rttMs: number | null;
    state: "connecting" | "reconnecting" | "connected" | "error";
    error?: string | null;
    activeCodec?: string;
}

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 2000, waitForRelay = false): Promise<void> {
    if (pc.iceGatheringState === "complete" || pc.signalingState === "closed") return Promise.resolve();
    const effectiveCap = waitForRelay ? Math.max(timeoutMs, 2500) : Math.min(timeoutMs, 1500);
    return new Promise(resolve => {
        let settled = false;
        let earlyTimer: ReturnType<typeof setTimeout> | null = null;
        const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (earlyTimer) {
                clearTimeout(earlyTimer);
                earlyTimer = null;
            }
            pc.removeEventListener("icegatheringstatechange", onState);
            pc.removeEventListener("signalingstatechange", onSignaling);
            pc.removeEventListener("icecandidate", onCandidate);
            resolve();
        };
        const onState = () => {
            if (pc.iceGatheringState === "complete") done();
        };
        const onSignaling = () => {
            if (pc.signalingState === "closed") done();
        };
        const onCandidate = (ev: RTCPeerConnectionIceEvent) => {
            if (earlyTimer || !ev.candidate?.candidate) return;
            const cand = ev.candidate.candidate;
            if ((waitForRelay && cand.includes(" typ relay")) || (!waitForRelay && cand.includes(" typ srflx"))) {
                earlyTimer = setTimeout(done, 250);
            }
        };
        const timer = setTimeout(done, effectiveCap);
        pc.addEventListener("icegatheringstatechange", onState);
        pc.addEventListener("signalingstatechange", onSignaling);
        pc.addEventListener("icecandidate", onCandidate);
    });
}

async function inspectIceStats(pc: RTCPeerConnection): Promise<{
    tier: TransportTier | null;
    candidateLocal?: string;
    candidateRemote?: string;
    protocol?: string;
    rttMs: number | null;
}> {
    try {
        const stats = await pc.getStats();
        let selectedPairId: string | undefined;
        stats.forEach((report: Record<string, unknown>) => {
            if (report.type === "transport" && typeof report.selectedCandidatePairId === "string") {
                selectedPairId = report.selectedCandidatePairId;
            }
        });

        type IcePairStats = {
            state?: string;
            nominated?: boolean;
            localCandidateId?: string;
            remoteCandidateId?: string;
            currentRoundTripTime?: number;
        };
        let activePair: IcePairStats | null = null;

        if (selectedPairId) {
            const direct = stats.get(selectedPairId) as Record<string, unknown> | undefined;
            if (direct && direct.type === "candidate-pair") {
                activePair = direct as IcePairStats;
            }
        }
        if (!activePair) {
            stats.forEach((report: Record<string, unknown>) => {
                if (report.type === "candidate-pair" && report.nominated && report.state === "succeeded") {
                    activePair = report as IcePairStats;
                }
            });
        }

        if (!activePair) {
            return { tier: null, rttMs: null };
        }

        const pair = activePair;
        const localCand = pair.localCandidateId
            ? (stats.get(pair.localCandidateId) as { candidateType?: string; protocol?: string } | undefined)
            : undefined;
        const remoteCand = pair.remoteCandidateId
            ? (stats.get(pair.remoteCandidateId) as { candidateType?: string; protocol?: string } | undefined)
            : undefined;

        const isRelay = localCand?.candidateType === "relay" || remoteCand?.candidateType === "relay";
        const rttMs =
            typeof pair.currentRoundTripTime === "number" && Number.isFinite(pair.currentRoundTripTime)
                ? Math.round(pair.currentRoundTripTime * 1000)
                : null;

        return {
            tier: isRelay ? "tier3_ice_turn" : "tier2_ice_p2p",
            candidateLocal: localCand?.candidateType,
            candidateRemote: remoteCand?.candidateType,
            protocol: localCand?.protocol ?? remoteCand?.protocol,
            rttMs,
        };
    } catch {
        return { tier: null, rttMs: null };
    }
}

export interface WebRtcHostDeps {
    getSignalingContext: () => PollStreamOptions | null;
    getIceServers: (opts: PollStreamOptions) => Promise<IceServersResponse>;
    submitWebRtcAnswer: (opts: {
        streamId: string;
        viewerId: string;
        joinNonce: string;
        sdpAnswer: string;
    }) => Promise<void>;
    acquireBridge: () => Promise<{ playerUrl: string; playerToken: string }>;
    releaseBridge: () => Promise<void>;
    onRequestQualityStepDown?: () => Promise<QualityStepDownResult>;
    onRequestQualityStepUp?: () => Promise<QualityStepDownResult>;
    onResetQualityIfIdle?: () => Promise<QualityStepDownResult>;
    getQualityState?: () => { current: StreamQualityPreset | null; initial: StreamQualityPreset | null };
    onRequestSwitchToH264?: (reason: string) => Promise<CodecSwitchResult>;
    onViewersChanged?: (viewerIds: string[]) => void;
    adaptConfig?: QualityAdaptConfig;
}

interface HostPeerEntry {
    viewerId: string;
    pc: RTCPeerConnection;
    dc: RTCDataChannel | null;
    audioDc: RTCDataChannel | null;
    needsKeyframe: boolean;
    frameSeq: number;
    connectedAt: number;
    dcOpenedAt: number | null;
    statsLogged: boolean;
    backpressureDrops: number;
    recentDropTimes: number[];
    peakBufferedBytes: number;
    causedDowngrade: boolean;
    baselineRttMs: number | null;
    handshakeTimer: ReturnType<typeof setTimeout> | null;
    disconnectTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Streamer-side WebRTC DataChannel host.
 * Shares ONE fetch loop against the streamer's local HTTP frame bridge and fans out fragmented
 * H.265 Access Units to every connected IPv4 / Cone-CGNAT / TURN viewer concurrently.
 */
export class WebRtcStreamHost {
    private readonly peers = new Map<string, HostPeerEntry>();
    private readonly deps: WebRtcHostDeps;
    private readonly qualityController: QualityUpgradeController;
    private readonly upgradeCheckIntervalMs: number;
    private closed = false;
    private frameLoopAbort: AbortController | null = null;
    private frameLoopRunning = false;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;
    private retryAttempts = 0;
    private bridgeOp: Promise<void> = Promise.resolve();
    private latestStaticKeyframe: { payload: Uint8Array; timestampUs: number; cachedAtPerfMs: number } | null = null;
    private latestAudioTimestampUs = 0;
    private hostFramesInWindow = 0;
    private hostDropsInWindow = 0;
    private hostWindowStartMs = 0;
    private hostEarlyHealthTimer: ReturnType<typeof setTimeout> | null = null;
    private hostHealthTimer: ReturnType<typeof setInterval> | null = null;
    private upgradeCheckTimer: ReturnType<typeof setInterval> | null = null;
    private adaptingQuality = false;
    private lastQualityAdaptAt = 0;
    private idleQualityResetTimer: ReturnType<typeof setTimeout> | null = null;
    private qualityChangeGen = 0;
    private activeCodec: VideoCodecKind = "hevc";
    private activeH264HasBFrames: boolean | undefined = undefined;
    private switchingToH264 = false;
    private windowMinimized = false;
    private lastReportedViewerKey = "";
    private readonly rttSeedPending = new Set<string>();

    constructor(deps: WebRtcHostDeps) {
        this.deps = deps;
        this.qualityController = new QualityUpgradeController(deps.adaptConfig);
        this.upgradeCheckIntervalMs =
            deps.adaptConfig?.checkIntervalMs ?? DEFAULT_QUALITY_ADAPT_CONFIG.checkIntervalMs;
    }

    getConnectedViewerIds(): string[] {
        const ids: string[] = [];
        for (const entry of this.peers.values()) {
            if (entry.dc && entry.dc.readyState === "open") {
                ids.push(entry.viewerId);
            }
        }
        return ids;
    }

    private notifyViewersChanged(): void {
        const ids = this.getConnectedViewerIds();
        const key = ids.join(",");
        if (key === this.lastReportedViewerKey) return;
        this.lastReportedViewerKey = key;
        this.deps.onViewersChanged?.(ids);
    }

    setWindowMinimized(minimized: boolean): void {
        if (this.windowMinimized === minimized) return;
        this.windowMinimized = minimized;
        if (minimized) {
            this.latestStaticKeyframe = null;
            this.latestAudioTimestampUs = 0;
            this.qualityController.cancelProbe();
            for (const entry of this.peers.values()) {
                entry.needsKeyframe = true;
            }
        }
        const notice = buildWindowStatePacket(minimized);
        for (const entry of this.peers.values()) {
            const { dc } = entry;
            if (!dc || dc.readyState !== "open") continue;
            try {
                dc.send(notice);
            } catch {
                // ignore transient send errors
            }
        }
    }

    private broadcastCodecH264(hasBFrames?: boolean): void {
        this.activeCodec = "h264";
        this.activeH264HasBFrames = hasBFrames;
        this.latestStaticKeyframe = null;
        this.qualityController.cancelProbe();
        const notice = buildCodecH264Packet(hasBFrames);
        for (const entry of this.peers.values()) {
            entry.needsKeyframe = true;
            const { dc } = entry;
            if (!dc || dc.readyState !== "open") continue;
            try {
                dc.send(notice);
            } catch {
                // ignore transient send errors
            }
        }
    }

    private requestSwitchToH264(reason: string): void {
        if (this.closed || this.activeCodec === "h264" || this.switchingToH264 || !this.deps.onRequestSwitchToH264) {
            return;
        }
        this.switchingToH264 = true;
        this.qualityController.cancelProbe();
        void this.deps
            .onRequestSwitchToH264(reason)
            .then(res => {
                if (this.closed || res.codec !== "h264") return;
                this.broadcastCodecH264(res.hasBFrames);
                p2pTelemetry.emit(
                    {
                        event: "codec_switched",
                        role: "streamer",
                        reason: `hevc_to_h264_${reason}`,
                        viewerCount: this.peers.size,
                    },
                    true
                );
            })
            .catch(() => {})
            .finally(() => {
                this.switchingToH264 = false;
            });
    }

    private queueBridgeOp(fn: () => Promise<void>): Promise<void> {
        const next = this.bridgeOp.then(fn, fn);
        this.bridgeOp = next.catch(() => {});
        return next;
    }

    private scheduleIdleQualityReset(): void {
        if (this.closed || this.peers.size > 0 || !this.deps.onResetQualityIfIdle || this.idleQualityResetTimer) {
            return;
        }
        this.idleQualityResetTimer = setTimeout(() => {
            this.idleQualityResetTimer = null;
            if (!this.closed && this.peers.size === 0) {
                const myChangeGen = this.qualityChangeGen;
                void this.deps
                    .onResetQualityIfIdle?.()
                    .then(res => {
                        if (this.closed || myChangeGen !== this.qualityChangeGen) return;
                        if (res?.changed && res.toQuality) {
                            this.qualityController.onIdleReset(res.toQuality);
                            for (const peer of this.peers.values()) {
                                peer.causedDowngrade = false;
                            }
                            this.stopUpgradeCheckTimer();
                        }
                    })
                    .catch(() => {});
            }
        }, 3_000);
    }

    async handleJoin(join: PendingWebRtcJoin): Promise<void> {
        if (this.closed) return;
        if (this.idleQualityResetTimer) {
            clearTimeout(this.idleQualityResetTimer);
            this.idleQualityResetTimer = null;
        }
        const ctx = this.deps.getSignalingContext();
        if (!ctx) {
            this.scheduleIdleQualityReset();
            return;
        }

        if (!this.peers.has(join.viewerId) && this.peers.size >= MAX_HOST_WEBRTC_VIEWERS) {
            p2pTelemetry.emit({
                event: "host_webrtc_error",
                role: "streamer",
                error: "webrtc_viewer_cap_reached",
                ok: false,
            });
            this.scheduleIdleQualityReset();
            return;
        }

        // Replace any stale peer for this viewerId before ICE fetch and again right before registering
        this.removePeer(join.viewerId, "rejoined");
        if (join.supportsHevc === false) {
            this.requestSwitchToH264("viewer_capability");
        }

        const startedAt = performance.now();
        let ice: IceServersResponse;
        try {
            ice = await this.deps.getIceServers(ctx);
        } catch {
            this.notifyViewersChanged();
            this.scheduleIdleQualityReset();
            return;
        }
        if (this.closed) return;
        if (!this.peers.has(join.viewerId) && this.peers.size >= MAX_HOST_WEBRTC_VIEWERS) {
            this.notifyViewersChanged();
            this.scheduleIdleQualityReset();
            return;
        }
        this.removePeer(join.viewerId, "rejoined");

        const pc = new RTCPeerConnection({ iceServers: ice.iceServers as RTCIceServer[] });
        const entry: HostPeerEntry = {
            viewerId: join.viewerId,
            pc,
            dc: null,
            audioDc: null,
            needsKeyframe: true,
            frameSeq: 0,
            connectedAt: startedAt,
            dcOpenedAt: null,
            statsLogged: false,
            backpressureDrops: 0,
            recentDropTimes: [],
            peakBufferedBytes: 0,
            causedDowngrade: false,
            baselineRttMs: null,
            handshakeTimer: null,
            disconnectTimer: null,
        };
        entry.handshakeTimer = setTimeout(() => {
            if (!this.closed && this.peers.get(join.viewerId) === entry && (!entry.dc || entry.dc.readyState !== "open")) {
                this.removePeer(join.viewerId, "handshake_timeout");
            }
        }, 20_000);
        this.qualityController.cancelProbe();
        this.peers.set(join.viewerId, entry);

        pc.ondatachannel = ev => {
            if (this.closed || this.peers.get(join.viewerId) !== entry) {
                try {
                    ev.channel.close();
                } catch {
                    // ignore
                }
                return;
            }
            const dc = ev.channel;
            dc.binaryType = "arraybuffer";

            if (dc.label === "p2p-audio") {
                if (entry.audioDc) {
                    try {
                        dc.close();
                    } catch {
                        // ignore
                    }
                    return;
                }
                entry.audioDc = dc;
                dc.onclose = () => {
                    if (this.peers.get(join.viewerId) === entry && entry.audioDc === dc) {
                        entry.audioDc = null;
                    }
                };
                dc.onerror = () => {
                    if (this.peers.get(join.viewerId) === entry && entry.audioDc === dc) {
                        entry.audioDc = null;
                    }
                };
                return;
            }

            if (dc.label !== "p2p-hevc" || entry.dc) {
                try {
                    dc.close();
                } catch {
                    // ignore
                }
                return;
            }

            entry.dc = dc;
            entry.needsKeyframe = true;

            let opened = false;
            const handleOpen = () => {
                if (opened || this.closed || this.peers.get(join.viewerId) !== entry) return;
                opened = true;
                entry.dcOpenedAt = performance.now();
                this.notifyViewersChanged();
                if (entry.handshakeTimer) {
                    clearTimeout(entry.handshakeTimer);
                    entry.handshakeTimer = null;
                }
                if (this.activeCodec === "h264") {
                    try {
                        dc.send(buildCodecH264Packet(this.activeH264HasBFrames));
                    } catch {
                        // ignore
                    }
                }
                try {
                    dc.send(buildWindowStatePacket(this.windowMinimized));
                } catch {
                    // ignore
                }
                if (!this.windowMinimized && this.latestStaticKeyframe && entry.needsKeyframe) {
                    const elapsedUs = Math.max(
                        0,
                        Math.round((performance.now() - this.latestStaticKeyframe.cachedAtPerfMs) * 1000)
                    );
                    const replayTsUs = Math.max(
                        this.latestStaticKeyframe.timestampUs + elapsedUs,
                        this.latestAudioTimestampUs
                    );
                    const frags = this.buildFrameFragments(
                        this.latestStaticKeyframe.payload,
                        true,
                        replayTsUs
                    );
                    if (frags && this.sendFragmentsToPeer(entry, frags)) {
                        entry.needsKeyframe = false;
                    }
                }
                void this.ensureFrameLoop();
                void inspectIceStats(pc).then(st => {
                    if (this.closed || this.peers.get(join.viewerId) !== entry) return;
                    if (st.rttMs !== null) {
                        entry.baselineRttMs = updateBaselineRttValue(entry.baselineRttMs, st.rttMs);
                    }
                    if (entry.statsLogged || !st.tier) return;
                    entry.statsLogged = true;
                    p2pTelemetry.emit({
                        event: "host_webrtc_viewer_connected",
                        role: "streamer",
                        tier: st.tier,
                        candidateLocal: st.candidateLocal,
                        candidateRemote: st.candidateRemote,
                        protocol: st.protocol,
                        rttMs: st.rttMs ?? undefined,
                        connectMs: Math.round(performance.now() - startedAt),
                        turnEnabled: ice.turnEnabled,
                    });
                });
            };

            dc.onopen = handleOpen;
            if (dc.readyState === "open") {
                handleOpen();
            }
            dc.onmessage = ev => {
                if (this.closed || this.peers.get(join.viewerId) !== entry) return;
                const pkt =
                    ev.data instanceof ArrayBuffer
                        ? new Uint8Array(ev.data)
                        : ArrayBuffer.isView(ev.data)
                          ? new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
                          : null;
                if (pkt && pkt.byteLength >= 4) {
                    const hdr = new DataView(pkt.buffer, pkt.byteOffset, 4);
                    if (hdr.getUint16(0, true) === DC_FRAG_MAGIC && hdr.getUint8(3) === DC_MSG_TYPE_REQ_H264) {
                        this.requestSwitchToH264("viewer_decode_failed");
                    }
                }
            };
            dc.onclose = () => {
                if (this.peers.get(join.viewerId) === entry) {
                    this.removePeer(join.viewerId, "dc_closed");
                }
            };
            dc.onerror = () => {
                if (this.peers.get(join.viewerId) === entry) {
                    this.removePeer(join.viewerId, "dc_error");
                }
            };
        };

        pc.onconnectionstatechange = () => {
            if (this.peers.get(join.viewerId) !== entry) return;
            if (pc.connectionState === "connected") {
                if (entry.disconnectTimer) {
                    clearTimeout(entry.disconnectTimer);
                    entry.disconnectTimer = null;
                }
                return;
            }
            if (pc.connectionState === "disconnected") {
                if (!entry.disconnectTimer) {
                    entry.disconnectTimer = setTimeout(() => {
                        if (this.peers.get(join.viewerId) === entry && pc.connectionState === "disconnected") {
                            this.removePeer(join.viewerId, "pc_disconnected_timeout");
                        }
                    }, 10_000);
                }
                return;
            }
            if (pc.connectionState === "failed" || pc.connectionState === "closed") {
                this.removePeer(join.viewerId, `pc_${pc.connectionState}`);
            }
        };

        try {
            await pc.setRemoteDescription({ type: "offer", sdp: join.sdpOffer });
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            await waitForIceGathering(pc, 2000, ice.turnEnabled);
            const sdpAnswer = pc.localDescription?.sdp;
            if (!sdpAnswer || this.closed || this.peers.get(join.viewerId) !== entry) {
                try {
                    pc.close();
                } catch {
                    // ignore
                }
                if (this.peers.get(join.viewerId) === entry) {
                    this.removePeer(join.viewerId, "handshake_superseded");
                }
                return;
            }
            await this.deps.submitWebRtcAnswer({
                streamId: join.streamId,
                viewerId: join.viewerId,
                joinNonce: join.joinNonce,
                sdpAnswer,
            });
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (this.peers.get(join.viewerId) === entry) {
                logger.warn("Failed handling WebRTC viewer join:", msg);
                p2pTelemetry.emit({
                    event: "host_webrtc_error",
                    role: "streamer",
                    error: msg,
                });
                this.removePeer(join.viewerId, "handshake_failed");
            } else {
                try {
                    pc.close();
                } catch {
                    // ignore
                }
            }
        }
    }

    private removePeer(viewerId: string, reason: string): void {
        const existing = this.peers.get(viewerId);
        if (!existing) return;
        this.peers.delete(viewerId);
        if (existing.handshakeTimer) {
            clearTimeout(existing.handshakeTimer);
            existing.handshakeTimer = null;
        }
        if (existing.disconnectTimer) {
            clearTimeout(existing.disconnectTimer);
            existing.disconnectTimer = null;
        }
        const gracefulStop =
            (reason === "host_stopped" || reason === "source_switched") &&
            existing.dc?.readyState === "open";
        if (gracefulStop) {
            try {
                existing.dc!.send(DC_EOS_PACKET);
            } catch {
                // ignore
            }
        }
        try {
            existing.dc?.close();
        } catch {
            // ignore
        }
        try {
            existing.audioDc?.close();
        } catch {
            // ignore
        }
        if (gracefulStop) {
            setTimeout(() => {
                try {
                    existing.pc.close();
                } catch {
                    // ignore
                }
            }, 60);
        } else {
            try {
                existing.pc.close();
            } catch {
                // ignore
            }
        }
        if (existing.statsLogged) {
            p2pTelemetry.emit({
                event: "host_webrtc_viewer_closed",
                role: "streamer",
                reason,
                durationSec: Math.round((performance.now() - existing.connectedAt) / 1000),
                droppedFrames: existing.backpressureDrops,
                bufferedBytes: existing.peakBufferedBytes,
            });
        }
        this.qualityController.cancelProbe();
        this.qualityController.prunePeer(viewerId);
        if (!this.closed && reason !== "rejoined") {
            this.notifyViewersChanged();
        }
        if (this.peers.size === 0) {
            this.stopFrameLoop();
            if (!this.closed && reason !== "rejoined" && reason !== "host_stopped" && reason !== "source_switched") {
                this.scheduleIdleQualityReset();
            }
        } else if (!this.closed && existing.causedDowngrade) {
            const now = performance.now();
            const cutoff = now - ADAPT_WINDOW_MS;
            let remainingHasBottleneck = false;
            for (const peer of this.peers.values()) {
                while (peer.recentDropTimes.length > 0 && peer.recentDropTimes[0] < cutoff) {
                    peer.recentDropTimes.shift();
                }
                if (peer.causedDowngrade || peer.recentDropTimes.length > 0) {
                    remainingHasBottleneck = true;
                    break;
                }
            }
            this.qualityController.onBottleneckPeerLeft(remainingHasBottleneck, now);
        }
    }

    private isPeerHealthyForCongestion(entry: HostPeerEntry): boolean {
        const { dc, pc } = entry;
        if (!dc || dc.readyState !== "open") return false;
        const ice = pc.iceConnectionState;
        const conn = pc.connectionState;
        return (
            (ice === "connected" || ice === "completed") &&
            conn !== "disconnected" &&
            conn !== "failed" &&
            conn !== "closed"
        );
    }

    private emitHostHealth(flushNow: boolean): void {
        if (this.closed || this.peers.size === 0) return;
        const now = performance.now();
        const elapsedSec = Math.max(1, (now - this.hostWindowStartMs) / 1000);
        const fps = Math.round(this.hostFramesInWindow / elapsedSec);
        let maxBufferedBytes = 0;
        for (const entry of this.peers.values()) {
            if (entry.dc && entry.dc.bufferedAmount > maxBufferedBytes) {
                maxBufferedBytes = entry.dc.bufferedAmount;
            }
        }
        p2pTelemetry.emit(
            {
                event: "host_stream_health",
                role: "streamer",
                fps,
                droppedFrames: this.hostDropsInWindow,
                bufferedBytes: maxBufferedBytes,
                viewerCount: this.peers.size,
            },
            flushNow
        );
        this.hostFramesInWindow = 0;
        this.hostDropsInWindow = 0;
        this.hostWindowStartMs = now;
    }

    private startHostHealthTimer(): void {
        if (this.hostHealthTimer) return;
        this.hostFramesInWindow = 0;
        this.hostDropsInWindow = 0;
        this.hostWindowStartMs = performance.now();
        this.hostEarlyHealthTimer = setTimeout(() => {
            this.hostEarlyHealthTimer = null;
            this.emitHostHealth(true);
        }, 12_000);
        this.hostHealthTimer = setInterval(() => {
            this.emitHostHealth(false);
        }, 60_000);
    }

    private stopHostHealthTimer(): void {
        if (this.hostEarlyHealthTimer) {
            clearTimeout(this.hostEarlyHealthTimer);
            this.hostEarlyHealthTimer = null;
        }
        if (this.hostHealthTimer) {
            clearInterval(this.hostHealthTimer);
            this.hostHealthTimer = null;
        }
        this.hostFramesInWindow = 0;
        this.hostDropsInWindow = 0;
    }

    private startUpgradeCheckTimer(): void {
        if (this.closed || this.upgradeCheckTimer || !this.deps.onRequestQualityStepUp) return;
        this.upgradeCheckTimer = setInterval(() => {
            this.maybeProbeQualityStepUp();
        }, this.upgradeCheckIntervalMs);
    }

    private stopUpgradeCheckTimer(): void {
        if (this.upgradeCheckTimer) {
            clearInterval(this.upgradeCheckTimer);
            this.upgradeCheckTimer = null;
        }
    }

    private makeProbePeerHandle(entry: HostPeerEntry): ProbePeerHandle {
        return {
            viewerId: entry.viewerId,
            connectedAt: entry.dcOpenedAt ?? Number.POSITIVE_INFINITY,
            isHealthy: () => this.isPeerHealthyForCongestion(entry),
            isConnecting: () => !entry.dc || entry.dc.readyState === "connecting",
            getBufferedAmount: () => entry.dc?.bufferedAmount ?? 0,
            getBackpressureDrops: () => entry.backpressureDrops,
            sendProbePacket: pkt => {
                const { dc } = entry;
                if (!dc || dc.readyState !== "open") return false;
                try {
                    dc.send(pkt);
                    return true;
                } catch {
                    return false;
                }
            },
            getRttMs: async () => (await inspectIceStats(entry.pc)).rttMs,
            getBaselineRttMs: () => entry.baselineRttMs,
            updateRttSample: rttMs => {
                entry.baselineRttMs = updateBaselineRttValue(entry.baselineRttMs, rttMs);
            },
            resetBaselineRtt: rttMs => {
                entry.baselineRttMs = Math.max(5, rttMs);
            },
        };
    }

    private maybeProbeQualityStepUp(): void {
        if (
            this.closed ||
            this.windowMinimized ||
            this.adaptingQuality ||
            this.switchingToH264 ||
            !this.deps.onRequestQualityStepUp
        ) {
            return;
        }
        const qState = this.deps.getQualityState?.();
        if (qState) {
            this.qualityController.syncQuality(qState.current, qState.initial);
        }
        if (!this.qualityController.isSteppedDown()) {
            this.stopUpgradeCheckTimer();
            return;
        }
        for (const entry of this.peers.values()) {
            if (
                entry.baselineRttMs === null &&
                this.isPeerHealthyForCongestion(entry) &&
                !this.rttSeedPending.has(entry.viewerId)
            ) {
                const { viewerId } = entry;
                this.rttSeedPending.add(viewerId);
                void inspectIceStats(entry.pc)
                    .then(st => {
                        if (this.closed || this.peers.get(viewerId) !== entry) return;
                        if (st.rttMs !== null) {
                            entry.baselineRttMs = updateBaselineRttValue(entry.baselineRttMs, st.rttMs);
                        }
                    })
                    .catch(() => {})
                    .finally(() => {
                        this.rttSeedPending.delete(viewerId);
                    });
            }
        }
        const handles = Array.from(this.peers.values(), entry => this.makeProbePeerHandle(entry));
        if (!this.qualityController.canStartProbe(handles)) {
            return;
        }
        void this.runQualityStepUpProbe(handles);
    }

    private async runQualityStepUpProbe(handles: ProbePeerHandle[]): Promise<void> {
        const probeRes = await this.qualityController.runProbe(
            handles,
            () => !this.closed && !this.adaptingQuality && !this.switchingToH264 && this.peers.size > 0
        );
        if (!probeRes.ok) {
            if (!probeRes.cancelled && probeRes.targetQuality) {
                p2pTelemetry.emit({
                    event: "quality_probe_failed",
                    role: "streamer",
                    quality: probeRes.targetQuality,
                    reason: probeRes.reason,
                    viewerCount: handles.length,
                    bufferedBytes: probeRes.maxBuffered,
                    rttMs: probeRes.maxRttMs ?? undefined,
                });
            }
            return;
        }
        if (
            this.closed ||
            this.adaptingQuality ||
            this.switchingToH264 ||
            this.peers.size === 0 ||
            this.peers.size !== handles.length ||
            handles.some(h => !this.peers.has(h.viewerId)) ||
            !this.deps.onRequestQualityStepUp
        ) {
            return;
        }

        this.qualityChangeGen++;
        this.adaptingQuality = true;
        try {
            const res = await this.deps.onRequestQualityStepUp();
            if (!this.closed && res.changed && res.toQuality && res.fromQuality) {
                const now = performance.now();
                this.qualityController.onStepUp(res.fromQuality, res.toQuality, now);
                this.lastQualityAdaptAt = now;
                for (const entry of this.peers.values()) {
                    entry.recentDropTimes.length = 0;
                    if (!this.qualityController.isSteppedDown()) {
                        entry.causedDowngrade = false;
                    }
                }
                if (!this.qualityController.isSteppedDown()) {
                    this.stopUpgradeCheckTimer();
                }
                const pkt = buildQualityUpgradedPacket(res.toQuality, res.fromQuality);
                for (const entry of this.peers.values()) {
                    const { dc } = entry;
                    if (!dc || dc.readyState !== "open") continue;
                    try {
                        dc.send(pkt);
                    } catch {
                        // ignore transient send errors
                    }
                }
                p2pTelemetry.emit(
                    {
                        event: "quality_upgraded",
                        role: "streamer",
                        quality: res.toQuality,
                        reason: `${res.fromQuality}_to_${res.toQuality}`,
                        viewerCount: this.peers.size > 0 ? this.peers.size : handles.length,
                        bufferedBytes: probeRes.maxBuffered,
                        rttMs: probeRes.maxRttMs ?? undefined,
                    },
                    true
                );
            } else if (!this.closed && !res.changed) {
                if (res.fromQuality) {
                    this.qualityController.onIdleReset(res.fromQuality);
                    this.stopUpgradeCheckTimer();
                } else {
                    this.qualityController.applyBackoff();
                }
            }
        } catch {
            this.qualityController.applyBackoff();
        } finally {
            this.adaptingQuality = false;
        }
    }

    private stopFrameLoop(): void {
        this.stopHostHealthTimer();
        this.stopUpgradeCheckTimer();
        this.latestStaticKeyframe = null;
        this.latestAudioTimestampUs = 0;
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
        this.retryAttempts = 0;
        if (this.frameLoopAbort) {
            this.frameLoopAbort.abort();
            this.frameLoopAbort = null;
        }
        this.frameLoopRunning = false;
    }

    private async ensureFrameLoop(): Promise<void> {
        if (this.closed || this.frameLoopRunning || this.peers.size === 0) return;
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
        this.startHostHealthTimer();
        const qState = this.deps.getQualityState?.();
        if (qState) {
            this.qualityController.syncQuality(qState.current, qState.initial);
        }
        if (this.qualityController.isSteppedDown()) {
            this.startUpgradeCheckTimer();
        }
        this.frameLoopRunning = true;
        const abort = new AbortController();
        this.frameLoopAbort = abort;
        let acquired = false;
        let endedUnexpectedly = false;

        try {
            let ep!: { playerUrl: string; playerToken: string };
            await this.queueBridgeOp(async () => {
                if (this.closed || abort.signal.aborted) return;
                ep = await this.deps.acquireBridge();
                acquired = true;
            });
            if (this.closed || abort.signal.aborted || !acquired) return;

            this.retryAttempts = 0;
            endedUnexpectedly = await readLocalFrameBridge(
                ep.playerUrl,
                ep.playerToken,
                abort.signal,
                () => !this.closed && this.peers.size > 0,
                ({ flags, timestampUs, payload }) => {
                    if ((flags & FRAME_FLAG_AUDIO) !== 0) {
                        this.broadcastAudio(payload, timestampUs);
                        return;
                    }
                    const isKey = (flags & FRAME_FLAG_KEYFRAME) !== 0;
                    const pktCodec: VideoCodecKind = (flags & FRAME_FLAG_H264) !== 0 ? "h264" : "hevc";
                    if (pktCodec === "h264" && this.activeCodec !== "h264") {
                        const pktHasBFrames = (flags & FRAME_FLAG_BFRAMES) !== 0;
                        this.broadcastCodecH264(pktHasBFrames);
                    }
                    if (this.activeCodec === "h264" && pktCodec !== "h264") {
                        return;
                    }
                    this.broadcastFrame(payload, isKey, timestampUs);
                }
            );
        } catch (err) {
            if (!this.closed && !abort.signal.aborted) {
                endedUnexpectedly = true;
                logger.warn("WebRTC host frame loop ended:", err);
            }
        } finally {
            if (acquired) {
                await this.queueBridgeOp(() => this.deps.releaseBridge().catch(() => {}));
            }
            if (this.frameLoopAbort === abort) {
                this.frameLoopAbort = null;
                this.frameLoopRunning = false;
            }
            if (endedUnexpectedly && !this.closed && !abort.signal.aborted && this.peers.size > 0) {
                const delays = [500, 1500, 3000];
                if (this.retryAttempts < delays.length) {
                    const delay = delays[this.retryAttempts++];
                    this.retryTimer = setTimeout(() => {
                        this.retryTimer = null;
                        void this.ensureFrameLoop();
                    }, delay);
                } else {
                    for (const viewerId of Array.from(this.peers.keys())) {
                        this.removePeer(viewerId, "bridge_unavailable");
                    }
                }
            }
        }
    }

    private buildFrameFragments(
        payload: Uint8Array,
        isKey: boolean,
        timestampUs: number
    ): Uint8Array<ArrayBuffer>[] | null {
        const fragCount = Math.ceil(payload.byteLength / DC_MAX_PAYLOAD_BYTES);
        if (fragCount <= 0 || fragCount > DC_MAX_FRAGS_PER_FRAME) return null;

        const fragments: Uint8Array<ArrayBuffer>[] = [];
        for (let idx = 0; idx < fragCount; idx++) {
            const sliceStart = idx * DC_MAX_PAYLOAD_BYTES;
            const sliceEnd = Math.min(payload.byteLength, sliceStart + DC_MAX_PAYLOAD_BYTES);
            const sliceLen = sliceEnd - sliceStart;
            const pkt = new Uint8Array(DC_FRAG_HEADER_BYTES + sliceLen);
            const dv = new DataView(pkt.buffer, pkt.byteOffset, DC_FRAG_HEADER_BYTES);
            dv.setUint16(0, DC_FRAG_MAGIC, true);
            dv.setUint8(2, isKey ? FRAME_FLAG_KEYFRAME : 0);
            dv.setUint8(3, DC_MSG_TYPE_VIDEO);
            dv.setUint32(4, 0, true);
            dv.setUint16(8, idx, true);
            dv.setUint16(10, fragCount, true);
            dv.setBigUint64(12, BigInt(Math.max(0, Math.trunc(timestampUs))), true);
            pkt.set(payload.subarray(sliceStart, sliceEnd), DC_FRAG_HEADER_BYTES);
            fragments.push(pkt);
        }
        return fragments;
    }

    private sendFragmentsToPeer(entry: HostPeerEntry, fragments: Uint8Array<ArrayBuffer>[]): boolean {
        const { dc } = entry;
        if (!dc || dc.readyState !== "open") return false;
        const peerSeq = (entry.frameSeq = (entry.frameSeq + 1) >>> 0);
        try {
            for (const frag of fragments) {
                const dv = new DataView(frag.buffer, frag.byteOffset, DC_FRAG_HEADER_BYTES);
                dv.setUint32(4, peerSeq, true);
                dc.send(frag);
            }
            return true;
        } catch {
            entry.needsKeyframe = true;
            return false;
        }
    }

    private maybeAdaptQuality(now: number): void {
        if (
            this.closed ||
            this.adaptingQuality ||
            !this.deps.onRequestQualityStepDown ||
            now - this.lastQualityAdaptAt < ADAPT_COOLDOWN_MS
        ) {
            return;
        }
        const cutoff = now - ADAPT_WINDOW_MS;
        const isPeerSustainedCongested = (entry: HostPeerEntry): boolean =>
            entry.recentDropTimes.length >= ADAPT_MIN_DROPS_PER_PEER &&
            entry.recentDropTimes[entry.recentDropTimes.length - 1] - entry.recentDropTimes[0] >= ADAPT_MIN_SPAN_MS;
        let openPeers = 0;
        let congestedPeers = 0;
        let maxBuffered = 0;
        for (const entry of this.peers.values()) {
            if (!this.isPeerHealthyForCongestion(entry)) continue;
            const dc = entry.dc!;
            openPeers++;
            if (dc.bufferedAmount > maxBuffered) {
                maxBuffered = dc.bufferedAmount;
            }
            while (entry.recentDropTimes.length > 0 && entry.recentDropTimes[0] < cutoff) {
                entry.recentDropTimes.shift();
            }
            if (isPeerSustainedCongested(entry)) {
                congestedPeers++;
            }
        }
        if (openPeers === 0 || congestedPeers * 2 < openPeers) {
            return;
        }

        this.qualityChangeGen++;
        this.qualityController.cancelProbe();
        const culpritIds = new Set<string>();
        for (const entry of this.peers.values()) {
            if (this.isPeerHealthyForCongestion(entry) && isPeerSustainedCongested(entry)) {
                culpritIds.add(entry.viewerId);
            }
        }

        this.adaptingQuality = true;
        this.lastQualityAdaptAt = now;
        for (const entry of this.peers.values()) {
            entry.recentDropTimes.length = 0;
        }

        void this.deps
            .onRequestQualityStepDown()
            .then(res => {
                if (!this.closed && res.changed && res.toQuality && res.fromQuality) {
                    for (const viewerId of culpritIds) {
                        const peer = this.peers.get(viewerId);
                        if (peer) peer.causedDowngrade = true;
                    }
                    const qState = this.deps.getQualityState?.();
                    if (qState?.initial) {
                        this.qualityController.syncQuality(null, qState.initial);
                    }
                    this.qualityController.onStepDown(res.fromQuality, res.toQuality, performance.now());
                    if (this.peers.size > 0) {
                        this.startUpgradeCheckTimer();
                    }
                    const pkt = buildQualityDowngradedPacket(res.toQuality, res.fromQuality);
                    for (const entry of this.peers.values()) {
                        const { dc } = entry;
                        if (!dc || dc.readyState !== "open") continue;
                        try {
                            dc.send(pkt);
                        } catch {
                            // ignore transient send errors
                        }
                    }
                    p2pTelemetry.emit(
                        {
                            event: "quality_downgraded",
                            role: "streamer",
                            quality: res.toQuality,
                            reason: `${res.fromQuality}_to_${res.toQuality}`,
                            viewerCount: openPeers,
                            droppedFrames: this.hostDropsInWindow,
                            bufferedBytes: maxBuffered,
                        },
                        true
                    );
                }
            })
            .catch(() => {})
            .finally(() => {
                this.adaptingQuality = false;
            });
    }

    private broadcastFrame(payload: Uint8Array, isKey: boolean, timestampUs: number): void {
        if (this.windowMinimized) {
            if (!isKey) return;
            // Engine kills captureProc and gates stdout while minimized, so an arriving IDR
            // keyframe is guaranteed to be a post-restore capture — unminimize immediately.
            this.setWindowMinimized(false);
        }
        this.hostFramesInWindow++;
        this.latestStaticKeyframe = isKey
            ? { payload: payload.slice(), timestampUs, cachedAtPerfMs: performance.now() }
            : null;

        const fragCount = Math.ceil(payload.byteLength / DC_MAX_PAYLOAD_BYTES);
        if (fragCount <= 0 || fragCount > DC_MAX_FRAGS_PER_FRAME) return;

        // Check whether at least one open DataChannel is ready before building fragment buffers
        let hasReady = false;
        let recordedDrop = false;
        const dropNow = performance.now();
        this.qualityController.recordVideoBytes(payload.byteLength, dropNow);
        const recordBackpressureDrop = (entry: HostPeerEntry) => {
            entry.backpressureDrops++;
            this.hostDropsInWindow++;
            entry.recentDropTimes.push(dropNow);
            this.qualityController.recordCongestionSignal(dropNow);
            const cutoff = dropNow - ADAPT_WINDOW_MS;
            while (entry.recentDropTimes.length > 0 && entry.recentDropTimes[0] < cutoff) {
                entry.recentDropTimes.shift();
            }
            recordedDrop = true;
        };
        for (const entry of this.peers.values()) {
            const { dc } = entry;
            if (!dc || dc.readyState !== "open") continue;
            if (dc.bufferedAmount > entry.peakBufferedBytes) {
                entry.peakBufferedBytes = dc.bufferedAmount;
            }
            if (dc.bufferedAmount > DC_BACKPRESSURE_LIMIT_BYTES) {
                if ((!entry.needsKeyframe || isKey) && this.isPeerHealthyForCongestion(entry)) {
                    recordBackpressureDrop(entry);
                }
                entry.needsKeyframe = true;
                continue;
            }
            if (entry.needsKeyframe) {
                if (!isKey) continue;
                if (dc.bufferedAmount > DC_BACKPRESSURE_RESUME_BYTES) {
                    if (this.isPeerHealthyForCongestion(entry)) {
                        recordBackpressureDrop(entry);
                    }
                    continue;
                }
            }
            hasReady = true;
        }
        if (recordedDrop) {
            this.maybeAdaptQuality(dropNow);
        }
        if (!hasReady) return;

        const fragments = this.buildFrameFragments(payload, isKey, timestampUs);
        if (!fragments) return;

        for (const entry of this.peers.values()) {
            const { dc } = entry;
            if (!dc || dc.readyState !== "open") continue;
            if (dc.bufferedAmount > DC_BACKPRESSURE_LIMIT_BYTES) {
                if (!entry.needsKeyframe) {
                    entry.backpressureDrops++;
                    this.hostDropsInWindow++;
                    this.qualityController.recordCongestionSignal(dropNow);
                }
                entry.needsKeyframe = true;
                continue;
            }
            if (entry.needsKeyframe) {
                if (!isKey || dc.bufferedAmount > DC_BACKPRESSURE_RESUME_BYTES) continue;
                entry.needsKeyframe = false;
            }
            this.sendFragmentsToPeer(entry, fragments);
        }
    }

    private broadcastAudio(payload: Uint8Array, timestampUs: number): void {
        if (payload.byteLength === 0 || payload.byteLength > MAX_AUDIO_PACKET_BYTES) return;
        if (
            timestampUs > this.latestAudioTimestampUs ||
            timestampUs + 5_000_000 < this.latestAudioTimestampUs
        ) {
            this.latestAudioTimestampUs = timestampUs;
        }
        let hasOpenAudio = false;
        for (const entry of this.peers.values()) {
            const adc = entry.audioDc;
            if (
                adc &&
                adc.readyState === "open" &&
                adc.bufferedAmount < DC_AUDIO_BACKPRESSURE_LIMIT_BYTES &&
                !entry.needsKeyframe
            ) {
                hasOpenAudio = true;
                break;
            }
        }
        if (!hasOpenAudio) return;

        const pkt = new Uint8Array(DC_AUDIO_HEADER_BYTES + payload.byteLength);
        const dv = new DataView(pkt.buffer, pkt.byteOffset, DC_AUDIO_HEADER_BYTES);
        dv.setUint16(0, DC_FRAG_MAGIC, true);
        dv.setUint8(2, 0);
        dv.setUint8(3, DC_MSG_TYPE_AUDIO);
        dv.setBigUint64(4, BigInt(Math.max(0, Math.trunc(timestampUs))), true);
        pkt.set(payload, DC_AUDIO_HEADER_BYTES);

        for (const entry of this.peers.values()) {
            const adc = entry.audioDc;
            if (
                !adc ||
                adc.readyState !== "open" ||
                adc.bufferedAmount >= DC_AUDIO_BACKPRESSURE_LIMIT_BYTES ||
                entry.needsKeyframe
            ) {
                continue;
            }
            try {
                adc.send(pkt);
            } catch {
                // ignore transient unordered audio DC drop
            }
        }
    }

    close(reason = "host_stopped"): void {
        if (this.closed) return;
        this.closed = true;
        this.qualityChangeGen++;
        this.qualityController.cancelProbe();
        this.stopUpgradeCheckTimer();
        if (this.idleQualityResetTimer) {
            clearTimeout(this.idleQualityResetTimer);
            this.idleQualityResetTimer = null;
        }
        for (const viewerId of Array.from(this.peers.keys())) {
            this.removePeer(viewerId, reason);
        }
        this.notifyViewersChanged();
        this.stopFrameLoop();
    }
}

const DEFAULT_VIEWER_RECONNECT_DELAYS_MS = [1_500, 3_000, 6_000] as const;

export interface WebRtcViewerDeps {
    signalingCtx: PollStreamOptions;
    viewerId: string;
    streamId: string;
    getIceServers: (opts: PollStreamOptions) => Promise<IceServersResponse>;
    negotiateWatch: (opts: WebRtcWatchOptions) => Promise<{ sdpAnswer: string }>;
    cancelWatch: (streamId: string) => void;
    onRemoteEnded?: () => void;
    onQualityDowngraded?: (toQuality: StreamQualityPreset, fromQuality: StreamQualityPreset) => void;
    onQualityUpgraded?: (toQuality: StreamQualityPreset, fromQuality: StreamQualityPreset) => void;
    supportsHevc?: boolean;
    onCodecSwitched?: (codecString: string, hasBFrames?: boolean) => void;
    onWindowStateChanged?: (minimized: boolean) => void;
    canReconnect?: () => boolean;
    reconnectDelaysMs?: readonly number[];
}

/**
 * Viewer-side WebRTC DataChannel transport (Tier 2 STUN P2P / Tier 3 Cloudflare TURN).
 * Reassembles fragmented H.265 Access Units and delivers complete keyframes/delta frames directly to `StreamTile`.
 */
export class WebRtcStreamViewer {
    private readonly frameListeners = new Set<(payload: Uint8Array, isKeyframe: boolean, timestampUs: number) => void>();
    private readonly audioListeners = new Set<(payload: Uint8Array, timestampUs: number) => void>();
    private readonly metaListeners = new Set<(info: WebRtcMetaSnapshot) => void>();
    private readonly deps: WebRtcViewerDeps;

    private pc: RTCPeerConnection | null = null;
    private dc: RTCDataChannel | null = null;
    private audioDc: RTCDataChannel | null = null;
    private statsTimer: ReturnType<typeof setInterval> | null = null;
    private stableTimer: ReturnType<typeof setTimeout> | null = null;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private connectGen = 0;
    private reconnectAttempts = 0;
    private closed = false;
    private failed = false;
    private meta: WebRtcMetaSnapshot = {
        tier: "tier2_ice_p2p",
        rttMs: null,
        state: "connecting",
        error: null,
    };

    // Frame reassembly state (drops incomplete frame cleanly & waits for next IDR keyframe)
    private currentSeq = -1;
    private currentFragCount = 0;
    private currentIsKey = false;
    private currentTimestampUs = 0;
    private receivedCount = 0;
    private fragments: Array<Uint8Array | null> = [];
    private needKeyframe = true;
    private lastDeliveredSeq = -1;
    private totalDroppedFrames = 0;

    constructor(deps: WebRtcViewerDeps) {
        this.deps = deps;
        void this.connect();
    }

    get snapshotMeta(): WebRtcMetaSnapshot {
        return this.meta;
    }

    get droppedFramesCount(): number {
        return this.totalDroppedFrames;
    }

    /** Requests the streamer to switch to H.264 if this viewer cannot decode HEVC. */
    requestH264Fallback(): boolean {
        if (this.closed || !this.dc || this.dc.readyState !== "open") {
            return false;
        }
        try {
            this.dc.send(DC_REQ_H264_PACKET);
            this.resetAssembly();
            this.needKeyframe = true;
            return true;
        } catch {
            return false;
        }
    }

    subscribeFrames(onFrame: (payload: Uint8Array, isKeyframe: boolean, timestampUs: number) => void): () => void {
        this.frameListeners.add(onFrame);
        return () => this.frameListeners.delete(onFrame);
    }

    subscribeAudio(onAudio: (payload: Uint8Array, timestampUs: number) => void): () => void {
        this.audioListeners.add(onAudio);
        return () => this.audioListeners.delete(onAudio);
    }

    subscribeMeta(onMeta: (info: WebRtcMetaSnapshot) => void): () => void {
        this.metaListeners.add(onMeta);
        onMeta(this.meta);
        return () => this.metaListeners.delete(onMeta);
    }

    private updateMeta(patch: Partial<WebRtcMetaSnapshot>): void {
        this.meta = { ...this.meta, ...patch };
        for (const fn of this.metaListeners) {
            try {
                fn(this.meta);
            } catch {
                // ignore
            }
        }
    }

    private cleanupConnection(): void {
        if (this.statsTimer) {
            clearInterval(this.statsTimer);
            this.statsTimer = null;
        }
        if (this.stableTimer) {
            clearTimeout(this.stableTimer);
            this.stableTimer = null;
        }
        if (this.dc) {
            this.dc.onopen = null;
            this.dc.onmessage = null;
            this.dc.onclose = null;
            this.dc.onerror = null;
            try {
                this.dc.close();
            } catch {
                // ignore
            }
            this.dc = null;
        }
        if (this.audioDc) {
            this.audioDc.onmessage = null;
            try {
                this.audioDc.close();
            } catch {
                // ignore
            }
            this.audioDc = null;
        }
        if (this.pc) {
            this.pc.oniceconnectionstatechange = null;
            this.pc.onconnectionstatechange = null;
            try {
                this.pc.close();
            } catch {
                // ignore
            }
            this.pc = null;
        }
        this.lastDeliveredSeq = -1;
        this.needKeyframe = true;
        this.resetAssembly();
    }

    private async connect(): Promise<void> {
        const myGen = ++this.connectGen;
        const startedAt = performance.now();
        try {
            const ice = await this.deps.getIceServers(this.deps.signalingCtx);
            if (this.closed || this.failed || myGen !== this.connectGen) return;

            const iceServers = ice.iceServers as RTCIceServer[];
            const pc = new RTCPeerConnection({ iceServers });
            this.pc = pc;

            const dc = pc.createDataChannel("p2p-hevc", {
                ordered: true,
            });
            dc.binaryType = "arraybuffer";
            this.dc = dc;

            const audioDc = pc.createDataChannel("p2p-audio", {
                ordered: false,
                maxRetransmits: 1,
            });
            audioDc.binaryType = "arraybuffer";
            this.audioDc = audioDc;

            audioDc.onmessage = ev => {
                if (this.closed || this.failed || myGen !== this.connectGen || !(ev.data instanceof ArrayBuffer)) return;
                this.handleAudioPacket(new Uint8Array(ev.data));
            };

            dc.onopen = () => {
                if (this.closed || this.failed || myGen !== this.connectGen) return;
                if (this.reconnectTimer) {
                    clearTimeout(this.reconnectTimer);
                    this.reconnectTimer = null;
                }
                if (this.stableTimer) clearTimeout(this.stableTimer);
                this.stableTimer = setTimeout(() => {
                    this.stableTimer = null;
                    if (!this.closed && !this.failed && myGen === this.connectGen) {
                        this.reconnectAttempts = 0;
                    }
                }, 15_000);
                this.updateMeta({ state: "connected", error: null });
                if (!this.statsTimer) {
                    this.statsTimer = setInterval(() => {
                        if (this.closed || this.failed || myGen !== this.connectGen || !this.pc) return;
                        void inspectIceStats(this.pc).then(st => {
                            if (!this.closed && !this.failed && myGen === this.connectGen) {
                                this.updateMeta({
                                    tier: st.tier ?? this.meta.tier,
                                    rttMs: st.rttMs,
                                });
                            }
                        });
                    }, 5000);
                }
                void inspectIceStats(pc).then(st => {
                    if (this.closed || this.failed || myGen !== this.connectGen) return;
                    const reportedTier = st.tier ?? this.meta.tier;
                    this.updateMeta({ tier: reportedTier, rttMs: st.rttMs });
                    p2pTelemetry.emit(
                        {
                            event: "viewer_connected",
                            role: "viewer",
                            tier: reportedTier,
                            candidateLocal: st.candidateLocal,
                            candidateRemote: st.candidateRemote,
                            protocol: st.protocol,
                            rttMs: st.rttMs ?? undefined,
                            connectMs: Math.round(performance.now() - startedAt),
                            turnEnabled: ice.turnEnabled,
                            ok: true,
                        },
                        true
                    );
                });
            };

            dc.onmessage = ev => {
                if (this.closed || this.failed || myGen !== this.connectGen || !(ev.data instanceof ArrayBuffer)) return;
                this.handleFragment(new Uint8Array(ev.data));
            };

            dc.onclose = () => {
                if (!this.closed && !this.failed && myGen === this.connectGen) {
                    this.handleTransportFailure("P2P DataChannel closed.");
                }
            };

            dc.onerror = () => {
                if (!this.closed && !this.failed && myGen === this.connectGen) {
                    this.handleTransportFailure("P2P DataChannel transport error.");
                }
            };

            pc.oniceconnectionstatechange = () => {
                if (this.closed || this.failed || myGen !== this.connectGen) return;
                if (pc.iceConnectionState === "failed") {
                    this.handleTransportFailure("ICE connection failed (firewall/CGNAT blocked P2P and TURN unreachable).");
                }
            };

            pc.onconnectionstatechange = () => {
                if (this.closed || this.failed || myGen !== this.connectGen) return;
                if (pc.connectionState === "failed") {
                    this.handleTransportFailure("WebRTC connection failed.");
                }
            };

            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            await waitForIceGathering(pc, 2000, ice.turnEnabled);
            if (this.closed || this.failed || myGen !== this.connectGen) return;
            const sdpOffer = pc.localDescription?.sdp;
            if (!sdpOffer) {
                throw new Error("Failed to gather local ICE offer.");
            }

            const { sdpAnswer } = await this.deps.negotiateWatch({
                signalingUrl: this.deps.signalingCtx.signalingUrl,
                groupKey: this.deps.signalingCtx.groupKey,
                channelId: this.deps.signalingCtx.channelId,
                viewerId: this.deps.viewerId,
                streamId: this.deps.streamId,
                sdpOffer,
                supportsHevc: this.deps.supportsHevc,
            });
            if (this.closed || this.failed || myGen !== this.connectGen) return;

            await pc.setRemoteDescription({ type: "answer", sdp: sdpAnswer });
        } catch (err) {
            if (!this.closed && !this.failed && myGen === this.connectGen) {
                const msg = err instanceof Error ? err.message : String(err);
                this.handleTransportFailure(msg);
            }
        }
    }

    private resetAssembly(): void {
        this.currentSeq = -1;
        this.currentFragCount = 0;
        this.receivedCount = 0;
        this.fragments = [];
    }

    private handleAudioPacket(pkt: Uint8Array): void {
        if (pkt.byteLength <= DC_AUDIO_HEADER_BYTES || pkt.byteLength > DC_AUDIO_HEADER_BYTES + MAX_AUDIO_PACKET_BYTES) {
            return;
        }
        const dv = new DataView(pkt.buffer, pkt.byteOffset, DC_AUDIO_HEADER_BYTES);
        if (dv.getUint16(0, true) !== DC_FRAG_MAGIC || dv.getUint8(3) !== DC_MSG_TYPE_AUDIO) return;
        const timestampUs = Number(dv.getBigUint64(4, true));
        const opusPayload = pkt.slice(DC_AUDIO_HEADER_BYTES);
        for (const fn of this.audioListeners) {
            try {
                fn(opusPayload, timestampUs);
            } catch {
                // ignore listener failures
            }
        }
    }

    private handleFragment(pkt: Uint8Array): void {
        if (pkt.byteLength >= 4) {
            const hdr = new DataView(pkt.buffer, pkt.byteOffset, 4);
            if (hdr.getUint16(0, true) === DC_FRAG_MAGIC && hdr.getUint8(3) === DC_MSG_TYPE_PROBE) {
                return;
            }
            if (hdr.getUint16(0, true) === DC_FRAG_MAGIC && hdr.getUint8(3) === DC_MSG_TYPE_EOS) {
                this.close();
                this.deps.onRemoteEnded?.();
                return;
            }
            if (pkt.byteLength >= 6 && hdr.getUint16(0, true) === DC_FRAG_MAGIC && hdr.getUint8(3) === DC_MSG_TYPE_NOTICE) {
                if (pkt[2] === DC_NOTICE_QUALITY_DOWNGRADED) {
                    const toQuality = decodeQualityCode(pkt[4]);
                    const fromQuality = decodeQualityCode(pkt[5]);
                    if (toQuality && fromQuality) {
                        this.deps.onQualityDowngraded?.(toQuality, fromQuality);
                    }
                } else if (pkt[2] === DC_NOTICE_QUALITY_UPGRADED) {
                    const toQuality = decodeQualityCode(pkt[4]);
                    const fromQuality = decodeQualityCode(pkt[5]);
                    if (toQuality && fromQuality) {
                        this.deps.onQualityUpgraded?.(toQuality, fromQuality);
                    }
                } else if (pkt[2] === DC_NOTICE_CODEC_H264) {
                    const hasBFrames = pkt[4] === 2 ? true : pkt[4] === 1 ? false : undefined;
                    this.resetAssembly();
                    this.needKeyframe = true;
                    this.updateMeta({ activeCodec: DEFAULT_H264_CODEC });
                    this.deps.onCodecSwitched?.(DEFAULT_H264_CODEC, hasBFrames);
                } else if (pkt[2] === DC_NOTICE_WINDOW_STATE) {
                    this.deps.onWindowStateChanged?.(pkt[4] === 1);
                }
                return;
            }
        }
        if (pkt.byteLength < DC_FRAG_HEADER_BYTES) return;
        const dv = new DataView(pkt.buffer, pkt.byteOffset, DC_FRAG_HEADER_BYTES);
        if (dv.getUint16(0, true) !== DC_FRAG_MAGIC || dv.getUint8(3) !== DC_MSG_TYPE_VIDEO) return;

        const flags = dv.getUint8(2);
        const seq = dv.getUint32(4, true);
        const fragIdx = dv.getUint16(8, true);
        const fragCount = dv.getUint16(10, true);
        const timestampUs = Number(dv.getBigUint64(12, true));
        const isKey = (flags & FRAME_FLAG_KEYFRAME) !== 0;

        if (fragCount === 0 || fragCount > DC_MAX_FRAGS_PER_FRAME || fragIdx >= fragCount) {
            this.needKeyframe = true;
            this.resetAssembly();
            return;
        }

        const payloadSlice = pkt.subarray(DC_FRAG_HEADER_BYTES);

        if (seq !== this.currentSeq) {
            if (this.currentSeq !== -1 && this.receivedCount < this.currentFragCount) {
                this.totalDroppedFrames++;
                this.needKeyframe = true;
                this.resetAssembly();
            }
            if (!isKey && (this.needKeyframe || (this.lastDeliveredSeq !== -1 && seq !== ((this.lastDeliveredSeq + 1) >>> 0)))) {
                if (!this.needKeyframe) {
                    this.totalDroppedFrames++;
                }
                this.needKeyframe = true;
                this.resetAssembly();
                return;
            }
            this.currentSeq = seq;
            this.currentFragCount = fragCount;
            this.currentIsKey = isKey;
            this.currentTimestampUs = timestampUs;
            this.receivedCount = 0;
            this.fragments = new Array<Uint8Array | null>(fragCount).fill(null);
        } else if (fragCount !== this.currentFragCount) {
            this.totalDroppedFrames++;
            this.needKeyframe = true;
            this.resetAssembly();
            return;
        }

        if (this.fragments[fragIdx] === null) {
            this.fragments[fragIdx] = payloadSlice;
            this.receivedCount++;
        }

        if (this.receivedCount === this.currentFragCount) {
            let totalLen = 0;
            for (const f of this.fragments) {
                if (!f) return;
                totalLen += f.byteLength;
            }
            if (totalLen === 0 || totalLen > MAX_FRAME_BYTES) {
                this.totalDroppedFrames++;
                this.needKeyframe = true;
                this.resetAssembly();
                return;
            }
            const assembled = new Uint8Array(totalLen);
            let off = 0;
            for (const f of this.fragments) {
                assembled.set(f!, off);
                off += f!.byteLength;
            }
            const outKey = this.currentIsKey;
            const outTs = this.currentTimestampUs;
            this.lastDeliveredSeq = seq;
            this.needKeyframe = false;
            this.resetAssembly();

            for (const fn of this.frameListeners) {
                try {
                    fn(assembled, outKey, outTs);
                } catch {
                    // ignore listener failures
                }
            }
        }
    }

    private handleTransportFailure(reason: string): void {
        if (this.closed || this.failed) return;
        this.connectGen++;
        this.deps.cancelWatch(this.deps.streamId);
        this.cleanupConnection();

        const delays = this.deps.reconnectDelaysMs ?? DEFAULT_VIEWER_RECONNECT_DELAYS_MS;
        const canRetry = this.reconnectAttempts < delays.length && (this.deps.canReconnect ? this.deps.canReconnect() : true);
        if (canRetry) {
            const delayMs = delays[this.reconnectAttempts++];
            logger.warn(`WebRTC viewer interrupted (${reason}); reconnecting in ${delayMs}ms...`);
            p2pTelemetry.emit({
                event: "viewer_reconnecting",
                role: "viewer",
                tier: this.meta.tier,
                reason,
            });
            this.updateMeta({ state: "reconnecting", rttMs: null, error: null });
            if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
            this.reconnectTimer = setTimeout(() => {
                this.reconnectTimer = null;
                if (!this.closed && !this.failed) {
                    void this.connect();
                }
            }, delayMs);
            return;
        }

        this.fail(reason);
    }

    private fail(reason: string): void {
        if (this.closed || this.failed) return;
        this.failed = true;
        this.connectGen++;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this.deps.cancelWatch(this.deps.streamId);
        this.cleanupConnection();
        logger.warn("WebRTC viewer failed:", reason);
        p2pTelemetry.emit(
            {
                event: "viewer_failed",
                role: "viewer",
                tier: this.meta.tier,
                error: reason,
                ok: false,
            },
            true
        );
        this.updateMeta({ state: "error", error: reason });
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.connectGen++;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this.deps.cancelWatch(this.deps.streamId);
        this.cleanupConnection();
        this.frameListeners.clear();
        this.audioListeners.clear();
        this.metaListeners.clear();
    }
}
