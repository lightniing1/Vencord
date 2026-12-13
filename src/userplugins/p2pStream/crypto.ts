/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import crypto from "node:crypto";

/**
 * Client-side cryptographic primitives built strictly on Node's `node:crypto`.
 *
 * Key derivation:
 * 1. `scryptSync` (N=32768, r=8, p=1, cached in a bounded LRU map) stretches human-entered
 *    `groupKey` values against offline GPU brute-force attacks.
 * 2. HKDF-SHA256 derives domain-separated `roomAuth` and `encKey` from the stretched master key.
 * 3. `roomId = base64url(SHA-256(roomAuth))` allows the signaling server to verify authorization
 *    statelessly without storing secrets or allowing first-writer-wins room hijacking.
 */

const SALT_PREFIX = "vencord-p2p-stream-v2:";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_CACHE_ENTRIES = 16;

export interface DerivedRoomKeys {
    roomId: string;
    roomAuth: string;
    encKey: Buffer;
}

const keyCache = new Map<string, DerivedRoomKeys>();

function hkdf(ikm: Buffer, salt: Buffer, info: string, length: number): Buffer {
    return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from(info, "utf8"), length));
}

export function deriveRoomKeys(groupKey: string, channelId: string): DerivedRoomKeys {
    const trimmedKey = groupKey.trim();
    if (trimmedKey.length < 12) {
        throw new Error("Shared group key must be at least 12 characters long.");
    }
    if (!channelId || channelId.length > 64) {
        throw new Error("Invalid voice channel ID.");
    }

    const cacheKey = `${channelId}\0${trimmedKey}`;
    const cached = keyCache.get(cacheKey);
    if (cached) {
        // Refresh LRU order
        keyCache.delete(cacheKey);
        keyCache.set(cacheKey, cached);
        return cached;
    }

    const salt = Buffer.from(`${SALT_PREFIX}${channelId}`, "utf8");
    const masterKey = crypto.scryptSync(trimmedKey, salt, 32, {
        N: 1 << 15,
        r: 8,
        p: 1,
        maxmem: 64 * 1024 * 1024,
    });

    const roomAuth = hkdf(masterKey, salt, "room-auth", 32).toString("base64url");
    const roomId = crypto.createHash("sha256").update(roomAuth, "utf8").digest("base64url");
    const encKey = hkdf(masterKey, salt, "aes-gcm-key", 32);

    const derived: DerivedRoomKeys = { roomId, roomAuth, encKey };
    if (keyCache.size >= MAX_CACHE_ENTRIES) {
        const oldest = keyCache.keys().next().value;
        if (oldest !== undefined) keyCache.delete(oldest);
    }
    keyCache.set(cacheKey, derived);
    return derived;
}

/**
 * Encrypts a JSON-serializable payload with AES-256-GCM, binding `aad` (room + purpose + IDs/nonce)
 * so ciphertexts cannot be replayed across rooms, streams, users, or handshakes.
 */
export function encryptPayload(encKey: Buffer, payload: unknown, aad: string): string {
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv("aes-256-gcm", encKey, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, ciphertext]).toString("base64url");
}

export function decryptPayload<T>(encKey: Buffer, encoded: string, aad: string): T {
    const raw = Buffer.from(encoded, "base64url");
    if (raw.length < IV_BYTES + TAG_BYTES + 2) {
        throw new Error("Ciphertext too short.");
    }
    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const ciphertext = raw.subarray(IV_BYTES + TAG_BYTES);

    const decipher = crypto.createDecipheriv("aes-256-gcm", encKey, iv);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plaintext.toString("utf8")) as T;
}

/** Generates a URL-safe 192-bit random SRT passphrase (32 chars, valid for libsrt's 10..64 requirement). */
export function randomSrtPassphrase(): string {
    return crypto.randomBytes(24).toString("base64url");
}

/** Generates a URL-safe random token (`bytes` bytes of CSPRNG entropy; default 32 bytes = 256 bits). */
export function randomToken(bytes = 32): string {
    return crypto.randomBytes(bytes).toString("base64url");
}

export function timingSafeEqualStr(a: string, b: string): boolean {
    const bufA = Buffer.from(a, "utf8");
    const bufB = Buffer.from(b, "utf8");
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}
