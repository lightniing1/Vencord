/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { type ChildProcess, spawn } from "node:child_process";
import dgram from "node:dgram";
import os from "node:os";

import { ensureAudioHelper, resolveAudioHelper } from "./audioHelperManager";
import {
    buildCaptureArgs as buildCaptureArgsFromOpts,
    canUseBFrames,
    type CaptureBackendKind,
    estimateAudioLeadOffsetMs,
    resolveActiveEncoderName,
} from "./captureArgs";
import {
    decryptPayload,
    type DerivedRoomKeys,
    deriveRoomKeys,
    encryptPayload,
    randomSrtPassphrase,
    randomToken,
} from "./crypto";
import {
    downloadManagedFfmpeg,
    type FfmpegCapabilities,
    resolveFfmpeg,
    selectBestEncoder,
} from "./ffmpegManager";
import { createLocalHttpFrameBridge, type LocalHttpBridge } from "./localHttpBridge";
import { MpegTsAudioInjector, PTS_MOD_90K } from "./mpegtsAudioInjector";
import { OggOpusExtractor } from "./oggOpusExtractor";
import {
    buildSrtUrl,
    detectOutboundIpv6,
    killProcessTree,
    redactSecrets,
    spawnFfmpeg,
    SRT_LATENCY_FIDELITY_US,
    SRT_LATENCY_LOW_US,
    stopAudioHelperGracefully,
    tryDetectOutboundIpv6,
} from "./processUtils";
import {
    type AcceptPayload,
    type ActiveStreamInfo,
    type AudioBitrateKbps,
    type CaptureBounds,
    type CaptureSourceKind,
    type CodecSwitchResult,
    computeScaledDimensions,
    computeWindowTargetDimensions,
    type ConcreteEncoderKind,
    DEFAULT_AUDIO_BITRATE_KBPS,
    DEFAULT_H264_CODEC,
    DEFAULT_HEVC_CODEC,
    DEFAULT_OPUS_CHANNELS,
    DEFAULT_OPUS_SAMPLE_RATE,
    type EngineRole,
    type EngineStatus,
    formatEncoderHardwareLabel,
    type HardwareCapabilitiesInfo,
    type IceServersResponse,
    isFreshTimestamp,
    isGlobalUnicastIpv6,
    isValidId,
    isValidNonce,
    isValidSdp,
    isValidWindowHwnd,
    type JoinPayload,
    type JoinTransportMode,
    type LocalPlayerEndpoint,
    nextHigherQuality,
    nextLowerQuality,
    parseGpuRendererName,
    type PendingWebRtcJoin,
    type PollStreamOptions,
    type PresenceRoomOptions,
    type PresenceSessionInfo,
    QUALITY_RANK,
    type QualityStepDownResult,
    type RawEncryptedStreamRecord,
    sanitizeViewerIds,
    shouldRelaunchForWindowResize,
    type StartStreamOptions,
    type StreamLatencyMode,
    type StreamMeta,
    type StreamQualityPreset,
    type StreamResolutionPreset,
    type TelemetryEvent,
    type VideoCodecKind,
    type WatchedStreamStatus,
    type WatchStreamOptions,
    type WebRtcWatchOptions,
} from "./protocol";
import {
    buildPresenceSession,
    decryptPresenceRecords,
    fetchIceServers,
    fetchPresenceStreams,
    postTelemetryEvents,
    sanitizeThumbnail,
    signalingFetch,
    waitForAccept,
} from "./signalingClient";
import {
    startWin32WindowWatcher,
    type Win32WindowState,
    type Win32WindowWatcherHandle,
} from "./win32WindowWatcher";

export { detectOutboundIpv6, tryDetectOutboundIpv6 };

const MAX_VIEWERS = 8;
const MAX_WATCHED_STREAMS = 4;
const MAX_PENDING_WEBRTC_JOINS = 16;
const MAX_SEEN_NONCES = 256;
const PIPE_BACKPRESSURE_LIMIT_BYTES = 2 * 1024 * 1024;
const MPEGTS_PACKET_BYTES = 188;
const MPEGTS_SYNC_BYTE = 0x47;
const HEARTBEAT_MS = 8_000;
const HEARTBEAT_RETRY_MS = 2_000;
const JOIN_POLL_MS = 600;
const FFMPEG_UPGRADE_COOLDOWN_MS = 20 * 60_000;
const CAPTURE_HEALTHY_RESET_MS = 15_000;
const MAX_GFX_CONSECUTIVE_RECOVERIES = 5;
const GFX_RECOVERY_BACKOFF_MS = [600, 1_200, 2_000, 3_000, 4_000] as const;

interface ViewerRelay {
    viewerId: string;
    srtPort: number;
    process: ChildProcess;
}

interface WatchedStreamSession {
    streamId: string;
    streamerId: string;
    channelId: string;
    streamMeta: StreamMeta;
    bridge: LocalHttpBridge;
}

export interface EngineCallbacks {
    /** Optional override for capture input args (used in automated tests when desktop duplication is unavailable). */
    captureInputOverride?: string[];
    /** Optional override for audio capture input args (used in automated E2E audio tests). */
    audioInputOverride?: string[];
    /** Force loopback `::1` for local self-tests on a single machine. */
    forceLoopbackIpv6?: boolean;
}

export class P2PStreamEngine {
    // Outgoing broadcast state (completely independent from watched remote streams)
    private broadcastActive = false;
    private broadcastGen = 0;
    private broadcastAbort: AbortController | null = null;
    private broadcastChannelId: string | null = null;
    private broadcastStreamId: string | null = null;
    private broadcastMeta: StreamMeta | null = null;
    private broadcastSrtLatencyUs = SRT_LATENCY_FIDELITY_US;
    private broadcastEncoder: ConcreteEncoderKind | null = null;
    private broadcastQuality: StreamQualityPreset | null = null;
    private initialBroadcastQuality: StreamQualityPreset | null = null;
    private broadcastVideoCodec: VideoCodecKind = "hevc";
    private broadcastHasBFrames = false;
    private broadcastWindowMinimized = false;
    private windowWatcher: Win32WindowWatcherHandle | null = null;
    private windowResizeTimer: ReturnType<typeof setTimeout> | null = null;
    private relaunchCaptureForQuality: ((nextQuality: StreamQualityPreset) => void) | null = null;
    private relaunchCaptureForCodec: ((nextCodec: VideoCodecKind) => void) | null = null;
    private broadcastCaptureBackend: CaptureBackendKind | null = null;
    private broadcastZeroCopy = false;
    private captureFallbackReason: string | null = null;
    private audioError: string | null = null;
    private captureRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
    private ipv6: string | null = null;
    private lastError: string | null = null;
    private lastErrorRole: "streamer" | "viewer" | null = null;
    private lastStopReason: string | null = null;

    private setLastError(msg: string | null, role: "streamer" | "viewer" | null = null): void {
        this.lastError = msg;
        this.lastErrorRole = msg ? role : null;
    }

    private ffmpegCaps: FfmpegCapabilities | null = null;
    private ffmpegDownloadPromise: Promise<FfmpegCapabilities> | null = null;
    private lastFfmpegUpgradeFailedAt = 0;
    private downloadingFfmpeg = false;
    private downloadProgress = 0;

    // Streamer resources (lossless OS pipe fan-out — zero localhost UDP drops)
    private captureProc: ChildProcess | null = null;
    private audioCaptureProc: ChildProcess | null = null;
    private audioEncodeProc: ChildProcess | null = null;
    private mpegtsAudioInjector: MpegTsAudioInjector | null = null;
    private readonly viewerRelays = new Map<string, ViewerRelay>();
    private webrtcViewerIds: string[] = [];
    private viewerAnnounceTimer: ReturnType<typeof setTimeout> | null = null;
    private triggerViewerAnnounce: (() => void) | null = null;
    private readonly reservedPorts = new Set<number>();
    private readonly seenJoinNonces = new Set<string>();
    private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
    private joinPollTimer: ReturnType<typeof setTimeout> | null = null;
    private activeSignalingUrl: string | null = null;
    private activeRoomKeys: DerivedRoomKeys | null = null;
    private activeGuildKeys: DerivedRoomKeys | null = null;
    private activeStreamerSecret: string | null = null;
    private previewBridge: LocalHttpBridge | null = null;
    private pendingPreviewPromise: Promise<LocalPlayerEndpoint> | null = null;
    private previewUiActive = false;
    private webrtcHostRefCount = 0;
    private readonly pendingWebRtcJoins: PendingWebRtcJoin[] = [];
    private cachedIpv6Check: { ok: boolean; checkedAt: number } | null = null;

    // Concurrent watched remote streams (up to MAX_WATCHED_STREAMS simultaneously)
    private readonly watchedStreams = new Map<string, WatchedStreamSession>();
    private readonly pendingWatchAborts = new Map<string, AbortController>();
    private readonly streamViewerSecrets = new Map<string, string>();

    private readonly callbacks: EngineCallbacks;

    constructor(callbacks: EngineCallbacks = {}) {
        this.callbacks = callbacks;
    }

    private getCombinedViewerIds(): string[] {
        return sanitizeViewerIds(
            [...this.viewerRelays.keys(), ...this.webrtcViewerIds],
            this.broadcastMeta?.streamerId
        );
    }

    getStatus(): EngineStatus {
        const watchedList: WatchedStreamStatus[] = Array.from(this.watchedStreams.values()).map(w => ({
            streamId: w.streamId,
            streamerId: w.streamerId,
            channelId: w.channelId,
            playerUrl: w.bridge.playerUrl,
            playerToken: w.bridge.playerToken,
            streamMeta: w.streamMeta,
        }));
        const firstWatched = watchedList[0] ?? null;
        const srtViewerIds = Array.from(this.viewerRelays.keys());
        const combinedViewerIds = this.getCombinedViewerIds();
        const role: EngineRole = this.broadcastActive
            ? "streaming"
            : watchedList.length > 0
              ? "watching"
              : "idle";

        return {
            role,
            streaming: this.broadcastActive,
            channelId: this.broadcastChannelId ?? firstWatched?.channelId ?? null,
            streamId: this.broadcastStreamId ?? firstWatched?.streamId ?? null,
            ipv6: this.ipv6,
            viewerCount: combinedViewerIds.length,
            srtViewerIds,
            playerUrl: this.previewUiActive ? (this.previewBridge?.playerUrl ?? null) : (firstWatched?.playerUrl ?? null),
            playerToken: this.previewUiActive ? (this.previewBridge?.playerToken ?? null) : (firstWatched?.playerToken ?? null),
            previewActive: this.broadcastActive && this.previewUiActive && this.previewBridge !== null,
            previewUrl: this.previewUiActive ? (this.previewBridge?.playerUrl ?? null) : null,
            previewToken: this.previewUiActive ? (this.previewBridge?.playerToken ?? null) : null,
            streamMeta: this.broadcastMeta ?? firstWatched?.streamMeta ?? null,
            watched: watchedList,
            ffmpegReady: this.ffmpegCaps !== null,
            ffmpegNeedsUpgrade:
                process.platform === "win32" &&
                this.ffmpegCaps !== null &&
                !this.ffmpegCaps.hasGfxcaptureDupFrames &&
                (this.lastFfmpegUpgradeFailedAt === 0 ||
                    Date.now() - this.lastFfmpegUpgradeFailedAt >= FFMPEG_UPGRADE_COOLDOWN_MS),
            downloadingFfmpeg: this.downloadingFfmpeg,
            downloadProgress: this.downloadProgress,
            lastError: this.lastError,
            lastErrorRole: this.lastErrorRole,
            lastStopReason: this.lastStopReason,
            resolvedEncoder: this.broadcastEncoder,
            captureBackend: this.broadcastCaptureBackend,
            zeroCopy: this.broadcastZeroCopy,
            captureFallbackReason: this.captureFallbackReason,
            audioError: this.audioError,
            quality: this.broadcastQuality ?? undefined,
            initialQuality: this.initialBroadcastQuality ?? undefined,
            videoCodec: this.broadcastActive ? this.broadcastVideoCodec : undefined,
            windowMinimized: this.broadcastActive ? this.broadcastWindowMinimized : undefined,
        };
    }

    /** Steps down broadcast bitrate quality by one tier on sustained congestion. */
    stepDownBroadcastQuality(): QualityStepDownResult {
        if (!this.broadcastActive || !this.broadcastQuality || !this.relaunchCaptureForQuality) {
            return { changed: false, fromQuality: this.broadcastQuality, toQuality: null };
        }
        const next = nextLowerQuality(this.broadcastQuality);
        if (!next) {
            return { changed: false, fromQuality: this.broadcastQuality, toQuality: null };
        }
        const prev = this.broadcastQuality;
        this.relaunchCaptureForQuality(next);
        return { changed: true, fromQuality: prev, toQuality: next };
    }

    /** Steps up broadcast bitrate quality by one tier after stabilization, capped at initialBroadcastQuality. */
    stepUpBroadcastQuality(): QualityStepDownResult {
        if (
            !this.broadcastActive ||
            !this.broadcastQuality ||
            !this.initialBroadcastQuality ||
            !this.relaunchCaptureForQuality
        ) {
            return { changed: false, fromQuality: this.broadcastQuality, toQuality: null };
        }
        const next = nextHigherQuality(this.broadcastQuality);
        if (!next || QUALITY_RANK[next] > QUALITY_RANK[this.initialBroadcastQuality]) {
            return { changed: false, fromQuality: this.broadcastQuality, toQuality: null };
        }
        const prev = this.broadcastQuality;
        this.relaunchCaptureForQuality(next);
        return { changed: true, fromQuality: prev, toQuality: next };
    }

    /** Restores broadcast bitrate quality back to the streamer's initial preset when no viewers remain. */
    resetBroadcastQualityIfIdle(): QualityStepDownResult {
        if (
            !this.broadcastActive ||
            !this.broadcastQuality ||
            !this.initialBroadcastQuality ||
            !this.relaunchCaptureForQuality ||
            this.viewerRelays.size > 0 ||
            this.broadcastQuality === this.initialBroadcastQuality
        ) {
            return { changed: false, fromQuality: this.broadcastQuality, toQuality: null };
        }
        const prev = this.broadcastQuality;
        const target = this.initialBroadcastQuality;
        this.relaunchCaptureForQuality(target);
        return { changed: true, fromQuality: prev, toQuality: target };
    }

    /** Switches active broadcast from HEVC to H.264 when a viewer lacks H.265 decoding support. */
    switchBroadcastToH264(): CodecSwitchResult {
        if (!this.broadcastActive || !this.relaunchCaptureForCodec) {
            const codec = this.broadcastVideoCodec;
            return {
                changed: false,
                codec,
                codecString: codec === "h264" ? DEFAULT_H264_CODEC : DEFAULT_HEVC_CODEC,
                hasBFrames: this.broadcastHasBFrames,
            };
        }
        if (this.broadcastVideoCodec === "h264") {
            return { changed: false, codec: "h264", codecString: DEFAULT_H264_CODEC, hasBFrames: this.broadcastHasBFrames };
        }
        this.relaunchCaptureForCodec("h264");
        return { changed: true, codec: "h264", codecString: DEFAULT_H264_CODEC, hasBFrames: this.broadcastHasBFrames };
    }

    /** Returns cached real hardware encoder capabilities for the Share modal tooltip and dropdown. */
    async getHardwareCapabilities(customPath?: string): Promise<HardwareCapabilitiesInfo> {
        const [caps, helperPath] = await Promise.all([
            this.ffmpegCaps ? Promise.resolve(this.ffmpegCaps) : resolveFfmpeg(customPath),
            resolveAudioHelper(),
        ]);
        const audioHelperReady = Boolean(helperPath);
        if (!caps) {
            return {
                ffmpegReady: false,
                audioHelperReady,
                hasGfxcapture: false,
                hasDdagrab: false,
                workingEncoders: [],
                directD3d11Encoders: [],
                directD3d11DdagrabEncoders: [],
                recommendedEncoder: "libx265",
            };
        }
        if (!this.ffmpegCaps || caps.hasGfxcaptureDupFrames || !this.ffmpegCaps.hasGfxcaptureDupFrames) {
            this.ffmpegCaps = caps;
        }
        return {
            ffmpegReady: true,
            audioHelperReady,
            hasPulseAudio: Boolean(caps.hasPulse),
            hasGfxcapture: caps.hasGfxcapture,
            hasDdagrab: caps.ddagrabWorking,
            workingEncoders: caps.workingEncoders,
            directD3d11Encoders: caps.directD3d11Encoders,
            directD3d11DdagrabEncoders: caps.directD3d11DdagrabEncoders,
            recommendedEncoder: selectBestEncoder(caps, "auto"),
        };
    }

    private async allocateFreeUdpPort(family: "udp4" | "udp6", address: string): Promise<number> {
        for (let attempt = 0; attempt < 16; attempt++) {
            const port = await new Promise<number>((resolve, reject) => {
                const sock = dgram.createSocket(family);
                sock.once("error", err => {
                    try {
                        sock.close();
                    } catch {
                        // ignore
                    }
                    reject(err);
                });
                sock.bind(0, address, () => {
                    const p = sock.address().port;
                    sock.close(() => resolve(p));
                });
            });
            if (!this.reservedPorts.has(port)) {
                this.reservedPorts.add(port);
                return port;
            }
        }
        throw new Error("Could not allocate an unreserved UDP port.");
    }

    async ensureFfmpeg(
        customPath?: string,
        opts?: { requireGfxcaptureDupFrames?: boolean }
    ): Promise<FfmpegCapabilities> {
        const wantsDupFramesUpgrade =
            process.platform === "win32" &&
            !customPath?.trim() &&
            opts?.requireGfxcaptureDupFrames !== false;
        const resolved = await resolveFfmpeg(
            customPath,
            wantsDupFramesUpgrade ? { requireGfxcaptureDupFrames: true } : undefined
        );
        if (resolved) {
            if (
                customPath?.trim() ||
                !this.ffmpegCaps ||
                resolved.hasGfxcaptureDupFrames ||
                !this.ffmpegCaps.hasGfxcaptureDupFrames
            ) {
                this.ffmpegCaps = resolved;
            }
            return resolved;
        }
        const legacy = wantsDupFramesUpgrade ? await resolveFfmpeg(undefined) : null;
        if (
            legacy &&
            !this.ffmpegDownloadPromise &&
            this.lastFfmpegUpgradeFailedAt > 0 &&
            Date.now() - this.lastFfmpegUpgradeFailedAt < FFMPEG_UPGRADE_COOLDOWN_MS
        ) {
            this.ffmpegCaps = legacy;
            return legacy;
        }
        if (!this.ffmpegDownloadPromise) {
            this.downloadingFfmpeg = true;
            this.downloadProgress = 0;
            this.ffmpegDownloadPromise = downloadManagedFfmpeg(pct => {
                this.downloadProgress = pct;
            }).finally(() => {
                this.downloadingFfmpeg = false;
                this.ffmpegDownloadPromise = null;
            });
        }
        try {
            const downloaded = await this.ffmpegDownloadPromise;
            this.lastFfmpegUpgradeFailedAt = 0;
            this.ffmpegCaps = downloaded;
            return downloaded;
        } catch (err) {
            if (legacy) {
                this.lastFfmpegUpgradeFailedAt = Date.now();
                this.ffmpegCaps = legacy;
                return legacy;
            }
            throw err;
        }
    }

    private getViewerSecret(streamId: string): string {
        const existing = this.streamViewerSecrets.get(streamId);
        if (existing) return existing;
        if (this.streamViewerSecrets.size >= 64) {
            const oldest = this.streamViewerSecrets.keys().next().value;
            if (oldest !== undefined) this.streamViewerSecrets.delete(oldest);
        }
        const secret = randomToken(32);
        this.streamViewerSecrets.set(streamId, secret);
        return secret;
    }

    /** Checks cached global unicast IPv6 availability (cached 60s; zero packets sent). */
    async hasIpv6Connectivity(): Promise<boolean> {
        const now = Date.now();
        if (this.cachedIpv6Check && now - this.cachedIpv6Check.checkedAt < 60_000) {
            return this.cachedIpv6Check.ok;
        }
        const ip = await tryDetectOutboundIpv6(this.callbacks.forceLoopbackIpv6);
        const ok = ip !== null;
        this.cachedIpv6Check = { ok, checkedAt: now };
        return ok;
    }

    /** Mints short-lived Cloudflare Realtime TURN + STUN ICE servers via the signaling Worker. */
    async getIceServers(opts: PollStreamOptions): Promise<IceServersResponse> {
        return fetchIceServers(opts);
    }

    /** Sends non-PII structured telemetry events to Cloudflare Workers Observability (never throws). */
    async sendTelemetry(opts: PollStreamOptions, events: TelemetryEvent[]): Promise<void> {
        return postTelemetryEvents(opts, events);
    }

    /** Builds authenticated WebSocket push session info for a channel or `guild:<id>` presence scope. */
    getPresenceSession(opts: PresenceRoomOptions): PresenceSessionInfo {
        return buildPresenceSession(opts);
    }

    /** Decrypts and strictly validates raw encrypted stream records from WebSocket push or HTTP poll. */
    decryptRoomStreams(
        opts: { groupKey: string; scopeId: string },
        rawList: RawEncryptedStreamRecord[]
    ): ActiveStreamInfo[] {
        return decryptPresenceRecords(opts, rawList);
    }

    /** Polls the signaling server for all active P2P streams in a channel or `guild:<id>` presence scope. */
    async pollPresenceStreams(opts: PresenceRoomOptions): Promise<ActiveStreamInfo[]> {
        return fetchPresenceStreams(opts);
    }

    /** Polls the signaling server for all active P2P streams in this voice channel. */
    async pollActiveStreams(opts: PollStreamOptions): Promise<ActiveStreamInfo[]> {
        if (!opts || typeof opts !== "object" || typeof opts.channelId !== "string") {
            return [];
        }
        return this.pollPresenceStreams({
            signalingUrl: opts.signalingUrl,
            groupKey: opts.groupKey,
            scopeId: opts.channelId,
        });
    }

    /** Convenience wrapper returning the first active P2P stream (legacy compatibility). */
    async pollActiveStream(opts: PollStreamOptions): Promise<ActiveStreamInfo | null> {
        const list = await this.pollActiveStreams(opts);
        return list[0] ?? null;
    }

    /** Starts screen or window capture + single-encode pipe fan-out + encrypted signaling announcement. */
    async startStreaming(opts: StartStreamOptions): Promise<EngineStatus> {
        await this.stopStreaming();
        const gen = ++this.broadcastGen;
        const abort = new AbortController();
        this.broadcastAbort = abort;
        this.setLastError(null);
        this.lastStopReason = null;

        try {
            if (!isValidId(opts.streamerId)) throw new Error("Invalid streamerId.");
            const sourceKind: CaptureSourceKind = opts.sourceKind === "window" ? "window" : "screen";
            const monitorIdx = Number.isFinite(opts.monitorIndex)
                ? Math.max(0, Math.min(16, Math.trunc(opts.monitorIndex!)))
                : 0;
            const windowHwnd = sourceKind === "window" ? opts.windowHwnd : undefined;
            if (sourceKind === "window" && !isValidWindowHwnd(windowHwnd)) {
                throw new Error("Invalid window handle selected for capture.");
            }
            const fps =
                Number.isFinite(opts.fps) && opts.fps > 0
                    ? Math.max(15, Math.min(240, Math.trunc(opts.fps)))
                    : 60;
            const sourceName = (opts.sourceName || (sourceKind === "window" ? "Window" : `Screen ${monitorIdx + 1}`)).slice(0, 96);

            const caps = await this.ensureFfmpeg(opts.ffmpegPath);
            if (gen !== this.broadcastGen) throw new Error("Session cancelled.");

            const encoder = selectBestEncoder(caps, opts.encoder);
            // IPv6 is optional: IPv4-only hosts broadcast over Tier 2/3 WebRTC DataChannel transparently
            const ipv6 = await tryDetectOutboundIpv6(this.callbacks.forceLoopbackIpv6);
            this.cachedIpv6Check = { ok: ipv6 !== null, checkedAt: Date.now() };
            if (gen !== this.broadcastGen) throw new Error("Session cancelled.");

            let currentQuality: StreamQualityPreset =
                opts.quality === "very_low" ||
                opts.quality === "low" ||
                opts.quality === "balanced" ||
                opts.quality === "ultra"
                    ? opts.quality
                    : "high";
            const resolutionPreset: StreamResolutionPreset =
                opts.resolution === "720p" ||
                opts.resolution === "1080p" ||
                opts.resolution === "1440p" ||
                opts.resolution === "4k"
                    ? opts.resolution
                    : "native";
            let currentSourceWidth = opts.sourceWidth;
            let currentSourceHeight = opts.sourceHeight;
            let activeTargetDims = computeWindowTargetDimensions(currentSourceWidth, currentSourceHeight, resolutionPreset);
            let activeCaptureScaled = Boolean(
                computeScaledDimensions(currentSourceWidth, currentSourceHeight, resolutionPreset)?.scaled
            );
            let handleWindowStateChange: ((st: Win32WindowState) => void) | null = null;
            let latestStartupWindowState: Win32WindowState | null = null;
            const handleWatcherUnexpectedExit = () => {
                if (gen !== this.broadcastGen || !this.broadcastActive) return;
                this.windowWatcher = null;
                if (this.broadcastWindowMinimized) {
                    this.broadcastWindowMinimized = false;
                    if (this.broadcastMeta) {
                        this.broadcastMeta = { ...this.broadcastMeta, windowMinimized: undefined };
                    }
                    handleWindowStateChange?.({ exists: true, minimized: false, width: currentSourceWidth ?? 1280, height: currentSourceHeight ?? 720 });
                }
            };

            if (process.platform === "win32" && sourceKind === "window" && windowHwnd && !this.callbacks.captureInputOverride) {
                const watcher = startWin32WindowWatcher(
                    windowHwnd,
                    st => {
                        if (gen !== this.broadcastGen) return;
                        if (handleWindowStateChange) {
                            handleWindowStateChange(st);
                        } else {
                            latestStartupWindowState = st;
                        }
                    },
                    handleWatcherUnexpectedExit
                );
                if (watcher) {
                    this.windowWatcher = watcher;
                    const initialState = await watcher.initialState;
                    if (gen !== this.broadcastGen) {
                        await watcher.stop();
                        throw new Error("Session cancelled.");
                    }
                    if (initialState) {
                        if (!initialState.exists) {
                            throw new Error(
                                "Could not capture the selected window (it may have been closed). Try sharing another window or screen."
                            );
                        }
                        const initiallyMinimized =
                            initialState.minimized || initialState.width < 64 || initialState.height < 64;
                        if (initiallyMinimized) {
                            this.broadcastWindowMinimized = true;
                            activeTargetDims = null;
                        } else {
                            this.broadcastWindowMinimized = false;
                            currentSourceWidth = initialState.width;
                            currentSourceHeight = initialState.height;
                            activeTargetDims = computeWindowTargetDimensions(
                                currentSourceWidth,
                                currentSourceHeight,
                                resolutionPreset
                            );
                            activeCaptureScaled = Boolean(
                                computeScaledDimensions(currentSourceWidth, currentSourceHeight, resolutionPreset)?.scaled
                            );
                        }
                    } else {
                        // Watcher timed out or exited before reporting initial state; drop it so
                        // `isWgcWindowGone` fallback handles window close cleanly.
                        this.windowWatcher = null;
                        void watcher.stop();
                    }
                }
            }

            const scaledTarget = computeScaledDimensions(currentSourceWidth, currentSourceHeight, resolutionPreset);
            const latencyMode: StreamLatencyMode =
                opts.latencyMode === "low_latency" ? "low_latency" : "max_fidelity";
            const srtLatencyUs = latencyMode === "max_fidelity" ? SRT_LATENCY_FIDELITY_US : SRT_LATENCY_LOW_US;

            const audioBitrateKbps: AudioBitrateKbps =
                opts.audioBitrateKbps === 128 ||
                opts.audioBitrateKbps === 192 ||
                opts.audioBitrateKbps === 256 ||
                opts.audioBitrateKbps === 320
                    ? opts.audioBitrateKbps
                    : DEFAULT_AUDIO_BITRATE_KBPS;

            const canUseSrt = ipv6 !== null && caps.hasLibsrt;
            const canUseLinuxPulse = process.platform === "linux" && Boolean(caps.hasPulse);
            const wantAudio =
                opts.enableAudio === true &&
                (Boolean(this.callbacks.audioInputOverride) || process.platform === "win32" || canUseLinuxPulse);

            let helperPath: string | null = null;
            if (wantAudio && !this.callbacks.audioInputOverride && process.platform === "win32") {
                helperPath = await ensureAudioHelper();
                if (gen !== this.broadcastGen) throw new Error("Session cancelled.");
            }
            const audioEnabled = Boolean(wantAudio && (this.callbacks.audioInputOverride || helperPath || canUseLinuxPulse));

            const keys = deriveRoomKeys(opts.groupKey, opts.channelId);
            const streamId = randomToken(16);
            const streamerSecret = randomToken(32);

            let captureOriginPts90k: bigint | null = null;
            let captureOriginHrtimeNs: bigint | null = null;
            let lastObservedVideoPts90k: bigint | null = null;
            let lastObservedVideoWallNs: bigint | null = null;
            let sustainedDriftStartNs: bigint | null = null;
            let sustainedDriftCount = 0;
            let currentAudioLeadOffsetMs = 25;
            const injector = audioEnabled ? new MpegTsAudioInjector() : null;
            this.mpegtsAudioInjector = injector;

            // 1. Spawn pure GPU video capture + video encode process writing MPEG-TS to stdout (`pipe:1`)
            //    Completely decoupled from audio so WASAPI jitter or silence can NEVER cause video frame drops.
            const initialBackend: CaptureBackendKind = this.callbacks.captureInputOverride
                ? "override"
                : process.platform === "win32" && sourceKind === "screen" && caps.ddagrabWorking && (!scaledTarget?.scaled || !caps.hasGfxcapture)
                  ? "ddagrab"
                  : process.platform === "win32" && caps.hasGfxcapture
                    ? "gfxcapture"
                    : process.platform === "win32"
                      ? "gdigrab"
                      : "x11grab";

            let currentVideoCodec: VideoCodecKind = "hevc";
            const safeEncoderGpu = parseGpuRendererName(opts.encoderGpu);
            this.broadcastEncoder = encoder;
            this.broadcastQuality = currentQuality;
            this.initialBroadcastQuality = currentQuality;
            this.broadcastVideoCodec = "hevc";
            this.captureFallbackReason = null;
            this.audioError = null;
            let ddaRecoveryCount = 0;
            let gfxConsecutiveFailures = 0;
            let captureStartedAtMs = 0;
            let hadAnyVideoData = false;
            let pendingRecoveryReason: string | null = null;
            let lastAnnounceError: string | null = null;
            const WGC_WINDOW_GONE_RE = /(?:Failed to setup graphics capture|Failed to start WGC thread|cannot find window|invalid\s+hwnd)/i;
            const isWgcWindowGone = (backend: CaptureBackendKind, stderr: string) =>
                backend === "gfxcapture" && sourceKind === "window" && WGC_WINDOW_GONE_RE.test(stderr);
            const formatStartupExitError = (backend: CaptureBackendKind | null, code: number | null, stderr: string) =>
                backend && isWgcWindowGone(backend, stderr)
                    ? "Could not capture the selected window (it may be minimized, protected, or closed). Try sharing the screen instead."
                    : `Capture encoder failed during startup (code ${code ?? "null"}): ${stderr}`;

            const launchCapture = (
                backend: CaptureBackendKind,
                qualityOverride?: StreamQualityPreset,
                codecOverride?: VideoCodecKind
            ): { proc: ChildProcess; getStderrTail: () => string } => {
                if (this.captureRecoveryTimer) {
                    clearTimeout(this.captureRecoveryTimer);
                    this.captureRecoveryTimer = null;
                }
                if (this.windowResizeTimer) {
                    clearTimeout(this.windowResizeTimer);
                    this.windowResizeTimer = null;
                }
                if (this.captureProc && this.captureProc.exitCode === null) {
                    const prevProc = this.captureProc;
                    this.captureProc = null;
                    void killProcessTree(prevProc, false);
                }
                injector?.reset();
                captureOriginPts90k = null;
                captureOriginHrtimeNs = null;
                lastObservedVideoPts90k = null;
                lastObservedVideoWallNs = null;
                sustainedDriftStartNs = null;
                sustainedDriftCount = 0;
                this.previewBridge?.resetTimeline();

                const effectiveCodec = codecOverride ?? currentVideoCodec;
                const { args: captureArgs, zeroCopy, hasBFrames } = buildCaptureArgsFromOpts({
                    sourceKind,
                    monitorIdx,
                    windowHwnd,
                    fps,
                    encoder,
                    quality: qualityOverride ?? currentQuality,
                    latencyMode,
                    caps,
                    captureBackend: backend,
                    captureInputOverride: this.callbacks.captureInputOverride,
                    monitorBounds: opts.monitorBounds,
                    videoCodec: effectiveCodec,
                    resolution: resolutionPreset,
                    sourceWidth: currentSourceWidth,
                    sourceHeight: currentSourceHeight,
                });
                currentAudioLeadOffsetMs = estimateAudioLeadOffsetMs(encoder, effectiveCodec, fps, hasBFrames, caps);
                injector?.setAudioLeadOffsetMs(currentAudioLeadOffsetMs);
                const spawned = spawnFfmpeg(
                    caps.binaryPath,
                    captureArgs,
                    { pipeStdin: false, captureStdout: true },
                    err => {
                        if (gen === this.broadcastGen) {
                            this.lastStopReason = "capture_spawn_failed";
                            this.setLastError(`Failed to spawn capture FFmpeg: ${err.message}`, "streamer");
                            void this.stopStreaming();
                        }
                    }
                );
                captureStartedAtMs = Date.now();
                const { proc } = spawned;
                this.captureProc = proc;
                this.broadcastCaptureBackend = backend;
                this.broadcastZeroCopy = zeroCopy;
                this.broadcastHasBFrames = hasBFrames;
                this.previewBridge?.setHasBFrames(hasBFrames);
                if (this.broadcastMeta) {
                    this.broadcastMeta = {
                        ...this.broadcastMeta,
                        hasBFrames,
                        latencyMode,
                        encoderLabel: formatEncoderHardwareLabel(
                            resolveActiveEncoderName(encoder, effectiveCodec, caps),
                            zeroCopy,
                            safeEncoderGpu
                        ),
                    };
                }

                if (proc.pid) {
                    try {
                        os.setPriority(proc.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
                    } catch {
                        // best-effort process priority elevation
                    }
                }

                // 2. Lossless 188-byte-aligned MPEG-TS fan-out directly into local preview & viewer SRT relay stdin pipes
                let tsResidual: Buffer = Buffer.alloc(0);
                let gotVideoData = false;
                proc.stdout!.on("data", (chunk: Buffer) => {
                    if (this.captureProc !== proc || gen !== this.broadcastGen || this.broadcastWindowMinimized) return;
                    let buf: Buffer = tsResidual.length > 0 ? Buffer.concat([tsResidual, chunk]) : chunk;

                    // Ensure alignment to 188-byte MPEG-TS packet sync boundary (`0x47` verified across 2 packets when available)
                    if (buf.length > 0 && buf[0] !== MPEGTS_SYNC_BYTE) {
                        let syncIdx = -1;
                        for (let i = 0; i < buf.length; i++) {
                            if (buf[i] === MPEGTS_SYNC_BYTE && (i + MPEGTS_PACKET_BYTES >= buf.length || buf[i + MPEGTS_PACKET_BYTES] === MPEGTS_SYNC_BYTE)) {
                                syncIdx = i;
                                break;
                            }
                        }
                        if (syncIdx === -1) {
                            tsResidual = Buffer.alloc(0);
                            return;
                        }
                        buf = buf.subarray(syncIdx);
                    }

                    const alignedLen = buf.length - (buf.length % MPEGTS_PACKET_BYTES);
                    if (alignedLen <= 0) {
                        tsResidual = Buffer.from(buf);
                        return;
                    }

                    const toSend = buf.subarray(0, alignedLen);
                    tsResidual = alignedLen < buf.length ? Buffer.from(buf.subarray(alignedLen)) : Buffer.alloc(0);
                    gotVideoData = true;
                    hadAnyVideoData = true;
                    if (captureStartedAtMs > 0 && Date.now() - captureStartedAtMs >= CAPTURE_HEALTHY_RESET_MS) {
                        gfxConsecutiveFailures = 0;
                        ddaRecoveryCount = 0;
                    }
                    if (pendingRecoveryReason) {
                        this.captureFallbackReason = pendingRecoveryReason;
                        pendingRecoveryReason = null;
                    }
                    const prevVideoPts = injector?.latestVideoPts ?? null;
                    if (this.viewerRelays.size > 0) {
                        const relayChunk = injector ? injector.processVideoTsChunk(toSend) : toSend;
                        for (const relay of this.viewerRelays.values()) {
                            const { stdin } = relay.process;
                            if (stdin && !stdin.destroyed && stdin.writable && stdin.writableLength < PIPE_BACKPRESSURE_LIMIT_BYTES) {
                                stdin.write(relayChunk);
                            }
                        }
                    } else if (injector) {
                        injector.observeVideoTsChunk(toSend);
                        injector.resetAudioContinuity();
                    }
                    if (injector && injector.latestVideoPts !== null) {
                        const nowNs = process.hrtime.bigint();
                        const expectedFromVideo90k = (injector.latestVideoPts + BigInt(currentAudioLeadOffsetMs) * 90n) % PTS_MOD_90K;
                        if (captureOriginPts90k === null || captureOriginHrtimeNs === null) {
                            // Anchor the unified 90 kHz A/V clock to the first observed video PES PTS + encoder lead offset.
                            captureOriginPts90k = expectedFromVideo90k;
                            captureOriginHrtimeNs = nowNs;
                            lastObservedVideoPts90k = injector.latestVideoPts;
                            lastObservedVideoWallNs = nowNs;
                        } else if (injector.latestVideoPts !== prevVideoPts) {
                            // Require sustained real-time video advance before re-anchoring so stale frames
                            // flushed after a static VFR pause never yank live audio backward.
                            const wallDeltaNs = lastObservedVideoWallNs !== null ? nowNs - lastObservedVideoWallNs : 0n;
                            const ptsDeltaTicks =
                                lastObservedVideoPts90k !== null
                                    ? (injector.latestVideoPts - lastObservedVideoPts90k + PTS_MOD_90K) % PTS_MOD_90K
                                    : 0n;
                            const expectedTicks = (wallDeltaNs * 90n) / 1_000_000n;
                            const isRealtimeStep =
                                wallDeltaNs > 0n &&
                                wallDeltaNs <= 250_000_000n &&
                                ptsDeltaTicks < PTS_MOD_90K / 2n &&
                                expectedTicks > 0n &&
                                ptsDeltaTicks * 10n >= expectedTicks * 7n &&
                                ptsDeltaTicks * 10n <= expectedTicks * 13n;
                            const elapsedTicks90k = ((nowNs - captureOriginHrtimeNs) * 90n) / 1_000_000n;
                            const predictedAudioPts90k = (captureOriginPts90k + elapsedTicks90k) % PTS_MOD_90K;
                            const diffMod = (predictedAudioPts90k - expectedFromVideo90k + PTS_MOD_90K) % PTS_MOD_90K;
                            const absDiff = diffMod < PTS_MOD_90K / 2n ? diffMod : PTS_MOD_90K - diffMod;
                            if (absDiff > 31_500n && isRealtimeStep) {
                                if (sustainedDriftStartNs === null) {
                                    sustainedDriftStartNs = nowNs;
                                    sustainedDriftCount = 1;
                                } else {
                                    sustainedDriftCount++;
                                }
                                if (sustainedDriftCount >= 4 && nowNs - sustainedDriftStartNs >= 500_000_000n) {
                                    captureOriginPts90k = expectedFromVideo90k;
                                    captureOriginHrtimeNs = nowNs;
                                    sustainedDriftStartNs = null;
                                    sustainedDriftCount = 0;
                                }
                            } else {
                                sustainedDriftStartNs = null;
                                sustainedDriftCount = 0;
                            }
                            lastObservedVideoPts90k = injector.latestVideoPts;
                            lastObservedVideoWallNs = nowNs;
                        }
                    }
                    this.previewBridge?.writeMpegTs(toSend);
                });

                proc.once("exit", code => {
                    if (this.captureProc !== proc || gen !== this.broadcastGen) return;
                    if (!this.broadcastActive) return;
                    if (this.broadcastWindowMinimized) {
                        this.captureProc = null;
                        activeCapture = null;
                        return;
                    }
                    // Also reset retry budgets when exiting after healthy uptime (e.g., static VFR desktop/window).
                    if (gotVideoData && captureStartedAtMs > 0 && Date.now() - captureStartedAtMs >= CAPTURE_HEALTHY_RESET_MS) {
                        gfxConsecutiveFailures = 0;
                        ddaRecoveryCount = 0;
                    }

                    const stderrTail = spawned.getStderrTail();
                    if (backend === "gfxcapture") {
                        pendingRecoveryReason = null;
                        if (sourceKind === "window" && this.windowWatcher) {
                            // Window watcher polls every 400 ms; waiting >= 600 ms lets a real window close
                            // cancel recovery via `exists: false` with `lastStopReason = "window_closed"`.
                            const maxRetries = hadAnyVideoData ? MAX_GFX_CONSECUTIVE_RECOVERIES : 1;
                            const willRetry = gfxConsecutiveFailures < maxRetries;
                            const delayMs = willRetry
                                ? GFX_RECOVERY_BACKOFF_MS[Math.min(gfxConsecutiveFailures, GFX_RECOVERY_BACKOFF_MS.length - 1)]
                                : GFX_RECOVERY_BACKOFF_MS[0];
                            this.captureProc = null;
                            activeCapture = null;
                            this.captureRecoveryTimer = setTimeout(() => {
                                this.captureRecoveryTimer = null;
                                if (gen !== this.broadcastGen || !this.broadcastActive || this.broadcastWindowMinimized) {
                                    return;
                                }
                                if (willRetry) {
                                    gfxConsecutiveFailures++;
                                    pendingRecoveryReason = "gfxcapture_recovered";
                                    activeCapture = launchCapture("gfxcapture");
                                    return;
                                }
                                this.lastStopReason = isWgcWindowGone(backend, stderrTail)
                                    ? "wgc_window_capture_failed"
                                    : `gfxcapture_exit_${code ?? "signal"}`;
                                this.setLastError(
                                    isWgcWindowGone(backend, stderrTail)
                                        ? "Could not capture the selected window (it may be protected or lost graphics context). Try sharing the screen instead."
                                        : `Capture encoder exited unexpectedly (code ${code ?? "signal"}): ${stderrTail}`,
                                    "streamer"
                                );
                                void this.stopStreaming();
                            }, delayMs);
                            this.captureRecoveryTimer.unref?.();
                            return;
                        }
                        if (sourceKind === "window" && isWgcWindowGone(backend, stderrTail)) {
                            this.lastStopReason = hadAnyVideoData ? "window_closed" : "wgc_window_capture_failed";
                            if (hadAnyVideoData) {
                                this.setLastError(null);
                            } else {
                                this.setLastError(
                                    "Could not capture the selected window (it may be minimized, protected, or closed). Try sharing the screen instead.",
                                    "streamer"
                                );
                            }
                            void this.stopStreaming();
                            return;
                        }
                        if (hadAnyVideoData && gfxConsecutiveFailures < MAX_GFX_CONSECUTIVE_RECOVERIES) {
                            const delayMs =
                                GFX_RECOVERY_BACKOFF_MS[Math.min(gfxConsecutiveFailures, GFX_RECOVERY_BACKOFF_MS.length - 1)];
                            gfxConsecutiveFailures++;
                            pendingRecoveryReason = "gfxcapture_recovered";
                            this.captureProc = null;
                            activeCapture = null;
                            this.captureRecoveryTimer = setTimeout(() => {
                                this.captureRecoveryTimer = null;
                                if (gen === this.broadcastGen && this.broadcastActive && !this.broadcastWindowMinimized) {
                                    activeCapture = launchCapture("gfxcapture");
                                }
                            }, delayMs);
                            this.captureRecoveryTimer.unref?.();
                            return;
                        }
                    }

                    if (backend === "ddagrab") {
                        if (gotVideoData && ddaRecoveryCount < 1) {
                            ddaRecoveryCount++;
                            pendingRecoveryReason = "ddagrab_recovered";
                            this.captureRecoveryTimer = setTimeout(() => {
                                this.captureRecoveryTimer = null;
                                if (gen === this.broadcastGen && this.broadcastActive && !this.broadcastWindowMinimized) {
                                    activeCapture = launchCapture("ddagrab");
                                }
                            }, 350);
                            this.captureRecoveryTimer.unref?.();
                            return;
                        }
                        if (caps.hasGfxcapture) {
                            pendingRecoveryReason = null;
                            this.captureFallbackReason = "ddagrab_to_gfxcapture";
                            this.captureRecoveryTimer = setTimeout(() => {
                                this.captureRecoveryTimer = null;
                                if (gen === this.broadcastGen && this.broadcastActive && !this.broadcastWindowMinimized) {
                                    activeCapture = launchCapture("gfxcapture");
                                }
                            }, 150);
                            this.captureRecoveryTimer.unref?.();
                            return;
                        }
                    }

                    pendingRecoveryReason = null;
                    this.lastStopReason = `capture_exit_${backend}_${code ?? "signal"}`;
                    this.setLastError(
                        code !== 0 && code !== null
                            ? `Capture encoder exited unexpectedly (code ${code}): ${stderrTail}`
                            : `Capture encoder stopped unexpectedly (${backend}, code ${code ?? "signal"}).${stderrTail ? ` ${stderrTail}` : ""}`,
                        "streamer"
                    );
                    void this.stopStreaming();
                });

                return spawned;
            };

            if (this.broadcastWindowMinimized) {
                this.broadcastCaptureBackend = initialBackend;
                this.broadcastHasBFrames = canUseBFrames(encoder, currentVideoCodec, latencyMode, caps, initialBackend);
            }
            let activeCapture: { proc: ChildProcess; getStderrTail: () => string } | null =
                this.broadcastWindowMinimized ? null : launchCapture(initialBackend);

            if (audioEnabled && injector) {
                const audioInputArgs = this.callbacks.audioInputOverride
                    ? this.callbacks.audioInputOverride
                    : canUseLinuxPulse
                      ? ["-f", "pulse", "-i", "default.monitor"]
                      : ["-f", "s16le", "-ar", "48000", "-ac", "2", "-i", "pipe:0"];
                const usePipeInput = !this.callbacks.audioInputOverride && !canUseLinuxPulse && Boolean(helperPath);

                const audioEncArgs = [
                    "-hide_banner",
                    "-loglevel", "warning",
                    ...audioInputArgs,
                    "-vn",
                    "-c:a", "libopus",
                    "-b:a", `${audioBitrateKbps}k`,
                    "-vbr", "on",
                    "-compression_level", "5",
                    "-application", "audio",
                    "-frame_duration", "20",
                    "-ar", "48000",
                    "-ac", "2",
                    "-page_duration", "20000",
                    "-flush_packets", "1",
                    "-f", "ogg",
                    "pipe:1",
                ];

                const stopAudioOnly = () => {
                    if (this.audioCaptureProc) {
                        const hp = this.audioCaptureProc;
                        this.audioCaptureProc = null;
                        void stopAudioHelperGracefully(hp, false);
                    }
                    if (this.audioEncodeProc) {
                        const ep = this.audioEncodeProc;
                        this.audioEncodeProc = null;
                        try {
                            ep.stdin?.end();
                        } catch {
                            // ignore
                        }
                        void killProcessTree(ep, false);
                    }
                };

                try {
                    const { proc: audioEncProc } = spawnFfmpeg(
                        caps.binaryPath,
                        audioEncArgs,
                        { pipeStdin: usePipeInput, captureStdout: true },
                        () => stopAudioOnly()
                    );
                    this.audioEncodeProc = audioEncProc;

                    const opusExtractor = new OggOpusExtractor();
                    opusExtractor.on("error", () => {});
                    audioEncProc.stdout!.pipe(opusExtractor);

                    opusExtractor.on("data", (opusPayload: Buffer) => {
                        if (gen !== this.broadcastGen || captureOriginPts90k === null || captureOriginHrtimeNs === null) return;
                        const elapsedTicks90k = ((process.hrtime.bigint() - captureOriginHrtimeNs) * 90n) / 1_000_000n;
                        const wallAudioPts90k = (captureOriginPts90k + elapsedTicks90k) % PTS_MOD_90K;
                        const liveAudioPts90k = injector.paceExternalAudioPts90k(wallAudioPts90k);
                        this.previewBridge?.writeAudioFramePts90k(opusPayload, liveAudioPts90k);
                        if (this.viewerRelays.size > 0) {
                            const tsAudio = injector.packetizeOpusPacket(opusPayload, liveAudioPts90k, liveAudioPts90k);
                            if (tsAudio.length > 0) {
                                for (const relay of this.viewerRelays.values()) {
                                    const { stdin } = relay.process;
                                    if (stdin && !stdin.destroyed && stdin.writable && stdin.writableLength < PIPE_BACKPRESSURE_LIMIT_BYTES) {
                                        stdin.write(tsAudio);
                                    }
                                }
                            }
                        }
                    });

                    audioEncProc.once("exit", () => {
                        if (this.audioEncodeProc === audioEncProc) {
                            this.audioEncodeProc = null;
                            if (this.audioCaptureProc) {
                                const hp = this.audioCaptureProc;
                                this.audioCaptureProc = null;
                                void stopAudioHelperGracefully(hp, false);
                            }
                        }
                    });

                    if (usePipeInput && helperPath && audioEncProc.stdin) {
                        const helperArgs =
                            sourceKind === "window" && windowHwnd
                                ? ["--hwnd", windowHwnd]
                                : ["--exclude-pid", String(process.pid)];
                        const audioProc = spawn(helperPath, helperArgs, {
                            stdio: ["pipe", "pipe", "pipe"],
                            windowsHide: true,
                            shell: false,
                        });
                        this.audioCaptureProc = audioProc;
                        let audioStderrTail = "";
                        audioProc.stdin?.on("error", () => {});
                        audioProc.stdout?.on("error", () => {});
                        audioProc.stderr?.on("data", (d: Buffer) => {
                            audioStderrTail = redactSecrets(audioStderrTail + d.toString("utf8"));
                            if (audioStderrTail.length > 512) {
                                audioStderrTail = audioStderrTail.slice(-512);
                            }
                        });
                        audioProc.stdout?.on("data", (pcm: Buffer) => {
                            const { stdin } = audioEncProc;
                            if (stdin && !stdin.destroyed && stdin.writable && stdin.writableLength < 262_144) {
                                stdin.write(pcm);
                            }
                        });
                        audioProc.once("error", err => {
                            if (gen === this.broadcastGen && this.broadcastActive) {
                                this.audioError = `Audio helper spawn error: ${err.message}`;
                            }
                            stopAudioOnly();
                        });
                        audioProc.once("exit", code => {
                            if (this.audioCaptureProc === audioProc) {
                                this.audioCaptureProc = null;
                                if (gen === this.broadcastGen && this.broadcastActive && code !== 0 && code !== null) {
                                    const trimmedErr = audioStderrTail.trim();
                                    this.audioError = `Audio helper exited (code ${code})${trimmedErr ? `: ${trimmedErr}` : ""}`;
                                }
                                try {
                                    audioEncProc.stdin?.end();
                                } catch {
                                    // ignore
                                }
                            }
                        });
                    }
                } catch {
                    stopAudioOnly();
                }
            }

            const safeThumb = sanitizeThumbnail(opts.thumbnailDataUrl);

            const guildKeys =
                opts.guildId &&
                isValidId(opts.guildId) &&
                typeof opts.guildGroupKey === "string" &&
                opts.guildGroupKey.trim().length >= 12
                    ? deriveRoomKeys(opts.guildGroupKey, `guild:${opts.guildId}`)
                    : null;

            const buildMeta = (): StreamMeta => {
                const viewerIds = this.getCombinedViewerIds();
                return {
                    streamerName: opts.streamerName.slice(0, 64),
                    streamerId: opts.streamerId,
                    channelId: opts.channelId,
                    sourceName,
                    sourceKind,
                    thumbnailDataUrl: this.broadcastMeta?.thumbnailDataUrl ?? safeThumb,
                    ...(viewerIds.length > 0 ? { viewerIds } : {}),
                    codec: currentVideoCodec === "h264" ? DEFAULT_H264_CODEC : DEFAULT_HEVC_CODEC,
                    encoderLabel: formatEncoderHardwareLabel(
                        resolveActiveEncoderName(encoder, currentVideoCodec, caps),
                        this.broadcastZeroCopy,
                        safeEncoderGpu
                    ),
                    width: 0,
                    height: 0,
                    fps,
                    quality: currentQuality,
                    resolutionPreset,
                    latencyMode,
                    hasBFrames: this.broadcastHasBFrames,
                    ...(this.broadcastWindowMinimized ? { windowMinimized: true } : {}),
                    hasIpv6: canUseSrt,
                    hasAudio: audioEnabled,
                    audioCodec: audioEnabled ? "opus" : undefined,
                    audioSampleRate: audioEnabled ? DEFAULT_OPUS_SAMPLE_RATE : undefined,
                    audioChannels: audioEnabled ? DEFAULT_OPUS_CHANNELS : undefined,
                    issuedAt: Date.now(),
                };
            };

            const announce = async () => {
                const freshMeta = buildMeta();
                const aad = `${keys.roomId}:stream:${streamId}:${opts.streamerId}`;
                const ciphertext = encryptPayload(keys.encKey, freshMeta, aad);
                const res = await signalingFetch(
                    opts.signalingUrl,
                    keys,
                    "/stream",
                    {
                        method: "POST",
                        body: JSON.stringify({ streamId, streamerId: opts.streamerId, ciphertext }),
                    },
                    { "x-streamer-secret": streamerSecret },
                    abort.signal
                );
                if (!res.ok) {
                    throw new Error(`Signaling announce failed (HTTP ${res.status}).`);
                }
                if (guildKeys) {
                    const guildAad = `${guildKeys.roomId}:stream:${streamId}:${opts.streamerId}`;
                    const guildCiphertext = encryptPayload(guildKeys.encKey, freshMeta, guildAad);
                    void signalingFetch(
                        opts.signalingUrl,
                        guildKeys,
                        "/stream",
                        {
                            method: "POST",
                            body: JSON.stringify({
                                streamId,
                                streamerId: opts.streamerId,
                                ciphertext: guildCiphertext,
                            }),
                        },
                        { "x-streamer-secret": streamerSecret },
                        abort.signal
                    ).catch(() => {});
                }
            };

            this.broadcastStreamId = streamId;
            this.activeSignalingUrl = opts.signalingUrl;
            this.activeRoomKeys = keys;
            this.activeGuildKeys = guildKeys;
            this.activeStreamerSecret = streamerSecret;

            const isPendingStartupMinimized = () =>
                Boolean(
                    latestStartupWindowState &&
                        latestStartupWindowState.exists &&
                        (latestStartupWindowState.minimized ||
                            latestStartupWindowState.width < 64 ||
                            latestStartupWindowState.height < 64)
                );

            try {
                await announce();
            } catch (announceErr) {
                if (activeCapture && (activeCapture.proc.exitCode !== null || activeCapture.proc.signalCode !== null)) {
                    throw new Error(
                        formatStartupExitError(this.broadcastCaptureBackend, activeCapture.proc.exitCode, activeCapture.getStderrTail())
                    );
                }
                throw announceErr;
            }
            if (gen !== this.broadcastGen) throw new Error("Session cancelled.");
            if (
                activeCapture &&
                this.broadcastCaptureBackend === "ddagrab" &&
                (activeCapture.proc.exitCode !== null || activeCapture.proc.signalCode !== null) &&
                caps.hasGfxcapture
            ) {
                this.captureFallbackReason = "ddagrab_startup_to_gfxcapture";
                activeCapture = launchCapture("gfxcapture");
                await new Promise(resolve => setTimeout(resolve, 150));
                if (gen !== this.broadcastGen) throw new Error("Session cancelled.");
            }
            let startupMinimizedAfterAnnounce = false;
            if (activeCapture && (activeCapture.proc.exitCode !== null || activeCapture.proc.signalCode !== null)) {
                if (isPendingStartupMinimized()) {
                    this.broadcastWindowMinimized = true;
                    startupMinimizedAfterAnnounce = true;
                    this.captureProc = null;
                    activeCapture = null;
                } else {
                    throw new Error(
                        formatStartupExitError(this.broadcastCaptureBackend, activeCapture.proc.exitCode, activeCapture.getStderrTail())
                    );
                }
            }

            this.broadcastActive = true;
            this.broadcastChannelId = opts.channelId;
            this.broadcastSrtLatencyUs = srtLatencyUs;
            this.ipv6 = ipv6;
            this.broadcastMeta = buildMeta();
            if (startupMinimizedAfterAnnounce) {
                void announce().catch(() => {});
            }
            const killCaptureIfRunning = () => {
                if (this.captureRecoveryTimer) {
                    clearTimeout(this.captureRecoveryTimer);
                    this.captureRecoveryTimer = null;
                }
                if (this.windowResizeTimer) {
                    clearTimeout(this.windowResizeTimer);
                    this.windowResizeTimer = null;
                }
                if (this.captureProc && this.captureProc.exitCode === null) {
                    const prevProc = this.captureProc;
                    this.captureProc = null;
                    void killProcessTree(prevProc, false);
                } else {
                    this.captureProc = null;
                }
                activeCapture = null;
            };
            this.relaunchCaptureForQuality = (nextQuality: StreamQualityPreset) => {
                if (gen !== this.broadcastGen || !this.broadcastActive) return;
                pendingRecoveryReason = null;
                currentQuality = nextQuality;
                this.broadcastQuality = nextQuality;
                if (this.broadcastMeta) {
                    this.broadcastMeta = { ...this.broadcastMeta, quality: nextQuality };
                }
                if (this.broadcastWindowMinimized) {
                    killCaptureIfRunning();
                } else {
                    activeCapture = launchCapture(this.broadcastCaptureBackend ?? initialBackend, nextQuality);
                }
                void announce().catch(() => {});
            };
            this.relaunchCaptureForCodec = (nextCodec: VideoCodecKind) => {
                if (gen !== this.broadcastGen || !this.broadcastActive) return;
                pendingRecoveryReason = null;
                currentVideoCodec = nextCodec;
                this.broadcastVideoCodec = nextCodec;
                this.previewBridge?.clearStaticKeyframe();
                if (this.broadcastWindowMinimized) {
                    const effectiveBackend = this.broadcastCaptureBackend ?? initialBackend;
                    this.broadcastHasBFrames = canUseBFrames(encoder, nextCodec, latencyMode, caps, effectiveBackend);
                    this.previewBridge?.setHasBFrames(this.broadcastHasBFrames);
                    killCaptureIfRunning();
                } else {
                    activeCapture = launchCapture(this.broadcastCaptureBackend ?? initialBackend, currentQuality, nextCodec);
                }
                if (this.broadcastMeta) {
                    this.broadcastMeta = {
                        ...this.broadcastMeta,
                        codec: nextCodec === "h264" ? DEFAULT_H264_CODEC : DEFAULT_HEVC_CODEC,
                        hasBFrames: this.broadcastHasBFrames,
                        latencyMode,
                        encoderLabel: formatEncoderHardwareLabel(
                            resolveActiveEncoderName(encoder, nextCodec, caps),
                            this.broadcastZeroCopy,
                            safeEncoderGpu
                        ),
                    };
                }
                void announce().catch(() => {});
            };

            handleWindowStateChange = (st: Win32WindowState) => {
                if (gen !== this.broadcastGen || !this.broadcastActive) return;
                if (!st.exists) {
                    if (this.windowResizeTimer) {
                        clearTimeout(this.windowResizeTimer);
                        this.windowResizeTimer = null;
                    }
                    this.lastStopReason = "window_closed";
                    this.setLastError(null);
                    void this.stopStreaming();
                    return;
                }
                const isMin = st.minimized || st.width < 64 || st.height < 64;
                if (isMin) {
                    if (this.windowResizeTimer) {
                        clearTimeout(this.windowResizeTimer);
                        this.windowResizeTimer = null;
                    }
                    if (!this.broadcastWindowMinimized) {
                        this.broadcastWindowMinimized = true;
                        killCaptureIfRunning();
                        this.previewBridge?.clearStaticKeyframe();
                        if (this.broadcastMeta) {
                            this.broadcastMeta = { ...this.broadcastMeta, windowMinimized: true };
                        }
                        void announce().catch(() => {});
                    }
                    return;
                }

                const wasMinimized = this.broadcastWindowMinimized;
                if (wasMinimized) {
                    this.broadcastWindowMinimized = false;
                    if (this.broadcastMeta) {
                        this.broadcastMeta = { ...this.broadcastMeta, windowMinimized: undefined };
                    }
                    void announce().catch(() => {});
                }

                // Always track the latest DPI-aware client size so quality/codec relaunches never see stale dims.
                currentSourceWidth = st.width;
                currentSourceHeight = st.height;
                const nextScaled = Boolean(computeScaledDimensions(st.width, st.height, resolutionPreset)?.scaled);
                const nextTarget = computeWindowTargetDimensions(st.width, st.height, resolutionPreset);
                const gdigrabScaleFlipped =
                    (this.broadcastCaptureBackend ?? initialBackend) === "gdigrab" &&
                    nextScaled !== activeCaptureScaled;
                const needLaunch =
                    !this.captureProc ||
                    this.captureProc.exitCode !== null ||
                    gdigrabScaleFlipped ||
                    shouldRelaunchForWindowResize(activeTargetDims, nextTarget);
                if (this.windowResizeTimer) {
                    clearTimeout(this.windowResizeTimer);
                    this.windowResizeTimer = null;
                }
                if (needLaunch && nextTarget) {
                    if (this.captureRecoveryTimer) {
                        clearTimeout(this.captureRecoveryTimer);
                        this.captureRecoveryTimer = null;
                    }
                    const delayMs = wasMinimized ? 250 : 800;
                    const targetW = st.width;
                    const targetH = st.height;
                    this.windowResizeTimer = setTimeout(() => {
                        this.windowResizeTimer = null;
                        if (gen !== this.broadcastGen || !this.broadcastActive || this.broadcastWindowMinimized) return;
                        const stillNeedsLaunch =
                            !this.captureProc ||
                            this.captureProc.exitCode !== null ||
                            ((this.broadcastCaptureBackend ?? initialBackend) === "gdigrab" &&
                                nextScaled !== activeCaptureScaled) ||
                            shouldRelaunchForWindowResize(activeTargetDims, nextTarget);
                        if (!stillNeedsLaunch) return;
                        currentSourceWidth = targetW;
                        currentSourceHeight = targetH;
                        activeTargetDims = nextTarget;
                        activeCaptureScaled = nextScaled;
                        pendingRecoveryReason = null;
                        this.previewBridge?.clearStaticKeyframe();
                        activeCapture = launchCapture(this.broadcastCaptureBackend ?? initialBackend);
                        void announce().catch(() => {});
                    }, delayMs);
                    this.windowResizeTimer.unref?.();
                }
            };

            if (latestStartupWindowState) {
                const pendingState = latestStartupWindowState;
                latestStartupWindowState = null;
                handleWindowStateChange(pendingState);
            }

            const syncBroadcastMetaViewers = () => {
                if (!this.broadcastMeta) return;
                const ids = this.getCombinedViewerIds();
                this.broadcastMeta = {
                    ...this.broadcastMeta,
                    viewerIds: ids.length > 0 ? ids : undefined,
                };
            };

            this.triggerViewerAnnounce = () => {
                if (gen !== this.broadcastGen || !this.broadcastActive) return;
                syncBroadcastMetaViewers();
                if (this.viewerAnnounceTimer) return;
                this.viewerAnnounceTimer = setTimeout(() => {
                    this.viewerAnnounceTimer = null;
                    if (gen !== this.broadcastGen || !this.broadcastActive) return;
                    void announce().catch(() => {});
                }, 350);
                this.viewerAnnounceTimer.unref?.();
            };

            const scheduleHeartbeat = (delayMs = HEARTBEAT_MS) => {
                if (gen !== this.broadcastGen || !this.broadcastActive) return;
                this.heartbeatTimer = setTimeout(async () => {
                    let nextDelayMs = HEARTBEAT_MS;
                    try {
                        await announce();
                        if (
                            gen === this.broadcastGen &&
                            lastAnnounceError !== null &&
                            this.lastErrorRole === "streamer" &&
                            this.lastError === lastAnnounceError
                        ) {
                            this.setLastError(null);
                        }
                        lastAnnounceError = null;
                    } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        const isPermanentHttp = /\(HTTP (?:400|401|403|404|409|429)\)/.test(msg);
                        nextDelayMs = isPermanentHttp ? HEARTBEAT_MS : HEARTBEAT_RETRY_MS;
                        if (gen === this.broadcastGen) {
                            lastAnnounceError = msg;
                            this.setLastError(msg, "streamer");
                        }
                    } finally {
                        scheduleHeartbeat(nextDelayMs);
                    }
                }, delayMs);
                this.heartbeatTimer.unref?.();
            };

            const scheduleJoinPoll = () => {
                if (gen !== this.broadcastGen || !this.broadcastActive) return;
                this.joinPollTimer = setTimeout(async () => {
                    try {
                        await this.pollAndAcceptJoins(caps.binaryPath, gen, abort.signal);
                    } catch (err) {
                        if (gen === this.broadcastGen) {
                            this.setLastError(err instanceof Error ? err.message : String(err), "streamer");
                        }
                    } finally {
                        scheduleJoinPoll();
                    }
                }, JOIN_POLL_MS);
                this.joinPollTimer.unref?.();
            };

            scheduleHeartbeat();
            scheduleJoinPoll();

            return this.getStatus();
        } catch (err) {
            if (gen === this.broadcastGen) {
                this.setLastError(err instanceof Error ? err.message : String(err), "streamer");
                await this.stopStreaming();
            }
            throw err;
        }
    }

    /**
     * Ensures the shared zero-re-encode local HTTP framed bridge is running for the active broadcast.
     * Shared safely between `startLocalPreview()` (streamer UI) and `acquireWebRtcFrameBridge()` (Tier 2/3 viewers).
     */
    private async ensureBroadcastFrameBridge(): Promise<LocalPlayerEndpoint> {
        if (!this.broadcastActive || !this.ffmpegCaps) {
            throw new Error("Not currently streaming.");
        }
        if (this.previewBridge) {
            return {
                playerUrl: this.previewBridge.playerUrl,
                playerToken: this.previewBridge.playerToken,
            };
        }
        if (this.pendingPreviewPromise) {
            return this.pendingPreviewPromise;
        }

        const gen = this.broadcastGen;
        const promise = (async (): Promise<LocalPlayerEndpoint> => {
            const bridge = await createLocalHttpFrameBridge({
                ffmpegPath: this.ffmpegCaps!.binaryPath,
                mpegtsInputUrl: "pipe:0",
                isAlive: () => gen === this.broadcastGen,
                onUnexpectedExit: (code, stderr) => {
                    if (this.previewBridge === bridge) {
                        this.previewBridge = null;
                        this.previewUiActive = false;
                        this.webrtcHostRefCount = 0;
                        if (code !== 0 && code !== null) {
                            this.setLastError(`Broadcast frame bridge exited (code ${code}): ${stderr}`, "streamer");
                        }
                    }
                },
                onDemuxerError: err => {
                    if (gen === this.broadcastGen) {
                        this.setLastError(`MPEG-TS demuxer error: ${err.message}`, "streamer");
                    }
                },
                pipeStdin: true,
            });

            if (
                gen !== this.broadcastGen ||
                !this.broadcastActive ||
                (bridge.proc && bridge.proc.exitCode !== null) ||
                (!this.previewUiActive && this.webrtcHostRefCount <= 0)
            ) {
                await bridge.close();
                throw new Error("Stream ended before frame bridge started.");
            }

            this.previewBridge = bridge;
            bridge.setHasBFrames(this.broadcastHasBFrames);
            return {
                playerUrl: bridge.playerUrl,
                playerToken: bridge.playerToken,
            };
        })();

        this.pendingPreviewPromise = promise;
        try {
            return await promise;
        } finally {
            if (this.pendingPreviewPromise === promise) {
                this.pendingPreviewPromise = null;
            }
        }
    }

    private async maybeCloseBroadcastFrameBridge(): Promise<void> {
        if (!this.previewUiActive && this.webrtcHostRefCount <= 0 && this.previewBridge) {
            const bridge = this.previewBridge;
            this.previewBridge = null;
            await bridge.close();
        }
    }

    /**
     * Opens a zero-re-encode live preview of the streamer's own stream inside Discord.
     */
    async startLocalPreview(): Promise<LocalPlayerEndpoint> {
        const gen = this.broadcastGen;
        this.previewUiActive = true;
        try {
            return await this.ensureBroadcastFrameBridge();
        } catch (err) {
            if (gen === this.broadcastGen) {
                this.previewUiActive = false;
                void this.maybeCloseBroadcastFrameBridge();
            }
            throw err;
        }
    }

    /** Acquires the shared broadcast HTTP frame endpoint for Tier 2/3 WebRTC DataChannel fan-out. */
    async acquireWebRtcFrameBridge(): Promise<LocalPlayerEndpoint> {
        const gen = this.broadcastGen;
        this.webrtcHostRefCount += 1;
        try {
            return await this.ensureBroadcastFrameBridge();
        } catch (err) {
            if (gen === this.broadcastGen) {
                this.webrtcHostRefCount = Math.max(0, this.webrtcHostRefCount - 1);
                void this.maybeCloseBroadcastFrameBridge();
            }
            throw err;
        }
    }

    /** Releases a WebRTC DataChannel reader reference; closes the bridge only if UI preview is also closed. */
    async releaseWebRtcFrameBridge(): Promise<void> {
        this.webrtcHostRefCount = Math.max(0, this.webrtcHostRefCount - 1);
        await this.maybeCloseBroadcastFrameBridge();
    }

    /** Drains queued WebRTC DataChannel join offers so the renderer's WebRTC host can answer them. */
    drainPendingWebRtcJoins(): PendingWebRtcJoin[] {
        if (this.pendingWebRtcJoins.length === 0) return [];
        return this.pendingWebRtcJoins.splice(0, this.pendingWebRtcJoins.length);
    }

    /** Encrypts and sends a WebRTC SDP answer back to a viewer through the `/accept` signaling endpoint. */
    async submitWebRtcAnswer(opts: {
        streamId: string;
        viewerId: string;
        joinNonce: string;
        sdpAnswer: string;
    }): Promise<void> {
        if (
            !this.broadcastActive ||
            !this.activeSignalingUrl ||
            !this.activeRoomKeys ||
            !this.activeStreamerSecret ||
            !this.broadcastStreamId
        ) {
            throw new Error("Not currently streaming.");
        }
        if (opts.streamId !== this.broadcastStreamId) {
            throw new Error("Stream ID mismatch.");
        }
        if (!isValidId(opts.viewerId) || !isValidNonce(opts.joinNonce) || !isValidSdp(opts.sdpAnswer)) {
            throw new Error("Invalid WebRTC answer parameters.");
        }

        const acceptPayload: AcceptPayload = {
            mode: "webrtc_dc",
            viewerId: opts.viewerId,
            sdpAnswer: opts.sdpAnswer,
            joinNonce: opts.joinNonce,
            issuedAt: Date.now(),
        };
        const acceptAad = `${this.activeRoomKeys.roomId}:accept:${this.broadcastStreamId}:${opts.viewerId}:${opts.joinNonce}`;
        const acceptCiphertext = encryptPayload(this.activeRoomKeys.encKey, acceptPayload, acceptAad);

        const res = await signalingFetch(
            this.activeSignalingUrl,
            this.activeRoomKeys,
            "/accept",
            {
                method: "POST",
                body: JSON.stringify({
                    streamId: this.broadcastStreamId,
                    viewerId: opts.viewerId,
                    ciphertext: acceptCiphertext,
                }),
            },
            { "x-streamer-secret": this.activeStreamerSecret },
            this.broadcastAbort?.signal
        );
        if (!res.ok) {
            throw new Error(`Signaling accept failed (HTTP ${res.status}).`);
        }
    }

    /** Updates the E2E-encrypted hover preview thumbnail sent with stream heartbeats. */
    setStreamThumbnail(thumbnailDataUrl: string): void {
        if (!this.broadcastActive || !this.broadcastMeta) return;
        const safe = sanitizeThumbnail(thumbnailDataUrl);
        if (safe) {
            this.broadcastMeta = { ...this.broadcastMeta, thumbnailDataUrl: safe };
        }
    }

    /** Updates connected WebRTC DataChannel viewer IDs so encrypted heartbeats include all viewers. */
    setWebRtcViewerIds(viewerIds: string[]): void {
        if (!this.broadcastActive || !this.broadcastMeta) return;
        const next = sanitizeViewerIds(viewerIds, this.broadcastMeta.streamerId);
        if (
            next.length === this.webrtcViewerIds.length &&
            next.every((id, i) => id === this.webrtcViewerIds[i])
        ) {
            return;
        }
        this.webrtcViewerIds = next;
        this.triggerViewerAnnounce?.();
    }

    /** Closes only the streamer's local preview without interrupting live viewers (SRT or WebRTC). */
    async stopLocalPreview(): Promise<EngineStatus> {
        this.previewUiActive = false;
        await this.maybeCloseBroadcastFrameBridge();
        return this.getStatus();
    }

    // Positional delegate preserved for existing test suite invocations (`engine.e2e.test.ts`).
    private buildCaptureArgs(
        sourceKind: CaptureSourceKind,
        monitorIdx: number,
        windowHwnd: string | undefined,
        fps: number,
        encoder: ConcreteEncoderKind,
        quality: StreamQualityPreset,
        latencyMode: StreamLatencyMode,
        caps: FfmpegCapabilities,
        captureBackend: CaptureBackendKind,
        monitorBounds?: CaptureBounds,
        videoCodec: VideoCodecKind = "hevc",
        resolution: StreamResolutionPreset = "native",
        sourceWidth?: number,
        sourceHeight?: number
    ): { args: string[]; zeroCopy: boolean } {
        return buildCaptureArgsFromOpts({
            sourceKind,
            monitorIdx,
            windowHwnd,
            fps,
            encoder,
            quality,
            latencyMode,
            caps,
            captureBackend,
            captureInputOverride: this.callbacks.captureInputOverride,
            monitorBounds,
            videoCodec,
            resolution,
            sourceWidth,
            sourceHeight,
        });
    }

    private async pollAndAcceptJoins(ffmpegPath: string, gen: number, abortSignal: AbortSignal): Promise<void> {
        if (
            gen !== this.broadcastGen ||
            !this.broadcastActive ||
            !this.activeSignalingUrl ||
            !this.activeRoomKeys ||
            !this.activeStreamerSecret ||
            !this.broadcastStreamId
        ) {
            return;
        }
        const res = await signalingFetch(
            this.activeSignalingUrl,
            this.activeRoomKeys,
            `/joins?streamId=${encodeURIComponent(this.broadcastStreamId)}`,
            { method: "GET" },
            { "x-streamer-secret": this.activeStreamerSecret },
            abortSignal
        );
        if (!res.ok) return;

        const body = (await res.json()) as { joins?: unknown };
        if (!Array.isArray(body.joins)) return;

        for (const item of body.joins) {
            if (gen !== this.broadcastGen || !this.broadcastActive) return;
            if (!item || typeof item !== "object") continue;
            const rec = item as { streamId?: unknown; viewerId?: unknown; ciphertext?: unknown };
            if (rec.streamId !== this.broadcastStreamId || !isValidId(rec.viewerId) || typeof rec.ciphertext !== "string") {
                continue;
            }
            try {
                await this.acceptSingleViewer(ffmpegPath, rec.viewerId, rec.ciphertext, gen, abortSignal);
            } catch (err) {
                if (gen === this.broadcastGen) {
                    this.setLastError(`Failed accepting viewer: ${err instanceof Error ? err.message : String(err)}`, "streamer");
                }
            }
        }
    }

    private async acceptSingleViewer(
        ffmpegPath: string,
        viewerId: string,
        ciphertext: string,
        gen: number,
        abortSignal: AbortSignal
    ): Promise<void> {
        if (
            gen !== this.broadcastGen ||
            !this.broadcastActive ||
            !this.activeRoomKeys ||
            !this.activeSignalingUrl ||
            !this.activeStreamerSecret ||
            !this.broadcastStreamId
        ) {
            return;
        }

        const allowLoopback = Boolean(this.callbacks.forceLoopbackIpv6);

        let join: JoinPayload;
        try {
            const aad = `${this.activeRoomKeys.roomId}:join:${this.broadcastStreamId}:${viewerId}`;
            join = decryptPayload<JoinPayload>(this.activeRoomKeys.encKey, ciphertext, aad);
        } catch {
            return;
        }

        if (join.viewerId !== viewerId || !isValidNonce(join.joinNonce) || !isFreshTimestamp(join.issuedAt)) {
            return;
        }

        const cleanupExistingSrtRelay = () => {
            const existing = this.viewerRelays.get(viewerId);
            if (!existing) return;
            try {
                existing.process.stdin?.end();
            } catch {
                // ignore
            }
            void killProcessTree(existing.process);
            this.reservedPorts.delete(existing.srtPort);
            this.viewerRelays.delete(viewerId);
            this.triggerViewerAnnounce?.();
        };

        const markJoinNonce = (nonce: string) => {
            if (this.seenJoinNonces.size >= MAX_SEEN_NONCES) {
                const oldest = this.seenJoinNonces.values().next().value;
                if (oldest !== undefined) this.seenJoinNonces.delete(oldest);
            }
            this.seenJoinNonces.add(nonce);
        };

        const mode: JoinTransportMode = join.mode === "webrtc_dc" ? "webrtc_dc" : "srt_ipv6";
        if (mode === "webrtc_dc") {
            if (!isValidSdp(join.sdpOffer)) return;
            if (this.seenJoinNonces.has(join.joinNonce)) return;
            markJoinNonce(join.joinNonce);
            cleanupExistingSrtRelay();
            const dupIdx = this.pendingWebRtcJoins.findIndex(j => j.viewerId === viewerId);
            if (dupIdx !== -1) {
                this.pendingWebRtcJoins.splice(dupIdx, 1);
            }
            if (this.pendingWebRtcJoins.length < MAX_PENDING_WEBRTC_JOINS) {
                this.pendingWebRtcJoins.push({
                    streamId: this.broadcastStreamId,
                    viewerId,
                    joinNonce: join.joinNonce,
                    sdpOffer: join.sdpOffer,
                    supportsHevc: join.supportsHevc,
                });
            }
            return;
        }

        // Tier 1: Direct IPv6 SRT Rendezvous (skip while minimized so relayProc never wedges waiting on pipe:0)
        if (this.broadcastWindowMinimized || !this.ipv6 || !this.ffmpegCaps?.hasLibsrt || !isGlobalUnicastIpv6(join.ipv6, allowLoopback)) {
            return;
        }
        if (this.seenJoinNonces.has(join.joinNonce)) return;
        markJoinNonce(join.joinNonce);

        if (join.supportsHevc === false && this.broadcastVideoCodec !== "h264") {
            this.switchBroadcastToH264();
        }

        cleanupExistingSrtRelay();
        if (this.viewerRelays.size >= MAX_VIEWERS) return;

        const srtPort = await this.allocateFreeUdpPort("udp6", "::");

        if (gen !== this.broadcastGen || !this.broadcastActive) {
            this.reservedPorts.delete(srtPort);
            return;
        }

        const passphrase = randomSrtPassphrase();
        // Always pair listener (streamer binding own IPv6) -> caller (viewer connecting out):
        // FFmpeg libsrt rejects remote IPv6 mode=rendezvous on Windows with WSAEADDRNOTAVAIL (-10049).
        const streamerSrtMode = "listener" as const;
        const viewerSrtMode = "caller" as const;

        let srtUrl: string;
        let relayProc: ChildProcess;
        let relay: ViewerRelay | null = null;
        try {
            srtUrl = buildSrtUrl(
                this.ipv6,
                srtPort,
                streamerSrtMode,
                passphrase,
                true,
                allowLoopback,
                this.broadcastSrtLatencyUs
            );
            ({ proc: relayProc } = spawnFfmpeg(
                ffmpegPath,
                [
                    "-hide_banner",
                    "-loglevel", "warning",
                    "-fflags", "nobuffer",
                    "-flags", "low_delay",
                    "-probesize", "5000000",
                    "-analyzeduration", "2500000",
                    "-f", "mpegts",
                    "-i", "pipe:0",
                    "-map", "0:v",
                    "-map", "0:a?",
                    "-c", "copy",
                    "-flush_packets", "1",
                    "-f", "mpegts",
                    srtUrl,
                ],
                { pipeStdin: true },
                err => {
                    this.setLastError(`Viewer relay spawn error: ${err.message}`, "streamer");
                    if (relay && this.viewerRelays.get(viewerId) === relay) {
                        this.viewerRelays.delete(viewerId);
                        this.reservedPorts.delete(srtPort);
                        this.triggerViewerAnnounce?.();
                    } else if (!relay) {
                        this.reservedPorts.delete(srtPort);
                    }
                }
            ));
            relay = { viewerId, srtPort, process: relayProc };
            this.viewerRelays.set(viewerId, relay);
            this.triggerViewerAnnounce?.();

            relayProc.once("exit", () => {
                if (relay && this.viewerRelays.get(viewerId) === relay) {
                    this.viewerRelays.delete(viewerId);
                    this.reservedPorts.delete(srtPort);
                    this.triggerViewerAnnounce?.();
                    if (this.broadcastActive && this.viewerRelays.size === 0 && this.webrtcHostRefCount <= 0) {
                        this.resetBroadcastQualityIfIdle();
                    }
                }
            });
        } catch (err) {
            this.reservedPorts.delete(srtPort);
            if (relay && this.viewerRelays.get(viewerId) === relay) {
                this.viewerRelays.delete(viewerId);
                this.triggerViewerAnnounce?.();
            }
            throw err;
        }

        const acceptPayload: AcceptPayload = {
            mode: "srt_ipv6",
            viewerId,
            ipv6: this.ipv6,
            port: srtPort,
            passphrase,
            srtMode: viewerSrtMode,
            srtLatencyUs: this.broadcastSrtLatencyUs,
            joinNonce: join.joinNonce,
            issuedAt: Date.now(),
        };
        const acceptAad = `${this.activeRoomKeys.roomId}:accept:${this.broadcastStreamId}:${viewerId}:${join.joinNonce}`;
        const acceptCiphertext = encryptPayload(this.activeRoomKeys.encKey, acceptPayload, acceptAad);

        try {
            const acceptRes = await signalingFetch(
                this.activeSignalingUrl,
                this.activeRoomKeys,
                "/accept",
                {
                    method: "POST",
                    body: JSON.stringify({ streamId: this.broadcastStreamId, viewerId, ciphertext: acceptCiphertext }),
                },
                { "x-streamer-secret": this.activeStreamerSecret },
                abortSignal
            );
            if (!acceptRes.ok) {
                throw new Error(`Signaling accept failed (HTTP ${acceptRes.status}).`);
            }
        } catch (err) {
            if (this.viewerRelays.get(viewerId) === relay) {
                this.viewerRelays.delete(viewerId);
                this.reservedPorts.delete(srtPort);
                this.triggerViewerAnnounce?.();
            }
            try {
                relayProc.stdin?.end();
            } catch {
                // ignore
            }
            await killProcessTree(relayProc, false);
            throw err;
        }
    }

    /** Joins an active stream as a viewer (supports watching multiple streams concurrently alongside broadcasting). */
    async watchStream(opts: WatchStreamOptions): Promise<EngineStatus> {
        if (!isValidId(opts.viewerId) || !isValidId(opts.streamId)) {
            throw new Error("Invalid viewerId or streamId.");
        }
        if (this.watchedStreams.has(opts.streamId)) {
            return this.getStatus();
        }
        const alreadyPending = this.pendingWatchAborts.has(opts.streamId);
        if (!alreadyPending && this.watchedStreams.size + this.pendingWatchAborts.size >= MAX_WATCHED_STREAMS) {
            throw new Error(`You can watch up to ${MAX_WATCHED_STREAMS} P2P streams at the same time.`);
        }

        // Cancel any previous pending join for this same streamId
        this.pendingWatchAborts.get(opts.streamId)?.abort();
        const abort = new AbortController();
        this.pendingWatchAborts.set(opts.streamId, abort);
        this.setLastError(null);

        const allowLoopback = Boolean(this.callbacks.forceLoopbackIpv6);

        try {
            const caps = await this.ensureFfmpeg(opts.ffmpegPath, { requireGfxcaptureDupFrames: false });
            if (!caps.hasLibsrt) {
                throw new Error("Local FFmpeg lacks libsrt support; using WebRTC.");
            }
            if (abort.signal.aborted) throw new Error("Watch request cancelled.");

            let ipv6: string;
            try {
                ipv6 = await detectOutboundIpv6(allowLoopback);
            } catch (err) {
                this.cachedIpv6Check = { ok: false, checkedAt: Date.now() };
                throw err;
            }
            if (abort.signal.aborted) throw new Error("Watch request cancelled.");

            const keys = deriveRoomKeys(opts.groupKey, opts.channelId);
            const joinNonce = randomToken(16);
            const viewerSecret = this.getViewerSecret(opts.streamId);

            const joinPayload: JoinPayload = {
                mode: "srt_ipv6",
                viewerId: opts.viewerId,
                ipv6,
                supportsHevc: opts.supportsHevc,
                joinNonce,
                issuedAt: Date.now(),
            };
            const joinAad = `${keys.roomId}:join:${opts.streamId}:${opts.viewerId}`;
            const joinCiphertext = encryptPayload(keys.encKey, joinPayload, joinAad);
            const joinRes = await signalingFetch(
                opts.signalingUrl,
                keys,
                "/join",
                {
                    method: "POST",
                    body: JSON.stringify({ streamId: opts.streamId, viewerId: opts.viewerId, ciphertext: joinCiphertext }),
                },
                { "x-viewer-secret": viewerSecret },
                abort.signal
            );
            if (!joinRes.ok) {
                throw new Error(`Failed to join stream (HTTP ${joinRes.status}).`);
            }

            const accept = await waitForAccept(
                opts.signalingUrl,
                keys,
                opts.streamId,
                opts.viewerId,
                joinNonce,
                viewerSecret,
                "srt_ipv6",
                allowLoopback,
                abort.signal
            );
            if (abort.signal.aborted) throw new Error("Watch request cancelled.");

            if (!accept.ipv6 || !accept.port || !accept.passphrase || !accept.srtMode) {
                throw new Error("Incomplete SRT accept payload from streamer.");
            }
            const srtUrl = buildSrtUrl(
                accept.ipv6,
                accept.port,
                accept.srtMode,
                accept.passphrase,
                false,
                allowLoopback,
                accept.srtLatencyUs ?? SRT_LATENCY_FIDELITY_US
            );
            let watchClosed = false;
            const bridge = await createLocalHttpFrameBridge({
                ffmpegPath: caps.binaryPath,
                mpegtsInputUrl: srtUrl,
                isAlive: () => !watchClosed,
                onUnexpectedExit: (code, stderr) => {
                    watchClosed = true;
                    const active = this.watchedStreams.get(opts.streamId);
                    if (active?.bridge === bridge) {
                        this.watchedStreams.delete(opts.streamId);
                        if (code !== 0 && code !== null && bridge.hasSentFrame) {
                            this.setLastError(`SRT receiver ended (code ${code}): ${stderr}`, "viewer");
                        }
                        void bridge.close(false).catch(() => {});
                    }
                },
                onDemuxerError: err => {
                    if (!watchClosed) {
                        this.setLastError(`MPEG-TS demuxer error: ${err.message}`, "viewer");
                    }
                },
                onClose: () => {
                    watchClosed = true;
                },
            });
            if (watchClosed || abort.signal.aborted || (bridge.proc && bridge.proc.exitCode !== null) || this.watchedStreams.size >= MAX_WATCHED_STREAMS) {
                await bridge.close();
                throw new Error("Watch request cancelled.");
            }

            this.ipv6 = ipv6;
            this.watchedStreams.set(opts.streamId, {
                streamId: opts.streamId,
                streamerId: opts.streamMeta.streamerId,
                channelId: opts.channelId,
                streamMeta: opts.streamMeta,
                bridge,
            });

            return this.getStatus();
        } catch (err) {
            if (!abort.signal.aborted) {
                this.setLastError(err instanceof Error ? err.message : String(err), "viewer");
            }
            throw err;
        } finally {
            if (this.pendingWatchAborts.get(opts.streamId) === abort) {
                this.pendingWatchAborts.delete(opts.streamId);
            }
        }
    }

    /** Performs encrypted WebRTC SDP offer/answer exchange over `/join` + `/accept` for Tier 2/3 IPv4/CGNAT viewers. */
    async negotiateWebRtcWatch(opts: WebRtcWatchOptions): Promise<{ sdpAnswer: string }> {
        if (!opts || typeof opts !== "object" || !isValidId(opts.viewerId) || !isValidId(opts.streamId) || !isValidSdp(opts.sdpOffer)) {
            throw new Error("Invalid WebRTC watch parameters.");
        }
        const pendingKey = `webrtc:${opts.streamId}`;
        if (!this.pendingWatchAborts.has(pendingKey) && this.watchedStreams.size + this.pendingWatchAborts.size >= MAX_WATCHED_STREAMS) {
            throw new Error(`You can watch up to ${MAX_WATCHED_STREAMS} P2P streams at the same time.`);
        }
        this.pendingWatchAborts.get(pendingKey)?.abort();
        const abort = new AbortController();
        this.pendingWatchAborts.set(pendingKey, abort);

        try {
            const keys = deriveRoomKeys(opts.groupKey, opts.channelId);
            const joinNonce = randomToken(16);
            const viewerSecret = this.getViewerSecret(opts.streamId);

            const joinPayload: JoinPayload = {
                mode: "webrtc_dc",
                viewerId: opts.viewerId,
                sdpOffer: opts.sdpOffer,
                supportsHevc: opts.supportsHevc,
                joinNonce,
                issuedAt: Date.now(),
            };
            const joinAad = `${keys.roomId}:join:${opts.streamId}:${opts.viewerId}`;
            const joinCiphertext = encryptPayload(keys.encKey, joinPayload, joinAad);
            const joinRes = await signalingFetch(
                opts.signalingUrl,
                keys,
                "/join",
                {
                    method: "POST",
                    body: JSON.stringify({
                        streamId: opts.streamId,
                        viewerId: opts.viewerId,
                        ciphertext: joinCiphertext,
                    }),
                },
                { "x-viewer-secret": viewerSecret },
                abort.signal
            );
            if (!joinRes.ok) {
                throw new Error(`Failed to join stream via WebRTC (HTTP ${joinRes.status}).`);
            }

            const accept = await waitForAccept(
                opts.signalingUrl,
                keys,
                opts.streamId,
                opts.viewerId,
                joinNonce,
                viewerSecret,
                "webrtc_dc",
                false,
                abort.signal
            );
            if (!accept.sdpAnswer || !isValidSdp(accept.sdpAnswer)) {
                throw new Error("Received invalid WebRTC SDP answer from streamer.");
            }
            return { sdpAnswer: accept.sdpAnswer };
        } finally {
            if (this.pendingWatchAborts.get(pendingKey) === abort) {
                this.pendingWatchAborts.delete(pendingKey);
            }
        }
    }

    cancelWebRtcWatch(streamId: string): void {
        const pendingKey = `webrtc:${streamId}`;
        const pending = this.pendingWatchAborts.get(pendingKey);
        if (pending) {
            pending.abort();
            this.pendingWatchAborts.delete(pendingKey);
        }
    }

    private cleanupBroadcastResources(syncKill: boolean): Promise<void>[] {
        const kills: Promise<void>[] = [];
        this.broadcastGen++;
        if (this.broadcastAbort) {
            this.broadcastAbort.abort();
            this.broadcastAbort = null;
        }
        if (this.heartbeatTimer) {
            clearTimeout(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
        if (this.joinPollTimer) {
            clearTimeout(this.joinPollTimer);
            this.joinPollTimer = null;
        }
        if (this.captureRecoveryTimer) {
            clearTimeout(this.captureRecoveryTimer);
            this.captureRecoveryTimer = null;
        }
        if (this.windowResizeTimer) {
            clearTimeout(this.windowResizeTimer);
            this.windowResizeTimer = null;
        }
        if (this.windowWatcher) {
            const watcher = this.windowWatcher;
            this.windowWatcher = null;
            kills.push(watcher.stop(syncKill));
        }
        if (this.viewerAnnounceTimer) {
            clearTimeout(this.viewerAnnounceTimer);
            this.viewerAnnounceTimer = null;
        }
        this.triggerViewerAnnounce = null;
        this.webrtcViewerIds = [];

        for (const relay of this.viewerRelays.values()) {
            try {
                relay.process.stdin?.end();
            } catch {
                // ignore
            }
            kills.push(killProcessTree(relay.process, syncKill));
        }
        this.viewerRelays.clear();
        this.reservedPorts.clear();
        this.seenJoinNonces.clear();
        this.pendingWebRtcJoins.length = 0;

        this.mpegtsAudioInjector = null;
        if (this.audioCaptureProc) {
            const audioProc = this.audioCaptureProc;
            this.audioCaptureProc = null;
            kills.push(stopAudioHelperGracefully(audioProc, syncKill));
        }
        if (this.audioEncodeProc) {
            const encProc = this.audioEncodeProc;
            this.audioEncodeProc = null;
            try {
                encProc.stdin?.end();
            } catch {
                // ignore
            }
            kills.push(killProcessTree(encProc, syncKill));
        }

        if (this.captureProc) {
            const proc = this.captureProc;
            this.captureProc = null;
            kills.push(killProcessTree(proc, syncKill));
        }
        if (this.previewBridge) {
            const bridge = this.previewBridge;
            this.previewBridge = null;
            kills.push(bridge.close(syncKill));
        }
        this.previewUiActive = false;
        this.webrtcHostRefCount = 0;
        this.pendingPreviewPromise = null;
        this.resetBroadcastState();
        return kills;
    }

    /** Stops ONLY the outgoing broadcast (and its local preview), leaving watched remote streams active. */
    async stopStreaming(): Promise<EngineStatus> {
        const shouldNotifyDelete =
            Boolean(this.activeSignalingUrl) &&
            Boolean(this.activeRoomKeys) &&
            Boolean(this.activeStreamerSecret) &&
            Boolean(this.broadcastStreamId);
        const delUrl = this.activeSignalingUrl;
        const delKeys = this.activeRoomKeys;
        const delGuildKeys = this.activeGuildKeys;
        const delSecret = this.activeStreamerSecret;
        const delStreamId = this.broadcastStreamId;

        const kills = this.cleanupBroadcastResources(false);

        if (shouldNotifyDelete && delUrl && delKeys && delSecret && delStreamId) {
            signalingFetch(
                delUrl,
                delKeys,
                `/stream?streamId=${encodeURIComponent(delStreamId)}`,
                { method: "DELETE" },
                { "x-streamer-secret": delSecret }
            ).catch(() => {});
            if (delGuildKeys) {
                signalingFetch(
                    delUrl,
                    delGuildKeys,
                    `/stream?streamId=${encodeURIComponent(delStreamId)}`,
                    { method: "DELETE" },
                    { "x-streamer-secret": delSecret }
                ).catch(() => {});
            }
        }

        await Promise.all(kills);
        return this.getStatus();
    }

    /** Stops watching a single remote stream without interrupting outgoing broadcast or other watched streams. */
    async stopWatching(streamId: string): Promise<EngineStatus> {
        const pending = this.pendingWatchAborts.get(streamId);
        if (pending) {
            pending.abort();
            this.pendingWatchAborts.delete(streamId);
        }
        const entry = this.watchedStreams.get(streamId);
        if (entry) {
            this.watchedStreams.delete(streamId);
            await entry.bridge.close(false);
        }
        return this.getStatus();
    }

    /** Synchronous teardown for Electron `before-quit` so no FFmpeg process survives app exit. */
    stopSync(): void {
        this.cleanupBroadcastResources(true);
        for (const abort of this.pendingWatchAborts.values()) abort.abort();
        this.pendingWatchAborts.clear();
        for (const entry of this.watchedStreams.values()) {
            void entry.bridge.close(true);
        }
        this.watchedStreams.clear();
        this.streamViewerSecrets.clear();
        this.resetBroadcastState();
        this.ipv6 = null;
    }

    /** Stops all broadcasting and watched streams and cleanly tears down every child process, timer, and socket. */
    async stop(): Promise<EngineStatus> {
        this.lastStopReason = null;
        for (const abort of this.pendingWatchAborts.values()) abort.abort();
        this.pendingWatchAborts.clear();

        const watchCloses: Promise<void>[] = [];
        for (const entry of this.watchedStreams.values()) {
            watchCloses.push(entry.bridge.close(false));
        }
        this.watchedStreams.clear();
        this.streamViewerSecrets.clear();

        await Promise.all([this.stopStreaming(), ...watchCloses]);
        this.ipv6 = null;
        return this.getStatus();
    }

    private resetBroadcastState(): void {
        this.broadcastActive = false;
        this.broadcastChannelId = null;
        this.broadcastStreamId = null;
        this.broadcastMeta = null;
        this.broadcastEncoder = null;
        this.broadcastQuality = null;
        this.initialBroadcastQuality = null;
        this.broadcastVideoCodec = "hevc";
        this.broadcastHasBFrames = false;
        this.broadcastWindowMinimized = false;
        this.relaunchCaptureForQuality = null;
        this.relaunchCaptureForCodec = null;
        if (this.viewerAnnounceTimer) {
            clearTimeout(this.viewerAnnounceTimer);
            this.viewerAnnounceTimer = null;
        }
        this.triggerViewerAnnounce = null;
        this.webrtcViewerIds = [];
        this.broadcastCaptureBackend = null;
        this.broadcastZeroCopy = false;
        this.captureFallbackReason = null;
        this.audioError = null;
        this.activeSignalingUrl = null;
        this.activeRoomKeys = null;
        this.activeGuildKeys = null;
        this.activeStreamerSecret = null;
    }
}
