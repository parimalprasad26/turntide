import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { decrypt, encrypt } from "./crypto";

const key = randomBytes(32).toString("base64");

describe("token encryption", () => {
  it("round-trips", () => {
    expect(decrypt(encrypt("refresh-token-123", key), key)).toBe("refresh-token-123");
  });

  it("uses a fresh IV each time", () => {
    expect(encrypt("same", key)).not.toBe(encrypt("same", key));
  });

  it("does not contain the plaintext", () => {
    expect(encrypt("super-secret-token", key)).not.toContain("super-secret-token");
  });

  it("rejects tampered ciphertext", () => {
    const [v, iv, tag, ct] = encrypt("hello", key).split(".");
    const flipped = Buffer.from(ct, "base64url");
    flipped[0] ^= 1;
    expect(() => decrypt([v, iv, tag, flipped.toString("base64url")].join("."), key)).toThrow();
  });

  it("rejects the wrong key", () => {
    expect(() => decrypt(encrypt("hello", key), randomBytes(32).toString("base64"))).toThrow();
  });

  it("rejects a key of the wrong length", () => {
    expect(() => encrypt("x", randomBytes(16).toString("base64"))).toThrow(/32 bytes/);
  });

  it("key rotation: reads tokens written with the previous key", () => {
    const oldKey = randomBytes(32).toString("base64");
    const newKey = randomBytes(32).toString("base64");
    const written = encrypt("refresh-token", oldKey);
    process.env.TOKEN_ENC_KEY = newKey;
    expect(decrypt(written, undefined, oldKey)).toBe("refresh-token");
    expect(() => decrypt(written, undefined, undefined)).toThrow();
    delete process.env.TOKEN_ENC_KEY;
  });
});
