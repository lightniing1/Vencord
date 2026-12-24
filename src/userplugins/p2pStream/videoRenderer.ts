/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { parseGpuRendererName } from "./protocol";

export interface PhysicalCanvasSize {
    width: number;
    height: number;
}

export interface FitViewport {
    x: number;
    y: number;
    width: number;
    height: number;
}

export type VideoScaleMode = "fit" | "native";

export type VideoScalerMode = "fsr" | "lanczos_cas" | "none";

export type ActiveScalerPass =
    | "preview"
    | "fsr"
    | "lanczos_cas"
    | "lanczos_cas_downscale"
    | "lanczos"
    | "native_cas"
    | "native_raw"
    | "fallback_2d";

/**
 * Resolves the concrete GPU scaling pass for the current source/viewport geometry.
 * AMD FSR 1.0 EASU is strictly upscale-only (both axes > source); downscaling falls back
 * to separable Lanczos-3 + CAS so thin strokes and text never alias.
 */
export function resolveActiveScalerPass(
    mode: VideoScalerMode,
    srcW: number,
    srcH: number,
    vpW: number,
    vpH: number,
    isPreview: boolean
): ActiveScalerPass {
    if (isPreview) return "preview";
    if (
        !Number.isFinite(srcW) ||
        !Number.isFinite(srcH) ||
        !Number.isFinite(vpW) ||
        !Number.isFinite(vpH) ||
        srcW <= 0 ||
        srcH <= 0 ||
        vpW <= 0 ||
        vpH <= 0
    ) {
        return mode === "fsr" ? "fsr" : mode === "lanczos_cas" ? "lanczos_cas" : "lanczos";
    }
    if (isExactPixelMatch(srcW, srcH, vpW, vpH)) {
        return mode === "none" ? "native_raw" : "native_cas";
    }
    if (vpW > srcW && vpH > srcH) {
        return mode === "fsr" ? "fsr" : mode === "lanczos_cas" ? "lanczos_cas" : "lanczos";
    }
    return mode === "fsr" ? "lanczos_cas_downscale" : mode === "lanczos_cas" ? "lanczos_cas" : "lanczos";
}

export function formatActiveScalerPass(pass: ActiveScalerPass): string {
    switch (pass) {
        case "preview":
            return "Off (Local Preview)";
        case "fsr":
            return "AMD FidelityFX Super Resolution (FSR 1.0)";
        case "lanczos_cas":
            return "Lanczos-3 + AMD FidelityFX CAS";
        case "lanczos_cas_downscale":
            return "Lanczos-3 + AMD FidelityFX CAS (Downscale)";
        case "lanczos":
            return "Lanczos-3 (No Sharpening)";
        case "native_cas":
            return "1:1 + AMD FidelityFX CAS";
        case "native_raw":
            return "1:1 (Raw)";
        case "fallback_2d":
            return "Canvas 2D";
    }
}

const DEFAULT_MAX_TEXTURE_SIZE = 16384;

/**
 * Computes integer physical backing-store dimensions (`cssSize * dpr`) clamped
 * to WebGL `MAX_TEXTURE_SIZE`, eliminating Chromium's CSS bilinear scaling.
 */
export function computePhysicalCanvasSize(
    cssW: number,
    cssH: number,
    dpr: number,
    maxTexSize = DEFAULT_MAX_TEXTURE_SIZE
): PhysicalCanvasSize {
    const safeMax = Number.isFinite(maxTexSize) && maxTexSize >= 1 ? Math.trunc(maxTexSize) : DEFAULT_MAX_TEXTURE_SIZE;
    const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    const safeW = Number.isFinite(cssW) && cssW > 0 ? cssW : 1;
    const safeH = Number.isFinite(cssH) && cssH > 0 ? cssH : 1;
    return {
        width: Math.max(1, Math.min(safeMax, Math.round(safeW * safeDpr))),
        height: Math.max(1, Math.min(safeMax, Math.round(safeH * safeDpr))),
    };
}

/**
 * Computes a centered aspect-preserving integer viewport inside `(dstW, dstH)`.
 * In `"native"` mode when the source fits inside the canvas, returns exact `1:1`
 * physical pixel dimensions centered inside `(dstW, dstH)` with zero rescaling.
 */
export function computeFitViewport(
    srcW: number,
    srcH: number,
    dstW: number,
    dstH: number,
    mode: VideoScaleMode = "fit"
): FitViewport {
    const sw = Number.isFinite(srcW) && srcW > 0 ? srcW : 1;
    const sh = Number.isFinite(srcH) && srcH > 0 ? srcH : 1;
    const dw = Number.isFinite(dstW) && dstW >= 1 ? Math.trunc(dstW) : 1;
    const dh = Number.isFinite(dstH) && dstH >= 1 ? Math.trunc(dstH) : 1;

    if (mode === "native" && sw <= dw && sh <= dh) {
        const width = Math.max(1, Math.trunc(sw));
        const height = Math.max(1, Math.trunc(sh));
        const x = Math.max(0, Math.floor((dw - width) / 2));
        const y = Math.max(0, Math.floor((dh - height) / 2));
        return { x, y, width, height };
    }

    const srcAspect = sw / sh;
    const dstAspect = dw / dh;

    let width: number;
    let height: number;
    if (srcAspect > dstAspect) {
        width = dw;
        height = Math.max(1, Math.min(dh, Math.round(dw / srcAspect)));
    } else {
        height = dh;
        width = Math.max(1, Math.min(dw, Math.round(dh * srcAspect)));
    }

    const x = Math.max(0, Math.floor((dw - width) / 2));
    const y = Math.max(0, Math.floor((dh - height) / 2));
    return { x, y, width, height };
}

/** Returns true when the physical viewport matches source video dimensions 1:1. */
export function isExactPixelMatch(srcW: number, srcH: number, vpW: number, vpH: number): boolean {
    if (!Number.isFinite(srcW) || !Number.isFinite(srcH) || !Number.isFinite(vpW) || !Number.isFinite(vpH)) {
        return false;
    }
    return Math.abs(srcW - vpW) <= 0.5 && Math.abs(srcH - vpH) <= 0.5;
}

const VERTEX_SHADER_SRC = `#version 300 es
uniform int uFlipY;
out vec2 vUv;
void main() {
    vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
    float u = pos.x * 0.5 + 0.5;
    float v = (uFlipY == 1) ? (0.5 - pos.y * 0.5) : (pos.y * 0.5 + 0.5);
    vUv = vec2(u, v);
    gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const LANCZOS_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uSrcSize;
uniform ivec2 uAxis;
uniform float uFilterScale;
out vec4 fragColor;

const float PI = 3.14159265358979323846;

float lanczos3(float x) {
    float ax = abs(x);
    if (ax < 1e-5) return 1.0;
    if (ax >= 3.0) return 0.0;
    float pix = PI * ax;
    return (sin(pix) * sin(pix / 3.0)) / ((pix * pix) / 3.0);
}

void main() {
    ivec2 maxCoord = max(ivec2(0), ivec2(uSrcSize) - 1);
    float coord = ((uAxis.x == 1) ? (vUv.x * uSrcSize.x) : (vUv.y * uSrcSize.y)) - 0.5;
    int base = int(floor(coord));
    float f = coord - float(base);
    int fixedCoord = (uAxis.x == 1)
        ? clamp(int(floor(vUv.y * uSrcSize.y)), 0, maxCoord.y)
        : clamp(int(floor(vUv.x * uSrcSize.x)), 0, maxCoord.x);

    float s = clamp(uFilterScale, 0.25, 1.0);
    int radius = min(12, int(ceil(3.0 / s)));
    int startIdx = 1 - radius;

    vec3 accum = vec3(0.0);
    float weightSum = 0.0;
    for (int i = startIdx; i <= radius; i++) {
        float w = lanczos3((float(i) - f) * s);
        int sampleCoord = clamp(base + i, 0, (uAxis.x == 1) ? maxCoord.x : maxCoord.y);
        ivec2 tc = (uAxis.x == 1) ? ivec2(sampleCoord, fixedCoord) : ivec2(fixedCoord, sampleCoord);
        accum += texelFetch(uTex, tc, 0).rgb * w;
        weightSum += w;
    }

    vec3 fallback = (uAxis.x == 1)
        ? texelFetch(uTex, ivec2(clamp(base, 0, maxCoord.x), fixedCoord), 0).rgb
        : texelFetch(uTex, ivec2(fixedCoord, clamp(base, 0, maxCoord.y)), 0).rgb;
    vec3 rgb = (abs(weightSum) > 1e-6) ? clamp(accum / weightSum, 0.0, 1.0) : fallback;
    if (s >= 0.99) {
        // Local 2-sample anti-ringing clamp when upscaling suppresses Lanczos halos around text/UI edges.
        int c0 = clamp(base, 0, (uAxis.x == 1) ? maxCoord.x : maxCoord.y);
        int c1 = clamp(base + 1, 0, (uAxis.x == 1) ? maxCoord.x : maxCoord.y);
        vec3 s0 = (uAxis.x == 1)
            ? texelFetch(uTex, ivec2(c0, fixedCoord), 0).rgb
            : texelFetch(uTex, ivec2(fixedCoord, c0), 0).rgb;
        vec3 s1 = (uAxis.x == 1)
            ? texelFetch(uTex, ivec2(c1, fixedCoord), 0).rgb
            : texelFetch(uTex, ivec2(fixedCoord, c1), 0).rgb;
        rgb = clamp(rgb, min(s0, s1), max(s0, s1));
    }
    fragColor = vec4(rgb, 1.0);
}
`;

const CAS_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uTexSize;
uniform float uSharpness;
out vec4 fragColor;

void main() {
    ivec2 maxCoord = max(ivec2(0), ivec2(uTexSize) - 1);
    ivec2 p = clamp(ivec2(floor(vUv * uTexSize)), ivec2(0), maxCoord);

    vec3 c = texelFetch(uTex, p, 0).rgb;
    if (uSharpness <= 0.0) {
        fragColor = vec4(c, 1.0);
        return;
    }
    vec3 a = texelFetch(uTex, clamp(p + ivec2(0, -1), ivec2(0), maxCoord), 0).rgb;
    vec3 b = texelFetch(uTex, clamp(p + ivec2(-1, 0), ivec2(0), maxCoord), 0).rgb;
    vec3 d = texelFetch(uTex, clamp(p + ivec2(1, 0), ivec2(0), maxCoord), 0).rgb;
    vec3 e = texelFetch(uTex, clamp(p + ivec2(0, 1), ivec2(0), maxCoord), 0).rgb;

    vec3 mn = min(min(min(a, b), min(d, e)), c);
    vec3 mx = max(max(max(a, b), max(d, e)), c);
    vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-5)), 0.0, 1.0));
    float peak = -1.0 / mix(8.0, 5.0, clamp(uSharpness, 0.0, 1.0));
    vec3 w = amp * peak;
    vec3 outRgb = (c + (a + b + d + e) * w) / (1.0 + 4.0 * w);
    fragColor = vec4(clamp(outRgb, 0.0, 1.0), 1.0);
}
`;

// AMD FidelityFX Super Resolution 1.0 (EASU + RCAS) GLSL ES 3.00 port.
// Derived from AMD GPUOpen `ffx_fsr1.h` (Copyright (c) 2021 Advanced Micro Devices, Inc., MIT License).
const FSR_EASU_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uSrcSize;
out vec4 fragColor;

float fsrLuma(vec3 c) {
    return c.b * 0.5 + (c.r * 0.5 + c.g);
}

void fsrEasuSet(
    inout vec2 dir,
    inout float len,
    vec2 pp,
    bool biS,
    bool biT,
    bool biU,
    bool biV,
    float lA,
    float lB,
    float lC,
    float lD,
    float lE
) {
    float w = 0.0;
    if (biS) w = (1.0 - pp.x) * (1.0 - pp.y);
    if (biT) w = pp.x * (1.0 - pp.y);
    if (biU) w = (1.0 - pp.x) * pp.y;
    if (biV) w = pp.x * pp.y;

    float dc = lD - lC;
    float cb = lC - lB;
    float lenX = max(abs(dc), abs(cb));
    lenX = (lenX > 0.0) ? (1.0 / lenX) : 0.0;
    float dirX = lD - lB;
    dir.x += dirX * w;
    lenX = clamp(abs(dirX) * lenX, 0.0, 1.0);
    lenX *= lenX;
    len += lenX * w;

    float ec = lE - lC;
    float ca = lC - lA;
    float lenY = max(abs(ec), abs(ca));
    lenY = (lenY > 0.0) ? (1.0 / lenY) : 0.0;
    float dirY = lE - lA;
    dir.y += dirY * w;
    lenY = clamp(abs(dirY) * lenY, 0.0, 1.0);
    lenY *= lenY;
    len += lenY * w;
}

void fsrEasuTap(
    inout vec3 aC,
    inout float aW,
    vec2 off,
    vec2 dir,
    vec2 len2,
    float lob,
    float clp,
    vec3 c
) {
    vec2 v = vec2(off.x * dir.x + off.y * dir.y, off.x * (-dir.y) + off.y * dir.x);
    v *= len2;
    float d2 = min(dot(v, v), clp);
    float wB = 0.4 * d2 - 1.0;
    float wA = lob * d2 - 1.0;
    wB *= wB;
    wA *= wA;
    wB = 1.5625 * wB - 0.5625;
    float w = wB * wA;
    aC += c * w;
    aW += w;
}

void main() {
    ivec2 maxCoord = max(ivec2(0), ivec2(uSrcSize) - 1);
    vec2 pp = vUv * uSrcSize - 0.5;
    vec2 fp = floor(pp);
    vec2 f = pp - fp;
    ivec2 ip = ivec2(fp);

    vec3 bC = texelFetch(uTex, clamp(ip + ivec2(0, -1), ivec2(0), maxCoord), 0).rgb;
    vec3 cC = texelFetch(uTex, clamp(ip + ivec2(1, -1), ivec2(0), maxCoord), 0).rgb;
    vec3 eC = texelFetch(uTex, clamp(ip + ivec2(-1, 0), ivec2(0), maxCoord), 0).rgb;
    vec3 fC = texelFetch(uTex, clamp(ip + ivec2(0, 0), ivec2(0), maxCoord), 0).rgb;
    vec3 gC = texelFetch(uTex, clamp(ip + ivec2(1, 0), ivec2(0), maxCoord), 0).rgb;
    vec3 hC = texelFetch(uTex, clamp(ip + ivec2(2, 0), ivec2(0), maxCoord), 0).rgb;
    vec3 iC = texelFetch(uTex, clamp(ip + ivec2(-1, 1), ivec2(0), maxCoord), 0).rgb;
    vec3 jC = texelFetch(uTex, clamp(ip + ivec2(0, 1), ivec2(0), maxCoord), 0).rgb;
    vec3 kC = texelFetch(uTex, clamp(ip + ivec2(1, 1), ivec2(0), maxCoord), 0).rgb;
    vec3 lC = texelFetch(uTex, clamp(ip + ivec2(2, 1), ivec2(0), maxCoord), 0).rgb;
    vec3 nC = texelFetch(uTex, clamp(ip + ivec2(0, 2), ivec2(0), maxCoord), 0).rgb;
    vec3 oC = texelFetch(uTex, clamp(ip + ivec2(1, 2), ivec2(0), maxCoord), 0).rgb;

    float bL = fsrLuma(bC);
    float cL = fsrLuma(cC);
    float eL = fsrLuma(eC);
    float fL = fsrLuma(fC);
    float gL = fsrLuma(gC);
    float hL = fsrLuma(hC);
    float iL = fsrLuma(iC);
    float jL = fsrLuma(jC);
    float kL = fsrLuma(kC);
    float lL = fsrLuma(lC);
    float nL = fsrLuma(nC);
    float oL = fsrLuma(oC);

    vec2 dir = vec2(0.0);
    float len = 0.0;
    fsrEasuSet(dir, len, f, true, false, false, false, bL, eL, fL, gL, jL);
    fsrEasuSet(dir, len, f, false, true, false, false, cL, fL, gL, hL, kL);
    fsrEasuSet(dir, len, f, false, false, true, false, fL, iL, jL, kL, nL);
    fsrEasuSet(dir, len, f, false, false, false, true, gL, jL, kL, lL, oL);

    float dirR = dot(dir, dir);
    bool zro = dirR < (1.0 / 32768.0);
    dirR = inversesqrt(max(dirR, 1.0 / 32768.0));
    if (zro) {
        dir = vec2(1.0, 0.0);
        dirR = 1.0;
    }
    dir *= dirR;

    len = len * 0.5;
    len *= len;

    float stretch = (dir.x * dir.x + dir.y * dir.y) / max(abs(dir.x), abs(dir.y));
    vec2 len2 = vec2(1.0 + (stretch - 1.0) * len, 1.0 - 0.5 * len);
    float lob = 0.5 + (0.25 - 0.04 - 0.5) * len;
    float clp = 1.0 / lob;

    vec3 aC = vec3(0.0);
    float aW = 0.0;
    fsrEasuTap(aC, aW, vec2(0.0, -1.0) - f, dir, len2, lob, clp, bC);
    fsrEasuTap(aC, aW, vec2(1.0, -1.0) - f, dir, len2, lob, clp, cC);
    fsrEasuTap(aC, aW, vec2(-1.0, 0.0) - f, dir, len2, lob, clp, eC);
    fsrEasuTap(aC, aW, vec2(0.0, 0.0) - f, dir, len2, lob, clp, fC);
    fsrEasuTap(aC, aW, vec2(1.0, 0.0) - f, dir, len2, lob, clp, gC);
    fsrEasuTap(aC, aW, vec2(2.0, 0.0) - f, dir, len2, lob, clp, hC);
    fsrEasuTap(aC, aW, vec2(-1.0, 1.0) - f, dir, len2, lob, clp, iC);
    fsrEasuTap(aC, aW, vec2(0.0, 1.0) - f, dir, len2, lob, clp, jC);
    fsrEasuTap(aC, aW, vec2(1.0, 1.0) - f, dir, len2, lob, clp, kC);
    fsrEasuTap(aC, aW, vec2(2.0, 1.0) - f, dir, len2, lob, clp, lC);
    fsrEasuTap(aC, aW, vec2(0.0, 2.0) - f, dir, len2, lob, clp, nC);
    fsrEasuTap(aC, aW, vec2(1.0, 2.0) - f, dir, len2, lob, clp, oC);

    vec3 min4 = min(min(fC, gC), min(jC, kC));
    vec3 max4 = max(max(fC, gC), max(jC, kC));
    vec3 rgb = (abs(aW) > 1e-6) ? clamp(aC / aW, min4, max4) : fC;
    fragColor = vec4(clamp(rgb, 0.0, 1.0), 1.0);
}
`;

const FSR_RCAS_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uTexSize;
uniform float uSharpness;
out vec4 fragColor;

void main() {
    ivec2 maxCoord = max(ivec2(0), ivec2(uTexSize) - 1);
    ivec2 p = clamp(ivec2(floor(vUv * uTexSize)), ivec2(0), maxCoord);

    vec3 e = texelFetch(uTex, p, 0).rgb;
    if (uSharpness <= 0.0) {
        fragColor = vec4(e, 1.0);
        return;
    }
    vec3 b = texelFetch(uTex, clamp(p + ivec2(0, -1), ivec2(0), maxCoord), 0).rgb;
    vec3 d = texelFetch(uTex, clamp(p + ivec2(-1, 0), ivec2(0), maxCoord), 0).rgb;
    vec3 f = texelFetch(uTex, clamp(p + ivec2(1, 0), ivec2(0), maxCoord), 0).rgb;
    vec3 h = texelFetch(uTex, clamp(p + ivec2(0, 1), ivec2(0), maxCoord), 0).rgb;

    float bL = b.b * 0.5 + (b.r * 0.5 + b.g);
    float dL = d.b * 0.5 + (d.r * 0.5 + d.g);
    float eL = e.b * 0.5 + (e.r * 0.5 + e.g);
    float fL = f.b * 0.5 + (f.r * 0.5 + f.g);
    float hL = h.b * 0.5 + (h.r * 0.5 + h.g);

    float nz = 0.25 * (bL + dL + fL + hL) - eL;
    float rangeL = max(max(max(bL, dL), max(eL, fL)), hL) - min(min(min(bL, dL), min(eL, fL)), hL);
    nz = clamp(abs(nz) / max(rangeL, 1e-5), 0.0, 1.0);
    nz = -0.5 * nz + 1.0;

    vec3 mn4 = min(min(b, d), min(f, h));
    vec3 mx4 = max(max(b, d), max(f, h));
    vec3 hitMin = min(mn4, e) / max(4.0 * mx4, vec3(1e-5));
    vec3 hitMax = (1.0 - max(mx4, e)) / min(4.0 * mn4 - 4.0, vec3(-1e-5));
    vec3 lobeRGB = max(-hitMin, hitMax);
    float lobe = max(-0.1875, min(max(lobeRGB.r, max(lobeRGB.g, lobeRGB.b)), 0.0)) * clamp(uSharpness, 0.0, 1.0) * nz;

    vec3 outRgb = (lobe * (b + d + f + h) + e) / (4.0 * lobe + 1.0);
    fragColor = vec4(clamp(outRgb, 0.0, 1.0), 1.0);
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        return null;
    }
    return shader;
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram | null {
    const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) {
        if (vs) gl.deleteShader(vs);
        if (fs) gl.deleteShader(fs);
        return null;
    }
    const prog = gl.createProgram();
    if (!prog) {
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        return null;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.deleteProgram(prog);
        return null;
    }
    return prog;
}

let cachedWebGl2Support: boolean | null = null;
let cachedLocalGpuName: string | null | undefined;

/**
 * Probes WebGL `UNMASKED_RENDERER_WEBGL` once per renderer process to report the
 * GPU device backing WebCodecs/WebGL2 playback (cached across tiles).
 */
export function detectLocalGpuName(): string | null {
    if (cachedLocalGpuName !== undefined) return cachedLocalGpuName;
    if (typeof document === "undefined") {
        cachedLocalGpuName = null;
        return null;
    }
    let probe: HTMLCanvasElement | null = null;
    let gl: WebGL2RenderingContext | WebGLRenderingContext | null = null;
    try {
        probe = document.createElement("canvas");
        probe.width = 1;
        probe.height = 1;
        const glOpts: WebGLContextAttributes = {
            alpha: false,
            antialias: false,
            depth: false,
            stencil: false,
        };
        gl =
            (probe.getContext("webgl2", glOpts) as WebGL2RenderingContext | null) ??
            (probe.getContext("webgl", glOpts) as WebGLRenderingContext | null);
        if (!gl) {
            cachedLocalGpuName = null;
            return null;
        }
        const dbg = gl.getExtension("WEBGL_debug_renderer_info");
        const raw = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
        cachedLocalGpuName = parseGpuRendererName(typeof raw === "string" ? raw : null);
        return cachedLocalGpuName;
    } catch {
        cachedLocalGpuName = null;
        return null;
    } finally {
        try {
            gl?.getExtension("WEBGL_lose_context")?.loseContext();
        } catch {
            // ignore
        }
        if (probe) {
            probe.width = 0;
            probe.height = 0;
        }
    }
}

function canInitializeWebGl2(): boolean {
    if (cachedWebGl2Support !== null) return cachedWebGl2Support;
    if (typeof document === "undefined") {
        cachedWebGl2Support = false;
        return false;
    }
    try {
        const probe = document.createElement("canvas");
        probe.width = 1;
        probe.height = 1;
        const gl = probe.getContext("webgl2", {
            alpha: false,
            antialias: false,
            depth: false,
            stencil: false,
        });
        if (!gl) {
            cachedWebGl2Support = false;
            return false;
        }
        const lanczosProg = linkProgram(gl, VERTEX_SHADER_SRC, LANCZOS_FRAG_SRC);
        const casProg = linkProgram(gl, VERTEX_SHADER_SRC, CAS_FRAG_SRC);
        const vao = gl.createVertexArray();
        const tex = gl.createTexture();
        const ok = Boolean(lanczosProg && casProg && vao && tex);
        if (lanczosProg) gl.deleteProgram(lanczosProg);
        if (casProg) gl.deleteProgram(casProg);
        if (vao) gl.deleteVertexArray(vao);
        if (tex) gl.deleteTexture(tex);
        gl.getExtension("WEBGL_lose_context")?.loseContext();
        cachedWebGl2Support = ok;
        return ok;
    } catch {
        cachedWebGl2Support = false;
        return false;
    }
}

export interface SharpVideoRendererOptions {
    /** Skips multi-pass WebGL2 shaders (used for the host's own preview so it doesn't compete with 99%-GPU games). */
    lightweight?: boolean;
    /** Viewer-only GPU scaling mode (default `"fsr"`). */
    scalerMode?: VideoScalerMode;
}

interface RenderTarget {
    fbo: WebGLFramebuffer;
    tex: WebGLTexture;
    width: number;
    height: number;
}

/**
 * Renders WebCodecs `VideoFrame`s at 1:1 physical pixels using a 2-pass WebGL2
 * Separable Lanczos-3 + FidelityFX CAS shader pipeline (or direct CAS at 1:1),
 * falling back cleanly to 2D `<canvas>` if WebGL2 is unavailable.
 */
export class SharpVideoRenderer {
    private readonly canvas: HTMLCanvasElement;
    private gl: WebGL2RenderingContext | null = null;
    private ctx2d: CanvasRenderingContext2D | null = null;

    private lanczosProg: WebGLProgram | null = null;
    private casProg: WebGLProgram | null = null;
    private fsrEasuProg: WebGLProgram | null = null;
    private fsrRcasProg: WebGLProgram | null = null;
    private vao: WebGLVertexArrayObject | null = null;
    private tex: WebGLTexture | null = null;

    private lanczosFlipYLoc: WebGLUniformLocation | null = null;
    private lanczosTexLoc: WebGLUniformLocation | null = null;
    private lanczosSrcSizeLoc: WebGLUniformLocation | null = null;
    private lanczosAxisLoc: WebGLUniformLocation | null = null;
    private lanczosFilterScaleLoc: WebGLUniformLocation | null = null;

    private casFlipYLoc: WebGLUniformLocation | null = null;
    private casTexLoc: WebGLUniformLocation | null = null;
    private casTexSizeLoc: WebGLUniformLocation | null = null;
    private casSharpnessLoc: WebGLUniformLocation | null = null;

    private fsrEasuFlipYLoc: WebGLUniformLocation | null = null;
    private fsrEasuTexLoc: WebGLUniformLocation | null = null;
    private fsrEasuSrcSizeLoc: WebGLUniformLocation | null = null;

    private fsrRcasFlipYLoc: WebGLUniformLocation | null = null;
    private fsrRcasTexLoc: WebGLUniformLocation | null = null;
    private fsrRcasTexSizeLoc: WebGLUniformLocation | null = null;
    private fsrRcasSharpnessLoc: WebGLUniformLocation | null = null;

    private targetH: RenderTarget | null = null;
    private targetV: RenderTarget | null = null;

    private maxTexSize = DEFAULT_MAX_TEXTURE_SIZE;
    private lastSrcW = 0;
    private lastSrcH = 0;
    private last2dVp: FitViewport | null = null;
    private last2dSnap: HTMLCanvasElement | null = null;
    private lastMode: VideoScaleMode = "fit";
    private contextLost = false;
    private glFailed = false;
    private disposed = false;
    private readonly isLightweight: boolean;
    private scalerMode: VideoScalerMode;
    private lastActivePass: ActiveScalerPass;

    private cssW = 0;
    private cssH = 0;
    private resizeObserver: ResizeObserver | null = null;

    private readonly onContextLost = (ev: Event) => {
        ev.preventDefault();
        this.contextLost = true;
    };

    private readonly onContextRestored = () => {
        if (this.disposed) return;
        this.contextLost = false;
        this.releaseGlObjects();
        this.initGlPipeline();
    };

    constructor(canvas: HTMLCanvasElement, options?: SharpVideoRendererOptions) {
        this.canvas = canvas;
        this.isLightweight = Boolean(options?.lightweight);
        this.scalerMode = options?.scalerMode ?? "fsr";
        this.lastActivePass = this.isLightweight ? "preview" : this.scalerMode === "none" ? "lanczos" : this.scalerMode;
        this.measureCssSize();

        if (typeof ResizeObserver !== "undefined") {
            this.resizeObserver = new ResizeObserver(entries => {
                for (const entry of entries) {
                    if (entry.target === this.canvas) {
                        const { width, height } = entry.contentRect;
                        if (width > 0 && height > 0 && (width !== this.cssW || height !== this.cssH)) {
                            this.cssW = width;
                            this.cssH = height;
                            this.redraw(this.lastMode);
                        }
                    }
                }
            });
            this.resizeObserver.observe(this.canvas);
        }

        if (options?.lightweight) {
            this.init2dFallback(true);
            return;
        }

        const gl = canInitializeWebGl2()
            ? canvas.getContext("webgl2", {
                  alpha: false,
                  antialias: false,
                  depth: false,
                  stencil: false,
                  preserveDrawingBuffer: false,
                  powerPreference: "high-performance",
              })
            : null;

        if (gl) {
            this.gl = gl;
            canvas.addEventListener("webglcontextlost", this.onContextLost);
            canvas.addEventListener("webglcontextrestored", this.onContextRestored);
            this.initGlPipeline();
            if (this.glFailed) {
                canvas.removeEventListener("webglcontextlost", this.onContextLost);
                canvas.removeEventListener("webglcontextrestored", this.onContextRestored);
                this.releaseGlObjects();
                this.gl = null;
                this.init2dFallback();
            }
        } else {
            this.init2dFallback();
        }
    }

    private measureCssSize(): void {
        const rect = this.canvas.getBoundingClientRect?.();
        if (rect && rect.width > 0 && rect.height > 0) {
            this.cssW = rect.width;
            this.cssH = rect.height;
        }
    }

    private init2dFallback(lightweight = false): void {
        const ctx = this.canvas.getContext("2d", { alpha: false });
        if (ctx) {
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = lightweight ? "medium" : "high";
            this.ctx2d = ctx;
        }
        this.lastActivePass = lightweight ? "preview" : "fallback_2d";
    }

    private deleteTarget(target: RenderTarget | null): void {
        const { gl } = this;
        if (!gl || !target) return;
        gl.deleteFramebuffer(target.fbo);
        gl.deleteTexture(target.tex);
    }

    private ensureTarget(existing: RenderTarget | null, width: number, height: number): RenderTarget | null {
        const { gl } = this;
        if (!gl) return null;
        if (existing && existing.width === width && existing.height === height) {
            return existing;
        }
        this.deleteTarget(existing);
        if (width < 1 || height < 1 || width > this.maxTexSize || height > this.maxTexSize) {
            return null;
        }

        const tex = gl.createTexture();
        const fbo = gl.createFramebuffer();
        if (!tex || !fbo) {
            if (tex) gl.deleteTexture(tex);
            if (fbo) gl.deleteFramebuffer(fbo);
            return null;
        }

        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);

        if (status !== gl.FRAMEBUFFER_COMPLETE) {
            gl.deleteFramebuffer(fbo);
            gl.deleteTexture(tex);
            return null;
        }

        return { fbo, tex, width, height };
    }

    private releaseGlObjects(): void {
        const { gl } = this;
        if (!gl) return;
        this.deleteTarget(this.targetH);
        this.targetH = null;
        this.deleteTarget(this.targetV);
        this.targetV = null;
        if (this.tex) {
            gl.deleteTexture(this.tex);
            this.tex = null;
        }
        if (this.vao) {
            gl.deleteVertexArray(this.vao);
            this.vao = null;
        }
        if (this.lanczosProg) {
            gl.deleteProgram(this.lanczosProg);
            this.lanczosProg = null;
        }
        if (this.casProg) {
            gl.deleteProgram(this.casProg);
            this.casProg = null;
        }
        if (this.fsrEasuProg) {
            gl.deleteProgram(this.fsrEasuProg);
            this.fsrEasuProg = null;
        }
        if (this.fsrRcasProg) {
            gl.deleteProgram(this.fsrRcasProg);
            this.fsrRcasProg = null;
        }
        this.lanczosFlipYLoc = null;
        this.lanczosTexLoc = null;
        this.lanczosSrcSizeLoc = null;
        this.lanczosAxisLoc = null;
        this.lanczosFilterScaleLoc = null;
        this.casFlipYLoc = null;
        this.casTexLoc = null;
        this.casTexSizeLoc = null;
        this.casSharpnessLoc = null;
        this.fsrEasuFlipYLoc = null;
        this.fsrEasuTexLoc = null;
        this.fsrEasuSrcSizeLoc = null;
        this.fsrRcasFlipYLoc = null;
        this.fsrRcasTexLoc = null;
        this.fsrRcasTexSizeLoc = null;
        this.fsrRcasSharpnessLoc = null;
        this.lastSrcW = 0;
        this.lastSrcH = 0;
    }

    private initGlPipeline(): void {
        const { gl } = this;
        if (!gl) return;

        const maxParam = gl.getParameter(gl.MAX_TEXTURE_SIZE) as unknown;
        if (typeof maxParam === "number" && Number.isFinite(maxParam) && maxParam >= 256) {
            this.maxTexSize = maxParam;
        }

        const lanczosProg = linkProgram(gl, VERTEX_SHADER_SRC, LANCZOS_FRAG_SRC);
        const casProg = linkProgram(gl, VERTEX_SHADER_SRC, CAS_FRAG_SRC);
        const vao = gl.createVertexArray();
        const tex = gl.createTexture();
        if (!lanczosProg || !casProg || !vao || !tex) {
            if (lanczosProg) gl.deleteProgram(lanczosProg);
            if (casProg) gl.deleteProgram(casProg);
            if (vao) gl.deleteVertexArray(vao);
            if (tex) gl.deleteTexture(tex);
            this.glFailed = true;
            return;
        }

        // FSR 1.0 shaders are optional: if an exotic driver fails to compile them, keep WebGL2 Lanczos+CAS alive.
        const fsrEasuProg = linkProgram(gl, VERTEX_SHADER_SRC, FSR_EASU_FRAG_SRC);
        const fsrRcasProg = linkProgram(gl, VERTEX_SHADER_SRC, FSR_RCAS_FRAG_SRC);
        if (fsrEasuProg && fsrRcasProg) {
            this.fsrEasuProg = fsrEasuProg;
            this.fsrRcasProg = fsrRcasProg;
            this.fsrEasuFlipYLoc = gl.getUniformLocation(fsrEasuProg, "uFlipY");
            this.fsrEasuTexLoc = gl.getUniformLocation(fsrEasuProg, "uTex");
            this.fsrEasuSrcSizeLoc = gl.getUniformLocation(fsrEasuProg, "uSrcSize");
            this.fsrRcasFlipYLoc = gl.getUniformLocation(fsrRcasProg, "uFlipY");
            this.fsrRcasTexLoc = gl.getUniformLocation(fsrRcasProg, "uTex");
            this.fsrRcasTexSizeLoc = gl.getUniformLocation(fsrRcasProg, "uTexSize");
            this.fsrRcasSharpnessLoc = gl.getUniformLocation(fsrRcasProg, "uSharpness");
        } else {
            if (fsrEasuProg) gl.deleteProgram(fsrEasuProg);
            if (fsrRcasProg) gl.deleteProgram(fsrRcasProg);
            if (this.lastActivePass === "fsr") {
                this.lastActivePass = "lanczos_cas";
            }
        }

        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

        this.lanczosProg = lanczosProg;
        this.casProg = casProg;
        this.vao = vao;
        this.tex = tex;

        this.lanczosFlipYLoc = gl.getUniformLocation(lanczosProg, "uFlipY");
        this.lanczosTexLoc = gl.getUniformLocation(lanczosProg, "uTex");
        this.lanczosSrcSizeLoc = gl.getUniformLocation(lanczosProg, "uSrcSize");
        this.lanczosAxisLoc = gl.getUniformLocation(lanczosProg, "uAxis");
        this.lanczosFilterScaleLoc = gl.getUniformLocation(lanczosProg, "uFilterScale");

        this.casFlipYLoc = gl.getUniformLocation(casProg, "uFlipY");
        this.casTexLoc = gl.getUniformLocation(casProg, "uTex");
        this.casTexSizeLoc = gl.getUniformLocation(casProg, "uTexSize");
        this.casSharpnessLoc = gl.getUniformLocation(casProg, "uSharpness");
        this.glFailed = false;
    }

    private computeRenderDimensions(srcW: number, srcH: number, mode: VideoScaleMode) {
        if (this.cssW <= 0 || this.cssH <= 0) {
            this.measureCssSize();
        }
        const dpr = typeof window !== "undefined" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
        const cssW = this.cssW > 0 ? this.cssW : srcW / dpr;
        const cssH = this.cssH > 0 ? this.cssH : srcH / dpr;

        const target = computePhysicalCanvasSize(cssW, cssH, dpr, this.maxTexSize);
        if (this.canvas.width !== target.width || this.canvas.height !== target.height) {
            this.canvas.width = target.width;
            this.canvas.height = target.height;
        }
        const vp = computeFitViewport(srcW, srcH, target.width, target.height, mode);
        return { target, vp };
    }

    private drawCasPass(
        srcTex: WebGLTexture,
        srcW: number,
        srcH: number,
        vp: FitViewport,
        fullW: number,
        fullH: number,
        sharpness: number
    ): void {
        const gl = this.gl!;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (vp.x > 0 || vp.y > 0 || vp.width < fullW || vp.height < fullH) {
            gl.viewport(0, 0, fullW, fullH);
            gl.clearColor(0, 0, 0, 1);
            gl.clear(gl.COLOR_BUFFER_BIT);
        }
        gl.viewport(vp.x, vp.y, vp.width, vp.height);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, srcTex);
        gl.useProgram(this.casProg);
        gl.bindVertexArray(this.vao);
        gl.uniform1i(this.casFlipYLoc, 1);
        gl.uniform1i(this.casTexLoc, 0);
        gl.uniform2f(this.casTexSizeLoc, srcW, srcH);
        gl.uniform1f(this.casSharpnessLoc, sharpness);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    setScalerMode(mode: VideoScalerMode): void {
        this.scalerMode = mode;
        if (!this.isLightweight && this.gl && !this.glFailed && this.lastSrcW <= 0) {
            const hasFsr = Boolean(this.fsrEasuProg && this.fsrRcasProg);
            this.lastActivePass =
                mode === "none" ? "lanczos" : mode === "fsr" && !hasFsr ? "lanczos_cas" : mode;
        }
    }

    get currentScalerMode(): VideoScalerMode {
        return this.scalerMode;
    }

    get activePass(): ActiveScalerPass {
        return this.lastActivePass;
    }

    private renderGlPasses(srcW: number, srcH: number, vp: FitViewport, fullW: number, fullH: number): void {
        const gl = this.gl!;
        const pass = resolveActiveScalerPass(this.scalerMode, srcW, srcH, vp.width, vp.height, false);
        if (pass === "native_cas" || pass === "native_raw") {
            this.drawCasPass(this.tex!, srcW, srcH, vp, fullW, fullH, pass === "native_cas" ? 0.2 : 0.0);
            this.lastActivePass = pass;
            return;
        }

        if (pass === "fsr" && this.fsrEasuProg && this.fsrRcasProg) {
            // Free intermediate horizontal FBO used only by separable Lanczos-3.
            if (this.targetH) {
                this.deleteTarget(this.targetH);
                this.targetH = null;
            }
            this.targetV = this.ensureTarget(this.targetV, vp.width, vp.height);
            if (!this.targetV) {
                this.drawCasPass(this.tex!, srcW, srcH, vp, fullW, fullH, 0.4);
                this.lastActivePass = "native_cas";
                return;
            }

            // Pass 1: AMD FSR 1.0 EASU (srcW x srcH -> vp.width x vp.height)
            gl.bindFramebuffer(gl.FRAMEBUFFER, this.targetV.fbo);
            gl.viewport(0, 0, vp.width, vp.height);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, this.tex);
            gl.useProgram(this.fsrEasuProg);
            gl.bindVertexArray(this.vao);
            gl.uniform1i(this.fsrEasuFlipYLoc, 0);
            gl.uniform1i(this.fsrEasuTexLoc, 0);
            gl.uniform2f(this.fsrEasuSrcSizeLoc, srcW, srcH);
            gl.drawArrays(gl.TRIANGLES, 0, 3);

            // Pass 2: AMD FSR 1.0 RCAS directly onto the physical canvas viewport (sharpness exp2(-0.5) ≈ 0.707)
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            if (vp.x > 0 || vp.y > 0 || vp.width < fullW || vp.height < fullH) {
                gl.viewport(0, 0, fullW, fullH);
                gl.clearColor(0, 0, 0, 1);
                gl.clear(gl.COLOR_BUFFER_BIT);
            }
            gl.viewport(vp.x, vp.y, vp.width, vp.height);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, this.targetV.tex);
            gl.useProgram(this.fsrRcasProg);
            gl.bindVertexArray(this.vao);
            gl.uniform1i(this.fsrRcasFlipYLoc, 1);
            gl.uniform1i(this.fsrRcasTexLoc, 0);
            gl.uniform2f(this.fsrRcasTexSizeLoc, vp.width, vp.height);
            gl.uniform1f(this.fsrRcasSharpnessLoc, 0.707);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            this.lastActivePass = "fsr";
            return;
        }

        const effectivePass: ActiveScalerPass = pass === "fsr" ? "lanczos_cas" : pass;
        this.targetH = this.ensureTarget(this.targetH, vp.width, srcH);
        this.targetV = this.ensureTarget(this.targetV, vp.width, vp.height);
        if (!this.targetH || !this.targetV) {
            this.drawCasPass(this.tex!, srcW, srcH, vp, fullW, fullH, effectivePass === "lanczos" ? 0.0 : 0.4);
            this.lastActivePass = effectivePass;
            return;
        }

        // Re-bind source texture after ensureTarget (which binds newly allocated FBO textures)
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.tex);

        // Pass 1H: Horizontal Lanczos-3 (srcW x srcH -> vp.width x srcH)
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.targetH.fbo);
        gl.viewport(0, 0, vp.width, srcH);
        gl.useProgram(this.lanczosProg);
        gl.bindVertexArray(this.vao);
        gl.uniform1i(this.lanczosFlipYLoc, 0);
        gl.uniform1i(this.lanczosTexLoc, 0);
        gl.uniform2f(this.lanczosSrcSizeLoc, srcW, srcH);
        gl.uniform2i(this.lanczosAxisLoc, 1, 0);
        gl.uniform1f(this.lanczosFilterScaleLoc, Math.min(1, vp.width / srcW));
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        // Pass 1V: Vertical Lanczos-3 (vp.width x srcH -> vp.width x vp.height)
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.targetV.fbo);
        gl.viewport(0, 0, vp.width, vp.height);
        gl.bindTexture(gl.TEXTURE_2D, this.targetH.tex);
        gl.uniform2f(this.lanczosSrcSizeLoc, vp.width, srcH);
        gl.uniform2i(this.lanczosAxisLoc, 0, 1);
        gl.uniform1f(this.lanczosFilterScaleLoc, Math.min(1, vp.height / srcH));
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        // Pass 2: FidelityFX CAS directly onto the physical canvas viewport (pass-through when disabled)
        this.drawCasPass(this.targetV.tex, vp.width, vp.height, vp, fullW, fullH, effectivePass === "lanczos" ? 0.0 : 0.6);
        this.lastActivePass = effectivePass;
    }

    draw(frame: VideoFrame, mode: VideoScaleMode = "fit"): void {
        if (this.disposed) return;
        this.lastMode = mode;
        const srcW = frame.displayWidth;
        const srcH = frame.displayHeight;
        if (srcW <= 0 || srcH <= 0) return;

        const { target, vp } = this.computeRenderDimensions(srcW, srcH, mode);

        if (this.gl && !this.contextLost && !this.glFailed && this.lanczosProg && this.casProg && this.vao && this.tex) {
            const { gl } = this;
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, this.tex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
            this.lastSrcW = srcW;
            this.lastSrcH = srcH;
            this.renderGlPasses(srcW, srcH, vp, target.width, target.height);
            return;
        }

        if (this.ctx2d) {
            const ctx = this.ctx2d;
            // Invalidate any prior static redraw snapshot so repeated 1:1/Fit toggles capture fresh pixels once.
            if (this.last2dSnap) {
                this.last2dSnap.width = 0;
                this.last2dSnap.height = 0;
                this.last2dSnap = null;
            }
            // HTML5 resets 2D context state whenever canvas width/height changes in computeRenderDimensions().
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = this.isLightweight ? "medium" : "high";
            if (vp.x > 0 || vp.y > 0 || vp.width < target.width || vp.height < target.height) {
                ctx.fillStyle = "#000000";
                ctx.fillRect(0, 0, target.width, target.height);
            }
            ctx.drawImage(frame, vp.x, vp.y, vp.width, vp.height);
            this.lastSrcW = srcW;
            this.lastSrcH = srcH;
            this.last2dVp = vp;
            this.lastActivePass = this.isLightweight ? "preview" : "fallback_2d";
        }
    }

    /** Re-renders the already uploaded GPU texture or cached 2D frame (used on `Fit` / `1:1 Pixels` toggle and resize). */
    redraw(mode: VideoScaleMode): void {
        if (this.disposed) return;
        this.lastMode = mode;
        if (
            this.gl &&
            !this.contextLost &&
            !this.glFailed &&
            this.lanczosProg &&
            this.casProg &&
            this.vao &&
            this.tex &&
            this.lastSrcW > 0 &&
            this.lastSrcH > 0
        ) {
            const { target, vp } = this.computeRenderDimensions(this.lastSrcW, this.lastSrcH, mode);
            this.renderGlPasses(this.lastSrcW, this.lastSrcH, vp, target.width, target.height);
            return;
        }
        if (
            this.ctx2d &&
            this.lastSrcW > 0 &&
            this.lastSrcH > 0 &&
            typeof document !== "undefined"
        ) {
            if (!this.last2dSnap) {
                const prevVp = this.last2dVp;
                if (!prevVp || prevVp.width <= 0 || prevVp.height <= 0) return;
                const snap = document.createElement("canvas");
                snap.width = prevVp.width;
                snap.height = prevVp.height;
                const snapCtx = snap.getContext("2d", { alpha: false });
                if (!snapCtx) return;
                snapCtx.drawImage(
                    this.canvas,
                    prevVp.x,
                    prevVp.y,
                    prevVp.width,
                    prevVp.height,
                    0,
                    0,
                    prevVp.width,
                    prevVp.height
                );
                this.last2dSnap = snap;
            }
            const { target, vp } = this.computeRenderDimensions(this.lastSrcW, this.lastSrcH, mode);
            this.ctx2d.imageSmoothingEnabled = true;
            this.ctx2d.imageSmoothingQuality = this.isLightweight ? "medium" : "high";
            this.ctx2d.fillStyle = "#000000";
            this.ctx2d.fillRect(0, 0, target.width, target.height);
            this.ctx2d.drawImage(
                this.last2dSnap,
                0,
                0,
                this.last2dSnap.width,
                this.last2dSnap.height,
                vp.x,
                vp.y,
                vp.width,
                vp.height
            );
            this.last2dVp = vp;
        }
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
        this.canvas.removeEventListener("webglcontextlost", this.onContextLost);
        this.canvas.removeEventListener("webglcontextrestored", this.onContextRestored);
        this.releaseGlObjects();
        this.last2dVp = null;
        if (this.last2dSnap) {
            this.last2dSnap.width = 0;
            this.last2dSnap.height = 0;
            this.last2dSnap = null;
        }
        this.gl = null;
        this.ctx2d = null;
    }
}
