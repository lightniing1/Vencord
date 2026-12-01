/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ScreenshareIcon } from "@components/Icons";
import { Text } from "@components/Text";
import type { RenderModalProps } from "@vencord/discord-types";
import { Clickable, Modal, React } from "@webpack/common";

export interface ShareMethodModalProps extends RenderModalProps {
    channelName: string;
    discordDisabled: boolean;
    discordReason: string;
    onChooseP2P: () => void;
    onChooseDiscord: () => void;
}

export function ShareMethodModal({
    channelName,
    discordDisabled,
    discordReason,
    onChooseP2P,
    onChooseDiscord,
    ...modalProps
}: ShareMethodModalProps) {
    return (
        <Modal
            {...modalProps}
            size="sm"
            title="Share Your Screen"
            subtitle={`Choose how you want to stream in ${channelName}`}
            actions={[
                {
                    text: "Cancel",
                    variant: "secondary",
                    onClick: modalProps.onClose,
                },
            ]}
        >
            <div className="vc-p2p-method-list">
                <Clickable
                    className="vc-p2p-method-card vc-p2p-method-card-primary"
                    onClick={() => {
                        modalProps.onClose();
                        onChooseP2P();
                    }}
                >
                    <div className="vc-p2p-method-icon">
                        <ScreenshareIcon width={20} height={20} />
                    </div>
                    <div className="vc-p2p-method-text">
                        <Text size="md" weight="semibold">
                            P2P H.265 Stream (Direct, No Caps)
                        </Text>
                        <Text size="xs" className="vc-p2p-sublabel">
                            Encrypted P2P stream, bypasses Discord bitrate and regional limits
                        </Text>
                    </div>
                </Clickable>

                <Clickable
                    className={`vc-p2p-method-card${discordDisabled ? " vc-p2p-method-card-disabled" : ""}`}
                    onClick={() => {
                        if (discordDisabled) return;
                        modalProps.onClose();
                        onChooseDiscord();
                    }}
                >
                    <div className="vc-p2p-method-icon">
                        <ScreenshareIcon width={20} height={20} />
                    </div>
                    <div className="vc-p2p-method-text">
                        <Text size="md" weight="semibold">
                            {discordDisabled ? "Discord Stream (Unavailable)" : "Discord Stream (Native)"}
                        </Text>
                        <Text size="xs" className="vc-p2p-sublabel">
                            {discordDisabled
                                ? discordReason || "Discord screen sharing is currently unavailable in this channel."
                                : "Uses Discord's built-in Go Live servers"}
                        </Text>
                    </div>
                </Clickable>
            </div>
        </Modal>
    );
}
