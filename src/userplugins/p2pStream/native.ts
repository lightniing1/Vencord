/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { execFile } from "node:child_process";

import { ConnectSrc, CspPolicies } from "@main/csp";
import { RendererSettings } from "@main/settings";
import { app, desktopCapturer, type IpcMainInvokeEvent, screen } from "electron";

import { P2PStreamEngine } from "./engine";
import {
    type ActiveStreamInfo,
    type CaptureSource,
    type CodecSwitchResult,
    DEFAULT_STUN_ICE_SERVERS,
    type EngineStatus,
    type HardwareCapabilitiesInfo,
    type IceServersResponse,
    isValidWindowHwnd,
    type LocalPlayerEndpoint,
    type PendingWebRtcJoin,
    type PollStreamOptions,
    type PresenceRoomOptions,
    type PresenceSessionInfo,
    type QualityStepDownResult,
    type RawEncryptedStreamRecord,
    type StartStreamOptions,
    type TelemetryEvent,
    type WatchStreamOptions,
    type WebRtcWatchOptions,
} from "./protocol";

// Singleton engine inside Electron's main process.
// IMPORTANT: Vencord's `ipcPlugins.ts` registers every named export in `native.ts` via `ipcMain.handle()`.
// Only export IPC handler functions from this file!
function allowConnectSrc(source: string): void {
    const existing = CspPolicies[source];
    if (!existing) {
        CspPolicies[source] = [...ConnectSrc];
    } else if (!existing.includes("connect-src")) {
        CspPolicies[source] = [...existing, "connect-src"];
    }
}

function registerSignalingCsp(urlString?: string): void {
    allowConnectSrc("wss://*.workers.dev");
    allowConnectSrc("*.workers.dev");
    allowConnectSrc("ws://127.0.0.1:*");
    allowConnectSrc("ws://localhost:*");
    if (typeof urlString !== "string" || !urlString.trim()) return;
    try {
        const parsed = new URL(urlString.trim());
        if (parsed.protocol === "https:" && parsed.host) {
            allowConnectSrc(`wss://${parsed.host}`);
            allowConnectSrc(parsed.origin);
        } else if (
            parsed.protocol === "http:" &&
            (parsed.hostname === "127.0.0.1" ||
                parsed.hostname === "localhost" ||
                parsed.hostname === "[::1]")
        ) {
            allowConnectSrc(`ws://${parsed.host}`);
            allowConnectSrc(parsed.origin);
        }
    } catch {
        // ignore invalid URLs
    }
}

try {
    const p2pSettings = RendererSettings.plain.plugins?.P2PStream as
        | { signalingUrl?: string }
        | undefined;
    registerSignalingCsp(p2pSettings?.signalingUrl);
} catch {
    registerSignalingCsp();
}

const engine = new P2PStreamEngine();
const watchedSenders = new WeakSet<Electron.WebContents>();

function attachSenderTeardown(sender: Electron.WebContents): void {
    if (watchedSenders.has(sender)) return;
    watchedSenders.add(sender);
    const cleanup = () => {
        engine.stopSync();
    };
    sender.on("did-start-navigation", (navEvent, _url, isInPlace, isMainFrame) => {
        const mainFrame =
            typeof isMainFrame === "boolean"
                ? isMainFrame
                : (navEvent as unknown as { isMainFrame?: boolean })?.isMainFrame !== false;
        const inPlace =
            typeof isInPlace === "boolean"
                ? isInPlace
                : Boolean((navEvent as unknown as { isInPlace?: boolean })?.isInPlace);
        if (mainFrame && !inPlace) cleanup();
    });
    sender.once("destroyed", cleanup);
}

app.on("before-quit", () => {
    engine.stopSync();
});

export function getStatus(_: IpcMainInvokeEvent): EngineStatus {
    return engine.getStatus();
}

export async function getHardwareCapabilities(
    _: IpcMainInvokeEvent,
    customPath?: string,
): Promise<HardwareCapabilitiesInfo> {
    return engine.getHardwareCapabilities(customPath);
}

function clampRefreshRate(raw: unknown): number | undefined {
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
    return Math.max(30, Math.min(480, Math.round(raw)));
}

function getMaxDisplayRefreshRate(displays: Electron.Display[]): number | undefined {
    let maxHz: number | undefined;
    for (const d of displays) {
        const hz = clampRefreshRate(d.displayFrequency);
        if (hz !== undefined && (maxHz === undefined || hz > maxHz)) {
            maxHz = hz;
        }
    }
    return maxHz;
}

/**
 * Enumerates live screens and application windows with thumbnails via Electron's `desktopCapturer`.
 */
async function enumerateSources(
    thumbWidth: number,
    thumbHeight: number,
    quality: number,
    fetchWindowIcons: boolean,
): Promise<CaptureSource[]> {
    const displays = screen.getAllDisplays();
    const primaryDisplay = screen.getPrimaryDisplay();
    const displayById = new Map(displays.map((d, index) => [String(d.id), { d, index }]));
    const maxDisplayRefresh = getMaxDisplayRefreshRate(displays);

    let rawSources: Electron.DesktopCapturerSource[] = [];
    try {
        rawSources = await desktopCapturer.getSources({
            types: ["screen", "window"],
            thumbnailSize: { width: thumbWidth, height: thumbHeight },
            fetchWindowIcons,
        });
    } catch {
        return displays.map((d, index) => {
            const scale = d.scaleFactor > 0 ? d.scaleFactor : 1;
            return {
                id: `screen:${index}:0`,
                kind: "screen",
                name: `Screen ${index + 1} (${d.size.width}x${d.size.height})${d.id === primaryDisplay.id ? " (Primary)" : ""}`,
                displayIndex: index,
                width: d.size.width,
                height: d.size.height,
                bounds: {
                    x: Math.round(d.bounds.x * scale),
                    y: Math.round(d.bounds.y * scale),
                    width: Math.round(d.size.width * scale),
                    height: Math.round(d.size.height * scale),
                },
                refreshRate: clampRefreshRate(d.displayFrequency),
                primary: d.id === primaryDisplay.id,
                thumbnailDataUrl: null,
                appIconDataUrl: null,
            };
        });
    }

    const IGNORED_EMPTY_WINDOWS = new Set([
        "Program Manager",
        "Windows Input Experience",
        "Default IME",
        "MSCTFIME UI",
    ]);
    const results: CaptureSource[] = [];
    let fallbackScreenIdx = 0;

    for (const src of rawSources) {
        const isScreen = src.id.startsWith("screen:");
        const thumbEmpty = !src.thumbnail || src.thumbnail.isEmpty();
        const thumbnailDataUrl = thumbEmpty
            ? null
            : `data:image/jpeg;base64,${src.thumbnail.toJPEG(quality).toString("base64")}`;

        if (isScreen) {
            const matched = src.display_id ? displayById.get(String(src.display_id)) : undefined;
            const displayIndex = matched?.index ?? fallbackScreenIdx;
            fallbackScreenIdx++;

            const disp = matched?.d ?? displays[displayIndex];
            const resText = disp ? ` (${disp.size.width}x${disp.size.height})` : "";
            const isPrimary = disp ? disp.id === primaryDisplay.id : displayIndex === 0;
            const scale = disp && disp.scaleFactor > 0 ? disp.scaleFactor : 1;
            const bounds = disp
                ? {
                      x: Math.round(disp.bounds.x * scale),
                      y: Math.round(disp.bounds.y * scale),
                      width: Math.round(disp.size.width * scale),
                      height: Math.round(disp.size.height * scale),
                  }
                : undefined;

            results.push({
                id: src.id,
                kind: "screen",
                name: `${src.name || `Screen ${displayIndex + 1}`}${resText}${isPrimary ? " (Primary)" : ""}`,
                displayIndex,
                width: disp?.size.width,
                height: disp?.size.height,
                refreshRate: clampRefreshRate(disp?.displayFrequency),
                bounds,
                primary: isPrimary,
                thumbnailDataUrl,
                appIconDataUrl: null,
            });
            continue;
        }

        if (process.platform === "win32") {
            const hwndMatch = /^window:(\d{1,20}):/.exec(src.id);
            const title = src.name.trim();
            if (!hwndMatch || !title || (thumbEmpty && IGNORED_EMPTY_WINDOWS.has(title))) continue;
            const iconEmpty = !src.appIcon || src.appIcon.isEmpty();
            results.push({
                id: src.id,
                kind: "window",
                name: title,
                windowHwnd: `0x${BigInt(hwndMatch[1]).toString(16)}`,
                refreshRate: maxDisplayRefresh,
                thumbnailDataUrl,
                appIconDataUrl: iconEmpty ? null : src.appIcon.toDataURL(),
            });
        }
    }

    return results;
}

export async function getCaptureSources(_: IpcMainInvokeEvent): Promise<CaptureSource[]> {
    return enumerateSources(320, 180, 75, true);
}

async function resolveWin32WindowClientSize(
    windowHwnd: string,
): Promise<{ width: number; height: number } | null> {
    if (process.platform !== "win32" || !isValidWindowHwnd(windowHwnd)) return null;
    const hwndDecimal = BigInt(windowHwnd).toString(10);
    const script = [
        "Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class WR{[StructLayout(LayoutKind.Sequential)]public struct RECT{public int L,T,R,B;}[DllImport(\"user32.dll\")]public static extern bool SetProcessDpiAwarenessContext(IntPtr v);[DllImport(\"user32.dll\")]public static extern bool GetClientRect(IntPtr h,out RECT r);}'",
        "[void][WR]::SetProcessDpiAwarenessContext([IntPtr](-4))",
        `$r=New-Object WR+RECT;if([WR]::GetClientRect([IntPtr]${hwndDecimal},[ref]$r)){Write-Output "$($r.R-$r.L)x$($r.B-$r.T)"}`,
    ].join("; ");
    return await new Promise(resolve => {
        execFile(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command", script],
            { windowsHide: true, timeout: 1500 },
            (err, stdout) => {
                if (err || !stdout) {
                    resolve(null);
                    return;
                }
                const m = /^(\d{2,5})x(\d{2,5})$/.exec(stdout.trim());
                if (!m) {
                    resolve(null);
                    return;
                }
                const width = Number(m[1]);
                const height = Number(m[2]);
                resolve(width > 0 && height > 0 ? { width, height } : null);
            },
        );
    });
}

/**
 * Resolves the source selected in Discord's native Go Live picker (`sourceId` or `sourceName`)
 * into exact capture parameters (`displayIndex` or `windowHwnd`) plus a compact 240x135 JPEG hover preview.
 */
export async function startStreaming(
    event: IpcMainInvokeEvent,
    opts: StartStreamOptions,
): Promise<EngineStatus> {
    attachSenderTeardown(event.sender);
    const resolved: StartStreamOptions = { ...opts };

    // Avoid redundant desktopCapturer scan when the picker already supplied exact monitorIndex or windowHwnd
    const alreadyResolved =
        (resolved.sourceKind === "screen" && typeof resolved.monitorIndex === "number") ||
        (resolved.sourceKind === "window" && typeof resolved.windowHwnd === "string");

    if (!alreadyResolved) {
        const sources = await enumerateSources(240, 135, 65, false).catch(
            () => [] as CaptureSource[],
        );
        let matched: CaptureSource | undefined;

        if (opts.sourceId) {
            matched = sources.find(s => s.id === opts.sourceId);
            if (!matched && process.platform === "win32") {
                const hwndMatch = /^window:(\d{1,20}):/.exec(opts.sourceId);
                if (hwndMatch) {
                    resolved.sourceKind = "window";
                    resolved.windowHwnd = `0x${BigInt(hwndMatch[1]).toString(16)}`;
                }
            }
            if (!matched) {
                const screenMatch = /^screen:(\d{1,2}):/.exec(opts.sourceId);
                if (screenMatch) {
                    resolved.sourceKind = "screen";
                    resolved.monitorIndex = Number(screenMatch[1]);
                }
            }
        }

        if (!matched && opts.sourceName) {
            const needle = opts.sourceName.trim().toLowerCase();
            matched =
                sources.find(s => s.name.toLowerCase() === needle) ??
                sources.find(s => s.kind === "window" && s.name.toLowerCase().includes(needle));
        }

        if (matched) {
            resolved.sourceKind = matched.kind;
            resolved.sourceName = opts.sourceName || matched.name;
            if (matched.kind === "screen") {
                resolved.monitorIndex = matched.displayIndex ?? 0;
                if (!resolved.monitorBounds && matched.bounds) {
                    resolved.monitorBounds = matched.bounds;
                }
                resolved.sourceWidth ??= matched.bounds?.width ?? matched.width;
                resolved.sourceHeight ??= matched.bounds?.height ?? matched.height;
                resolved.monitorRefreshRate ??= matched.refreshRate;
                resolved.windowHwnd = undefined;
            } else {
                resolved.windowHwnd = matched.windowHwnd;
                resolved.monitorIndex = undefined;
                resolved.monitorRefreshRate ??= matched.refreshRate;
            }
            if (!resolved.thumbnailDataUrl && matched.thumbnailDataUrl) {
                resolved.thumbnailDataUrl = matched.thumbnailDataUrl;
            }
        }
    }

    if (!resolved.monitorRefreshRate) {
        const displays = screen.getAllDisplays();
        if (resolved.sourceKind === "screen" && typeof resolved.monitorIndex === "number") {
            resolved.monitorRefreshRate = clampRefreshRate(displays[resolved.monitorIndex]?.displayFrequency);
        } else if (resolved.sourceKind === "window") {
            resolved.monitorRefreshRate = getMaxDisplayRefreshRate(displays);
        }
    }

    if (
        process.platform === "win32" &&
        resolved.sourceKind === "window" &&
        resolved.windowHwnd &&
        resolved.resolution &&
        resolved.resolution !== "native" &&
        (!resolved.sourceWidth || !resolved.sourceHeight)
    ) {
        const size = await resolveWin32WindowClientSize(resolved.windowHwnd);
        if (size) {
            resolved.sourceWidth = size.width;
            resolved.sourceHeight = size.height;
        }
    }

    return engine.startStreaming(resolved);
}

export function setStreamThumbnail(_: IpcMainInvokeEvent, thumbnailDataUrl: string): void {
    engine.setStreamThumbnail(thumbnailDataUrl);
}

export async function startPreview(_: IpcMainInvokeEvent): Promise<LocalPlayerEndpoint> {
    return engine.startLocalPreview();
}

export async function stopPreview(_: IpcMainInvokeEvent): Promise<EngineStatus> {
    return engine.stopLocalPreview();
}

export async function watchStream(
    event: IpcMainInvokeEvent,
    opts: WatchStreamOptions,
): Promise<EngineStatus> {
    attachSenderTeardown(event.sender);
    return engine.watchStream(opts);
}

export async function stopStreaming(_: IpcMainInvokeEvent): Promise<EngineStatus> {
    return engine.stopStreaming();
}

export async function stopWatching(_: IpcMainInvokeEvent, streamId: string): Promise<EngineStatus> {
    return engine.stopWatching(streamId);
}

export async function stop(_: IpcMainInvokeEvent): Promise<EngineStatus> {
    return engine.stop();
}

export async function hasIpv6Connectivity(_: IpcMainInvokeEvent): Promise<boolean> {
    return engine.hasIpv6Connectivity();
}

export async function getIceServers(
    _: IpcMainInvokeEvent,
    opts: PollStreamOptions,
): Promise<IceServersResponse> {
    if (!opts || typeof opts !== "object") {
        return {
            iceServers: DEFAULT_STUN_ICE_SERVERS,
            turnEnabled: false,
        };
    }
    return engine.getIceServers(opts);
}

export async function sendTelemetry(
    _: IpcMainInvokeEvent,
    opts: PollStreamOptions,
    events: TelemetryEvent[],
): Promise<void> {
    if (!opts || typeof opts !== "object" || !Array.isArray(events)) return;
    return engine.sendTelemetry(opts, events);
}

export function drainPendingWebRtcJoins(_: IpcMainInvokeEvent): PendingWebRtcJoin[] {
    return engine.drainPendingWebRtcJoins();
}

export async function submitWebRtcAnswer(
    _: IpcMainInvokeEvent,
    opts: { streamId: string; viewerId: string; joinNonce: string; sdpAnswer: string },
): Promise<void> {
    if (!opts || typeof opts !== "object") {
        throw new Error("Invalid WebRTC answer parameters.");
    }
    return engine.submitWebRtcAnswer(opts);
}

export async function acquireWebRtcFrameBridge(
    _: IpcMainInvokeEvent,
): Promise<LocalPlayerEndpoint> {
    return engine.acquireWebRtcFrameBridge();
}

export async function releaseWebRtcFrameBridge(_: IpcMainInvokeEvent): Promise<void> {
    return engine.releaseWebRtcFrameBridge();
}

export async function negotiateWebRtcWatch(
    event: IpcMainInvokeEvent,
    opts: WebRtcWatchOptions,
): Promise<{ sdpAnswer: string }> {
    if (!opts || typeof opts !== "object") {
        throw new Error("Invalid WebRTC watch parameters.");
    }
    attachSenderTeardown(event.sender);
    return engine.negotiateWebRtcWatch(opts);
}

export function cancelWebRtcWatch(_: IpcMainInvokeEvent, streamId: string): void {
    if (typeof streamId !== "string") return;
    engine.cancelWebRtcWatch(streamId);
}

export function stepDownQuality(_: IpcMainInvokeEvent): QualityStepDownResult {
    return engine.stepDownBroadcastQuality();
}

export function stepUpQuality(_: IpcMainInvokeEvent): QualityStepDownResult {
    return engine.stepUpBroadcastQuality();
}

export function resetQualityIfIdle(_: IpcMainInvokeEvent): QualityStepDownResult {
    return engine.resetBroadcastQualityIfIdle();
}

export function switchToH264(_: IpcMainInvokeEvent): CodecSwitchResult {
    return engine.switchBroadcastToH264();
}

export function setWebRtcViewerIds(_: IpcMainInvokeEvent, viewerIds: string[]): void {
    if (!Array.isArray(viewerIds)) return;
    engine.setWebRtcViewerIds(viewerIds);
}

export function getPresenceSession(
    _: IpcMainInvokeEvent,
    opts: PresenceRoomOptions,
): PresenceSessionInfo {
    registerSignalingCsp(opts?.signalingUrl);
    return engine.getPresenceSession(opts);
}

export function decryptPresenceStreams(
    _: IpcMainInvokeEvent,
    opts: { groupKey: string; scopeId: string },
    rawList: RawEncryptedStreamRecord[],
): ActiveStreamInfo[] {
    return engine.decryptRoomStreams(opts, rawList);
}

export async function pollPresenceStreams(
    _: IpcMainInvokeEvent,
    opts: PresenceRoomOptions,
): Promise<ActiveStreamInfo[]> {
    return engine.pollPresenceStreams(opts);
}
