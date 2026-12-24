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
    /** Skips multi-pass WebGL2 Lanczos-3 + CAS shaders (used for the host's own preview so it doesn't compete with 99%-GPU games). */
    lightweight?: boolean;
    /** Enables FidelityFX CAS GPU sharpening (default true). */
    enableFidelityFx?: boolean;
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

    private targetH: RenderTarget | null = null;
    private targetV: RenderTarget | null = null;

    private maxTexSize = DEFAULT_MAX_TEXTURE_SIZE;
    private lastSrcW = 0;
    private lastSrcH = 0;
    private contextLost = false;
    private glFailed = false;
    private disposed = false;
    private fidelityFxEnabled: boolean;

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
        this.fidelityFxEnabled = options?.enableFidelityFx !== false;
        this.measureCssSize();

        if (typeof ResizeObserver !== "undefined") {
            this.resizeObserver = new ResizeObserver(entries => {
                for (const entry of entries) {
                    if (entry.target === this.canvas) {
                        const { width, height } = entry.contentRect;
                        if (width > 0 && height > 0) {
                            this.cssW = width;
                            this.cssH = height;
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
        this.lanczosFlipYLoc = null;
        this.lanczosTexLoc = null;
        this.lanczosSrcSizeLoc = null;
        this.lanczosAxisLoc = null;
        this.lanczosFilterScaleLoc = null;
        this.casFlipYLoc = null;
        this.casTexLoc = null;
        this.casTexSizeLoc = null;
        this.casSharpnessLoc = null;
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

    setFidelityFxEnabled(enabled: boolean): void {
        this.fidelityFxEnabled = enabled;
    }

    get isFidelityFxEnabled(): boolean {
        return this.fidelityFxEnabled;
    }

    private renderGlPasses(srcW: number, srcH: number, vp: FitViewport, fullW: number, fullH: number): void {
        const gl = this.gl!;
        if (isExactPixelMatch(srcW, srcH, vp.width, vp.height)) {
            this.drawCasPass(this.tex!, srcW, srcH, vp, fullW, fullH, this.fidelityFxEnabled ? 0.2 : 0.0);
            return;
        }

        this.targetH = this.ensureTarget(this.targetH, vp.width, srcH);
        this.targetV = this.ensureTarget(this.targetV, vp.width, vp.height);
        if (!this.targetH || !this.targetV) {
            this.drawCasPass(this.tex!, srcW, srcH, vp, fullW, fullH, this.fidelityFxEnabled ? 0.4 : 0.0);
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
        this.drawCasPass(this.targetV.tex, vp.width, vp.height, vp, fullW, fullH, this.fidelityFxEnabled ? 0.6 : 0.0);
    }

    draw(frame: VideoFrame, mode: VideoScaleMode = "fit"): void {
        if (this.disposed) return;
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
            if (vp.x > 0 || vp.y > 0 || vp.width < target.width || vp.height < target.height) {
                ctx.fillStyle = "#000000";
                ctx.fillRect(0, 0, target.width, target.height);
            }
            ctx.drawImage(frame, vp.x, vp.y, vp.width, vp.height);
        }
    }

    /** Re-renders the already uploaded GPU texture (used when toggling `Fit` / `1:1 Pixels` while paused). */
    redraw(mode: VideoScaleMode): void {
        if (
            this.disposed ||
            !this.gl ||
            this.contextLost ||
            this.glFailed ||
            !this.lanczosProg ||
            !this.casProg ||
            !this.vao ||
            !this.tex ||
            this.lastSrcW <= 0 ||
            this.lastSrcH <= 0
        ) {
            return;
        }
        const { target, vp } = this.computeRenderDimensions(this.lastSrcW, this.lastSrcH, mode);
        this.renderGlPasses(this.lastSrcW, this.lastSrcH, vp, target.width, target.height);
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
        this.canvas.removeEventListener("webglcontextlost", this.onContextLost);
        this.canvas.removeEventListener("webglcontextrestored", this.onContextRestored);
        this.releaseGlObjects();
        this.gl = null;
        this.ctx2d = null;
    }
}
