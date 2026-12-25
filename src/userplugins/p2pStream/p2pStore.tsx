/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";
import type { Channel } from "@vencord/discord-types";
import { findByPropsLazy } from "@webpack";
import {
    ChannelRouter,
    ChannelStore,
    FluxDispatcher,
    openModal,
    PermissionsBits,
    PermissionStore,
    React,
    SelectedChannelStore,
    SelectedGuildStore,
    showToast,
    UserStore,
    VoiceStateStore,
} from "@webpack/common";

import { ShareMethodModal } from "./components/ShareMethodModal";
import { ShareModal } from "./components/ShareModal";
import {
    P2PStageGrid,
    type P2PStageSnapshot,
    type StageTileDescriptor,
} from "./components/StreamPlayer";
import { RoomPresenceClient } from "./presenceClient";
import {
    type ActiveStreamInfo,
    type AudioBitrateKbps,
    type CaptureSource,
    type CodecSwitchResult,
    DEFAULT_HEVC_CODEC,
    type EngineStatus,
    filterManagedVoiceStateUpdates,
    type HardwareCapabilitiesInfo,
    type IceServersResponse,
    isValidId,
    type LocalPlayerEndpoint,
    type PendingWebRtcJoin,
    type PollStreamOptions,
    type PresenceRoomOptions,
    type PresenceSessionInfo,
    QUALITY_LABELS,
    QUALITY_RANK,
    type QualityStepDownResult,
    type RawEncryptedStreamRecord,
    sanitizeViewerIds,
    type StartStreamOptions,
    type StreamLatencyMode,
    type StreamMeta,
    type StreamQualityPreset,
    type StreamResolutionPreset,
    type TelemetryEvent,
    type VideoCodecKind,
    type VideoEncoderKind,
    type VoiceStateUpdateLike,
    type WatchStreamOptions,
    type WebRtcWatchOptions,
} from "./protocol";
import { p2pTelemetry } from "./telemetry";
import { detectLocalGpuName, type VideoScalerMode } from "./videoRenderer";
import { WebRtcStreamHost, WebRtcStreamViewer } from "./webrtcTransport";

const logger = new Logger("P2PStream");
const MAX_COMBINED_WATCHED = 4;

const VoiceActions = findByPropsLazy("selectVoiceChannel", "selectChannel") as {
    selectVoiceChannel?: (channelId: string | null) => void;
};

function formatIpcError(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err);
    return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, "").trim() || raw;
}

export function generateRandomGroupKey(): string {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export type ShareMode = "ask" | "always_p2p" | "discord";

export interface P2PNativeApi {
    getStatus(): Promise<EngineStatus>;
    getHardwareCapabilities(customPath?: string): Promise<HardwareCapabilitiesInfo>;
    getCaptureSources(): Promise<CaptureSource[]>;
    startStreaming(opts: StartStreamOptions): Promise<EngineStatus>;
    setStreamThumbnail(thumbnailDataUrl: string): Promise<void>;
    startPreview(): Promise<LocalPlayerEndpoint>;
    stopPreview(): Promise<EngineStatus>;
    watchStream(opts: WatchStreamOptions): Promise<EngineStatus>;
    stopStreaming(): Promise<EngineStatus>;
    stopWatching(streamId: string): Promise<EngineStatus>;
    stop(): Promise<EngineStatus>;
    hasIpv6Connectivity(): Promise<boolean>;
    getIceServers(opts: PollStreamOptions): Promise<IceServersResponse>;
    sendTelemetry(opts: PollStreamOptions, events: TelemetryEvent[]): Promise<void>;
    drainPendingWebRtcJoins(): Promise<PendingWebRtcJoin[]>;
    submitWebRtcAnswer(opts: {
        streamId: string;
        viewerId: string;
        joinNonce: string;
        sdpAnswer: string;
    }): Promise<void>;
    acquireWebRtcFrameBridge(): Promise<LocalPlayerEndpoint>;
    releaseWebRtcFrameBridge(): Promise<void>;
    negotiateWebRtcWatch(opts: WebRtcWatchOptions): Promise<{ sdpAnswer: string }>;
    cancelWebRtcWatch(streamId: string): Promise<void>;
    stepDownQuality(): Promise<QualityStepDownResult>;
    stepUpQuality(): Promise<QualityStepDownResult>;
    resetQualityIfIdle(): Promise<QualityStepDownResult>;
    switchToH264(): Promise<CodecSwitchResult>;
    setWebRtcViewerIds(viewerIds: string[]): Promise<void>;
    getPresenceSession(opts: PresenceRoomOptions): Promise<PresenceSessionInfo>;
    decryptPresenceStreams(
        opts: { groupKey: string; scopeId: string },
        rawList: RawEncryptedStreamRecord[],
    ): Promise<ActiveStreamInfo[]>;
    pollPresenceStreams(opts: PresenceRoomOptions): Promise<ActiveStreamInfo[]>;
}

export interface P2PSettingsSnapshot {
    shareMode: ShareMode;
    signalingUrl: string;
    groupKey: string;
    defaultFps: number;
    defaultQuality: StreamQualityPreset;
    defaultResolution: StreamResolutionPreset;
    defaultLatencyMode: StreamLatencyMode;
    encoder: VideoEncoderKind;
    defaultShareAudio: boolean;
    defaultCaptureCursor: boolean;
    audioBitrateKbps: AudioBitrateKbps;
    videoScalerMode: VideoScalerMode;
    pausePreviewWhenUnfocused: boolean;
    ffmpegPath: string;
}

interface DiscordApplicationStream {
    streamType: "guild" | "call";
    guildId: string | null;
    channelId: string;
    ownerId: string;
    discoverable?: boolean;
}

interface SyncStreamEntry {
    streamKey: string;
    streamType: "guild" | "call";
    guildId: string | null;
    channelId: string;
    ownerId: string;
    active: boolean;
    sourceName: string;
    sourceIcon?: string;
    viewerIds: string[];
}

export interface P2PStreamSyncAction {
    type: "P2P_STREAM_SYNC";
    entries: SyncStreamEntry[];
}

export interface ChannelCallInstance {
    props?: {
        channel?: Channel;
        inCall?: boolean;
    };
    _callContainerRef?: {
        current?: HTMLElement | null;
    };
    forceUpdate?: () => void;
}

interface WebRtcWatchedEntry {
    streamId: string;
    streamerId: string;
    channelId: string;
    streamMeta: StreamMeta;
    viewer: WebRtcStreamViewer;
}

export function encodeStreamKey(
    guildId: string | null | undefined,
    channelId: string,
    ownerId: string,
): string {
    return guildId ? `guild:${guildId}:${channelId}:${ownerId}` : `call:${channelId}:${ownerId}`;
}

function getChannelGuildId(channelId: string): string | null {
    return ChannelStore.getChannel(channelId)?.guild_id ?? null;
}

/**
 * Resolves the encryption/room key for a voice channel:
 * - Custom Shared Group Key (12+ chars) if set by user.
 * - Otherwise automatic per-channel key derived from `guildId:channelId` so friends connect with zero setup.
 */
function resolveEffectiveGroupKey(configuredKey: string, channelId: string): string {
    const trimmed = configuredKey.trim();
    if (trimmed.length >= 12) return trimmed;
    const guildId = getChannelGuildId(channelId) ?? "dm";
    return `p2pstream-auto-v1:${guildId}:${channelId}`;
}

function resolveEffectiveGuildGroupKey(configuredKey: string, guildId: string): string {
    const trimmed = configuredKey.trim();
    if (trimmed.length >= 12) return trimmed;
    return `p2pstream-auto-guild-v1:${guildId}`;
}

function getSignalingContextForChannel(channelId: string | null): PollStreamOptions | null {
    if (!channelId || !settingsGetter) return null;
    const cfg = settingsGetter();
    return {
        signalingUrl: cfg.signalingUrl,
        groupKey: resolveEffectiveGroupKey(cfg.groupKey, channelId),
        channelId,
    };
}

/** Stream keys owned by P2PStream inside Discord's local ApplicationStreamingStore (never touches real Discord streams). */
const managedStreamKeys = new Set<string>();
const managedKeyMeta = new Map<string, { streamId?: string; thumbnailDataUrl?: string | null }>();
const lastDispatchedThumb = new Map<string, string>();

const stageListeners = new Set<() => void>();
const callInstances = new Map<ChannelCallInstance, boolean>();
const webrtcViewers = new Map<string, WebRtcWatchedEntry>();
const pendingFallbacks = new Set<string>();
const recentFallbacks = new Map<string, number>();
const recentlyEndedStreamers = new Map<string, { channelId: string; endedAt: number }>();
const SRT_BLOCKED_TTL_MS = 30 * 60_000;
const srtBlockedStreamers = new Map<string, number>();
const watchGenerations = new Map<string, number>();
const missingStreamTimers = new Map<string, ReturnType<typeof setTimeout>>();
const lastKnownWatchedQuality = new Map<string, StreamQualityPreset>();
const lastDcQualityNoticeAt = new Map<string, number>();
const lastDcCodecNoticeAt = new Map<string, number>();
const lastKnownWatchedEncoder = new Map<string, string>();
const lastKnownWatchedCodec = new Map<string, string>();
const lastKnownWatchedViewerIds = new Map<string, string[]>();
const lastKnownWatchedHasBFrames = new Map<string, boolean>();
const lastKnownWatchedWindowMinimized = new Map<string, boolean>();
const lastDcWindowStateAt = new Map<string, number>();
const notifiedCodecFallback = new Set<string>();
let cachedHevcDecodeSupport: boolean | null = null;

async function probeLocalHevcSupport(): Promise<boolean> {
    if (cachedHevcDecodeSupport !== null) return cachedHevcDecodeSupport;
    if (
        typeof VideoDecoder === "undefined" ||
        typeof VideoDecoder.isConfigSupported !== "function"
    ) {
        cachedHevcDecodeSupport = false;
        return false;
    }
    try {
        const hw = await VideoDecoder.isConfigSupported({
            codec: DEFAULT_HEVC_CODEC,
            hardwareAcceleration: "prefer-hardware",
        });
        if (hw.supported) {
            cachedHevcDecodeSupport = true;
            return true;
        }
        const any = await VideoDecoder.isConfigSupported({ codec: DEFAULT_HEVC_CODEC });
        cachedHevcDecodeSupport = Boolean(any.supported);
        return cachedHevcDecodeSupport;
    } catch {
        cachedHevcDecodeSupport = false;
        return false;
    }
}

function markLocalHevcUnsupported(): void {
    cachedHevcDecodeSupport = false;
}

function notifyViewerQualityDowngraded(
    streamId: string,
    streamerName: string,
    toQuality: StreamQualityPreset,
): void {
    if (lastKnownWatchedQuality.get(streamId) === toQuality) return;
    lastKnownWatchedQuality.set(streamId, toQuality);
    showToast({
        text: `${streamerName}'s stream quality was lowered to ${QUALITY_LABELS[toQuality]} due to network congestion.`,
        variant: "default",
        position: "bottom",
        duration: 5000,
    });
}

function notifyViewerQualityUpgraded(
    streamId: string,
    streamerName: string,
    toQuality: StreamQualityPreset,
): void {
    if (lastKnownWatchedQuality.get(streamId) === toQuality) return;
    lastKnownWatchedQuality.set(streamId, toQuality);
    showToast({
        text: `${streamerName}'s stream quality was restored to ${QUALITY_LABELS[toQuality]}.`,
        variant: "default",
        position: "bottom",
        duration: 4500,
    });
}

function notifyHostCodecSwitchedToH264(): void {
    if (lastNotifiedHostCodec === "h264") return;
    lastNotifiedHostCodec = "h264";
    showToast({
        text: "Switched stream to H.264 because a viewer doesn't support H.265.",
        variant: "default",
        position: "bottom",
        duration: 5500,
    });
}

function bumpWatchGen(streamId: string): number {
    const next = (watchGenerations.get(streamId) ?? 0) + 1;
    watchGenerations.set(streamId, next);
    return next;
}

function clearWatchedTracking(streamId?: string): void {
    if (streamId) {
        const timer = missingStreamTimers.get(streamId);
        if (timer) {
            clearTimeout(timer);
            missingStreamTimers.delete(streamId);
        }
        lastKnownWatchedQuality.delete(streamId);
        lastDcQualityNoticeAt.delete(streamId);
        lastDcCodecNoticeAt.delete(streamId);
        lastKnownWatchedEncoder.delete(streamId);
        lastKnownWatchedCodec.delete(streamId);
        lastKnownWatchedViewerIds.delete(streamId);
        lastKnownWatchedHasBFrames.delete(streamId);
        lastKnownWatchedWindowMinimized.delete(streamId);
        lastDcWindowStateAt.delete(streamId);
        notifiedCodecFallback.delete(streamId);
        return;
    }
    for (const timer of missingStreamTimers.values()) {
        clearTimeout(timer);
    }
    missingStreamTimers.clear();
    lastKnownWatchedQuality.clear();
    lastDcQualityNoticeAt.clear();
    lastDcCodecNoticeAt.clear();
    lastKnownWatchedEncoder.clear();
    lastKnownWatchedCodec.clear();
    lastKnownWatchedViewerIds.clear();
    lastKnownWatchedHasBFrames.clear();
    lastKnownWatchedWindowMinimized.clear();
    lastDcWindowStateAt.clear();
    notifiedCodecFallback.clear();
}

let nativeApi: P2PNativeApi | null = null;
let settingsGetter: (() => P2PSettingsSnapshot) | null = null;
let webrtcHost: WebRtcStreamHost | null = null;
let hostWebRtcViewerIds: string[] = [];

let currentVoiceChannelId: string | null = null;
let localStatus: EngineStatus | null = null;
let remoteStreams: ActiveStreamInfo[] = [];
let guildRemoteStreams: ActiveStreamInfo[] = [];
let localSourceIcon: string | undefined;
let broadcastBusy = false;
const joiningStreams = new Set<string>();
let broadcastActionGen = 0;
let webrtcBridgeGen = 0;
let lastLoggedEngineError: string | null = null;
let lastLoggedCaptureFallback: string | null = null;
let lastLoggedAudioError: string | null = null;
let lastLoggedPollError: string | null = null;
let lastNotifiedHostCodec: VideoCodecKind = "hevc";
let lastSyncFingerprint = "";
let lastStageFingerprint = "";

let pollTimer: ReturnType<typeof setTimeout> | null = null;
let webrtcJoinDrainTimer: ReturnType<typeof setInterval> | null = null;
let pollGen = 0;
let channelReadyGen = 0;
let activeTeardownPromise: Promise<void> = Promise.resolve();
let channelListenerAttached = false;
let channelPresenceClient: RoomPresenceClient | null = null;
let guildPresenceClient: RoomPresenceClient | null = null;
let guildPresenceKey: string | null = null;
let guildRefreshDebounce: ReturnType<typeof setTimeout> | null = null;
let pendingAutoWatch: {
    channelId: string;
    streamerId: string;
    streamId?: string;
    expiresAt: number;
} | null = null;

function canViewGuildRemoteStream(
    rem: ActiveStreamInfo,
    expectedGuildId: string | null,
): Channel | null {
    if (!expectedGuildId || !isValidId(expectedGuildId)) return null;
    const streamChannelId = rem.meta.channelId;
    if (!streamChannelId || streamChannelId === currentVoiceChannelId) return null;
    const ch = ChannelStore.getChannel(streamChannelId);
    if (!ch || ch.guild_id !== expectedGuildId) return null;
    if (
        PermissionStore?.can &&
        PermissionsBits?.VIEW_CHANNEL &&
        !PermissionStore.can(PermissionsBits.VIEW_CHANNEL, ch)
    ) {
        return null;
    }
    return ch;
}

function isPublicGuildChannelForAutoPresence(channelId: string, guildId: string): boolean {
    const ch = ChannelStore.getChannel(channelId);
    if (!ch || ch.guild_id !== guildId) return false;
    try {
        const everyoneOverwrite = ch.permissionOverwrites?.[guildId];
        if (!everyoneOverwrite) return true;
        const deny = everyoneOverwrite.deny ?? 0n;
        return (deny & (PermissionsBits.VIEW_CHANNEL | PermissionsBits.CONNECT)) === 0n;
    } catch {
        return false;
    }
}
function dispatchPreviewThumbnail(streamKey: string, thumbnailDataUrl: string | null | undefined) {
    if (!thumbnailDataUrl) return;
    if (lastDispatchedThumb.get(streamKey) === thumbnailDataUrl) return;
    lastDispatchedThumb.set(streamKey, thumbnailDataUrl);
    FluxDispatcher.dispatch({
        type: "STREAM_PREVIEW_FETCH_SUCCESS",
        streamKey,
        previewURL: thumbnailDataUrl,
    });
}

function getHostCombinedViewerIds(): string[] {
    return sanitizeViewerIds(
        [...(localStatus?.srtViewerIds ?? []), ...hostWebRtcViewerIds],
        localStatus?.streamMeta?.streamerId,
    );
}

function getMergedWatchedViewerIds(
    streamId: string,
    streamerId: string,
    metaViewerIds?: string[],
): string[] {
    const currentUser = UserStore.getCurrentUser();
    const base = lastKnownWatchedViewerIds.get(streamId) ?? metaViewerIds ?? [];
    return sanitizeViewerIds(
        [...base, ...(currentUser ? [currentUser.id] : [])],
        streamerId,
    );
}

function applyLocalStatusFromEngine(s: EngineStatus): void {
    for (const w of s.watched) {
        const knownQuality = lastKnownWatchedQuality.get(w.streamId);
        const knownEncoder = lastKnownWatchedEncoder.get(w.streamId);
        const knownCodec = lastKnownWatchedCodec.get(w.streamId);
        const knownViewers = lastKnownWatchedViewerIds.get(w.streamId);
        const knownBFrames = lastKnownWatchedHasBFrames.get(w.streamId);
        const knownWindowMinimized = lastKnownWatchedWindowMinimized.get(w.streamId);
        if (
            knownQuality ||
            knownEncoder ||
            knownCodec ||
            knownViewers ||
            knownBFrames !== undefined ||
            knownWindowMinimized !== undefined
        ) {
            w.streamMeta = {
                ...w.streamMeta,
                ...(knownQuality ? { quality: knownQuality } : {}),
                ...(knownEncoder ? { encoderLabel: knownEncoder } : {}),
                ...(knownCodec ? { codec: knownCodec } : {}),
                ...(knownViewers ? { viewerIds: knownViewers.length > 0 ? knownViewers : undefined } : {}),
                ...(knownBFrames !== undefined ? { hasBFrames: knownBFrames } : {}),
                ...(knownWindowMinimized !== undefined
                    ? { windowMinimized: knownWindowMinimized ? true : undefined }
                    : {}),
            };
        }
    }
    localStatus = s;
}

function ensureWebRtcHost(): WebRtcStreamHost | null {
    if (!nativeApi) return null;
    if (!webrtcHost) {
        let hostAcquiredBridgeGen: number | null = null;
        webrtcHost = new WebRtcStreamHost({
            getSignalingContext: () =>
                getSignalingContextForChannel(localStatus?.channelId ?? currentVoiceChannelId),
            getIceServers: opts => nativeApi!.getIceServers(opts),
            submitWebRtcAnswer: opts => nativeApi!.submitWebRtcAnswer(opts),
            acquireBridge: async () => {
                if (!nativeApi) throw new Error("Native P2P bridge unavailable.");
                const acqGen = webrtcBridgeGen;
                const endpoint = await nativeApi.acquireWebRtcFrameBridge();
                if (acqGen !== webrtcBridgeGen || !nativeApi) {
                    if (acqGen === webrtcBridgeGen) {
                        void nativeApi?.releaseWebRtcFrameBridge().catch(() => {});
                    }
                    throw new Error("WebRTC broadcast bridge superseded before activation.");
                }
                hostAcquiredBridgeGen = acqGen;
                return endpoint;
            },
            releaseBridge: () => {
                const acqGen = hostAcquiredBridgeGen;
                hostAcquiredBridgeGen = null;
                if (acqGen === null || acqGen !== webrtcBridgeGen) {
                    return Promise.resolve();
                }
                return nativeApi?.releaseWebRtcFrameBridge() ?? Promise.resolve();
            },
            getQualityState: () => ({
                current: localStatus?.quality ?? null,
                initial: localStatus?.initialQuality ?? null,
            }),
            onRequestQualityStepDown: async () => {
                if (!nativeApi) return { changed: false, fromQuality: null, toQuality: null };
                const res = await nativeApi.stepDownQuality();
                if (!nativeApi) return res;
                if (res.changed && res.toQuality) {
                    showToast({
                        text: `Network congestion detected — stream quality lowered to ${QUALITY_LABELS[res.toQuality]}. It will recover automatically once the connection stabilizes.`,
                        variant: "default",
                        position: "bottom",
                        duration: 5500,
                    });
                    void nativeApi
                        .getStatus()
                        .then(s => {
                            if (nativeApi) {
                                applyLocalStatusFromEngine(s);
                                syncDiscordStores();
                            }
                        })
                        .catch(() => {});
                }
                return res;
            },
            onRequestQualityStepUp: async () => {
                if (!nativeApi) return { changed: false, fromQuality: null, toQuality: null };
                const res = await nativeApi.stepUpQuality();
                if (!nativeApi) return res;
                if (res.changed && res.toQuality) {
                    showToast({
                        text: `Connection stabilized — stream quality restored to ${QUALITY_LABELS[res.toQuality]}.`,
                        variant: "default",
                        position: "bottom",
                        duration: 4500,
                    });
                    void nativeApi
                        .getStatus()
                        .then(s => {
                            if (nativeApi) {
                                applyLocalStatusFromEngine(s);
                                syncDiscordStores();
                            }
                        })
                        .catch(() => {});
                }
                return res;
            },
            onResetQualityIfIdle: async () => {
                if (!nativeApi) return { changed: false, fromQuality: null, toQuality: null };
                const res = await nativeApi.resetQualityIfIdle();
                if (!nativeApi) return { changed: false, fromQuality: null, toQuality: null };
                if (res.changed && res.toQuality) {
                    p2pTelemetry.emit(
                        {
                            event: "quality_restored",
                            role: "streamer",
                            quality: res.toQuality,
                            reason: `${res.fromQuality}_to_${res.toQuality}`,
                        },
                        true
                    );
                    showToast({
                        text: `No viewers remaining — restored stream quality to ${QUALITY_LABELS[res.toQuality]}.`,
                        variant: "default",
                        position: "bottom",
                        duration: 4000,
                    });
                    void nativeApi
                        .getStatus()
                        .then(s => {
                            if (nativeApi) {
                                applyLocalStatusFromEngine(s);
                                syncDiscordStores();
                            }
                        })
                        .catch(() => {});
                }
                return res;
            },
            onViewersChanged: ids => {
                hostWebRtcViewerIds = ids;
                void nativeApi?.setWebRtcViewerIds(ids).catch(() => {});
                syncDiscordStores();
            },
            onRequestSwitchToH264: async () => {
                if (!nativeApi)
                    return { changed: false, codec: "hevc", codecString: DEFAULT_HEVC_CODEC };
                const res = await nativeApi.switchToH264();
                if (!nativeApi) return res;
                if (res.codec === "h264") {
                    notifyHostCodecSwitchedToH264();
                }
                if (res.changed || (res.codec === "h264" && localStatus?.videoCodec !== "h264")) {
                    void nativeApi
                        .getStatus()
                        .then(s => {
                            if (nativeApi) {
                                applyLocalStatusFromEngine(s);
                                syncDiscordStores();
                            }
                        })
                        .catch(() => {});
                }
                return res;
            },
        });
    }
    return webrtcHost;
}

function teardownWebRtcHost(reason = "host_stopped") {
    hostWebRtcViewerIds = [];
    if (webrtcHost) {
        webrtcHost.close(reason);
        webrtcHost = null;
    }
}

function teardownAllWebRtcViewers() {
    for (const entry of webrtcViewers.values()) {
        entry.viewer.close();
    }
    webrtcViewers.clear();
}

function buildStageSnapshot(channelId: string | null | undefined): P2PStageSnapshot {
    if (!channelId || !currentVoiceChannelId || channelId !== currentVoiceChannelId) {
        return { tiles: [], unwatchedRemotes: [] };
    }

    const currentUser = UserStore.getCurrentUser();
    const guildId = getChannelGuildId(channelId);
    const tiles: StageTileDescriptor[] = [];
    const watchedIds = new Set<string>();

    // 1. Streamer's own zero-re-encode preview tile (if active)
    if (
        localStatus?.streaming &&
        localStatus.channelId === channelId &&
        localStatus.previewActive &&
        localStatus.previewUrl &&
        localStatus.previewToken &&
        localStatus.streamMeta &&
        currentUser
    ) {
        const streamKey = encodeStreamKey(guildId, channelId, currentUser.id);
        tiles.push({
            id: `preview:${localStatus.streamId ?? currentUser.id}`,
            streamKey,
            guildId,
            playerUrl: localStatus.previewUrl,
            playerToken: localStatus.previewToken,
            tier: "preview",
            meta: {
                ...localStatus.streamMeta,
                viewerIds: getHostCombinedViewerIds(),
            },
            isPreview: true,
            onHevcDecodeFailed: markLocalHevcUnsupported,
        });
    }

    // 2A. Tier 1 (IPv6 SRT) watched streams
    for (const w of localStatus?.watched ?? []) {
        if (w.channelId !== channelId) continue;
        watchedIds.add(w.streamId);
        const streamKey = encodeStreamKey(guildId, channelId, w.streamerId);
        tiles.push({
            id: `watch:srt:${w.streamId}`,
            streamKey,
            guildId,
            playerUrl: w.playerUrl,
            playerToken: w.playerToken,
            tier: "tier1_ipv6_srt",
            meta: {
                ...w.streamMeta,
                viewerIds: getMergedWatchedViewerIds(w.streamId, w.streamerId, w.streamMeta.viewerIds),
            },
            isPreview: false,
            onFirstFrameTimeout: () => {
                const target = remoteStreams.find(r => r.streamId === w.streamId);
                void fallbackSrtToWebRtc(
                    w.streamId,
                    w.channelId,
                    target,
                    "srt_first_frame_timeout_3s",
                );
            },
            onHevcDecodeFailed: markLocalHevcUnsupported,
        });
    }

    // 2B. Tier 2/3 (WebRTC DataChannel STUN / TURN) watched streams
    for (const entry of webrtcViewers.values()) {
        if (entry.channelId !== channelId) continue;
        watchedIds.add(entry.streamId);
        const streamKey = encodeStreamKey(guildId, channelId, entry.streamerId);
        tiles.push({
            id: `watch:rtc:${entry.streamId}`,
            streamKey,
            guildId,
            webrtcViewer: entry.viewer,
            tier: entry.viewer.snapshotMeta.tier,
            meta: {
                ...entry.streamMeta,
                viewerIds: getMergedWatchedViewerIds(entry.streamId, entry.streamerId, entry.streamMeta.viewerIds),
            },
            isPreview: false,
            onHevcDecodeFailed: markLocalHevcUnsupported,
        });
    }

    // 3. Other live remote streams in this voice channel not currently watched
    const unwatchedRemotes = remoteStreams.filter(
        s => s.streamerId !== currentUser?.id && !watchedIds.has(s.streamId),
    );

    const videoScalerMode: VideoScalerMode = settingsGetter?.().videoScalerMode ?? "fsr";
    const pausePreviewWhenUnfocused = settingsGetter?.().pausePreviewWhenUnfocused !== false;
    return { tiles, unwatchedRemotes, guildId, videoScalerMode, pausePreviewWhenUnfocused };
}

function computeStageFingerprint(channelId: string | null): string {
    const snap = buildStageSnapshot(channelId);
    if (snap.tiles.length === 0 && snap.unwatchedRemotes.length === 0) return "";
    return JSON.stringify({
        c: channelId,
        sc: snap.videoScalerMode,
        pp: snap.pausePreviewWhenUnfocused,
        t: snap.tiles.map(t => [
            t.id,
            t.playerUrl ?? "rtc",
            t.meta.sourceName,
            t.meta.codec,
            t.meta.quality,
            t.meta.encoderLabel,
            t.meta.hasBFrames ?? false,
            t.meta.windowMinimized ?? false,
            t.meta.viewerIds ?? [],
        ]),
        u: snap.unwatchedRemotes.map(r => [r.streamId, r.meta.sourceName, r.meta.viewerIds ?? []]),
    });
}

function hasActiveStageForChannel(channelId: string | null | undefined): boolean {
    return buildStageSnapshot(channelId).tiles.length > 0;
}

function notifyStageListeners() {
    const nextFp = computeStageFingerprint(currentVoiceChannelId);
    if (nextFp !== lastStageFingerprint) {
        lastStageFingerprint = nextFp;
        for (const listener of stageListeners) {
            try {
                listener();
            } catch {
                // ignore
            }
        }
    }

    for (const [inst, prevShown] of Array.from(callInstances.entries())) {
        const refContainer = inst._callContainerRef;
        if (refContainer && !refContainer.current?.isConnected) {
            callInstances.delete(inst);
            continue;
        }
        const nextShown = hasActiveStageForChannel(inst.props?.channel?.id);
        if (nextShown !== prevShown) {
            callInstances.set(inst, nextShown);
            try {
                inst.forceUpdate?.();
            } catch {
                callInstances.delete(inst);
            }
        }
    }
}

function subscribeStage(listener: () => void): () => void {
    stageListeners.add(listener);
    return () => {
        stageListeners.delete(listener);
    };
}

function syncDiscordStores() {
    const entries: SyncStreamEntry[] = [];
    const seenKeys = new Set<string>();
    const currentUser = UserStore.getCurrentUser();
    const watchedIds = new Set<string>([
        ...(localStatus?.watched ?? []).map(w => w.streamId),
        ...webrtcViewers.keys(),
    ]);

    const pushManagedEntry = (opts: {
        guildId: string | null;
        channelId: string;
        ownerId: string;
        active: boolean;
        sourceName: string;
        sourceIcon?: string;
        viewerIds: string[];
        streamId?: string;
        thumbnailDataUrl?: string | null;
    }) => {
        const streamKey = encodeStreamKey(opts.guildId, opts.channelId, opts.ownerId);
        if (seenKeys.has(streamKey)) return;
        seenKeys.add(streamKey);

        entries.push({
            streamKey,
            streamType: opts.guildId ? "guild" : "call",
            guildId: opts.guildId,
            channelId: opts.channelId,
            ownerId: opts.ownerId,
            active: opts.active,
            sourceName: opts.sourceName || "P2P Screen",
            sourceIcon: opts.sourceIcon,
            viewerIds: opts.viewerIds,
        });

        managedKeyMeta.set(streamKey, {
            streamId: opts.streamId,
            thumbnailDataUrl: opts.thumbnailDataUrl,
        });

        dispatchPreviewThumbnail(streamKey, opts.thumbnailDataUrl);
    };

    // 1. Local streamer active stream -> drives native `Screen 1` + Stop bar, red `LIVE` badge, and hover preview
    if (
        localStatus?.streaming &&
        localStatus.channelId &&
        localStatus.channelId === currentVoiceChannelId &&
        localStatus.streamMeta &&
        currentUser
    ) {
        pushManagedEntry({
            guildId: getChannelGuildId(localStatus.channelId),
            channelId: localStatus.channelId,
            ownerId: currentUser.id,
            active: true,
            sourceName: localStatus.streamMeta.sourceName || "P2P Screen",
            sourceIcon: localSourceIcon,
            viewerIds: getHostCombinedViewerIds(),
            streamId: localStatus.streamId ?? undefined,
            thumbnailDataUrl: localStatus.streamMeta.thumbnailDataUrl,
        });
    }

    // 2A. All currently watched Tier 1 (SRT) remote streams
    for (const w of localStatus?.watched ?? []) {
        if (w.channelId !== currentVoiceChannelId) continue;
        pushManagedEntry({
            guildId: getChannelGuildId(w.channelId),
            channelId: w.channelId,
            ownerId: w.streamerId,
            active: true,
            sourceName: w.streamMeta.sourceName || "P2P Screen",
            viewerIds: getMergedWatchedViewerIds(w.streamId, w.streamerId, w.streamMeta.viewerIds),
            streamId: w.streamId,
            thumbnailDataUrl: w.streamMeta.thumbnailDataUrl,
        });
    }

    // 2B. All currently watched Tier 2/3 (WebRTC DataChannel) remote streams
    for (const entry of webrtcViewers.values()) {
        if (entry.channelId !== currentVoiceChannelId) continue;
        pushManagedEntry({
            guildId: getChannelGuildId(entry.channelId),
            channelId: entry.channelId,
            ownerId: entry.streamerId,
            active: true,
            sourceName: entry.streamMeta.sourceName || "P2P Screen",
            viewerIds: getMergedWatchedViewerIds(entry.streamId, entry.streamerId, entry.streamMeta.viewerIds),
            streamId: entry.streamId,
            thumbnailDataUrl: entry.streamMeta.thumbnailDataUrl,
        });
    }

    // 3. All other remote friends streaming in our current voice channel -> native red `LIVE` badge + hover preview + "Watch Stream"
    if (currentVoiceChannelId) {
        const guildId = getChannelGuildId(currentVoiceChannelId);
        for (const rem of remoteStreams) {
            if (rem.streamerId === currentUser?.id) continue;
            if (watchedIds.has(rem.streamId)) continue;
            pushManagedEntry({
                guildId,
                channelId: currentVoiceChannelId,
                ownerId: rem.streamerId,
                active: false,
                sourceName: rem.meta.sourceName || "P2P Screen",
                viewerIds: [],
                streamId: rem.streamId,
                thumbnailDataUrl: rem.meta.thumbnailDataUrl,
            });
        }
    }

    // 3B. Streams in OTHER occupied voice channels of the currently viewed server -> native red `LIVE` badge + hover preview before joining
    const selectedGuildId = SelectedGuildStore?.getGuildId?.() ?? null;
    if (selectedGuildId && isValidId(selectedGuildId)) {
        for (const rem of guildRemoteStreams) {
            if (rem.streamerId === currentUser?.id) continue;
            if (watchedIds.has(rem.streamId)) continue;
            const ch = canViewGuildRemoteStream(rem, selectedGuildId);
            if (!ch) continue;
            const guildId = ch.guild_id ?? selectedGuildId;
            pushManagedEntry({
                guildId,
                channelId: ch.id,
                ownerId: rem.streamerId,
                active: false,
                sourceName: rem.meta.sourceName || "P2P Screen",
                viewerIds: [],
                streamId: rem.streamId,
                thumbnailDataUrl: rem.meta.thumbnailDataUrl,
            });
        }
    }

    for (const oldKey of Array.from(managedKeyMeta.keys())) {
        if (!seenKeys.has(oldKey)) {
            managedKeyMeta.delete(oldKey);
            lastDispatchedThumb.delete(oldKey);
        }
    }

    const nextFingerprint = entries.length === 0 ? "" : JSON.stringify(entries);
    if (nextFingerprint !== lastSyncFingerprint) {
        lastSyncFingerprint = nextFingerprint;
        FluxDispatcher.dispatch({
            type: "P2P_STREAM_SYNC",
            entries,
        } as unknown as Parameters<typeof FluxDispatcher.dispatch>[0]);
    }

    notifyStageListeners();
}

export function applyAppStreamingSync(
    action: P2PStreamSyncAction,
    streamsByUserAndGuild: Record<string, Record<string, DiscordApplicationStream>>,
    activeStreams: Map<string, Record<string, unknown>>,
    rtcStreams: Record<string, Record<string, unknown>>,
    metadatas: Record<string, Record<string, unknown> | null>,
): boolean {
    if (action.entries.length === 0 && managedStreamKeys.size === 0) {
        return false;
    }

    const nextKeys = new Set(action.entries.map(e => e.streamKey));

    for (const oldKey of Array.from(managedStreamKeys)) {
        if (nextKeys.has(oldKey)) continue;
        managedStreamKeys.delete(oldKey);

        const activeRec = activeStreams.get(oldKey) as
            | { ownerId?: string; channelId?: string }
            | undefined;
        activeStreams.delete(oldKey);
        delete rtcStreams[oldKey];
        delete metadatas[oldKey];

        const parts = oldKey.split(":");
        const isGuild = parts[0] === "guild";
        const guildKey = isGuild ? parts[1] : "null";
        const oldChannelId = activeRec?.channelId ?? (isGuild ? parts[2] : parts[1]);
        const ownerId = activeRec?.ownerId ?? parts[parts.length - 1];
        const existing = ownerId ? streamsByUserAndGuild[ownerId]?.[guildKey] : undefined;
        if (existing && (!oldChannelId || existing.channelId === oldChannelId)) {
            delete streamsByUserAndGuild[ownerId][guildKey];
        }
    }

    for (const entry of action.entries) {
        managedStreamKeys.add(entry.streamKey);

        const guildKey = entry.guildId ?? "null";
        if (!streamsByUserAndGuild[entry.ownerId]) {
            streamsByUserAndGuild[entry.ownerId] = {};
        }
        streamsByUserAndGuild[entry.ownerId][guildKey] = {
            streamType: entry.streamType,
            guildId: entry.guildId,
            channelId: entry.channelId,
            ownerId: entry.ownerId,
            discoverable: true,
        };

        if (entry.active) {
            activeStreams.set(entry.streamKey, {
                streamType: entry.streamType,
                guildId: entry.guildId,
                channelId: entry.channelId,
                ownerId: entry.ownerId,
                state: "ACTIVE",
            });
            rtcStreams[entry.streamKey] = {
                streamKey: entry.streamKey,
                region: "p2p",
                viewerIds: entry.viewerIds,
            };
            metadatas[entry.streamKey] = {
                sourceName: entry.sourceName,
                sourceIcon: entry.sourceIcon,
                previewDisabled: false,
            };
        } else {
            activeStreams.delete(entry.streamKey);
            delete rtcStreams[entry.streamKey];
            delete metadatas[entry.streamKey];
        }
    }

    return true;
}

export function filterVoiceStateUpdates<T extends { voiceStates?: VoiceStateUpdateLike[] }>(action: T): T {
    return filterManagedVoiceStateUpdates(action, managedStreamKeys);
}

function handleDiscordStoreResync() {
    if (
        managedStreamKeys.size === 0 &&
        !localStatus?.streaming &&
        remoteStreams.length === 0 &&
        guildRemoteStreams.length === 0
    ) {
        return;
    }
    lastSyncFingerprint = "__resync__";
    syncDiscordStores();
}

export function notifyStageSettingsChanged(): void {
    notifyStageListeners();
}

export function hasManagedStreams(): boolean {
    return managedStreamKeys.size > 0;
}

export function isP2PShareActive(): boolean {
    if (!nativeApi) return false;
    return settingsGetter?.().shareMode !== "discord";
}

export function shouldRenderStage(instance: ChannelCallInstance | null | undefined): boolean {
    if (!instance || !nativeApi) return false;
    const shown = hasActiveStageForChannel(instance.props?.channel?.id);
    callInstances.set(instance, shown);
    return shown;
}

export function renderP2PStage(instance: ChannelCallInstance | null | undefined): React.ReactNode {
    const channelId = instance?.props?.channel?.id;
    if (!channelId) return null;

    return (
        <P2PStageGrid
            channelId={channelId}
            getSnapshot={buildStageSnapshot}
            subscribe={subscribeStage}
            onCloseTile={tile => {
                if (tile.isPreview) {
                    void hideOwnStreamPreview();
                } else if (tile.id.startsWith("watch:rtc:")) {
                    void stopWatchingRemoteStream(tile.id.slice("watch:rtc:".length));
                } else if (tile.id.startsWith("watch:srt:")) {
                    void stopWatchingRemoteStream(tile.id.slice("watch:srt:".length));
                }
            }}
            onChangeSource={() => openChangeSourcePicker()}
            onWatchRemote={stream => watchRemoteStream(stream)}
            onThumbnail={(tile, jpeg) => {
                dispatchPreviewThumbnail(tile.streamKey, jpeg);
                if (tile.isPreview) {
                    void nativeApi?.setStreamThumbnail(jpeg).catch(() => {});
                }
            }}
        />
    );
}

export interface ContextMenuStreamInfo {
    isSelf: boolean;
    active: boolean;
    streamId?: string;
    stream?: ActiveStreamInfo;
    sourceName: string;
}

export function getStreamForContextMenu(userId: string): ContextMenuStreamInfo | null {
    if (!nativeApi) return null;
    const currentUser = UserStore.getCurrentUser();
    if (localStatus?.streaming && currentUser?.id === userId) {
        return {
            isSelf: true,
            active: Boolean(localStatus.previewActive),
            streamId: localStatus.streamId ?? undefined,
            sourceName: localStatus.streamMeta?.sourceName || "Screen",
        };
    }

    const watchedSrt = (localStatus?.watched ?? []).find(w => w.streamerId === userId);
    if (watchedSrt) {
        return {
            isSelf: false,
            active: true,
            streamId: watchedSrt.streamId,
            sourceName: watchedSrt.streamMeta.sourceName || "Screen",
        };
    }

    for (const rtc of webrtcViewers.values()) {
        if (rtc.streamerId === userId) {
            return {
                isSelf: false,
                active: true,
                streamId: rtc.streamId,
                sourceName: rtc.streamMeta.sourceName || "Screen",
            };
        }
    }

    const selectedGuildId = SelectedGuildStore?.getGuildId?.() ?? null;
    const remote =
        remoteStreams.find(r => r.streamerId === userId) ??
        guildRemoteStreams.find(
            r => r.streamerId === userId && canViewGuildRemoteStream(r, selectedGuildId) !== null,
        );
    if (remote && (currentVoiceChannelId || remote.meta.channelId)) {
        return {
            isSelf: false,
            active: false,
            streamId: remote.streamId,
            stream: remote,
            sourceName: remote.meta.sourceName || "Screen",
        };
    }
    return null;
}

export async function openOwnStreamPreview() {
    if (!nativeApi || !localStatus?.streaming || !localStatus.channelId) return;
    const { channelId } = localStatus;
    try {
        await nativeApi.startPreview();
        if (currentVoiceChannelId !== channelId || !nativeApi) return;
        applyLocalStatusFromEngine(await nativeApi.getStatus());
        syncDiscordStores();
    } catch (err) {
        const msg = formatIpcError(err);
        logger.error("Failed to open local stream preview:", msg, err);
        showToast({ text: msg, variant: "critical", position: "bottom", duration: 5000 });
    }
}

export async function hideOwnStreamPreview() {
    if (!nativeApi || !localStatus?.streaming) return;
    const actionGen = ++broadcastActionGen;
    // Optimistically unmount the preview tile before stopping the local HTTP bridge
    // so abort.abort() runs cleanly instead of logging a false "Stream disconnected." error.
    localStatus = {
        ...localStatus,
        previewActive: false,
        previewUrl: null,
        previewToken: null,
    };
    syncDiscordStores();
    try {
        const s = await nativeApi.stopPreview();
        if (!nativeApi || actionGen !== broadcastActionGen) return;
        applyLocalStatusFromEngine(s);
        syncDiscordStores();
    } catch (err) {
        logger.warn("Failed to hide local stream preview:", err);
    }
}

function startWebRtcViewerTile(
    target: ActiveStreamInfo,
    channelId: string,
    viewerId: string,
    supportsHevc: boolean,
) {
    if (!nativeApi || !settingsGetter) return;
    if (webrtcViewers.has(target.streamId)) return;
    const totalWatched = (localStatus?.watched.length ?? 0) + webrtcViewers.size;
    if (totalWatched >= MAX_COMBINED_WATCHED) {
        showToast({
            text: `You can watch up to ${MAX_COMBINED_WATCHED} P2P streams at the same time.`,
            variant: "critical",
            position: "bottom",
            duration: 4500,
        });
        return;
    }

    const ctx: PollStreamOptions = {
        signalingUrl: settingsGetter().signalingUrl,
        groupKey: resolveEffectiveGroupKey(settingsGetter().groupKey, channelId),
        channelId,
    };

    if (target.meta.quality) {
        lastKnownWatchedQuality.set(target.streamId, target.meta.quality);
    }
    if (typeof target.meta.hasBFrames === "boolean") {
        lastKnownWatchedHasBFrames.set(target.streamId, target.meta.hasBFrames);
    }
    if (target.meta.windowMinimized === true) {
        lastKnownWatchedWindowMinimized.set(target.streamId, true);
    }
    if (target.meta.viewerIds && target.meta.viewerIds.length > 0) {
        lastKnownWatchedViewerIds.set(
            target.streamId,
            sanitizeViewerIds(target.meta.viewerIds, target.streamerId),
        );
    }
    if (target.meta.codec) {
        lastKnownWatchedCodec.set(target.streamId, target.meta.codec);
        if (target.meta.codec.startsWith("avc1.")) {
            notifiedCodecFallback.add(target.streamId);
        }
    }

    const viewer = new WebRtcStreamViewer({
        signalingCtx: ctx,
        viewerId,
        streamId: target.streamId,
        supportsHevc,
        canReconnect: () =>
            currentVoiceChannelId === channelId && remoteStreams.some(r => r.streamId === target.streamId),
        getIceServers: opts => nativeApi!.getIceServers(opts),
        negotiateWatch: opts => nativeApi!.negotiateWebRtcWatch(opts),
        cancelWatch: sid => void nativeApi?.cancelWebRtcWatch(sid).catch(() => {}),
        onQualityDowngraded: toQuality => {
            const cur = webrtcViewers.get(target.streamId);
            if (cur?.viewer !== viewer) return;
            lastDcQualityNoticeAt.set(target.streamId, Date.now());
            if (cur.streamMeta.quality !== toQuality) {
                cur.streamMeta = { ...cur.streamMeta, quality: toQuality };
                syncDiscordStores();
            }
            notifyViewerQualityDowngraded(target.streamId, target.meta.streamerName, toQuality);
        },
        onQualityUpgraded: toQuality => {
            const cur = webrtcViewers.get(target.streamId);
            if (cur?.viewer !== viewer) return;
            lastDcQualityNoticeAt.set(target.streamId, Date.now());
            if (cur.streamMeta.quality !== toQuality) {
                cur.streamMeta = { ...cur.streamMeta, quality: toQuality };
                syncDiscordStores();
            }
            notifyViewerQualityUpgraded(target.streamId, target.meta.streamerName, toQuality);
        },
        onCodecSwitched: (codecString, hasBFrames) => {
            lastDcCodecNoticeAt.set(target.streamId, Date.now());
            lastKnownWatchedCodec.set(target.streamId, codecString);
            if (hasBFrames !== undefined) {
                lastKnownWatchedHasBFrames.set(target.streamId, hasBFrames);
            }
            const cur = webrtcViewers.get(target.streamId);
            if (cur?.viewer === viewer) {
                cur.streamMeta = {
                    ...cur.streamMeta,
                    codec: codecString,
                    ...(hasBFrames !== undefined ? { hasBFrames } : {}),
                };
                syncDiscordStores();
            }
            if (!notifiedCodecFallback.has(target.streamId)) {
                notifiedCodecFallback.add(target.streamId);
                showToast({
                    text: `${target.meta.streamerName}'s stream switched to H.264 for compatibility.`,
                    variant: "default",
                    position: "bottom",
                    duration: 5000,
                });
            }
        },
        onWindowStateChanged: minimized => {
            const cur = webrtcViewers.get(target.streamId);
            if (cur?.viewer !== viewer) return;
            lastDcWindowStateAt.set(target.streamId, Date.now());
            lastKnownWatchedWindowMinimized.set(target.streamId, minimized);
            const nextMin = minimized ? true : undefined;
            if (cur.streamMeta.windowMinimized !== nextMin) {
                cur.streamMeta = { ...cur.streamMeta, windowMinimized: nextMin };
                syncDiscordStores();
            }
        },
        onRemoteEnded: () => {
            const cur = webrtcViewers.get(target.streamId);
            if (cur?.viewer !== viewer) return;
            webrtcViewers.delete(target.streamId);
            clearWatchedTracking(target.streamId);
            recentlyEndedStreamers.set(target.streamerId, {
                channelId,
                endedAt: Date.now(),
            });
            syncDiscordStores();
        },
    });

    webrtcViewers.set(target.streamId, {
        streamId: target.streamId,
        streamerId: target.streamerId,
        channelId,
        streamMeta: target.meta,
        viewer,
    });
    syncDiscordStores();
}

async function fallbackSrtToWebRtc(
    streamId: string,
    channelId: string,
    target: ActiveStreamInfo | undefined,
    reason: string,
) {
    if (
        !nativeApi ||
        currentVoiceChannelId !== channelId ||
        webrtcViewers.has(streamId) ||
        pendingFallbacks.has(streamId)
    ) {
        return;
    }
    const currentUser = UserStore.getCurrentUser();
    if (!currentUser) return;

    const gen = watchGenerations.get(streamId) ?? 0;
    const watchedMeta = localStatus?.watched.find(w => w.streamId === streamId);
    const activeTarget: ActiveStreamInfo | undefined =
        target ??
        (watchedMeta
            ? {
                  streamId,
                  streamerId: watchedMeta.streamerId,
                  meta: watchedMeta.streamMeta,
                  updatedAt: Date.now(),
              }
            : undefined);

    pendingFallbacks.add(streamId);
    recentFallbacks.set(streamId, Date.now());
    const blockedStreamerId =
        activeTarget?.streamerId ?? target?.streamerId ?? watchedMeta?.streamerId;
    if (blockedStreamerId && !activeTarget?.meta.windowMinimized) {
        srtBlockedStreamers.set(blockedStreamerId, Date.now());
    }
    try {
        p2pTelemetry.emit(
            {
                event: "viewer_fallback",
                role: "viewer",
                fromTier: "tier1_ipv6_srt",
                toTier: "tier2_ice_p2p",
                reason,
            },
            true,
        );

        try {
            applyLocalStatusFromEngine(await nativeApi.stopWatching(streamId));
        } catch {
            if (nativeApi) {
                const s = await nativeApi.getStatus().catch(() => null);
                if (s) applyLocalStatusFromEngine(s);
            }
        }

        const stillPresent =
            remoteStreams.some(r => r.streamId === streamId) || Boolean(watchedMeta);
        if (
            currentVoiceChannelId === channelId &&
            activeTarget &&
            stillPresent &&
            (watchGenerations.get(streamId) ?? 0) === gen
        ) {
            const supportsHevc = await probeLocalHevcSupport();
            if (
                currentVoiceChannelId === channelId &&
                (watchGenerations.get(streamId) ?? 0) === gen &&
                !webrtcViewers.has(streamId)
            ) {
                startWebRtcViewerTile(activeTarget, channelId, currentUser.id, supportsHevc);
            }
        } else {
            syncDiscordStores();
        }
    } finally {
        pendingFallbacks.delete(streamId);
    }
}

export async function watchRemoteStream(target: ActiveStreamInfo) {
    if (!nativeApi || !settingsGetter || joiningStreams.has(target.streamId) || !currentVoiceChannelId) return;
    if (
        webrtcViewers.has(target.streamId) ||
        localStatus?.watched.some(w => w.streamId === target.streamId)
    ) {
        return;
    }

    const totalWatched = (localStatus?.watched.length ?? 0) + webrtcViewers.size + joiningStreams.size;
    if (totalWatched >= MAX_COMBINED_WATCHED) {
        showToast({
            text: `You can watch up to ${MAX_COMBINED_WATCHED} P2P streams at the same time.`,
            variant: "critical",
            position: "bottom",
            duration: 4500,
        });
        return;
    }

    const currentUser = UserStore.getCurrentUser();
    if (!currentUser) return;

    const channelId = currentVoiceChannelId;
    const gen = bumpWatchGen(target.streamId);
    const cfg = settingsGetter();
    const effectiveKey = resolveEffectiveGroupKey(cfg.groupKey, channelId);

    joiningStreams.add(target.streamId);
    try {
        const [viewerHasIpv6, supportsHevc] = await Promise.all([
            nativeApi.hasIpv6Connectivity(),
            probeLocalHevcSupport(),
        ]);
        if (
            currentVoiceChannelId !== channelId ||
            !nativeApi ||
            (watchGenerations.get(target.streamId) ?? 0) !== gen
        ) {
            return;
        }
        const streamerHasIpv6 = target.meta.hasIpv6 !== false;
        const isTargetMinimized = target.meta.windowMinimized === true;
        const blockedAt = srtBlockedStreamers.get(target.streamerId);
        const srtRecentlyBlocked =
            blockedAt !== undefined && Date.now() - blockedAt < SRT_BLOCKED_TTL_MS;
        if (blockedAt !== undefined && !srtRecentlyBlocked) {
            srtBlockedStreamers.delete(target.streamerId);
        }

        const useSrtTier1 =
            viewerHasIpv6 && streamerHasIpv6 && !srtRecentlyBlocked && !isTargetMinimized;

        p2pTelemetry.emit({
            event: "viewer_join_started",
            role: "viewer",
            hasIpv6: viewerHasIpv6,
            tier: useSrtTier1 ? "tier1_ipv6_srt" : "tier2_ice_p2p",
        });

        // Tier 1: Direct IPv6 SRT Rendezvous (only when BOTH peers have global IPv6, SRT wasn't blocked,
        // and the host's shared window isn't currently minimized).
        if (useSrtTier1) {
            if (!localStatus?.ffmpegReady) {
                showToast({
                    text: "Setting up P2P engine (downloading FFmpeg on first use)...",
                    variant: "default",
                    position: "bottom",
                    duration: 4000,
                });
            }
            const startedAt = performance.now();
            try {
                const status = await nativeApi.watchStream({
                    signalingUrl: cfg.signalingUrl,
                    groupKey: effectiveKey,
                    channelId,
                    viewerId: currentUser.id,
                    streamId: target.streamId,
                    streamMeta: target.meta,
                    supportsHevc,
                    ffmpegPath: cfg.ffmpegPath || undefined,
                });
                if (
                    currentVoiceChannelId !== channelId ||
                    !nativeApi ||
                    (watchGenerations.get(target.streamId) ?? 0) !== gen
                ) {
                    void nativeApi?.stopWatching(target.streamId).catch(() => {});
                    return;
                }
                if (target.meta.quality) {
                    lastKnownWatchedQuality.set(target.streamId, target.meta.quality);
                }
                if (typeof target.meta.hasBFrames === "boolean") {
                    lastKnownWatchedHasBFrames.set(target.streamId, target.meta.hasBFrames);
                }
                if (target.meta.windowMinimized === true) {
                    lastKnownWatchedWindowMinimized.set(target.streamId, true);
                }
                if (target.meta.viewerIds && target.meta.viewerIds.length > 0) {
                    lastKnownWatchedViewerIds.set(
                        target.streamId,
                        sanitizeViewerIds(target.meta.viewerIds, target.streamerId),
                    );
                }
                if (target.meta.codec) {
                    lastKnownWatchedCodec.set(target.streamId, target.meta.codec);
                    if (target.meta.codec.startsWith("avc1.")) {
                        notifiedCodecFallback.add(target.streamId);
                    }
                }
                applyLocalStatusFromEngine(status);
                syncDiscordStores();
                p2pTelemetry.emit(
                    {
                        event: "viewer_connected",
                        role: "viewer",
                        tier: "tier1_ipv6_srt",
                        connectMs: Math.round(performance.now() - startedAt),
                        ok: true,
                    },
                    true,
                );
                return;
            } catch (srtErr) {
                const reason = formatIpcError(srtErr);
                logger.warn(
                    "Tier 1 IPv6 SRT failed, falling back to WebRTC DataChannel (STUN/TURN):",
                    reason,
                );
                if (
                    currentVoiceChannelId === channelId &&
                    (watchGenerations.get(target.streamId) ?? 0) === gen
                ) {
                    srtBlockedStreamers.set(target.streamerId, Date.now());
                }
                p2pTelemetry.emit(
                    {
                        event: "viewer_fallback",
                        role: "viewer",
                        fromTier: "tier1_ipv6_srt",
                        toTier: "tier2_ice_p2p",
                        reason,
                    },
                    true,
                );
                if (
                    currentVoiceChannelId !== channelId ||
                    !nativeApi ||
                    (watchGenerations.get(target.streamId) ?? 0) !== gen
                ) {
                    return;
                }
            }
        } else {
            const reason = isTargetMinimized
                ? "window_minimized"
                : srtRecentlyBlocked
                  ? "srt_cached_blocked"
                  : !streamerHasIpv6
                    ? "streamer_no_ipv6"
                    : "viewer_no_ipv6";
            p2pTelemetry.emit(
                {
                    event: "viewer_fallback",
                    role: "viewer",
                    fromTier: "tier1_ipv6_srt",
                    toTier: "tier2_ice_p2p",
                    reason,
                },
                true,
            );
        }

        if (
            currentVoiceChannelId !== channelId ||
            !nativeApi ||
            (watchGenerations.get(target.streamId) ?? 0) !== gen
        ) {
            return;
        }
        // Tier 2/3: IPv4/CGNAT WebRTC DataChannel (STUN P2P -> automatic Cloudflare Realtime TURN)
        startWebRtcViewerTile(target, channelId, currentUser.id, supportsHevc);
    } catch (err) {
        const msg = formatIpcError(err);
        logger.error("watchStream failed:", msg, err);
        showToast({ text: msg, variant: "critical", position: "bottom", duration: 6000 });
    } finally {
        if ((watchGenerations.get(target.streamId) ?? 0) === gen) {
            joiningStreams.delete(target.streamId);
        }
        maybeFulfillPendingAutoWatch();
    }
}

export function watchOrJoinRemoteStream(target: ActiveStreamInfo) {
    if (!nativeApi) return;
    if (
        currentVoiceChannelId &&
        (!target.meta.channelId || target.meta.channelId === currentVoiceChannelId)
    ) {
        void watchRemoteStream(target);
        return;
    }
    const targetChannelId = target.meta.channelId;
    if (!targetChannelId) return;
    const ch = ChannelStore.getChannel(targetChannelId);
    if (
        ch &&
        ch.guild_id &&
        PermissionStore?.can &&
        PermissionsBits?.CONNECT &&
        !PermissionStore.can(PermissionsBits.CONNECT, ch)
    ) {
        showToast({
            text: "You do not have permission to connect to that voice channel.",
            variant: "critical",
            position: "bottom",
            duration: 3500,
        });
        return;
    }
    pendingAutoWatch = {
        channelId: targetChannelId,
        streamerId: target.streamerId,
        streamId: target.streamId,
        expiresAt: Date.now() + 15_000,
    };
    VoiceActions.selectVoiceChannel?.(targetChannelId);
    ChannelRouter.transitionToChannel?.(targetChannelId);
}

export async function stopWatchingRemoteStream(streamId: string) {
    bumpWatchGen(streamId);
    joiningStreams.delete(streamId);
    clearWatchedTracking(streamId);
    const rtcEntry = webrtcViewers.get(streamId);
    const endedStreamerId =
        rtcEntry?.streamerId ??
        localStatus?.watched.find(w => w.streamId === streamId)?.streamerId ??
        remoteStreams.find(r => r.streamId === streamId)?.streamerId;
    if (endedStreamerId) {
        recentlyEndedStreamers.delete(endedStreamerId);
    }
    if (rtcEntry) {
        webrtcViewers.delete(streamId);
        rtcEntry.viewer.close();
        syncDiscordStores();
        return;
    }
    if (!nativeApi) return;
    try {
        applyLocalStatusFromEngine(await nativeApi.stopWatching(streamId));
        syncDiscordStores();
    } catch (err) {
        logger.warn("stopWatching failed:", err);
    }
}

function stopWebRtcJoinDrain() {
    if (webrtcJoinDrainTimer) {
        clearInterval(webrtcJoinDrainTimer);
        webrtcJoinDrainTimer = null;
    }
}

function ensureWebRtcJoinDrain(gen: number) {
    if (webrtcJoinDrainTimer) return;
    webrtcJoinDrainTimer = setInterval(() => {
        if (gen !== pollGen || !nativeApi || !localStatus?.streaming) {
            stopWebRtcJoinDrain();
            return;
        }
        const actionGen = broadcastActionGen;
        void nativeApi
            .drainPendingWebRtcJoins()
            .then(pendingOffers => {
                if (
                    gen === pollGen &&
                    actionGen === broadcastActionGen &&
                    pendingOffers.length > 0
                ) {
                    const host = ensureWebRtcHost();
                    if (host) {
                        for (const offer of pendingOffers) {
                            void host.handleJoin(offer);
                        }
                    }
                }
            })
            .catch(() => {});
    }, 300);
}

function maybeFulfillPendingAutoWatch() {
    if (!pendingAutoWatch) return;
    if (Date.now() > pendingAutoWatch.expiresAt) {
        pendingAutoWatch = null;
        return;
    }
    if (!currentVoiceChannelId || channelReadyGen !== pollGen) return;
    if (pendingAutoWatch.channelId !== currentVoiceChannelId) return;

    const target =
        remoteStreams.find(
            r =>
                (pendingAutoWatch?.streamId && r.streamId === pendingAutoWatch.streamId) ||
                r.streamerId === pendingAutoWatch?.streamerId,
        ) ??
        guildRemoteStreams.find(
            r =>
                r.meta.channelId === currentVoiceChannelId &&
                ((pendingAutoWatch?.streamId && r.streamId === pendingAutoWatch.streamId) ||
                    r.streamerId === pendingAutoWatch?.streamerId),
        );
    if (!target || joiningStreams.has(target.streamId)) return;

    pendingAutoWatch = null;
    void watchRemoteStream(target);
}

function handleChannelRemoteStreams(found: ActiveStreamInfo[], channelId: string, gen: number) {
    if (gen !== pollGen || currentVoiceChannelId !== channelId) return;
    remoteStreams = found;

    // Close orphaned WebRTC viewers after 3.5s grace so transient restarts do not sever viewing
    const activeIds = new Set(found.map(r => r.streamId));
    for (const [sid, entry] of Array.from(webrtcViewers.entries())) {
        if (activeIds.has(sid)) {
            const pendingTimer = missingStreamTimers.get(sid);
            if (pendingTimer) {
                clearTimeout(pendingTimer);
                missingStreamTimers.delete(sid);
            }
        } else if (!missingStreamTimers.has(sid)) {
            const expectedViewer = entry.viewer;
            const timer = setTimeout(() => {
                missingStreamTimers.delete(sid);
                if (gen !== pollGen) return;
                const current = webrtcViewers.get(sid);
                if (!current || current.viewer !== expectedViewer) return;
                clearWatchedTracking(sid);
                webrtcViewers.delete(sid);
                current.viewer.close();
                syncDiscordStores();
            }, 3_500);
            missingStreamTimers.set(sid, timer);
        }
    }

    for (const remote of found) {
        const isWatching =
            webrtcViewers.has(remote.streamId) ||
            Boolean(localStatus?.watched.some(w => w.streamId === remote.streamId));
        if (!isWatching) continue;
        const nextViewers = sanitizeViewerIds(remote.meta.viewerIds, remote.streamerId);
        const prevViewers = lastKnownWatchedViewerIds.get(remote.streamId) ?? [];
        const viewersChanged =
            nextViewers.length !== prevViewers.length ||
            nextViewers.some((id, i) => id !== prevViewers[i]);
        lastKnownWatchedViewerIds.set(remote.streamId, nextViewers);
        if (viewersChanged) {
            const rtcWatched = webrtcViewers.get(remote.streamId);
            if (rtcWatched) {
                rtcWatched.streamMeta = {
                    ...rtcWatched.streamMeta,
                    viewerIds: nextViewers.length > 0 ? nextViewers : undefined,
                };
            }
            const srtWatched = localStatus?.watched.find(w => w.streamId === remote.streamId);
            if (srtWatched) {
                srtWatched.streamMeta = {
                    ...srtWatched.streamMeta,
                    viewerIds: nextViewers.length > 0 ? nextViewers : undefined,
                };
            }
        }
        if (typeof remote.meta.hasBFrames === "boolean") {
            const knownCodec = lastKnownWatchedCodec.get(remote.streamId);
            const isStalePreSwitchHevc = Boolean(knownCodec?.startsWith("avc1.") && remote.meta.codec?.startsWith("hev1."));
            const recentDcCodecNotice =
                lastKnownWatchedHasBFrames.has(remote.streamId) &&
                Date.now() - (lastDcCodecNoticeAt.get(remote.streamId) ?? 0) < 10_000;
            const prevB = lastKnownWatchedHasBFrames.get(remote.streamId);
            if (!isStalePreSwitchHevc && !recentDcCodecNotice && prevB !== remote.meta.hasBFrames) {
                lastKnownWatchedHasBFrames.set(remote.streamId, remote.meta.hasBFrames);
                const rtcWatched = webrtcViewers.get(remote.streamId);
                if (rtcWatched && rtcWatched.streamMeta.hasBFrames !== remote.meta.hasBFrames) {
                    rtcWatched.streamMeta = { ...rtcWatched.streamMeta, hasBFrames: remote.meta.hasBFrames };
                }
                const srtWatched = localStatus?.watched.find(w => w.streamId === remote.streamId);
                if (srtWatched && srtWatched.streamMeta.hasBFrames !== remote.meta.hasBFrames) {
                    srtWatched.streamMeta = { ...srtWatched.streamMeta, hasBFrames: remote.meta.hasBFrames };
                }
            }
        }
        {
            const remoteMinimized = remote.meta.windowMinimized === true;
            const recentDcWinState =
                lastKnownWatchedWindowMinimized.has(remote.streamId) &&
                Date.now() - (lastDcWindowStateAt.get(remote.streamId) ?? 0) < 3_000;
            const prevMin = lastKnownWatchedWindowMinimized.get(remote.streamId) === true;
            if (!recentDcWinState && prevMin !== remoteMinimized) {
                lastKnownWatchedWindowMinimized.set(remote.streamId, remoteMinimized);
                const nextMin = remoteMinimized ? true : undefined;
                const rtcWatched = webrtcViewers.get(remote.streamId);
                if (rtcWatched && rtcWatched.streamMeta.windowMinimized !== nextMin) {
                    rtcWatched.streamMeta = { ...rtcWatched.streamMeta, windowMinimized: nextMin };
                }
                const srtWatched = localStatus?.watched.find(w => w.streamId === remote.streamId);
                if (srtWatched && srtWatched.streamMeta.windowMinimized !== nextMin) {
                    srtWatched.streamMeta = { ...srtWatched.streamMeta, windowMinimized: nextMin };
                }
            }
        }
        if (remote.meta.quality) {
            const prev = lastKnownWatchedQuality.get(remote.streamId);
            const recentDcNotice =
                prev !== undefined &&
                Date.now() - (lastDcQualityNoticeAt.get(remote.streamId) ?? 0) < 10_000;
            if (recentDcNotice && remote.meta.quality !== prev) {
                // Ignore stale presence poll snapshot racing with a newer DataChannel quality notice
            } else {
                const rtcWatched = webrtcViewers.get(remote.streamId);
                if (rtcWatched && rtcWatched.streamMeta.quality !== remote.meta.quality) {
                    rtcWatched.streamMeta = { ...rtcWatched.streamMeta, quality: remote.meta.quality };
                }
                const srtWatched = localStatus?.watched.find(w => w.streamId === remote.streamId);
                if (srtWatched && srtWatched.streamMeta.quality !== remote.meta.quality) {
                    srtWatched.streamMeta = { ...srtWatched.streamMeta, quality: remote.meta.quality };
                }
                if (!prev) {
                    lastKnownWatchedQuality.set(remote.streamId, remote.meta.quality);
                } else if (QUALITY_RANK[remote.meta.quality] < QUALITY_RANK[prev]) {
                    notifyViewerQualityDowngraded(
                        remote.streamId,
                        remote.meta.streamerName,
                        remote.meta.quality,
                    );
                } else if (QUALITY_RANK[remote.meta.quality] > QUALITY_RANK[prev]) {
                    notifyViewerQualityUpgraded(
                        remote.streamId,
                        remote.meta.streamerName,
                        remote.meta.quality,
                    );
                } else {
                    lastKnownWatchedQuality.set(remote.streamId, remote.meta.quality);
                }
            }
        }
        if (remote.meta.encoderLabel) {
            lastKnownWatchedEncoder.set(remote.streamId, remote.meta.encoderLabel);
            const rtcWatched = webrtcViewers.get(remote.streamId);
            if (rtcWatched && rtcWatched.streamMeta.encoderLabel !== remote.meta.encoderLabel) {
                rtcWatched.streamMeta = {
                    ...rtcWatched.streamMeta,
                    encoderLabel: remote.meta.encoderLabel,
                };
            }
            const srtWatched = localStatus?.watched.find(w => w.streamId === remote.streamId);
            if (srtWatched && srtWatched.streamMeta.encoderLabel !== remote.meta.encoderLabel) {
                srtWatched.streamMeta = {
                    ...srtWatched.streamMeta,
                    encoderLabel: remote.meta.encoderLabel,
                };
            }
        }
        if (remote.meta.codec) {
            const prevCodec = lastKnownWatchedCodec.get(remote.streamId);
            if (!prevCodec) {
                lastKnownWatchedCodec.set(remote.streamId, remote.meta.codec);
            } else if (prevCodec.startsWith("hev1.") && remote.meta.codec.startsWith("avc1.")) {
                lastKnownWatchedCodec.set(remote.streamId, remote.meta.codec);
                const srtWatched = localStatus?.watched.find(w => w.streamId === remote.streamId);
                if (srtWatched && srtWatched.streamMeta.codec !== remote.meta.codec) {
                    srtWatched.streamMeta = { ...srtWatched.streamMeta, codec: remote.meta.codec };
                }
                if (!notifiedCodecFallback.has(remote.streamId)) {
                    notifiedCodecFallback.add(remote.streamId);
                    showToast({
                        text: `${remote.meta.streamerName}'s stream switched to H.264 for compatibility.`,
                        variant: "default",
                        position: "bottom",
                        duration: 5000,
                    });
                }
            }
        }
    }

    const nowMs = Date.now();
    for (const [streamerId, info] of Array.from(recentlyEndedStreamers.entries())) {
        if (nowMs - info.endedAt > 8_000) {
            recentlyEndedStreamers.delete(streamerId);
            continue;
        }
        if (info.channelId !== channelId) continue;
        const match = found.find(
            r =>
                r.streamerId === streamerId &&
                !webrtcViewers.has(r.streamId) &&
                !localStatus?.watched.some(w => w.streamId === r.streamId),
        );
        if (match) {
            recentlyEndedStreamers.delete(streamerId);
            void watchRemoteStream(match);
        }
    }

    lastLoggedPollError = null;
    maybeFulfillPendingAutoWatch();
    syncDiscordStores();
}

function guildHasOccupiedVoice(guildId: string): boolean {
    const voiceStates = VoiceStateStore?.getVoiceStates?.(guildId);
    if (!voiceStates) return false;
    for (const vs of Object.values(voiceStates)) {
        if (vs?.channelId) return true;
    }
    return false;
}

function teardownGuildPresence(clearStreams = true) {
    if (guildRefreshDebounce) {
        clearTimeout(guildRefreshDebounce);
        guildRefreshDebounce = null;
    }
    if (guildPresenceClient) {
        guildPresenceClient.close();
        guildPresenceClient = null;
    }
    guildPresenceKey = null;
    if (clearStreams && guildRemoteStreams.length > 0) {
        guildRemoteStreams = [];
        syncDiscordStores();
    }
}

function refreshGuildPresence() {
    if (!nativeApi || !settingsGetter) {
        teardownGuildPresence(true);
        return;
    }
    const guildId = SelectedGuildStore?.getGuildId?.() ?? null;
    if (!guildId || !isValidId(guildId) || !guildHasOccupiedVoice(guildId)) {
        teardownGuildPresence(true);
        return;
    }

    const cfg = settingsGetter();
    const scopeId = `guild:${guildId}`;
    const groupKey = resolveEffectiveGuildGroupKey(cfg.groupKey, guildId);
    const nextKey = `${cfg.signalingUrl}\0${scopeId}\0${groupKey}`;
    if (nextKey === guildPresenceKey && guildPresenceClient) {
        return;
    }

    teardownGuildPresence(false);
    if (guildRemoteStreams.length > 0) {
        guildRemoteStreams = [];
        syncDiscordStores();
    }
    guildPresenceKey = nextKey;

    const api = nativeApi;
    const opts: PresenceRoomOptions = { signalingUrl: cfg.signalingUrl, groupKey, scopeId };
    guildPresenceClient = new RoomPresenceClient({
        connect: () => api.getPresenceSession(opts),
        decrypt: raw => api.decryptPresenceStreams({ groupKey, scopeId }, raw),
        pollHttp: () => api.pollPresenceStreams(opts),
        httpFallbackIntervalMs: 12_000,
        onFallback: reason =>
            logger.warn("Guild presence WebSocket fell back to HTTP polling:", reason),
        onStreams: streams => {
            if (guildPresenceKey !== nextKey) return;
            guildRemoteStreams = streams;
            maybeFulfillPendingAutoWatch();
            syncDiscordStores();
        },
    });
    guildPresenceClient.start();
}

function scheduleGuildPresenceRefresh() {
    if (guildRefreshDebounce) {
        clearTimeout(guildRefreshDebounce);
    }
    guildRefreshDebounce = setTimeout(() => {
        guildRefreshDebounce = null;
        refreshGuildPresence();
    }, 250);
}

function handleVoiceChannelChange() {
    const nextChannelId = SelectedChannelStore.getVoiceChannelId() ?? null;
    if (nextChannelId === currentVoiceChannelId) return;

    const prev = currentVoiceChannelId;
    currentVoiceChannelId = nextChannelId;
    if (!nextChannelId || (pendingAutoWatch && pendingAutoWatch.channelId !== nextChannelId)) {
        pendingAutoWatch = null;
    }

    pollGen++;
    if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
    }
    if (channelPresenceClient) {
        channelPresenceClient.close();
        channelPresenceClient = null;
    }
    for (const timer of missingStreamTimers.values()) {
        clearTimeout(timer);
    }
    missingStreamTimers.clear();
    stopWebRtcJoinDrain();
    lastLoggedCaptureFallback = null;
    lastLoggedAudioError = null;

    const gen = pollGen;
    if (prev && prev !== nextChannelId) {
        void p2pTelemetry.flush();
        pendingFallbacks.clear();
        recentFallbacks.clear();
        recentlyEndedStreamers.clear();
        joiningStreams.clear();
        clearWatchedTracking();
        lastNotifiedHostCodec = "hevc";
        webrtcBridgeGen++;
        teardownWebRtcHost();
        teardownAllWebRtcViewers();
        remoteStreams = [];
        localStatus = null;
        localSourceIcon = undefined;
        syncDiscordStores();
        const stopPromise: Promise<void> = nativeApi
            ? nativeApi.stop().then(
                  () => {},
                  () => {},
              )
            : Promise.resolve();
        activeTeardownPromise = activeTeardownPromise.then(
            () => stopPromise,
            () => stopPromise,
        );
    }

    if (!nextChannelId || !nativeApi) return;

    const teardownPromise = activeTeardownPromise;

    const pollLocalStatus = async () => {
        if (gen !== pollGen || !nativeApi || !settingsGetter) return;
        try {
            if (broadcastBusy) return;
            const actionGen = broadcastActionGen;
            const s = await nativeApi.getStatus();
            if (gen !== pollGen || actionGen !== broadcastActionGen || broadcastBusy) return;
            const wasStreaming = Boolean(localStatus?.streaming);
            applyLocalStatusFromEngine(s);

            if (wasStreaming && !s.streaming) {
                const reason = s.lastStopReason ?? "engine_stopped";
                p2pTelemetry.emit(
                    {
                        event: "stream_stopped",
                        role: "streamer",
                        reason,
                        ok: reason === "window_closed",
                    },
                    true,
                );
                if (reason === "window_closed" && !s.lastError) {
                    showToast({
                        text: "Stream ended — the shared window was closed.",
                        variant: "default",
                        position: "bottom",
                        duration: 4000,
                    });
                }
            }

            if (s.lastError && s.lastError !== lastLoggedEngineError) {
                lastLoggedEngineError = s.lastError;
                const nowMs = Date.now();
                for (const [sid, ts] of recentFallbacks.entries()) {
                    if (nowMs - ts > 10_000) recentFallbacks.delete(sid);
                }
                const suppressSrtFallbackToast =
                    (pendingFallbacks.size > 0 || recentFallbacks.size > 0) &&
                    s.lastError.startsWith("SRT receiver ended");
                logger.error("Engine reported error:", s.lastError);
                p2pTelemetry.emit(
                    {
                        event: "engine_error",
                        role: s.lastErrorRole ?? (s.streaming ? "streamer" : "viewer"),
                        error: s.lastError,
                        ok: false,
                    },
                    true,
                );
                if (!suppressSrtFallbackToast) {
                    showToast({
                        text: s.lastError,
                        variant: "critical",
                        position: "bottom",
                        duration: 5000,
                    });
                }
            } else if (!s.lastError) {
                lastLoggedEngineError = null;
            }

            // Drain any pending Tier 2/3 WebRTC viewer SDP offers queued for our active broadcast
            if (s.streaming) {
                webrtcHost?.setWindowMinimized(Boolean(s.windowMinimized));
                if (s.videoCodec === "h264") {
                    notifyHostCodecSwitchedToH264();
                }
                if (
                    s.captureFallbackReason &&
                    s.captureFallbackReason !== lastLoggedCaptureFallback
                ) {
                    lastLoggedCaptureFallback = s.captureFallbackReason;
                    p2pTelemetry.emit(
                        {
                            event: "capture_fallback",
                            role: "streamer",
                            reason: s.captureFallbackReason,
                            encoder: s.resolvedEncoder ?? undefined,
                            zeroCopy: s.zeroCopy,
                        },
                        true,
                    );
                } else if (!s.captureFallbackReason) {
                    lastLoggedCaptureFallback = null;
                }
                if (s.audioError && s.audioError !== lastLoggedAudioError) {
                    lastLoggedAudioError = s.audioError;
                    p2pTelemetry.emit(
                        {
                            event: "audio_helper_error",
                            role: "streamer",
                            error: s.audioError,
                            ok: false,
                        },
                        true,
                    );
                } else if (!s.audioError) {
                    lastLoggedAudioError = null;
                }
                ensureWebRtcJoinDrain(gen);
                const pendingOffers = await nativeApi.drainPendingWebRtcJoins();
                if (
                    gen === pollGen &&
                    actionGen === broadcastActionGen &&
                    pendingOffers.length > 0
                ) {
                    const host = ensureWebRtcHost();
                    if (host) {
                        for (const offer of pendingOffers) {
                            void host.handleJoin(offer);
                        }
                    }
                }
            } else {
                lastNotifiedHostCodec = "hevc";
                lastLoggedCaptureFallback = null;
                lastLoggedAudioError = null;
                stopWebRtcJoinDrain();
                teardownWebRtcHost();
            }

            lastLoggedPollError = null;
            syncDiscordStores();
        } catch (err) {
            const msg = formatIpcError(err);
            if (msg !== lastLoggedPollError) {
                lastLoggedPollError = msg;
                logger.warn("Local status poll failed:", msg, err);
            }
        } finally {
            if (gen === pollGen) {
                // Local-only IPC poll (zero network requests); WebSocket pushes room stream changes.
                const delayMs = localStatus?.streaming ? 1500 : 2500;
                pollTimer = setTimeout(() => void pollLocalStatus(), delayMs);
            }
        }
    };

    void teardownPromise.then(() => {
        if (gen !== pollGen || !nativeApi || !settingsGetter) return;
        channelReadyGen = gen;
        maybeFulfillPendingAutoWatch();
        void pollLocalStatus();

        const cfg = settingsGetter();
        const api = nativeApi;
        const groupKey = resolveEffectiveGroupKey(cfg.groupKey, nextChannelId);
        const opts: PresenceRoomOptions = {
            signalingUrl: cfg.signalingUrl,
            groupKey,
            scopeId: nextChannelId,
        };
        channelPresenceClient = new RoomPresenceClient({
            connect: () => api.getPresenceSession(opts),
            decrypt: raw => api.decryptPresenceStreams({ groupKey, scopeId: nextChannelId }, raw),
            pollHttp: () => api.pollPresenceStreams(opts),
            httpFallbackIntervalMs: 2_500,
            onFallback: reason =>
                logger.warn("Channel presence WebSocket fell back to HTTP polling:", reason),
            onStreams: streams => handleChannelRemoteStreams(streams, nextChannelId, gen),
        });
        channelPresenceClient.start();
    });
}

function handleBeforeUnload() {
    teardownWebRtcHost();
    teardownAllWebRtcViewers();
    void p2pTelemetry.flush();
    if (nativeApi) {
        void nativeApi.stop().catch(() => {});
    }
}

export function startNativeBridge(
    native: P2PNativeApi | null,
    getSettings: () => P2PSettingsSnapshot,
) {
    nativeApi = native;
    settingsGetter = getSettings;

    p2pTelemetry.configure(
        native ? (opts, events) => native.sendTelemetry(opts, events) : null,
        () => getSignalingContextForChannel(localStatus?.channelId ?? currentVoiceChannelId),
    );

    if (!channelListenerAttached) {
        channelListenerAttached = true;
        SelectedChannelStore.addChangeListener(handleVoiceChannelChange);
        SelectedGuildStore?.addChangeListener?.(refreshGuildPresence);
        VoiceStateStore?.addChangeListener?.(scheduleGuildPresenceRefresh);
        FluxDispatcher.subscribe("CONNECTION_OPEN", handleDiscordStoreResync);
        window.addEventListener("beforeunload", handleBeforeUnload);
    }
    handleVoiceChannelChange();
    refreshGuildPresence();
}

export function stopNativeBridge() {
    pollGen++;
    if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
    }
    if (channelPresenceClient) {
        channelPresenceClient.close();
        channelPresenceClient = null;
    }
    teardownGuildPresence(false);
    pendingAutoWatch = null;
    activeTeardownPromise = Promise.resolve();
    stopWebRtcJoinDrain();
    lastLoggedCaptureFallback = null;
    lastLoggedAudioError = null;
    srtBlockedStreamers.clear();
    if (channelListenerAttached) {
        channelListenerAttached = false;
        SelectedChannelStore.removeChangeListener(handleVoiceChannelChange);
        SelectedGuildStore?.removeChangeListener?.(refreshGuildPresence);
        VoiceStateStore?.removeChangeListener?.(scheduleGuildPresenceRefresh);
        FluxDispatcher.unsubscribe("CONNECTION_OPEN", handleDiscordStoreResync);
        window.removeEventListener("beforeunload", handleBeforeUnload);
    }

    pendingFallbacks.clear();
    recentFallbacks.clear();
    recentlyEndedStreamers.clear();
    joiningStreams.clear();
    clearWatchedTracking();
    lastNotifiedHostCodec = "hevc";
    webrtcBridgeGen++;
    teardownWebRtcHost();
    teardownAllWebRtcViewers();
    void p2pTelemetry.flush().finally(() => {
        p2pTelemetry.configure(null, null);
    });

    const apiToStop = nativeApi;
    nativeApi = null;
    settingsGetter = null;

    localStatus = null;
    remoteStreams = [];
    guildRemoteStreams = [];
    localSourceIcon = undefined;
    currentVoiceChannelId = null;
    lastSyncFingerprint = "__reset__";
    lastStageFingerprint = "__reset__";
    lastDispatchedThumb.clear();
    syncDiscordStores();
    callInstances.clear();

    if (apiToStop) {
        void apiToStop.stop().catch(() => {});
    }
}

async function startP2PBroadcast(params: {
    targetChannelId: string;
    isSwitching: boolean;
    cfgFallback: P2PSettingsSnapshot;
    source: CaptureSource;
    fps: number;
    encoder: VideoEncoderKind;
    quality: StreamQualityPreset;
    resolution: StreamResolutionPreset;
    latencyMode: StreamLatencyMode;
    shareAudio: boolean;
    captureCursor: boolean;
}) {
    const {
        targetChannelId,
        isSwitching,
        cfgFallback,
        source,
        fps,
        encoder,
        quality,
        resolution,
        latencyMode,
        shareAudio,
        captureCursor,
    } = params;
    const currentUser = UserStore.getCurrentUser();
    if (!nativeApi || broadcastBusy || !currentUser) return;
    if (currentVoiceChannelId !== targetChannelId) {
        showToast({
            text: "Voice channel changed before starting P2P stream.",
            variant: "default",
            position: "bottom",
            duration: 3000,
        });
        return;
    }
    const latestCfg = settingsGetter?.() ?? cfgFallback;
    broadcastBusy = true;
    const actionGen = ++broadcastActionGen;
    logger.info("Starting P2P stream:", {
        channelId: targetChannelId,
        sourceKind: source.kind,
        sourceName: source.name,
        sourceId: source.id,
        displayIndex: source.displayIndex,
        windowHwnd: source.windowHwnd,
        fps,
        encoder,
        quality,
        resolution,
        latencyMode,
        shareAudio,
        captureCursor,
        audioBitrateKbps: latestCfg.audioBitrateKbps,
        signalingUrl: latestCfg.signalingUrl,
    });
    try {
        if (!localStatus?.ffmpegReady) {
            showToast({
                text: "Setting up P2P engine (downloading FFmpeg on first use)...",
                variant: "default",
                position: "bottom",
                duration: 4000,
            });
        } else if (!latestCfg.ffmpegPath && localStatus.ffmpegNeedsUpgrade) {
            showToast({
                text: "Updating P2P engine (downloading FFmpeg for window B-frames)...",
                variant: "default",
                position: "bottom",
                duration: 4500,
            });
        }
        lastNotifiedHostCodec = "hevc";
        webrtcBridgeGen++;
        if (localStatus?.streaming) {
            teardownWebRtcHost("source_switched");
        }
        localSourceIcon = source.appIconDataUrl ?? undefined;
        const targetGuildId = getChannelGuildId(targetChannelId);
        const hasCustomKey = latestCfg.groupKey.trim().length >= 12;
        const mirrorGuildId =
            targetGuildId &&
            (hasCustomKey ||
                isPublicGuildChannelForAutoPresence(targetChannelId, targetGuildId))
                ? targetGuildId
                : undefined;
        const startStatus = await nativeApi.startStreaming({
            signalingUrl: latestCfg.signalingUrl,
            groupKey: resolveEffectiveGroupKey(latestCfg.groupKey, targetChannelId),
            channelId: targetChannelId,
            guildId: mirrorGuildId,
            guildGroupKey: mirrorGuildId
                ? resolveEffectiveGuildGroupKey(latestCfg.groupKey, mirrorGuildId)
                : undefined,
            streamerId: currentUser.id,
            streamerName: currentUser.globalName || currentUser.username,
            sourceKind: source.kind,
            sourceName: source.name,
            sourceId: source.id,
            thumbnailDataUrl: source.thumbnailDataUrl,
            monitorIndex: source.displayIndex,
            monitorBounds: source.bounds,
            windowHwnd: source.windowHwnd,
            fps,
            encoder,
            encoderGpu: detectLocalGpuName() ?? undefined,
            quality,
            resolution,
            sourceWidth: source.bounds?.width ?? source.width,
            sourceHeight: source.bounds?.height ?? source.height,
            latencyMode,
            enableAudio: shareAudio,
            captureCursor,
            audioBitrateKbps: latestCfg.audioBitrateKbps,
            ffmpegPath: latestCfg.ffmpegPath || undefined,
        });

        if (currentVoiceChannelId !== targetChannelId || !nativeApi || actionGen !== broadcastActionGen) {
            if (actionGen === broadcastActionGen) {
                void nativeApi?.stopStreaming().catch(() => {});
            }
            return;
        }

        teardownWebRtcHost();
        ensureWebRtcHost()?.setWindowMinimized(Boolean(startStatus.windowMinimized));

        try {
            await nativeApi.startPreview();
        } catch (prevErr) {
            logger.warn("Auto-preview failed (stream still live):", prevErr);
        }

        if (currentVoiceChannelId !== targetChannelId || !nativeApi || actionGen !== broadcastActionGen) {
            teardownWebRtcHost();
            if (actionGen === broadcastActionGen) {
                void nativeApi?.stopStreaming().catch(() => {});
            }
            return;
        }

        const postStartStatus = await nativeApi.getStatus();
        if (currentVoiceChannelId !== targetChannelId || !nativeApi || actionGen !== broadcastActionGen) {
            teardownWebRtcHost();
            if (actionGen === broadcastActionGen) {
                void nativeApi?.stopStreaming().catch(() => {});
            }
            return;
        }
        applyLocalStatusFromEngine(postStartStatus);
        ensureWebRtcHost()?.setWindowMinimized(Boolean(postStartStatus.windowMinimized));
        lastNotifiedHostCodec = postStartStatus.videoCodec ?? "hevc";
        lastLoggedEngineError = null;
        syncDiscordStores();

        p2pTelemetry.emit(
            {
                event: "stream_started",
                role: "streamer",
                encoder: postStartStatus.resolvedEncoder ?? encoder,
                sourceKind: source.kind,
                fps,
                quality,
                latencyMode,
                hasIpv6: postStartStatus.streamMeta?.hasIpv6 ?? Boolean(postStartStatus.ipv6),
                hasAudio: Boolean(postStartStatus.streamMeta?.hasAudio),
                zeroCopy: postStartStatus.zeroCopy,
                reason: postStartStatus.captureBackend ?? undefined,
                ok: true,
            },
            true,
        );

        logger.info("P2P stream live:", {
            streamId: postStartStatus.streamId,
            hasIpv6: Boolean(postStartStatus.ipv6),
        });
        showToast({
            text: `${isSwitching ? "Switched P2P stream" : "Live via P2P H.265"}: ${postStartStatus.streamMeta?.sourceName ?? source.name}`,
            variant: "success",
            position: "bottom",
            duration: 3000,
        });
    } catch (err) {
        const msg = formatIpcError(err);
        logger.error("startStreaming failed:", msg, err);
        if (isSwitching && localStatus) {
            localStatus = {
                ...localStatus,
                streaming: false,
                previewActive: false,
                previewUrl: null,
                previewToken: null,
            };
            syncDiscordStores();
        }
        p2pTelemetry.emit(
            {
                event: "stream_start_failed",
                role: "streamer",
                encoder,
                sourceKind: source.kind,
                error: msg,
                ok: false,
            },
            true,
        );
        showToast({
            text: msg,
            variant: "critical",
            position: "bottom",
            duration: 6000,
        });
    } finally {
        broadcastBusy = false;
        maybeFulfillPendingAutoWatch();
    }
}

function openP2PSourcePicker(channel: Channel, isSwitching = false) {
    if (!nativeApi || !settingsGetter || broadcastBusy) return;
    const cfg = settingsGetter();
    const currentUser = UserStore.getCurrentUser();
    if (!currentUser) return;

    const targetChannelId = channel.id;
    const hasCustomKey = cfg.groupKey.trim().length >= 12;
    openModal(modalProps => (
        <ShareModal
            {...modalProps}
            isSwitching={isSwitching}
            loadSources={async () => {
                if (!nativeApi) {
                    throw new Error("P2P engine is not active.");
                }
                try {
                    return await nativeApi.getCaptureSources();
                } catch (err) {
                    const msg = formatIpcError(err);
                    logger.error("Failed to enumerate capture sources:", msg, err);
                    throw new Error(msg);
                }
            }}
            loadCapabilities={async () => {
                if (!nativeApi) {
                    throw new Error("P2P engine is not active.");
                }
                return nativeApi.getHardwareCapabilities(cfg.ffmpegPath || undefined);
            }}
            onCopyGroupKey={
                hasCustomKey
                    ? () => {
                          const latestKey =
                              settingsGetter?.().groupKey?.trim() || cfg.groupKey.trim();
                          if (!latestKey) return;
                          void (navigator.clipboard?.writeText(latestKey) ?? Promise.reject())
                              .then(() => {
                                  showToast({
                                      text: "Copied Shared Group Key to clipboard.",
                                      variant: "success",
                                      position: "bottom",
                                      duration: 2500,
                                  });
                              })
                              .catch(() => {
                                  showToast({
                                      text: "Could not access clipboard. Copy the key from P2PStream settings.",
                                      variant: "critical",
                                      position: "bottom",
                                      duration: 3500,
                                  });
                              });
                      }
                    : undefined
            }
            defaultFps={cfg.defaultFps}
            defaultEncoder={cfg.encoder}
            defaultQuality={cfg.defaultQuality}
            defaultResolution={cfg.defaultResolution}
            defaultLatencyMode={cfg.defaultLatencyMode}
            defaultShareAudio={cfg.defaultShareAudio}
            defaultCaptureCursor={cfg.defaultCaptureCursor}
            audioBitrateKbps={cfg.audioBitrateKbps}
            onConfirm={(
                source,
                fps,
                encoder,
                quality,
                resolution,
                latencyMode,
                shareAudio,
                captureCursor,
            ) =>
                startP2PBroadcast({
                    targetChannelId,
                    isSwitching,
                    cfgFallback: cfg,
                    source,
                    fps,
                    encoder,
                    quality,
                    resolution,
                    latencyMode,
                    shareAudio,
                    captureCursor,
                })
            }
        />
    ));
}

export function openChangeSourcePicker() {
    if (!currentVoiceChannelId) return;
    const ch = ChannelStore.getChannel(currentVoiceChannelId);
    if (ch) {
        openP2PSourcePicker(ch, true);
    }
}

export function openShareMethodModal(
    channel: Channel | undefined,
    discordDisabled: boolean,
    discordReason: string,
    onChooseDiscord: () => void,
) {
    if (!channel) {
        if (!discordDisabled) onChooseDiscord();
        return;
    }
    const cfg = settingsGetter?.();
    if (!nativeApi || cfg?.shareMode === "discord") {
        if (!discordDisabled) onChooseDiscord();
        return;
    }
    if (localStatus?.streaming && localStatus.channelId === channel.id) {
        openP2PSourcePicker(channel, true);
        return;
    }
    if (cfg?.shareMode === "always_p2p") {
        openP2PSourcePicker(channel);
        return;
    }

    openModal(modalProps => (
        <ShareMethodModal
            {...modalProps}
            channelName={channel.name || "Voice Channel"}
            discordDisabled={discordDisabled}
            discordReason={discordReason}
            onChooseP2P={() => openP2PSourcePicker(channel)}
            onChooseDiscord={onChooseDiscord}
        />
    ));
}

export function onNativeWatchStream(stream: {
    guildId?: string | null;
    channelId: string;
    ownerId: string;
}): boolean {
    if (!stream || !nativeApi) return false;
    const streamKey = encodeStreamKey(stream.guildId, stream.channelId, stream.ownerId);
    if (!managedStreamKeys.has(streamKey)) return false;

    const currentUser = UserStore.getCurrentUser();
    if (currentUser && stream.ownerId === currentUser.id) {
        void openOwnStreamPreview();
        return true;
    }

    const activeVoiceId = SelectedChannelStore.getVoiceChannelId() ?? currentVoiceChannelId;
    const guildTarget = guildRemoteStreams.find(
        r => r.streamerId === stream.ownerId && r.meta.channelId === stream.channelId,
    );
    if (activeVoiceId === stream.channelId) {
        const target = remoteStreams.find(r => r.streamerId === stream.ownerId) ?? guildTarget;
        if (channelReadyGen === pollGen && target && !joiningStreams.has(target.streamId)) {
            void watchRemoteStream(target);
        } else {
            pendingAutoWatch = {
                channelId: stream.channelId,
                streamerId: stream.ownerId,
                streamId: target?.streamId,
                expiresAt: Date.now() + 15_000,
            };
        }
        return true;
    }

    const ch = ChannelStore.getChannel(stream.channelId);
    if (
        ch &&
        ch.guild_id &&
        PermissionStore?.can &&
        PermissionsBits?.CONNECT &&
        !PermissionStore.can(PermissionsBits.CONNECT, ch)
    ) {
        showToast({
            text: "You do not have permission to connect to that voice channel.",
            variant: "critical",
            position: "bottom",
            duration: 3500,
        });
        return true;
    }
    pendingAutoWatch = {
        channelId: stream.channelId,
        streamerId: stream.ownerId,
        streamId: guildTarget?.streamId,
        expiresAt: Date.now() + 15_000,
    };
    VoiceActions.selectVoiceChannel?.(stream.channelId);
    ChannelRouter.transitionToChannel?.(stream.channelId);
    return true;
}

export function onNativeStopStream(streamKey: string, canShowFeedback?: boolean): boolean {
    if (typeof streamKey !== "string" || !managedStreamKeys.has(streamKey)) return false;

    const currentUser = UserStore.getCurrentUser();
    const isOwnStream = Boolean(
        currentUser && localStatus?.streaming && streamKey.endsWith(`:${currentUser.id}`),
    );
    // Only swallow automated internal stopStream(key, false) calls for our own outgoing broadcast.
    // Remote watched P2P streams must still close when Discord switches to a native stream (allowMultiple: false).
    if (isOwnStream && canShowFeedback === false) return true;

    if (isOwnStream && nativeApi) {
        const actionGen = ++broadcastActionGen;
        webrtcBridgeGen++;
        lastNotifiedHostCodec = "hevc";
        localSourceIcon = undefined;
        teardownWebRtcHost();
        if (localStatus) {
            localStatus = {
                ...localStatus,
                streaming: false,
                previewActive: false,
                previewUrl: null,
                previewToken: null,
            };
        }
        syncDiscordStores();
        p2pTelemetry.emit({ event: "stream_stopped", role: "streamer", reason: "user_stopped", ok: true }, true);
        void nativeApi
            .stopStreaming()
            .then(s => {
                if (!nativeApi || actionGen !== broadcastActionGen) return;
                applyLocalStatusFromEngine(s);
                syncDiscordStores();
            })
            .catch(err => logger.warn("stopStreaming failed:", err));
        return true;
    }

    return stopWatchedByStreamKey(streamKey);
}

export function onNativeCloseStream(streamKey: string, canShowFeedback?: boolean): boolean {
    if (typeof streamKey !== "string" || !managedStreamKeys.has(streamKey)) return false;
    // Ignore Discord's automated internal closeStream(key, false) calls (e.g., VOICE_STATE_UPDATES 3-min timer).
    if (canShowFeedback === false) return true;

    const currentUser = UserStore.getCurrentUser();
    const isOwnStream = Boolean(
        currentUser && localStatus?.streaming && streamKey.endsWith(`:${currentUser.id}`),
    );

    if (isOwnStream && nativeApi) {
        void hideOwnStreamPreview();
        return true;
    }

    return stopWatchedByStreamKey(streamKey);
}

function stopWatchedByStreamKey(streamKey: string): boolean {
    const meta = managedKeyMeta.get(streamKey);
    const watchedSrt = (localStatus?.watched ?? []).find(
        w =>
            (meta?.streamId && w.streamId === meta.streamId) ||
            streamKey.endsWith(`:${w.streamerId}`),
    );
    if (watchedSrt && nativeApi) {
        void stopWatchingRemoteStream(watchedSrt.streamId);
        return true;
    }

    if (meta?.streamId && webrtcViewers.has(meta.streamId)) {
        void stopWatchingRemoteStream(meta.streamId);
        return true;
    }
    for (const entry of webrtcViewers.values()) {
        if (streamKey.endsWith(`:${entry.streamerId}`)) {
            void stopWatchingRemoteStream(entry.streamId);
            return true;
        }
    }
    return true;
}

export function onNativeFetchPreview(
    guildId: string | null | undefined,
    channelId: string,
    ownerId: string,
): boolean {
    const streamKey = encodeStreamKey(guildId, channelId, ownerId);
    if (!managedStreamKeys.has(streamKey)) return false;

    const meta = managedKeyMeta.get(streamKey);
    if (meta?.thumbnailDataUrl) {
        lastDispatchedThumb.delete(streamKey);
        dispatchPreviewThumbnail(streamKey, meta.thumbnailDataUrl);
    }
    return true;
}
