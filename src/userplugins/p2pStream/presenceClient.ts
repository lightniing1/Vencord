/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
    type ActiveStreamInfo,
    type PresenceSessionInfo,
    type RawEncryptedStreamRecord,
} from "./protocol";

export interface PresenceWebSocketLike {
    readonly readyState: number;
    onopen: ((ev?: unknown) => void) | null;
    onmessage: ((ev: { data: unknown }) => void) | null;
    onerror: ((ev?: unknown) => void) | null;
    onclose: ((ev?: unknown) => void) | null;
    send(data: string): void;
    close(code?: number, reason?: string): void;
}

export interface RoomPresenceClientOptions {
    connect: () => Promise<PresenceSessionInfo>;
    decrypt: (raw: RawEncryptedStreamRecord[]) => Promise<ActiveStreamInfo[]>;
    pollHttp: () => Promise<ActiveStreamInfo[]>;
    onStreams: (streams: ActiveStreamInfo[], source: "ws" | "http") => void;
    httpFallbackIntervalMs: number;
    pingIntervalMs?: number;
    pongTimeoutMs?: number;
    webSocketFactory?: (url: string, protocols: string[]) => PresenceWebSocketLike;
}

const WS_SUBPROTOCOL = "p2pstream-v1";
const RECONNECT_BACKOFF_MS = [5_000, 15_000, 45_000, 120_000] as const;

/**
 * Push-first WebSocket presence subscriber backed by Cloudflare Durable Object Hibernation,
 * with automatic exponential reconnect and HTTP polling fallback if `wss://` is blocked.
 */
export class RoomPresenceClient {
    private readonly opts: RoomPresenceClientOptions;
    private readonly pingIntervalMs: number;
    private readonly pongTimeoutMs: number;
    private ws: PresenceWebSocketLike | null = null;
    private pingTimer: ReturnType<typeof setInterval> | null = null;
    private pongTimer: ReturnType<typeof setTimeout> | null = null;
    private stableTimer: ReturnType<typeof setTimeout> | null = null;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private httpTimer: ReturnType<typeof setTimeout> | null = null;
    private backoffIdx = 0;
    private gen = 0;
    private msgSeq = 0;
    private closed = false;
    private inHttpFallback = false;

    constructor(opts: RoomPresenceClientOptions) {
        this.opts = opts;
        this.pingIntervalMs = opts.pingIntervalMs ?? 45_000;
        this.pongTimeoutMs = opts.pongTimeoutMs ?? 15_000;
    }

    start(): void {
        if (this.closed) return;
        this.connectWs();
    }

    private clearWsTimers(): void {
        if (this.pingTimer) {
            clearInterval(this.pingTimer);
            this.pingTimer = null;
        }
        if (this.pongTimer) {
            clearTimeout(this.pongTimer);
            this.pongTimer = null;
        }
        if (this.stableTimer) {
            clearTimeout(this.stableTimer);
            this.stableTimer = null;
        }
    }

    private clearAllTimers(): void {
        this.clearWsTimers();
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.httpTimer) {
            clearTimeout(this.httpTimer);
            this.httpTimer = null;
        }
    }

    private stopHttpFallback(): void {
        this.inHttpFallback = false;
        if (this.httpTimer) {
            clearTimeout(this.httpTimer);
            this.httpTimer = null;
        }
    }

    private enterHttpFallback(myGen: number): void {
        if (this.closed || myGen !== this.gen) return;
        if (this.inHttpFallback) return;
        this.inHttpFallback = true;

        const tick = async () => {
            if (this.closed || myGen !== this.gen || !this.inHttpFallback) return;
            try {
                const list = await this.opts.pollHttp();
                if (this.closed || myGen !== this.gen || !this.inHttpFallback) return;
                this.opts.onStreams(list, "http");
            } catch {
                // Keep retrying until WS reconnects or client closes
            } finally {
                if (!this.closed && myGen === this.gen && this.inHttpFallback) {
                    this.httpTimer = setTimeout(() => {
                        void tick();
                    }, this.opts.httpFallbackIntervalMs);
                }
            }
        };

        void tick();
    }

    private scheduleReconnect(myGen: number): void {
        if (this.closed || myGen !== this.gen || this.reconnectTimer) return;
        const delayMs = RECONNECT_BACKOFF_MS[Math.min(this.backoffIdx, RECONNECT_BACKOFF_MS.length - 1)];
        this.backoffIdx = Math.min(this.backoffIdx + 1, RECONNECT_BACKOFF_MS.length - 1);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.closed && myGen === this.gen) {
                this.connectWs();
            }
        }, delayMs);
    }

    private createWebSocket(url: string, protocols: string[]): PresenceWebSocketLike {
        if (this.opts.webSocketFactory) {
            return this.opts.webSocketFactory(url, protocols);
        }
        const Ctor = (globalThis as { WebSocket?: new (url: string, protocols?: string | string[]) => PresenceWebSocketLike })
            .WebSocket;
        if (typeof Ctor !== "function") {
            throw new Error("WebSocket API is unavailable in this environment.");
        }
        return new Ctor(url, protocols);
    }

    private connectWs(): void {
        if (this.closed) return;
        const myGen = ++this.gen;
        this.clearWsTimers();
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.ws) {
            try {
                this.ws.onopen = null;
                this.ws.onmessage = null;
                this.ws.onerror = null;
                this.ws.onclose = null;
                this.ws.close(1000, "reconnect");
            } catch {
                // ignore
            }
            this.ws = null;
        }

        void (async () => {
            try {
                const session = await this.opts.connect();
                if (this.closed || myGen !== this.gen) return;

                const sock = this.createWebSocket(session.wsUrl, [WS_SUBPROTOCOL, `auth.${session.roomAuth}`]);
                this.ws = sock;

                let handedOffFailure = false;
                const handleFailure = () => {
                    if (handedOffFailure || this.closed || myGen !== this.gen || this.ws !== sock) return;
                    handedOffFailure = true;
                    this.clearWsTimers();
                    sock.onopen = null;
                    sock.onmessage = null;
                    sock.onerror = null;
                    sock.onclose = null;
                    this.ws = null;
                    try {
                        sock.close();
                    } catch {
                        // ignore
                    }
                    this.enterHttpFallback(myGen);
                    this.scheduleReconnect(myGen);
                };

                sock.onopen = () => {
                    if (this.closed || myGen !== this.gen || this.ws !== sock) return;
                    this.stopHttpFallback();
                    this.stableTimer = setTimeout(() => {
                        this.stableTimer = null;
                        if (!this.closed && myGen === this.gen && this.ws === sock) {
                            this.backoffIdx = 0;
                        }
                    }, 5_000);
                    this.pingTimer = setInterval(() => {
                        if (this.closed || myGen !== this.gen || this.ws !== sock) return;
                        try {
                            sock.send("ping");
                        } catch {
                            handleFailure();
                            return;
                        }
                        if (this.pongTimer) clearTimeout(this.pongTimer);
                        this.pongTimer = setTimeout(() => {
                            this.pongTimer = null;
                            handleFailure();
                        }, this.pongTimeoutMs);
                    }, this.pingIntervalMs);
                };

                sock.onmessage = ev => {
                    if (this.closed || myGen !== this.gen || this.ws !== sock) return;
                    if (this.pongTimer) {
                        clearTimeout(this.pongTimer);
                        this.pongTimer = null;
                    }
                    if (ev.data === "pong") return;
                    if (typeof ev.data !== "string") return;

                    let parsed: { type?: unknown; streams?: unknown };
                    try {
                        parsed = JSON.parse(ev.data) as { type?: unknown; streams?: unknown };
                    } catch {
                        return;
                    }
                    if (parsed?.type !== "streams" || !Array.isArray(parsed.streams)) return;

                    const mySeq = ++this.msgSeq;
                    const rawRecords = parsed.streams as RawEncryptedStreamRecord[];
                    void this.opts
                        .decrypt(rawRecords)
                        .then(decrypted => {
                            if (this.closed || myGen !== this.gen || this.ws !== sock || mySeq !== this.msgSeq) {
                                return;
                            }
                            this.opts.onStreams(decrypted, "ws");
                        })
                        .catch(() => {
                            // Ignore malformed push batches
                        });
                };

                sock.onerror = handleFailure;
                sock.onclose = handleFailure;
            } catch {
                this.enterHttpFallback(myGen);
                this.scheduleReconnect(myGen);
            }
        })();
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.gen++;
        this.inHttpFallback = false;
        this.clearAllTimers();
        if (this.ws) {
            try {
                this.ws.onopen = null;
                this.ws.onmessage = null;
                this.ws.onerror = null;
                this.ws.onclose = null;
                this.ws.close(1000, "closed");
            } catch {
                // ignore
            }
            this.ws = null;
        }
    }
}
