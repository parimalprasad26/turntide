import "server-only";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// AES-256-GCM for Spotify tokens at rest.
// Format: v1.<iv b64url>.<auth tag b64url>.<ciphertext b64url>
//
// Key rotation: set TOKEN_ENC_KEY to the new key and TOKEN_ENC_KEY_PREVIOUS to
// the old one. New writes use the new key; reads fall back to the previous key.
// Tokens are re-encrypted with the new key whenever they refresh (≈ hourly
// while in use). Remove TOKEN_ENC_KEY_PREVIOUS after a few days.
const VERSION = "v1";

function key(raw = process.env.TOKEN_ENC_KEY): Buffer {
  if (!raw) throw new Error("Missing environment variable TOKEN_ENC_KEY. See .env.example.");
  const buf = Buffer.from(raw, "base64");
  if (buf.length !== 32) throw new Error("TOKEN_ENC_KEY must be 32 bytes, base64-encoded (openssl rand -base64 32).");
  return buf;
}

export function encrypt(plaintext: string, rawKey?: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(rawKey), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(".");
}

function decryptWith(payload: string, rawKey?: string): string {
  const [version, iv, tag, ciphertext] = payload.split(".");
  if (version !== VERSION || !iv || !tag || ciphertext === undefined) throw new Error("Unrecognised token format");
  const decipher = createDecipheriv("aes-256-gcm", key(rawKey), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
}

export function decrypt(payload: string, rawKey?: string, previousKey = process.env.TOKEN_ENC_KEY_PREVIOUS): string {
  try {
    return decryptWith(payload, rawKey);
  } catch (e) {
    if (rawKey === undefined && previousKey) return decryptWith(payload, previousKey);
    throw e;
  }
}
