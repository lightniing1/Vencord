/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { FfmpegCapabilities } from "./ffmpegManager";
import {
    type CaptureBounds,
    type CaptureSourceKind,
    computeScaledDimensions,
    type ConcreteEncoderKind,
    DYNAMIC_FPS,
    mapEncoderForCodec,
    QUALITY_MAXRATE_KBPS,
    type StreamLatencyMode,
    type StreamQualityPreset,
    type StreamResolutionPreset,
    type VideoCodecKind,
} from "./protocol";

export type CaptureBackendKind = "ddagrab" | "gfxcapture" | "gdigrab" | "x11grab" | "override";

const QUALITY_CQ: Record<StreamQualityPreset, number> = {
    very_low: 28,
    low: 24,
    balanced: 20,
    high: 16,
    ultra: 13,
};

export function sanitizeCaptureBounds(bounds?: CaptureBounds): CaptureBounds | null {
    if (!bounds || typeof bounds !== "object") return null;
    const { x, y, width, height } = bounds;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
        return null;
    }
    const w = Math.floor(width / 2) * 2;
    const h = Math.floor(height / 2) * 2;
    if (w < 64 || h < 64 || w > 16384 || h > 16384) return null;
    return {
        x: Math.max(-32768, Math.min(32768, Math.trunc(x))),
        y: Math.max(-32768, Math.min(32768, Math.trunc(y))),
        width: w,
        height: h,
    };
}

export function resolveActiveEncoderName(
    encoder: ConcreteEncoderKind,
    videoCodec: VideoCodecKind,
    caps: Pick<FfmpegCapabilities, "availableH264Encoders">
): string {
    const mapped = mapEncoderForCodec(encoder, videoCodec);
    return videoCodec !== "h264" ||
        !caps.availableH264Encoders ||
        caps.availableH264Encoders.includes(mapped)
        ? mapped
        : "libx264";
}

/** Returns true when `max_fidelity` is active, capture emits steady frames on static scenes, and encoder supports B-frames. */
export function canUseBFrames(
    encoder: ConcreteEncoderKind,
    videoCodec: VideoCodecKind,
    latencyMode: StreamLatencyMode,
    caps: Pick<FfmpegCapabilities, "availableH264Encoders" | "bframeEncoders">,
    captureBackend?: CaptureBackendKind,
    fps?: number
): boolean {
    if (latencyMode !== "max_fidelity") return false;
    // Event-driven WGC (`gfxcapture`) and Dynamic-FPS `ddagrab` (`dup_frames=0`) stop emitting
    // frames on static scenes, which permanently starves B-frame reorder/lookahead buffers.
    if (captureBackend === "gfxcapture") return false;
    if (captureBackend === "ddagrab" && fps === DYNAMIC_FPS) return false;
    const actualEncoder = resolveActiveEncoderName(encoder, videoCodec, caps);
    if (actualEncoder === "libx265" || actualEncoder === "libx264") return true;
    return Boolean(caps.bframeEncoders?.includes(actualEncoder));
}

/** Estimates how far ahead live audio is relative to video leaving the encoder (ms), for lip-sync anchoring. */
export function estimateAudioLeadOffsetMs(
    encoder: ConcreteEncoderKind,
    videoCodec: VideoCodecKind,
    fps: number,
    hasBFrames: boolean,
    caps: Pick<FfmpegCapabilities, "availableH264Encoders">
): number {
    if (!hasBFrames) return 25;
    const effFps = fps === DYNAMIC_FPS ? 60 : Math.max(15, Math.min(240, fps || 60));
    const actualEncoder = resolveActiveEncoderName(encoder, videoCodec, caps);
    let videoDelayMs: number;
    if (actualEncoder === "hevc_nvenc" || actualEncoder === "h264_nvenc") {
        videoDelayMs = Math.round((4 / effFps) * 1000);
    } else if (actualEncoder === "hevc_amf" || actualEncoder === "h264_amf") {
        videoDelayMs = Math.round((4.5 / effFps) * 1000);
    } else if (actualEncoder === "libx264" || actualEncoder === "libx265") {
        videoDelayMs = Math.round((7 / effFps) * 1000);
    } else {
        videoDelayMs = Math.round((5 / effFps) * 1000);
    }
    return Math.max(0, Math.min(600, videoDelayMs - 20));
}

export interface BuildCaptureArgsOptions {
    sourceKind: CaptureSourceKind;
    monitorIdx: number;
    windowHwnd: string | undefined;
    fps: number;
    encoder: ConcreteEncoderKind;
    quality: StreamQualityPreset;
    latencyMode: StreamLatencyMode;
    caps: FfmpegCapabilities;
    captureBackend: CaptureBackendKind;
    captureInputOverride?: string[];
    monitorBounds?: CaptureBounds;
    videoCodec?: VideoCodecKind;
    resolution?: StreamResolutionPreset;
    sourceWidth?: number;
    sourceHeight?: number;
    monitorRefreshRate?: number;
}

export function buildCaptureArgs(opts: BuildCaptureArgsOptions): {
    args: string[];
    zeroCopy: boolean;
    hasBFrames: boolean;
} {
    const {
        sourceKind,
        monitorIdx,
        windowHwnd,
        encoder,
        quality,
        latencyMode,
        caps,
        captureBackend,
        captureInputOverride,
        monitorBounds,
        videoCodec = "hevc",
        resolution = "native",
        sourceWidth,
        sourceHeight,
    } = opts;

    const isDynamic = opts.fps === DYNAMIC_FPS;
    const safeFixedFps = isDynamic
        ? 60
        : Number.isFinite(opts.fps)
          ? Math.max(15, Math.min(240, Math.trunc(opts.fps)))
          : 60;
    const safeRefresh = Number.isFinite(opts.monitorRefreshRate)
        ? Math.max(30, Math.min(480, Math.round(opts.monitorRefreshRate!)))
        : undefined;
    const dynamicCeilingFps = safeRefresh ? Math.max(60, Math.min(240, safeRefresh)) : 144;
    // Add 25% Nyquist/DWM jitter headroom so dynamic WGC/DXGI captures never beat-drop at 1.0x display Hz.
    const dynamicCaptureFps = Math.min(240, Math.round(dynamicCeilingFps * 1.25));
    const fixedRateFallbackFps = isDynamic ? Math.min(60, dynamicCeilingFps) : safeFixedFps;

    const scaledTarget = computeScaledDimensions(sourceWidth, sourceHeight, resolution);
    const cpuScaleExpr = scaledTarget?.scaled
        ? `scale=w='min(iw,${scaledTarget.width})':h='min(ih,${scaledTarget.height})':force_original_aspect_ratio=decrease:force_divisible_by=2:out_color_matrix=bt709:out_range=tv:flags=bilinear`
        : "scale=trunc(iw/2)*2:trunc(ih/2)*2:out_color_matrix=bt709:out_range=tv:flags=bilinear";
    const isFidelity = latencyMode === "max_fidelity";
    const isH264 = videoCodec === "h264";
    const actualEncoder = resolveActiveEncoderName(encoder, videoCodec, caps);
    const hasBFrames = canUseBFrames(encoder, videoCodec, latencyMode, caps, captureBackend, opts.fps);
    const cq = QUALITY_CQ[quality] ?? QUALITY_CQ.high;
    const maxrateKbps = QUALITY_MAXRATE_KBPS[quality] ?? QUALITY_MAXRATE_KBPS.high;
    const bufsizeKbps = Math.max(2000, Math.round(maxrateKbps / (isFidelity ? 1 : 2)));

    // QSV maps BGRA to 4:4:4 (RGB4) which conflicts with `-profile:v main`/`high`; feed NV12 to QSV instead.
    const acceptsBgraDirectly =
        actualEncoder === "hevc_nvenc" ||
        actualEncoder === "h264_nvenc" ||
        actualEncoder === "hevc_amf" ||
        actualEncoder === "h264_amf";

    // Fixed FPS uses a Bresenham VFR token bucket with wide tolerance for arbitrary variable game framerates
    // and any monitor VSync grid without half-rate limit cycles. Dynamic FPS omits `select` completely
    // so gfxcapture/ddagrab deliver native event-driven VFR frames up to the display refresh ceiling.
    const vfrSelectFilter = isDynamic
        ? null
        : (() => {
              const frameIntervalSec = (1 / safeFixedFps).toFixed(6);
              const triggerIntervalSec = (0.45 / safeFixedFps).toFixed(6);
              const maxLagSec = (2.5 / safeFixedFps).toFixed(6);
              return `select=if(isnan(prev_selected_t)\\,st(0\\,t)+1\\,if(gte(t\\,ld(0)+${triggerIntervalSec})\\,st(0\\,if(gt(t-ld(0)\\,${maxLagSec})\\,t\\,ld(0)+${frameIntervalSec}))+1\\,0))`;
          })();

    const gfxMaxFramerate = isDynamic
        ? dynamicCaptureFps
        : Math.min(240, Math.max(120, safeFixedFps * 3));
    const ddagrabPollFps = isDynamic
        ? dynamicCaptureFps
        : Math.min(240, Math.max(120, safeFixedFps * 2));

    let inputArgs: string[];
    let needYuv420pFlag = true;
    let useVfrOutput = false;
    let vfrDeclaredFps = fixedRateFallbackFps;
    let zeroCopy = false;

    if (captureBackend === "override" && captureInputOverride) {
        inputArgs = captureInputOverride;
        if (isDynamic) {
            useVfrOutput = true;
            vfrDeclaredFps = dynamicCeilingFps;
        }
    } else if (captureBackend === "ddagrab") {
        // Fixed-FPS B-frame capture enables dup_frames so static desktops never starve the reorder buffer.
        const ddaDupFrames = hasBFrames && !isDynamic ? 1 : 0;
        const ddaBase = `ddagrab=output_idx=${monitorIdx}:framerate=${ddagrabPollFps}:dup_frames=${ddaDupFrames}:output_fmt=bgra:allow_fallback=1`;
        const baseFilter = vfrSelectFilter ? `${ddaBase},${vfrSelectFilter}` : ddaBase;
        useVfrOutput = true;
        vfrDeclaredFps = ddagrabPollFps;
        if (!scaledTarget?.scaled && actualEncoder !== "libx264" && caps.directD3d11DdagrabEncoders.includes(encoder)) {
            inputArgs = ["-filter_complex", baseFilter];
            needYuv420pFlag = false;
            zeroCopy = true;
        } else {
            const targetPixFmt =
                acceptsBgraDirectly || actualEncoder === "hevc_qsv" || actualEncoder === "h264_qsv" ? "nv12" : "yuv420p";
            inputArgs = [
                "-filter_complex",
                `${baseFilter},hwdownload,format=bgra,${cpuScaleExpr},format=${targetPixFmt}`,
            ];
            needYuv420pFlag = false;
        }
    } else if (captureBackend === "gfxcapture") {
        // Windows Graphics Capture (FFmpeg 8.1+): capture VFR (only encoding changed frames)
        // with fixed-function bilinear scaling (and optional GPU downscale) on 99%-GPU games.
        const targetOpt = sourceKind === "window" && windowHwnd ? `hwnd=${windowHwnd}` : `monitor_idx=${monitorIdx}`;
        const gfxSizeOpt = scaledTarget?.scaled
            ? `width=${scaledTarget.width}:height=${scaledTarget.height}`
            : "width=-2:height=-2";
        const gfxBase = `gfxcapture=${targetOpt}:max_framerate=${gfxMaxFramerate}:${gfxSizeOpt}:resize_mode=scale_aspect:scale_mode=bilinear`;
        const baseFilter = vfrSelectFilter ? `${gfxBase},${vfrSelectFilter}` : gfxBase;
        useVfrOutput = true;
        vfrDeclaredFps = gfxMaxFramerate;
        if (actualEncoder !== "libx264" && caps.directD3d11Encoders.includes(encoder)) {
            inputArgs = ["-filter_complex", baseFilter];
            needYuv420pFlag = false;
            zeroCopy = true;
        } else if (acceptsBgraDirectly || actualEncoder === "hevc_qsv" || actualEncoder === "h264_qsv") {
            inputArgs = [
                "-filter_complex",
                `${baseFilter},hwdownload,format=bgra,scale=out_color_matrix=bt709:out_range=tv:flags=bilinear,format=nv12`,
            ];
            needYuv420pFlag = false;
        } else {
            inputArgs = [
                "-filter_complex",
                `${baseFilter},hwdownload,format=bgra,scale=out_color_matrix=bt709:out_range=tv:flags=bilinear,format=yuv420p`,
            ];
        }
    } else if (captureBackend === "gdigrab") {
        if (sourceKind === "window" && windowHwnd) {
            inputArgs = [
                "-f", "gdigrab",
                "-framerate", String(fixedRateFallbackFps),
                "-draw_mouse", "1",
                "-i", `hwnd=${windowHwnd}`,
                "-vf", `${cpuScaleExpr},format=yuv420p`,
            ];
        } else {
            const safeBounds = sanitizeCaptureBounds(monitorBounds);
            inputArgs = ["-f", "gdigrab", "-framerate", String(fixedRateFallbackFps), "-draw_mouse", "1"];
            if (safeBounds) {
                inputArgs.push(
                    "-offset_x", String(safeBounds.x),
                    "-offset_y", String(safeBounds.y),
                    "-video_size", `${safeBounds.width}x${safeBounds.height}`
                );
            }
            inputArgs.push("-i", "desktop", "-vf", `${cpuScaleExpr},format=yuv420p`);
        }
    } else {
        const display = /^:[0-9]+(?:\.[0-9]+)?$/.test(process.env.DISPLAY ?? "") ? process.env.DISPLAY! : ":0.0";
        const safeBounds = sanitizeCaptureBounds(monitorBounds);
        const x11Args: string[] = [];
        if ((actualEncoder === "hevc_vaapi" || actualEncoder === "h264_vaapi") && caps.vaapiDevice) {
            x11Args.push("-vaapi_device", caps.vaapiDevice);
        }
        x11Args.push("-f", "x11grab", "-framerate", String(fixedRateFallbackFps), "-draw_mouse", "1");
        if (safeBounds) {
            x11Args.push(
                "-video_size",
                `${safeBounds.width}x${safeBounds.height}`,
                "-i",
                `${display}+${safeBounds.x},${safeBounds.y}`
            );
        } else {
            x11Args.push("-i", display);
        }
        if (actualEncoder === "hevc_vaapi" || actualEncoder === "h264_vaapi") {
            x11Args.push("-vf", `${cpuScaleExpr},format=nv12,hwupload`);
        } else {
            x11Args.push("-vf", `${cpuScaleExpr},format=yuv420p`);
        }
        inputArgs = x11Args;
        needYuv420pFlag = false;
    }

    const gopSec = 2;
    const gop = (isDynamic ? (useVfrOutput ? vfrDeclaredFps : fixedRateFallbackFps) : safeFixedFps) * gopSec;

    const encoderArgs: string[] = [];
    if (needYuv420pFlag) {
        encoderArgs.push("-pix_fmt", "yuv420p");
    }
    if (useVfrOutput) {
        encoderArgs.push(
            "-fps_mode", "vfr",
            "-enc_time_base", hasBFrames ? "1/90000" : "1/1000",
            "-force_key_frames", `expr:isnan(prev_forced_t)+gte(t,prev_forced_t+${gopSec})`
        );
    }
    encoderArgs.push(
        "-c:v", actualEncoder,
        "-profile:v", isH264 ? "high" : "main",
        "-g", String(gop),
        "-color_range", "tv",
        "-colorspace", "bt709",
        "-color_primaries", "bt709",
        "-color_trc", "bt709"
    );

    // Hardware BRCs budget bits/frame using `avctx->framerate` (`vfrDeclaredFps` under `-fps_mode vfr`).
    // Fixed FPS scales `maxrate` by `vfrDeclaredFps / safeFixedFps`; Dynamic FPS references ~2/3 of display
    // ceiling (clamped 60..120) so 60 FPS isn't starved on 144-240 Hz displays while full-refresh bursts stay bounded.
    const dynamicRefFps = Math.max(60, Math.min(120, Math.round(dynamicCeilingFps * 0.67)));
    const hwVfrRateScale = !useVfrOutput
        ? 1
        : isDynamic
          ? vfrDeclaredFps / dynamicRefFps
          : vfrDeclaredFps / safeFixedFps;
    const hwMaxrateKbps = Math.round(maxrateKbps * hwVfrRateScale);

    if (actualEncoder === "hevc_nvenc" || actualEncoder === "h264_nvenc") {
        // Keep NVENC off CUDA/3D shader cores (no spatial-aq/temporal-aq/rc-lookahead) so
        // games at 99% 3D GPU load cannot starve the dedicated NVENC hardware engine.
        // Max Fidelity with probed B-frame support uses `-tune hq -bf 3 -delay 4` (only +16ms @ 60fps
        // with ~1.5-1.7x bitrate efficiency over bf=0!).
        encoderArgs.push(
            "-preset", isFidelity ? "p5" : "p4",
            "-tune", hasBFrames ? "hq" : "ll",
            "-rc", "vbr",
            "-cq", String(cq),
            "-b:v", "0",
            "-maxrate", `${hwMaxrateKbps}k`,
            "-bufsize", `${maxrateKbps}k`,
            "-bf", hasBFrames ? "3" : "0"
        );
        if (actualEncoder === "hevc_nvenc") {
            encoderArgs.push("-qp_cb_offset", "-3", "-qp_cr_offset", "-3");
        }
        encoderArgs.push("-spatial-aq", "0", "-forced-idr", "1");
        if (hasBFrames) {
            encoderArgs.push("-delay", "4", "-multipass", "qres");
            if (caps.bRefModeMiddleEncoders?.includes(actualEncoder)) {
                encoderArgs.push("-b_ref_mode", "middle");
            }
        } else if (isFidelity) {
            encoderArgs.push("-multipass", "qres");
        } else {
            encoderArgs.push("-zerolatency", "1", "-multipass", "disabled");
        }
    } else if (actualEncoder === "hevc_amf") {
        const amfTargetKbps = Math.round(hwMaxrateKbps * 0.75);
        const amfBufsizeKbps = maxrateKbps;
        const minQpP = Math.max(12, cq);
        const minQpI = Math.min(28, minQpP + 2);
        const maxQpI = Math.min(36, cq + 16);
        const maxQpP = Math.min(36, cq + 18);
        // Disable VBAQ and Preanalysis compute shaders so VCN does not wait behind 99%-GPU 3D workloads.
        encoderArgs.push(
            "-usage", hasBFrames ? "transcoding" : isFidelity ? "lowlatency_high_quality" : "lowlatency",
            "-quality", "balanced",
            "-rc", "vbr_peak",
            "-bf", hasBFrames ? "2" : "0",
            "-b:v", `${amfTargetKbps}k`,
            "-maxrate", `${hwMaxrateKbps}k`,
            "-bufsize", `${amfBufsizeKbps}k`,
            "-min_qp_i", String(minQpI),
            "-max_qp_i", String(maxQpI),
            "-min_qp_p", String(minQpP),
            "-max_qp_p", String(maxQpP),
            "-enforce_hrd", "0",
            "-skip_frame", "0",
            "-vbaq", "0",
            "-header_insertion_mode", "idr",
            "-forced_idr", "1",
            "-async_depth", isFidelity ? "4" : "2"
        );
    } else if (actualEncoder === "h264_amf") {
        const amfTargetKbps = Math.round(hwMaxrateKbps * 0.75);
        const amfBufsizeKbps = maxrateKbps;
        encoderArgs.push(
            "-usage", hasBFrames ? "transcoding" : isFidelity ? "lowlatency_high_quality" : "lowlatency",
            "-quality", "balanced",
            "-rc", "vbr_peak",
            "-bf", hasBFrames ? "2" : "0",
            "-b:v", `${amfTargetKbps}k`,
            "-maxrate", `${hwMaxrateKbps}k`,
            "-bufsize", `${amfBufsizeKbps}k`,
            "-enforce_hrd", "0",
            "-vbaq", "0",
            "-forced_idr", "1",
            "-async_depth", isFidelity ? "4" : "2"
        );
    } else if (actualEncoder === "hevc_qsv" || actualEncoder === "h264_qsv") {
        // Hint gamestreaming for zero-B-frame low latency, livestreaming for B-frames on Max Fidelity.
        encoderArgs.push(
            "-preset", isFidelity ? "faster" : "veryfast",
            "-scenario", hasBFrames ? "livestreaming" : "gamestreaming",
            "-extbrc", "1",
            "-bf", hasBFrames ? "3" : "0",
            "-forced_idr", "1",
            "-global_quality", String(cq),
            "-maxrate", `${hwMaxrateKbps}k`,
            "-bufsize", `${bufsizeKbps}k`,
            "-async_depth", isFidelity ? "4" : "2"
        );
        if (isFidelity) {
            encoderArgs.push("-mbbrc", "1");
        } else {
            encoderArgs.push("-low_delay_brc", "1");
        }
    } else if (actualEncoder === "hevc_vaapi" || actualEncoder === "h264_vaapi") {
        const vaapiTargetKbps = Math.round(maxrateKbps * 0.75);
        encoderArgs.push(
            "-rc_mode", "VBR",
            "-bf", hasBFrames ? "3" : "0",
            "-b:v", `${vaapiTargetKbps}k`,
            "-maxrate", `${maxrateKbps}k`,
            "-bufsize", `${bufsizeKbps}k`,
            "-async_depth", isFidelity ? "4" : "2"
        );
    } else if (actualEncoder === "libx264") {
        encoderArgs.push(
            "-preset", isFidelity ? "veryfast" : "ultrafast",
            ...(hasBFrames ? [] : ["-tune", "zerolatency"]),
            "-crf", String(cq),
            "-bf", hasBFrames ? "3" : "0",
            "-forced-idr", "1",
            "-x264-params",
            hasBFrames
                ? `open-gop=0:rc-lookahead=4:sliced-threads=1:bframes=3:vbv-maxrate=${hwMaxrateKbps}:vbv-bufsize=${bufsizeKbps}:repeat-headers=1:keyint=${gop}:min-keyint=1`
                : `open-gop=0:vbv-maxrate=${hwMaxrateKbps}:vbv-bufsize=${bufsizeKbps}:repeat-headers=1:keyint=${gop}:min-keyint=1:bframes=0`
        );
    } else {
        // Software libx265 (universal CPU fallback with closed GOP, Variance AQ + VBV cap)
        encoderArgs.push(
            "-preset", isFidelity ? "veryfast" : "ultrafast",
            ...(hasBFrames ? [] : ["-tune", "zerolatency"]),
            "-crf", String(cq),
            "-bf", hasBFrames ? "3" : "0",
            "-forced-idr", "1",
            "-x265-params",
            hasBFrames
                ? `no-open-gop=1:rc-lookahead=4:frame-threads=1:bframes=3:aq-mode=2:aq-strength=1.0:vbv-maxrate=${hwMaxrateKbps}:vbv-bufsize=${bufsizeKbps}:repeat-headers=1:keyint=${gop}:min-keyint=1`
                : `no-open-gop=1:aq-mode=2:aq-strength=1.0:vbv-maxrate=${hwMaxrateKbps}:vbv-bufsize=${bufsizeKbps}:repeat-headers=1:keyint=${gop}:min-keyint=1:bframes=0`
        );
    }

    // AMD AMF HEVC writes extradata with SPS before VPS (33,34,32), which breaks `hevc_metadata`
    // if prepended via `dump_extra`; AMF HEVC's `-header_insertion_mode idr` emits spec-order headers inline.
    if (actualEncoder !== "hevc_amf") {
        encoderArgs.push("-bsf:v", "dump_extra");
    }

    return {
        args: [
            "-hide_banner",
            "-loglevel", "warning",
            ...inputArgs,
            ...encoderArgs,
            "-an",
            "-mpegts_flags", "+resend_headers",
            "-flush_packets", "1",
            "-f", "mpegts",
            "pipe:1",
        ],
        zeroCopy,
        hasBFrames,
    };
}
