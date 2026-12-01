/**
 * Validates that a URL is safe to fetch server-side (SSRF mitigation).
 * - Only http/https
 * - Blocks localhost, private, link-local, and cloud metadata IPs
 * - Optional hostname allowlist via EXTERNAL_FETCH_ALLOWED_HOSTS (CSV)
 */

import { isIP } from 'node:net';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
]);

function parseAllowlist(): string[] | null {
  const raw = process.env.EXTERNAL_FETCH_ALLOWED_HOSTS?.trim();
  if (!raw) return null;
  return raw
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!;
}

function isPrivateOrReservedIpv4(hostname: string): boolean {
  const n = ipv4ToInt(hostname);
  if (n === null) return false;

  // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12,
  // 192.168.0.0/16, 100.64.0.0/10 (CGNAT), 192.0.0.0/24, 192.0.2.0/24,
  // 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/4, 240.0.0.0/4
  const ranges: Array<[number, number]> = [
    [ipv4ToInt('0.0.0.0')!, ipv4ToInt('0.255.255.255')!],
    [ipv4ToInt('10.0.0.0')!, ipv4ToInt('10.255.255.255')!],
    [ipv4ToInt('100.64.0.0')!, ipv4ToInt('100.127.255.255')!],
    [ipv4ToInt('127.0.0.0')!, ipv4ToInt('127.255.255.255')!],
    [ipv4ToInt('169.254.0.0')!, ipv4ToInt('169.254.255.255')!],
    [ipv4ToInt('172.16.0.0')!, ipv4ToInt('172.31.255.255')!],
    [ipv4ToInt('192.0.0.0')!, ipv4ToInt('192.0.0.255')!],
    [ipv4ToInt('192.0.2.0')!, ipv4ToInt('192.0.2.255')!],
    [ipv4ToInt('192.168.0.0')!, ipv4ToInt('192.168.255.255')!],
    [ipv4ToInt('198.51.100.0')!, ipv4ToInt('198.51.100.255')!],
    [ipv4ToInt('203.0.113.0')!, ipv4ToInt('203.0.113.255')!],
    [ipv4ToInt('224.0.0.0')!, ipv4ToInt('255.255.255.255')!],
  ];

  return ranges.some(([start, end]) => n >= start && n <= end);
}

function hexPairToIpv4(hi: string, lo: string): string {
  const high = parseInt(hi, 16);
  const low = parseInt(lo, 16);
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

/**
 * Only call with an actual IPv6 literal (see `isIpv6Literal`) — never with a regular
 * domain name, otherwise labels like `fcbarcelona.com` would match the prefix checks.
 */
function isBlockedIpv6(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === '::1' || h === '::') return true;

  // Unique local fc00::/7 and link-local fe80::/10 (compare the first 16-bit group).
  const firstGroup = h.split(':')[0] ?? '';
  if (firstGroup) {
    const first = parseInt(firstGroup, 16);
    if (!Number.isNaN(first)) {
      if ((first & 0xfe00) === 0xfc00) return true;
      if ((first & 0xffc0) === 0xfe80) return true;
    }
  }

  // IPv4-mapped, dotted-quad form: ::ffff:127.0.0.1
  const dotted = h.match(/^[0:]*:ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted?.[1] && isPrivateOrReservedIpv4(dotted[1])) return true;

  // IPv4-mapped, hex form as normalized by WHATWG URL: ::ffff:7f00:1
  const mappedHex = h.match(/^[0:]*:ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex?.[1] && mappedHex[2]) {
    if (isPrivateOrReservedIpv4(hexPairToIpv4(mappedHex[1], mappedHex[2]))) return true;
  }

  // Deprecated IPv4-compatible form (::7f00:1) also embeds an IPv4 address.
  const compat = h.match(/^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (compat?.[1] && compat[2]) {
    if (isPrivateOrReservedIpv4(hexPairToIpv4(compat[1], compat[2]))) return true;
  }

  return false;
}

function isIpv6Literal(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, '');
  return bare.includes(':') && isIP(bare) === 6;
}

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

/**
 * Returns a parsed URL if safe to fetch; throws UnsafeUrlError otherwise.
 */
export function assertSafeExternalUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError('Invalid URL');
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new UnsafeUrlError('Only http/https URLs are allowed');
  }

  // Prefer https for external fetches in production
  if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') {
    throw new UnsafeUrlError('Only https URLs are allowed in production');
  }

  const hostname = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname)) {
    throw new UnsafeUrlError('Hostname is not allowed');
  }

  if (hostname.endsWith('.local') || hostname.endsWith('.internal') || hostname.endsWith('.localhost')) {
    throw new UnsafeUrlError('Hostname is not allowed');
  }

  if (isPrivateOrReservedIpv4(hostname) || (isIpv6Literal(hostname) && isBlockedIpv6(hostname))) {
    throw new UnsafeUrlError('Private or reserved IP addresses are not allowed');
  }

  const allowlist = parseAllowlist();
  if (allowlist && allowlist.length > 0) {
    const allowed = allowlist.some(
      (host) => hostname === host || hostname.endsWith(`.${host}`)
    );
    if (!allowed) {
      throw new UnsafeUrlError('Hostname is not in the allowlist');
    }
  }

  return url;
}

export function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    assertSafeExternalUrl(rawUrl);
    return true;
  } catch {
    return false;
  }
}

/**
 * Hostnames of our WordPress site (from ENV_API_WORDPRESS).
 * Treats localhost ↔ 127.0.0.1 as the same local site.
 */
function wordpressSiteHostnames(): Set<string> {
  const hosts = new Set<string>();
  const raw = process.env.ENV_API_WORDPRESS?.trim();
  if (!raw) return hosts;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    if (!host) return hosts;
    hosts.add(host);
    if (host === 'localhost' || host === '127.0.0.1') {
      hosts.add('localhost');
      hosts.add('127.0.0.1');
    }
  } catch {
    // ignore invalid ENV_API_WORDPRESS
  }
  return hosts;
}

/**
 * True when the URL points at our WordPress media library (or any path on the
 * configured WP host). Used so local/dev avatars like
 * `http://localhost/wp-content/uploads/...` can be stored without opening SSRF.
 */
export function isWordpressMediaUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const hostname = url.hostname.toLowerCase();
    if (!wordpressSiteHostnames().has(hostname)) return false;
    return url.pathname.includes('/wp-content/');
  } catch {
    return false;
  }
}

/**
 * True if the URL may be stored as a profile photo: safe external URLs
 * (Gravatar, Google, …) or our own WordPress media URLs.
 */
export function isAllowedProfilePhotoUrl(rawUrl: string): boolean {
  return isSafeExternalUrl(rawUrl) || isWordpressMediaUrl(rawUrl);
}
