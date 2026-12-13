/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";

import { type PollStreamOptions, redactTelemetryString, type TelemetryEvent } from "./protocol";

const logger = new Logger("P2PStream:Telemetry");

function makeSessionId(): string {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

export type TelemetrySender = (opts: PollStreamOptions, events: TelemetryEvent[]) => Promise<void>;

/**
 * Privacy-safe structured telemetry batcher.
 * Logs locally to Vencord's Console Logger AND ships non-PII events to Cloudflare Workers Observability.
 */
export class TelemetryReporter {
    readonly sessionId = makeSessionId();
    private queue: TelemetryEvent[] = [];
    private flushTimer: ReturnType<typeof setTimeout> | null = null;
    private contextProvider: (() => PollStreamOptions | null) | null = null;
    private sender: TelemetrySender | null = null;

    configure(sender: TelemetrySender | null, getContext: (() => PollStreamOptions | null) | null): void {
        this.sender = sender;
        this.contextProvider = getContext;
        if (!sender) {
            if (this.flushTimer) {
                clearTimeout(this.flushTimer);
                this.flushTimer = null;
            }
            this.queue = [];
        }
    }

    emit(event: Omit<TelemetryEvent, "ts" | "session">, immediate = false): void {
        const sanitized: Omit<TelemetryEvent, "ts" | "session"> = { ...event };
        if (typeof sanitized.error === "string") {
            sanitized.error = redactTelemetryString(sanitized.error, 160);
        }
        if (typeof sanitized.reason === "string") {
            sanitized.reason = redactTelemetryString(sanitized.reason, 120);
        }

        const entry: TelemetryEvent = {
            ...sanitized,
            ts: Date.now(),
            session: this.sessionId,
        };

        logger.info(`[${entry.event}]`, entry);

        if (!this.sender || !this.contextProvider) return;
        if (this.queue.length >= 20) {
            this.queue.shift();
        }
        this.queue.push(entry);

        if (immediate || this.queue.length >= 8) {
            void this.flush();
            return;
        }
        if (!this.flushTimer) {
            this.flushTimer = setTimeout(() => {
                this.flushTimer = null;
                void this.flush();
            }, 2000);
        }
    }

    async flush(): Promise<void> {
        if (this.flushTimer) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        if (this.queue.length === 0 || !this.sender || !this.contextProvider) return;
        const ctx = this.contextProvider();
        if (!ctx) return;

        const batch = this.queue.splice(0, 20);
        try {
            await this.sender(ctx, batch);
        } catch {
            // Telemetry is best-effort
        }
    }
}

export const p2pTelemetry = new TelemetryReporter();
