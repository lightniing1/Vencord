/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { spawn } from "node:child_process";

import { ConnectSrc, CspPolicies } from "@main/csp";
import { RendererSettings } from "@main/settings";
import { app, desktopCapturer, type IpcMainInvokeEvent, screen } from "electron";

import { P2PStreamEngine } from "./engine";
import { getWin32PowerShellPath, killProcessTree } from "./processUtils";
import {
    type ActiveStreamInfo,
    type CaptureSource,
    type CodecSwitchResult,
    DEFAULT_STUN_ICE_SERVERS,
    type EngineStatus,
    type HardwareCapabilitiesInfo,
    type IceServersResponse,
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

const IGNORED_EMPTY_WINDOWS = new Set([
    "Program Manager",
    "Windows Input Experience",
    "Default IME",
    "MSCTFIME UI",
]);

interface MinimizedWin32Window {
    hwndDecimal: string;
    hwndHex: string;
    title: string;
    appIconDataUrl: string | null;
}

const MINIMIZED_WINDOWS_SCRIPT = [
    "$ProgressPreference = 'SilentlyContinue'",
    "Add-Type -AssemblyName System.Drawing",
    "Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'",
    "using System;",
    "using System.Collections.Generic;",
    "using System.Drawing;",
    "using System.Drawing.Drawing2D;",
    "using System.Drawing.Imaging;",
    "using System.IO;",
    "using System.Runtime.InteropServices;",
    "using System.Text;",
    "public static class MinWinEnum {",
    "    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);",
    '    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
    '    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
    '    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);',
    '    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);',
    '    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);',
    '    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);',
    '    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
    '    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);',
    '    [DllImport("user32.dll", EntryPoint = "GetClassLongPtrW")] public static extern IntPtr GetClassLongPtr64(IntPtr hWnd, int nIndex);',
    '    [DllImport("user32.dll", EntryPoint = "GetClassLongW")] public static extern IntPtr GetClassLong32(IntPtr hWnd, int nIndex);',
    '    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int dwAttribute, out int pvAttribute, int cbAttribute);',
    '    [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);',
    '    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageName(IntPtr hProcess, int dwFlags, StringBuilder lpExeName, ref int lpdwSize);',
    '    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr hObject);',
    "    private static IntPtr GetClassLongPtrSafe(IntPtr hWnd, int nIndex) {",
    "        return IntPtr.Size == 8 ? GetClassLongPtr64(hWnd, nIndex) : GetClassLong32(hWnd, nIndex);",
    "    }",
    "    private static string RenderIconBase64(Icon ico) {",
    "        using (var bmp = new Bitmap(48, 48, PixelFormat.Format32bppArgb))",
    "        using (var g = Graphics.FromImage(bmp))",
    "        using (var srcBmp = ico.ToBitmap())",
    "        using (var ms = new MemoryStream()) {",
    "            g.InterpolationMode = InterpolationMode.HighQualityBicubic;",
    "            g.PixelOffsetMode = PixelOffsetMode.HighQuality;",
    "            g.SmoothingMode = SmoothingMode.HighQuality;",
    "            g.Clear(Color.Transparent);",
    "            g.DrawImage(srcBmp, 0, 0, 48, 48);",
    "            bmp.Save(ms, ImageFormat.Png);",
    "            return Convert.ToBase64String(ms.ToArray());",
    "        }",
    "    }",
    "    private static string ExtractIconBase64(IntPtr hWnd, uint pid) {",
    "        try {",
    "            IntPtr hIcon = GetClassLongPtrSafe(hWnd, -14);",
    "            if (hIcon == IntPtr.Zero) hIcon = GetClassLongPtrSafe(hWnd, -34);",
    "            if (hIcon == IntPtr.Zero) {",
    "                IntPtr res;",
    "                if (SendMessageTimeout(hWnd, 0x007F, (IntPtr)1, IntPtr.Zero, 0x0002, 40, out res) != IntPtr.Zero && res != IntPtr.Zero) hIcon = res;",
    "                else if (SendMessageTimeout(hWnd, 0x007F, (IntPtr)2, IntPtr.Zero, 0x0002, 40, out res) != IntPtr.Zero && res != IntPtr.Zero) hIcon = res;",
    "                else if (SendMessageTimeout(hWnd, 0x007F, IntPtr.Zero, IntPtr.Zero, 0x0002, 40, out res) != IntPtr.Zero && res != IntPtr.Zero) hIcon = res;",
    "            }",
    "            if (hIcon != IntPtr.Zero) {",
    "                using (var ico = Icon.FromHandle(hIcon)) {",
    "                    return RenderIconBase64(ico);",
    "                }",
    "            }",
    "        } catch {}",
    "        try {",
    "            IntPtr hProc = OpenProcess(0x1000, false, pid);",
    "            if (hProc != IntPtr.Zero) {",
    "                try {",
    "                    int sz = 1024;",
    "                    var sb = new StringBuilder(sz);",
    "                    if (QueryFullProcessImageName(hProc, 0, sb, ref sz)) {",
    "                        string exe = sb.ToString();",
    "                        if (!string.IsNullOrEmpty(exe)) {",
    "                            using (var ico = Icon.ExtractAssociatedIcon(exe)) {",
    "                                if (ico != null) return RenderIconBase64(ico);",
    "                            }",
    "                        }",
    "                    }",
    "                } finally {",
    "                    CloseHandle(hProc);",
    "                }",
    "            }",
    "        } catch {}",
    "        return null;",
    "    }",
    "    public static List<object> ListMinimized() {",
    "        var list = new List<object>();",
    "        EnumWindows((hWnd, lParam) => {",
    "            if (!IsWindowVisible(hWnd) || !IsIconic(hWnd)) return true;",
    "            int len = GetWindowTextLength(hWnd);",
    "            if (len <= 0) return true;",
    "            int exStyle = GetWindowLong(hWnd, -20);",
    "            if ((exStyle & 0x00000080) != 0) return true;",
    "            IntPtr owner = GetWindow(hWnd, 4);",
    "            if (owner != IntPtr.Zero && (exStyle & 0x00040000) == 0) return true;",
    "            int cloaked = 0;",
    "            if (DwmGetWindowAttribute(hWnd, 14, out cloaked, 4) == 0 && cloaked != 0) return true;",
    "            var sb = new StringBuilder(len + 1);",
    "            GetWindowText(hWnd, sb, sb.Capacity);",
    "            string title = sb.ToString().Trim();",
    "            if (string.IsNullOrEmpty(title)) return true;",
    "            uint pid = 0;",
    "            GetWindowThreadProcessId(hWnd, out pid);",
    "            string iconB64 = ExtractIconBase64(hWnd, pid);",
    "            list.Add(new { hwnd = hWnd.ToInt64().ToString(), title = title, icon = iconB64 });",
    "            return true;",
    "        }, IntPtr.Zero);",
    "        return list;",
    "    }",
    "}",
    "'@",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$res = @([MinWinEnum]::ListMinimized())",
    "ConvertTo-Json -InputObject $res -Compress",
].join("\n");

const MINIMIZED_WINDOWS_ENCODED = Buffer.from(MINIMIZED_WINDOWS_SCRIPT, "utf16le").toString("base64");

async function enumerateMinimizedWin32Windows(): Promise<MinimizedWin32Window[]> {
    if (process.platform !== "win32") return [];
    return await new Promise(resolve => {
        let settled = false;
        let stdout = "";
        let totalBytes = 0;
        const maxBytes = 4 * 1024 * 1024;
        const done = (items: MinimizedWin32Window[]) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(items);
        };
        let proc: ReturnType<typeof spawn>;
        try {
            proc = spawn(
                getWin32PowerShellPath(),
                ["-NoProfile", "-NonInteractive", "-EncodedCommand", MINIMIZED_WINDOWS_ENCODED],
                { windowsHide: true, stdio: ["ignore", "pipe", "ignore"], shell: false },
            );
        } catch {
            done([]);
            return;
        }
        const timer = setTimeout(() => {
            void killProcessTree(proc, false);
            done([]);
        }, 5000);
        timer.unref?.();
        proc.stdout?.on("data", (chunk: Buffer) => {
            if (settled) return;
            totalBytes += chunk.byteLength;
            if (totalBytes > maxBytes) {
                void killProcessTree(proc, false);
                done([]);
                return;
            }
            stdout += chunk.toString("utf8");
        });
        proc.once("error", () => done([]));
        proc.once("exit", code => {
            if (settled) return;
            if (code !== 0 || !stdout) {
                done([]);
                return;
            }
            const lines = stdout
                .split(/\r?\n/)
                .map(l => l.trim())
                .filter(Boolean);
            let jsonLine: string | undefined;
            for (let i = lines.length - 1; i >= 0; i--) {
                if (lines[i].startsWith("[") || lines[i].startsWith("{")) {
                    jsonLine = lines[i];
                    break;
                }
            }
            if (!jsonLine) {
                done([]);
                return;
            }
            try {
                const parsed = JSON.parse(jsonLine) as unknown;
                const items = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
                const out: MinimizedWin32Window[] = [];
                for (const item of items) {
                    if (!item || typeof item !== "object") continue;
                    const rec = item as { hwnd?: unknown; title?: unknown; icon?: unknown };
                    if (typeof rec.hwnd !== "string" || !/^\d{1,20}$/.test(rec.hwnd)) continue;
                    let hwndVal: bigint;
                    try {
                        hwndVal = BigInt(rec.hwnd);
                    } catch {
                        continue;
                    }
                    if (hwndVal <= 0n) continue;
                    const title = typeof rec.title === "string" ? rec.title.trim() : "";
                    if (!title || IGNORED_EMPTY_WINDOWS.has(title)) continue;
                    const appIconDataUrl =
                        typeof rec.icon === "string" && rec.icon.length > 0 && /^[A-Za-z0-9+/=]+$/.test(rec.icon)
                            ? `data:image/png;base64,${rec.icon}`
                            : null;
                    out.push({
                        hwndDecimal: hwndVal.toString(10),
                        hwndHex: `0x${hwndVal.toString(16)}`,
                        title,
                        appIconDataUrl,
                    });
                }
                done(out);
            } catch {
                done([]);
            }
        });
    });
}

/**
 * Enumerates live screens and application windows with thumbnails via Electron's `desktopCapturer`,
 * supplemented on Windows with minimized taskbar apps and their icons.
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

    const minimizedPromise =
        process.platform === "win32" && fetchWindowIcons
            ? enumerateMinimizedWin32Windows().catch(() => [] as MinimizedWin32Window[])
            : Promise.resolve([] as MinimizedWin32Window[]);

    let rawSources: Electron.DesktopCapturerSource[] = [];
    try {
        rawSources = await desktopCapturer.getSources({
            types: ["screen", "window"],
            thumbnailSize: { width: thumbWidth, height: thumbHeight },
            fetchWindowIcons,
        });
    } catch {
        const minimizedFallback = await minimizedPromise;
        const fallbackResults: CaptureSource[] = displays.map((d, index) => {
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
        for (const item of minimizedFallback) {
            fallbackResults.push({
                id: `window:${item.hwndDecimal}:0`,
                kind: "window",
                name: item.title,
                windowHwnd: item.hwndHex,
                refreshRate: maxDisplayRefresh,
                minimized: true,
                thumbnailDataUrl: null,
                appIconDataUrl: item.appIconDataUrl,
            });
        }
        return fallbackResults;
    }

    const minimizedWindows = await minimizedPromise;
    const seenHwnds = new Set<string>();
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
            const windowHwnd = `0x${BigInt(hwndMatch[1]).toString(16)}`;
            seenHwnds.add(windowHwnd.toLowerCase());
            const iconEmpty = !src.appIcon || src.appIcon.isEmpty();
            results.push({
                id: src.id,
                kind: "window",
                name: title,
                windowHwnd,
                refreshRate: maxDisplayRefresh,
                thumbnailDataUrl,
                appIconDataUrl: iconEmpty ? null : src.appIcon.toDataURL(),
            });
        }
    }

    if (process.platform === "win32") {
        for (const item of minimizedWindows) {
            if (seenHwnds.has(item.hwndHex.toLowerCase())) continue;
            seenHwnds.add(item.hwndHex.toLowerCase());
            results.push({
                id: `window:${item.hwndDecimal}:0`,
                kind: "window",
                name: item.title,
                windowHwnd: item.hwndHex,
                refreshRate: maxDisplayRefresh,
                minimized: true,
                thumbnailDataUrl: null,
                appIconDataUrl: item.appIconDataUrl,
            });
        }
    }

    return results;
}

export async function getCaptureSources(_: IpcMainInvokeEvent): Promise<CaptureSource[]> {
    return enumerateSources(320, 180, 75, true);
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
