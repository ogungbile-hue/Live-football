import { describe, it, expect } from 'vitest';
import {
  sanitizeStreamUrl,
  sanitizeClearKeyDrm,
  detectStreamTypeFromUrl,
  isPlaceholderStreamUrl,
  isSafeUpstreamUrl,
  createSignedProxyUrl,
  createOriginScopedProxyBase,
  verifySignedProxyRequest,
  rewriteHlsPlaylist,
} from './streamProxy';

describe('Stream URL Sanitization & Detection', () => {
  it('unescapes JSON-escaped slashes and trims whitespace', () => {
    expect(
      sanitizeStreamUrl('  https:\\/\\/chatgpt.hereisman.net\\/playlist\\/63420\\/load-playlist-multi  ')
    ).toBe('https://chatgpt.hereisman.net/playlist/63420/load-playlist-multi');
  });

  it('rejects empty, relative, or non-http URLs', () => {
    expect(sanitizeStreamUrl('')).toBeNull();
    expect(sanitizeStreamUrl('   ')).toBeNull();
    expect(sanitizeStreamUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeStreamUrl('/relative/path.m3u8')).toBeNull();
  });

  it('sanitizes ClearKey DRM hex keys', () => {
    expect(
      sanitizeClearKeyDrm('3E8B3A1F-CCA4-AEA8-C6C4-8AF1491554D7', 'F6A36B2DBBEE45ACE655F21EEE8BFBC1')
    ).toEqual({
      kid: '3e8b3a1fcca4aea8c6c48af1491554d7',
      key: 'f6a36b2dbbee45ace655f21eee8bfbc1',
    });
    expect(sanitizeClearKeyDrm('', 'abc')).toBeUndefined();
  });

  it('detects stream types including extensionless HLS playlists and FLV/TS streams', () => {
    expect(detectStreamTypeFromUrl('https://cdn.example.com/live/cenc.mpd')).toBe('dash');
    expect(detectStreamTypeFromUrl('https://cdn.example.com/live/index.m3u8?token=abc')).toBe('hls');
    expect(detectStreamTypeFromUrl('https://chatgpt.hereisman.net/playlist/63433/load-playlist-multi?')).toBe('hls');
    expect(detectStreamTypeFromUrl('https://pl.playlist6.space/playlist/62986/foo/caxi')).toBe('hls');
    expect(detectStreamTypeFromUrl('https://live1080.nyxelledgepipeline.com/live/channel8.flv')).toBe('flv');
    expect(detectStreamTypeFromUrl('http://live-tv-albasha.site:2082/live/000/000/94.ts')).toBe('flv');
    expect(detectStreamTypeFromUrl('https://cdn.example.com/video.mp4')).toBe('mp4');
    expect(detectStreamTypeFromUrl('https://embed.example.com/player/123')).toBe('iframe');
  });

  it('identifies placeholder bumper URLs', () => {
    expect(isPlaceholderStreamUrl('https://playztv.pages.dev/sss/index.m3u8')).toBe(true);
    expect(isPlaceholderStreamUrl('https://file.genoads.com/ch1.m3u8')).toBe(true);
    expect(isPlaceholderStreamUrl('https://otte.cache.aiv-cdn.net/cenc.mpd')).toBe(false);
  });
});

describe('SSRF Protection & Signed Proxy Verification', () => {
  it('blocks loopback, RFC1918 private, and link-local addresses', () => {
    expect(isSafeUpstreamUrl('http://127.0.0.1/secret.m3u8')).toBe(false);
    expect(isSafeUpstreamUrl('http://localhost:3000/api/matches')).toBe(false);
    expect(isSafeUpstreamUrl('http://10.0.0.1/stream.m3u8')).toBe(false);
    expect(isSafeUpstreamUrl('http://172.16.5.1/stream.m3u8')).toBe(false);
    expect(isSafeUpstreamUrl('http://192.168.1.1/stream.m3u8')).toBe(false);
    expect(isSafeUpstreamUrl('http://169.254.169.254/latest/meta-data/')).toBe(false);
    expect(isSafeUpstreamUrl('http://[::1]/test')).toBe(false);
    expect(isSafeUpstreamUrl('https://20iptv.s3.us-east-1.amazonaws.com/bein1/manifest.m3u8')).toBe(true);
    expect(isSafeUpstreamUrl('http://103.209.196.22:84/feed1001/index.m3u8')).toBe(true);
  });

  it('signs and verifies single-URL proxy payloads while preserving safe headers only', () => {
    const target = 'https://20iptv.s3.us-east-1.amazonaws.com/bein1/720p/manifest.m3u8';
    const signedUrl = createSignedProxyUrl(target, {
      Referer: 'https://example.com/',
      'User-Agent': 'CustomUA/1.0',
      Cookie: 'should-be-stripped=1',
    });

    const params = new URL(signedUrl, 'http://localhost').searchParams;
    const verified = verifySignedProxyRequest(
      params.get('p'),
      params.get('expires'),
      params.get('sig')
    );

    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.url).toBe(target);
      expect(verified.headers).toEqual({
        Referer: 'https://example.com/',
        'User-Agent': 'CustomUA/1.0',
      });
    }

    // Tampered signature must fail
    const bad = verifySignedProxyRequest(params.get('p'), params.get('expires'), 'deadbeef');
    expect(bad.ok).toBe(false);

    // Expired link must fail
    const expiredUrl = createSignedProxyUrl(target, undefined, -1000);
    const expParams = new URL(expiredUrl, 'http://localhost').searchParams;
    const expired = verifySignedProxyRequest(
      expParams.get('p'),
      expParams.get('expires'),
      expParams.get('sig')
    );
    expect(expired.ok).toBe(false);
  });

  it('enforces same-origin restriction for origin-scoped DASH proxy bases', () => {
    const manifest = 'https://dash2.antik.sk/stream/nova/playlist_cenc.mpd';
    const base = createOriginScopedProxyBase(manifest);
    const params = new URL(base, 'http://localhost').searchParams;

    const sameOrigin = verifySignedProxyRequest(
      params.get('p'),
      params.get('expires'),
      params.get('sig'),
      'https://dash2.antik.sk/stream/nova/seg-101.m4s'
    );
    expect(sameOrigin.ok).toBe(true);
    if (sameOrigin.ok) {
      expect(sameOrigin.url).toBe('https://dash2.antik.sk/stream/nova/seg-101.m4s');
    }

    const crossOrigin = verifySignedProxyRequest(
      params.get('p'),
      params.get('expires'),
      params.get('sig'),
      'https://evil.example.com/steal'
    );
    expect(crossOrigin.ok).toBe(false);
  });
});

describe('HLS Playlist Rewriting', () => {
  it('rewrites relative segments, absolute variants, and key/map URIs to signed proxy URLs', () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-KEY:METHOD=AES-128,URI="keys/enc.key"',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXTINF:2.000,',
      's1797775363_bein1-16327.ts',
      '#EXTINF:2.000,',
      'https://cdn.example.com/other/seg2.ts',
    ].join('\n');

    const rewritten = rewriteHlsPlaylist(
      playlist,
      'https://20iptv.s3.us-east-1.amazonaws.com/bein1/720p/manifest.m3u8'
    );

    const lines = rewritten.split('\n');
    expect(lines[2]).toContain('#EXT-X-KEY:METHOD=AES-128,URI="/api/stream-proxy?p=');
    expect(lines[3]).toContain('#EXT-X-MAP:URI="/api/stream-proxy?p=');
    expect(lines[5].startsWith('/api/stream-proxy?p=')).toBe(true);
    expect(lines[7].startsWith('/api/stream-proxy?p=')).toBe(true);

    // Verify rewritten segment URL decodes back to the exact resolved upstream URL
    const segParams = new URL(lines[5], 'http://localhost').searchParams;
    const verifiedSeg = verifySignedProxyRequest(
      segParams.get('p'),
      segParams.get('expires'),
      segParams.get('sig')
    );
    expect(verifiedSeg.ok).toBe(true);
    if (verifiedSeg.ok) {
      expect(verifiedSeg.url).toBe(
        'https://20iptv.s3.us-east-1.amazonaws.com/bein1/720p/s1797775363_bein1-16327.ts'
      );
    }
  });
});
