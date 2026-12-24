/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { findByPropsLazy } from "@webpack";
import { FluxDispatcher, MediaEngineStore } from "@webpack/common";

import { AudioSyncScheduler, type VideoPlayoutClock } from "./avSync";
import { DEFAULT_OPUS_CHANNELS, DEFAULT_OPUS_SAMPLE_RATE } from "./protocol";

const MediaEngineActions = findByPropsLazy("setLocalVolume", "toggleLocalMute") as {
    setLocalVolume?: (userId: string, volume: number, context?: "default" | "stream") => void;
    toggleLocalMute?: (userId: string, context?: "default" | "stream") => void;
};

export interface DiscordStreamAudioState {
    volume: number;
    muted: boolean;
    deaf: boolean;
}

export function getDiscordStreamAudioState(streamerId: string): DiscordStreamAudioState {
    const rawVol = MediaEngineStore?.getLocalVolume?.(streamerId, "stream");
    const volume = typeof rawVol === "number" && Number.isFinite(rawVol) ? Math.max(0, rawVol) : 100;
    const muted = Boolean(MediaEngineStore?.isLocalMute?.(streamerId, "stream"));
    const deaf = Boolean(MediaEngineStore?.isSelfDeaf?.());
    return { volume, muted, deaf };
}

export function setDiscordStreamVolume(streamerId: string, volume: number): void {
    const safeVol = Math.max(0, Math.min(1000, volume));
    try {
        if (typeof MediaEngineActions?.setLocalVolume === "function") {
            MediaEngineActions.setLocalVolume(streamerId, safeVol, "stream");
            return;
        }
    } catch {
        // Fallback to Flux action below
    }
    FluxDispatcher.dispatch({
        type: "AUDIO_SET_LOCAL_VOLUME",
        userId: streamerId,
        volume: safeVol,
        context: "stream",
    });
}

export function toggleDiscordStreamMute(streamerId: string): void {
    try {
        if (typeof MediaEngineActions?.toggleLocalMute === "function") {
            MediaEngineActions.toggleLocalMute(streamerId, "stream");
            return;
        }
    } catch {
        // Fallback to Flux action below
    }
    FluxDispatcher.dispatch({
        type: "AUDIO_TOGGLE_LOCAL_MUTE",
        userId: streamerId,
        context: "stream",
    });
}

const FADE_IN_SAMPLES = 96; // 2 ms @ 48 kHz
const MAX_DECODER_RECOVERIES = 5;

export interface P2PAudioPlayerOptions {
    hasBFrames?: boolean;
    getVideoClock?: () => VideoPlayoutClock | null;
}

/**
 * Low-latency WebCodecs Opus + Web Audio playback engine bound directly to Discord's
 * `MediaEngineStore` (`"stream"` context volume/mute + output device + output volume + self-deaf).
 * Aligns decoded PCM playout to the video renderer's presentation clock for tight A/V lip-sync.
 */
export class P2PAudioPlayer {
    private readonly streamerId: string;
    private readonly syncScheduler: AudioSyncScheduler;
    private readonly getVideoClock: (() => VideoPlayoutClock | null) | null;
    private readonly activeNodes = new Set<AudioBufferSourceNode>();

    private ctx: AudioContext | null = null;
    private gainNode: GainNode | null = null;
    private decoder: AudioDecoder | null = null;
    private closed = false;
    private decoderExhausted = false;
    private recoveries = 0;
    private healthyPackets = 0;
    private lastSyncedDiscordDeviceId: string | null = null;
    private scratchBuffer: Float32Array<ArrayBuffer> = new Float32Array(0);
    private readonly storeListener: () => void;

    constructor(streamerId: string, opts: P2PAudioPlayerOptions = {}) {
        this.streamerId = streamerId;
        this.syncScheduler = new AudioSyncScheduler({ hasBFrames: opts.hasBFrames });
        this.getVideoClock = opts.getVideoClock ?? null;
        this.storeListener = () => {
            this.syncAudioSettings();
        };
        MediaEngineStore?.addChangeListener?.(this.storeListener);
    }

    private computeTargetGain(): number {
        const { volume, muted, deaf } = getDiscordStreamAudioState(this.streamerId);
        if (muted || deaf) return 0;
        const rawOutVol = MediaEngineStore?.getOutputVolume?.();
        const outVol = typeof rawOutVol === "number" && Number.isFinite(rawOutVol) ? Math.max(0, rawOutVol) : 100;
        return Math.max(0, Math.min(10, (volume / 100) * (outVol / 100)));
    }

    private syncAudioSettings(): void {
        if (this.closed || !this.ctx || !this.gainNode) return;
        const gain = this.computeTargetGain();
        this.gainNode.gain.setTargetAtTime(gain, this.ctx.currentTime, 0.015);
        void this.syncOutputDevice();
    }

    private async syncOutputDevice(): Promise<void> {
        if (this.closed || !this.ctx) return;
        const ctxWithSink = this.ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> };
        if (typeof ctxWithSink.setSinkId !== "function") return;

        const discordDeviceId = MediaEngineStore?.getOutputDeviceId?.() ?? "default";
        if (discordDeviceId === this.lastSyncedDiscordDeviceId) return;
        this.lastSyncedDiscordDeviceId = discordDeviceId;

        try {
            let webSinkId = "";
            if (discordDeviceId && discordDeviceId !== "default") {
                const devices = await navigator.mediaDevices?.enumerateDevices?.();
                if (this.closed || !this.ctx) return;
                const outputs = (devices ?? []).filter(d => d.kind === "audiooutput");
                const exact = outputs.find(d => d.deviceId === discordDeviceId);
                if (exact) {
                    webSinkId = exact.deviceId;
                } else {
                    const discordLabel = MediaEngineStore?.getOutputDevices?.()?.[discordDeviceId]?.name;
                    if (discordLabel) {
                        const lower = discordLabel.toLowerCase();
                        const byLabel = outputs.find(d => {
                            const candidate = d.label.trim().toLowerCase();
                            return candidate.length > 0 && (candidate.includes(lower) || lower.includes(candidate));
                        });
                        if (byLabel) webSinkId = byLabel.deviceId;
                    }
                }
            }
            if (this.closed || !this.ctx || this.lastSyncedDiscordDeviceId !== discordDeviceId) return;
            await ctxWithSink.setSinkId(webSinkId);
        } catch {
            if (this.lastSyncedDiscordDeviceId === discordDeviceId) {
                this.lastSyncedDiscordDeviceId = null;
            }
        }
    }

    private ensureAudioGraph(): boolean {
        if (this.closed || this.decoderExhausted) return false;
        if (typeof AudioDecoder === "undefined" || typeof AudioContext === "undefined") return false;

        if (!this.ctx) {
            const ctx = new AudioContext({
                sampleRate: DEFAULT_OPUS_SAMPLE_RATE,
                latencyHint: "interactive",
            });
            const gain = ctx.createGain();
            gain.gain.value = this.computeTargetGain();
            gain.connect(ctx.destination);
            this.ctx = ctx;
            this.gainNode = gain;
            this.syncAudioSettings();
        }
        if (this.ctx.state === "suspended") {
            void this.ctx.resume().catch(() => {});
        }
        if (!this.decoder || this.decoder.state === "closed") {
            this.decoder = this.createDecoder();
        }
        return this.decoder !== null && this.decoder.state === "configured";
    }

    private createDecoder(): AudioDecoder | null {
        try {
            const dec = new AudioDecoder({
                output: data => {
                    this.handleDecodedAudio(data);
                },
                error: () => {
                    if (this.closed || this.decoder !== dec) return;
                    try {
                        if (dec.state !== "closed") dec.close();
                    } catch {
                        // ignore
                    }
                    this.healthyPackets = 0;
                    this.syncScheduler.reset();
                    if (this.recoveries < MAX_DECODER_RECOVERIES) {
                        this.recoveries++;
                        this.decoder = this.createDecoder();
                    } else {
                        this.decoderExhausted = true;
                        this.decoder = null;
                    }
                },
            });
            dec.configure({
                codec: "opus",
                sampleRate: DEFAULT_OPUS_SAMPLE_RATE,
                numberOfChannels: DEFAULT_OPUS_CHANNELS,
            });
            return dec;
        } catch {
            return null;
        }
    }

    private handleDecodedAudio(data: AudioData): void {
        try {
            if (this.closed || !this.ctx || !this.gainNode) return;
            const frames = data.numberOfFrames;
            const channels = Math.min(DEFAULT_OPUS_CHANNELS, Math.max(1, data.numberOfChannels));
            if (frames <= 0) return;

            const sampleRate = data.sampleRate || DEFAULT_OPUS_SAMPLE_RATE;
            const ctxWithLat = this.ctx as AudioContext & { outputLatency?: number; baseLatency?: number };
            const outputLatencySec = (ctxWithLat.outputLatency ?? 0) + (ctxWithLat.baseLatency ?? 0);
            const plan = this.syncScheduler.planPacket(
                data.timestamp / 1000,
                frames / sampleRate,
                this.ctx.currentTime,
                performance.now(),
                outputLatencySec,
                this.getVideoClock?.() ?? null
            );
            if (plan.action === "drop") {
                return;
            }
            const { applyFadeIn } = plan;

            const audioBuffer = this.ctx.createBuffer(channels, frames, sampleRate);

            if (data.format === "f32") {
                const needed = frames * data.numberOfChannels;
                if (this.scratchBuffer.length < needed) {
                    this.scratchBuffer = new Float32Array(needed);
                }
                const interleaved = this.scratchBuffer.subarray(0, needed);
                data.copyTo(interleaved, { planeIndex: 0, format: "f32" });
                const totalCh = Math.max(1, data.numberOfChannels);
                for (let ch = 0; ch < channels; ch++) {
                    const dst = audioBuffer.getChannelData(ch);
                    for (let i = 0; i < frames; i++) {
                        dst[i] = interleaved[i * totalCh + ch];
                    }
                    if (applyFadeIn) {
                        const ramp = Math.min(FADE_IN_SAMPLES, frames);
                        for (let i = 0; i < ramp; i++) {
                            dst[i] *= i / ramp;
                        }
                    }
                }
            } else {
                if (this.scratchBuffer.length < frames) {
                    this.scratchBuffer = new Float32Array(frames);
                }
                const view = this.scratchBuffer.subarray(0, frames);
                for (let ch = 0; ch < channels; ch++) {
                    data.copyTo(view, { planeIndex: ch, format: "f32-planar" });
                    if (applyFadeIn) {
                        const ramp = Math.min(FADE_IN_SAMPLES, frames);
                        for (let i = 0; i < ramp; i++) {
                            view[i] *= i / ramp;
                        }
                    }
                    audioBuffer.copyToChannel(view, ch);
                }
            }

            if (plan.hardResync) {
                // Stop already-scheduled future nodes so a backward hard resync never doubles/overlaps audio.
                for (const node of this.activeNodes) {
                    try {
                        node.onended = null;
                        node.stop();
                        node.disconnect();
                    } catch {
                        // ignore
                    }
                }
                this.activeNodes.clear();
            }

            const source = this.ctx.createBufferSource();
            source.buffer = audioBuffer;
            source.playbackRate.value = plan.playbackRate;
            source.connect(this.gainNode);
            this.activeNodes.add(source);
            source.onended = () => {
                this.activeNodes.delete(source);
                source.disconnect();
            };
            source.start(plan.playTimeSec);

            this.healthyPackets++;
            if (this.recoveries > 0 && this.healthyPackets >= 50) {
                this.recoveries = 0;
            }
        } catch {
            // Ignore malformed decoded audio frame
        } finally {
            data.close();
        }
    }

    feedOpusPacket(payload: Uint8Array, timestampUs: number): void {
        if (this.closed || payload.byteLength === 0) return;
        if (!this.ensureAudioGraph() || !this.decoder) return;
        if (this.decoder.decodeQueueSize > 16) return;

        try {
            this.decoder.decode(
                new EncodedAudioChunk({
                    type: "key",
                    timestamp: Math.max(0, Math.trunc(timestampUs)),
                    data: payload,
                })
            );
        } catch {
            try {
                if (this.decoder.state !== "closed") this.decoder.close();
            } catch {
                // ignore
            }
            if (this.recoveries < MAX_DECODER_RECOVERIES) {
                this.recoveries++;
                this.syncScheduler.reset();
                this.decoder = this.createDecoder();
            } else {
                this.decoderExhausted = true;
                this.decoder = null;
            }
        }
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.syncScheduler.reset();
        MediaEngineStore?.removeChangeListener?.(this.storeListener);

        for (const node of this.activeNodes) {
            try {
                node.onended = null;
                node.stop();
                node.disconnect();
            } catch {
                // ignore
            }
        }
        this.activeNodes.clear();

        try {
            if (this.decoder && this.decoder.state !== "closed") {
                this.decoder.close();
            }
        } catch {
            // ignore
        }
        this.decoder = null;

        if (this.gainNode) {
            try {
                this.gainNode.disconnect();
            } catch {
                // ignore
            }
            this.gainNode = null;
        }

        if (this.ctx) {
            void this.ctx.close().catch(() => {});
            this.ctx = null;
        }
    }
}
