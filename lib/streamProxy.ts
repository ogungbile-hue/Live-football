import crypto from 'crypto';
import { StreamType } from './types';

const SECRET_KEY = process.env.STREAM_SECRET || 'default_stream_hmac_secret_key_123_abc';
const DEFAULT_PROXY_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours

export interface SignedProxyPayload {
  /** Target URL (or manifest URL when originScoped is true) */
  u: string;
  /** Optional safe upstream headers (Referer, User-Agent, Origin) */
  h?: Record<string, string>;
  /** When true, allows fetching any path on the exact same origin via &target= */
  o?: 1;
}

/**
 * Unescape JSON-escaped slashes (e.g. "https:\/\/host\/path") and trim whitespace.
 * Returns null if the resulting URL is not a valid http(s) URL.
 */
export function sanitizeStreamUrl(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const cleaned = rawUrl.replace(/\\\//g, '/').trim();
  if (!cleaned) return null;
  if (!/^https?:\/\//i.test(cleaned)) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Sanitize ClearKey DRM hex ID/key strings (remove hyphens, lowercase, trim).
 */
export function sanitizeClearKeyDrm(
  kid?: string | null,
  key?: string | null
): { kid: string; key: string } | undefined {
  if (!kid || !key) return undefined;
  const cleanKid = kid.replace(/[^a-fA-F0-9]/g, '').toLowerCase();
  const cleanKey = key.replace(/[^a-fA-F0-9]/g, '').toLowerCase();
  if (cleanKid.length < 16 || cleanKey.length < 16) return undefined;
  return { kid: cleanKid, key: cleanKey };
}

/**
 * Detect whether a URL is a known static placeholder / ad-wrapper bumper stream.
 */
export function isPlaceholderStreamUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return (
    lower.includes('playztv.pages.dev/sss/') ||
    lower.includes('genoads.com') ||
    lower.includes('genoads.')
  );
}

/**
 * Detect stream format from URL structure (before any network probe).
 */
export function detectStreamTypeFromUrl(url: string): StreamType {
  if (!url) return 'iframe';
  const lower = url.toLowerCase();

  // Check query string and path
  let pathname = '';
  try {
    pathname = new URL(url, 'http://localhost').pathname.toLowerCase();
  } catch {
    pathname = lower;
  }

  if (pathname.endsWith('.mpd') || lower.includes('.mpd?') || lower.includes('/dash/') || lower.includes('cenc.mpd')) {
    return 'dash';
  }
  if (
    pathname.endsWith('.m3u8') ||
    lower.includes('.m3u8') ||
    pathname.includes('/hls/') ||
    pathname.includes('load-playlist') ||
    pathname.endsWith('/playlist') ||
    pathname.endsWith('/caxi')
  ) {
    return 'hls';
  }
  if (pathname.endsWith('.flv') || lower.includes('.flv?') || pathname.endsWith('.ts') || lower.includes('.ts?')) {
    return 'flv';
  }
  if (pathname.endsWith('.mp4') || lower.includes('.mp4?')) {
    return 'mp4';
  }
  return 'iframe';
}

/**
 * Prevent SSRF by blocking loopback, link-local, and RFC1918 private addresses.
 */
export function isSafeUpstreamUrl(targetUrl: string): boolean {
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return false;

    if (
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '::' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.startsWith('fe80:') ||
      host.startsWith('fc') ||
      host.startsWith('fd')
    ) {
      return false;
    }

    // Check IPv4 private / loopback / link-local / CGNAT ranges
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
      const [a, b] = [parseInt(ipv4[1], 10), parseInt(ipv4[2], 10)];
      if (a === 0 || a === 10 || a === 127) return false;
      if (a === 169 && b === 254) return false;
      if (a === 172 && b >= 16 && b <= 31) return false;
      if (a === 192 && b === 168) return false;
      if (a === 100 && b >= 64 && b <= 127) return false;
    }

    return true;
  } catch {
    return false;
  }
}

function signPayload(encodedPayload: string, expires: number): string {
  return crypto
    .createHmac('sha256', SECRET_KEY)
    .update(`${encodedPayload}:${expires}`)
    .digest('hex');
}

function filterAllowedHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers) return undefined;
  const safe: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if ((lower === 'referer' || lower === 'user-agent' || lower === 'origin') && typeof v === 'string' && v.trim()) {
      safe[k] = v.trim();
    }
  }
  return Object.keys(safe).length > 0 ? safe : undefined;
}

/**
 * Create an HMAC-signed proxy URL for a single target stream/segment URL.
 */
export function createSignedProxyUrl(
  targetUrl: string,
  headers?: Record<string, string>,
  ttlMs: number = DEFAULT_PROXY_TTL_MS
): string {
  const payload: SignedProxyPayload = { u: targetUrl };
  const safeHeaders = filterAllowedHeaders(headers);
  if (safeHeaders) payload.h = safeHeaders;

  const encoded = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const expires = Date.now() + ttlMs;
  const sig = signPayload(encoded, expires);
  return `/api/stream-proxy?p=${encoded}&expires=${expires}&sig=${sig}`;
}

/**
 * Create an origin-scoped signed proxy base URL for DASH manifests & segments on the same host.
 * Clients append `&target=<encodeURIComponent(segmentUrl)>` when requesting resources on that origin.
 */
export function createOriginScopedProxyBase(
  manifestUrl: string,
  headers?: Record<string, string>,
  ttlMs: number = DEFAULT_PROXY_TTL_MS
): string {
  const payload: SignedProxyPayload = { u: manifestUrl, o: 1 };
  const safeHeaders = filterAllowedHeaders(headers);
  if (safeHeaders) payload.h = safeHeaders;

  const encoded = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const expires = Date.now() + ttlMs;
  const sig = signPayload(encoded, expires);
  return `/api/stream-proxy?p=${encoded}&expires=${expires}&sig=${sig}`;
}

/**
 * Verify a signed proxy request and return the resolved upstream URL & safe headers.
 */
export function verifySignedProxyRequest(
  p: string | null,
  expires: string | null,
  sig: string | null,
  targetOverride?: string | null
): { ok: true; url: string; headers?: Record<string, string> } | { ok: false; status: number; error: string } {
  if (!p || !expires || !sig) {
    return { ok: false, status: 403, error: 'Missing proxy signature parameters' };
  }

  const expiresTs = parseInt(expires, 10);
  if (isNaN(expiresTs) || expiresTs < Date.now()) {
    return { ok: false, status: 403, error: 'Stream proxy link expired' };
  }

  const expectedSig = signPayload(p, expiresTs);
  const sigBuf = Buffer.from(sig, 'utf-8');
  const expBuf = Buffer.from(expectedSig, 'utf-8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { ok: false, status: 403, error: 'Invalid proxy signature' };
  }

  let payload: SignedProxyPayload;
  try {
    payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf-8'));
  } catch {
    return { ok: false, status: 400, error: 'Invalid proxy payload' };
  }

  if (!payload || typeof payload.u !== 'string' || !isSafeUpstreamUrl(payload.u)) {
    return { ok: false, status: 400, error: 'Disallowed upstream URL' };
  }

  let finalUrl = payload.u;

  if (targetOverride && payload.o === 1) {
    try {
      const baseOrigin = new URL(payload.u).origin;
      const resolved = new URL(targetOverride, payload.u);
      if (resolved.origin !== baseOrigin) {
        return { ok: false, status: 403, error: 'Target origin mismatch' };
      }
      finalUrl = resolved.toString();
    } catch {
      return { ok: false, status: 400, error: 'Invalid target override URL' };
    }
  }

  if (!isSafeUpstreamUrl(finalUrl)) {
    return { ok: false, status: 400, error: 'Disallowed resolved URL' };
  }

  return {
    ok: true,
    url: finalUrl,
    headers: filterAllowedHeaders(payload.h),
  };
}

/**
 * Rewrite all relative and absolute URLs inside an HLS (.m3u8) playlist to signed `/api/stream-proxy` URLs.
 */
export function rewriteHlsPlaylist(
  playlist: string,
  baseUrl: string,
  headers?: Record<string, string>,
  ttlMs: number = DEFAULT_PROXY_TTL_MS
): string {
  const resolveAndSign = (uri: string): string => {
    const trimmed = uri.trim();
    if (!trimmed || trimmed.startsWith('data:')) return uri;
    try {
      const absolute = new URL(trimmed, baseUrl).toString();
      if (!isSafeUpstreamUrl(absolute)) return uri;
      return createSignedProxyUrl(absolute, headers, ttlMs);
    } catch {
      return uri;
    }
  };

  return playlist
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;

      if (trimmed.startsWith('#')) {
        // Rewrite URI="..." attributes in tags like #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF
        if (trimmed.includes('URI="')) {
          return line.replace(/URI="([^"]+)"/g, (_match, uri) => `URI="${resolveAndSign(uri)}"`);
        }
        return line;
      }

      return resolveAndSign(trimmed);
    })
    .join('\n');
}
