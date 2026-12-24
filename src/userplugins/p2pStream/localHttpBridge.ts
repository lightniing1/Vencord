/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { ChildProcess } from "node:child_process";
import http from "node:http";

import { randomToken, timingSafeEqualStr } from "./crypto";
import { type FramedMediaPacket, MpegTsMediaDemuxer } from "./mpegtsDemuxer";
import { killProcessTree, spawnFfmpeg } from "./processUtils";
import { FRAME_FLAG_AUDIO, FRAME_FLAG_BFRAMES, FRAME_HEADER_BYTES, MAX_AUDIO_PACKET_BYTES } from "./protocol";

const MAX_LOCAL_HTTP_CLIENTS = 4;

const ALLOWED_DISCORD_ORIGINS = new Set([
    "https://discord.com",
    "https://ptb.discord.com",
    "https://canary.discord.com",
]);

interface HttpClientState {
    res: http.ServerResponse;
    needsKeyframe: boolean;
}

export interface LocalHttpBridge {
    proc: ChildProcess | null;
    server: http.Server;
    playerUrl: string;
    playerToken: string;
    readonly hasSentFrame: boolean;
    writeMpegTs(chunk: Buffer): void;
    writeAudioFrame(opusPayload: Buffer, timestampUs: bigint): void;
    writeAudioFramePts90k(opusPayload: Buffer, rawPts90k: bigint): void;
    setHasBFrames(hasBFrames: boolean): void;
    clearStaticKeyframe(): void;
    resetTimeline(): void;
    close(sync?: boolean): Promise<void>;
}

export interface CreateLocalHttpBridgeOptions {
    ffmpegPath: string;
    mpegtsInputUrl: string;
    isAlive: () => boolean;
    onUnexpectedExit: (code: number | null, stderr: string) => void;
    onDemuxerError?: (err: Error) => void;
    onClose?: () => void;
    pipeStdin?: boolean;
}

/**
 * Reusable authenticated local HTTP frame bridge:
 * Demuxes MPEG-TS (from either an SRT peer or the streamer's local pipe fan-out) into atomic
 * framed video/audio packets over `http://127.0.0.1:<port>/stream` with `X-Stream-Token` + Host/Origin guards.
 */
export async function createLocalHttpFrameBridge(opts: CreateLocalHttpBridgeOptions): Promise<LocalHttpBridge> {
    const { ffmpegPath, mpegtsInputUrl, isAlive, onUnexpectedExit, onDemuxerError, onClose, pipeStdin = false } = opts;
    const token = randomToken(32);
    const clients = new Set<HttpClientState>();
    let latestStaticKeyframe: { data: Buffer; origTsUs: bigint; cachedAtNs: bigint } | null = null;
    let latestAudioTsUs: bigint | null = null;
    let bridgeHasBFrames = false;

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
            const elapsedUs = (process.hrtime.bigint() - latestStaticKeyframe.cachedAtNs) / 1000n;
            let replayTsUs = latestStaticKeyframe.origTsUs + (elapsedUs > 0n ? elapsedUs : 0n);
            if (latestAudioTsUs !== null && latestAudioTsUs > replayTsUs) {
                replayTsUs = latestAudioTsUs;
            }
            const replayBuf = Buffer.from(latestStaticKeyframe.data);
            replayBuf.writeBigUInt64LE(replayTsUs, 1);
            res.write(replayBuf);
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

    let serverClosed = false;
    const closeServer = (sync: boolean) => {
        if (serverClosed) return Promise.resolve();
        serverClosed = true;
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
            server.close(() => {});
            return Promise.resolve();
        }
        return new Promise<void>(resolve => server.close(() => resolve()));
    };

    let proc: ChildProcess | null = null;
    let getStderrTail = () => "";
    const demuxer = new MpegTsMediaDemuxer();
    demuxer.on("error", err => {
        if (isAlive()) {
            onDemuxerError?.(err);
        }
    });

    if (!pipeStdin) {
        try {
            const spawned = spawnFfmpeg(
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
        if (frame.isAudio) {
            latestAudioTsUs = frame.data.readBigUInt64LE(1);
        } else {
            if (bridgeHasBFrames) {
                frame.data[0] |= FRAME_FLAG_BFRAMES;
            }
            // Only cache when the most recent video packet itself is a keyframe; clear on any delta
            // so a late-joining client never receives a stale IDR followed by mid-GOP P-frames.
            latestStaticKeyframe = frame.isKeyframe
                ? { data: frame.data, origTsUs: frame.data.readBigUInt64LE(1), cachedAtNs: process.hrtime.bigint() }
                : null;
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

    let bridgeClosed = false;
    const close = async (sync = false) => {
        if (bridgeClosed) return;
        bridgeClosed = true;
        onClose?.();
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

    const emitAudioFrame = (opusPayload: Buffer, timestampUs: bigint) => {
        if (opusPayload.length === 0 || opusPayload.length > MAX_AUDIO_PACKET_BYTES) return;
        latestAudioTsUs = timestampUs;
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
    };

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
            emitAudioFrame(opusPayload, timestampUs);
        },
        writeAudioFramePts90k(opusPayload: Buffer, rawPts90k: bigint) {
            const tsUs = demuxer.mapExternalPts90kToRelativeUs(rawPts90k);
            if (tsUs === null) return;
            emitAudioFrame(opusPayload, tsUs);
        },
        setHasBFrames(hasBFrames: boolean) {
            bridgeHasBFrames = hasBFrames;
        },
        clearStaticKeyframe() {
            latestStaticKeyframe = null;
            demuxer.clearPendingVideo();
        },
        resetTimeline() {
            latestStaticKeyframe = null;
            latestAudioTsUs = null;
            demuxer.resetTimeline();
        },
        close,
    };
}
