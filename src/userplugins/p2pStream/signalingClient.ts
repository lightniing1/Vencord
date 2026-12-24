/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { decryptPayload, type DerivedRoomKeys, deriveRoomKeys } from "./crypto";
import {
    type AcceptPayload,
    type ActiveStreamInfo,
    DEFAULT_STUN_ICE_SERVERS,
    DYNAMIC_FPS,
    type IceServersResponse,
    isFreshTimestamp,
    isGlobalUnicastIpv6,
    isValidId,
    isValidPassphrase,
    isValidPort,
    isValidScopeId,
    isValidSdp,
    isValidSignalingUrl,
    isValidVideoCodec,
    type JoinTransportMode,
    type PollStreamOptions,
    type PresenceRoomOptions,
    type PresenceSessionInfo,
    type RawEncryptedStreamRecord,
    redactTelemetryString,
    sanitizeViewerIds,
    type StreamMeta,
    type StreamQualityPreset,
    type TelemetryEvent,
} from "./protocol";

const VALID_QUALITIES = new Set<StreamQualityPreset>(["very_low", "low", "balanced", "high", "ultra"]);

function cleanDisplayString(raw: unknown, maxLen: number, fallback: string): string {
    if (typeof raw !== "string") return fallback;
    const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, maxLen).trim();
    return cleaned || fallback;
}

const MAX_THUMBNAIL_CHARS = 10_000;
const JPEG_DATA_URL_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;
const ACCEPT_TIMEOUT_MS = 15_000;

export function sanitizeThumbnail(raw: unknown): string | null {
    if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_THUMBNAIL_CHARS) return null;
    return JPEG_DATA_URL_RE.test(raw) ? raw : null;
}

export async function signalingFetch(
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

export async function fetchIceServers(opts: PollStreamOptions): Promise<IceServersResponse> {
    const fallback: IceServersResponse = {
        iceServers: DEFAULT_STUN_ICE_SERVERS,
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
        const res = await signalingFetch(opts.signalingUrl, keys, "/ice", { method: "POST" });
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

export async function postTelemetryEvents(opts: PollStreamOptions, events: TelemetryEvent[]): Promise<void> {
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
        await signalingFetch(opts.signalingUrl, keys, "/telemetry", {
            method: "POST",
            body: JSON.stringify({ events: scrubbed }),
        });
    } catch {
        // Telemetry is best-effort
    }
}

export function buildPresenceSession(opts: PresenceRoomOptions): PresenceSessionInfo {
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

export function decryptPresenceRecords(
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
            if (
                !meta ||
                typeof meta !== "object" ||
                !isFreshTimestamp(meta.issuedAt) ||
                !isValidVideoCodec(meta.codec) ||
                !isValidId(meta.streamerId) ||
                meta.streamerId !== item.streamerId
            ) {
                continue;
            }
            meta.streamerName = cleanDisplayString(meta.streamerName, 64, "Unknown");
            meta.sourceName = cleanDisplayString(meta.sourceName, 128, "Screen");
            meta.fps =
                meta.fps === DYNAMIC_FPS
                    ? DYNAMIC_FPS
                    : typeof meta.fps === "number" && Number.isFinite(meta.fps) && meta.fps >= 1 && meta.fps <= 480
                      ? Math.round(meta.fps)
                      : 60;
            meta.width =
                typeof meta.width === "number" && Number.isFinite(meta.width) && meta.width > 0 && meta.width <= 16384
                    ? Math.round(meta.width)
                    : 0;
            meta.height =
                typeof meta.height === "number" && Number.isFinite(meta.height) && meta.height > 0 && meta.height <= 16384
                    ? Math.round(meta.height)
                    : 0;
            meta.quality =
                typeof meta.quality === "string" && VALID_QUALITIES.has(meta.quality as StreamQualityPreset)
                    ? (meta.quality as StreamQualityPreset)
                    : undefined;
            meta.latencyMode =
                meta.latencyMode === "max_fidelity" || meta.latencyMode === "low_latency"
                    ? meta.latencyMode
                    : undefined;
            meta.hasBFrames =
                meta.hasBFrames === true ? true : meta.hasBFrames === false ? false : undefined;
            meta.windowMinimized = meta.windowMinimized === true ? true : undefined;
            meta.thumbnailDataUrl = sanitizeThumbnail(meta.thumbnailDataUrl);
            const viewers = sanitizeViewerIds(meta.viewerIds, item.streamerId);
            meta.viewerIds = viewers.length > 0 ? viewers : undefined;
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

export async function fetchPresenceStreams(opts: PresenceRoomOptions): Promise<ActiveStreamInfo[]> {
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
    const res = await signalingFetch(opts.signalingUrl, keys, "/streams", { method: "GET" });
    if (!res.ok) {
        throw new Error(`Signaling poll failed (HTTP ${res.status}).`);
    }
    const data = (await res.json()) as {
        streams?: RawEncryptedStreamRecord[];
        stream?: RawEncryptedStreamRecord | null;
    };
    const rawList = Array.isArray(data.streams) ? data.streams : data.stream ? [data.stream] : [];
    return decryptPresenceRecords({ groupKey: opts.groupKey, scopeId: opts.scopeId }, rawList);
}

export async function waitForAccept(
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
        const res = await signalingFetch(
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
