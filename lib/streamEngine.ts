import crypto from 'crypto';
import logger from './logger';
import { Match, Channel, StreamHealth, StreamType } from './types';
import { getMatchStats, getLeagues, getTopTeams } from './providers/watchFooty';
import { SportsDataProvider } from './providers/sportsData';
import { enrichMatchesWithLiveScores } from './providers/espnScores';
import { getCacheManager } from './cache/cacheManager';
import { teamsMatch } from './utils/matching';
import {
  sanitizeStreamUrl,
  isPlaceholderStreamUrl,
  detectStreamTypeFromUrl,
  isSafeUpstreamUrl,
  createSignedProxyUrl,
  createOriginScopedProxyBase,
} from './streamProxy';

const SECRET_KEY = process.env.STREAM_SECRET || 'default_stream_hmac_secret_key_123_abc';
const PROBE_TIMEOUT_MS = 3500;
const MAX_CONCURRENT_PROBES = 15;
const PROBE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PREMIUM_NETWORK_REGEX =
  /PEACOCK|NBC|SKY|FUBO|TNT|BEIN|PARAMOUNT|SUPERSPORT|DAZN|CANAL|OPTUS|PREMIER|ESPN|TSN|CBS|FOX|STAN|EUROSPORT|NOVA|SPORTDIGITAL|SETANTA/i;

export { getMatchStats, getLeagues, getTopTeams };

const providers = [
  new SportsDataProvider(),
];

export function getStreamRedirectUrl(originalUrl: string): string {
  const encoded = Buffer.from(originalUrl).toString('base64url');
  const expires = Date.now() + 4 * 60 * 60 * 1000; // 4 hours expiration
  const signature = crypto
    .createHmac('sha256', SECRET_KEY)
    .update(`${encoded}:${expires}`)
    .digest('hex');
  return `/api/stream-redirect?u=${encoded}&expires=${expires}&sig=${signature}`;
}

export interface StreamProbeResult {
  health: StreamHealth;
  detectedType: StreamType;
  preferProxy: boolean;
}

async function readHeadSnippet(res: Response, maxBytes: number = 1024): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // Ignore stream abort/cancel errors
  } finally {
    reader.cancel().catch(() => {});
  }
  if (chunks.length === 0) return '';
  const merged = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    const slice = chunk.subarray(0, merged.byteLength - offset);
    merged.set(slice, offset);
    offset += slice.byteLength;
    if (offset >= merged.byteLength) break;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(merged);
}

/**
 * Lightweight parallel probe of a stream manifest/endpoint.
 * Detects dead 403/404/503/Cloudflare HTML responses, missing CORS headers,
 * static VOD placeholders, and true stream format (HLS/DASH/FLV/MP4).
 */
export async function probeStreamHealth(channel: Channel): Promise<StreamProbeResult> {
  const url = channel.url;
  const fallbackType: StreamType = channel.streamType || detectStreamTypeFromUrl(url);
  const hasCustomHeaders = Boolean(
    channel.headers && (channel.headers['Referer'] || channel.headers['User-Agent'] || channel.headers['Origin'])
  );
  const isHttpOnly = url.startsWith('http://');

  if (channel.isPlaceholder || isPlaceholderStreamUrl(url)) {
    return { health: 'placeholder', detectedType: fallbackType, preferProxy: isHttpOnly || hasCustomHeaders };
  }

  if (!isSafeUpstreamUrl(url)) {
    return { health: 'dead', detectedType: fallbackType, preferProxy: false };
  }

  const cache = getCacheManager();
  const cacheKey = `stream_probe_v1_${url}`;
  const cached = await cache.get<StreamProbeResult>(cacheKey);
  if (cached) return cached;

  const headers: Record<string, string> = {
    'User-Agent': channel.headers?.['User-Agent'] || PROBE_UA,
    Accept: '*/*',
  };
  if (channel.headers?.['Referer']) headers['Referer'] = channel.headers['Referer'];
  if (channel.headers?.['Origin']) headers['Origin'] = channel.headers['Origin'];

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'follow',
      cache: 'no-store',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });

    if (!res.ok && res.status !== 206) {
      res.body?.cancel().catch(() => {});
      const result: StreamProbeResult = {
        health: 'dead',
        detectedType: fallbackType,
        preferProxy: false,
      };
      await cache.set(cacheKey, result, 45);
      return result;
    }

    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const acao = (res.headers.get('access-control-allow-origin') || '').trim();
    const corsOpen = acao === '*';
    const preferProxy = !corsOpen || isHttpOnly || hasCustomHeaders;

    // Binary streaming formats: don't decode body as text
    if (
      ct.includes('video/x-flv') ||
      ct.includes('video/mp2t') ||
      (fallbackType === 'flv' && (ct.includes('octet-stream') || ct === ''))
    ) {
      res.body?.cancel().catch(() => {});
      const result: StreamProbeResult = { health: 'live', detectedType: 'flv', preferProxy };
      await cache.set(cacheKey, result, 45);
      return result;
    }

    if (ct.includes('video/mp4')) {
      res.body?.cancel().catch(() => {});
      const result: StreamProbeResult = { health: 'live', detectedType: 'mp4', preferProxy };
      await cache.set(cacheKey, result, 45);
      return result;
    }

    const snippet = await readHeadSnippet(res, 1024);

    if (snippet.includes('#EXTM3U')) {
      // Detect tiny static VOD placeholders (e.g. 2-3 segment looping bumper with #EXT-X-ENDLIST)
      const segCount = (snippet.match(/#EXTINF:/g) || []).length;
      const isShortVodBumper = snippet.includes('#EXT-X-ENDLIST') && segCount > 0 && segCount <= 4;
      const result: StreamProbeResult = {
        health: isShortVodBumper ? 'placeholder' : 'live',
        detectedType: 'hls',
        preferProxy,
      };
      await cache.set(cacheKey, result, 45);
      return result;
    }

    if (snippet.includes('<MPD') || ct.includes('dash+xml')) {
      const result: StreamProbeResult = { health: 'live', detectedType: 'dash', preferProxy };
      await cache.set(cacheKey, result, 45);
      return result;
    }

    // Direct stream URL returning HTML (Cloudflare challenge / error page / login wall) is unplayable
    if (ct.includes('text/html') || snippet.trimStart().startsWith('<!DOCTYPE') || snippet.trimStart().startsWith('<html')) {
      const isDirectCandidate = fallbackType !== 'iframe';
      const result: StreamProbeResult = {
        health: isDirectCandidate ? 'dead' : 'unverified',
        detectedType: isDirectCandidate ? fallbackType : 'iframe',
        preferProxy: false,
      };
      await cache.set(cacheKey, result, 45);
      return result;
    }

    const result: StreamProbeResult = { health: 'unverified', detectedType: fallbackType, preferProxy };
    await cache.set(cacheKey, result, 30);
    return result;
  } catch {
    // Timeout or transient network failure on server: keep as unverified fallback (browser IP may differ)
    const result: StreamProbeResult = {
      health: 'unverified',
      detectedType: fallbackType,
      preferProxy: isHttpOnly || hasCustomHeaders,
    };
    await cache.set(cacheKey, result, 20);
    return result;
  }
}

export async function getMatches(): Promise<Match[]> {
  const cache = getCacheManager();
  return cache.swr('all_matches_v2', async () => {
    const results = await Promise.allSettled(providers.map(p => p.fetchMatches()));

    const allMatches: Match[] = [];
    for (const r of results) {
      if (r.status === 'fulfilled') {
        allMatches.push(...r.value);
      }
    }

    if (allMatches.length === 0) return [];

    // Deduplicate and merge matches across providers
    const mergedList: Match[] = [];
    const usedIndices = new Set<number>();

    for (let i = 0; i < allMatches.length; i++) {
      if (usedIndices.has(i)) continue;
      const base = { ...allMatches[i] };
      usedIndices.add(i);

      for (let j = i + 1; j < allMatches.length; j++) {
        if (usedIndices.has(j)) continue;
        const candidate = allMatches[j];

        const timeDiffHours = Math.abs((base.timestamp || 0) - (candidate.timestamp || 0)) / (1000 * 60 * 60);
        const baseTourn = (base.tournament || '').toLowerCase();
        const candTourn = (candidate.tournament || '').toLowerCase();
        const isCompatibleTournament = !baseTourn || !candTourn || baseTourn === 'football' || candTourn === 'football' || baseTourn === candTourn;
        const isSameFixture = base.id === candidate.id || (
          teamsMatch(base.title, candidate.title) && (isCompatibleTournament || timeDiffHours <= 3)
        );

        if (isSameFixture) {
          usedIndices.add(j);
          if (candidate.status === 'live') base.status = 'live';
          if (!base.homeTeam.badge && candidate.homeTeam.badge) base.homeTeam.badge = candidate.homeTeam.badge;
          if (!base.awayTeam.badge && candidate.awayTeam.badge) base.awayTeam.badge = candidate.awayTeam.badge;
          if (!base.leagueLogo && candidate.leagueLogo) base.leagueLogo = candidate.leagueLogo;
          if (!base.poster && candidate.poster) base.poster = candidate.poster;
          if (candidate.tournament && (!base.tournament || base.tournament === 'Football')) base.tournament = candidate.tournament;
          if (candidate.country && !base.country) base.country = candidate.country;
          if (candidate.currentMinute) base.currentMinute = candidate.currentMinute;
          if (candidate.currentMinuteNumber > 0) base.currentMinuteNumber = candidate.currentMinuteNumber;
          if (candidate.homeScore > 0 || candidate.awayScore > 0) {
            base.homeScore = candidate.homeScore;
            base.awayScore = candidate.awayScore;
          }
          if (candidate.sources && candidate.sources.length > 0) {
            base.sources = [...(base.sources || []), ...candidate.sources];
          }
          if (candidate.fallbackChannels && candidate.fallbackChannels.length > 0) {
            base.fallbackChannels = [...(base.fallbackChannels || []), ...candidate.fallbackChannels];
          }
        }
      }

      mergedList.push(base);
    }

    // Enrich with authoritative real-time livescores, accurate clocks and verified status
    const enrichedList = await enrichMatchesWithLiveScores(mergedList);

    // Save full list (including finished) to cache for direct match lookup
    await cache.set('all_matches_full_v2', enrichedList, 60);

    // Filter for active fixtures (live and upcoming) for listings
    const activeMatches = enrichedList.filter(m => m.status === 'live' || m.status === 'upcoming');

    // Sort: Live matches first (by prestige priority, then streams, then kickoff), then upcoming
    activeMatches.sort((a, b) => {
      if (a.status === 'live' && b.status !== 'live') return -1;
      if (b.status === 'live' && a.status !== 'live') return 1;

      if (a.status === 'live' && b.status === 'live') {
        if (a.priority !== b.priority) return a.priority - b.priority;
        const aHasStreams = (a.sources?.length || 0) > 0 ? 0 : 1;
        const bHasStreams = (b.sources?.length || 0) > 0 ? 0 : 1;
        if (aHasStreams !== bHasStreams) return aHasStreams - bHasStreams;
        return a.timestamp - b.timestamp;
      }

      if (Math.abs(a.timestamp - b.timestamp) > 30 * 60 * 1000) {
        return a.timestamp - b.timestamp;
      }
      if (a.priority !== b.priority) return a.priority - b.priority;
      return a.timestamp - b.timestamp;
    });

    return activeMatches;
  }, 30);
}

export async function getLiveMatches(): Promise<Match[]> {
  const matches = await getMatches();
  return matches.filter(m => m.status === 'live');
}

export async function getMatchDetails(matchId: string): Promise<Match | null> {
  const cache = getCacheManager();
  let fullList = await cache.get<Match[]>('all_matches_full_v2');
  if (!fullList || fullList.length === 0) {
    await getMatches();
    fullList = await cache.get<Match[]>('all_matches_full_v2');
  }
  const matches = fullList && fullList.length > 0 ? fullList : await getMatches();

  const cleanId = matchId.replace(/^(streamed-|cdnlive-|sportsdata-|espn-)/, '');
  const found = matches.find(m =>
    m.id === matchId ||
    m.id === cleanId ||
    m.id.endsWith(cleanId) ||
    m.id.includes(cleanId)
  );
  if (found) return found;

  return null;
}

export function rankResolvedChannels(channels: Channel[]): Channel[] {
  const healthOrder: Record<StreamHealth, number> = {
    live: 0,
    unverified: 1,
    placeholder: 2,
    dead: 3,
  };
  const typeOrder: Record<StreamType, number> = {
    dash: 0,
    hls: 0,
    mp4: 1,
    flv: 2,
    iframe: 3,
  };
  const qualityOrder: Record<string, number> = {
    FHD: 0,
    '1080p': 0,
    HD: 1,
    '720p': 1,
    SD: 2,
  };

  return [...channels].sort((a, b) => {
    const aHealth = healthOrder[a.health || 'unverified'];
    const bHealth = healthOrder[b.health || 'unverified'];
    if (aHealth !== bHealth) return aHealth - bHealth;

    // Prefer direct CORS-enabled HTTPS streams over proxied streams when both are equally healthy
    const aProxy = a.preferProxy ? 1 : 0;
    const bProxy = b.preferProxy ? 1 : 0;
    if (aProxy !== bProxy) return aProxy - bProxy;

    // Prefer official premium broadcasters
    const aPrem = PREMIUM_NETWORK_REGEX.test(a.name || '') ? 0 : 1;
    const bPrem = PREMIUM_NETWORK_REGEX.test(b.name || '') ? 0 : 1;
    if (aPrem !== bPrem) return aPrem - bPrem;

    const aType = typeOrder[a.streamType || 'iframe'];
    const bType = typeOrder[b.streamType || 'iframe'];
    if (aType !== bType) return aType - bType;

    return (qualityOrder[a.quality || 'SD'] ?? 2) - (qualityOrder[b.quality || 'SD'] ?? 2);
  });
}

export async function resolveAllStreams(
  matchTitle: string,
  matchId: string,
  homeTeam: string,
  awayTeam: string,
  preFetchedMatch: Match | null = null
): Promise<{ url: string; proxiedUrl: string; channels: Channel[]; serverCount: number }> {
  const cache = getCacheManager();
  const cacheKey = `streams_v2_${matchId}`;

  return cache.swr(cacheKey, async () => {
    const resolveTasks = providers.map(async provider => {
      try {
        return await provider.resolveStreams(matchTitle, homeTeam, awayTeam, matchId, preFetchedMatch);
      } catch (err) {
        logger.error(`Provider ${provider.name} failed resolving streams`, err, { matchId });
        return [];
      }
    });

    const results = await Promise.allSettled(resolveTasks);
    const allServers: Channel[] = [];

    for (const r of results) {
      if (r.status === 'fulfilled') {
        allServers.push(...r.value);
      }
    }

    // Deduplicate and sanitize candidate URLs
    const seenUrls = new Set<string>();
    const candidateServers: Channel[] = [];
    for (const s of allServers) {
      const cleanUrl = sanitizeStreamUrl(s.url);
      if (!cleanUrl) continue;
      const lower = cleanUrl.toLowerCase();
      if (
        lower.includes('watchfooty') ||
        s.name?.toLowerCase().includes('watchfooty') ||
        lower.includes('v3.cdnlive.tv')
      ) {
        continue;
      }
      if (seenUrls.has(cleanUrl)) continue;
      seenUrls.add(cleanUrl);
      candidateServers.push({
        ...s,
        url: cleanUrl,
        streamType: s.streamType || detectStreamTypeFromUrl(cleanUrl),
        isPlaceholder: s.isPlaceholder ?? isPlaceholderStreamUrl(cleanUrl),
      });
    }

    if (candidateServers.length === 0) {
      throw new Error('No streams available from any provider');
    }

    // Probe candidate streams in parallel (bounded to avoid Cloudflare Workers subrequest limits)
    const toProbe = candidateServers.slice(0, MAX_CONCURRENT_PROBES);
    const unprobed = candidateServers.slice(MAX_CONCURRENT_PROBES);

    const probeResults = await Promise.all(toProbe.map(ch => probeStreamHealth(ch)));

    const enrichedServers: Channel[] = [
      ...toProbe.map((server, idx) => {
        const probe = probeResults[idx];
        const streamType = probe.detectedType;
        const proxyUrl = streamType !== 'iframe' ? createSignedProxyUrl(server.url, server.headers) : undefined;
        const dashProxyBase = streamType === 'dash' ? createOriginScopedProxyBase(server.url, server.headers) : undefined;
        return {
          ...server,
          name: server.name || `82 Server ${idx + 1}`,
          streamType,
          health: probe.health,
          preferProxy: probe.preferProxy,
          isPlaceholder: probe.health === 'placeholder' || server.isPlaceholder,
          proxyUrl,
          dashProxyBase,
          proxiedUrl: probe.preferProxy && proxyUrl ? proxyUrl : getStreamRedirectUrl(server.url),
        };
      }),
      ...unprobed.map((server, idx) => {
        const streamType = server.streamType || detectStreamTypeFromUrl(server.url);
        const preferProxy = server.url.startsWith('http://') || Boolean(server.headers && Object.keys(server.headers).length > 0);
        const proxyUrl = streamType !== 'iframe' ? createSignedProxyUrl(server.url, server.headers) : undefined;
        const dashProxyBase = streamType === 'dash' ? createOriginScopedProxyBase(server.url, server.headers) : undefined;
        return {
          ...server,
          name: server.name || `82 Server ${toProbe.length + idx + 1}`,
          streamType,
          health: (server.isPlaceholder ? 'placeholder' : 'unverified') as StreamHealth,
          preferProxy,
          proxyUrl,
          dashProxyBase,
          proxiedUrl: preferProxy && proxyUrl ? proxyUrl : getStreamRedirectUrl(server.url),
        };
      }),
    ];

    const ranked = rankResolvedChannels(enrichedServers);

    // Filter out confirmed-dead & placeholder servers whenever verified live streams are available
    const liveServers = ranked.filter(s => s.health === 'live');
    const unverifiedServers = ranked.filter(s => s.health === 'unverified');
    const nonDeadServers = ranked.filter(s => s.health !== 'dead');

    let finalServers: Channel[];
    if (liveServers.length > 0) {
      finalServers = [...liveServers, ...unverifiedServers.slice(0, 4)];
    } else if (nonDeadServers.length > 0) {
      finalServers = nonDeadServers;
    } else {
      // Fallback: if server IP was blocked for all streams, still expose candidates so browser IP can try
      finalServers = ranked;
    }

    const primary = finalServers[0];
    const effectiveDefaultUrl =
      primary.preferProxy && primary.proxyUrl ? primary.proxyUrl : primary.url;

    return {
      url: primary.url,
      proxiedUrl: effectiveDefaultUrl,
      channels: finalServers,
      serverCount: finalServers.length,
    };
  }, 20);
}
