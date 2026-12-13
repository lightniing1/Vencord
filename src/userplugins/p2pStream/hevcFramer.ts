/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Annex-B NAL unit keyframe helpers for HEVC and H.264 Access Units.
 */

/** Scans NAL units inside a single Access Unit (handles both 3-byte and 4-byte start codes). */
export function isHevcKeyframe(au: Buffer): boolean {
    const len = au.length;
    for (let i = 0; i <= len - 5; i++) {
        if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1) {
            const b0 = au[i + 3];
            if ((b0 & 0x80) !== 0) continue;
            const nalType = (b0 >> 1) & 0x3f;
            // IRAP NAL types in HEVC: BLA (16..18), IDR (19..20), CRA (21)
            if (nalType >= 16 && nalType <= 21) return true;
        }
    }
    return false;
}

/** Scans H.264 Annex-B NAL units inside an Access Unit for IDR slices (NAL type 5). */
export function isH264Keyframe(au: Buffer): boolean {
    const len = au.length;
    for (let i = 0; i <= len - 4; i++) {
        if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1) {
            const b0 = au[i + 3];
            // H.264 forbidden_zero_bit (MSB) must be 0
            if ((b0 & 0x80) !== 0) continue;
            if ((b0 & 0x1f) === 5) return true;
        }
    }
    return false;
}
