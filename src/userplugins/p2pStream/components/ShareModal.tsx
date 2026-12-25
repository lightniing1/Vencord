/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import { Flex } from "@components/Flex";
import { FormSwitch } from "@components/FormSwitch";
import { Grid } from "@components/Grid";
import { Heading } from "@components/Heading";
import { Paragraph } from "@components/Paragraph";
import { Text } from "@components/Text";
import type { RenderModalProps } from "@vencord/discord-types";
import { Clickable, Modal, React, Select, TabBar, Tooltip, useEffect, useMemo, useRef, useState } from "@webpack/common";

import {
    type AudioBitrateKbps,
    type CaptureSource,
    type CaptureSourceKind,
    type ConcreteEncoderKind,
    DEFAULT_H264_CODEC,
    DEFAULT_HEVC_CODEC,
    FPS_OPTIONS,
    type HardwareCapabilitiesInfo,
    LATENCY_OPTIONS,
    QUALITY_OPTIONS,
    RESOLUTION_CAPS,
    RESOLUTION_OPTIONS,
    type StreamLatencyMode,
    type StreamQualityPreset,
    type StreamResolutionPreset,
    type VideoEncoderKind,
} from "../protocol";

const RESOLUTION_TOOLTIP =
    "Maximum resolution for your stream. Native matches your screen or window with no downscaling; lower caps like 1080p help viewers on slower connections or older PCs. Smaller windows are never upscaled.";

const FPS_TOOLTIP =
    "Maximum frame rate for your stream (30, 60, or 120 FPS).";

const QUALITY_TOOLTIP =
    "Bitrate is how much video data is sent per second — a higher cap gives a clearer image and does not add latency. Your stream won't always use the full cap: calm or still scenes use much less, while fast or complex scenes use more. The cap automatically lowers if a connection struggles and recovers back to your chosen cap when stable.";

const PRIORITY_TOOLTIP =
    "Uses the same bitrate cap, choosing between image quality and delay:\nMax Fidelity: Cleaner image quality for the same bitrate, with a tiny bit more delay. Best for watching games and videos.\nLow Latency: Fastest possible response. Best for competitive games or live callouts.";

export interface ShareModalProps extends RenderModalProps {
    isSwitching?: boolean;
    loadSources: () => Promise<CaptureSource[]>;
    loadCapabilities: () => Promise<HardwareCapabilitiesInfo>;
    onCopyGroupKey?: () => void;
    defaultFps: number;
    defaultEncoder: VideoEncoderKind;
    defaultQuality: StreamQualityPreset;
    defaultResolution: StreamResolutionPreset;
    defaultLatencyMode: StreamLatencyMode;
    defaultShareAudio: boolean;
    defaultCaptureCursor: boolean;
    audioBitrateKbps: AudioBitrateKbps;
    onConfirm: (
        source: CaptureSource,
        fps: number,
        encoder: VideoEncoderKind,
        quality: StreamQualityPreset,
        resolution: StreamResolutionPreset,
        latencyMode: StreamLatencyMode,
        shareAudio: boolean,
        captureCursor: boolean
    ) => void;
}

const ENCODER_LABELS: Record<ConcreteEncoderKind, string> = {
    hevc_nvenc: "NVIDIA NVENC",
    hevc_amf: "AMD AMF",
    hevc_qsv: "Intel QuickSync",
    hevc_vaapi: "Linux VA-API (AMD/Intel)",
    libx265: "CPU Software (libx265)",
};

export function ShareModal({
    isSwitching = false,
    loadSources,
    loadCapabilities,
    onCopyGroupKey,
    defaultFps,
    defaultEncoder,
    defaultQuality,
    defaultResolution,
    defaultLatencyMode,
    defaultShareAudio,
    defaultCaptureCursor,
    audioBitrateKbps,
    onConfirm,
    ...modalProps
}: ShareModalProps) {
    const [sources, setSources] = useState<CaptureSource[]>([]);
    const [caps, setCaps] = useState<HardwareCapabilitiesInfo | null>(null);
    const [decoderStatus, setDecoderStatus] = useState<string>("Checking...");
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [tab, setTab] = useState<CaptureSourceKind>("screen");
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [fps, setFps] = useState<number>(defaultFps);
    const [encoder, setEncoder] = useState<VideoEncoderKind>(defaultEncoder);
    const [quality, setQuality] = useState<StreamQualityPreset>(defaultQuality);
    const [resolution, setResolution] = useState<StreamResolutionPreset>(defaultResolution);
    const [latencyMode, setLatencyMode] = useState<StreamLatencyMode>(defaultLatencyMode);
    const [shareAudio, setShareAudio] = useState<boolean>(defaultShareAudio);
    const [captureCursor, setCaptureCursor] = useState<boolean>(defaultCaptureCursor);

    const tabRef = useRef<CaptureSourceKind>(tab);
    tabRef.current = tab;
    const mountedRef = useRef(true);

    const fetchSources = async (isInitial: boolean) => {
        setLoading(true);
        setLoadError(null);
        try {
            const next = await loadSources();
            if (!mountedRef.current) return;
            setSources(next);
            if (isInitial) {
                const hasWindows = next.some(s => s.kind === "window");
                const initialTab: CaptureSourceKind = hasWindows ? "window" : "screen";
                setTab(initialTab);
                const first =
                    next.find(s => s.kind === initialTab && s.primary) ??
                    next.find(s => s.kind === initialTab) ??
                    next[0] ??
                    null;
                setSelectedId(first?.id ?? null);
            } else {
                const activeTab = tabRef.current;
                setSelectedId(prev =>
                    prev && next.some(s => s.id === prev && s.kind === activeTab)
                        ? prev
                        : next.find(s => s.kind === activeTab)?.id ?? null
                );
            }
        } catch (err) {
            if (!mountedRef.current) return;
            setLoadError(err instanceof Error ? err.message : String(err));
        } finally {
            if (mountedRef.current) setLoading(false);
        }
    };

    useEffect(() => {
        mountedRef.current = true;
        void fetchSources(true);
        void loadCapabilities()
            .then(info => {
                if (!mountedRef.current) return;
                setCaps(info);
                if (info.ffmpegReady) {
                    setEncoder(cur => (cur !== "auto" && !info.workingEncoders.includes(cur) ? "auto" : cur));
                }
            })
            .catch(() => {});

        if (typeof VideoDecoder !== "undefined" && typeof VideoDecoder.isConfigSupported === "function") {
            void VideoDecoder.isConfigSupported({
                codec: DEFAULT_HEVC_CODEC,
                hardwareAcceleration: "prefer-hardware",
            })
                .then(async res => {
                    if (!mountedRef.current) return;
                    if (res.supported) {
                        setDecoderStatus("H.265 Hardware Accelerated");
                        return;
                    }
                    const h264Res = await VideoDecoder.isConfigSupported({ codec: DEFAULT_H264_CODEC }).catch(() => ({
                        supported: false,
                    }));
                    if (!mountedRef.current) return;
                    setDecoderStatus(h264Res.supported ? "H.264 Compatible (Auto-Fallback)" : "Limited");
                })
                .catch(() => {
                    if (mountedRef.current) setDecoderStatus("Unknown");
                });
        } else {
            setDecoderStatus("Unavailable");
        }
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const encoderOptions = useMemo(() => {
        const ready = Boolean(caps?.ffmpegReady);
        const working = new Set<ConcreteEncoderKind>(caps?.workingEncoders ?? []);
        const d3d = new Set<ConcreteEncoderKind>(caps?.directD3d11Encoders ?? []);

        const autoLabel =
            ready && caps?.recommendedEncoder
                ? `Auto (${ENCODER_LABELS[caps.recommendedEncoder]})`
                : "Auto (Best Hardware HEVC)";

        const concreteKinds: ConcreteEncoderKind[] = [
            "hevc_nvenc",
            "hevc_amf",
            "hevc_qsv",
            ...(working.has("hevc_vaapi") ? (["hevc_vaapi"] as const) : []),
            "libx265",
        ];
        return [
            { label: autoLabel, value: "auto" as VideoEncoderKind, disabled: false },
            ...concreteKinds.map(kind => {
                const isWorking = !ready || working.has(kind);
                const tag = !ready
                    ? ""
                    : !isWorking
                      ? " (Not detected)"
                      : d3d.has(kind)
                        ? " · Zero-Copy GPU"
                        : kind === "libx265"
                          ? ""
                          : " · Supported";
                return {
                    label: `${ENCODER_LABELS[kind]}${tag}`,
                    value: kind as VideoEncoderKind,
                    disabled: ready && !isWorking,
                };
            }),
        ];
    }, [caps]);

    const capabilitiesTooltip = useMemo(() => {
        if (!caps) return "Probing local GPUs and H.265 decoders...";
        if (!caps.ffmpegReady) {
            const isWin = typeof navigator === "undefined" || /Win/i.test(navigator.userAgent);
            const missingHint = isWin
                ? "FFmpeg will auto-download on first stream."
                : "Install ffmpeg via your Linux package manager to stream (watching works without FFmpeg).";
            return `${missingHint}\nDecoder: ${decoderStatus}`;
        }
        const encList =
            caps.workingEncoders.length > 0
                ? caps.workingEncoders
                      .map(e => `${ENCODER_LABELS[e]}${caps.directD3d11Encoders.includes(e) ? " [Zero-Copy]" : ""}`)
                      .join(", ")
                : "None detected";
        const captureLabel = caps.hasGfxcapture
            ? "Windows Graphics Capture (GPU)"
            : caps.hasDdagrab
              ? "GDI / DXGI Fallback"
              : "X11 Screen Capture (x11grab)";
        const audioLabel = caps.hasPulseAudio
            ? "PulseAudio / PipeWire Monitor (Ready)"
            : caps.audioHelperReady
              ? "WASAPI Process Loopback (Ready)"
              : "WASAPI Helper (Auto-download on stream)";
        return `Working Encoders: ${encList}\nDecoder: ${decoderStatus}\nCapture: ${captureLabel}\nAudio: ${audioLabel}`;
    }, [caps, decoderStatus]);

    const visibleSources = useMemo(() => sources.filter(s => s.kind === tab), [sources, tab]);
    const selectedSource = useMemo(
        () => visibleSources.find(s => s.id === selectedId) ?? null,
        [visibleSources, selectedId]
    );

    const maxMonitorDims = useMemo(() => {
        if (tab === "screen" && selectedSource) {
            const w = selectedSource.bounds?.width ?? selectedSource.width;
            const h = selectedSource.bounds?.height ?? selectedSource.height;
            if (typeof w === "number" && typeof h === "number" && w > 0 && h > 0) {
                return { width: w, height: h };
            }
        }
        let maxW = 0;
        let maxH = 0;
        for (const s of sources) {
            if (s.kind !== "screen") continue;
            const w = s.bounds?.width ?? s.width ?? 0;
            const h = s.bounds?.height ?? s.height ?? 0;
            if (w * h > maxW * maxH) {
                maxW = w;
                maxH = h;
            }
        }
        return maxW > 0 && maxH > 0 ? { width: maxW, height: maxH } : null;
    }, [sources, tab, selectedSource]);

    const availableResolutionOptions = useMemo(() => {
        if (!maxMonitorDims) return RESOLUTION_OPTIONS;
        const longSide = Math.max(maxMonitorDims.width, maxMonitorDims.height);
        const shortSide = Math.min(maxMonitorDims.width, maxMonitorDims.height);
        return RESOLUTION_OPTIONS.filter(opt => {
            if (opt.value === "native") return true;
            const cap = RESOLUTION_CAPS[opt.value];
            return cap.width <= longSide && cap.height <= shortSide;
        });
    }, [maxMonitorDims]);

    useEffect(() => {
        if (!availableResolutionOptions.some(o => o.value === resolution)) {
            setResolution("native");
        }
    }, [availableResolutionOptions, resolution]);

    const isHighResWarning =
        resolution === "4k" ||
        (resolution === "native" &&
            Boolean(maxMonitorDims && (maxMonitorDims.width >= 3840 || maxMonitorDims.height >= 2160)));

    const submit = (src: CaptureSource | null) => {
        if (!src || loading) return;
        onConfirm(src, fps, encoder, quality, resolution, latencyMode, shareAudio, captureCursor);
        modalProps.onClose();
    };

    const tabBar = (
        <Flex alignItems="center" justifyContent="space-between" className="vc-p2p-tabbar-row">
            <TabBar
                type="top"
                look="brand"
                className="vc-p2p-tabbar"
                selectedItem={tab}
                onItemSelect={(nextTab: CaptureSourceKind) => {
                    setTab(nextTab);
                    const firstInTab = sources.find(s => s.kind === nextTab);
                    setSelectedId(firstInTab?.id ?? null);
                }}
            >
                <TabBar.Item id="window" key="window" className="vc-p2p-tab-item">
                    Applications ({sources.filter(s => s.kind === "window").length})
                </TabBar.Item>
                <TabBar.Item id="screen" key="screen" className="vc-p2p-tab-item">
                    Screens ({sources.filter(s => s.kind === "screen").length})
                </TabBar.Item>
            </TabBar>
            <Flex gap="6px" alignItems="center">
                {onCopyGroupKey && (
                    <Button size="xs" variant="secondary" onClick={onCopyGroupKey}>
                        Copy Key
                    </Button>
                )}
                <Button size="xs" variant="secondary" disabled={loading} onClick={() => void fetchSources(false)}>
                    {loading ? "Loading…" : "Refresh"}
                </Button>
            </Flex>
        </Flex>
    );

    return (
        <Modal
            {...modalProps}
            size="lg"
            title={isSwitching ? "Change Window or Screen" : "P2P Screen Share"}
            subtitle={isSwitching ? "Pick a new window or screen to switch to" : "Direct H.265 stream, pick a window or screen"}
            input={tabBar}
            notice={loadError ? { message: loadError, type: "critical" } : undefined}
            actions={[
                {
                    text: "Cancel",
                    variant: "secondary",
                    onClick: modalProps.onClose,
                },
                {
                    text: isSwitching ? "Switch Stream" : "Go Live",
                    variant: "primary",
                    disabled: loading || !selectedSource,
                    onClick: () => submit(selectedSource),
                },
            ]}
        >
            <div className="vc-p2p-picker-body">
                {loading && sources.length === 0 ? (
                    <div className="vc-p2p-loading-box">
                        <div className="vc-p2p-spinner" />
                        <Text size="sm" weight="medium">
                            Loading screens and applications…
                        </Text>
                    </div>
                ) : visibleSources.length === 0 ? (
                    <Paragraph>
                        {tab === "window"
                            ? "No capturable application windows detected. Try Screens or click Refresh."
                            : "No displays detected. Click Refresh."}
                    </Paragraph>
                ) : (
                    <Grid columns={2} gap="12px" className="vc-p2p-source-grid">
                        {visibleSources.map(src => {
                            const isSelected = src.id === selectedId;
                            return (
                                <Clickable
                                    key={src.id}
                                    className={`vc-p2p-source-card${isSelected ? " vc-p2p-source-card-selected" : ""}`}
                                    onClick={() => setSelectedId(src.id)}
                                    onDoubleClick={() => submit(src)}
                                >
                                    <div className="vc-p2p-source-thumb-wrap">
                                        {src.thumbnailDataUrl ? (
                                            <img
                                                src={src.thumbnailDataUrl}
                                                alt={src.name}
                                                className="vc-p2p-source-thumb"
                                                draggable={false}
                                            />
                                        ) : src.appIconDataUrl ? (
                                            <div className="vc-p2p-source-thumb-icon-wrap">
                                                <img
                                                    src={src.appIconDataUrl}
                                                    alt={src.name}
                                                    className="vc-p2p-source-thumb-icon"
                                                    draggable={false}
                                                />
                                            </div>
                                        ) : (
                                            <div className="vc-p2p-source-thumb-empty">
                                                <Text size="xs">No preview</Text>
                                            </div>
                                        )}
                                    </div>
                                    <div className="vc-p2p-source-title-row">
                                        {src.appIconDataUrl && (
                                            <img
                                                src={src.appIconDataUrl}
                                                alt=""
                                                className="vc-p2p-source-icon"
                                                draggable={false}
                                            />
                                        )}
                                        <Text size="xs" weight="semibold" className="vc-p2p-label">
                                            {src.name}
                                        </Text>
                                    </div>
                                </Clickable>
                            );
                        })}
                    </Grid>
                )}

                <div className="vc-p2p-picker-options">
                    <div className="vc-p2p-picker-option">
                        <div className="vc-p2p-option-label-row">
                            <Heading tag="h5">Resolution</Heading>
                            <Tooltip
                                text={RESOLUTION_TOOLTIP}
                                tooltipClassName="vc-p2p-tooltip"
                                tooltipContentClassName="vc-p2p-tooltip-content"
                            >
                                {tooltipProps => (
                                    <span {...tooltipProps} className="vc-p2p-info-pill" aria-label="Resolution info">
                                        ?
                                    </span>
                                )}
                            </Tooltip>
                        </div>
                        <Select
                            options={availableResolutionOptions}
                            select={setResolution}
                            isSelected={v => v === resolution}
                            serialize={String}
                        />
                    </div>
                    <div className="vc-p2p-picker-option">
                        <div className="vc-p2p-option-label-row">
                            <Heading tag="h5">Frame Rate</Heading>
                            <Tooltip
                                text={FPS_TOOLTIP}
                                tooltipClassName="vc-p2p-tooltip"
                                tooltipContentClassName="vc-p2p-tooltip-content"
                            >
                                {tooltipProps => (
                                    <span {...tooltipProps} className="vc-p2p-info-pill" aria-label="Frame Rate info">
                                        ?
                                    </span>
                                )}
                            </Tooltip>
                        </div>
                        <Select
                            options={FPS_OPTIONS}
                            select={setFps}
                            isSelected={v => v === fps}
                            serialize={String}
                        />
                    </div>
                    <div className="vc-p2p-picker-option">
                        <div className="vc-p2p-option-label-row">
                            <Heading tag="h5">Quality / Bitrate Cap</Heading>
                            <Tooltip
                                text={QUALITY_TOOLTIP}
                                tooltipClassName="vc-p2p-tooltip"
                                tooltipContentClassName="vc-p2p-tooltip-content"
                            >
                                {tooltipProps => (
                                    <span {...tooltipProps} className="vc-p2p-info-pill" aria-label="Quality info">
                                        ?
                                    </span>
                                )}
                            </Tooltip>
                        </div>
                        <Select
                            options={QUALITY_OPTIONS}
                            select={setQuality}
                            isSelected={v => v === quality}
                            serialize={String}
                        />
                    </div>
                    <div className="vc-p2p-picker-option">
                        <div className="vc-p2p-option-label-row">
                            <Heading tag="h5">Priority Mode</Heading>
                            <Tooltip
                                text={PRIORITY_TOOLTIP}
                                tooltipClassName="vc-p2p-tooltip"
                                tooltipContentClassName="vc-p2p-tooltip-content"
                            >
                                {tooltipProps => (
                                    <span {...tooltipProps} className="vc-p2p-info-pill" aria-label="Priority Mode info">
                                        ?
                                    </span>
                                )}
                            </Tooltip>
                        </div>
                        <Select
                            options={LATENCY_OPTIONS}
                            select={setLatencyMode}
                            isSelected={v => v === latencyMode}
                            serialize={String}
                        />
                    </div>
                    <div className="vc-p2p-picker-option vc-p2p-picker-option-full">
                        <div className="vc-p2p-option-label-row">
                            <Heading tag="h5">Encoder</Heading>
                            <Tooltip
                                text={capabilitiesTooltip}
                                tooltipClassName="vc-p2p-tooltip"
                                tooltipContentClassName="vc-p2p-tooltip-content"
                            >
                                {tooltipProps => (
                                    <span {...tooltipProps} className="vc-p2p-info-pill">
                                        HW Info
                                    </span>
                                )}
                            </Tooltip>
                        </div>
                        <Select
                            options={encoderOptions}
                            select={setEncoder}
                            isSelected={v => v === encoder}
                            serialize={String}
                        />
                    </div>
                </div>

                {isHighResWarning && (
                    <div className="vc-p2p-res-hint">
                        Streaming at 4K or higher: your PC encodes one shared stream for all viewers (no media server to re-encode per viewer). Try <strong>1080p</strong> or <strong>1440p</strong> if anyone has a slower connection or older PC.
                    </div>
                )}

                <div className="vc-p2p-audio-switch-row">
                    <FormSwitch
                        title="Share Audio"
                        description={
                            tab === "window"
                                ? `App audio only (${audioBitrateKbps} kbps stereo)`
                                : `System audio, Discord excluded (${audioBitrateKbps} kbps stereo)`
                        }
                        value={shareAudio}
                        onChange={setShareAudio}
                        hideBorder
                    />
                    <FormSwitch
                        title="Capture Mouse Cursor"
                        description={
                            tab === "window"
                                ? "Show your mouse cursor in the stream. Turning this off can reduce pointer delay in games."
                                : "Show your mouse cursor in the stream."
                        }
                        value={captureCursor}
                        onChange={setCaptureCursor}
                        hideBorder
                    />
                </div>
            </div>
        </Modal>
    );
}
