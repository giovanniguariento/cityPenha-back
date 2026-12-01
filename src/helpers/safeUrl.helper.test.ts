import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  UnsafeUrlError,
  assertSafeExternalUrl,
  isAllowedProfilePhotoUrl,
  isSafeExternalUrl,
  isWordpressMediaUrl,
} from './safeUrl.helper';

const ENV_KEYS = ['NODE_ENV', 'EXTERNAL_FETCH_ALLOWED_HOSTS', 'ENV_API_WORDPRESS'] as const;

const PRIVATE_IP_MESSAGE = 'Private or reserved IP addresses are not allowed';
const HOSTNAME_MESSAGE = 'Hostname is not allowed';

function expectBlocked(url: string, message?: string) {
  let thrown: unknown;
  try {
    assertSafeExternalUrl(url);
  } catch (e) {
    thrown = e;
  }
  expect(thrown, `${url} must be rejected`).toBeInstanceOf(UnsafeUrlError);
  if (message) expect((thrown as UnsafeUrlError).message).toBe(message);
  expect(isSafeExternalUrl(url)).toBe(false);
}

describe('safeUrl.helper (H1) — env isolation', () => {
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    delete process.env.EXTERNAL_FETCH_ALLOWED_HOSTS;
    delete process.env.ENV_API_WORDPRESS;
    process.env.NODE_ENV = 'test';
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  describe('assertSafeExternalUrl — protocol and parsing', () => {
    it('returns the parsed URL for a public https URL', () => {
      const url = assertSafeExternalUrl('https://www.gravatar.com/avatar/abc?s=200');
      expect(url).toBeInstanceOf(URL);
      expect(url.hostname).toBe('www.gravatar.com');
      expect(url.pathname).toBe('/avatar/abc');
    });

    it('accepts a public http URL outside production', () => {
      expect(assertSafeExternalUrl('http://example.com/a.png').protocol).toBe('http:');
    });

    it('rejects unparseable input with "Invalid URL"', () => {
      expectBlocked('not a url', 'Invalid URL');
      expectBlocked('', 'Invalid URL');
      expectBlocked('//example.com/x', 'Invalid URL');
    });

    it.each([
      'ftp://example.com/file',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'gopher://example.com/',
    ])('rejects non-http(s) scheme %s', (url) => {
      expectBlocked(url, 'Only http/https URLs are allowed');
    });

    it('rejects http: when NODE_ENV=production but still accepts https:', () => {
      process.env.NODE_ENV = 'production';
      expectBlocked('http://example.com/a.png', 'Only https URLs are allowed in production');
      expect(assertSafeExternalUrl('https://example.com/a.png').hostname).toBe('example.com');
    });
  });

  describe('assertSafeExternalUrl — blocked hostnames', () => {
    it.each([
      'http://localhost/',
      'http://LOCALHOST:3000/admin',
      'https://localhost.localdomain/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata/',
      'http://db.internal/',
      'http://printer.local/',
      'http://app.localhost/',
    ])('rejects %s', (url) => {
      expectBlocked(url, HOSTNAME_MESSAGE);
    });
  });

  describe('assertSafeExternalUrl — private / reserved IPv4', () => {
    it.each([
      ['loopback', 'http://127.0.0.1/'],
      ['loopback range', 'http://127.255.255.254/'],
      ['this-network', 'http://0.0.0.0/'],
      ['10/8 low', 'http://10.0.0.1/'],
      ['10/8 high', 'http://10.255.255.255/'],
      ['172.16/12 low edge', 'http://172.16.0.0/'],
      ['172.16/12 high edge', 'http://172.31.255.255/'],
      ['192.168/16', 'http://192.168.1.10/'],
      ['link-local metadata', 'http://169.254.169.254/latest/meta-data/'],
      ['CGNAT low', 'http://100.64.0.1/'],
      ['CGNAT high', 'http://100.127.255.255/'],
      ['multicast', 'http://224.0.0.1/'],
      ['reserved/broadcast', 'http://255.255.255.255/'],
      ['decimal-encoded loopback (URL normalizes to 127.0.0.1)', 'http://2130706433/'],
      ['hex-encoded loopback (URL normalizes to 127.0.0.1)', 'http://0x7f.1/'],
      ['short-form loopback (URL normalizes to 127.0.0.1)', 'http://127.1/'],
    ])('rejects %s (%s)', (_label, url) => {
      expectBlocked(url, PRIVATE_IP_MESSAGE);
    });

    it.each([
      'https://8.8.8.8/',
      'https://172.15.255.255/', // just below 172.16/12
      'https://172.32.0.1/', // just above 172.16/12
      'https://100.63.255.255/', // just below CGNAT
      'https://100.128.0.1/', // just above CGNAT
      'https://169.253.1.1/',
    ])('accepts public IPv4 %s', (url) => {
      expect(assertSafeExternalUrl(url).protocol).toBe('https:');
    });
  });

  describe('assertSafeExternalUrl — private / reserved IPv6', () => {
    it.each([
      ['loopback', 'http://[::1]/'],
      ['unspecified', 'http://[::]/'],
      ['unique-local fd00::/8', 'http://[fd00::1]/'],
      ['unique-local fc00::/8', 'http://[fc00::1]/'],
      ['link-local fe80::/10', 'http://[fe80::1]/'],
      ['link-local febf::', 'http://[febf::1]/'],
    ])('rejects %s', (_label, url) => {
      expectBlocked(url, PRIVATE_IP_MESSAGE);
    });

    it('accepts a public IPv6 literal', () => {
      expect(assertSafeExternalUrl('https://[2606:4700:4700::1111]/').protocol).toBe('https:');
    });

    // R1 — Node normalizes `[::ffff:127.0.0.1]` to hostname `[::ffff:7f00:1]` (hex groups),
    // but `isBlockedIpv6` only matches the dotted-quad form, so these currently PASS the guard.
    describe('IPv4-mapped IPv6 must be treated as the embedded IPv4', () => {
      it.each([
        ['loopback, dotted input', 'http://[::ffff:127.0.0.1]/'],
        ['loopback, hex input', 'http://[::ffff:7f00:1]/'],
        ['loopback, expanded input', 'http://[0:0:0:0:0:ffff:127.0.0.1]/'],
        ['cloud metadata 169.254.169.254', 'http://[::ffff:a9fe:a9fe]/latest/meta-data/'],
        ['cloud metadata, dotted input', 'http://[::ffff:169.254.169.254]/'],
        ['10.0.0.1', 'http://[::ffff:a00:1]/'],
        ['192.168.1.1', 'http://[::ffff:c0a8:101]/'],
        ['172.16.0.1', 'http://[::ffff:ac10:1]/'],
      ])('rejects %s', (_label, url) => {
        expectBlocked(url);
      });

      it('still accepts an IPv4-mapped *public* address (8.8.8.8)', () => {
        expect(assertSafeExternalUrl('https://[::ffff:808:808]/').protocol).toBe('https:');
      });
    });
  });

  describe('defects found while writing H1 (not in the R1–R8 list)', () => {
    // A trailing dot is a valid FQDN and resolves to the same host, but bypasses the exact-match
    // BLOCKED_HOSTNAMES set and the `.internal` suffix check.
    it.each([
      'http://localhost./',
      'http://metadata.google.internal./computeMetadata/v1/',
      'http://db.internal./',
    ])('rejects trailing-dot hostname %s', (url) => {
      expectBlocked(url);
    });

    // isBlockedIpv6 runs on *every* hostname and uses startsWith('fc'|'fd'|'fe8'..'feb') without
    // checking that the host is an IPv6 literal, so legitimate domains are rejected.
    it.each([
      'https://fcbarcelona.com/logo.png',
      'https://fdic.gov/',
      'https://feb.example.org/',
      'https://fe80.example.com/',
    ])('does not reject public domain %s as a private IPv6 address', (url) => {
      expect(assertSafeExternalUrl(url).protocol).toBe('https:');
    });
  });

  describe('assertSafeExternalUrl — EXTERNAL_FETCH_ALLOWED_HOSTS', () => {
    it('does not restrict hosts when the variable is unset, empty or whitespace', () => {
      expect(isSafeExternalUrl('https://anything.example.com/')).toBe(true);
      process.env.EXTERNAL_FETCH_ALLOWED_HOSTS = '';
      expect(isSafeExternalUrl('https://anything.example.com/')).toBe(true);
      process.env.EXTERNAL_FETCH_ALLOWED_HOSTS = '   ';
      expect(isSafeExternalUrl('https://anything.example.com/')).toBe(true);
    });

    it('allows exact hosts and their subdomains (case/space-insensitive CSV)', () => {
      process.env.EXTERNAL_FETCH_ALLOWED_HOSTS = ' Gravatar.com , lh3.googleusercontent.com ';
      expect(assertSafeExternalUrl('https://gravatar.com/avatar/x').hostname).toBe('gravatar.com');
      expect(assertSafeExternalUrl('https://secure.gravatar.com/avatar/x').hostname).toBe(
        'secure.gravatar.com'
      );
      expect(assertSafeExternalUrl('https://lh3.googleusercontent.com/a').hostname).toBe(
        'lh3.googleusercontent.com'
      );
    });

    it.each([
      'https://example.com/',
      'https://evilgravatar.com/', // suffix without dot boundary
      'https://gravatar.com.evil.com/', // allowlisted name as a prefix label
      'https://evil.com/gravatar.com',
      'https://gravatar.com@evil.com/', // userinfo confusion: real host is evil.com
    ])('rejects %s with the allowlist message', (url) => {
      process.env.EXTERNAL_FETCH_ALLOWED_HOSTS = 'gravatar.com,lh3.googleusercontent.com';
      expectBlocked(url, 'Hostname is not in the allowlist');
    });

    it('never lets the allowlist override the private-IP / blocked-host checks', () => {
      process.env.EXTERNAL_FETCH_ALLOWED_HOSTS = '127.0.0.1,localhost,169.254.169.254';
      expectBlocked('http://127.0.0.1/', PRIVATE_IP_MESSAGE);
      expectBlocked('http://169.254.169.254/', PRIVATE_IP_MESSAGE);
      expectBlocked('http://localhost/', HOSTNAME_MESSAGE);
    });
  });

  describe('isSafeExternalUrl', () => {
    it('returns true for safe and false (never throws) for unsafe or invalid input', () => {
      expect(isSafeExternalUrl('https://example.com/x')).toBe(true);
      expect(isSafeExternalUrl('http://127.0.0.1/')).toBe(false);
      expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false);
      expect(isSafeExternalUrl('::::')).toBe(false);
    });
  });

  describe('isWordpressMediaUrl — host confusion', () => {
    beforeEach(() => {
      process.env.ENV_API_WORDPRESS = 'https://wp.example.com/wp-json/wp/v2';
    });

    it.each([
      'https://wp.example.com/wp-content/uploads/2026/11/a.jpg',
      'http://wp.example.com/wp-content/uploads/a.jpg',
      'https://WP.EXAMPLE.COM/wp-content/uploads/a.jpg',
    ])('accepts media on the configured WordPress host: %s', (url) => {
      expect(isWordpressMediaUrl(url)).toBe(true);
    });

    it.each([
      ['look-alike suffix host', 'https://wp.example.com.evil/wp-content/uploads/a.jpg'],
      ['look-alike prefix host', 'https://evilwp.example.com/wp-content/uploads/a.jpg'],
      ['unrelated host', 'https://evil.com/wp-content/uploads/a.jpg'],
      ['subdomain of the WP host', 'https://cdn.wp.example.com/wp-content/uploads/a.jpg'],
      ['userinfo confusion', 'https://wp.example.com@evil.com/wp-content/uploads/a.jpg'],
      ['WP host only in query string', 'https://evil.com/?u=wp.example.com/wp-content/'],
      ['WP host only in path', 'https://evil.com/wp.example.com/wp-content/a.jpg'],
      ['right host, not under /wp-content/', 'https://wp.example.com/wp-admin/install.php'],
      ['/wp-content only in the query string', 'https://wp.example.com/redirect?to=/wp-content/'],
      ['ftp scheme', 'ftp://wp.example.com/wp-content/a.jpg'],
      ['javascript scheme', 'javascript://wp.example.com/wp-content/%0Aalert(1)'],
      ['not a URL', 'wp.example.com/wp-content/a.jpg'],
    ])('rejects %s', (_label, url) => {
      expect(isWordpressMediaUrl(url)).toBe(false);
    });

    it('returns false when ENV_API_WORDPRESS is unset or invalid', () => {
      delete process.env.ENV_API_WORDPRESS;
      expect(isWordpressMediaUrl('https://wp.example.com/wp-content/a.jpg')).toBe(false);
      process.env.ENV_API_WORDPRESS = 'not a url';
      expect(isWordpressMediaUrl('https://wp.example.com/wp-content/a.jpg')).toBe(false);
    });

    it('treats localhost and 127.0.0.1 as the same local WordPress site', () => {
      process.env.ENV_API_WORDPRESS = 'http://localhost/wp-json/wp/v2';
      expect(isWordpressMediaUrl('http://localhost/wp-content/uploads/a.jpg')).toBe(true);
      expect(isWordpressMediaUrl('http://127.0.0.1/wp-content/uploads/a.jpg')).toBe(true);
      expect(isWordpressMediaUrl('http://127.0.0.2/wp-content/uploads/a.jpg')).toBe(false);
    });
  });

  describe('isAllowedProfilePhotoUrl', () => {
    it('allows safe external URLs and local WP media, never opening general SSRF', () => {
      process.env.ENV_API_WORDPRESS = 'http://localhost/wp-json/wp/v2';
      expect(isAllowedProfilePhotoUrl('https://www.gravatar.com/avatar/x')).toBe(true);
      expect(isAllowedProfilePhotoUrl('http://localhost/wp-content/uploads/a.jpg')).toBe(true);

      expect(isAllowedProfilePhotoUrl('http://localhost/wp-admin/')).toBe(false);
      expect(isAllowedProfilePhotoUrl('http://169.254.169.254/latest/meta-data/')).toBe(false);
      expect(isAllowedProfilePhotoUrl('http://[::1]/wp-content/a.jpg')).toBe(false);
      expect(isAllowedProfilePhotoUrl('javascript:alert(1)')).toBe(false);
    });
  });
});
