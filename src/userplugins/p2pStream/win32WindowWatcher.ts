/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { type ChildProcess, spawn } from "node:child_process";

import { getWin32PowerShellPath, killProcessTree } from "./processUtils";
import { isValidWindowHwnd } from "./protocol";

export interface Win32WindowState {
    exists: boolean;
    minimized: boolean;
    width: number;
    height: number;
}

export interface Win32WindowWatcherHandle {
    initialState: Promise<Win32WindowState | null>;
    stop(sync?: boolean): Promise<void>;
}

const STARTUP_TIMEOUT_MS = 5_000;

function parseStateLine(line: string): Win32WindowState | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
    try {
        const parsed = JSON.parse(trimmed) as Partial<Win32WindowState>;
        if (
            typeof parsed.exists !== "boolean" ||
            typeof parsed.minimized !== "boolean" ||
            typeof parsed.width !== "number" ||
            typeof parsed.height !== "number" ||
            !Number.isFinite(parsed.width) ||
            !Number.isFinite(parsed.height)
        ) {
            return null;
        }
        return {
            exists: parsed.exists,
            minimized: parsed.minimized,
            width: Math.max(0, Math.min(32_768, Math.trunc(parsed.width))),
            height: Math.max(0, Math.min(32_768, Math.trunc(parsed.height))),
        };
    } catch {
        return null;
    }
}

function buildWatcherScript(hwndDecimal: string, parentPid: number): string {
    const safeParentPid = Number.isInteger(parentPid) && parentPid > 0 ? parentPid : 0;
    return [
        "$ProgressPreference = 'SilentlyContinue'",
        "Add-Type -TypeDefinition @'",
        "using System;",
        "using System.Runtime.InteropServices;",
        "public static class WinStateWatch {",
        "    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }",
        '    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);',
        '    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);',
        '    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);',
        '    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);',
        '    [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);',
        '    [DllImport("kernel32.dll")] public static extern uint WaitForSingleObject(IntPtr handle, uint ms);',
        '    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);',
        "    public static void Run(ulong rawHwnd, uint parentPid) {",
        "        try { SetProcessDpiAwarenessContext((IntPtr)(-4)); } catch {}",
        "        IntPtr h = new IntPtr(unchecked((long)rawHwnd));",
        "        IntPtr hParent = parentPid > 0 ? OpenProcess(0x00100000u, false, parentPid) : IntPtr.Zero;",
        "        try {",
        "            bool hasPrev = false;",
        "            bool prevExists = false;",
        "            bool prevMin = false;",
        "            int prevW = -1;",
        "            int prevH = -1;",
        "            while (true) {",
        "                bool exists = IsWindow(h);",
        "                bool min = false;",
        "                int w = 0;",
        "                int ht = 0;",
        "                if (exists) {",
        "                    min = IsIconic(h);",
        "                    if (!min) {",
        "                        RECT r;",
        "                        if (GetClientRect(h, out r)) {",
        "                            w = Math.Max(0, r.R - r.L);",
        "                            ht = Math.Max(0, r.B - r.T);",
        "                        }",
        "                    }",
        "                }",
        "                if (!hasPrev || exists != prevExists || min != prevMin || w != prevW || ht != prevH) {",
        "                    hasPrev = true;",
        "                    prevExists = exists;",
        "                    prevMin = min;",
        "                    prevW = w;",
        "                    prevH = ht;",
        '                    Console.Out.WriteLine("{\\"exists\\":" + (exists ? "true" : "false") + ",\\"minimized\\":" + (min ? "true" : "false") + ",\\"width\\":" + w + ",\\"height\\":" + ht + "}");',
        "                    Console.Out.Flush();",
        "                }",
        "                if (!exists) break;",
        "                if (hParent != IntPtr.Zero) {",
        "                    if (WaitForSingleObject(hParent, 400u) != 0x00000102u) break;",
        "                } else {",
        "                    System.Threading.Thread.Sleep(400);",
        "                }",
        "            }",
        "        } finally {",
        "            if (hParent != IntPtr.Zero) CloseHandle(hParent);",
        "        }",
        "    }",
        "}",
        "'@",
        `[WinStateWatch]::Run([uint64]${hwndDecimal}, [uint32]${safeParentPid})`,
    ].join("\n");
}

/**
 * Spawns a single lightweight persistent PowerShell/Win32 process that watches an HWND's
 * existence, minimized state, and DPI-aware client rect at ~0% CPU, emitting JSON only on changes.
 * Automatically exits if the parent Node/Electron process terminates.
 */
export function startWin32WindowWatcher(
    windowHwnd: string,
    onStateChange: (state: Win32WindowState) => void,
    onUnexpectedExit?: () => void
): Win32WindowWatcherHandle | null {
    if (process.platform !== "win32" || !isValidWindowHwnd(windowHwnd)) {
        return null;
    }

    const hwndDecimal = BigInt(windowHwnd).toString(10);
    const script = buildWatcherScript(hwndDecimal, process.pid);
    const encoded = Buffer.from(script, "utf16le").toString("base64");

    let stopped = false;
    let resolvedInitial = false;
    let startupTimer: ReturnType<typeof setTimeout> | null = null;
    let proc: ChildProcess | null = null;
    let lineBuffer = "";
    let exitReported = false;

    let resolveInitialFn!: (state: Win32WindowState | null) => void;
    const initialState = new Promise<Win32WindowState | null>(resolve => {
        resolveInitialFn = resolve;
    });

    const settleInitial = (state: Win32WindowState | null) => {
        if (resolvedInitial) return;
        resolvedInitial = true;
        if (startupTimer) {
            clearTimeout(startupTimer);
            startupTimer = null;
        }
        resolveInitialFn(state);
    };

    const reportUnexpectedExit = () => {
        if (stopped || exitReported) return;
        exitReported = true;
        settleInitial(null);
        try {
            onUnexpectedExit?.();
        } catch {
            // ignore callback exceptions
        }
    };

    try {
        proc = spawn(
            getWin32PowerShellPath(),
            ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
            {
                windowsHide: true,
                stdio: ["ignore", "pipe", "ignore"],
                shell: false,
            }
        );
    } catch {
        settleInitial(null);
        return {
            initialState,
            stop: () => Promise.resolve(),
        };
    }

    startupTimer = setTimeout(() => {
        settleInitial(null);
    }, STARTUP_TIMEOUT_MS);
    startupTimer.unref?.();

    const activeProc = proc;
    activeProc.stdout?.on("data", (chunk: Buffer) => {
        if (stopped) return;
        lineBuffer += chunk.toString("utf8");
        let nlIdx = lineBuffer.indexOf("\n");
        while (nlIdx !== -1) {
            const line = lineBuffer.slice(0, nlIdx);
            lineBuffer = lineBuffer.slice(nlIdx + 1);
            nlIdx = lineBuffer.indexOf("\n");
            const state = parseStateLine(line);
            if (!state) continue;
            if (!resolvedInitial) {
                settleInitial(state);
            } else if (!stopped) {
                try {
                    onStateChange(state);
                } catch {
                    // ignore callback exceptions
                }
            }
        }
        if (lineBuffer.length > 4096) {
            lineBuffer = lineBuffer.slice(-1024);
        }
    });

    activeProc.once("error", () => {
        reportUnexpectedExit();
    });
    activeProc.once("close", () => {
        reportUnexpectedExit();
    });

    return {
        initialState,
        stop: (sync = false) => {
            if (stopped) return Promise.resolve();
            stopped = true;
            settleInitial(null);
            if (!activeProc) return Promise.resolve();
            return killProcessTree(activeProc, sync);
        },
    };
}
