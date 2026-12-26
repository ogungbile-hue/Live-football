'use client';

const scriptPromises = new Map();
let shakaPolyfillInstalled = false;

function loadScriptOnce(src, isReady) {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Window unavailable'));
  }
  if (isReady()) {
    return Promise.resolve(true);
  }
  if (scriptPromises.has(src)) {
    return scriptPromises.get(src);
  }

  const promise = new Promise((resolve, reject) => {
    let script = document.querySelector(`script[src="${src}"]`);

    const onLoad = () => {
      if (isReady()) {
        resolve(true);
      } else {
        scriptPromises.delete(src);
        reject(new Error(`Script loaded but global missing: ${src}`));
      }
    };

    const onError = () => {
      scriptPromises.delete(src);
      reject(new Error(`Failed to load script: ${src}`));
    };

    if (script) {
      if (isReady()) {
        resolve(true);
        return;
      }
      script.addEventListener('load', onLoad, { once: true });
      script.addEventListener('error', onError, { once: true });
      return;
    }

    script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.crossOrigin = 'anonymous';
    script.addEventListener('load', onLoad, { once: true });
    script.addEventListener('error', onError, { once: true });
    document.head.appendChild(script);
  });

  scriptPromises.set(src, promise);
  return promise;
}

export function loadHlsJs() {
  return loadScriptOnce(
    'https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js',
    () => typeof window !== 'undefined' && Boolean(window.Hls)
  );
}

export async function loadShakaPlayer() {
  await loadScriptOnce(
    'https://cdn.jsdelivr.net/npm/shaka-player@4.7.11/dist/shaka-player.compiled.min.js',
    () => typeof window !== 'undefined' && Boolean(window.shaka)
  );
  if (!shakaPolyfillInstalled && window.shaka?.polyfill?.installAll) {
    try {
      window.shaka.polyfill.installAll();
      shakaPolyfillInstalled = true;
    } catch {}
  }
  return true;
}

export function loadMpegtsJs() {
  return loadScriptOnce(
    'https://cdn.jsdelivr.net/npm/mpegts.js@1.7.3/dist/mpegts.min.js',
    () => typeof window !== 'undefined' && Boolean(window.mpegts)
  );
}

export function resolveChannelStreamType(channel, fallbackUrl = '') {
  if (channel?.streamType && ['hls', 'dash', 'flv', 'mp4', 'iframe'].includes(channel.streamType)) {
    return channel.streamType;
  }

  let candidate = channel?.url || fallbackUrl || '';
  if (!candidate) return 'iframe';

  const lower = candidate.toLowerCase();
  if (lower.includes('/api/stream-redirect') && lower.includes('u=')) {
    try {
      const u = new URL(candidate, 'http://localhost').searchParams.get('u');
      if (u) {
        candidate = atob(u.replace(/-/g, '+').replace(/_/g, '/'));
      }
    } catch {}
  }

  const clean = candidate.toLowerCase();
  let pathname = clean;
  try {
    pathname = new URL(candidate, 'http://localhost').pathname.toLowerCase();
  } catch {}

  if (pathname.endsWith('.mpd') || clean.includes('.mpd?') || clean.includes('/dash/') || clean.includes('cenc.mpd')) {
    return 'dash';
  }
  if (
    pathname.endsWith('.m3u8') ||
    clean.includes('.m3u8') ||
    pathname.includes('/hls/') ||
    pathname.includes('load-playlist') ||
    pathname.endsWith('/playlist') ||
    pathname.endsWith('/caxi')
  ) {
    return 'hls';
  }
  if (pathname.endsWith('.flv') || clean.includes('.flv?') || pathname.endsWith('.ts') || clean.includes('.ts?')) {
    return 'flv';
  }
  if (pathname.endsWith('.mp4') || clean.includes('.mp4?')) {
    return 'mp4';
  }
  return 'iframe';
}

export function sanitizeDrmKeys(drm) {
  if (!drm?.kid || !drm?.key) return null;
  const kid = String(drm.kid).replace(/[^a-fA-F0-9]/g, '').toLowerCase();
  const key = String(drm.key).replace(/[^a-fA-F0-9]/g, '').toLowerCase();
  if (kid.length < 16 || key.length < 16) return null;
  return { kid, key };
}
