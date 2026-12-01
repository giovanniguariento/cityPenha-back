import { afterEach, describe, expect, it } from 'vitest';
import {
  decryptWordpressPassword,
  encryptWordpressPassword,
  generateWordpressPassword,
  tryDecryptWordpressPassword,
} from './wordpressCredentials.helper';

const KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('wordpressCredentials.helper', () => {
  afterEach(() => {
    process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY = KEY;
  });

  it('round-trips encrypt/decrypt', () => {
    process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY = KEY;
    const plain = 's3cret-password!';
    const enc = encryptWordpressPassword(plain);
    expect(enc.split(':')).toHaveLength(3);
    expect(decryptWordpressPassword(enc)).toBe(plain);
  });

  it('generates a non-empty password', () => {
    expect(generateWordpressPassword().length).toBeGreaterThan(8);
  });

  it('tryDecrypt returns null for invalid payload', () => {
    process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY = KEY;
    expect(tryDecryptWordpressPassword('not:valid')).toBeNull();
    expect(tryDecryptWordpressPassword(null)).toBeNull();
  });

  it('throws when encryption key is missing', () => {
    delete process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY;
    expect(() => encryptWordpressPassword('x')).toThrow(/WORDPRESS_CREDENTIALS_ENCRYPTION_KEY/);
  });

  describe('tamper & wrong-key resilience (L6)', () => {
    const OTHER_KEY = 'f'.repeat(64);

    /** Payload layout: base64(iv) : base64(authTag) : base64(ciphertext). */
    function splitPayload(enc: string): { iv: Buffer; tag: Buffer; data: Buffer } {
      const [iv, tag, data] = enc.split(':');
      return {
        iv: Buffer.from(iv!, 'base64'),
        tag: Buffer.from(tag!, 'base64'),
        data: Buffer.from(data!, 'base64'),
      };
    }

    function joinPayload(parts: { iv: Buffer; tag: Buffer; data: Buffer }): string {
      return [parts.iv, parts.tag, parts.data].map((b) => b.toString('base64')).join(':');
    }

    /** Flips every bit of the byte at `index`, guaranteeing a different value. */
    function flipByte(buf: Buffer, index: number): Buffer {
      const copy = Buffer.from(buf);
      copy[index] ^= 0xff;
      return copy;
    }

    it('sanity: the untouched payload decrypts (so the failures below are caused by the tampering)', () => {
      const enc = encryptWordpressPassword('tamper-me');
      expect(decryptWordpressPassword(enc)).toBe('tamper-me');
      expect(tryDecryptWordpressPassword(enc)).toBe('tamper-me');
    });

    it('a flipped byte in the AES-GCM auth tag → tryDecrypt returns null and decrypt throws', () => {
      const enc = encryptWordpressPassword('tamper-me');
      const parts = splitPayload(enc);
      expect(parts.tag).toHaveLength(16);

      // Every tag position must be verified, not just the first byte.
      for (const index of [0, 7, 15]) {
        const tampered = joinPayload({ ...parts, tag: flipByte(parts.tag, index) });
        expect(tampered, `tag byte ${index}`).not.toBe(enc);
        expect(tryDecryptWordpressPassword(tampered), `tag byte ${index}`).toBeNull();
        expect(() => decryptWordpressPassword(tampered), `tag byte ${index}`).toThrow();
      }
    });

    it('a flipped ciphertext byte or IV byte is also rejected (integrity covers the whole payload)', () => {
      const enc = encryptWordpressPassword('tamper-me');
      const parts = splitPayload(enc);

      const badData = joinPayload({ ...parts, data: flipByte(parts.data, 0) });
      expect(tryDecryptWordpressPassword(badData)).toBeNull();
      expect(() => decryptWordpressPassword(badData)).toThrow();

      const badIv = joinPayload({ ...parts, iv: flipByte(parts.iv, 0) });
      expect(tryDecryptWordpressPassword(badIv)).toBeNull();
      expect(() => decryptWordpressPassword(badIv)).toThrow();
    });

    // The decipher pins the GCM tag to 16 bytes: Node would otherwise accept a truncated tag (4/8/12 bytes),
    // letting an attacker who can rewrite the stored column forge a ciphertext with far fewer guesses.
    it('a truncated auth tag is rejected instead of being accepted as a shorter MAC', () => {
      const enc = encryptWordpressPassword('tamper-me');
      const parts = splitPayload(enc);

      for (const length of [4, 8, 12]) {
        const truncated = joinPayload({ ...parts, tag: parts.tag.subarray(0, length) });
        expect(tryDecryptWordpressPassword(truncated), `${length}-byte tag`).toBeNull();
        expect(() => decryptWordpressPassword(truncated), `${length}-byte tag`).toThrow();
      }
    });

    it('decrypting a valid ciphertext with a different key → tryDecrypt returns null and decrypt throws', () => {
      process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY = KEY;
      const enc = encryptWordpressPassword('rotate-me');
      expect(decryptWordpressPassword(enc)).toBe('rotate-me');

      process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY = OTHER_KEY;
      expect(tryDecryptWordpressPassword(enc)).toBeNull();
      expect(() => decryptWordpressPassword(enc)).toThrow();

      // Back on the original key the very same payload is readable again (nothing was consumed).
      process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY = KEY;
      expect(decryptWordpressPassword(enc)).toBe('rotate-me');
    });

    it('a key supplied in base64 form is a different key from the hex one (wrong-key, not a crash)', () => {
      process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY = KEY;
      const enc = encryptWordpressPassword('format-check');

      // 32 random-looking bytes encoded as base64 — valid format, but not the key used above.
      process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
      expect(tryDecryptWordpressPassword(enc)).toBeNull();
      expect(() => decryptWordpressPassword(enc)).toThrow();
      // And the base64 key round-trips on its own.
      const own = encryptWordpressPassword('format-check');
      expect(decryptWordpressPassword(own)).toBe('format-check');
    });

    it('a wrong-length key is rejected on encrypt/decrypt with an explicit message', () => {
      process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY = KEY;
      const enc = encryptWordpressPassword('length-check');

      // 31 bytes (62 hex chars) matches neither the 64-hex nor the 32-byte base64 format.
      for (const badKey of ['ab'.repeat(31), 'short', Buffer.alloc(31, 1).toString('base64')]) {
        process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY = badKey;
        expect(() => encryptWordpressPassword('x'), badKey).toThrow(/32 bytes/);
        expect(() => decryptWordpressPassword(enc), badKey).toThrow(/32 bytes/);
      }
    });

    it('characterization: tryDecrypt also reports null (never throws) when the configured key is invalid', () => {
      process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY = KEY;
      const enc = encryptWordpressPassword('swallowed');

      process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY = 'short';
      // A misconfiguration is indistinguishable from "unreadable ciphertext" through tryDecrypt;
      // admin listings therefore degrade to credentialsStatus: 'missing' instead of a 5xx.
      expect(tryDecryptWordpressPassword(enc)).toBeNull();
    });
  });
});
