/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import dgram from "node:dgram";
import path from "node:path";

import { isGlobalUnicastIpv6, isValidPassphrase, isValidPort } from "./protocol";

export const SRT_LATENCY_LOW_US = 80_000;
export const SRT_LATENCY_FIDELITY_US = 150_000;
export const SRT_SOCKET_BUF_BYTES = 16 * 1024 * 1024;

export function redactSecrets(text: string): string {
    return text.replace(/passphrase=(?:\[REDACTED\])?[^&\s'"]+/gi, "passphrase=[REDACTED]");
}

function getWin32TaskkillPath(): string {
    return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
}

export function getWin32PowerShellPath(): string {
    return path.join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe"
    );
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

export function killProcessTree(proc: ChildProcess, sync = false): Promise<void> {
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
export function stopAudioHelperGracefully(proc: ChildProcess, sync: boolean): Promise<void> {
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

export function buildSrtUrl(
    ipv6: string,
    port: number,
    mode: "rendezvous" | "listener" | "caller",
    passphrase: string,
    isSender: boolean,
    allowLoopback: boolean,
    latencyUs = SRT_LATENCY_FIDELITY_US
): string {
    if (!isGlobalUnicastIpv6(ipv6, allowLoopback)) throw new Error("Invalid peer IPv6 address.");
    if (!isValidPort(port)) throw new Error("Invalid SRT port.");
    if (!isValidPassphrase(passphrase)) throw new Error("Invalid SRT passphrase.");
    const safeLatency = Number.isFinite(latencyUs)
        ? Math.max(40_000, Math.min(500_000, Math.trunc(latencyUs)))
        : SRT_LATENCY_FIDELITY_US;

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

export function spawnFfmpeg(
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
