/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { getManagedBinDir } from "./ffmpegManager";

const execFileAsync = promisify(execFile);

export const AUDIO_HELPER_VERSION = "p2p-audio-capture 1.0.0";

const AUDIO_HELPER_DOWNLOAD = {
    binaryUrl: "https://github.com/lightniing1/Vencord/releases/download/devbuild/p2p-audio-capture.exe",
    sha256Url: "https://github.com/lightniing1/Vencord/releases/download/devbuild/p2p-audio-capture.sha256",
    allowedHosts: new Set([
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
    ]),
    maxBytes: 5 * 1024 * 1024,
    maxRedirects: 5,
    timeoutMs: 30_000,
};

let verifiedHelperPath: string | null = null;
let pendingEnsure: Promise<string | null> | null = null;

export function getManagedAudioHelperPath(): string {
    return path.join(getManagedBinDir(), "p2p-audio-capture.exe");
}

async function probeAudioHelper(binaryPath: string): Promise<boolean> {
    try {
        const { stdout } = await execFileAsync(binaryPath, ["--version"], {
            timeout: 4_000,
            windowsHide: true,
        });
        return stdout.trim() === AUDIO_HELPER_VERSION;
    } catch {
        return false;
    }
}

async function fetchAllowlistedHttps(initialUrl: string, signal: AbortSignal): Promise<Response> {
    let current = initialUrl;
    for (let hop = 0; hop <= AUDIO_HELPER_DOWNLOAD.maxRedirects; hop++) {
        const parsed = new URL(current);
        if (parsed.protocol !== "https:" || !AUDIO_HELPER_DOWNLOAD.allowedHosts.has(parsed.hostname)) {
            throw new Error(`Refusing audio helper download from untrusted origin: ${parsed.origin}`);
        }
        const res = await fetch(parsed.toString(), { redirect: "manual", signal });
        if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get("location");
            if (!loc) throw new Error(`Redirect missing Location header (HTTP ${res.status}).`);
            current = new URL(loc, parsed).toString();
            continue;
        }
        return res;
    }
    throw new Error("Too many redirects while downloading audio capture helper.");
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
    const declaredLen = Number(res.headers.get("content-length") ?? "0");
    if (declaredLen > maxBytes) {
        throw new Error("Audio capture helper download exceeds maximum allowed size.");
    }
    if (!res.body) {
        throw new Error("Empty HTTP response body.");
    }

    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of res.body) {
        const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        total += u8.byteLength;
        if (total > maxBytes) {
            throw new Error("Audio capture helper download exceeds maximum allowed size.");
        }
        chunks.push(u8);
    }

    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
    }
    return out;
}

/** Checks if `p2p-audio-capture.exe` is already installed locally and matches our expected version. */
export async function resolveAudioHelper(): Promise<string | null> {
    if (process.platform !== "win32") return null;
    if (verifiedHelperPath && fs.existsSync(verifiedHelperPath)) {
        return verifiedHelperPath;
    }
    const target = getManagedAudioHelperPath();
    if (!fs.existsSync(target)) return null;
    if (await probeAudioHelper(target)) {
        verifiedHelperPath = target;
        return target;
    }
    return null;
}

async function downloadAndVerifyAudioHelper(): Promise<string | null> {
    const binDir = getManagedBinDir();
    await fsp.mkdir(binDir, { recursive: true });
    const tmpExe = path.join(binDir, `p2p-audio-tmp-${crypto.randomBytes(8).toString("hex")}.exe`);

    try {
        const signal = AbortSignal.timeout(AUDIO_HELPER_DOWNLOAD.timeoutMs);
        const [shaRes, binRes] = await Promise.all([
            fetchAllowlistedHttps(AUDIO_HELPER_DOWNLOAD.sha256Url, signal),
            fetchAllowlistedHttps(AUDIO_HELPER_DOWNLOAD.binaryUrl, signal),
        ]);
        if (!shaRes.ok || !binRes.ok) {
            return null;
        }

        const shaBytes = await readBoundedBytes(shaRes, 4096);
        const shaText = Buffer.from(shaBytes).toString("utf8").trim();
        const shaMatch = /^([a-f0-9]{64})\b/i.exec(shaText);
        if (!shaMatch) {
            return null;
        }
        const expectedSha = shaMatch[1].toLowerCase();

        const exeBytes = await readBoundedBytes(binRes, AUDIO_HELPER_DOWNLOAD.maxBytes);
        const actualSha = crypto.createHash("sha256").update(exeBytes).digest("hex").toLowerCase();
        if (actualSha !== expectedSha) {
            return null;
        }

        await fsp.writeFile(tmpExe, exeBytes);
        if (!(await probeAudioHelper(tmpExe))) {
            return null;
        }

        const target = getManagedAudioHelperPath();
        await fsp.rename(tmpExe, target);
        verifiedHelperPath = target;
        return target;
    } catch {
        return null;
    } finally {
        await fsp.rm(tmpExe, { force: true }).catch(() => {});
    }
}

/**
 * Resolves or auto-downloads `p2p-audio-capture.exe` on Windows.
 * Fails soft (returns `null`) so video streaming always works even if audio helper is unavailable.
 */
export async function ensureAudioHelper(): Promise<string | null> {
    if (process.platform !== "win32") return null;
    const existing = await resolveAudioHelper();
    if (existing) return existing;

    if (!pendingEnsure) {
        pendingEnsure = downloadAndVerifyAudioHelper().finally(() => {
            pendingEnsure = null;
        });
    }
    return pendingEnsure;
}
