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
import { MediaEngineStore, React, useEffect, useRef, useState, useStateFromStores } from "@webpack/common";

import {
    getDiscordStreamAudioState,
    P2PAudioPlayer,
    setDiscordStreamVolume,
    toggleDiscordStreamMute,
} from "../audioPlayer";
import { FramePacer } from "../framePacer";
import {
    type ActiveStreamInfo,
    DEFAULT_H264_CODEC,
    DEFAULT_HEVC_CODEC,
    FRAME_FLAG_AUDIO,
    FRAME_FLAG_H264,
    FRAME_FLAG_KEYFRAME,
    FRAME_HEADER_BYTES,
    isValidVideoCodec,
    MAX_FRAME_BYTES,
    QUALITY_LABELS,
    QUALITY_MAXRATE_KBPS,
    type StreamMeta,
    type StreamQualityPreset,
    type TransportTier,
} from "../protocol";
import { p2pTelemetry } from "../telemetry";
import { detectLocalGpuName, SharpVideoRenderer, type VideoScaleMode } from "../videoRenderer";
import type { WebRtcMetaSnapshot, WebRtcStreamViewer } from "../webrtcTransport";

const logger = new Logger("P2PStream:Stage");

export interface StageTileDescriptor {
    id: string;
    streamKey: string;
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
}

function formatBitrateKbps(kbps: number): string {
    if (kbps <= 0) return "0 kbps";
    if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)} Mbps`;
    return `${Math.round(kbps)} kbps`;
}

function formatTransportStat(tier: TransportTier, rttMs: number | null): string {
    const base =
        tier === "preview"
            ? "Local Preview"
            : tier === "tier1_ipv6_srt"
              ? "Direct P2P (SRT)"
              : tier === "tier3_ice_turn"
                ? "TURN Relay"
                : "WebRTC P2P";
    return rttMs !== null && tier !== "preview" ? `${base} · ${rttMs} ms` : base;
}

/** Growable byte buffer avoiding O(N^2) copy per read chunk. */
class ByteAccumulator {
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
        if (this.length > 0) {
            next.set(this.buf.subarray(this.start, this.end), 0);
        }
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

function formatTierLabel(tier: TransportTier, rttMs: number | null, state?: string): string {
    const base =
        tier === "preview"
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
    return rttMs !== null && tier !== "preview" ? `${base} · ${rttMs}ms` : base;
}

function tierClassName(tier: TransportTier): string {
    if (tier === "tier1_ipv6_srt") return "vc-p2p-tier-pill vc-p2p-tier-srt";
    if (tier === "tier3_ice_turn") return "vc-p2p-tier-pill vc-p2p-tier-turn";
    if (tier === "tier2_ice_p2p") return "vc-p2p-tier-pill vc-p2p-tier-p2p";
    return "vc-p2p-tier-pill";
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
    onToggleFocus: () => void;
    onChangeSource?: () => void;
    onClose: () => void;
    onThumbnail: (jpegDataUrl: string) => void;
}

function StreamTile({
    tile,
    focused,
    canToggleFocus,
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

    const [heightP, setHeightP] = useState<number>(0);
    const [fps, setFps] = useState<number>(0);
    const [connected, setConnected] = useState<boolean>(false);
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
    const [rtcMeta, setRtcMeta] = useState<WebRtcMetaSnapshot | null>(() => tile.webrtcViewer?.snapshotMeta ?? null);
    const audioState = useStateFromStores(
        [MediaEngineStore],
        () => getDiscordStreamAudioState(tile.meta.streamerId),
        [tile.meta.streamerId],
        (a, b) => a.volume === b.volume && a.muted === b.muted && a.deaf === b.deaf
    );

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
    const codecEffectKey = tile.webrtcViewer ? effectiveCodec : "http-auto";

    useEffect(() => {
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
        const abort = new AbortController();
        let closed = false;
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        let unsubscribeRtcFrames: (() => void) | null = null;
        let unsubscribeRtcAudio: (() => void) | null = null;
        let audioPlayer: P2PAudioPlayer | null = tile.isPreview ? null : new P2PAudioPlayer(tile.meta.streamerId);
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
        const pacer = new FramePacer<VideoFrame>({
            targetFps: tile.meta.fps || 60,
            isPreview: tile.isPreview,
        });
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
        if (!tile.isPreview && tile.tier === "tier1_ipv6_srt" && onTimeoutRef.current) {
            firstFrameTimeoutTimer = setTimeout(() => {
                if (!closed && !loggedFirstFrame && !triggeredFallback) {
                    triggeredFallback = true;
                    logger.warn("Tier 1 SRT produced no frames within 3s; switching to WebRTC DataChannel.");
                    onTimeoutRef.current?.();
                }
            }, TIER1_FIRST_FRAME_TIMEOUT_MS);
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
                        renderer = new SharpVideoRenderer(canvas, { lightweight: tile.isPreview });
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
                        if (firstFrameTimeoutTimer) {
                            clearTimeout(firstFrameTimeoutTimer);
                            firstFrameTimeoutTimer = null;
                        }
                        if (!earlyHealthTimer) {
                            earlyHealthTimer = setTimeout(() => {
                                earlyHealthTimer = null;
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
                requestedH264 = true;
                pacer.clear();
                seenKeyframe = false;
                if (tile.webrtcViewer.requestH264Fallback()) {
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
                        pacer.clear();
                        try {
                            if (dec && dec.state !== "closed") dec.close();
                        } catch {
                            // ignore
                        }
                        seenKeyframe = false;
                        healthyFramesSinceRecovery = 0;
                        if (requestedH264 || closed) return;
                        if (
                            activeDecoderCodec.startsWith("avc1.") &&
                            (liveSwitchPendingFirstFrame || !loggedFirstFrame || recoveries >= 2)
                        ) {
                            if (tryH264SoftwareFallback(err.message)) return;
                            if (closed) return;
                        }
                        if (recoveries < MAX_DECODER_RECOVERIES) {
                            recoveries++;
                            totalRecoveries++;
                            decoder = createDecoder();
                        } else {
                            const errMsg = `Decoder error: ${err.message}`;
                            if (!handleHevcFailure(errMsg)) {
                                failFatal(errMsg);
                            }
                        }
                    },
                });
                dec.configure({
                    codec: activeDecoderCodec,
                    hardwareAcceleration:
                        activeDecoderCodec.startsWith("avc1.") && h264ForceSoftware
                            ? "no-preference"
                            : "prefer-hardware",
                    optimizeForLatency: true,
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
            if (!requestedH264) {
                clearTimers();
                pacer.clear();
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
            if (!isKey && qSize > DECODE_QUEUE_DROP_THRESHOLD) {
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
                pacer.clear();
                seenKeyframe = false;
                healthyFramesSinceRecovery = 0;
                try {
                    decoder.close();
                } catch {
                    // ignore
                }
                const errDetail = decErr instanceof Error ? decErr.message : String(decErr);
                if (
                    activeDecoderCodec.startsWith("avc1.") &&
                    (liveSwitchPendingFirstFrame || !loggedFirstFrame || recoveries >= 2)
                ) {
                    if (tryH264SoftwareFallback(errDetail)) return;
                    if (closed) return;
                }
                if (recoveries < MAX_DECODER_RECOVERIES) {
                    recoveries++;
                    totalRecoveries++;
                    decoder = createDecoder();
                } else {
                    const errMsg = `Decoder error: ${errDetail}`;
                    if (!handleHevcFailure(errMsg)) {
                        failFatal(errMsg);
                    }
                }
            }
        };

        statsTimer = setInterval(() => {
            if (closed) return;
            const now = performance.now();
            if (lastFrameAt > 0 && now - lastFrameAt > 2000) {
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
                    const res = await fetch(url, {
                        headers: { "x-stream-token": token },
                        signal: abort.signal,
                    });
                    if (!res.ok || !res.body) {
                        throw new Error(`Local stream bridge returned HTTP ${res.status}`);
                    }

                    reader = res.body.getReader();
                    const pending = new ByteAccumulator();

                    while (!closed) {
                        const { done, value } = await reader.read();
                        if (done) {
                            if (!closed && !abort.signal.aborted) {
                                if (!triggerEarlySrtFallback()) {
                                    failFatal("Stream disconnected.");
                                }
                            }
                            break;
                        }
                        if (!value || value.byteLength === 0) continue;

                        pending.append(value);

                        while (!closed && pending.length >= FRAME_HEADER_BYTES) {
                            const view = pending.peekHeaderView();
                            const flags = view.getUint8(0);
                            const timestampUs = Number(view.getBigUint64(1, true));
                            const payloadLen = view.getUint32(9, true);

                            if (payloadLen === 0 || payloadLen > MAX_FRAME_BYTES) {
                                throw new Error("Stream framing desynchronized (invalid frame length).");
                            }
                            if (pending.length < FRAME_HEADER_BYTES + payloadLen) break;

                            const payload = pending.subarray(FRAME_HEADER_BYTES, payloadLen);
                            if ((flags & FRAME_FLAG_AUDIO) !== 0) {
                                audioBytesInInterval += payload.byteLength;
                                if (!tile.isPreview && audioPlayer) {
                                    audioPlayer.feedOpusPacket(payload.slice(), timestampUs);
                                }
                                pending.consume(FRAME_HEADER_BYTES + payloadLen);
                                continue;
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
                                    pending.consume(FRAME_HEADER_BYTES + payloadLen);
                                    continue;
                                }
                            }
                            const isKey = (flags & FRAME_FLAG_KEYFRAME) !== 0;
                            feedEncodedFrame(payload, isKey, timestampUs);
                            pending.consume(FRAME_HEADER_BYTES + payloadLen);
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
    }, [tile.playerUrl, tile.playerToken, tile.webrtcViewer, codecEffectKey, tile.meta.fps, tile.isPreview, tile.meta.streamerId]);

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
    const tierBadge = formatTierLabel(effectiveTier, rtcMeta?.rttMs ?? null, rtcMeta?.state);
    const tierBadgeClass = tierClassName(effectiveTier);
    const qualityText =
        heightP > 0 ? `${heightP}P ${fps > 0 ? fps : tile.meta.fps}FPS` : "CONNECTING...";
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
                            {formatTransportStat(effectiveTier, rtcMeta?.rttMs ?? null)}
                        </span>
                        <span className="vc-p2p-stats-label">Drops / Queue</span>
                        <span className="vc-p2p-stats-value">
                            {`Net: ${tile.webrtcViewer?.droppedFramesCount ?? 0} · Dec: ${activeStats.decodeDrops} (q: ${activeStats.decodeQueueSize}) · Rec: ${activeStats.recoveries}`}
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

            {!connected && !error && rtcMeta?.state !== "reconnecting" && (
                <div className="vc-p2p-tile-center">
                    <div className="vc-p2p-spinner" />
                    <Text size="sm" weight="medium">
                        Connecting to {tile.meta.streamerName} ({tierBadge})...
                    </Text>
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
                    onClick={e => {
                        e.stopPropagation();
                        setScaleMode(cur => {
                            const next: VideoScaleMode = cur === "native" ? "fit" : "native";
                            rendererRef.current?.redraw(next);
                            return next;
                        });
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
    const [connectingId, setConnectingId] = useState<string | null>(null);

    useEffect(() => {
        const refresh = () => setSnapshot(getSnapshot(channelId));
        refresh();
        return subscribe(refresh);
    }, [channelId, getSnapshot, subscribe]);

    const { tiles, unwatchedRemotes } = snapshot;

    useEffect(() => {
        if (focusedId && (tiles.length <= 1 || !tiles.some(t => t.id === focusedId))) {
            setFocusedId(null);
        }
    }, [focusedId, tiles]);

    useEffect(() => {
        if (connectingId && !unwatchedRemotes.some(s => s.streamId === connectingId)) {
            setConnectingId(null);
        }
    }, [connectingId, unwatchedRemotes]);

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
                        const isConnecting = connectingId === stream.streamId;
                        return (
                            <button
                                key={stream.streamId}
                                type="button"
                                disabled={isConnecting}
                                className="vc-p2p-watch-chip"
                                onClick={() => {
                                    const sid = stream.streamId;
                                    setConnectingId(sid);
                                    void onWatchRemote(stream).finally(() => {
                                        setConnectingId(cur => (cur === sid ? null : cur));
                                    });
                                }}
                            >
                                <span className="vc-p2p-badge">LIVE</span>
                                <span>
                                    {isConnecting ? "Connecting to " : "Watch "}
                                    {stream.meta.streamerName}
                                    {stream.meta.sourceName ? ` · ${stream.meta.sourceName}` : ""}
                                </span>
                            </button>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

export const P2PStageGrid = ErrorBoundary.wrap(P2PStageGridInner);
