/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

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
 * Computes an aspect-preserving integer viewport centered inside `(dstW, dstH)`
 * matching `object-fit: contain`.
 */
export function computeFitViewport(srcW: number, srcH: number, dstW: number, dstH: number): FitViewport {
    const sw = Number.isFinite(srcW) && srcW > 0 ? srcW : 1;
    const sh = Number.isFinite(srcH) && srcH > 0 ? srcH : 1;
    const dw = Number.isFinite(dstW) && dstW >= 1 ? Math.trunc(dstW) : 1;
    const dh = Number.isFinite(dstH) && dstH >= 1 ? Math.trunc(dstH) : 1;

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
out vec2 vUv;
void main() {
    vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
    vUv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
    gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uSrcSize;
uniform int uExact;
out vec4 fragColor;

vec4 catmullWeights(float f) {
    float f2 = f * f;
    float f3 = f2 * f;
    return vec4(
        -0.5 * f + f2 - 0.5 * f3,
        1.0 - 2.5 * f2 + 1.5 * f3,
        0.5 * f + 2.0 * f2 - 1.5 * f3,
        -0.5 * f2 + 0.5 * f3
    );
}

void main() {
    ivec2 maxCoord = max(ivec2(0), ivec2(uSrcSize) - 1);
    if (uExact == 1) {
        ivec2 tc = clamp(ivec2(floor(vUv * uSrcSize)), ivec2(0), maxCoord);
        fragColor = vec4(texelFetch(uTex, tc, 0).rgb, 1.0);
        return;
    }

    vec2 texPos = vUv * uSrcSize - 0.5;
    ivec2 base = ivec2(floor(texPos));
    vec2 f = fract(texPos);
    vec4 wx = catmullWeights(f.x);
    vec4 wy = catmullWeights(f.y);

    vec3 cMin = vec3(1.0);
    vec3 cMax = vec3(0.0);
    vec3 accum = vec3(0.0);

    for (int j = 0; j < 4; j++) {
        int y = clamp(base.y + j - 1, 0, maxCoord.y);
        vec3 row = vec3(0.0);
        for (int i = 0; i < 4; i++) {
            int x = clamp(base.x + i - 1, 0, maxCoord.x);
            vec3 s = texelFetch(uTex, ivec2(x, y), 0).rgb;
            if ((i == 1 || i == 2) && (j == 1 || j == 2)) {
                cMin = min(cMin, s);
                cMax = max(cMax, s);
            }
            float w = (i == 0) ? wx.x : ((i == 1) ? wx.y : ((i == 2) ? wx.z : wx.w));
            row += s * w;
        }
        float wyj = (j == 0) ? wy.x : ((j == 1) ? wy.y : ((j == 2) ? wy.z : wy.w));
        accum += row * wyj;
    }

    // Damp Catmull-Rom negative-lobe ringing against the inner 2x2 texel range
    // so thin dark-on-light UI text remains crisp without bright halos.
    vec3 clamped = clamp(accum, cMin, cMax);
    vec3 finalRgb = clamp(mix(accum, clamped, 0.75), 0.0, 1.0);
    fragColor = vec4(finalRgb, 1.0);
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

function canInitializeWebGl2(): boolean {
    if (typeof document === "undefined") return false;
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
        if (!gl) return false;
        const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
        const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
        const ok = Boolean(vs && fs);
        if (vs) gl.deleteShader(vs);
        if (fs) gl.deleteShader(fs);
        return ok;
    } catch {
        return false;
    }
}

/**
 * Renders WebCodecs `VideoFrame`s at 1:1 physical pixels using a WebGL2 Catmull-Rom
 * bicubic shader with anti-ringing (and 1:1 texel passthrough when sizes match),
 * falling back cleanly to 2D `<canvas>` if WebGL2 is unavailable.
 */
export class SharpVideoRenderer {
    private readonly canvas: HTMLCanvasElement;
    private gl: WebGL2RenderingContext | null = null;
    private ctx2d: CanvasRenderingContext2D | null = null;
    private program: WebGLProgram | null = null;
    private vao: WebGLVertexArrayObject | null = null;
    private tex: WebGLTexture | null = null;
    private uTexLoc: WebGLUniformLocation | null = null;
    private uSrcSizeLoc: WebGLUniformLocation | null = null;
    private uExactLoc: WebGLUniformLocation | null = null;
    private maxTexSize = DEFAULT_MAX_TEXTURE_SIZE;
    private contextLost = false;
    private glFailed = false;
    private disposed = false;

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

    constructor(canvas: HTMLCanvasElement) {
        this.canvas = canvas;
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

    private init2dFallback(): void {
        const ctx = this.canvas.getContext("2d", { alpha: false });
        if (ctx) {
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = "high";
            this.ctx2d = ctx;
        }
    }

    private releaseGlObjects(): void {
        const gl = this.gl;
        if (!gl) return;
        if (this.tex) {
            gl.deleteTexture(this.tex);
            this.tex = null;
        }
        if (this.vao) {
            gl.deleteVertexArray(this.vao);
            this.vao = null;
        }
        if (this.program) {
            gl.deleteProgram(this.program);
            this.program = null;
        }
        this.uTexLoc = null;
        this.uSrcSizeLoc = null;
        this.uExactLoc = null;
    }

    private initGlPipeline(): void {
        const gl = this.gl;
        if (!gl) return;

        const maxParam = gl.getParameter(gl.MAX_TEXTURE_SIZE) as unknown;
        if (typeof maxParam === "number" && Number.isFinite(maxParam) && maxParam >= 256) {
            this.maxTexSize = maxParam;
        }

        const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
        const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
        if (!vs || !fs) {
            if (vs) gl.deleteShader(vs);
            if (fs) gl.deleteShader(fs);
            this.glFailed = true;
            return;
        }

        const prog = gl.createProgram();
        if (!prog) {
            gl.deleteShader(vs);
            gl.deleteShader(fs);
            this.glFailed = true;
            return;
        }
        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);
        gl.deleteShader(vs);
        gl.deleteShader(fs);

        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
            gl.deleteProgram(prog);
            this.glFailed = true;
            return;
        }

        const vao = gl.createVertexArray();
        const tex = gl.createTexture();
        if (!vao || !tex) {
            if (vao) gl.deleteVertexArray(vao);
            if (tex) gl.deleteTexture(tex);
            gl.deleteProgram(prog);
            this.glFailed = true;
            return;
        }

        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

        this.program = prog;
        this.vao = vao;
        this.tex = tex;
        this.uTexLoc = gl.getUniformLocation(prog, "uTex");
        this.uSrcSizeLoc = gl.getUniformLocation(prog, "uSrcSize");
        this.uExactLoc = gl.getUniformLocation(prog, "uExact");
        this.glFailed = false;
    }

    draw(frame: VideoFrame): void {
        if (this.disposed) return;
        const srcW = frame.displayWidth;
        const srcH = frame.displayHeight;
        if (srcW <= 0 || srcH <= 0) return;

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

        const vp = computeFitViewport(srcW, srcH, target.width, target.height);

        if (this.gl && !this.contextLost && !this.glFailed && this.program && this.vao && this.tex) {
            const gl = this.gl;
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, this.tex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);

            if (vp.x > 0 || vp.y > 0 || vp.width < target.width || vp.height < target.height) {
                gl.viewport(0, 0, target.width, target.height);
                gl.clearColor(0, 0, 0, 1);
                gl.clear(gl.COLOR_BUFFER_BIT);
            }

            gl.viewport(vp.x, vp.y, vp.width, vp.height);
            gl.useProgram(this.program);
            gl.bindVertexArray(this.vao);
            gl.uniform1i(this.uTexLoc, 0);
            gl.uniform2f(this.uSrcSizeLoc, srcW, srcH);
            gl.uniform1i(this.uExactLoc, isExactPixelMatch(srcW, srcH, vp.width, vp.height) ? 1 : 0);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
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
