/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { unzip } from "fflate";

import type { ConcreteEncoderKind, VideoEncoderKind } from "./protocol";

const execFileAsync = promisify(execFile);

/**
 * Immutable pinned FFmpeg Windows release (GyanD/codexffmpeg git build with `gfxcapture dup_frames`, libsrt, and NVENC/AMF/QSV).
 * Includes upstream FFmpeg commit 9627f97678279549b45d459290f35a29b0dc0cfe (`avfilter/vsrc_gfxcapture: add dup_frames option`).
 * Download fails closed if SHA-256 verification fails or redirects leave the allowlisted HTTPS hosts.
 */
const FFMPEG_WIN_DOWNLOAD = {
    url: "https://github.com/GyanD/codexffmpeg/releases/download/2026-12-24-git-2e805fa820/ffmpeg-2026-12-24-git-2e805fa820-essentials_build.zip",
    sha256: "4da0bc2380c9dab04bfb6b0c9c2cf4a5fd36a6b79b2282c404416c75559efbc9",
    allowedHosts: new Set([
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
    ]),
    maxBytes: 250 * 1024 * 1024,
    maxRedirects: 5,
    timeoutMs: 120_000,
};

const UNC_OR_DEVICE_RE = /^(\\\\|\/\/|\\\\[?.]\\)/;
const WIN32_LOCAL_DRIVE_RE = /^[A-Za-z]:\\/;

export interface FfmpegCapabilities {
    binaryPath: string;
    hasLibsrt: boolean;
    hasGfxcapture: boolean;
    /** True when `gfxcapture` supports `dup_frames` (prevents static-window B-frame stalls). */
    hasGfxcaptureDupFrames?: boolean;
    hasDdagrab: boolean;
    ddagrabWorking: boolean;
    availableEncoders: ConcreteEncoderKind[];
    /** Encoders verified to actually initialize on this machine's real hardware/CPU. */
    workingEncoders: ConcreteEncoderKind[];
    /** Hardware encoders verified to accept zero-copy `d3d11` frames directly from `gfxcapture`. */
    directD3d11Encoders: ConcreteEncoderKind[];
    /** Hardware encoders verified to accept zero-copy `d3d11` frames directly from `ddagrab`. */
    directD3d11DdagrabEncoders: ConcreteEncoderKind[];
    /** Verified Linux VA-API DRM render node (e.g. `/dev/dri/renderD128`). */
    vaapiDevice?: string;
    /** True when Linux FFmpeg supports PulseAudio/PipeWire monitor capture (`-f pulse`). */
    hasPulse?: boolean;
    /** Available H.264 encoders for viewer compatibility fallback. */
    availableH264Encoders?: string[];
    /** Encoders verified to emit real out-of-order B-frames on this machine's hardware/CPU. */
    bframeEncoders?: string[];
    /** NVENC encoders verified to support `-b_ref_mode middle` alongside `-bf 3 -delay 4`. */
    bRefModeMiddleEncoders?: string[];
}

const probeCache = new Map<string, FfmpegCapabilities>();
const pendingProbes = new Map<string, Promise<FfmpegCapabilities | null>>();
const probeEpochs = new Map<string, number>();

export function getManagedBinDir(): string {
    const base =
        process.platform === "win32"
            ? process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming")
            : process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share");
    return path.join(base, "Vencord", "p2pStream", "bin");
}

export function getManagedFfmpegPath(): string {
    const exe = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
    return path.join(getManagedBinDir(), exe);
}

/**
 * Validates a renderer-supplied custom FFmpeg path to prevent arbitrary binary execution
 * or UNC/SMB NTLM hash leakage.
 */
export function validateCustomFfmpegPath(raw: string): string | null {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 512) return null;
    if (UNC_OR_DEVICE_RE.test(trimmed)) return null;
    if (!path.isAbsolute(trimmed)) return null;

    // Normalize BEFORE checking UNC/drive prefix so mixed-slash UNC (`\/evil\share`) cannot bypass
    const normalized = path.normalize(trimmed);
    if (UNC_OR_DEVICE_RE.test(normalized)) return null;
    if (process.platform === "win32" && !WIN32_LOCAL_DRIVE_RE.test(normalized)) return null;

    const expectedBase = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
    if (path.basename(normalized).toLowerCase() !== expectedBase) return null;

    try {
        const stat = fs.statSync(normalized);
        if (!stat.isFile()) return null;
    } catch {
        return null;
    }
    return normalized;
}

function findLinuxVaapiDevice(): string | undefined {
    if (process.platform !== "linux") return undefined;
    const preferred = "/dev/dri/renderD128";
    try {
        fs.accessSync(preferred, fs.constants.R_OK | fs.constants.W_OK);
        return preferred;
    } catch {
        // check any render node
    }
    try {
        const entries = fs.readdirSync("/dev/dri").filter(n => /^renderD\d+$/.test(n)).sort();
        for (const name of entries) {
            const devPath = `/dev/dri/${name}`;
            try {
                fs.accessSync(devPath, fs.constants.R_OK | fs.constants.W_OK);
                return devPath;
            } catch {
                // continue
            }
        }
    } catch {
        // no /dev/dri access
    }
    return undefined;
}

async function testEncoderWorks(
    binaryPath: string,
    encoder: ConcreteEncoderKind,
    vaapiDevice?: string
): Promise<boolean> {
    if (encoder === "libx265") return true;
    if (encoder === "hevc_vaapi") {
        if (process.platform !== "linux" || !vaapiDevice) return false;
        try {
            await execFileAsync(
                binaryPath,
                [
                    "-hide_banner",
                    "-loglevel", "error",
                    "-vaapi_device", vaapiDevice,
                    "-f", "lavfi",
                    "-i", "color=c=black:s=256x256:r=30:d=0.05",
                    "-vf", "format=nv12,hwupload",
                    "-frames:v", "1",
                    "-c:v", "hevc_vaapi",
                    "-f", "null",
                    "-",
                ],
                { timeout: 6000, windowsHide: true }
            );
            return true;
        } catch {
            return false;
        }
    }
    try {
        const pixFmt = encoder === "hevc_qsv" && process.platform !== "win32" ? "nv12" : "yuv420p";
        await execFileAsync(
            binaryPath,
            [
                "-hide_banner",
                "-loglevel", "error",
                "-f", "lavfi",
                "-i", "color=c=black:s=256x256:r=30:d=0.05",
                "-frames:v", "1",
                "-pix_fmt", pixFmt,
                "-c:v", encoder,
                "-f", "null",
                "-",
            ],
            { timeout: 6000, windowsHide: true }
        );
        return true;
    } catch {
        return false;
    }
}

async function testDirectD3d11FilterWorks(
    binaryPath: string,
    encoder: ConcreteEncoderKind,
    filterExpr: string
): Promise<boolean> {
    if (process.platform !== "win32" || (encoder !== "hevc_nvenc" && encoder !== "hevc_amf")) {
        return false;
    }
    try {
        await execFileAsync(
            binaryPath,
            [
                "-hide_banner",
                "-loglevel", "error",
                "-filter_complex", filterExpr,
                "-frames:v", "1",
                "-c:v", encoder,
                "-profile:v", "main",
                "-f", "null",
                "-",
            ],
            { timeout: 6000, windowsHide: true }
        );
        return true;
    } catch {
        return false;
    }
}

async function testDirectD3d11Works(
    binaryPath: string,
    encoder: ConcreteEncoderKind,
    hasGfxcaptureDupFrames = false
): Promise<boolean> {
    const dupOpt = hasGfxcaptureDupFrames ? ":dup_frames=1" : "";
    return testDirectD3d11FilterWorks(
        binaryPath,
        encoder,
        `gfxcapture=monitor_idx=0:max_framerate=30${dupOpt}:width=-2:height=-2`
    );
}

async function testDirectD3d11DdagrabWorks(binaryPath: string, encoder: ConcreteEncoderKind): Promise<boolean> {
    return testDirectD3d11FilterWorks(
        binaryPath,
        encoder,
        "ddagrab=output_idx=0:framerate=30:output_fmt=bgra:allow_fallback=1"
    );
}

function hasOutOfOrderBFrames(framecrcOut: string): boolean {
    const lineRe = /^0,\s*(-?\d+),\s*(-?\d+),/gm;
    let count = 0;
    let prevPts: number | null = null;
    let sawBFrame = false;
    let m: RegExpExecArray | null;
    while ((m = lineRe.exec(framecrcOut)) !== null) {
        const pts = Number(m[2]);
        if (!Number.isFinite(pts)) continue;
        count++;
        if (prevPts !== null && pts < prevPts) {
            sawBFrame = true;
        }
        prevPts = pts;
    }
    return count >= 6 && sawBFrame;
}

async function runBframeProbe(
    binaryPath: string,
    encoder: string,
    encoderFlags: string[],
    vaapiDevice?: string
): Promise<boolean> {
    const isVaapi = encoder.endsWith("_vaapi");
    if (isVaapi && !vaapiDevice) return false;
    const pixFmt =
        (encoder === "hevc_qsv" || encoder === "h264_qsv") && process.platform !== "win32" ? "nv12" : "yuv420p";
    const args = isVaapi
        ? [
              "-hide_banner",
              "-loglevel", "error",
              "-init_hw_device", `vaapi=va:${vaapiDevice}`,
              "-filter_hw_device", "va",
              "-f", "lavfi",
              "-i", "testsrc2=size=256x256:rate=30:duration=0.4",
              "-frames:v", "12",
              "-vf", "format=nv12,hwupload",
              "-c:v", encoder,
              ...encoderFlags,
              "-f", "framecrc",
              "-",
          ]
        : [
              "-hide_banner",
              "-loglevel", "error",
              "-f", "lavfi",
              "-i", "testsrc2=size=256x256:rate=30:duration=0.4",
              "-frames:v", "12",
              "-pix_fmt", pixFmt,
              "-c:v", encoder,
              ...encoderFlags,
              "-f", "framecrc",
              "-",
          ];
    try {
        const { stdout } = await execFileAsync(binaryPath, args, { timeout: 8000, windowsHide: true });
        return hasOutOfOrderBFrames(stdout);
    } catch {
        return false;
    }
}

/** Verifies whether an encoder genuinely emits B-frames (not just accepting the flag and silently emitting 0). */
export async function testEncoderBframesWorks(
    binaryPath: string,
    encoder: string,
    vaapiDevice?: string
): Promise<{ supported: boolean; bRefModeMiddle: boolean }> {
    if (encoder === "libx265" || encoder === "libx264") {
        return { supported: true, bRefModeMiddle: false };
    }
    if (encoder === "hevc_nvenc" || encoder === "h264_nvenc") {
        const midOk = await runBframeProbe(
            binaryPath,
            encoder,
            ["-preset", "p5", "-tune", "hq", "-bf", "3", "-delay", "4", "-b_ref_mode", "middle", "-forced-idr", "1"],
            vaapiDevice
        );
        if (midOk) return { supported: true, bRefModeMiddle: true };
        const plainOk = await runBframeProbe(
            binaryPath,
            encoder,
            ["-preset", "p5", "-tune", "hq", "-bf", "3", "-delay", "4", "-forced-idr", "1"],
            vaapiDevice
        );
        return { supported: plainOk, bRefModeMiddle: false };
    }
    if (encoder === "h264_amf") {
        const ok = await runBframeProbe(
            binaryPath,
            encoder,
            ["-usage", "transcoding", "-rc", "vbr_peak", "-vbaq", "0", "-bf", "2", "-forced_idr", "1", "-async_depth", "4"],
            vaapiDevice
        );
        return { supported: ok, bRefModeMiddle: false };
    }
    if (encoder === "hevc_amf") {
        const ok = await runBframeProbe(
            binaryPath,
            encoder,
            ["-usage", "transcoding", "-rc", "vbr_peak", "-vbaq", "0", "-bf", "2", "-header_insertion_mode", "idr", "-forced_idr", "1", "-async_depth", "4"],
            vaapiDevice
        );
        return { supported: ok, bRefModeMiddle: false };
    }
    if (encoder === "hevc_qsv" || encoder === "h264_qsv") {
        const ok = await runBframeProbe(
            binaryPath,
            encoder,
            ["-preset", "faster", "-scenario", "livestreaming", "-extbrc", "1", "-mbbrc", "1", "-bf", "3", "-async_depth", "4", "-forced_idr", "1"],
            vaapiDevice
        );
        return { supported: ok, bRefModeMiddle: false };
    }
    if (encoder === "hevc_vaapi" || encoder === "h264_vaapi") {
        const ok = await runBframeProbe(binaryPath, encoder, ["-rc_mode", "VBR", "-bf", "3", "-async_depth", "4"], vaapiDevice);
        return { supported: ok, bRefModeMiddle: false };
    }
    return { supported: false, bRefModeMiddle: false };
}

async function testDdagrabCpuWorks(binaryPath: string): Promise<boolean> {
    if (process.platform !== "win32") return false;
    try {
        await execFileAsync(
            binaryPath,
            [
                "-hide_banner",
                "-loglevel", "error",
                "-filter_complex", "ddagrab=output_idx=0:framerate=30:output_fmt=bgra:allow_fallback=1,hwdownload,format=bgra",
                "-frames:v", "1",
                "-f", "null",
                "-",
            ],
            { timeout: 6000, windowsHide: true }
        );
        return true;
    } catch {
        return false;
    }
}

async function probeBinary(binaryPath: string): Promise<FfmpegCapabilities | null> {
    const cached = probeCache.get(binaryPath);
    if (cached) return cached;
    const inflight = pendingProbes.get(binaryPath);
    if (inflight) return inflight;

    const startEpoch = probeEpochs.get(binaryPath) ?? 0;
    const promise = (async (): Promise<FfmpegCapabilities | null> => {
        try {
            const [{ stdout: verOut }, { stdout: encOut }, { stdout: fltOut }, devOut] = await Promise.all([
                execFileAsync(binaryPath, ["-version"], { timeout: 5000, windowsHide: true }),
                execFileAsync(binaryPath, ["-hide_banner", "-encoders"], { timeout: 5000, windowsHide: true }),
                execFileAsync(binaryPath, ["-hide_banner", "-filters"], { timeout: 5000, windowsHide: true }),
                process.platform === "linux"
                    ? execFileAsync(binaryPath, ["-hide_banner", "-devices"], { timeout: 5000, windowsHide: true })
                          .then(r => r.stdout)
                          .catch(() => "")
                    : Promise.resolve(""),
            ]);

            const hasLibsrt = verOut.includes("--enable-libsrt");
            const hasGfxcapture = /\bgfxcapture\b/.test(fltOut);
            let gfxHelpOut = "";
            if (process.platform === "win32" && hasGfxcapture) {
                for (let attempt = 0; attempt < 2; attempt++) {
                    gfxHelpOut = await execFileAsync(binaryPath, ["-hide_banner", "-h", "filter=gfxcapture"], {
                        timeout: 10_000,
                        windowsHide: true,
                    })
                        .then(r => r.stdout)
                        .catch(() => "");
                    if (gfxHelpOut) break;
                }
            }
            const hasGfxcaptureDupFrames = hasGfxcapture && /\bdup_frames\b/.test(gfxHelpOut);
        const hasDdagrab = /\bddagrab\b/.test(fltOut);
        const hasPulse = process.platform === "linux" && /\bpulse\b/.test(devOut);
        const vaapiDevice = findLinuxVaapiDevice();
        const candidates: ConcreteEncoderKind[] = ["hevc_nvenc", "hevc_amf", "hevc_qsv", "hevc_vaapi", "libx265"];
        const availableEncoders = candidates.filter(enc => new RegExp(`\\b${enc}\\b`).test(encOut));
        const h264Candidates = ["h264_nvenc", "h264_amf", "h264_qsv", "h264_vaapi", "libx264"];
        const availableH264Encoders = h264Candidates.filter(enc => new RegExp(`\\b${enc}\\b`).test(encOut));

        if (process.platform === "win32" && !hasLibsrt) {
            return {
                binaryPath,
                hasLibsrt,
                hasGfxcapture,
                hasGfxcaptureDupFrames,
                hasDdagrab,
                ddagrabWorking: false,
                availableEncoders,
                workingEncoders: [],
                directD3d11Encoders: [],
                directD3d11DdagrabEncoders: [],
            };
        }

        // Probe real GPU availability in parallel so Auto never picks a missing GPU encoder (e.g. NVENC on an AMD PC)
        const probeResults = await Promise.all(
            availableEncoders.map(async enc => ({ enc, ok: await testEncoderWorks(binaryPath, enc, vaapiDevice) }))
        );
        const workingEncoders = probeResults.filter(r => r.ok).map(r => r.enc);

        let directD3d11Encoders: ConcreteEncoderKind[] = [];
        let directD3d11DdagrabEncoders: ConcreteEncoderKind[] = [];
        if (process.platform === "win32" && (hasGfxcapture || hasDdagrab)) {
            const d3dCandidates = workingEncoders.filter(e => e === "hevc_nvenc" || e === "hevc_amf");
            const [gfxResults, ddaResults] = await Promise.all([
                hasGfxcapture
                    ? Promise.all(
                          d3dCandidates.map(async enc => ({
                              enc,
                              ok: await testDirectD3d11Works(binaryPath, enc, hasGfxcaptureDupFrames),
                          }))
                      )
                    : Promise.resolve([]),
                hasDdagrab
                    ? Promise.all(d3dCandidates.map(async enc => ({ enc, ok: await testDirectD3d11DdagrabWorks(binaryPath, enc) })))
                    : Promise.resolve([]),
            ]);
            directD3d11Encoders = gfxResults.filter(r => r.ok).map(r => r.enc);
            directD3d11DdagrabEncoders = ddaResults.filter(r => r.ok).map(r => r.enc);
        }

        const ddagrabWorking =
            directD3d11DdagrabEncoders.length > 0 || (hasDdagrab && (await testDdagrabCpuWorks(binaryPath)));

        // Probe real B-frame emission sequentially to avoid tripping consumer GPU session limits (e.g. NVENC)
        const hwBframeCandidates = new Set<string>();
        for (const enc of workingEncoders) {
            if (enc === "libx265") continue;
            hwBframeCandidates.add(enc);
            const h264Pair = enc.replace(/^hevc_/, "h264_");
            if (h264Pair !== enc && availableH264Encoders.includes(h264Pair)) {
                hwBframeCandidates.add(h264Pair);
            }
        }
        const bframeEncoders: string[] = [];
        const bRefModeMiddleEncoders: string[] = [];
        for (const enc of hwBframeCandidates) {
            const r = await testEncoderBframesWorks(binaryPath, enc, vaapiDevice);
            if (r.supported) bframeEncoders.push(enc);
            if (r.bRefModeMiddle) bRefModeMiddleEncoders.push(enc);
        }
        if (availableEncoders.includes("libx265")) bframeEncoders.push("libx265");
        if (availableH264Encoders.includes("libx264")) bframeEncoders.push("libx264");

        const caps: FfmpegCapabilities = {
            binaryPath,
            hasLibsrt,
            hasGfxcapture,
            hasGfxcaptureDupFrames,
            hasDdagrab,
            ddagrabWorking,
            availableEncoders,
            workingEncoders,
            directD3d11Encoders,
            directD3d11DdagrabEncoders,
            vaapiDevice,
            hasPulse,
            availableH264Encoders,
            bframeEncoders,
            bRefModeMiddleEncoders,
        };
        if ((probeEpochs.get(binaryPath) ?? 0) === startEpoch) {
            probeCache.set(binaryPath, caps);
        }
        return caps;
        } catch {
            return null;
        }
    })();

    pendingProbes.set(binaryPath, promise);
    try {
        return await promise;
    } finally {
        if (pendingProbes.get(binaryPath) === promise) {
            pendingProbes.delete(binaryPath);
        }
    }
}

/**
 * Resolves a working `ffmpeg` binary in priority order:
 * 1. Validated explicit user-configured path (accepted if it has `libsrt`)
 * 2. Managed plugin bin directory (`%APPDATA%/Vencord/p2pStream/bin/ffmpeg.exe`)
 * 3. System PATH (`ffmpeg`) — on Windows, requires `gfxcapture` (FFmpeg 8.1+) so older system installs
 *    don't shadow the plugin's own auto-downloaded FFmpeg binary.
 */
export async function resolveFfmpeg(
    customPath?: string,
    opts?: { requireGfxcaptureDupFrames?: boolean }
): Promise<FfmpegCapabilities | null> {
    const requireLibsrt = process.platform === "win32";
    const requireDupFrames = process.platform === "win32" && Boolean(opts?.requireGfxcaptureDupFrames);
    if (customPath && customPath.trim()) {
        const safePath = validateCustomFfmpegPath(customPath);
        if (!safePath) {
            throw new Error(
                `Invalid custom FFmpeg path: must be an absolute local path to ${process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg"}.`
            );
        }
        const caps = await probeBinary(safePath);
        if (caps && (!requireLibsrt || caps.hasLibsrt)) return caps;
    }

    const requireGfx = process.platform === "win32";
    const managed = getManagedFfmpegPath();
    if (fs.existsSync(managed)) {
        const caps = await probeBinary(managed);
        if (
            caps &&
            (!requireLibsrt || caps.hasLibsrt) &&
            (!requireGfx || caps.hasGfxcapture) &&
            (!requireDupFrames || Boolean(caps.hasGfxcaptureDupFrames))
        ) {
            return caps;
        }
    }

    const sysCaps = await probeBinary("ffmpeg");
    if (
        sysCaps &&
        (!requireLibsrt || sysCaps.hasLibsrt) &&
        (!requireGfx || sysCaps.hasGfxcapture) &&
        (!requireDupFrames || Boolean(sysCaps.hasGfxcaptureDupFrames))
    ) {
        return sysCaps;
    }

    return null;
}

/** Picks the best verified working hardware HEVC encoder available (falling back to libx265). */
export function selectBestEncoder(
    caps: FfmpegCapabilities,
    requested: VideoEncoderKind
): ConcreteEncoderKind {
    const pool = caps.workingEncoders.length > 0 ? caps.workingEncoders : caps.availableEncoders;
    if (requested !== "auto" && pool.includes(requested)) {
        return requested;
    }
    const order: ConcreteEncoderKind[] = ["hevc_nvenc", "hevc_amf", "hevc_qsv", "hevc_vaapi", "libx265"];
    for (const enc of order) {
        if (pool.includes(enc)) return enc;
    }
    return "libx265";
}

async function fetchAllowlistedHttps(initialUrl: string, signal: AbortSignal): Promise<Response> {
    let current = initialUrl;
    for (let hop = 0; hop <= FFMPEG_WIN_DOWNLOAD.maxRedirects; hop++) {
        const parsed = new URL(current);
        if (parsed.protocol !== "https:" || !FFMPEG_WIN_DOWNLOAD.allowedHosts.has(parsed.hostname)) {
            throw new Error(`Refusing FFmpeg download from untrusted origin: ${parsed.origin}`);
        }
        const res = await fetch(parsed.toString(), { redirect: "manual", signal });
        if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get("location");
            void res.body?.cancel().catch(() => {});
            if (!loc) throw new Error(`Redirect response missing Location header (HTTP ${res.status}).`);
            current = new URL(loc, parsed).toString();
            continue;
        }
        return res;
    }
    throw new Error("Too many redirects while downloading FFmpeg.");
}

/**
 * Auto-downloads FFmpeg into the managed plugin bin folder on Windows (zero manual setup for friends).
 * Security guarantees:
 * - Fail-closed mandatory pinned SHA-256 verification.
 * - Strict HTTPS-only allowlisted redirect hops, hard 250 MiB cap, and 120s timeout.
 * - Pure-JS `fflate` ZIP extraction of ONLY `<dir>/bin/ffmpeg.exe` (no `tar` subprocess, no Zip-Slip, no symlinks).
 * - Probes extracted temp binary BEFORE atomically renaming into place.
 */
export async function downloadManagedFfmpeg(
    onProgress?: (percent: number) => void
): Promise<FfmpegCapabilities> {
    if (process.platform !== "win32") {
        throw new Error(
            "Automatic FFmpeg download is supported on Windows only. Please install ffmpeg via your package manager (e.g. `sudo apt install ffmpeg` or `sudo pacman -S ffmpeg`)."
        );
    }
    if (!/^[a-f0-9]{64}$/i.test(FFMPEG_WIN_DOWNLOAD.sha256)) {
        throw new Error("Pinned FFmpeg SHA-256 digest is missing or invalid.");
    }

    const binDir = getManagedBinDir();
    await fsp.mkdir(binDir, { recursive: true });
    const tmpExe = path.join(binDir, `ffmpeg-tmp-${crypto.randomBytes(8).toString("hex")}.exe`);

    try {
        const res = await fetchAllowlistedHttps(
            FFMPEG_WIN_DOWNLOAD.url,
            AbortSignal.timeout(FFMPEG_WIN_DOWNLOAD.timeoutMs)
        );
        if (!res.ok || !res.body) {
            throw new Error(`Failed to download FFmpeg (HTTP ${res.status}).`);
        }

        const declaredLen = Number(res.headers.get("content-length") ?? "0");
        if (declaredLen > FFMPEG_WIN_DOWNLOAD.maxBytes) {
            throw new Error("FFmpeg download exceeds maximum allowed size.");
        }

        const hash = crypto.createHash("sha256");
        const chunks: Uint8Array[] = [];
        let received = 0;

        for await (const chunk of res.body) {
            const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            received += u8.byteLength;
            if (received > FFMPEG_WIN_DOWNLOAD.maxBytes) {
                throw new Error("FFmpeg download exceeded maximum allowed size.");
            }
            hash.update(u8);
            chunks.push(u8);
            if (declaredLen > 0 && onProgress) {
                onProgress(Math.min(95, Math.round((received / declaredLen) * 95)));
            }
        }

        const digest = hash.digest("hex").toLowerCase();
        if (digest !== FFMPEG_WIN_DOWNLOAD.sha256.toLowerCase()) {
            throw new Error(`FFmpeg SHA-256 verification failed (got ${digest}).`);
        }

        const zipBytes = new Uint8Array(received);
        let offset = 0;
        for (const c of chunks) {
            zipBytes.set(c, offset);
            offset += c.byteLength;
        }
        chunks.length = 0;

        const extracted = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
            unzip(
                zipBytes,
                {
                    filter(file) {
                        return (
                            !file.name.includes("..") &&
                            !file.name.startsWith("/") &&
                            /^[A-Za-z0-9._-]+\/bin\/ffmpeg\.exe$/i.test(file.name)
                        );
                    },
                },
                (err, data) => (err ? reject(err) : resolve(data))
            );
        });

        const entryNames = Object.keys(extracted);
        if (entryNames.length !== 1) {
            throw new Error("Downloaded archive did not contain the expected bin/ffmpeg.exe entry.");
        }

        await fsp.writeFile(tmpExe, extracted[entryNames[0]]);
        onProgress?.(98);

        // Verify the extracted binary BEFORE moving into final path
        const probed = await probeBinary(tmpExe);
        if (!probed || !probed.hasLibsrt || !probed.hasGfxcapture || !probed.hasGfxcaptureDupFrames) {
            throw new Error("Downloaded FFmpeg binary failed verification (missing libsrt or gfxcapture dup_frames).");
        }

        const targetPath = getManagedFfmpegPath();
        const oldPath = `${targetPath}.old`;
        await fsp.rm(oldPath, { force: true }).catch(() => {});
        try {
            await fsp.rename(tmpExe, targetPath);
        } catch (err) {
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            const retryable = code === "EPERM" || code === "EACCES" || code === "EBUSY";
            if (!retryable || !fs.existsSync(targetPath)) {
                throw err;
            }
            // NTFS permits renaming a running .exe on the same volume, letting us swap in place cleanly.
            await fsp.rename(targetPath, oldPath);
            try {
                await fsp.rename(tmpExe, targetPath);
            } catch (swapErr) {
                await fsp.rename(oldPath, targetPath).catch(() => {});
                throw swapErr;
            }
            void fsp.rm(oldPath, { force: true }).catch(() => {});
        }
        probeEpochs.set(targetPath, (probeEpochs.get(targetPath) ?? 0) + 1);
        probeCache.delete(targetPath);
        const finalCaps: FfmpegCapabilities = { ...probed, binaryPath: targetPath };
        probeCache.set(targetPath, finalCaps);
        onProgress?.(100);

        return finalCaps;
    } finally {
        probeCache.delete(tmpExe);
        await fsp.rm(tmpExe, { force: true }).catch(() => {});
    }
}
