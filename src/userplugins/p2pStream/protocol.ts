/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Shared protocol types, wire framing constants, and strict input validators.
 * Pure TypeScript (no Node.js imports) so both `native.ts` and `index.tsx` can import it.
 */

export const FRAME_HEADER_BYTES = 13;
export const FRAME_FLAG_KEYFRAME = 0x01;
export const FRAME_FLAG_AUDIO = 0x02;
export const FRAME_FLAG_H264 = 0x04;
export const FRAME_FLAG_BFRAMES = 0x08;
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_AUDIO_PACKET_BYTES = 4096;
export const DEFAULT_HEVC_CODEC = "hev1.1.6.L153.90"; // Main Profile, Level 5.1 (up to 4K60)
export const DEFAULT_H264_CODEC = "avc1.640033"; // High Profile, Level 5.1 (up to 4K60)
export const DEFAULT_OPUS_SAMPLE_RATE = 48_000;
export const DEFAULT_OPUS_CHANNELS = 2;
export const DEFAULT_AUDIO_BITRATE_KBPS = 192;

export type AudioBitrateKbps = 128 | 192 | 256 | 320;

export type StreamFpsOption = 30 | 60 | 120;

export type EngineRole = "idle" | "streaming" | "watching";

export type CaptureSourceKind = "screen" | "window";

export type VideoEncoderKind = "auto" | "hevc_nvenc" | "hevc_amf" | "hevc_qsv" | "hevc_vaapi" | "libx265";

export type ConcreteEncoderKind = Exclude<VideoEncoderKind, "auto">;

export type VideoCodecKind = "hevc" | "h264";

export interface CodecSwitchResult {
    changed: boolean;
    codec: VideoCodecKind;
    codecString: string;
    hasBFrames?: boolean;
}

export function mapEncoderForCodec(hevcEncoder: ConcreteEncoderKind, codec: VideoCodecKind): string {
    if (codec === "hevc") return hevcEncoder;
    switch (hevcEncoder) {
        case "hevc_nvenc":
            return "h264_nvenc";
        case "hevc_amf":
            return "h264_amf";
        case "hevc_qsv":
            return "h264_qsv";
        case "hevc_vaapi":
            return "h264_vaapi";
        case "libx265":
            return "libx264";
    }
}

/**
 * Normalizes a raw WebGL/ANGLE `RENDERER` string into a clean GPU model name
 * (e.g. `"ANGLE (NVIDIA, NVIDIA GeForce RTX 3080 (0x00002206) Direct3D11 vs_5_0 ps_5_0, D3D11)"` -> `"NVIDIA GeForce RTX 3080"`).
 */
export function parseGpuRendererName(raw: string | null | undefined): string | null {
    if (typeof raw !== "string") return null;
    let s = raw.replace(/[\x00-\x1f\x7f]/g, "").trim();
    if (!s) return null;
    if (/swiftshader/i.test(s)) return "SwiftShader (Software)";
    if (/llvmpipe|softpipe/i.test(s)) return "llvmpipe (Software)";
    if (/microsoft basic render driver/i.test(s)) return "Basic Render Driver (Software)";
    if (/^WebKit WebGL$/i.test(s) || /^Google Inc\.$/i.test(s)) return null;

    if (/^ANGLE\s*\(/i.test(s) && s.endsWith(")")) {
        const inner = s.slice(s.indexOf("(") + 1, -1).trim();
        const segments: string[] = [];
        let depth = 0;
        let segStart = 0;
        for (let i = 0; i < inner.length; i++) {
            const ch = inner[i];
            if (ch === "(") depth++;
            else if (ch === ")" && depth > 0) depth--;
            else if (ch === "," && depth === 0) {
                segments.push(inner.slice(segStart, i).trim());
                segStart = i + 1;
            }
        }
        segments.push(inner.slice(segStart).trim());

        if (segments.length >= 3) {
            s = segments[1];
        } else if (segments.length === 2) {
            s = segments[0];
        } else {
            s = inner;
        }
    }

    const cleaned = s
        .replace(/\s+Direct3D\d+.*$/i, "")
        .replace(/\s+D3D\d+.*$/i, "")
        .replace(/\s+OpenGL.*$/i, "")
        .replace(/\s+Vulkan.*$/i, "")
        .replace(/\s+Metal.*$/i, "")
        .replace(/\s*\(0x[0-9a-f]+\)/gi, "")
        .replace(
            /\s*\((?:radeonsi|navi\d*|raven|renoir|cezanne|rembrandt|raphael|phoenix|polaris\d*|vega\d*|LLVM|DRM|TGL|ADL|RPL|MTL|Gen\d+)[^)]*\)/gi,
            ""
        )
        .replace(/\((?:R|TM)\)/gi, "")
        .replace(/^Mesa\s+/i, "")
        .replace(/\s{2,}/g, " ")
        .trim()
        .slice(0, 64)
        .trim();

    return cleaned || null;
}

const ENCODER_HW_SPECS: Record<
    string,
    { base: string; vendorPrefix: string; vendorRe: RegExp }
> = {
    hevc_nvenc: {
        base: "NVIDIA NVENC",
        vendorPrefix: "NVIDIA ",
        vendorRe: /nvidia|geforce|rtx|gtx|quadro|tesla/i,
    },
    h264_nvenc: {
        base: "NVIDIA NVENC",
        vendorPrefix: "NVIDIA ",
        vendorRe: /nvidia|geforce|rtx|gtx|quadro|tesla/i,
    },
    hevc_amf: {
        base: "AMD AMF",
        vendorPrefix: "AMD ",
        vendorRe: /amd|radeon|rx\s*\d|vega/i,
    },
    h264_amf: {
        base: "AMD AMF",
        vendorPrefix: "AMD ",
        vendorRe: /amd|radeon|rx\s*\d|vega/i,
    },
    hevc_qsv: {
        base: "Intel QSV",
        vendorPrefix: "Intel ",
        vendorRe: /intel|uhd|iris|arc|hd graphics/i,
    },
    h264_qsv: {
        base: "Intel QSV",
        vendorPrefix: "Intel ",
        vendorRe: /intel|uhd|iris|arc|hd graphics/i,
    },
    hevc_vaapi: {
        base: "VA-API",
        vendorPrefix: "",
        vendorRe: /amd|radeon|intel|uhd|iris|arc|nvidia|geforce/i,
    },
    h264_vaapi: {
        base: "VA-API",
        vendorPrefix: "",
        vendorRe: /amd|radeon|intel|uhd|iris|arc|nvidia|geforce/i,
    },
};

/**
 * Formats a concise human-readable encoder hardware badge for Stream Info HUD
 * (e.g. `"NVIDIA NVENC (Zero-Copy) · GeForce RTX 3080"`), guarding against
 * dual-GPU mismatches where WebGL runs on a different vendor than the encoder.
 */
export function formatEncoderHardwareLabel(
    encoder: string,
    zeroCopy = false,
    gpuName?: string | null
): string {
    if (encoder === "libx265") return "CPU Software (x265)";
    if (encoder === "libx264") return "CPU Software (x264)";
    const spec = ENCODER_HW_SPECS[encoder];
    if (!spec) return encoder.slice(0, 48);

    let label = zeroCopy ? `${spec.base} (Zero-Copy)` : spec.base;
    const cleanGpu = parseGpuRendererName(gpuName);
    if (cleanGpu && !cleanGpu.includes("(Software)") && spec.vendorRe.test(cleanGpu)) {
        let displayGpu = cleanGpu;
        if (spec.vendorPrefix && cleanGpu.toLowerCase().startsWith(spec.vendorPrefix.toLowerCase())) {
            const trimmedGpu = cleanGpu.slice(spec.vendorPrefix.length).trim();
            if (trimmedGpu) displayGpu = trimmedGpu;
        }
        label = `${label} · ${displayGpu}`;
    }
    return label.slice(0, 96);
}

export interface CaptureBounds {
    x: number;
    y: number;
    width: number;
    height: number;
}

export type StreamQualityPreset = "very_low" | "low" | "balanced" | "high" | "ultra";

export type StreamResolutionPreset = "720p" | "1080p" | "1440p" | "4k" | "native";

export const RESOLUTION_CAPS: Record<Exclude<StreamResolutionPreset, "native">, { width: number; height: number }> = {
    "720p": { width: 1280, height: 720 },
    "1080p": { width: 1920, height: 1080 },
    "1440p": { width: 2560, height: 1440 },
    "4k": { width: 3840, height: 2160 },
};

export const FPS_OPTIONS: Array<{ label: string; value: StreamFpsOption }> = [
    { label: "30 FPS", value: 30 },
    { label: "60 FPS", value: 60 },
    { label: "120 FPS", value: 120 },
];

export const RESOLUTION_OPTIONS: Array<{ label: string; value: StreamResolutionPreset }> = [
    { label: "720p", value: "720p" },
    { label: "1080p", value: "1080p" },
    { label: "1440p", value: "1440p" },
    { label: "4K", value: "4k" },
    { label: "Native (Recommended)", value: "native" },
];

export const QUALITY_OPTIONS: Array<{ label: string; value: StreamQualityPreset }> = [
    { label: "Very Low (Up to 4 Mbps)", value: "very_low" },
    { label: "Low (Up to 7 Mbps)", value: "low" },
    { label: "Balanced (Up to 12 Mbps)", value: "balanced" },
    { label: "High (Up to 20 Mbps)", value: "high" },
    { label: "Ultra (Up to 35 Mbps)", value: "ultra" },
];

export const LATENCY_OPTIONS: Array<{ label: string; value: StreamLatencyMode }> = [
    { label: "Max Fidelity (Higher Quality)", value: "max_fidelity" },
    { label: "Low Latency (Fastest)", value: "low_latency" },
];

export const DEFAULT_STUN_ICE_SERVERS: IceServerConfig[] = [
    { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] },
];

/**
 * Computes aspect-preserving even dimensions capped to `preset` without ever upscaling smaller sources.
 * Returns `null` when `preset === "native"`.
 */
export function computeScaledDimensions(
    srcWidth: number | undefined,
    srcHeight: number | undefined,
    preset: StreamResolutionPreset
): { width: number; height: number; scaled: boolean } | null {
    if (preset === "native") return null;
    const cap = RESOLUTION_CAPS[preset];
    if (!cap) return null;
    if (
        typeof srcWidth === "number" &&
        typeof srcHeight === "number" &&
        Number.isFinite(srcWidth) &&
        Number.isFinite(srcHeight) &&
        srcWidth > 0 &&
        srcHeight > 0
    ) {
        if (srcWidth <= cap.width && srcHeight <= cap.height) {
            return {
                width: Math.max(2, Math.floor(srcWidth / 2) * 2),
                height: Math.max(2, Math.floor(srcHeight / 2) * 2),
                scaled: false,
            };
        }
        const ratio = Math.min(cap.width / srcWidth, cap.height / srcHeight);
        return {
            width: Math.max(2, Math.floor((srcWidth * ratio) / 2) * 2),
            height: Math.max(2, Math.floor((srcHeight * ratio) / 2) * 2),
            scaled: true,
        };
    }
    return { width: cap.width, height: cap.height, scaled: true };
}

/**
 * Computes the even target encoded dimensions for a live window given its DPI-aware client rect.
 * Returns `null` when minimized or smaller than 64×64.
 */
export function computeWindowTargetDimensions(
    clientWidth: number | undefined,
    clientHeight: number | undefined,
    preset: StreamResolutionPreset
): { width: number; height: number } | null {
    if (
        typeof clientWidth !== "number" ||
        typeof clientHeight !== "number" ||
        !Number.isFinite(clientWidth) ||
        !Number.isFinite(clientHeight) ||
        clientWidth < 64 ||
        clientHeight < 64
    ) {
        return null;
    }
    if (preset === "native") {
        return {
            width: Math.max(2, Math.floor(clientWidth / 2) * 2),
            height: Math.max(2, Math.floor(clientHeight / 2) * 2),
        };
    }
    const scaled = computeScaledDimensions(clientWidth, clientHeight, preset);
    return scaled ? { width: scaled.width, height: scaled.height } : null;
}

/** Returns true when a window resize changes target encoded dimensions by at least 4 px on either axis. */
export function shouldRelaunchForWindowResize(
    prev: { width: number; height: number } | null,
    next: { width: number; height: number } | null
): boolean {
    if (!next) return false;
    if (!prev) return true;
    return Math.abs(next.width - prev.width) >= 4 || Math.abs(next.height - prev.height) >= 4;
}

export interface VoiceStateUpdateLike {
    userId?: string;
    guildId?: string | null;
    channelId?: string | null;
    selfStream?: boolean;
    discoverable?: boolean;
}

/**
 * Returns a non-mutating copy of a Discord VOICE_STATE_UPDATES action with `selfStream: true`
 * for any user currently tracked in `managedKeys` who is still in that voice channel, so
 * muting/unmuting or deafening never wipes P2PStream entries from ApplicationStreamingStore.
 */
export function filterManagedVoiceStateUpdates<T extends { voiceStates?: VoiceStateUpdateLike[] }>(
    action: T,
    managedKeys: ReadonlySet<string>
): T {
    if (managedKeys.size === 0 || !Array.isArray(action?.voiceStates) || action.voiceStates.length === 0) {
        return action;
    }
    let changed = false;
    const nextStates = action.voiceStates.map(vs => {
        if (!vs || vs.selfStream || !vs.userId || !vs.channelId) return vs;
        const guildId = vs.guildId ?? null;
        const streamKey = guildId
            ? `guild:${guildId}:${vs.channelId}:${vs.userId}`
            : `call:${vs.channelId}:${vs.userId}`;
        if (!managedKeys.has(streamKey)) return vs;
        changed = true;
        return { ...vs, selfStream: true, discoverable: true };
    });
    return changed ? { ...action, voiceStates: nextStates } : action;
}

export const QUALITY_LABELS: Record<StreamQualityPreset, string> = {
    very_low: "Very Low (4 Mbps)",
    low: "Low (7 Mbps)",
    balanced: "Balanced (12 Mbps)",
    high: "High Fidelity (20 Mbps)",
    ultra: "Ultra (35 Mbps)",
};

export const QUALITY_MAXRATE_KBPS: Record<StreamQualityPreset, number> = {
    very_low: 4_000,
    low: 7_000,
    balanced: 12_000,
    high: 20_000,
    ultra: 35_000,
};

export const QUALITY_RANK: Record<StreamQualityPreset, number> = {
    very_low: 0,
    low: 1,
    balanced: 2,
    high: 3,
    ultra: 4,
};

// Keep index 0..3 unchanged for backward wire compatibility with existing clients; append new presets.
const QUALITY_CODES: readonly StreamQualityPreset[] = ["low", "balanced", "high", "ultra", "very_low"];

export function nextLowerQuality(q: StreamQualityPreset): StreamQualityPreset | null {
    switch (q) {
        case "ultra":
            return "high";
        case "high":
            return "balanced";
        case "balanced":
            return "low";
        case "low":
            return "very_low";
        case "very_low":
            return null;
    }
}

export function nextHigherQuality(q: StreamQualityPreset): StreamQualityPreset | null {
    switch (q) {
        case "very_low":
            return "low";
        case "low":
            return "balanced";
        case "balanced":
            return "high";
        case "high":
            return "ultra";
        case "ultra":
            return null;
    }
}

export function encodeQualityCode(q: StreamQualityPreset): number {
    const idx = QUALITY_CODES.indexOf(q);
    return idx >= 0 ? idx : 2;
}

export function decodeQualityCode(code: number): StreamQualityPreset | null {
    return Number.isInteger(code) && code >= 0 && code < QUALITY_CODES.length ? QUALITY_CODES[code] : null;
}

export interface QualityStepDownResult {
    changed: boolean;
    fromQuality: StreamQualityPreset | null;
    toQuality: StreamQualityPreset | null;
}

export type StreamLatencyMode = "low_latency" | "max_fidelity";

export type TransportTier = "tier1_ipv6_srt" | "tier2_ice_p2p" | "tier3_ice_turn" | "preview";

export type JoinTransportMode = "srt_ipv6" | "webrtc_dc";

export interface IceServerConfig {
    urls: string | string[];
    username?: string;
    credential?: string;
}

export interface IceServersResponse {
    iceServers: IceServerConfig[];
    turnEnabled: boolean;
}

export interface TelemetryEvent {
    ts: number;
    event: string;
    role?: "streamer" | "viewer";
    session?: string;
    tier?: TransportTier;
    fromTier?: TransportTier;
    toTier?: TransportTier;
    reason?: string;
    error?: string;
    candidateLocal?: string;
    candidateRemote?: string;
    protocol?: string;
    encoder?: string;
    codec?: string;
    sourceKind?: string;
    quality?: string;
    latencyMode?: string;
    resolution?: string;
    iceState?: string;
    fps?: number;
    rttMs?: number;
    connectMs?: number;
    droppedFrames?: number;
    decoderRecoveries?: number;
    decodeQueueDrops?: number;
    decodeQueuePeak?: number;
    bufferedBytes?: number;
    viewerCount?: number;
    durationSec?: number;
    hasIpv6?: boolean;
    hasAudio?: boolean;
    zeroCopy?: boolean;
    turnEnabled?: boolean;
    ok?: boolean;
}

export interface PendingWebRtcJoin {
    streamId: string;
    viewerId: string;
    joinNonce: string;
    sdpOffer: string;
    supportsHevc?: boolean;
}

export interface WebRtcWatchOptions {
    signalingUrl: string;
    groupKey: string;
    channelId: string;
    viewerId: string;
    streamId: string;
    sdpOffer: string;
    supportsHevc?: boolean;
}

export interface HardwareCapabilitiesInfo {
    ffmpegReady: boolean;
    audioHelperReady?: boolean;
    hasPulseAudio?: boolean;
    hasGfxcapture: boolean;
    hasDdagrab?: boolean;
    workingEncoders: ConcreteEncoderKind[];
    directD3d11Encoders: ConcreteEncoderKind[];
    directD3d11DdagrabEncoders?: ConcreteEncoderKind[];
    recommendedEncoder: ConcreteEncoderKind;
}

export interface CaptureSource {
    id: string;
    kind: CaptureSourceKind;
    name: string;
    displayIndex?: number;
    windowHwnd?: string;
    width?: number;
    height?: number;
    bounds?: CaptureBounds;
    primary?: boolean;
    minimized?: boolean;
    thumbnailDataUrl: string | null;
    appIconDataUrl: string | null;
}

export interface StreamMeta {
    streamerName: string;
    streamerId: string;
    channelId?: string;
    sourceName: string;
    sourceKind: CaptureSourceKind;
    /** Small E2E-encrypted JPEG data URL for Discord's native hover-over-LIVE preview popout */
    thumbnailDataUrl?: string | null;
    /** E2E-encrypted Discord user IDs currently watching the stream (SRT + WebRTC combined). */
    viewerIds?: string[];
    codec: string;
    encoderLabel?: string;
    width: number;
    height: number;
    fps: number;
    quality?: StreamQualityPreset;
    resolutionPreset?: StreamResolutionPreset;
    latencyMode?: StreamLatencyMode;
    /** True when the host's active encoder is emitting bidirectional B-frames (e.g. Max Fidelity on supported GPUs). */
    hasBFrames?: boolean;
    /** True when the host's shared application window is currently minimized. */
    windowMinimized?: boolean;
    /** True when the streamer has a global unicast IPv6 address capable of Tier 1 SRT Rendezvous. */
    hasIpv6?: boolean;
    hasAudio?: boolean;
    audioCodec?: string;
    audioSampleRate?: number;
    audioChannels?: number;
    issuedAt: number;
}

export interface JoinPayload {
    mode?: JoinTransportMode;
    viewerId: string;
    ipv6?: string;
    sdpOffer?: string;
    supportsHevc?: boolean;
    joinNonce: string;
    issuedAt: number;
}

export interface AcceptPayload {
    mode?: JoinTransportMode;
    viewerId: string;
    ipv6?: string;
    port?: number;
    passphrase?: string;
    srtMode?: "rendezvous" | "caller";
    srtLatencyUs?: number;
    sdpAnswer?: string;
    joinNonce: string;
    issuedAt: number;
}

export interface ActiveStreamInfo {
    streamId: string;
    streamerId: string;
    meta: StreamMeta;
    updatedAt: number;
}

export interface LocalPlayerEndpoint {
    playerUrl: string;
    playerToken: string;
}

export interface WatchedStreamStatus {
    streamId: string;
    streamerId: string;
    channelId: string;
    playerUrl: string;
    playerToken: string;
    streamMeta: StreamMeta;
}

export interface EngineStatus {
    role: EngineRole;
    streaming: boolean;
    channelId: string | null;
    streamId: string | null;
    ipv6: string | null;
    viewerCount: number;
    srtViewerIds?: string[];
    playerUrl: string | null;
    playerToken: string | null;
    previewActive: boolean;
    previewUrl: string | null;
    previewToken: string | null;
    streamMeta: StreamMeta | null;
    watched: WatchedStreamStatus[];
    ffmpegReady: boolean;
    ffmpegNeedsUpgrade?: boolean;
    downloadingFfmpeg: boolean;
    downloadProgress: number;
    lastError: string | null;
    lastErrorRole?: "streamer" | "viewer" | null;
    lastStopReason?: string | null;
    resolvedEncoder?: ConcreteEncoderKind | null;
    captureBackend?: "ddagrab" | "gfxcapture" | "gdigrab" | "x11grab" | "override" | null;
    zeroCopy?: boolean;
    captureFallbackReason?: string | null;
    audioError?: string | null;
    quality?: StreamQualityPreset;
    initialQuality?: StreamQualityPreset;
    videoCodec?: VideoCodecKind;
    windowMinimized?: boolean;
}

export interface StartStreamOptions {
    signalingUrl: string;
    groupKey: string;
    channelId: string;
    guildId?: string | null;
    guildGroupKey?: string;
    streamerId: string;
    streamerName: string;
    sourceKind: CaptureSourceKind;
    sourceName: string;
    /** Optional Electron desktopCapturer source ID from Discord's native Go Live picker (`screen:...` or `window:<hwnd>:0`) */
    sourceId?: string;
    thumbnailDataUrl?: string | null;
    monitorIndex?: number;
    monitorBounds?: CaptureBounds;
    windowHwnd?: string;
    fps: number;
    encoder: VideoEncoderKind;
    encoderGpu?: string;
    quality?: StreamQualityPreset;
    resolution?: StreamResolutionPreset;
    sourceWidth?: number;
    sourceHeight?: number;
    latencyMode?: StreamLatencyMode;
    enableAudio?: boolean;
    captureCursor?: boolean;
    audioBitrateKbps?: AudioBitrateKbps;
    ffmpegPath?: string;
}

export interface WatchStreamOptions {
    signalingUrl: string;
    groupKey: string;
    channelId: string;
    viewerId: string;
    streamId: string;
    streamMeta: StreamMeta;
    supportsHevc?: boolean;
    ffmpegPath?: string;
}

export interface PollStreamOptions {
    signalingUrl: string;
    groupKey: string;
    channelId: string;
}

export interface PresenceRoomOptions {
    signalingUrl: string;
    groupKey: string;
    scopeId: string;
}

export interface PresenceSessionInfo {
    wsUrl: string;
    roomId: string;
    roomAuth: string;
}

export interface RawEncryptedStreamRecord {
    streamId: string;
    streamerId: string;
    ciphertext: string;
    updatedAt: number;
}

const PASSPHRASE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SCOPE_ID_RE = /^[A-Za-z0-9_:-]{1,64}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const VIDEO_CODEC_RE = /^(?:hev1|avc1)\.[0-9A-Za-z.]{1,32}$/;
const HWND_HEX_RE = /^0x[0-9a-fA-F]{1,16}$/;

export function isValidId(value: unknown): value is string {
    return typeof value === "string" && ID_RE.test(value);
}

/** Deduplicates and validates viewer user IDs, optionally excluding the streamer and capping count. */
export function sanitizeViewerIds(raw: unknown, excludeStreamerId?: string, maxCount = 16): string[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of raw) {
        if (!isValidId(entry) || entry === excludeStreamerId || seen.has(entry)) continue;
        seen.add(entry);
        out.push(entry);
        if (out.length >= maxCount) break;
    }
    return out;
}

export function isValidScopeId(value: unknown): value is string {
    return typeof value === "string" && SCOPE_ID_RE.test(value);
}

export function isValidNonce(value: unknown): value is string {
    return typeof value === "string" && NONCE_RE.test(value);
}

export function isValidPort(port: unknown): port is number {
    return typeof port === "number" && Number.isInteger(port) && port >= 1024 && port <= 65535;
}

export function isValidPassphrase(pass: unknown): pass is string {
    return typeof pass === "string" && PASSPHRASE_RE.test(pass);
}

export function isValidVideoCodec(codec: unknown): codec is string {
    return typeof codec === "string" && VIDEO_CODEC_RE.test(codec);
}

export function isValidWindowHwnd(hwnd: unknown): hwnd is string {
    return typeof hwnd === "string" && HWND_HEX_RE.test(hwnd);
}

export function isValidSdp(sdp: unknown): sdp is string {
    return (
        typeof sdp === "string" &&
        sdp.length >= 32 &&
        sdp.length <= 24_576 &&
        !sdp.includes("\0") &&
        sdp.startsWith("v=0") &&
        /^m=application /m.test(sdp) &&
        /^a=fingerprint:/m.test(sdp) &&
        !/^m=(?:audio|video) /m.test(sdp)
    );
}

/** Strips IPv4, IPv6, user home paths, and secret/passphrase tokens before client telemetry egress. */
export function redactTelemetryString(raw: string, maxLen: number): string {
    return raw
        .replace(/(?:passphrase|credential|token|secret)(?:=|%3d)[^&\s'"\]]+/gi, "[REDACTED]")
        .replace(/[A-Za-z]:\\Users\\[^\\\s"']+/gi, "[path]")
        .replace(/\/(?:Users|home)\/[^/\s"']+/g, "[path]")
        .replace(
            /(?<![0-9a-f:])\[?(?:(?:[0-9a-f]{1,4}:){1,7}(?::?(?:\d{1,3}\.){3}\d{1,3}|:[0-9a-f]{1,4}|:(?![0-9a-f:]))+|::(?:[0-9a-f]{1,4}:){0,5}(?:(?:\d{1,3}\.){3}\d{1,3}|[0-9a-f]{1,4})?)(?:%[0-9a-z_.-]+)?\]?/gi,
            "[ipv6]"
        )
        .replace(/(?<![0-9.])(?:\d{1,3}\.){3}\d{1,3}(?![0-9.])/g, "[ipv4]")
        .slice(0, maxLen);
}

export function isFreshTimestamp(issuedAt: unknown, maxSkewMs = 60_000, now = Date.now()): boolean {
    return typeof issuedAt === "number" && Number.isFinite(issuedAt) && Math.abs(now - issuedAt) <= maxSkewMs;
}

/**
 * Parses an IPv6 literal into its 8 16-bit groups and verifies it is strictly in Global Unicast `2000::/3`
 * (rejecting `::`, `::1`, IPv4-mapped `::ffff:*`, link-local `fe80::/10`, ULA `fc00::/7`, multicast `ff00::/8`,
 * and documentation/Teredo/6to4 special ranges). Only permits `::1` when `allowLoopback === true`.
 */
export function isGlobalUnicastIpv6(raw: unknown, allowLoopback = false): raw is string {
    if (typeof raw !== "string" || raw.length === 0 || raw.length > 45) return false;
    if (raw.includes("%") || raw.includes(".")) return false;

    if (allowLoopback && raw === "::1") return true;

    const parts = raw.split("::");
    if (parts.length > 2) return false;

    const left = parts[0] ? parts[0].split(":") : [];
    const right = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
    if (parts.length === 1 && left.length !== 8) return false;
    if (parts.length === 2 && left.length + right.length >= 8) return false;

    const hexRe = /^[0-9a-fA-F]{1,4}$/;
    const groups: number[] = [];
    for (const g of left) {
        if (!hexRe.test(g)) return false;
        groups.push(parseInt(g, 16));
    }
    if (parts.length === 2) {
        const missing = 8 - (left.length + right.length);
        for (let i = 0; i < missing; i++) groups.push(0);
        for (const g of right) {
            if (!hexRe.test(g)) return false;
            groups.push(parseInt(g, 16));
        }
    }
    if (groups.length !== 8) return false;

    const first = groups[0];
    if ((first & 0xe000) !== 0x2000) return false;
    if (first === 0x2001 && (groups[1] === 0x0000 || groups[1] === 0x0db8)) return false;
    if (first === 0x2002) return false;

    return true;
}

export function isValidSignalingUrl(raw: string): boolean {
    if (typeof raw !== "string" || raw.includes("\\")) return false;
    try {
        const u = new URL(raw);
        if (u.username || u.password || u.search || u.hash) return false;
        if (u.pathname.startsWith("//")) return false;
        if (u.protocol === "https:") return true;
        if (
            u.protocol === "http:" &&
            (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1" || u.hostname === "[::1]")
        ) {
            return true;
        }
        return false;
    } catch {
        return false;
    }
}
