/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { NavContextMenuPatchCallback } from "@api/ContextMenu";
import { definePluginSettings, PlainSettings, SettingsStore } from "@api/Settings";
import { Button } from "@components/Button";
import { Flex } from "@components/Flex";
import { Heading } from "@components/Heading";
import { ScreenshareIcon } from "@components/Icons";
import { Paragraph } from "@components/Paragraph";
import definePlugin, { OptionType, type PluginNative } from "@utils/types";
import type { User } from "@vencord/discord-types";
import { MediaEngineStore, Menu, React, showToast, TextInput, useState, useStateFromStores } from "@webpack/common";

import {
    getDiscordStreamAudioState,
    setDiscordStreamVolume,
    toggleDiscordStreamMute,
} from "./audioPlayer";
import {
    applyAppStreamingSync,
    filterVoiceStateUpdates,
    generateRandomGroupKey,
    getStreamForContextMenu,
    hasManagedStreams,
    hideOwnStreamPreview,
    isP2PShareActive,
    notifyStageSettingsChanged,
    onNativeCloseStream,
    onNativeFetchPreview,
    onNativeStopStream,
    onNativeWatchStream,
    openChangeSourcePicker,
    openOwnStreamPreview,
    openShareMethodModal,
    type P2PNativeApi,
    renderP2PStage,
    type ShareMode,
    shouldRenderStage,
    startNativeBridge,
    stopNativeBridge,
    stopWatchingRemoteStream,
    watchOrJoinRemoteStream,
} from "./p2pStore";
import {
    type AudioBitrateKbps,
    FPS_OPTIONS,
    LATENCY_OPTIONS,
    QUALITY_OPTIONS,
    RESOLUTION_OPTIONS,
    type StreamLatencyMode,
    type StreamQualityPreset,
    type StreamResolutionPreset,
    type VideoEncoderKind,
} from "./protocol";
import style from "./styles.css?managed";
import type { VideoScalerMode } from "./videoRenderer";

function GroupKeySetting({ value, onChange }: { value: string; onChange: (v: string) => void }) {
    const [revealed, setRevealed] = useState(false);

    return (
        <div className="vc-p2p-form-group">
            <Heading tag="h5">Shared Group Key (Optional)</Heading>
            <Paragraph>
                Leave blank for automatic zero-config sharing with anyone in the same voice channel. Set a custom
                12+ character secret only if you want extra isolation from other plugin users in a public server.
            </Paragraph>
            <Flex gap="8px" alignItems="center">
                <div style={{ flex: 1 }}>
                    <TextInput
                        type={revealed ? "text" : "password"}
                        value={value}
                        placeholder="Leave blank for automatic per-channel key..."
                        onChange={onChange}
                    />
                </div>
                <Button size="small" variant="secondary" onClick={() => setRevealed(r => !r)}>
                    {revealed ? "Hide" : "Show"}
                </Button>
                <Button
                    size="small"
                    variant="primary"
                    onClick={() => {
                        const key = generateRandomGroupKey();
                        onChange(key);
                        void navigator.clipboard?.writeText(key).catch(() => {});
                        showToast({
                            text: "Generated 192-bit group key and copied to clipboard.",
                            variant: "success",
                            position: "bottom",
                            duration: 3000,
                        });
                    }}
                >
                    Generate
                </Button>
            </Flex>
        </div>
    );
}

/**
 * Default signaling server URL baked into the plugin.
 * Replace with your deployed Cloudflare Worker URL (`https://vencord-p2p-signaling.<subdomain>.workers.dev`)
 * so friends get a 100% zero-config experience out of the box.
 */
const DEFAULT_SIGNALING_URL = "https://vencord-p2p-signaling.darkbbr.workers.dev";

// One-time migrations for persisted legacy settings.
const savedP2pSettings = PlainSettings.plugins.P2PStream as Record<string, unknown> | undefined;
if (savedP2pSettings) {
    let migrated = false;
    if (Object.hasOwn(savedP2pSettings, "fidelityFxSharpening")) {
        if (!Object.hasOwn(savedP2pSettings, "videoScalerMode") && savedP2pSettings.fidelityFxSharpening === false) {
            savedP2pSettings.videoScalerMode = "none";
        }
        delete savedP2pSettings.fidelityFxSharpening;
        migrated = true;
    }
    if (!savedP2pSettings.latencyDefaultMigratedV2) {
        if (savedP2pSettings.defaultLatencyMode === "low_latency") {
            savedP2pSettings.defaultLatencyMode = "max_fidelity";
        }
        savedP2pSettings.latencyDefaultMigratedV2 = true;
        migrated = true;
    }
    if (!savedP2pSettings.resDefaultMigratedV2) {
        if (savedP2pSettings.defaultResolution === "1080p") {
            savedP2pSettings.defaultResolution = "native";
        }
        savedP2pSettings.resDefaultMigratedV2 = true;
        migrated = true;
    }
    if (savedP2pSettings.defaultFps === 0 || savedP2pSettings.defaultFps === "0") {
        savedP2pSettings.defaultFps = 60;
        migrated = true;
    }
    if (migrated) {
        SettingsStore.markAsChanged();
    }
}

function ensureMigrationFlagsSet() {
    const p2p = PlainSettings.plugins.P2PStream as Record<string, unknown> | undefined;
    if (!p2p) return;
    let changed = false;
    if (!p2p.latencyDefaultMigratedV2) {
        p2p.latencyDefaultMigratedV2 = true;
        changed = true;
    }
    if (!p2p.resDefaultMigratedV2) {
        p2p.resDefaultMigratedV2 = true;
        changed = true;
    }
    if (changed) {
        SettingsStore.markAsChanged();
    }
}

const settings = definePluginSettings({
    shareMode: {
        type: OptionType.SELECT,
        description: "What happens when you click the Share Screen button in the voice panel",
        options: [
            { label: "Ask every time (P2P H.265 vs Discord Stream)", value: "ask", default: true },
            { label: "Always open P2P H.265 picker", value: "always_p2p" },
            { label: "Normal Discord Share Screen (disable P2P modal)", value: "discord" },
        ],
    },
    signalingUrl: {
        type: OptionType.STRING,
        description: "Signaling server URL (your Cloudflare Worker https://...workers.dev or local dev http://127.0.0.1:8787)",
        default: DEFAULT_SIGNALING_URL,
    },
    groupKey: {
        type: OptionType.STRING,
        description: "Shared secret key for your friend group (managed via masked input below).",
        default: "",
        hidden: true,
    },
    groupKeyEditor: {
        type: OptionType.COMPONENT,
        component: () => (
            <GroupKeySetting
                value={settings.store.groupKey}
                onChange={v => {
                    settings.store.groupKey = v;
                }}
            />
        ),
    },
    defaultResolution: {
        type: OptionType.SELECT,
        description: "Default maximum stream resolution (smaller sources are never upscaled)",
        options: RESOLUTION_OPTIONS.map(o => ({ ...o, ...(o.value === "native" ? { default: true } : {}) })),
        onChange: () => ensureMigrationFlagsSet(),
    },
    defaultFps: {
        type: OptionType.SELECT,
        description: "Default stream frame rate",
        options: FPS_OPTIONS.map(o => ({ ...o, ...(o.value === 60 ? { default: true } : {}) })),
    },
    defaultQuality: {
        type: OptionType.SELECT,
        description: "Default maximum bitrate cap (uses up to this amount as needed)",
        options: QUALITY_OPTIONS.map(o => ({ ...o, ...(o.value === "high" ? { default: true } : {}) })),
    },
    defaultLatencyMode: {
        type: OptionType.SELECT,
        description: "Max Fidelity for cleaner image quality; Low Latency for the fastest response",
        options: LATENCY_OPTIONS.map(o => ({ ...o, ...(o.value === "max_fidelity" ? { default: true } : {}) })),
        onChange: () => ensureMigrationFlagsSet(),
    },
    encoder: {
        type: OptionType.SELECT,
        description: "Preferred HEVC/H.265 hardware encoder",
        options: [
            { label: "Auto (Best Hardware HEVC)", value: "auto", default: true },
            { label: "NVIDIA NVENC", value: "hevc_nvenc" },
            { label: "AMD AMF", value: "hevc_amf" },
            { label: "Intel QuickSync", value: "hevc_qsv" },
            { label: "Linux VA-API (AMD/Intel)", value: "hevc_vaapi" },
            { label: "Software (libx265)", value: "libx265" },
        ],
    },
    defaultShareAudio: {
        type: OptionType.BOOLEAN,
        description: "Share application or system audio by default when starting a P2P stream",
        default: false,
    },
    defaultCaptureCursor: {
        type: OptionType.BOOLEAN,
        description: "Show your mouse cursor in shared streams by default. Turning this off can reduce pointer latency when sharing a game window.",
        default: true,
    },
    audioBitrateKbps: {
        type: OptionType.SELECT,
        description: "Stereo audio bitrate for shared streams",
        options: [
            { label: "128 kbps (Standard)", value: 128 },
            { label: "192 kbps (Recommended)", value: 192, default: true },
            { label: "256 kbps (High Fidelity)", value: 256 },
            { label: "320 kbps (Studio)", value: 320 },
        ],
    },
    videoScalerMode: {
        type: OptionType.SELECT,
        description:
            "Viewer-only GPU upscaling & sharpening for streams you watch (does not affect streams you host). FSR 1.0 uses edge-adaptive FSR + RCAS when upscaling to a larger window, Lanczos-3 + CAS when downscaling, and light CAS at 1:1. Lanczos-3 + CAS uses classic scaling + sharpening. Off disables sharpening.",
        options: [
            { label: "AMD FSR 1.0 (Recommended)", value: "fsr", default: true },
            { label: "Lanczos-3 + FidelityFX CAS", value: "lanczos_cas" },
            { label: "Off (Standard Scaling)", value: "none" },
        ],
        onChange: () => notifyStageSettingsChanged(),
    },
    pausePreviewWhenUnfocused: {
        type: OptionType.BOOLEAN,
        description:
            "Pause your own stream preview (stops decoding & rendering) when Discord is out of focus to save GPU/CPU while gaming. Turn off to keep the preview running on a second monitor.",
        default: true,
        onChange: () => notifyStageSettingsChanged(),
    },
    ffmpegPath: {
        type: OptionType.STRING,
        description: "Optional absolute local path to ffmpeg binary (leave blank to auto-detect or auto-download on first use)",
        default: "",
    },
});

function getNative(): P2PNativeApi | null {
    if (IS_WEB || typeof VencordNative === "undefined" || !VencordNative?.pluginHelpers) return null;
    return (VencordNative.pluginHelpers.P2PStream as PluginNative<typeof import("./native")>) ?? null;
}

const getPluginSettings = () => {
    const rawBitrate = Number(settings.store.audioBitrateKbps);
    const audioBitrateKbps: AudioBitrateKbps =
        rawBitrate === 128 || rawBitrate === 192 || rawBitrate === 256 || rawBitrate === 320 ? rawBitrate : 192;
    const storedFps: unknown = settings.store.defaultFps;
    const rawFps =
        typeof storedFps === "number"
            ? storedFps
            : typeof storedFps === "string" && storedFps.trim() !== ""
              ? Number(storedFps)
              : NaN;
    const defaultFps =
        Number.isFinite(rawFps) && rawFps > 0 && rawFps <= 240 ? rawFps : 60;
    return {
        shareMode: (settings.store.shareMode || "ask") as ShareMode,
        signalingUrl: settings.store.signalingUrl,
        groupKey: settings.store.groupKey,
        defaultFps,
        defaultQuality: (settings.store.defaultQuality || "high") as StreamQualityPreset,
        defaultResolution: (settings.store.defaultResolution || "native") as StreamResolutionPreset,
        defaultLatencyMode: (settings.store.defaultLatencyMode || "max_fidelity") as StreamLatencyMode,
        encoder: (settings.store.encoder || "auto") as VideoEncoderKind,
        defaultShareAudio: settings.store.defaultShareAudio === true,
        defaultCaptureCursor: settings.store.defaultCaptureCursor !== false,
        audioBitrateKbps,
        videoScalerMode:
            settings.store.videoScalerMode === "lanczos_cas" || settings.store.videoScalerMode === "none"
                ? (settings.store.videoScalerMode as VideoScalerMode)
                : "fsr",
        pausePreviewWhenUnfocused: settings.store.pausePreviewWhenUnfocused !== false,
        ffmpegPath: settings.store.ffmpegPath,
    };
};

function hasMenuItemId(nodes: React.ReactNode[], targetIds: Set<string>): boolean {
    for (const node of nodes) {
        if (Array.isArray(node)) {
            if (hasMenuItemId(node, targetIds)) return true;
            continue;
        }
        if (React.isValidElement(node)) {
            const props = node.props as { id?: unknown; children?: React.ReactNode } | null;
            if (typeof props?.id === "string" && targetIds.has(props.id)) return true;
            const nested = props?.children;
            const nestedArr = Array.isArray(nested) ? nested : nested != null ? [nested] : [];
            if (nestedArr.length > 0 && hasMenuItemId(nestedArr, targetIds)) return true;
        }
    }
    return false;
}

function P2PMenuStreamVolumeSlider({
    userId,
    sliderProps,
    sliderRef,
}: {
    userId: string;
    sliderProps: Record<string, unknown>;
    sliderRef: React.Ref<unknown>;
}) {
    const audioState = useStateFromStores(
        [MediaEngineStore],
        () => getDiscordStreamAudioState(userId),
        [userId],
        (a, b) => a.volume === b.volume && a.muted === b.muted && a.deaf === b.deaf
    );
    const maxVol = Math.max(200, Math.ceil(audioState.volume / 50) * 50);
    return (
        <Menu.MenuSliderControl
            {...sliderProps}
            ref={sliderRef}
            value={audioState.muted ? 0 : audioState.volume}
            minValue={0}
            maxValue={maxVol}
            onChange={(val: number) => {
                if (audioState.muted && val > 0) toggleDiscordStreamMute(userId);
                setDiscordStreamVolume(userId, val);
            }}
        />
    );
}

const userContextPatch: NavContextMenuPatchCallback = (children, props: { user?: User }) => {
    const { pausePreviewWhenUnfocused } = settings.use(["pausePreviewWhenUnfocused"]);
    const user = props?.user;
    if (!user) return;
    if (hasMenuItemId(children, new Set(["vc-p2p-watch-or-preview"]))) return;
    const info = getStreamForContextMenu(user.id);
    if (!info) return;

    const label = info.isSelf
        ? info.active
            ? `Hide P2P Preview (${info.sourceName})`
            : `Show P2P Preview (${info.sourceName})`
        : info.active
          ? `Stop Watching P2P Stream (${info.sourceName})`
          : `Watch P2P Stream (${info.sourceName})`;

    const showStreamAudioItems =
        !info.isSelf && !hasMenuItemId(children, new Set(["stream-volume", "mute-stream", "vc-p2p-stream-volume"]));
    const isMuted = showStreamAudioItems ? getDiscordStreamAudioState(user.id).muted : false;

    children.push(
        <Menu.MenuSeparator key="vc-p2p-menu-sep" />,
        <Menu.MenuItem
            key="vc-p2p-watch-or-preview"
            id="vc-p2p-watch-or-preview"
            label={label}
            icon={ScreenshareIcon}
            action={() => {
                if (info.isSelf) {
                    if (info.active) void hideOwnStreamPreview();
                    else void openOwnStreamPreview();
                } else if (info.active && info.streamId) {
                    void stopWatchingRemoteStream(info.streamId);
                } else if (info.stream) {
                    watchOrJoinRemoteStream(info.stream);
                }
            }}
        />,
        ...(info.isSelf
            ? [
                  <Menu.MenuItem
                      key="vc-p2p-change-source"
                      id="vc-p2p-change-source"
                      label="Change Window / Screen"
                      icon={ScreenshareIcon}
                      action={() => openChangeSourcePicker()}
                  />,
                  <Menu.MenuCheckboxItem
                      key="vc-p2p-pause-preview-unfocused"
                      id="vc-p2p-pause-preview-unfocused"
                      label="Pause Preview When Unfocused"
                      checked={pausePreviewWhenUnfocused !== false}
                      action={() => {
                          settings.store.pausePreviewWhenUnfocused = !(settings.store.pausePreviewWhenUnfocused !== false);
                          notifyStageSettingsChanged();
                      }}
                  />,
              ]
            : []),
        ...(showStreamAudioItems
            ? [
                  <Menu.MenuCheckboxItem
                      key="vc-p2p-mute-stream"
                      id="vc-p2p-mute-stream"
                      label="Mute Stream"
                      checked={isMuted}
                      action={() => toggleDiscordStreamMute(user.id)}
                  />,
                  <Menu.MenuControlItem
                      id="vc-p2p-stream-volume"
                      key="vc-p2p-stream-volume"
                      label="Stream Volume"
                      control={(controlProps, ref) => (
                          <P2PMenuStreamVolumeSlider
                              userId={user.id}
                              sliderProps={controlProps as Record<string, unknown>}
                              sliderRef={ref}
                          />
                      )}
                  />,
              ]
            : [])
    );
};

export default definePlugin({
    name: "P2PStream",
    description: "Zero-config P2P H.265 screen sharing with Discord's native Share button, LIVE badges, hover previews, and multi-stream in-room stage.",
    authors: [{ name: "P2PStream Contributors", id: 0n }],
    settings,
    managedStyle: style,

    contextMenus: {
        "user-context": userContextPatch,
    },

    // Minimal, high-stability patch surface (4 targets total):
    patches: [
        {
            // 1. RTC Share Screen Button: keeps the button clickable even when Discord disables streaming,
            //    shows our Choose Method modal first (preserving Discord's exact disabled reason).
            find: '"ManageStreamsMenu"',
            replacement: [
                {
                    match: /(\{channel:(\i),canGoLive:(\i),enableActivities:\i,disabled:(\i)\}=\i)(?=.{0,600}?"RTCConnection")/,
                    replace: "$1,_vcP2p={ch:$2,can:$3,dis:$4}",
                },
                {
                    match: /((\i)=null==(\i)\?(\i)\?(\i):(\i\.\i):\(\)=>\(0,\i\.\i\)\(\3\);let \i=null!=\3\|\|\i\.length>0,(\i)=(\i)\?\i\.intl\.string\([^)]+\):(\i)\?\i\.intl\.string\([^)]+\):\i\.intl\.string\([^)]+\))(?=.{0,700}?"ManageStreamsMenu")/,
                    replace:
                        "$1,_vcP2pGoLive=()=>$self.openShareMethodModal(_vcP2p.ch,!$9||_vcP2p.dis||$8||!_vcP2p.can,$7,()=>(_vcP2p.can?$5:$6)()),_vcP2pWrap=(null==$3&&($2=_vcP2pGoLive),0)",
                },
                {
                    match: /handleGoLive:\i\?\i:\i\.\i,(?=onInteraction:\(0,\i\.\i\)\("ManageStreamsMenu")/,
                    replace: "handleGoLive:_vcP2pGoLive,",
                },
                {
                    match: /disabled:!(\i)\|\|(\i),className:(\i)\(\)\((\i\.\i),(\i\.\i),\{\[(\i\.\i)\]:null!=(\i),\[(\i\.\i)\]:!\1\|\|\2\}\)/,
                    replace:
                        "disabled:(!$self.isP2PShareActive())&&(!$1||$2),className:$3()($4,$5,{[$6]:null!=$7,[$8]:(!$self.isP2PShareActive())&&(!$1||$2)})",
                },
            ],
        },
        {
            // 2. ApplicationStreamingStore: local-only P2P_STREAM_SYNC handler driving native red LIVE badges,
            //    hover preview popouts, and `Screen 1` + Stop bar above Voice Connected (zero Gateway traffic).
            find: 'static displayName="ApplicationStreamingStore"',
            replacement: [
                {
                    match: /OVERLAY_INITIALIZE:function\(\i\)\{let\{applicationStreamState:\i\}=\i;(\i)=\i\.streamsByUserAndGuild,(\i)=new Map\(\i\.activeStreams\),(\i)=\i\.rtcStreams,(\i)=\i\.streamerActiveStreamMetadatas,/,
                    replace: "P2P_STREAM_SYNC:function(e){return $self.applyAppStreamingSync(e,$1,$2,$3,$4)},$&",
                },
                {
                    match: /VOICE_STATE_UPDATES:function\((\i)\)\{/,
                    replace: "$&$1=$self.filterVoiceStateUpdates($1);",
                },
                {
                    match: /\(0,(\i\.\i)\)\((\i\.Ay)\)/g,
                    replace: "((0,$1)($2)||$self.hasManagedStreams())",
                },
            ],
        },
        {
            // 3. StreamActions: routes native Watch Stream, Stop/Close Stream, and Hover Preview fetch for P2P streams.
            //    Leaves `startStream` untouched so Discord's native Go Live flow runs cleanly when chosen.
            find: '"STREAM_WATCH",streamKey:',
            replacement: [
                {
                    match: /(function \i\((\i),\i\)\{)(?=if\(null!=\i\.default\.getRemoteSessionId\(\)\)return;.{0,450}?"STREAM_WATCH",streamKey:)/,
                    replace: "$1if($self.onNativeWatchStream($2))return;",
                },
                {
                    match: /(function \i\((\i)\)\{)(?=let \i=!\(arguments\.length>1\).{0,160}?"STREAM_STOP",streamKey:\2)/,
                    replace: "$1if($self.onNativeStopStream($2,arguments[1]))return;",
                },
                {
                    match: /(function \i\((\i)\)\{)(?=let \i=!\(arguments\.length>1\).{0,120}?"STREAM_CLOSE",streamKey:\2)/,
                    replace: "$1if($self.onNativeCloseStream($2,arguments[1]))return;",
                },
                {
                    match: /(async function\((\i),(\i),(\i)\)\{)(?=if\(!\i\.\i\.shouldFetchPreview\(\2,\3,\4\)\)return;.{0,220}?"STREAM_PREVIEW_FETCH_START")/,
                    replace: "$1if($self.onNativeFetchPreview($2,$3,$4))return;",
                },
            ],
        },
        {
            // 4. ChannelCall center stage (same stable mount used by Vencord's ShowHiddenChannels):
            //    renders our side-by-side P2P stream grid directly inside the voice channel while keeping
            //    all native top header and bottom voice controls untouched. Composes safely via ternary `? :`.
            find: "#{intl::EMBEDDED_ACTIVITIES_DEVELOPER_ACTIVITY_SHELF_FETCH_ERROR}",
            replacement: {
                match: /renderContent\(\i\){.+?this\.renderVoiceChannelEffects.+?children:/,
                replace: "$&$self.shouldRenderStage(this)?$self.renderP2PStage(this):",
            },
        },
    ],

    openShareMethodModal,
    isP2PShareActive,
    applyAppStreamingSync,
    filterVoiceStateUpdates,
    hasManagedStreams,
    onNativeWatchStream,
    onNativeStopStream,
    onNativeCloseStream,
    onNativeFetchPreview,
    shouldRenderStage,
    renderP2PStage,

    start() {
        ensureMigrationFlagsSet();
        startNativeBridge(getNative(), getPluginSettings);
    },

    stop() {
        stopNativeBridge();
    },
});
