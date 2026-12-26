import { NextRequest } from 'next/server';
import { verifySignedProxyRequest, rewriteHlsPlaylist, isSafeUpstreamUrl } from '@/lib/streamProxy';
import logger from '@/lib/logger';

export const dynamic = 'force-dynamic';

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Origin, Accept, Content-Type',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type, Accept-Ranges',
};

export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
}

export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const verified = verifySignedProxyRequest(
    searchParams.get('p'),
    searchParams.get('expires'),
    searchParams.get('sig'),
    searchParams.get('target')
  );

  if (!verified.ok) {
    return new Response(JSON.stringify({ error: verified.error }), {
      status: verified.status,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }

  const upstreamHeaders = new Headers();
  upstreamHeaders.set('User-Agent', verified.headers?.['User-Agent'] || DEFAULT_UA);
  upstreamHeaders.set('Accept', '*/*');

  if (verified.headers?.['Referer']) {
    upstreamHeaders.set('Referer', verified.headers['Referer']);
  }
  if (verified.headers?.['Origin']) {
    upstreamHeaders.set('Origin', verified.headers['Origin']);
  }

  const rangeHeader = request.headers.get('range');
  if (rangeHeader) {
    upstreamHeaders.set('Range', rangeHeader);
  }

  try {
    const upstreamRes = await fetch(verified.url, {
      method: 'GET',
      headers: upstreamHeaders,
      redirect: 'follow',
      cache: 'no-store',
      signal: AbortSignal.timeout(12000),
    });

    const finalUrl = upstreamRes.url || verified.url;
    if (!isSafeUpstreamUrl(finalUrl)) {
      upstreamRes.body?.cancel().catch(() => {});
      return new Response(JSON.stringify({ error: 'Disallowed redirect target' }), {
        status: 403,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    if (!upstreamRes.ok && upstreamRes.status !== 206) {
      upstreamRes.body?.cancel().catch(() => {});
      return new Response(JSON.stringify({ error: `Upstream returned HTTP ${upstreamRes.status}` }), {
        status: upstreamRes.status === 403 || upstreamRes.status === 404 ? upstreamRes.status : 502,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    }

    const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
    let pathname = '';
    try {
      pathname = new URL(finalUrl).pathname.toLowerCase();
    } catch {}

    const looksLikeHls =
      contentType.includes('mpegurl') ||
      contentType.includes('m3u') ||
      pathname.endsWith('.m3u8') ||
      pathname.includes('load-playlist');

    if (looksLikeHls) {
      const text = await upstreamRes.text();
      if (text.includes('#EXTM3U')) {
        const rewritten = rewriteHlsPlaylist(text, finalUrl, verified.headers);
        return new Response(rewritten, {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
            'Cache-Control': 'no-store, max-age=0',
          },
        });
      }

      // Some endpoints have .m3u8 in path but return HTML error page
      return new Response(JSON.stringify({ error: 'Upstream did not return a valid HLS playlist' }), {
        status: 502,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    }

    // Stream binary segments (.ts, .m4s, .mp4, .flv, .key) or DASH manifests directly
    const responseHeaders = new Headers(CORS_HEADERS);
    responseHeaders.set('Content-Type', upstreamRes.headers.get('content-type') || 'application/octet-stream');
    responseHeaders.set('Cache-Control', 'no-store');

    const contentLength = upstreamRes.headers.get('content-length');
    if (contentLength) responseHeaders.set('Content-Length', contentLength);
    const contentRange = upstreamRes.headers.get('content-range');
    if (contentRange) responseHeaders.set('Content-Range', contentRange);
    const acceptRanges = upstreamRes.headers.get('accept-ranges');
    if (acceptRanges) responseHeaders.set('Accept-Ranges', acceptRanges);

    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      headers: responseHeaders,
    });
  } catch (err: any) {
    logger.warn('Stream proxy upstream fetch failed', { url: verified.url, error: err?.message });
    return new Response(JSON.stringify({ error: 'Upstream stream fetch failed' }), {
      status: 502,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }
}
