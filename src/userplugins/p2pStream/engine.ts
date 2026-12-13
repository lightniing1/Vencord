/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { type ChildProcess,execFileSync, spawn } from "node:child_process";
import dgram from "node:dgram";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { ensureAudioHelper, resolveAudioHelper } from "./audioHelperManager";
import {
    decryptPayload,
    type DerivedRoomKeys,
    deriveRoomKeys,
    encryptPayload,
    randomSrtPassphrase,
    randomToken,
    timingSafeEqualStr,
} from "./crypto";
import {
    downloadManagedFfmpeg,
    type FfmpegCapabilities,
    resolveFfmpeg,
    selectBestEncoder,
} from "./ffmpegManager";
import { MpegTsAudioInjector } from "./mpegtsAudioInjector";
import { type FramedMediaPacket,MpegTsMediaDemuxer } from "./mpegtsDemuxer";
import { OggOpusExtractor } from "./oggOpusExtractor";
import {
    type AcceptPayload,
    type ActiveStreamInfo,
    type AudioBitrateKbps,
    type CaptureBounds,
    type CaptureSourceKind,
    type CodecSwitchResult,
    computeScaledDimensions,
    type ConcreteEncoderKind,
    DEFAULT_AUDIO_BITRATE_KBPS,
    DEFAULT_H264_CODEC,
    DEFAULT_HEVC_CODEC,
    DEFAULT_OPUS_CHANNELS,
    DEFAULT_OPUS_SAMPLE_RATE,
    type EngineRole,
    type EngineStatus,
    formatEncoderHardwareLabel,
    FRAME_FLAG_AUDIO,
    FRAME_HEADER_BYTES,
    type HardwareCapabilitiesInfo,
    type IceServersResponse,
    isFreshTimestamp,
    isGlobalUnicastIpv6,
    isValidId,
    isValidNonce,
    isValidPassphrase,
    isValidPort,
    isValidScopeId,
    isValidSdp,
    isValidSignalingUrl,
    isValidVideoCodec,
    isValidWindowHwnd,
    type JoinPayload,
    type JoinTransportMode,
    type LocalPlayerEndpoint,
    mapEncoderForCodec,
    MAX_AUDIO_PACKET_BYTES,
    nextLowerQuality,
    parseGpuRendererName,
    type PendingWebRtcJoin,
    type PollStreamOptions,
    type PresenceRoomOptions,
    type PresenceSessionInfo,
    type QualityStepDownResult,
    type RawEncryptedStreamRecord,
    redactTelemetryString,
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

const MAX_VIEWERS = 8;
const MAX_WATCHED_STREAMS = 4;
const MAX_LOCAL_HTTP_CLIENTS = 4;
const MAX_PENDING_WEBRTC_JOINS = 16;
const MAX_SEEN_NONCES = 256;
const SRT_LATENCY_LOW_US = 80_000;
const SRT_LATENCY_FIDELITY_US = 150_000;
const SRT_SOCKET_BUF_BYTES = 16 * 1024 * 1024;
const PIPE_BACKPRESSURE_LIMIT_BYTES = 2 * 1024 * 1024;
const MPEGTS_PACKET_BYTES = 188;
const MPEGTS_SYNC_BYTE = 0x47;
const HEARTBEAT_MS = 8_000;
const JOIN_POLL_MS = 600;
const ACCEPT_TIMEOUT_MS = 15_000;

const QUALITY_PROFILES: Record<StreamQualityPreset, { cq: number; maxrateKbps: number }> = {
    very_low: { cq: 28, maxrateKbps: 4_000 },
    low: { cq: 24, maxrateKbps: 7_000 },
    balanced: { cq: 20, maxrateKbps: 12_000 },
    high: { cq: 16, maxrateKbps: 20_000 },
    ultra: { cq: 13, maxrateKbps: 35_000 },
};

const MAX_THUMBNAIL_CHARS = 10_000;
const JPEG_DATA_URL_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;

function sanitizeCaptureBounds(bounds?: CaptureBounds): CaptureBounds | null {
    if (!bounds || typeof bounds !== "object") return null;
    const { x, y, width, height } = bounds;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
        return null;
    }
    const w = Math.floor(width / 2) * 2;
    const h = Math.floor(height / 2) * 2;
    if (w < 64 || h < 64 || w > 16384 || h > 16384) return null;
    return {
        x: Math.max(-32768, Math.min(32768, Math.trunc(x))),
        y: Math.max(-32768, Math.min(32768, Math.trunc(y))),
        width: w,
        height: h,
    };
}

function sanitizeThumbnail(raw: unknown): string | null {
    if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_THUMBNAIL_CHARS) return null;
    return JPEG_DATA_URL_RE.test(raw) ? raw : null;
}

const ALLOWED_DISCORD_ORIGINS = new Set([
    "https://discord.com",
    "https://ptb.discord.com",
    "https://canary.discord.com",
]);

interface ViewerRelay {
    viewerId: string;
    srtPort: number;
    process: ChildProcess;
}

interface HttpClientState {
    res: http.ServerResponse;
    needsKeyframe: boolean;
}

interface LocalHttpBridge {
    proc: ChildProcess | null;
    server: http.Server;
    playerUrl: string;
    playerToken: string;
    readonly hasSentFrame: boolean;
    writeMpegTs(chunk: Buffer): void;
    writeAudioFrame(opusPayload: Buffer, timestampUs: bigint): void;
    clearStaticKeyframe(): void;
    close(sync?: boolean): Promise<void>;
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

function redactSecrets(text: string): string {
    return text.replace(/passphrase=(?:\[REDACTED\])?[^&\s'"]+/gi, "passphrase=[REDACTED]");
}

function getWin32TaskkillPath(): string {
    return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
}

/**
 * Queries the OS kernel routing table (without sending any network packets)
 * to discover the exact RFC 6724 outbound global unicast IPv6 source address
 * that FFmpeg will use when binding `[::]:port`.
 */
export async function detectOutboundIpv6(forceLoopback = false): Promise<string> {
    if (forceLoopback) return "::1";

    return new Promise((resolve, reject) => {
        const sock = dgram.createSocket("udp6");
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const cleanup = () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            try {
                sock.close();
            } catch {
                // ignore
            }
        };
        const settleReject = (err: Error) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
        };
        const settleResolve = (addr: string) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(addr);
        };

        timer = setTimeout(() => {
            settleReject(new Error("IPv6 connectivity probe timed out."));
        }, 2_000);

        sock.once("error", err => {
            settleReject(new Error(`IPv6 connectivity unavailable: ${err.message}`));
        });

        try {
            sock.connect(443, "2606:4700:4700::1111", () => {
                try {
                    const { address } = sock.address();
                    if (!isGlobalUnicastIpv6(address, false)) {
                        settleReject(new Error(`No global unicast IPv6 address detected (got ${address}).`));
                        return;
                    }
                    settleResolve(address);
                } catch (err) {
                    settleReject(err instanceof Error ? err : new Error(String(err)));
                }
            });
        } catch (err) {
            settleReject(err instanceof Error ? err : new Error(String(err)));
        }
    });
}

export async function tryDetectOutboundIpv6(forceLoopback = false): Promise<string | null> {
    try {
        return await detectOutboundIpv6(forceLoopback);
    } catch {
        return null;
    }
}

function killProcessTree(proc: ChildProcess, sync = false): Promise<void> {
    try {
        proc.stdout?.destroy();
        proc.stderr?.destroy();
        proc.stdin?.destroy();
    } catch {
        // ignore
    }
    if (!proc.pid || proc.exitCode !== null) {
        proc.unref();
        return Promise.resolve();
    }
    const { pid } = proc;
    proc.unref();

    // On Windows, ALWAYS terminate the full process tree FIRST via `taskkill /t /f`.
    // Calling `proc.kill()` first kills package-manager shims (Chocolatey/Scoop) immediately
    // while orphaning the real `ffmpeg.exe` child process holding DXGI/NVENC GPU sessions!
    if (process.platform === "win32") {
        const taskkill = getWin32TaskkillPath();
        if (sync) {
            try {
                execFileSync(taskkill, ["/pid", String(pid), "/t", "/f"], {
                    stdio: "ignore",
                    windowsHide: true,
                    timeout: 3000,
                });
            } catch {
                try {
                    proc.kill("SIGKILL");
                } catch {
                    // ignore
                }
            }
            return Promise.resolve();
        }
        return new Promise<void>(resolve => {
            try {
                const killer = spawn(taskkill, ["/pid", String(pid), "/t", "/f"], {
                    stdio: "ignore",
                    windowsHide: true,
                    shell: false,
                });
                const done = () => resolve();
                killer.once("close", done);
                killer.once("error", () => {
                    try {
                        proc.kill("SIGKILL");
                    } catch {
                        // ignore
                    }
                    resolve();
                });
                killer.unref();
            } catch {
                try {
                    proc.kill("SIGKILL");
                } catch {
                    // ignore
                }
                resolve();
            }
        });
    }

    try {
        proc.kill("SIGTERM");
    } catch {
        // ignore
    }
    return Promise.resolve();
}

/**
 * Lets `p2p-audio-capture.exe` exit gracefully on stdin EOF so it can call `IAudioClient::Stop()`
 * and release its WASAPI Process Loopback COM handle in `audiodg.exe` before falling back to `taskkill /f`.
 */
function stopAudioHelperGracefully(proc: ChildProcess, sync: boolean): Promise<void> {
    try {
        proc.stdin?.end();
    } catch {
        // ignore
    }
    if (sync || !proc.pid || proc.exitCode !== null) {
        return killProcessTree(proc, sync);
    }
    return new Promise<void>(resolve => {
        let settled = false;
        let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
        const finish = () => {
            if (settled) return;
            settled = true;
            if (forceKillTimer) {
                clearTimeout(forceKillTimer);
                forceKillTimer = null;
            }
            proc.removeListener("exit", onExit);
            resolve();
        };
        const onExit = () => {
            try {
                proc.stdout?.destroy();
                proc.stderr?.destroy();
                proc.stdin?.destroy();
            } catch {
                // ignore
            }
            proc.unref();
            finish();
        };
        proc.once("exit", onExit);
        forceKillTimer = setTimeout(() => {
            forceKillTimer = null;
            void killProcessTree(proc, false).finally(finish);
        }, 500);
        forceKillTimer.unref?.();
    });
}

function buildSrtUrl(
    ipv6: string,
    port: number,
    mode: "rendezvous" | "listener" | "caller",
    passphrase: string,
    isSender: boolean,
    allowLoopback: boolean,
    latencyUs = SRT_LATENCY_LOW_US
): string {
    if (!isGlobalUnicastIpv6(ipv6, allowLoopback)) throw new Error("Invalid peer IPv6 address.");
    if (!isValidPort(port)) throw new Error("Invalid SRT port.");
    if (!isValidPassphrase(passphrase)) throw new Error("Invalid SRT passphrase.");
    const safeLatency = Number.isFinite(latencyUs)
        ? Math.max(40_000, Math.min(500_000, Math.trunc(latencyUs)))
        : SRT_LATENCY_LOW_US;

    const params = new URLSearchParams({
        mode,
        latency: String(safeLatency),
        connect_timeout: "10000",
        pbkeylen: "32",
        passphrase,
        enforced_encryption: "1",
        transtype: "live",
        sndbuf: String(SRT_SOCKET_BUF_BYTES),
        rcvbuf: String(SRT_SOCKET_BUF_BYTES),
        nakreport: "1",
        tlpktdrop: "1",
        oheadbw: "25",
    });
    if (isSender) {
        params.set("pkt_size", "1316");
    }
    if (mode === "listener") {
        // FFmpeg libsrt `listen_timeout` is in microseconds; prevents orphaned listener relays hanging forever
        params.set("listen_timeout", "10000000");
    }
    return `srt://[${ipv6}]:${port}?${params.toString()}`;
}

export class P2PStreamEngine {
    // Outgoing broadcast state (completely independent from watched remote streams)
    private broadcastActive = false;
    private broadcastGen = 0;
    private broadcastAbort: AbortController | null = null;
    private broadcastChannelId: string | null = null;
    private broadcastStreamId: string | null = null;
    private broadcastMeta: StreamMeta | null = null;
    private broadcastSrtLatencyUs = SRT_LATENCY_LOW_US;
    private broadcastEncoder: ConcreteEncoderKind | null = null;
    private broadcastQuality: StreamQualityPreset | null = null;
    private initialBroadcastQuality: StreamQualityPreset | null = null;
    private broadcastVideoCodec: VideoCodecKind = "hevc";
    private relaunchCaptureForQuality: ((nextQuality: StreamQualityPreset) => void) | null = null;
    private relaunchCaptureForCodec: ((nextCodec: VideoCodecKind) => void) | null = null;
    private broadcastCaptureBackend: "ddagrab" | "gfxcapture" | "gdigrab" | "x11grab" | "override" | null = null;
    private broadcastZeroCopy = false;
    private captureFallbackReason: string | null = null;
    private audioError: string | null = null;
    private captureRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
    private ipv6: string | null = null;
    private lastError: string | null = null;

    private ffmpegCaps: FfmpegCapabilities | null = null;
    private downloadingFfmpeg = false;
    private downloadProgress = 0;

    // Streamer resources (lossless OS pipe fan-out — zero localhost UDP drops)
    private captureProc: ChildProcess | null = null;
    private audioCaptureProc: ChildProcess | null = null;
    private audioEncodeProc: ChildProcess | null = null;
    private mpegtsAudioInjector: MpegTsAudioInjector | null = null;
    private readonly viewerRelays = new Map<string, ViewerRelay>();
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
            viewerCount: this.viewerRelays.size,
            playerUrl: this.previewUiActive ? (this.previewBridge?.playerUrl ?? null) : (firstWatched?.playerUrl ?? null),
            playerToken: this.previewUiActive ? (this.previewBridge?.playerToken ?? null) : (firstWatched?.playerToken ?? null),
            previewActive: this.broadcastActive && this.previewUiActive && this.previewBridge !== null,
            previewUrl: this.previewUiActive ? (this.previewBridge?.playerUrl ?? null) : null,
            previewToken: this.previewUiActive ? (this.previewBridge?.playerToken ?? null) : null,
            streamMeta: this.broadcastMeta ?? firstWatched?.streamMeta ?? null,
            watched: watchedList,
            ffmpegReady: this.ffmpegCaps !== null,
            downloadingFfmpeg: this.downloadingFfmpeg,
            downloadProgress: this.downloadProgress,
            lastError: this.lastError,
            resolvedEncoder: this.broadcastEncoder,
            captureBackend: this.broadcastCaptureBackend,
            zeroCopy: this.broadcastZeroCopy,
            captureFallbackReason: this.captureFallbackReason,
            audioError: this.audioError,
            quality: this.broadcastQuality ?? undefined,
            videoCodec: this.broadcastActive ? this.broadcastVideoCodec : undefined,
        };
    }

    /** Steps down broadcast bitrate quality by one tier on sustained congestion (no automatic step-up). */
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
            };
        }
        if (this.broadcastVideoCodec === "h264") {
            return { changed: false, codec: "h264", codecString: DEFAULT_H264_CODEC };
        }
        this.relaunchCaptureForCodec("h264");
        return { changed: true, codec: "h264", codecString: DEFAULT_H264_CODEC };
    }

    private spawnFfmpeg(
        binaryPath: string,
        args: string[],
        io: { pipeStdin?: boolean; captureStdout?: boolean },
        onError: (err: Error) => void
    ): { proc: ChildProcess; getStderrTail: () => string } {
        const proc = spawn(binaryPath, args, {
            stdio: [io.pipeStdin ? "pipe" : "ignore", io.captureStdout ? "pipe" : "ignore", "pipe"],
            windowsHide: true,
            shell: false,
        });

        proc.stdin?.on("error", () => {
            // Ignore EPIPE when a preview or viewer relay exits while a fan-out chunk is in flight
        });

        let stderrTail = "";
        proc.stderr?.on("data", (d: Buffer) => {
            // Redact BEFORE slicing so chunk-split passphrases cannot survive boundary truncation
            stderrTail = redactSecrets(stderrTail + d.toString("utf8"));
            if (stderrTail.length > 1024) {
                stderrTail = stderrTail.slice(-1024);
            }
        });
        proc.on("error", onError);

        return { proc, getStderrTail: () => stderrTail.trim() };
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
        this.ffmpegCaps = caps;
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

    /**
     * Reusable authenticated local HTTP frame bridge:
     * Demuxes MPEG-TS (from either an SRT peer or the streamer's local UDP fan-out) into atomic
     * framed HEVC Access Units over `http://127.0.0.1:<port>/stream` with `X-Stream-Token` + Host/Origin guards.
     */
    private async createLocalHttpFrameBridge(
        ffmpegPath: string,
        mpegtsInputUrl: string,
        isAlive: () => boolean,
        onUnexpectedExit: (code: number | null, stderr: string) => void,
        pipeStdin = false
    ): Promise<LocalHttpBridge> {
        const token = randomToken(32);
        const clients = new Set<HttpClientState>();
        let latestStaticKeyframe: Buffer | null = null;

        let listenPort = 0;
        const server = http.createServer((req, res) => {
            if (req.headers.host !== `127.0.0.1:${listenPort}`) {
                res.writeHead(403);
                res.end();
                return;
            }

            const { origin } = req.headers;
            if (origin && !ALLOWED_DISCORD_ORIGINS.has(origin)) {
                res.writeHead(403);
                res.end();
                return;
            }
            if (origin) {
                res.setHeader("access-control-allow-origin", origin);
                res.setHeader("access-control-allow-methods", "GET, OPTIONS");
                res.setHeader("access-control-allow-headers", "x-stream-token");
                res.setHeader("access-control-allow-private-network", "true");
                res.setHeader("vary", "Origin");
            }
            if (req.method === "OPTIONS") {
                res.writeHead(204);
                res.end();
                return;
            }

            let pathname = "/";
            try {
                pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
            } catch {
                res.writeHead(400);
                res.end();
                return;
            }

            const providedToken = req.headers["x-stream-token"];
            if (
                req.method !== "GET" ||
                pathname !== "/stream" ||
                typeof providedToken !== "string" ||
                !timingSafeEqualStr(providedToken, token)
            ) {
                res.writeHead(401);
                res.end();
                return;
            }

            if (clients.size >= MAX_LOCAL_HTTP_CLIENTS) {
                res.writeHead(429);
                res.end();
                return;
            }

            res.socket?.setNoDelay(true);
            res.writeHead(200, {
                "content-type": "application/octet-stream",
                "cache-control": "no-store",
            });
            res.flushHeaders();
            const state: HttpClientState = { res, needsKeyframe: true };
            if (latestStaticKeyframe !== null) {
                state.needsKeyframe = false;
                res.write(latestStaticKeyframe);
            }
            clients.add(state);
            const evict = () => {
                clients.delete(state);
            };
            res.on("close", evict);
            res.on("error", evict);
        });
        server.headersTimeout = 10_000;
        server.requestTimeout = 0;

        // Bind HTTP server BEFORE spawning FFmpeg so an early FFmpeg exit can never miss its exit listener
        listenPort = await new Promise<number>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
                const addr = server.address();
                resolve(typeof addr === "object" && addr ? addr.port : 0);
            });
        });

        const closeServer = (sync: boolean) => {
            for (const c of clients) {
                try {
                    c.res.end();
                } catch {
                    // ignore
                }
            }
            clients.clear();
            server.closeAllConnections?.();
            if (sync) {
                server.close();
                return Promise.resolve();
            }
            return new Promise<void>(resolve => server.close(() => resolve()));
        };

        let proc: ChildProcess | null = null;
        let getStderrTail = () => "";
        const demuxer = new MpegTsMediaDemuxer();
        demuxer.on("error", err => {
            if (isAlive()) {
                this.lastError = `MPEG-TS demuxer error: ${err.message}`;
            }
        });

        if (!pipeStdin) {
            try {
                const spawned = this.spawnFfmpeg(
                    ffmpegPath,
                    [
                        "-hide_banner",
                        "-loglevel", "warning",
                        "-fflags", "nobuffer",
                        "-flags", "low_delay",
                        "-probesize", "5000000",
                        "-analyzeduration", "2500000",
                        "-f", "mpegts",
                        "-i", mpegtsInputUrl,
                        "-map", "0:v",
                        "-map", "0:a?",
                        "-c", "copy",
                        "-flush_packets", "1",
                        "-f", "mpegts",
                        "pipe:1",
                    ],
                    { pipeStdin: false, captureStdout: true },
                    err => {
                        if (isAlive()) {
                            onUnexpectedExit(-1, err.message);
                        }
                    }
                );
                proc = spawned.proc;
                getStderrTail = spawned.getStderrTail;
                proc.stdout!.pipe(demuxer);
            } catch (err) {
                demuxer.destroy();
                await closeServer(false);
                throw err;
            }
        }

        let sentAnyFrame = false;
        demuxer.on("data", (frame: FramedMediaPacket) => {
            sentAnyFrame = true;
            if (!frame.isAudio) {
                // Only cache when the most recent video packet itself is a keyframe; clear on any delta
                // so a late-joining client never receives a stale IDR followed by mid-GOP P-frames.
                latestStaticKeyframe = frame.isKeyframe ? frame.data : null;
            }
            for (const client of clients) {
                const { res } = client;
                if (res.writableEnded || res.destroyed) continue;

                if (frame.isAudio) {
                    if (!client.needsKeyframe && res.writableLength < 512 * 1024) {
                        res.write(frame.data);
                    }
                    continue;
                }

                if (res.writableLength >= 2 * 1024 * 1024) {
                    client.needsKeyframe = true;
                    continue;
                }
                if (client.needsKeyframe) {
                    if (!frame.isKeyframe) continue;
                    client.needsKeyframe = false;
                }
                res.write(frame.data);
            }
        });

        const close = async (sync = false) => {
            try {
                demuxer.destroy();
            } catch {
                // ignore
            }
            const killPromise = proc ? killProcessTree(proc, sync) : Promise.resolve();
            const serverPromise = closeServer(sync);
            if (!sync) {
                await Promise.all([killPromise, serverPromise]);
            }
        };

        if (proc) {
            proc.once("exit", code => {
                void closeServer(false);
                if (isAlive()) {
                    onUnexpectedExit(code, getStderrTail());
                }
            });
        }

        return {
            proc,
            server,
            playerUrl: `http://127.0.0.1:${listenPort}/stream`,
            playerToken: token,
            get hasSentFrame() {
                return sentAnyFrame;
            },
            writeMpegTs(chunk: Buffer) {
                if (!demuxer.destroyed && !demuxer.writableEnded) {
                    demuxer.write(chunk);
                }
            },
            writeAudioFrame(opusPayload: Buffer, timestampUs: bigint) {
                if (opusPayload.length === 0 || opusPayload.length > MAX_AUDIO_PACKET_BYTES) return;
                let hasReady = false;
                for (const client of clients) {
                    if (!client.res.writableEnded && !client.res.destroyed && !client.needsKeyframe) {
                        hasReady = true;
                        break;
                    }
                }
                if (!hasReady) return;
                const pkt = Buffer.allocUnsafe(FRAME_HEADER_BYTES + opusPayload.length);
                pkt.writeUInt8(FRAME_FLAG_AUDIO, 0);
                pkt.writeBigUInt64LE(timestampUs, 1);
                pkt.writeUInt32LE(opusPayload.length, 9);
                opusPayload.copy(pkt, FRAME_HEADER_BYTES);
                for (const client of clients) {
                    const { res } = client;
                    if (res.writableEnded || res.destroyed || client.needsKeyframe) continue;
                    if (res.writableLength < 512 * 1024) {
                        res.write(pkt);
                    }
                }
            },
            clearStaticKeyframe() {
                latestStaticKeyframe = null;
            },
            close,
        };
    }

    async ensureFfmpeg(customPath?: string): Promise<FfmpegCapabilities> {
        const resolved = await resolveFfmpeg(customPath);
        if (resolved) {
            this.ffmpegCaps = resolved;
            return resolved;
        }
        if (this.downloadingFfmpeg) {
            throw new Error("FFmpeg download is already in progress.");
        }
        this.downloadingFfmpeg = true;
        this.downloadProgress = 0;
        try {
            const downloaded = await downloadManagedFfmpeg(pct => {
                this.downloadProgress = pct;
            });
            this.ffmpegCaps = downloaded;
            return downloaded;
        } finally {
            this.downloadingFfmpeg = false;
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

    private async signalingFetch(
        baseUrl: string,
        keys: DerivedRoomKeys,
        subPath: string,
        init: RequestInit = {},
        extraHeaders: Record<string, string> = {},
        abortSignal?: AbortSignal
    ): Promise<Response> {
        if (!isValidSignalingUrl(baseUrl)) {
            throw new Error("Signaling URL must use https:// (or http://localhost for local dev).");
        }
        const base = new URL(baseUrl);
        const pathPrefix = base.pathname.replace(/\/+$/, "");
        const target = new URL(`${base.origin}${pathPrefix}/rooms/${keys.roomId}${subPath}`);
        if (target.origin !== base.origin) {
            throw new Error("Signaling URL origin mismatch.");
        }

        const headers = new Headers(init.headers);
        headers.set("x-room-auth", keys.roomAuth);
        for (const [k, v] of Object.entries(extraHeaders)) {
            headers.set(k, v);
        }
        if (init.body !== undefined) {
            headers.set("content-type", "application/json");
        }

        const timeoutSignal = AbortSignal.timeout(8_000);
        const signal =
            abortSignal && typeof AbortSignal.any === "function"
                ? AbortSignal.any([abortSignal, timeoutSignal])
                : abortSignal ?? timeoutSignal;

        try {
            return await fetch(target.toString(), {
                ...init,
                headers,
                redirect: "error",
                signal,
            });
        } catch (err) {
            if (abortSignal?.aborted) {
                throw new Error("Signaling request cancelled.");
            }
            const detail = err instanceof Error ? err.message : String(err);
            const isLocal =
                base.hostname === "127.0.0.1" ||
                base.hostname === "localhost" ||
                base.hostname === "::1" ||
                base.hostname === "[::1]";
            throw new Error(
                `Signaling server unreachable at ${base.origin} (${detail}).${isLocal ? " Is local-server.ts running?" : ""}`
            );
        }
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
        const fallback: IceServersResponse = {
            iceServers: [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] }],
            turnEnabled: false,
        };
        try {
            if (
                !opts ||
                typeof opts !== "object" ||
                typeof opts.signalingUrl !== "string" ||
                typeof opts.groupKey !== "string" ||
                typeof opts.channelId !== "string" ||
                !isValidSignalingUrl(opts.signalingUrl) ||
                opts.groupKey.trim().length < 12
            ) {
                return fallback;
            }
            const keys = deriveRoomKeys(opts.groupKey, opts.channelId);
            const res = await this.signalingFetch(opts.signalingUrl, keys, "/ice", { method: "POST" });
            if (!res.ok) return fallback;
            const data = (await res.json()) as Partial<IceServersResponse>;
            if (!Array.isArray(data.iceServers) || data.iceServers.length === 0) {
                return fallback;
            }
            const validated = data.iceServers
                .slice(0, 8)
                .filter((entry): entry is NonNullable<IceServersResponse["iceServers"]>[number] => {
                    if (!entry || typeof entry !== "object") return false;
                    const rawUrls = (entry as { urls?: unknown }).urls;
                    const urlsList = Array.isArray(rawUrls) ? rawUrls : typeof rawUrls === "string" ? [rawUrls] : null;
                    if (!urlsList || urlsList.length === 0 || urlsList.length > 8) return false;
                    if (!urlsList.every(u => typeof u === "string" && /^(?:stun|turns?):[A-Za-z0-9._:?=&@[\]-]{1,256}$/i.test(u))) {
                        return false;
                    }
                    const uName = (entry as { username?: unknown }).username;
                    const cred = (entry as { credential?: unknown }).credential;
                    if (uName !== undefined && typeof uName !== "string") return false;
                    if (cred !== undefined && typeof cred !== "string") return false;
                    return true;
                });
            if (validated.length > 0) {
                return {
                    iceServers: validated,
                    turnEnabled: Boolean(data.turnEnabled),
                };
            }
            return fallback;
        } catch {
            return fallback;
        }
    }

    /** Sends non-PII structured telemetry events to Cloudflare Workers Observability (never throws). */
    async sendTelemetry(opts: PollStreamOptions, events: TelemetryEvent[]): Promise<void> {
        try {
            if (
                !Array.isArray(events) ||
                events.length === 0 ||
                !opts ||
                typeof opts !== "object" ||
                typeof opts.signalingUrl !== "string" ||
                typeof opts.groupKey !== "string" ||
                typeof opts.channelId !== "string" ||
                !isValidSignalingUrl(opts.signalingUrl) ||
                opts.groupKey.trim().length < 12
            ) {
                return;
            }
            const scrubbed = events.slice(0, 20).map(ev => {
                if (!ev || typeof ev !== "object") return ev;
                const copy: TelemetryEvent = { ...ev };
                if (typeof copy.error === "string") {
                    copy.error = redactTelemetryString(copy.error, 200);
                }
                if (typeof copy.reason === "string") {
                    copy.reason = redactTelemetryString(copy.reason, 120);
                }
                return copy;
            });
            const keys = deriveRoomKeys(opts.groupKey, opts.channelId);
            await this.signalingFetch(opts.signalingUrl, keys, "/telemetry", {
                method: "POST",
                body: JSON.stringify({ events: scrubbed }),
            });
        } catch {
            // Telemetry is best-effort
        }
    }

    /** Builds authenticated WebSocket push session info for a channel or `guild:<id>` presence scope. */
    getPresenceSession(opts: PresenceRoomOptions): PresenceSessionInfo {
        if (
            !opts ||
            typeof opts !== "object" ||
            typeof opts.signalingUrl !== "string" ||
            typeof opts.groupKey !== "string" ||
            !isValidSignalingUrl(opts.signalingUrl) ||
            opts.groupKey.trim().length < 12 ||
            !isValidScopeId(opts.scopeId)
        ) {
            throw new Error("Invalid presence room parameters.");
        }
        const keys = deriveRoomKeys(opts.groupKey, opts.scopeId);
        const base = new URL(opts.signalingUrl);
        const wsProto = base.protocol === "http:" ? "ws:" : "wss:";
        const pathPrefix = base.pathname.replace(/\/+$/, "");
        return {
            wsUrl: `${wsProto}//${base.host}${pathPrefix}/rooms/${keys.roomId}/ws`,
            roomId: keys.roomId,
            roomAuth: keys.roomAuth,
        };
    }

    /** Decrypts and strictly validates raw encrypted stream records from WebSocket push or HTTP poll. */
    decryptRoomStreams(
        opts: { groupKey: string; scopeId: string },
        rawList: RawEncryptedStreamRecord[]
    ): ActiveStreamInfo[] {
        if (
            !opts ||
            typeof opts !== "object" ||
            typeof opts.groupKey !== "string" ||
            opts.groupKey.trim().length < 12 ||
            !isValidScopeId(opts.scopeId) ||
            !Array.isArray(rawList)
        ) {
            return [];
        }
        const keys = deriveRoomKeys(opts.groupKey, opts.scopeId);
        const results: ActiveStreamInfo[] = [];

        for (const item of rawList.slice(0, 16)) {
            if (
                !item ||
                typeof item !== "object" ||
                !isValidId(item.streamId) ||
                !isValidId(item.streamerId) ||
                typeof item.ciphertext !== "string" ||
                item.ciphertext.length === 0 ||
                item.ciphertext.length > 81_920
            ) {
                continue;
            }
            try {
                const aad = `${keys.roomId}:stream:${item.streamId}:${item.streamerId}`;
                const meta = decryptPayload<StreamMeta>(keys.encKey, item.ciphertext, aad);
                if (!isFreshTimestamp(meta.issuedAt) || !isValidVideoCodec(meta.codec)) {
                    continue;
                }
                meta.thumbnailDataUrl = sanitizeThumbnail(meta.thumbnailDataUrl);
                meta.channelId = isValidId(meta.channelId) ? meta.channelId : undefined;
                if (typeof meta.encoderLabel === "string") {
                    const cleanedLabel = meta.encoderLabel.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 96);
                    meta.encoderLabel = cleanedLabel || undefined;
                } else {
                    meta.encoderLabel = undefined;
                }
                results.push({
                    streamId: item.streamId,
                    streamerId: item.streamerId,
                    meta,
                    updatedAt: typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt) ? item.updatedAt : Date.now(),
                });
            } catch {
                // ignore streams failing decryption/validation
            }
        }
        return results;
    }

    /** Polls the signaling server for all active P2P streams in a channel or `guild:<id>` presence scope. */
    async pollPresenceStreams(opts: PresenceRoomOptions): Promise<ActiveStreamInfo[]> {
        if (
            !opts ||
            typeof opts !== "object" ||
            typeof opts.groupKey !== "string" ||
            typeof opts.signalingUrl !== "string" ||
            !isValidScopeId(opts.scopeId) ||
            opts.groupKey.trim().length < 12 ||
            !isValidSignalingUrl(opts.signalingUrl)
        ) {
            return [];
        }
        const keys = deriveRoomKeys(opts.groupKey, opts.scopeId);
        const res = await this.signalingFetch(opts.signalingUrl, keys, "/streams", { method: "GET" });
        if (!res.ok) {
            throw new Error(`Signaling poll failed (HTTP ${res.status}).`);
        }
        const data = (await res.json()) as {
            streams?: RawEncryptedStreamRecord[];
            stream?: RawEncryptedStreamRecord | null;
        };
        const rawList = Array.isArray(data.streams) ? data.streams : data.stream ? [data.stream] : [];
        return this.decryptRoomStreams({ groupKey: opts.groupKey, scopeId: opts.scopeId }, rawList);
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

    /** Starts screen or window capture + single-encode UDP fan-out + encrypted signaling announcement. */
    async startStreaming(opts: StartStreamOptions): Promise<EngineStatus> {
        await this.stopStreaming();
        const gen = ++this.broadcastGen;
        const abort = new AbortController();
        this.broadcastAbort = abort;
        this.lastError = null;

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
            const fps = Number.isFinite(opts.fps) ? Math.max(15, Math.min(120, Math.trunc(opts.fps))) : 60;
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
            const scaledTarget = computeScaledDimensions(opts.sourceWidth, opts.sourceHeight, resolutionPreset);
            const latencyMode: StreamLatencyMode =
                opts.latencyMode === "max_fidelity" ? "max_fidelity" : "low_latency";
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

            const streamStartNs = process.hrtime.bigint();
            const injector = audioEnabled ? new MpegTsAudioInjector() : null;
            this.mpegtsAudioInjector = injector;

            // 1. Spawn pure GPU video capture + HEVC encode process writing MPEG-TS to stdout (`pipe:1`)
            //    Completely decoupled from audio so WASAPI jitter or silence can NEVER cause video frame drops.
            type CaptureBackendKind = "ddagrab" | "gfxcapture" | "gdigrab" | "x11grab" | "override";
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
            const resolveActiveEncoderName = (codec: VideoCodecKind): string => {
                const mapped = mapEncoderForCodec(encoder, codec);
                return codec !== "h264" ||
                    !caps.availableH264Encoders ||
                    caps.availableH264Encoders.includes(mapped)
                    ? mapped
                    : "libx264";
            };
            this.broadcastEncoder = encoder;
            this.broadcastQuality = currentQuality;
            this.initialBroadcastQuality = currentQuality;
            this.broadcastVideoCodec = "hevc";
            this.captureFallbackReason = null;
            this.audioError = null;
            let ddaRecoveryCount = 0;
            let gfxRecoveryCount = 0;

            const launchCapture = (
                backend: CaptureBackendKind,
                qualityOverride?: StreamQualityPreset,
                codecOverride?: VideoCodecKind
            ): { proc: ChildProcess; getStderrTail: () => string } => {
                if (this.captureRecoveryTimer) {
                    clearTimeout(this.captureRecoveryTimer);
                    this.captureRecoveryTimer = null;
                }
                if (this.captureProc && this.captureProc.exitCode === null) {
                    const prevProc = this.captureProc;
                    this.captureProc = null;
                    void killProcessTree(prevProc, false);
                }

                const { args: captureArgs, zeroCopy } = this.buildCaptureArgs(
                    sourceKind,
                    monitorIdx,
                    windowHwnd,
                    fps,
                    encoder,
                    qualityOverride ?? currentQuality,
                    latencyMode,
                    caps,
                    backend,
                    opts.monitorBounds,
                    codecOverride ?? currentVideoCodec,
                    resolutionPreset,
                    opts.sourceWidth,
                    opts.sourceHeight
                );
                const spawned = this.spawnFfmpeg(
                    caps.binaryPath,
                    captureArgs,
                    { pipeStdin: false, captureStdout: true },
                    err => {
                        if (gen === this.broadcastGen) {
                            this.lastError = `Failed to spawn capture FFmpeg: ${err.message}`;
                            void this.stopStreaming();
                        }
                    }
                );
                const { proc } = spawned;
                this.captureProc = proc;
                this.broadcastCaptureBackend = backend;
                this.broadcastZeroCopy = zeroCopy;
                if (this.broadcastMeta) {
                    this.broadcastMeta = {
                        ...this.broadcastMeta,
                        encoderLabel: formatEncoderHardwareLabel(
                            resolveActiveEncoderName(codecOverride ?? currentVideoCodec),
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

                    if (this.viewerRelays.size > 0) {
                        const relayChunk = injector ? injector.processVideoTsChunk(toSend) : toSend;
                        for (const relay of this.viewerRelays.values()) {
                            const { stdin } = relay.process;
                            if (stdin && !stdin.destroyed && stdin.writable && stdin.writableLength < PIPE_BACKPRESSURE_LIMIT_BYTES) {
                                stdin.write(relayChunk);
                            }
                        }
                    } else {
                        injector?.reset();
                    }
                    this.previewBridge?.writeMpegTs(toSend);
                });

                proc.once("exit", code => {
                    if (this.captureProc !== proc || gen !== this.broadcastGen) return;
                    if (!this.broadcastActive) return;

                    if (backend === "ddagrab") {
                        if (gotVideoData && ddaRecoveryCount < 1) {
                            ddaRecoveryCount++;
                            this.captureFallbackReason = "ddagrab_recovered";
                            this.captureRecoveryTimer = setTimeout(() => {
                                this.captureRecoveryTimer = null;
                                if (gen === this.broadcastGen && this.broadcastActive) {
                                    activeCapture = launchCapture("ddagrab");
                                }
                            }, 350);
                            this.captureRecoveryTimer.unref?.();
                            return;
                        }
                        if (caps.hasGfxcapture) {
                            this.captureFallbackReason = "ddagrab_to_gfxcapture";
                            this.captureRecoveryTimer = setTimeout(() => {
                                this.captureRecoveryTimer = null;
                                if (gen === this.broadcastGen && this.broadcastActive) {
                                    activeCapture = launchCapture("gfxcapture");
                                }
                            }, 150);
                            this.captureRecoveryTimer.unref?.();
                            return;
                        }
                    } else if (backend === "gfxcapture" && gotVideoData && gfxRecoveryCount < 1) {
                        gfxRecoveryCount++;
                        this.captureFallbackReason = "gfxcapture_recovered";
                        this.captureRecoveryTimer = setTimeout(() => {
                            this.captureRecoveryTimer = null;
                            if (gen === this.broadcastGen && this.broadcastActive) {
                                activeCapture = launchCapture("gfxcapture");
                            }
                        }, 500);
                        this.captureRecoveryTimer.unref?.();
                        return;
                    }

                    if (code !== 0 && code !== null) {
                        this.lastError = `Capture encoder exited unexpectedly (code ${code}): ${spawned.getStderrTail()}`;
                    }
                    void this.stopStreaming();
                });

                return spawned;
            };

            let activeCapture = launchCapture(initialBackend);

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
                    const { proc: audioEncProc } = this.spawnFfmpeg(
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
                        if (gen !== this.broadcastGen) return;
                        const timestampUs = (process.hrtime.bigint() - streamStartNs) / 1000n;
                        this.previewBridge?.writeAudioFrame(opusPayload, timestampUs);
                        if (this.viewerRelays.size > 0) {
                            const tsAudio = injector.packetizeOpusPacket(opusPayload, (timestampUs * 90n) / 1000n);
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

            const buildMeta = (): StreamMeta => ({
                streamerName: opts.streamerName.slice(0, 64),
                streamerId: opts.streamerId,
                channelId: opts.channelId,
                sourceName,
                sourceKind,
                thumbnailDataUrl: this.broadcastMeta?.thumbnailDataUrl ?? safeThumb,
                codec: currentVideoCodec === "h264" ? DEFAULT_H264_CODEC : DEFAULT_HEVC_CODEC,
                encoderLabel: formatEncoderHardwareLabel(
                    resolveActiveEncoderName(currentVideoCodec),
                    this.broadcastZeroCopy,
                    safeEncoderGpu
                ),
                width: 0,
                height: 0,
                fps,
                quality: currentQuality,
                resolutionPreset,
                hasIpv6: canUseSrt,
                hasAudio: audioEnabled,
                audioCodec: audioEnabled ? "opus" : undefined,
                audioSampleRate: audioEnabled ? DEFAULT_OPUS_SAMPLE_RATE : undefined,
                audioChannels: audioEnabled ? DEFAULT_OPUS_CHANNELS : undefined,
                issuedAt: Date.now(),
            });

            const announce = async () => {
                const freshMeta = buildMeta();
                const aad = `${keys.roomId}:stream:${streamId}:${opts.streamerId}`;
                const ciphertext = encryptPayload(keys.encKey, freshMeta, aad);
                const res = await this.signalingFetch(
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
                    void this.signalingFetch(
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

            try {
                await announce();
            } catch (announceErr) {
                if (activeCapture.proc.exitCode !== null || activeCapture.proc.signalCode !== null) {
                    throw new Error(
                        `Capture encoder failed during startup (code ${activeCapture.proc.exitCode ?? "null"}): ${activeCapture.getStderrTail()}`
                    );
                }
                throw announceErr;
            }
            if (gen !== this.broadcastGen) throw new Error("Session cancelled.");
            if (
                this.broadcastCaptureBackend === "ddagrab" &&
                (activeCapture.proc.exitCode !== null || activeCapture.proc.signalCode !== null) &&
                caps.hasGfxcapture
            ) {
                this.captureFallbackReason = "ddagrab_startup_to_gfxcapture";
                activeCapture = launchCapture("gfxcapture");
                await new Promise(resolve => setTimeout(resolve, 150));
                if (gen !== this.broadcastGen) throw new Error("Session cancelled.");
            }
            if (activeCapture.proc.exitCode !== null || activeCapture.proc.signalCode !== null) {
                throw new Error(
                    `Capture encoder failed during startup (code ${activeCapture.proc.exitCode ?? "null"}): ${activeCapture.getStderrTail()}`
                );
            }

            this.broadcastActive = true;
            this.broadcastChannelId = opts.channelId;
            this.broadcastSrtLatencyUs = srtLatencyUs;
            this.ipv6 = ipv6;
            this.broadcastMeta = buildMeta();
            this.relaunchCaptureForQuality = (nextQuality: StreamQualityPreset) => {
                if (gen !== this.broadcastGen || !this.broadcastActive) return;
                currentQuality = nextQuality;
                this.broadcastQuality = nextQuality;
                if (this.broadcastMeta) {
                    this.broadcastMeta = { ...this.broadcastMeta, quality: nextQuality };
                }
                activeCapture = launchCapture(this.broadcastCaptureBackend ?? initialBackend, nextQuality);
                void announce().catch(() => {});
            };
            this.relaunchCaptureForCodec = (nextCodec: VideoCodecKind) => {
                if (gen !== this.broadcastGen || !this.broadcastActive) return;
                currentVideoCodec = nextCodec;
                this.broadcastVideoCodec = nextCodec;
                this.previewBridge?.clearStaticKeyframe();
                activeCapture = launchCapture(this.broadcastCaptureBackend ?? initialBackend, currentQuality, nextCodec);
                if (this.broadcastMeta) {
                    this.broadcastMeta = {
                        ...this.broadcastMeta,
                        codec: nextCodec === "h264" ? DEFAULT_H264_CODEC : DEFAULT_HEVC_CODEC,
                        encoderLabel: formatEncoderHardwareLabel(
                            resolveActiveEncoderName(nextCodec),
                            this.broadcastZeroCopy,
                            safeEncoderGpu
                        ),
                    };
                }
                void announce().catch(() => {});
            };

            const scheduleHeartbeat = () => {
                if (gen !== this.broadcastGen || !this.broadcastActive) return;
                this.heartbeatTimer = setTimeout(async () => {
                    try {
                        await announce();
                    } catch (err) {
                        if (gen === this.broadcastGen) {
                            this.lastError = err instanceof Error ? err.message : String(err);
                        }
                    } finally {
                        scheduleHeartbeat();
                    }
                }, HEARTBEAT_MS);
                this.heartbeatTimer.unref?.();
            };

            const scheduleJoinPoll = () => {
                if (gen !== this.broadcastGen || !this.broadcastActive) return;
                this.joinPollTimer = setTimeout(async () => {
                    try {
                        await this.pollAndAcceptJoins(caps.binaryPath, gen, abort.signal);
                    } catch (err) {
                        if (gen === this.broadcastGen) {
                            this.lastError = err instanceof Error ? err.message : String(err);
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
                this.lastError = err instanceof Error ? err.message : String(err);
                await this.stopStreaming();
            }
            throw err;
        }
    }

    /**
     * Ensures the shared zero-re-encode local HTTP framed-HEVC bridge is running for the active broadcast.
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
            const bridge = await this.createLocalHttpFrameBridge(
                this.ffmpegCaps!.binaryPath,
                "pipe:0",
                () => gen === this.broadcastGen,
                (code, stderr) => {
                    if (this.previewBridge === bridge) {
                        this.previewBridge = null;
                        this.previewUiActive = false;
                        this.webrtcHostRefCount = 0;
                        if (code !== 0 && code !== null) {
                            this.lastError = `Broadcast frame bridge exited (code ${code}): ${stderr}`;
                        }
                    }
                },
                true
            );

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
     * Opens a zero-re-encode live preview of the streamer's own HEVC stream inside Discord.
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

        const res = await this.signalingFetch(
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

    /** Closes only the streamer's local preview without interrupting live viewers (SRT or WebRTC). */
    async stopLocalPreview(): Promise<EngineStatus> {
        this.previewUiActive = false;
        await this.maybeCloseBroadcastFrameBridge();
        return this.getStatus();
    }

    private buildCaptureArgs(
        sourceKind: CaptureSourceKind,
        monitorIdx: number,
        windowHwnd: string | undefined,
        fps: number,
        encoder: ConcreteEncoderKind,
        quality: StreamQualityPreset,
        latencyMode: StreamLatencyMode,
        caps: FfmpegCapabilities,
        captureBackend: "ddagrab" | "gfxcapture" | "gdigrab" | "x11grab" | "override",
        monitorBounds?: CaptureBounds,
        videoCodec: VideoCodecKind = "hevc",
        resolution: StreamResolutionPreset = "native",
        sourceWidth?: number,
        sourceHeight?: number
    ): { args: string[]; zeroCopy: boolean } {
        const scaledTarget = computeScaledDimensions(sourceWidth, sourceHeight, resolution);
        const cpuScaleExpr = scaledTarget?.scaled
            ? `scale=w='min(iw,${scaledTarget.width})':h='min(ih,${scaledTarget.height})':force_original_aspect_ratio=decrease:force_divisible_by=2:out_color_matrix=bt709:out_range=tv:flags=bilinear`
            : "scale=trunc(iw/2)*2:trunc(ih/2)*2:out_color_matrix=bt709:out_range=tv:flags=bilinear";
        const isFidelity = latencyMode === "max_fidelity";
        const isH264 = videoCodec === "h264";
        const mappedEncoder = isH264 ? mapEncoderForCodec(encoder, "h264") : encoder;
        const actualEncoder =
            !isH264 ||
            !caps.availableH264Encoders ||
            caps.availableH264Encoders.includes(mappedEncoder)
                ? mappedEncoder
                : "libx264";
        const profile = QUALITY_PROFILES[quality] ?? QUALITY_PROFILES.high;
        const gopSec = 2;
        const gop = fps * gopSec;
        const { maxrateKbps } = profile;
        const bufsizeKbps = Math.max(2000, Math.round(maxrateKbps / (isFidelity ? 1 : 2)));

        // QSV maps BGRA to 4:4:4 (RGB4) which conflicts with `-profile:v main`/`high`; feed NV12 to QSV instead.
        const acceptsBgraDirectly =
            actualEncoder === "hevc_nvenc" ||
            actualEncoder === "h264_nvenc" ||
            actualEncoder === "hevc_amf" ||
            actualEncoder === "h264_amf";
        // Bresenham VFR token bucket with wide tolerance for arbitrary variable game framerates (30–240+ FPS)
        // and any monitor VSync grid (60/75/120/144/165/170/180/240+ Hz) without half-rate limit cycles.
        const frameIntervalSec = (1 / fps).toFixed(6);
        const triggerIntervalSec = (0.45 / fps).toFixed(6);
        const maxLagSec = (2.5 / fps).toFixed(6);
        const vfrSelectFilter = `select=if(isnan(prev_selected_t)\\,st(0\\,t)+1\\,if(gte(t\\,ld(0)+${triggerIntervalSec})\\,st(0\\,if(gt(t-ld(0)\\,${maxLagSec})\\,t\\,ld(0)+${frameIntervalSec}))+1\\,0))`;
        // gfxcapture uses event-driven FrameArrived (low overhead even at 180+ ceiling, avoids DWM MinUpdateInterval drops on 120-180 Hz).
        // ddagrab polls DXGI at 120 Hz (`time_base = 1/120` = 8.33 ms ticks > 7.50 ms trigger, preventing 65 FPS -> 37 FPS limit cycles).
        const gfxMaxFramerate = Math.min(240, Math.max(120, fps * 3));
        const ddagrabPollFps = Math.min(180, Math.max(120, fps * 2));

        let inputArgs: string[];
        let needYuv420pFlag = true;
        let useVfrOutput = false;
        let vfrDeclaredFps = fps;
        let zeroCopy = false;

        if (captureBackend === "override" && this.callbacks.captureInputOverride) {
            inputArgs = this.callbacks.captureInputOverride;
        } else if (captureBackend === "ddagrab") {
            const baseFilter = `ddagrab=output_idx=${monitorIdx}:framerate=${ddagrabPollFps}:dup_frames=0:output_fmt=bgra:allow_fallback=1,${vfrSelectFilter}`;
            useVfrOutput = true;
            vfrDeclaredFps = ddagrabPollFps;
            if (!scaledTarget?.scaled && actualEncoder !== "libx264" && caps.directD3d11DdagrabEncoders.includes(encoder)) {
                inputArgs = ["-filter_complex", baseFilter];
                needYuv420pFlag = false;
                zeroCopy = true;
            } else {
                const targetPixFmt =
                    acceptsBgraDirectly || actualEncoder === "hevc_qsv" || actualEncoder === "h264_qsv" ? "nv12" : "yuv420p";
                inputArgs = [
                    "-filter_complex",
                    `${baseFilter},hwdownload,format=bgra,${cpuScaleExpr},format=${targetPixFmt}`,
                ];
                needYuv420pFlag = false;
            }
        } else if (captureBackend === "gfxcapture") {
            // Windows Graphics Capture (FFmpeg 8.1+): capture VFR (only encoding changed frames)
            // with fixed-function bilinear scaling (and optional GPU downscale) on 99%-GPU games.
            const targetOpt = sourceKind === "window" && windowHwnd ? `hwnd=${windowHwnd}` : `monitor_idx=${monitorIdx}`;
            const gfxSizeOpt = scaledTarget?.scaled
                ? `width=${scaledTarget.width}:height=${scaledTarget.height}`
                : "width=-2:height=-2";
            const baseFilter = `gfxcapture=${targetOpt}:max_framerate=${gfxMaxFramerate}:${gfxSizeOpt}:resize_mode=scale_aspect:scale_mode=bilinear,${vfrSelectFilter}`;
            useVfrOutput = true;
            vfrDeclaredFps = gfxMaxFramerate;
            if (actualEncoder !== "libx264" && caps.directD3d11Encoders.includes(encoder)) {
                inputArgs = ["-filter_complex", baseFilter];
                needYuv420pFlag = false;
                zeroCopy = true;
            } else if (acceptsBgraDirectly || actualEncoder === "hevc_qsv" || actualEncoder === "h264_qsv") {
                inputArgs = [
                    "-filter_complex",
                    `${baseFilter},hwdownload,format=bgra,scale=out_color_matrix=bt709:out_range=tv:flags=bilinear,format=nv12`,
                ];
                needYuv420pFlag = false;
            } else {
                inputArgs = [
                    "-filter_complex",
                    `${baseFilter},hwdownload,format=bgra,scale=out_color_matrix=bt709:out_range=tv:flags=bilinear,format=yuv420p`,
                ];
            }
        } else if (captureBackend === "gdigrab") {
            if (sourceKind === "window" && windowHwnd) {
                inputArgs = [
                    "-f", "gdigrab",
                    "-framerate", String(fps),
                    "-draw_mouse", "1",
                    "-i", `hwnd=${windowHwnd}`,
                    "-vf", `${cpuScaleExpr},format=yuv420p`,
                ];
            } else {
                inputArgs = [
                    "-filter_complex",
                    `ddagrab=output_idx=${monitorIdx}:framerate=${fps},hwdownload,format=bgra,${cpuScaleExpr},format=yuv420p`,
                ];
            }
        } else {
            const display = /^:[0-9]+(?:\.[0-9]+)?$/.test(process.env.DISPLAY ?? "") ? process.env.DISPLAY! : ":0.0";
            const safeBounds = sanitizeCaptureBounds(monitorBounds);
            const x11Args: string[] = [];
            if ((actualEncoder === "hevc_vaapi" || actualEncoder === "h264_vaapi") && caps.vaapiDevice) {
                x11Args.push("-vaapi_device", caps.vaapiDevice);
            }
            x11Args.push("-f", "x11grab", "-framerate", String(fps), "-draw_mouse", "1");
            if (safeBounds) {
                x11Args.push(
                    "-video_size",
                    `${safeBounds.width}x${safeBounds.height}`,
                    "-i",
                    `${display}+${safeBounds.x},${safeBounds.y}`
                );
            } else {
                x11Args.push("-i", display);
            }
            if (actualEncoder === "hevc_vaapi" || actualEncoder === "h264_vaapi") {
                x11Args.push(
                    "-vf",
                    `${cpuScaleExpr},format=nv12,hwupload`
                );
            } else {
                x11Args.push(
                    "-vf",
                    `${cpuScaleExpr},format=yuv420p`
                );
            }
            inputArgs = x11Args;
            needYuv420pFlag = false;
        }

        const encoderArgs: string[] = [];
        if (needYuv420pFlag) {
            encoderArgs.push("-pix_fmt", "yuv420p");
        }
        if (useVfrOutput) {
            encoderArgs.push(
                "-fps_mode", "vfr",
                "-force_key_frames", `expr:isnan(prev_forced_t)+gte(t,prev_forced_t+${gopSec})`
            );
        }
        encoderArgs.push(
            "-c:v", actualEncoder,
            "-profile:v", isH264 ? "high" : "main",
            "-bf", "0",
            "-g", String(gop),
            "-color_range", "tv",
            "-colorspace", "bt709",
            "-color_primaries", "bt709",
            "-color_trc", "bt709"
        );

        // FFmpeg `select` keeps `outlink->frame_rate` equal to the upstream capture ceiling under `-fps_mode vfr`.
        // Scale bitrate caps by `vfrDeclaredFps / fps` so rate control budgets per real-time second instead
        // of dividing by 120-180 FPS, while keeping VBV buffer capacity (`bufsize`) unscaled in real-time bits.
        const hwVfrRateScale = useVfrOutput ? vfrDeclaredFps / fps : 1;
        const hwMaxrateKbps = Math.round(maxrateKbps * hwVfrRateScale);

        if (actualEncoder === "hevc_nvenc" || actualEncoder === "h264_nvenc") {
            // Keep NVENC off CUDA/3D shader cores (no spatial-aq/temporal-aq/rc-lookahead) so
            // games at 99% 3D GPU load cannot starve the dedicated NVENC hardware engine.
            // Use `-tune ll` + 1.0s VBV (`bufsize = maxrate`) to avoid 1 Hz IDR pulsing at low bitrates.
            encoderArgs.push(
                "-preset", isFidelity ? "p5" : "p4",
                "-tune", "ll",
                "-rc", "vbr",
                "-cq", String(profile.cq),
                "-b:v", "0",
                "-maxrate", `${hwMaxrateKbps}k`,
                "-bufsize", `${maxrateKbps}k`
            );
            if (actualEncoder === "hevc_nvenc") {
                encoderArgs.push("-qp_cb_offset", "-3", "-qp_cr_offset", "-3");
            }
            encoderArgs.push("-spatial-aq", "0", "-forced-idr", "1");
            if (isFidelity) {
                encoderArgs.push("-multipass", "qres");
            } else {
                encoderArgs.push("-zerolatency", "1", "-multipass", "disabled");
            }
        } else if (actualEncoder === "hevc_amf") {
            const amfTargetKbps = Math.round(hwMaxrateKbps * 0.75);
            const amfBufsizeKbps = maxrateKbps;
            const minQpP = Math.max(12, profile.cq);
            const minQpI = Math.min(28, minQpP + 2);
            const maxQpI = Math.min(36, profile.cq + 16);
            const maxQpP = Math.min(36, profile.cq + 18);
            // Disable VBAQ and Preanalysis compute shaders so VCN does not wait behind 99%-GPU 3D workloads.
            encoderArgs.push(
                "-usage", isFidelity ? "lowlatency_high_quality" : "lowlatency",
                "-quality", "balanced",
                "-rc", "vbr_peak",
                "-b:v", `${amfTargetKbps}k`,
                "-maxrate", `${hwMaxrateKbps}k`,
                "-bufsize", `${amfBufsizeKbps}k`,
                "-min_qp_i", String(minQpI),
                "-max_qp_i", String(maxQpI),
                "-min_qp_p", String(minQpP),
                "-max_qp_p", String(maxQpP),
                "-enforce_hrd", "0",
                "-skip_frame", "0",
                "-vbaq", "0",
                "-header_insertion_mode", "idr",
                "-forced_idr", "1",
                "-async_depth", isFidelity ? "4" : "2"
            );
        } else if (actualEncoder === "h264_amf") {
            const amfTargetKbps = Math.round(hwMaxrateKbps * 0.75);
            const amfBufsizeKbps = maxrateKbps;
            encoderArgs.push(
                "-usage", isFidelity ? "lowlatency_high_quality" : "lowlatency",
                "-quality", "balanced",
                "-rc", "vbr_peak",
                "-b:v", `${amfTargetKbps}k`,
                "-maxrate", `${hwMaxrateKbps}k`,
                "-bufsize", `${amfBufsizeKbps}k`,
                "-enforce_hrd", "0",
                "-vbaq", "0",
                "-forced_idr", "1",
                "-async_depth", isFidelity ? "4" : "2"
            );
        } else if (actualEncoder === "hevc_qsv" || actualEncoder === "h264_qsv") {
            // Hint gamestreaming and omit EU-heavy RDO / lookahead / P-pyramid analysis under 99% GPU load.
            encoderArgs.push(
                "-preset", isFidelity ? "faster" : "veryfast",
                "-scenario", "gamestreaming",
                "-extbrc", "1",
                "-forced_idr", "1",
                "-global_quality", String(profile.cq),
                "-maxrate", `${hwMaxrateKbps}k`,
                "-bufsize", `${bufsizeKbps}k`,
                "-async_depth", isFidelity ? "4" : "2"
            );
            if (isFidelity) {
                encoderArgs.push("-mbbrc", "1");
            } else {
                encoderArgs.push("-low_delay_brc", "1");
            }
        } else if (actualEncoder === "hevc_vaapi" || actualEncoder === "h264_vaapi") {
            const vaapiTargetKbps = Math.round(maxrateKbps * 0.75);
            encoderArgs.push(
                "-rc_mode", "VBR",
                "-b:v", `${vaapiTargetKbps}k`,
                "-maxrate", `${maxrateKbps}k`,
                "-bufsize", `${bufsizeKbps}k`,
                "-async_depth", isFidelity ? "4" : "2"
            );
        } else if (actualEncoder === "libx264") {
            encoderArgs.push(
                "-preset", isFidelity ? "veryfast" : "ultrafast",
                "-tune", "zerolatency",
                "-crf", String(profile.cq),
                "-forced-idr", "1",
                "-x264-params",
                `vbv-maxrate=${hwMaxrateKbps}:vbv-bufsize=${bufsizeKbps}:repeat-headers=1:keyint=${gop}:min-keyint=1:bframes=0`
            );
        } else {
            // Software libx265 (universal CPU fallback with Variance AQ + VBV cap)
            encoderArgs.push(
                "-preset", isFidelity ? "veryfast" : "ultrafast",
                "-tune", "zerolatency",
                "-crf", String(profile.cq),
                "-x265-params",
                `aq-mode=2:aq-strength=1.0:vbv-maxrate=${hwMaxrateKbps}:vbv-bufsize=${bufsizeKbps}:repeat-headers=1:keyint=${gop}:min-keyint=1:bframes=0`
            );
        }

        // AMD AMF HEVC writes extradata with SPS before VPS (33,34,32), which breaks `hevc_metadata`
        // if prepended via `dump_extra`; AMF HEVC's `-header_insertion_mode idr` emits spec-order headers inline.
        if (actualEncoder !== "hevc_amf") {
            encoderArgs.push("-bsf:v", "dump_extra");
        }

        return {
            args: [
                "-hide_banner",
                "-loglevel", "warning",
                ...inputArgs,
                ...encoderArgs,
                "-an",
                "-mpegts_flags", "+resend_headers",
                "-flush_packets", "1",
                "-f", "mpegts",
                "pipe:1",
            ],
            zeroCopy,
        };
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
        const res = await this.signalingFetch(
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
                    this.lastError = `Failed accepting viewer: ${err instanceof Error ? err.message : String(err)}`;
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
            killProcessTree(existing.process);
            this.reservedPorts.delete(existing.srtPort);
            this.viewerRelays.delete(viewerId);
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

        // Tier 1: Direct IPv6 SRT Rendezvous
        if (!this.ipv6 || !this.ffmpegCaps?.hasLibsrt || !isGlobalUnicastIpv6(join.ipv6, allowLoopback)) {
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
            ({ proc: relayProc } = this.spawnFfmpeg(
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
                    this.lastError = `Viewer relay spawn error: ${err.message}`;
                    if (relay && this.viewerRelays.get(viewerId) === relay) {
                        this.viewerRelays.delete(viewerId);
                        this.reservedPorts.delete(srtPort);
                    } else if (!relay) {
                        this.reservedPorts.delete(srtPort);
                    }
                }
            ));
            relay = { viewerId, srtPort, process: relayProc };
            this.viewerRelays.set(viewerId, relay);

            relayProc.once("exit", () => {
                if (relay && this.viewerRelays.get(viewerId) === relay) {
                    this.viewerRelays.delete(viewerId);
                    this.reservedPorts.delete(srtPort);
                }
            });
        } catch (err) {
            this.reservedPorts.delete(srtPort);
            if (relay && this.viewerRelays.get(viewerId) === relay) {
                this.viewerRelays.delete(viewerId);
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
            const acceptRes = await this.signalingFetch(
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
        this.lastError = null;

        const allowLoopback = Boolean(this.callbacks.forceLoopbackIpv6);

        try {
            const caps = await this.ensureFfmpeg(opts.ffmpegPath);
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
            const joinRes = await this.signalingFetch(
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

            const accept = await this.waitForAccept(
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
                accept.srtLatencyUs ?? SRT_LATENCY_LOW_US
            );
            let watchClosed = false;
            const bridge = await this.createLocalHttpFrameBridge(
                caps.binaryPath,
                srtUrl,
                () => !watchClosed,
                (code, stderr) => {
                    watchClosed = true;
                    const active = this.watchedStreams.get(opts.streamId);
                    if (active?.bridge === bridge) {
                        this.watchedStreams.delete(opts.streamId);
                        if (code !== 0 && code !== null && bridge.hasSentFrame) {
                            this.lastError = `SRT receiver ended (code ${code}): ${stderr}`;
                        }
                        void bridge.close(false).catch(() => {});
                    }
                }
            );
            const rawCloseBridge = bridge.close.bind(bridge);
            bridge.close = (sync = false) => {
                watchClosed = true;
                return rawCloseBridge(sync);
            };
            if (abort.signal.aborted || (bridge.proc && bridge.proc.exitCode !== null) || this.watchedStreams.size >= MAX_WATCHED_STREAMS) {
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
                this.lastError = err instanceof Error ? err.message : String(err);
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
            const joinRes = await this.signalingFetch(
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

            const accept = await this.waitForAccept(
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

    private async waitForAccept(
        signalingUrl: string,
        keys: DerivedRoomKeys,
        streamId: string,
        viewerId: string,
        joinNonce: string,
        viewerSecret: string,
        expectedMode: JoinTransportMode,
        allowLoopback: boolean,
        abortSignal: AbortSignal
    ): Promise<AcceptPayload> {
        const deadline = Date.now() + ACCEPT_TIMEOUT_MS;
        while (Date.now() < deadline) {
            if (abortSignal.aborted) throw new Error("Cancelled while waiting for streamer.");
            const res = await this.signalingFetch(
                signalingUrl,
                keys,
                `/accept/${encodeURIComponent(viewerId)}?streamId=${encodeURIComponent(streamId)}`,
                { method: "GET" },
                { "x-viewer-secret": viewerSecret },
                abortSignal
            );
            if (res.status === 401 || res.status === 403 || res.status === 404) {
                throw new Error(`Signaling accept rejected (HTTP ${res.status}).`);
            }
            if (res.ok) {
                const data = (await res.json()) as { accept: { ciphertext: string } | null };
                if (data.accept && typeof data.accept.ciphertext === "string") {
                    const aad = `${keys.roomId}:accept:${streamId}:${viewerId}:${joinNonce}`;
                    const parsed = decryptPayload<AcceptPayload>(keys.encKey, data.accept.ciphertext, aad);
                    const mode: JoinTransportMode = parsed.mode === "webrtc_dc" ? "webrtc_dc" : "srt_ipv6";
                    if (
                        parsed.viewerId !== viewerId ||
                        parsed.joinNonce !== joinNonce ||
                        !isFreshTimestamp(parsed.issuedAt) ||
                        mode !== expectedMode
                    ) {
                        throw new Error("Received invalid accept payload from streamer.");
                    }
                    if (mode === "webrtc_dc") {
                        if (!isValidSdp(parsed.sdpAnswer)) {
                            throw new Error("Received invalid WebRTC SDP answer.");
                        }
                        return parsed;
                    }
                    if (
                        !isGlobalUnicastIpv6(parsed.ipv6, allowLoopback) ||
                        !isValidPort(parsed.port) ||
                        !isValidPassphrase(parsed.passphrase) ||
                        (parsed.srtMode !== "rendezvous" && parsed.srtMode !== "caller")
                    ) {
                        throw new Error("Received invalid SRT accept payload from streamer.");
                    }
                    return parsed;
                }
            }
            if (abortSignal.aborted) {
                throw new Error("Cancelled while waiting for streamer.");
            }
            await new Promise<void>((resolve, reject) => {
                const onAbort = () => {
                    clearTimeout(t);
                    reject(new Error("Cancelled while waiting for streamer."));
                };
                const t = setTimeout(() => {
                    abortSignal.removeEventListener("abort", onAbort);
                    resolve();
                }, 250);
                abortSignal.addEventListener("abort", onAbort, { once: true });
            });
        }
        throw new Error("Timed out waiting for streamer to accept join request.");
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
            this.signalingFetch(
                delUrl,
                delKeys,
                `/stream?streamId=${encodeURIComponent(delStreamId)}`,
                { method: "DELETE" },
                { "x-streamer-secret": delSecret }
            ).catch(() => {});
            if (delGuildKeys) {
                this.signalingFetch(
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
        this.relaunchCaptureForQuality = null;
        this.relaunchCaptureForCodec = null;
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
