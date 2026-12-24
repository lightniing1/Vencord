/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { ScreenshareIcon } from "@components/Icons";
import { Text } from "@components/Text";
import { Logger } from "@utils/Logger";
import { GuildMemberStore, MediaEngineStore, React, useEffect, useRef, UserStore, useState, useStateFromStores } from "@webpack/common";

import {
    getDiscordStreamAudioState,
    P2PAudioPlayer,
    setDiscordStreamVolume,
    toggleDiscordStreamMute,
} from "../audioPlayer";
import { readLocalFrameBridge } from "../frameBridgeReader";
import { FramePacer } from "../framePacer";
import {
    type ActiveStreamInfo,
    DEFAULT_H264_CODEC,
    DEFAULT_HEVC_CODEC,
    FRAME_FLAG_AUDIO,
    FRAME_FLAG_H264,
    FRAME_FLAG_KEYFRAME,
    isValidVideoCodec,
    QUALITY_LABELS,
    QUALITY_MAXRATE_KBPS,
    type StreamMeta,
    type StreamQualityPreset,
    type TransportTier,
} from "../protocol";
import { p2pTelemetry } from "../telemetry";
import {
    type ActiveScalerPass,
    detectLocalGpuName,
    formatActiveScalerPass,
    SharpVideoRenderer,
    type VideoScaleMode,
    type VideoScalerMode,
} from "../videoRenderer";
import type { WebRtcMetaSnapshot, WebRtcStreamViewer } from "../webrtcTransport";

const logger = new Logger("P2PStream:Stage");

export interface StageTileDescriptor {
    id: string;
    streamKey: string;
    guildId?: string | null;
    playerUrl?: string;
    playerToken?: string;
    webrtcViewer?: WebRtcStreamViewer;
    tier: TransportTier;
    meta: StreamMeta;
    isPreview: boolean;
    onFirstFrameTimeout?: () => void;
    onHevcDecodeFailed?: () => void;
}

export interface P2PStageSnapshot {
    tiles: StageTileDescriptor[];
    unwatchedRemotes: ActiveStreamInfo[];
    guildId?: string | null;
    videoScalerMode?: VideoScalerMode;
    pausePreviewWhenUnfocused?: boolean;
}

export interface P2PStageGridProps {
    channelId: string;
    getSnapshot: (channelId: string) => P2PStageSnapshot;
    subscribe: (listener: () => void) => () => void;
    onCloseTile: (tile: StageTileDescriptor) => void;
    onChangeSource?: () => void;
    onWatchRemote: (stream: ActiveStreamInfo) => Promise<void>;
    onThumbnail: (tile: StageTileDescriptor, jpegDataUrl: string) => void;
}

const MAX_DECODER_RECOVERIES = 5;
const HEALTHY_FRAMES_TO_RESET_RECOVERIES = 30;
const DECODE_QUEUE_DROP_THRESHOLD = 12;
const TIER1_FIRST_FRAME_TIMEOUT_MS = 3_000;
const EARLY_HEALTH_TELEMETRY_MS = 12_000;
const HEALTH_TELEMETRY_INTERVAL_MS = 60_000;
const THUMB_INTERVAL_MS = 8_000;
const THUMB_W = 240;
const THUMB_H = 135;
const PREVIEW_UNFOCUSED_PAUSE_DELAY_MS = 400;

/** Process-local memory so H.264 HW->SW fallback isn't retried needlessly on subsequent tiles. */
let cachedH264HwFailed = false;

interface LiveStreamStats {
    width: number;
    height: number;
    fps: number;
    videoKbps: number;
    audioKbps: number;
    codec: string;
    hwAccelMode: "HW Preferred" | "SW Fallback";
    decodeDrops: number;
    decodeQueueSize: number;
    recoveries: number;
    scalerPass: ActiveScalerPass;
}

function formatBitrateKbps(kbps: number): string {
    if (kbps <= 0) return "0 kbps";
    if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)} Mbps`;
    return `${Math.round(kbps)} kbps`;
}

function formatTransportStat(tier: TransportTier): string {
    return tier === "preview"
        ? "Local Preview"
        : tier === "tier1_ipv6_srt"
          ? "Direct P2P (SRT)"
          : tier === "tier3_ice_turn"
            ? "TURN Relay"
            : "WebRTC P2P";
}

function formatTierLabel(tier: TransportTier, state?: string): string {
    return tier === "preview"
        ? "PREVIEW"
        : state === "reconnecting"
          ? "Reconnecting"
          : tier === "tier1_ipv6_srt"
            ? "Direct P2P"
            : tier === "tier3_ice_turn"
              ? "TURN"
              : state === "connecting"
                ? "WebRTC"
                : "P2P";
}

function tierClassName(tier: TransportTier): string {
    if (tier === "tier1_ipv6_srt") return "vc-p2p-tier-pill vc-p2p-tier-srt";
    if (tier === "tier3_ice_turn") return "vc-p2p-tier-pill vc-p2p-tier-turn";
    if (tier === "tier2_ice_p2p") return "vc-p2p-tier-pill vc-p2p-tier-p2p";
    return "vc-p2p-tier-pill";
}

function EyeIcon() {
    return (
        <svg width={13} height={13} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 5C6.5 5 2 9.4 1 12c1 2.6 5.5 7 11 7s10-4.4 11-7c-1-2.6-5.5-7-11-7zm0 11.5A4.5 4.5 0 1 1 12 7.5a4.5 4.5 0 0 1 0 9zm0-7a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z" />
        </svg>
    );
}

interface ViewerEntry {
    id: string;
    name: string;
    avatarUrl: string | null;
    isSelf: boolean;
}

function resolveViewerEntries(
    viewerIds: readonly string[],
    guildId: string | null | undefined,
    currentUserId: string | undefined
): ViewerEntry[] {
    return viewerIds.map(id => {
        const user = UserStore.getUser(id);
        const nick = guildId ? GuildMemberStore.getNick(guildId, id) : null;
        const name = nick || user?.globalName || user?.username || "Viewer";
        const avatarUrl =
            typeof user?.getAvatarURL === "function"
                ? user.getAvatarURL(guildId ?? undefined, 32)
                : null;
        return { id, name, avatarUrl, isSelf: Boolean(currentUserId && id === currentUserId) };
    });
}

function viewerEntriesEqual(a: ViewerEntry[], b: ViewerEntry[]): boolean {
    return (
        a.length === b.length &&
        a.every(
            (item, i) =>
                item.id === b[i].id &&
                item.name === b[i].name &&
                item.avatarUrl === b[i].avatarUrl &&
                item.isSelf === b[i].isSelf
        )
    );
}

function MinimizedWindowIcon() {
    return (
        <svg
            width={36}
            height={36}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.75}
            strokeLinecap="round"
            strokeLinejoin="round"
            className="vc-p2p-minimized-icon"
            aria-hidden="true"
        >
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <line x1="3" y1="9" x2="21" y2="9" />
            <line x1="8" y1="15" x2="16" y2="15" />
        </svg>
    );
}

function PausePreviewIcon() {
    return (
        <svg
            width={36}
            height={36}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.75}
            strokeLinecap="round"
            strokeLinejoin="round"
            className="vc-p2p-minimized-icon"
            aria-hidden="true"
        >
            <circle cx="12" cy="12" r="9" />
            <line x1="10" y1="9" x2="10" y2="15" />
            <line x1="14" y1="9" x2="14" y2="15" />
        </svg>
    );
}

function SpeakerIcon({ muted }: { muted: boolean }) {
    return (
        <svg width={16} height={16} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            {muted ? (
                <path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z" />
            ) : (
                <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z" />
            )}
        </svg>
    );
}

interface StreamTileProps {
    tile: StageTileDescriptor;
    focused: boolean;
    canToggleFocus: boolean;
    videoScalerMode: VideoScalerMode;
    pausePreviewWhenUnfocused: boolean;
    onToggleFocus: () => void;
    onChangeSource?: () => void;
    onClose: () => void;
    onThumbnail: (jpegDataUrl: string) => void;
}

function StreamTile({
    tile,
    focused,
    canToggleFocus,
    videoScalerMode,
    pausePreviewWhenUnfocused,
    onToggleFocus,
    onChangeSource,
    onClose,
    onThumbnail,
}: StreamTileProps) {
    const tileRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const onThumbRef = useRef(onThumbnail);
    onThumbRef.current = onThumbnail;
    const onTimeoutRef = useRef(tile.onFirstFrameTimeout);
    onTimeoutRef.current = tile.onFirstFrameTimeout;
    const windowMinimizedRef = useRef<boolean>(Boolean(tile.meta.windowMinimized));
    windowMinimizedRef.current = Boolean(tile.meta.windowMinimized);
    const scalerModeRef = useRef<VideoScalerMode>(videoScalerMode);
    scalerModeRef.current = videoScalerMode;
    const renderedBridgeKeyRef = useRef<string | null>(null);
    const emittedEarlyHealthBridgeRef = useRef<string | null>(null);
    const fatalErrorRef = useRef<{ key: string; message: string } | null>(null);

    const [heightP, setHeightP] = useState<number>(0);
    const [fps, setFps] = useState<number>(0);
    const [connected, setConnected] = useState<boolean>(false);
    const [slowFirstFrame, setSlowFirstFrame] = useState<boolean>(false);
    const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
    const [scaleMode, setScaleMode] = useState<VideoScaleMode>("fit");
    const scaleModeRef = useRef<VideoScaleMode>(scaleMode);
    scaleModeRef.current = scaleMode;
    const rendererRef = useRef<SharpVideoRenderer | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [showInfo, setShowInfo] = useState<boolean>(false);
    const showInfoRef = useRef<boolean>(false);
    showInfoRef.current = showInfo;
    const [streamStats, setStreamStats] = useState<LiveStreamStats | null>(null);
    const latestStatsRef = useRef<LiveStreamStats | null>(null);
    const [previewPaused, setPreviewPaused] = useState<boolean>(() =>
        Boolean(tile.isPreview && pausePreviewWhenUnfocused && (document.hidden || !document.hasFocus()))
    );
    const [rtcMeta, setRtcMeta] = useState<WebRtcMetaSnapshot | null>(() => tile.webrtcViewer?.snapshotMeta ?? null);
    const audioState = useStateFromStores(
        [MediaEngineStore],
        () => getDiscordStreamAudioState(tile.meta.streamerId),
        [tile.meta.streamerId],
        (a, b) => a.volume === b.volume && a.muted === b.muted && a.deaf === b.deaf
    );
    const viewerIds = tile.meta.viewerIds ?? [];
    const viewerIdsKey = viewerIds.join(",");
    const viewers = useStateFromStores(
        [UserStore, GuildMemberStore],
        () => resolveViewerEntries(viewerIds, tile.guildId, UserStore.getCurrentUser()?.id),
        [viewerIdsKey, tile.guildId],
        viewerEntriesEqual
    );

    useEffect(() => {
        rendererRef.current?.setScalerMode(videoScalerMode);
        rendererRef.current?.redraw(scaleMode);
        const nextPass: ActiveScalerPass =
            rendererRef.current?.activePass ??
            (tile.isPreview ? "preview" : videoScalerMode === "none" ? "lanczos" : videoScalerMode);
        if (latestStatsRef.current && latestStatsRef.current.scalerPass !== nextPass) {
            const updated = { ...latestStatsRef.current, scalerPass: nextPass };
            latestStatsRef.current = updated;
            if (showInfoRef.current) {
                setStreamStats(updated);
            }
        }
    }, [videoScalerMode, scaleMode, tile.isPreview]);

    useEffect(() => {
        const onFsChange = () => {
            setIsFullscreen(Boolean(tileRef.current && document.fullscreenElement === tileRef.current));
        };
        document.addEventListener("fullscreenchange", onFsChange);
        return () => document.removeEventListener("fullscreenchange", onFsChange);
    }, []);

    useEffect(() => {
        if (!tile.webrtcViewer) {
            setRtcMeta(null);
            return;
        }
        return tile.webrtcViewer.subscribeMeta(info => {
            setRtcMeta(info);
            if (info.state === "error" && info.error) {
                setError(info.error);
            }
        });
    }, [tile.webrtcViewer]);

    const effectiveCodec =
        rtcMeta?.activeCodec && isValidVideoCodec(rtcMeta.activeCodec)
            ? rtcMeta.activeCodec
            : isValidVideoCodec(tile.meta.codec)
              ? tile.meta.codec
              : DEFAULT_HEVC_CODEC;
    useEffect(() => {
        if (!tile.isPreview || !pausePreviewWhenUnfocused) {
            setPreviewPaused(false);
            return;
        }
        const doc = tileRef.current?.ownerDocument ?? document;
        const win = doc.defaultView ?? window;
        let blurTimer: ReturnType<typeof setTimeout> | null = null;
        const cancelBlurTimer = () => {
            if (blurTimer) {
                clearTimeout(blurTimer);
                blurTimer = null;
            }
        };
        const schedulePause = () => {
            if (blurTimer) return;
            blurTimer = setTimeout(() => {
                blurTimer = null;
                if (doc.hidden || !doc.hasFocus()) {
                    setPreviewPaused(true);
                }
            }, PREVIEW_UNFOCUSED_PAUSE_DELAY_MS);
        };
        const handleFocus = () => {
            cancelBlurTimer();
            if (!doc.hidden) {
                setPreviewPaused(false);
            }
        };
        const handleBlur = () => {
            schedulePause();
        };
        const handleVisibility = () => {
            if (doc.hidden) {
                // Pause immediately when hidden/minimized to avoid Chromium background timer throttling
                cancelBlurTimer();
                setPreviewPaused(true);
            } else if (doc.hasFocus()) {
                handleFocus();
            }
        };

        if (doc.hidden || !doc.hasFocus()) {
            setPreviewPaused(true);
        } else {
            setPreviewPaused(false);
        }

        win.addEventListener("blur", handleBlur);
        win.addEventListener("focus", handleFocus);
        doc.addEventListener("visibilitychange", handleVisibility);
        return () => {
            cancelBlurTimer();
            win.removeEventListener("blur", handleBlur);
            win.removeEventListener("focus", handleFocus);
            doc.removeEventListener("visibilitychange", handleVisibility);
        };
    }, [tile.isPreview, pausePreviewWhenUnfocused]);

    const isPreviewPaused = tile.isPreview && pausePreviewWhenUnfocused && previewPaused;
    const isWindowMinimized = Boolean(tile.meta.windowMinimized);
    const waitingForVideoFrames =
        !connected && !error && !isWindowMinimized && !isPreviewPaused && Boolean(tile.webrtcViewer && rtcMeta?.state === "connected");

    useEffect(() => {
        if (!waitingForVideoFrames) {
            setSlowFirstFrame(false);
            return;
        }
        const timer = setTimeout(() => setSlowFirstFrame(true), 5_000);
        return () => clearTimeout(timer);
    }, [waitingForVideoFrames]);
    const codecEffectKey = tile.webrtcViewer ? effectiveCodec : "http-auto";

    useEffect(() => {
        const bridgeKey = tile.playerUrl && tile.playerToken ? `${tile.playerUrl}|${tile.playerToken}` : null;
        const fatalKey = `${bridgeKey ?? "rtc"}|${effectiveCodec}`;
        if (isPreviewPaused) {
            setConnected(false);
            setFps(0);
            if (latestStatsRef.current) {
                const pausedStats: LiveStreamStats = {
                    ...latestStatsRef.current,
                    fps: 0,
                    videoKbps: 0,
                    audioKbps: 0,
                    decodeQueueSize: 0,
                };
                latestStatsRef.current = pausedStats;
                if (showInfoRef.current) {
                    setStreamStats(pausedStats);
                }
            }
            const canvas = canvasRef.current;
            if (canvas) {
                canvas.width = 0;
                canvas.height = 0;
            }
            if (fatalErrorRef.current?.key === fatalKey) {
                setError(fatalErrorRef.current.message);
            } else {
                setError(null);
            }
            return;
        }
        if (fatalErrorRef.current?.key === fatalKey) {
            setError(fatalErrorRef.current.message);
            setConnected(false);
            setFps(0);
            return;
        }
        if (fatalErrorRef.current && fatalErrorRef.current.key !== fatalKey) {
            fatalErrorRef.current = null;
        }
        const preError =
            tile.webrtcViewer?.snapshotMeta.state === "error"
                ? (tile.webrtcViewer.snapshotMeta.error ?? null)
                : null;
        setError(preError);
        setConnected(false);
        setHeightP(0);
        setFps(0);

        if (typeof VideoDecoder === "undefined") {
            const msg = "WebCodecs VideoDecoder is unavailable in this Discord build.";
            logger.error(msg);
            fatalErrorRef.current = { key: fatalKey, message: msg };
            p2pTelemetry.emit(
                {
                    event: "viewer_failed",
                    role: tile.isPreview ? "streamer" : "viewer",
                    tier: tile.webrtcViewer?.snapshotMeta.tier ?? tile.tier,
                    error: msg,
                    ok: false,
                },
                true
            );
            setError(msg);
            return;
        }

        let activeDecoderCodec = effectiveCodec;
        const hasBFrames = Boolean(tile.meta.hasBFrames);
        const alreadyRenderedThisBridge = Boolean(bridgeKey && renderedBridgeKeyRef.current === bridgeKey);
        const abort = new AbortController();
        let closed = false;
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        let unsubscribeRtcFrames: (() => void) | null = null;
        let unsubscribeRtcAudio: (() => void) | null = null;
        const pacer = new FramePacer<VideoFrame>({
            targetFps: tile.meta.fps,
            isPreview: tile.isPreview,
            hasBFrames,
        });
        let audioPlayer: P2PAudioPlayer | null = tile.isPreview
            ? null
            : new P2PAudioPlayer(tile.meta.streamerId, {
                  hasBFrames,
                  getVideoClock: () => pacer.getPlayoutClock(),
              });
        let framesThisSec = 0;
        let lastFpsTick = 0;
        let lastFrameAt = 0;
        let lastFpsVal = 0;
        let lastW = 0;
        let lastH = 0;
        let lastDimsStr = "";
        let renderer: SharpVideoRenderer | null = null;
        let rendererCanvas: HTMLCanvasElement | null = null;
        let recoveries = 0;
        let totalRecoveries = 0;
        let healthyFramesSinceRecovery = 0;
        let totalDecodeQueueDrops = 0;
        let peakDecodeQueueSize = 0;
        let lastQueueSize = 0;
        let videoBytesInInterval = 0;
        let audioBytesInInterval = 0;
        let lastStatsTick = performance.now();
        let smoothedVideoKbps = 0;
        let smoothedAudioKbps = 0;
        let h264ForceSoftware = cachedH264HwFailed;
        let liveSwitchPendingFirstFrame = false;
        let seenKeyframe = false;
        let loggedFirstFrame = false;
        let triggeredFallback = false;
        let requestedH264 = false;
        let lastThumbAt = 0;
        const decodeQueueDropThreshold = hasBFrames
            ? tile.meta.fps > 60
                ? 32
                : 24
            : tile.meta.fps > 60
              ? 20
              : DECODE_QUEUE_DROP_THRESHOLD;
        let decoder: VideoDecoder | null = null;
        let rafId: number | null = null;
        let thumbInFlight = false;
        let firstFrameTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
        let earlyHealthTimer: ReturnType<typeof setTimeout> | null = null;
        let h264SwitchTimer: ReturnType<typeof setTimeout> | null = null;
        let statsTimer: ReturnType<typeof setInterval> | null = null;
        let healthTimer: ReturnType<typeof setInterval> | null = null;

        const syncLatestStatsSnapshot = () => {
            const snap: LiveStreamStats = {
                width: lastW,
                height: lastH,
                fps: lastFpsVal,
                videoKbps: smoothedVideoKbps,
                audioKbps: smoothedAudioKbps,
                codec: activeDecoderCodec,
                hwAccelMode:
                    activeDecoderCodec.startsWith("avc1.") && h264ForceSoftware ? "SW Fallback" : "HW Preferred",
                decodeDrops: totalDecodeQueueDrops,
                decodeQueueSize: lastQueueSize,
                recoveries: totalRecoveries,
                scalerPass:
                    renderer?.activePass ??
                    (tile.isPreview ? "preview" : scalerModeRef.current === "none" ? "lanczos" : scalerModeRef.current),
            };
            latestStatsRef.current = snap;
            if (showInfoRef.current) {
                setStreamStats(snap);
            }
        };
        syncLatestStatsSnapshot();

        const thumbCanvas = document.createElement("canvas");
        thumbCanvas.width = THUMB_W;
        thumbCanvas.height = THUMB_H;
        const thumbCtx = thumbCanvas.getContext("2d", { alpha: false });

        const clearTimers = () => {
            if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
            if (firstFrameTimeoutTimer) {
                clearTimeout(firstFrameTimeoutTimer);
                firstFrameTimeoutTimer = null;
            }
            if (earlyHealthTimer) {
                clearTimeout(earlyHealthTimer);
                earlyHealthTimer = null;
            }
            if (h264SwitchTimer) {
                clearTimeout(h264SwitchTimer);
                h264SwitchTimer = null;
            }
            if (statsTimer) {
                clearInterval(statsTimer);
                statsTimer = null;
            }
            if (healthTimer) {
                clearInterval(healthTimer);
                healthTimer = null;
            }
        };

        const failFatal = (msg: string) => {
            if (closed) return;
            closed = true;
            if (tile.isPreview) {
                fatalErrorRef.current = { key: fatalKey, message: msg };
            }
            clearTimers();
            pacer.clear();
            renderer?.dispose();
            renderer = null;
            rendererRef.current = null;
            rendererCanvas = null;
            p2pTelemetry.emit(
                {
                    event: "viewer_failed",
                    role: tile.isPreview ? "streamer" : "viewer",
                    tier: tile.webrtcViewer?.snapshotMeta.tier ?? tile.tier,
                    error: msg,
                    ok: false,
                },
                true
            );
            setError(msg);
            abort.abort();
            void reader?.cancel().catch(() => {});
            unsubscribeRtcFrames?.();
            unsubscribeRtcFrames = null;
            unsubscribeRtcAudio?.();
            unsubscribeRtcAudio = null;
            audioPlayer?.close();
            audioPlayer = null;
            try {
                if (decoder && decoder.state !== "closed") decoder.close();
            } catch {
                // ignore
            }
            decoder = null;
            thumbCanvas.width = 0;
            thumbCanvas.height = 0;
        };

        const triggerEarlySrtFallback = () => {
            if (
                triggeredFallback ||
                closed ||
                loggedFirstFrame ||
                alreadyRenderedThisBridge ||
                tile.isPreview ||
                tile.tier !== "tier1_ipv6_srt" ||
                !onTimeoutRef.current
            ) {
                return false;
            }
            triggeredFallback = true;
            clearTimers();
            pacer.clear();
            logger.warn("Tier 1 SRT ended before first frame; switching to WebRTC DataChannel.");
            onTimeoutRef.current();
            return true;
        };

        // For Tier 1 SRT, automatically trigger silent fallback to WebRTC DC if no frame arrives in 3s
        // (never re-arm on a mid-stream decoder reconfiguration over an already-working HTTP bridge,
        // and defer while the host's shared application window is minimized).
        const scheduleFirstFrameTimeout = () => {
            firstFrameTimeoutTimer = setTimeout(() => {
                firstFrameTimeoutTimer = null;
                if (closed || loggedFirstFrame || triggeredFallback) return;
                if (windowMinimizedRef.current) {
                    scheduleFirstFrameTimeout();
                    return;
                }
                triggeredFallback = true;
                logger.warn("Tier 1 SRT produced no frames within 3s; switching to WebRTC DataChannel.");
                onTimeoutRef.current?.();
            }, TIER1_FIRST_FRAME_TIMEOUT_MS);
        };
        if (!tile.isPreview && tile.tier === "tier1_ipv6_srt" && !alreadyRenderedThisBridge && onTimeoutRef.current) {
            scheduleFirstFrameTimeout();
        }

        const emitStreamHealth = (flushNow: boolean) => {
            if (closed || !loggedFirstFrame) return;
            const liveMeta = tile.webrtcViewer?.snapshotMeta;
            p2pTelemetry.emit(
                {
                    event: "stream_health",
                    role: tile.isPreview ? "streamer" : "viewer",
                    tier: liveMeta?.tier ?? tile.tier,
                    codec: activeDecoderCodec.startsWith("avc1.") ? "h264" : "hevc",
                    resolution: lastDimsStr || undefined,
                    fps: lastFpsVal,
                    rttMs: liveMeta?.rttMs ?? undefined,
                    droppedFrames: tile.webrtcViewer?.droppedFramesCount,
                    decoderRecoveries: totalRecoveries,
                    decodeQueueDrops: totalDecodeQueueDrops,
                    decodeQueuePeak: peakDecodeQueueSize,
                },
                flushNow
            );
            peakDecodeQueueSize = 0;
        };

        const renderLoop = (rafNow: number) => {
            if (closed) return;
            rafId = requestAnimationFrame(renderLoop);

            const frame = pacer.popFrameForVsync(rafNow);
            if (!frame) return;

            try {
                const canvas = canvasRef.current;
                if (canvas) {
                    if (!renderer || rendererCanvas !== canvas) {
                        renderer?.dispose();
                        renderer = new SharpVideoRenderer(canvas, {
                            lightweight: tile.isPreview,
                            scalerMode: scalerModeRef.current,
                        });
                        rendererRef.current = renderer;
                        rendererCanvas = canvas;
                    }
                    renderer.draw(frame, scaleModeRef.current);

                    if (frame.displayHeight !== lastH || frame.displayWidth !== lastW) {
                        lastW = frame.displayWidth;
                        lastH = frame.displayHeight;
                        lastDimsStr = `${frame.displayWidth}x${frame.displayHeight}`;
                        setHeightP(frame.displayHeight);
                    }
                    if (!loggedFirstFrame) {
                        loggedFirstFrame = true;
                        if (bridgeKey) {
                            renderedBridgeKeyRef.current = bridgeKey;
                        }
                        if (firstFrameTimeoutTimer) {
                            clearTimeout(firstFrameTimeoutTimer);
                            firstFrameTimeoutTimer = null;
                        }
                        if (!earlyHealthTimer && (!bridgeKey || emittedEarlyHealthBridgeRef.current !== bridgeKey)) {
                            earlyHealthTimer = setTimeout(() => {
                                earlyHealthTimer = null;
                                if (bridgeKey) {
                                    emittedEarlyHealthBridgeRef.current = bridgeKey;
                                }
                                emitStreamHealth(true);
                            }, EARLY_HEALTH_TELEMETRY_MS);
                        }
                        lastFpsTick = rafNow;
                        setConnected(true);
                        const codecLabel = activeDecoderCodec.startsWith("avc1.") ? "H.264" : "H.265";
                        logger.info(`First ${codecLabel} frame rendered (${frame.displayWidth}x${frame.displayHeight})`);
                    }

                    const nowMs = Date.now();
                    if (thumbCtx && !thumbInFlight && nowMs - lastThumbAt >= THUMB_INTERVAL_MS) {
                        lastThumbAt = nowMs;
                        thumbCtx.drawImage(frame, 0, 0, THUMB_W, THUMB_H);
                        thumbInFlight = true;
                        thumbCanvas.toBlob(
                            blob => {
                                if (!blob || closed) {
                                    thumbInFlight = false;
                                    return;
                                }
                                const fr = new FileReader();
                                fr.onloadend = () => {
                                    thumbInFlight = false;
                                    if (closed || typeof fr.result !== "string") return;
                                    if (fr.result.startsWith("data:image/jpeg;base64,")) {
                                        onThumbRef.current(fr.result);
                                    }
                                };
                                fr.onerror = () => {
                                    thumbInFlight = false;
                                };
                                fr.readAsDataURL(blob);
                            },
                            "image/jpeg",
                            0.65
                        );
                    }
                }

                lastFrameAt = rafNow;
                framesThisSec++;
                if (lastFpsTick === 0) lastFpsTick = rafNow;
                const elapsed = rafNow - lastFpsTick;
                if (elapsed >= 1000) {
                    const measured = Math.round((framesThisSec * 1000) / elapsed);
                    const cap = Math.max(tile.meta.fps || 60, 60) + 2;
                    lastFpsVal = Math.min(measured, cap);
                    setFps(lastFpsVal);
                    framesThisSec = 0;
                    lastFpsTick = rafNow;
                }
            } finally {
                frame.close();
            }
        };

        const handleHevcFailure = (reason: string): boolean => {
            if (closed || !activeDecoderCodec.startsWith("hev1.") || loggedFirstFrame) return false;
            tile.onHevcDecodeFailed?.();
            if (tile.isPreview) {
                failFatal("Local H.265 preview is unsupported by this Discord build — your stream is still live for viewers.");
                return true;
            }
            if (tile.tier === "tier1_ipv6_srt" && onTimeoutRef.current) {
                if (!triggeredFallback) {
                    triggeredFallback = true;
                    clearTimers();
                    pacer.clear();
                    p2pTelemetry.emit(
                        {
                            event: "viewer_fallback",
                            role: "viewer",
                            fromTier: "tier1_ipv6_srt",
                            toTier: "tier2_ice_p2p",
                            reason: "hevc_decode_failed_srt",
                        },
                        true
                    );
                    onTimeoutRef.current();
                }
                return true;
            }
            if (tile.webrtcViewer && !requestedH264) {
                pacer.clear();
                seenKeyframe = false;
                if (tile.webrtcViewer.requestH264Fallback()) {
                    requestedH264 = true;
                    if (!h264SwitchTimer) {
                        h264SwitchTimer = setTimeout(() => {
                            h264SwitchTimer = null;
                            failFatal(reason);
                        }, 6_000);
                    }
                    return true;
                }
            }
            return false;
        };

        const tryH264SoftwareFallback = (reason: string): boolean => {
            if (closed || !activeDecoderCodec.startsWith("avc1.") || h264ForceSoftware) {
                return false;
            }
            h264ForceSoftware = true;
            cachedH264HwFailed = true;
            logger.warn("H.264 hardware decoder failed, falling back to software decoding:", reason);
            pacer.clear();
            seenKeyframe = false;
            recoveries = 0;
            healthyFramesSinceRecovery = 0;
            try {
                if (decoder && decoder.state !== "closed") decoder.close();
            } catch {
                // ignore
            }
            decoder = createDecoder();
            syncLatestStatsSnapshot();
            return decoder !== null;
        };

        const handleDecoderError = (decRef: VideoDecoder | null, detail: string) => {
            pacer.clear();
            seenKeyframe = false;
            healthyFramesSinceRecovery = 0;
            try {
                if (decRef && decRef.state !== "closed") decRef.close();
            } catch {
                // ignore
            }
            if (requestedH264 || closed) return;
            if (
                activeDecoderCodec.startsWith("avc1.") &&
                (liveSwitchPendingFirstFrame || !loggedFirstFrame || recoveries >= 2)
            ) {
                if (tryH264SoftwareFallback(detail)) return;
                if (closed) return;
            }
            if (recoveries < MAX_DECODER_RECOVERIES) {
                recoveries++;
                totalRecoveries++;
                decoder = createDecoder();
            } else {
                const errMsg = `Decoder error: ${detail}`;
                if (!handleHevcFailure(errMsg)) {
                    failFatal(errMsg);
                }
            }
        };

        const createDecoder = (): VideoDecoder | null => {
            if (closed) return null;
            let dec: VideoDecoder | null = null;
            try {
                dec = new VideoDecoder({
                    output(frame) {
                        if (closed || decoder !== dec) {
                            frame.close();
                            return;
                        }
                        liveSwitchPendingFirstFrame = false;
                        if (firstFrameTimeoutTimer) {
                            clearTimeout(firstFrameTimeoutTimer);
                            firstFrameTimeoutTimer = null;
                        }
                        healthyFramesSinceRecovery++;
                        if (recoveries > 0 && healthyFramesSinceRecovery >= HEALTHY_FRAMES_TO_RESET_RECOVERIES) {
                            recoveries = 0;
                        }
                        const { hidden } = document;
                        const now = performance.now();
                        if (hidden) {
                            lastFrameAt = now;
                        }
                        try {
                            pacer.enqueue(frame, now, hidden);
                        } catch {
                            try {
                                frame.close();
                            } catch {
                                // ignore
                            }
                        }
                    },
                    error(err) {
                        if (closed || decoder !== dec) return;
                        logger.warn("VideoDecoder error:", err);
                        handleDecoderError(dec, err.message);
                    },
                });
                dec.configure({
                    codec: activeDecoderCodec,
                    hardwareAcceleration:
                        activeDecoderCodec.startsWith("avc1.") && h264ForceSoftware
                            ? "no-preference"
                            : "prefer-hardware",
                    optimizeForLatency: !hasBFrames,
                });
                return dec;
            } catch (err) {
                try {
                    if (dec && dec.state !== "closed") dec.close();
                } catch {
                    // ignore
                }
                const msg = `Failed to configure video decoder: ${err instanceof Error ? err.message : String(err)}`;
                if (tryH264SoftwareFallback(msg)) {
                    return decoder;
                }
                logger.error(msg, err);
                if (!handleHevcFailure(msg)) {
                    failFatal(msg);
                }
                return null;
            }
        };

        decoder = createDecoder();
        if (!decoder) {
            if (closed || !requestedH264) {
                clearTimers();
                pacer.clear();
                abort.abort();
                audioPlayer?.close();
                audioPlayer = null;
                thumbCanvas.width = 0;
                thumbCanvas.height = 0;
                return;
            }
        }
        rafId = requestAnimationFrame(renderLoop);

        const feedEncodedFrame = (payload: Uint8Array, isKey: boolean, timestampUs: number) => {
            if (closed || requestedH264) return;
            videoBytesInInterval += payload.byteLength;
            if (!seenKeyframe) {
                if (!isKey) return;
                seenKeyframe = true;
            }
            if (!decoder || decoder.state !== "configured") {
                seenKeyframe = false;
                return;
            }
            const qSize = decoder.decodeQueueSize;
            lastQueueSize = qSize;
            if (qSize > peakDecodeQueueSize) {
                peakDecodeQueueSize = qSize;
            }
            if (!isKey && qSize > decodeQueueDropThreshold) {
                totalDecodeQueueDrops++;
                seenKeyframe = false;
                return;
            }
            try {
                decoder.decode(
                    new EncodedVideoChunk({
                        type: isKey ? "key" : "delta",
                        timestamp: timestampUs,
                        data: payload,
                    })
                );
            } catch (decErr) {
                logger.warn("Synchronous VideoDecoder.decode error:", decErr);
                const errDetail = decErr instanceof Error ? decErr.message : String(decErr);
                handleDecoderError(decoder, errDetail);
            }
        };

        statsTimer = setInterval(() => {
            if (closed) return;
            const now = performance.now();
            if (lastFrameAt > 0 && now - lastFrameAt > 2000) {
                framesThisSec = 0;
                lastFpsTick = 0;
                lastFpsVal = 0;
                setFps(0);
            }
            const elapsedSec = Math.max(0.25, (now - lastStatsTick) / 1000);
            const rawVideoKbps = (videoBytesInInterval * 8) / (elapsedSec * 1000);
            const rawAudioKbps = (audioBytesInInterval * 8) / (elapsedSec * 1000);
            videoBytesInInterval = 0;
            audioBytesInInterval = 0;
            lastStatsTick = now;

            smoothedVideoKbps =
                rawVideoKbps <= 0
                    ? 0
                    : smoothedVideoKbps <= 0
                      ? Math.round(rawVideoKbps)
                      : Math.round(smoothedVideoKbps * 0.55 + rawVideoKbps * 0.45);
            smoothedAudioKbps =
                rawAudioKbps <= 0
                    ? 0
                    : smoothedAudioKbps <= 0
                      ? Math.round(rawAudioKbps)
                      : Math.round(smoothedAudioKbps * 0.55 + rawAudioKbps * 0.45);
            if (decoder && decoder.state === "configured") {
                lastQueueSize = decoder.decodeQueueSize;
            }
            syncLatestStatsSnapshot();
        }, 1000);

        healthTimer = setInterval(() => {
            emitStreamHealth(false);
        }, HEALTH_TELEMETRY_INTERVAL_MS);

        if (tile.webrtcViewer) {
            unsubscribeRtcFrames = tile.webrtcViewer.subscribeFrames(feedEncodedFrame);
            if (!tile.isPreview && audioPlayer && tile.webrtcViewer.subscribeAudio) {
                unsubscribeRtcAudio = tile.webrtcViewer.subscribeAudio((payload, tsUs) => {
                    audioBytesInInterval += payload.byteLength;
                    audioPlayer?.feedOpusPacket(payload, tsUs);
                });
            }
        } else if (tile.playerUrl && tile.playerToken) {
            const url = tile.playerUrl;
            const token = tile.playerToken;
            (async () => {
                try {
                    const reachedEof = await readLocalFrameBridge(
                        url,
                        token,
                        abort.signal,
                        () => !closed,
                        ({ flags, timestampUs, payload }) => {
                            if ((flags & FRAME_FLAG_AUDIO) !== 0) {
                                audioBytesInInterval += payload.byteLength;
                                if (!tile.isPreview && audioPlayer) {
                                    audioPlayer.feedOpusPacket(payload.slice(), timestampUs);
                                }
                                return;
                            }
                            const pktCodec = (flags & FRAME_FLAG_H264) !== 0 ? DEFAULT_H264_CODEC : DEFAULT_HEVC_CODEC;
                            if (pktCodec !== activeDecoderCodec) {
                                if (pktCodec === DEFAULT_H264_CODEC) {
                                    logger.info("Detected live H.264 switch on HTTP stream bridge; reconfiguring VideoDecoder.");
                                    activeDecoderCodec = DEFAULT_H264_CODEC;
                                    liveSwitchPendingFirstFrame = true;
                                    pacer.clear();
                                    seenKeyframe = false;
                                    recoveries = 0;
                                    healthyFramesSinceRecovery = 0;
                                    try {
                                        if (decoder && decoder.state !== "closed") decoder.close();
                                    } catch {
                                        // ignore
                                    }
                                    decoder = createDecoder();
                                    syncLatestStatsSnapshot();
                                } else {
                                    // One-way HEVC -> H.264 transition: drop trailing pre-switch HEVC frames
                                    return;
                                }
                            }
                            const isKey = (flags & FRAME_FLAG_KEYFRAME) !== 0;
                            feedEncodedFrame(payload, isKey, timestampUs);
                        },
                        r => {
                            reader = r;
                        }
                    );
                    if (reachedEof && !closed && !abort.signal.aborted) {
                        if (!triggerEarlySrtFallback()) {
                            failFatal("Stream disconnected.");
                        }
                    }
                } catch (err) {
                    if (!closed && !abort.signal.aborted) {
                        if (triggerEarlySrtFallback()) return;
                        const msg = err instanceof Error ? err.message : String(err);
                        logger.error("Tile stream error:", msg, err);
                        failFatal(msg);
                    }
                }
            })();
        }

        return () => {
            closed = true;
            clearTimers();
            pacer.clear();
            renderer?.dispose();
            renderer = null;
            rendererRef.current = null;
            rendererCanvas = null;
            abort.abort();
            void reader?.cancel().catch(() => {});
            unsubscribeRtcFrames?.();
            unsubscribeRtcAudio?.();
            audioPlayer?.close();
            audioPlayer = null;
            try {
                if (decoder && decoder.state !== "closed") decoder.close();
            } catch {
                // ignore
            }
            decoder = null;
            thumbCanvas.width = 0;
            thumbCanvas.height = 0;
        };
    }, [tile.playerUrl, tile.playerToken, tile.webrtcViewer, codecEffectKey, tile.meta.fps, tile.isPreview, tile.meta.streamerId, tile.meta.hasBFrames, isPreviewPaused]);

    const toggleFullscreen = (e: React.MouseEvent) => {
        e.stopPropagation();
        const el = tileRef.current;
        if (!el) return;
        if (document.fullscreenElement === el) {
            void document.exitFullscreen().catch(() => {});
        } else {
            void el.requestFullscreen().catch(() => {});
        }
    };

    const effectiveTier = rtcMeta?.tier ?? tile.tier;
    const tierBadge = formatTierLabel(effectiveTier, rtcMeta?.state);
    const tierBadgeClass = tierClassName(effectiveTier);
    const initialFpsLabel = `${tile.meta.fps || 60}FPS`;
    const qualityText = isWindowMinimized
        ? heightP > 0
            ? `${heightP}P · PAUSED`
            : "PAUSED"
        : isPreviewPaused
          ? "PREVIEW PAUSED"
          : heightP > 0
            ? `${heightP}P ${fps > 0 ? `${fps}FPS` : initialFpsLabel}`
            : "CONNECTING...";
    const hostHasAudio = tile.meta.hasAudio !== false;
    const volumeTitle = audioState.deaf
        ? "Deafened in Discord — undeafen to hear stream audio"
        : audioState.muted
          ? "Unmute Stream"
          : "Mute Stream";

    const activeStats = showInfo ? (streamStats ?? latestStatsRef.current) : null;
    const localGpuName = showInfo ? detectLocalGpuName() : null;
    const statsDecoderText = !activeStats
        ? "—"
        : activeStats.hwAccelMode === "SW Fallback"
          ? "CPU Software (Fallback)"
          : localGpuName && localGpuName.includes("(Software)")
            ? localGpuName
            : localGpuName
              ? `HW Preferred · ${localGpuName}`
              : "HW Preferred";
    const statsCodecStr = activeStats?.codec ?? effectiveCodec;
    const statsIsH264 = statsCodecStr.startsWith("avc1.");
    const statsQualityPreset = tile.meta.quality as StreamQualityPreset | undefined;
    const statsBitrateCapKbps = statsQualityPreset ? QUALITY_MAXRATE_KBPS[statsQualityPreset] : null;
    const statsBitrateText = activeStats
        ? activeStats.videoKbps > 0
            ? `${formatBitrateKbps(activeStats.videoKbps)} VBR${statsBitrateCapKbps ? ` (cap ${Math.round(statsBitrateCapKbps / 1000)} Mbps)` : ""}`
            : statsBitrateCapKbps
              ? `Measuring… (cap ${Math.round(statsBitrateCapKbps / 1000)} Mbps VBR)`
              : "Measuring…"
        : "—";
    const statsAudioText = !hostHasAudio
        ? "Off"
        : activeStats && activeStats.audioKbps > 0
          ? `Opus ~${Math.round(activeStats.audioKbps)} kbps`
          : "Opus 48 kHz";

    return (
        <div
            ref={tileRef}
            className={`vc-p2p-tile ${focused ? "vc-p2p-tile-focused" : ""}`}
            onDoubleClick={toggleFullscreen}
        >
            <canvas ref={canvasRef} className="vc-p2p-tile-canvas" />

            {showInfo && activeStats && (
                <div
                    className="vc-p2p-stats-hud"
                    onClick={e => e.stopPropagation()}
                    onDoubleClick={e => e.stopPropagation()}
                >
                    <div className="vc-p2p-stats-header">Stream Info</div>
                    <div className="vc-p2p-stats-grid">
                        <span className="vc-p2p-stats-label">Codec</span>
                        <span className="vc-p2p-stats-value">
                            {statsIsH264 ? "H.264 (AVC)" : "H.265 (HEVC)"}
                        </span>
                        {tile.meta.encoderLabel && (
                            <>
                                <span className="vc-p2p-stats-label">Encoder</span>
                                <span className="vc-p2p-stats-value" title={tile.meta.encoderLabel}>
                                    {tile.meta.encoderLabel}
                                </span>
                            </>
                        )}
                        <span className="vc-p2p-stats-label">Decoder</span>
                        <span className="vc-p2p-stats-value" title={statsDecoderText}>
                            {statsDecoderText}
                        </span>
                        <span className="vc-p2p-stats-label">Resolution</span>
                        <span className="vc-p2p-stats-value">
                            {activeStats.width > 0 && activeStats.height > 0
                                ? `${activeStats.width}×${activeStats.height}`
                                : "Connecting…"}
                            {` @ ${activeStats.fps} / ${tile.meta.fps || 60} FPS`}
                        </span>
                        <span className="vc-p2p-stats-label">Video Bitrate</span>
                        <span className="vc-p2p-stats-value">{statsBitrateText}</span>
                        <span className="vc-p2p-stats-label">Audio</span>
                        <span className="vc-p2p-stats-value">{statsAudioText}</span>
                        <span className="vc-p2p-stats-label">B-Frames</span>
                        <span className="vc-p2p-stats-value">
                            {tile.meta.hasBFrames ? "On (A/V Sync)" : "Off"}
                        </span>
                        {statsQualityPreset && (
                            <>
                                <span className="vc-p2p-stats-label">Quality Preset</span>
                                <span className="vc-p2p-stats-value">
                                    {QUALITY_LABELS[statsQualityPreset] ?? statsQualityPreset}
                                </span>
                            </>
                        )}
                        <span className="vc-p2p-stats-label">Transport</span>
                        <span className="vc-p2p-stats-value">
                            {formatTransportStat(effectiveTier)}
                        </span>
                        {!tile.isPreview && (
                            <>
                                <span className="vc-p2p-stats-label">Latency</span>
                                <span className="vc-p2p-stats-value">
                                    {rtcMeta?.rttMs !== null && rtcMeta?.rttMs !== undefined
                                        ? `${rtcMeta.rttMs} ms`
                                        : effectiveTier === "tier1_ipv6_srt"
                                          ? "Direct P2P"
                                          : "Measuring…"}
                                </span>
                            </>
                        )}
                        <span className="vc-p2p-stats-label">Scaling</span>
                        <span className="vc-p2p-stats-value">
                            {formatActiveScalerPass(rendererRef.current?.activePass ?? activeStats.scalerPass)}
                        </span>
                        <span className="vc-p2p-stats-label">Drops / Queue</span>
                        <span className="vc-p2p-stats-value">
                            {`Net: ${tile.webrtcViewer?.droppedFramesCount ?? 0} · Dec: ${activeStats.decodeDrops} (q: ${activeStats.decodeQueueSize}) · Rec: ${activeStats.recoveries}`}
                        </span>
                        <span className="vc-p2p-stats-label">Viewers</span>
                        <span
                            className="vc-p2p-stats-value"
                            title={viewers.length > 0 ? viewers.map(v => (v.isSelf ? `${v.name} (You)` : v.name)).join(", ") : "No viewers yet"}
                        >
                            {viewers.length > 0
                                ? `${viewers.length} · ${viewers.map(v => (v.isSelf ? `${v.name} (You)` : v.name)).join(", ")}`
                                : "0"}
                        </span>
                    </div>
                </div>
            )}

            {rtcMeta?.state === "reconnecting" && !error && (
                <div className="vc-p2p-tile-center">
                    <div className="vc-p2p-spinner" />
                    <Text size="sm" weight="medium">
                        Reconnecting to {tile.meta.streamerName}...
                    </Text>
                </div>
            )}

            {isWindowMinimized && !error && rtcMeta?.state !== "reconnecting" && (
                <div className="vc-p2p-tile-center">
                    <MinimizedWindowIcon />
                    <Text size="sm" weight="semibold">
                        {tile.isPreview
                            ? "Shared app is minimized"
                            : `${tile.meta.streamerName} minimized the shared app`}
                    </Text>
                    <Text size="xs" style={{ opacity: 0.78 }}>
                        {tile.isPreview
                            ? "Restore the window to resume streaming."
                            : "The stream will resume automatically when they bring it back up."}
                    </Text>
                </div>
            )}

            {isPreviewPaused && !error && !isWindowMinimized && (
                <div className="vc-p2p-tile-center">
                    <PausePreviewIcon />
                    <Text size="sm" weight="semibold">
                        Preview paused while Discord is unfocused
                    </Text>
                    <Text size="xs" style={{ opacity: 0.78 }}>
                        Your stream is still live for viewers. Focus Discord to resume, or disable &ldquo;Pause Preview When Unfocused&rdquo; in settings.
                    </Text>
                </div>
            )}

            {!connected && !error && !isWindowMinimized && !isPreviewPaused && rtcMeta?.state !== "reconnecting" && (
                <div className="vc-p2p-tile-center">
                    <div className="vc-p2p-spinner" />
                    <Text size="sm" weight="medium">
                        {waitingForVideoFrames
                            ? `Connected to ${tile.meta.streamerName} (${tierBadge}) — waiting for video frames...`
                            : `Connecting to ${tile.meta.streamerName} (${tierBadge})...`}
                    </Text>
                    {waitingForVideoFrames && slowFirstFrame && (
                        <Text size="xs" style={{ opacity: 0.75 }}>
                            {tile.meta.sourceKind === "window"
                                ? "The host's captured window may be minimized or static."
                                : "The host's display may be static or capture may have stalled."}
                        </Text>
                    )}
                </div>
            )}

            {error && (
                <div className="vc-p2p-tile-center">
                    <Text size="sm" weight="semibold">
                        {error}
                    </Text>
                    <Button
                        size="small"
                        variant="secondary"
                        onClick={e => {
                            e.stopPropagation();
                            onClose();
                        }}
                    >
                        Dismiss
                    </Button>
                </div>
            )}

            <div className="vc-p2p-tile-top-right">
                {(viewers.length > 0 || tile.isPreview) && (
                    <div
                        className="vc-p2p-viewers-wrap"
                        tabIndex={0}
                        aria-label={viewers.length > 0 ? `${viewers.length} watching` : "No viewers yet"}
                        onClick={e => e.stopPropagation()}
                        onDoubleClick={e => e.stopPropagation()}
                    >
                        <span className="vc-p2p-viewers-pill">
                            <EyeIcon />
                            <span>{viewers.length}</span>
                            {viewers.length > 0 && (
                                <span className="vc-p2p-viewer-avatar-stack">
                                    {viewers.slice(0, 3).map(v =>
                                        v.avatarUrl ? (
                                            <img
                                                key={v.id}
                                                className="vc-p2p-viewer-avatar"
                                                src={v.avatarUrl}
                                                alt=""
                                                onError={e => {
                                                    e.currentTarget.style.display = "none";
                                                }}
                                            />
                                        ) : null
                                    )}
                                </span>
                            )}
                        </span>
                        <div className="vc-p2p-viewers-popover">
                            <div className="vc-p2p-viewers-popover-header">
                                {viewers.length > 0 ? `Watching (${viewers.length})` : "No viewers yet"}
                            </div>
                            {viewers.length > 0 ? (
                                viewers.map(v => (
                                    <div key={v.id} className="vc-p2p-viewers-popover-row">
                                        {v.avatarUrl ? (
                                            <img
                                                className="vc-p2p-viewers-popover-avatar"
                                                src={v.avatarUrl}
                                                alt=""
                                                onError={e => {
                                                    e.currentTarget.style.display = "none";
                                                }}
                                            />
                                        ) : (
                                            <span className="vc-p2p-viewers-popover-avatar vc-p2p-viewers-popover-avatar-fallback">
                                                {v.name.slice(0, 1).toUpperCase()}
                                            </span>
                                        )}
                                        <span className="vc-p2p-viewers-popover-name">
                                            {v.isSelf ? `${v.name} (You)` : v.name}
                                        </span>
                                    </div>
                                ))
                            ) : (
                                <div className="vc-p2p-viewers-popover-empty">Waiting for viewers to join</div>
                            )}
                        </div>
                    </div>
                )}
                <span className={tierBadgeClass}>{tierBadge}</span>
                <span className="vc-p2p-quality-pill">{qualityText}</span>
                <span className="vc-p2p-badge">{tile.isPreview ? "LIVE · YOU" : "LIVE"}</span>
            </div>

            <div className="vc-p2p-tile-bottom-left">
                <ScreenshareIcon width={16} height={16} />
                <span className="vc-p2p-tile-name">{tile.meta.streamerName}</span>
                {tile.meta.sourceName && (
                    <span className="vc-p2p-tile-source">· {tile.meta.sourceName}</span>
                )}
            </div>

            <div className="vc-p2p-tile-actions">
                {!tile.isPreview && (
                    <div
                        className="vc-p2p-volume-control"
                        title={hostHasAudio ? volumeTitle : "Streamer did not enable audio"}
                        onClick={e => e.stopPropagation()}
                        onDoubleClick={e => e.stopPropagation()}
                    >
                        {hostHasAudio ? (
                            <>
                                <button
                                    type="button"
                                    className={`vc-p2p-volume-btn${audioState.muted || audioState.deaf ? " vc-p2p-volume-muted" : ""}`}
                                    title={volumeTitle}
                                    aria-label={volumeTitle}
                                    onClick={() => toggleDiscordStreamMute(tile.meta.streamerId)}
                                >
                                    <SpeakerIcon muted={audioState.muted || audioState.deaf || audioState.volume === 0} />
                                </button>
                                <input
                                    type="range"
                                    className="vc-p2p-volume-slider"
                                    aria-label="Stream Volume"
                                    disabled={audioState.deaf}
                                    min={0}
                                    max={Math.max(200, Math.ceil(audioState.volume / 50) * 50)}
                                    step={1}
                                    value={audioState.muted || audioState.deaf ? 0 : audioState.volume}
                                    onChange={e => {
                                        const next = Number(e.currentTarget.value);
                                        if (audioState.muted && next > 0) {
                                            toggleDiscordStreamMute(tile.meta.streamerId);
                                        }
                                        setDiscordStreamVolume(tile.meta.streamerId, next);
                                    }}
                                />
                                <span className="vc-p2p-volume-pct">
                                    {audioState.deaf ? "Deaf" : audioState.muted ? "0%" : `${Math.round(audioState.volume)}%`}
                                </span>
                            </>
                        ) : (
                            <>
                                <span className="vc-p2p-volume-btn vc-p2p-volume-muted" aria-hidden="true">
                                    <SpeakerIcon muted />
                                </span>
                                <span className="vc-p2p-volume-pct">No Audio</span>
                            </>
                        )}
                    </div>
                )}
                {tile.isPreview && onChangeSource && (
                    <Button
                        size="small"
                        variant="secondary"
                        onClick={e => {
                            e.stopPropagation();
                            onChangeSource();
                        }}
                    >
                        Change Window
                    </Button>
                )}
                {canToggleFocus && (
                    <Button
                        size="small"
                        variant="secondary"
                        onClick={e => {
                            e.stopPropagation();
                            onToggleFocus();
                        }}
                    >
                        {focused ? "Grid" : "Focus"}
                    </Button>
                )}
                <Button
                    size="small"
                    variant={scaleMode === "native" ? "primary" : "secondary"}
                    title={
                        scaleMode === "native"
                            ? "Showing exact 1:1 pixels (automatically fits if the stream is larger than this window)"
                            : "Scaling stream to fit window — click for exact 1:1 pixels"
                    }
                    onClick={e => {
                        e.stopPropagation();
                        setScaleMode(cur => (cur === "native" ? "fit" : "native"));
                    }}
                >
                    {scaleMode === "native" ? "1:1 Pixels" : "Fit"}
                </Button>
                <Button
                    size="small"
                    variant={showInfo ? "primary" : "secondary"}
                    onClick={e => {
                        e.stopPropagation();
                        const next = !showInfo;
                        setShowInfo(next);
                        if (next && latestStatsRef.current) {
                            setStreamStats(latestStatsRef.current);
                        }
                    }}
                >
                    Info
                </Button>
                <Button size="small" variant="secondary" onClick={toggleFullscreen}>
                    {isFullscreen ? "Exit Fullscreen" : "Fullscreen"}
                </Button>
                <Button
                    size="small"
                    variant={tile.isPreview ? "secondary" : "dangerPrimary"}
                    onClick={e => {
                        e.stopPropagation();
                        onClose();
                    }}
                >
                    {tile.isPreview ? "Hide Preview" : "Stop Watching"}
                </Button>
            </div>
        </div>
    );
}

function P2PStageGridInner({
    channelId,
    getSnapshot,
    subscribe,
    onCloseTile,
    onChangeSource,
    onWatchRemote,
    onThumbnail,
}: P2PStageGridProps) {
    const [snapshot, setSnapshot] = useState<P2PStageSnapshot>(() => getSnapshot(channelId));
    const [focusedId, setFocusedId] = useState<string | null>(null);
    const [connectingIds, setConnectingIds] = useState<Set<string>>(() => new Set());

    useEffect(() => {
        const refresh = () => setSnapshot(getSnapshot(channelId));
        refresh();
        return subscribe(refresh);
    }, [channelId, getSnapshot, subscribe]);

    const { tiles, unwatchedRemotes } = snapshot;
    const chipGuildId = snapshot.guildId ?? tiles[0]?.guildId ?? null;
    const unwatchedViewerKey = unwatchedRemotes
        .map(s => `${s.streamId}:${(s.meta.viewerIds ?? []).join(",")}`)
        .join("|");
    const unwatchedViewerNames = useStateFromStores(
        [UserStore, GuildMemberStore],
        () => {
            const out: Record<string, string[]> = {};
            const selfId = UserStore.getCurrentUser()?.id;
            for (const s of unwatchedRemotes) {
                const ids = s.meta.viewerIds ?? [];
                if (ids.length > 0) {
                    out[s.streamId] = resolveViewerEntries(ids, chipGuildId, selfId).map(v =>
                        v.isSelf ? `${v.name} (You)` : v.name
                    );
                }
            }
            return out;
        },
        [unwatchedViewerKey, chipGuildId],
        (a, b) => {
            const aKeys = Object.keys(a);
            const bKeys = Object.keys(b);
            return (
                aKeys.length === bKeys.length &&
                aKeys.every(
                    k =>
                        b[k] !== undefined &&
                        a[k].length === b[k].length &&
                        a[k].every((name, i) => name === b[k][i])
                )
            );
        }
    );

    useEffect(() => {
        if (focusedId && (tiles.length <= 1 || !tiles.some(t => t.id === focusedId))) {
            setFocusedId(null);
        }
    }, [focusedId, tiles]);

    useEffect(() => {
        if (connectingIds.size === 0) return;
        const activeRemoteIds = new Set(unwatchedRemotes.map(s => s.streamId));
        setConnectingIds(prev => {
            let changed = false;
            const next = new Set<string>();
            for (const id of prev) {
                if (activeRemoteIds.has(id)) {
                    next.add(id);
                } else {
                    changed = true;
                }
            }
            return changed ? next : prev;
        });
    }, [connectingIds.size, unwatchedRemotes]);

    const effectiveFocusId =
        focusedId && tiles.length > 1 && tiles.some(t => t.id === focusedId) ? focusedId : null;

    const gridClass = effectiveFocusId
        ? "vc-p2p-stage-focused-layout"
        : tiles.length === 1
          ? "vc-p2p-stage-grid vc-p2p-stage-grid-1"
          : tiles.length === 2
            ? "vc-p2p-stage-grid vc-p2p-stage-grid-2"
            : "vc-p2p-stage-grid vc-p2p-stage-grid-multi";

    const orderedTiles = effectiveFocusId
        ? [
              ...tiles.filter(t => t.id === effectiveFocusId),
              ...tiles.filter(t => t.id !== effectiveFocusId),
          ]
        : tiles;

    return (
        <div className="vc-p2p-stage">
            <div className={gridClass}>
                {orderedTiles.map(tile => (
                    <StreamTile
                        key={tile.id}
                        tile={tile}
                        focused={tile.id === effectiveFocusId}
                        canToggleFocus={tiles.length > 1}
                        videoScalerMode={snapshot.videoScalerMode ?? "fsr"}
                        pausePreviewWhenUnfocused={snapshot.pausePreviewWhenUnfocused !== false}
                        onToggleFocus={() =>
                            setFocusedId(cur => (cur === tile.id ? null : tile.id))
                        }
                        onChangeSource={tile.isPreview ? onChangeSource : undefined}
                        onClose={() => onCloseTile(tile)}
                        onThumbnail={jpeg => onThumbnail(tile, jpeg)}
                    />
                ))}
            </div>

            {unwatchedRemotes.length > 0 && (
                <div className="vc-p2p-stage-unwatched">
                    {unwatchedRemotes.map(stream => {
                        const isConnecting = connectingIds.has(stream.streamId);
                        const viewerNames = unwatchedViewerNames[stream.streamId];
                        return (
                            <button
                                key={stream.streamId}
                                type="button"
                                disabled={isConnecting}
                                className="vc-p2p-watch-chip"
                                onClick={() => {
                                    const sid = stream.streamId;
                                    setConnectingIds(prev => {
                                        if (prev.has(sid)) return prev;
                                        const next = new Set(prev);
                                        next.add(sid);
                                        return next;
                                    });
                                    void onWatchRemote(stream).finally(() => {
                                        setConnectingIds(prev => {
                                            if (!prev.has(sid)) return prev;
                                            const next = new Set(prev);
                                            next.delete(sid);
                                            return next;
                                        });
                                    });
                                }}
                            >
                                <span className="vc-p2p-badge">LIVE</span>
                                <span>
                                    {isConnecting ? "Connecting to " : "Watch "}
                                    {stream.meta.streamerName}
                                    {stream.meta.sourceName ? ` · ${stream.meta.sourceName}` : ""}
                                </span>
                                {viewerNames && viewerNames.length > 0 && (
                                    <span
                                        className="vc-p2p-watch-chip-viewers"
                                        title={`Watching: ${viewerNames.join(", ")}`}
                                    >
                                        <EyeIcon />
                                        <span>{viewerNames.length}</span>
                                    </span>
                                )}
                            </button>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

export const P2PStageGrid = ErrorBoundary.wrap(P2PStageGridInner);
