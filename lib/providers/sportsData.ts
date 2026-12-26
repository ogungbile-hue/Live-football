import fs from 'fs';
import path from 'path';
import { Match, Channel, StreamSource } from '../types';
import { StreamProvider } from './types';
import { fetchWithTimeout } from './baseProvider';
import { teamsMatch, getLeaguePriority, getCountryForLeague } from '../utils/matching';
import { getCacheManager } from '../cache/cacheManager';
import {
  sanitizeStreamUrl,
  sanitizeClearKeyDrm,
  isPlaceholderStreamUrl,
  detectStreamTypeFromUrl,
} from '../streamProxy';
import logger from '../logger';

// Raw GitHub FIRST so live stream updates are never delayed by jsDelivr's 12-24h CDN cache.
const SPORTS_DATA_ENDPOINTS = [
  'https://raw.githubusercontent.com/sm-monirulislam/Upcoming-and-Live-Sports-Data/main/Sports_data.json',
  'https://cdn.jsdelivr.net/gh/sm-monirulislam/Upcoming-and-Live-Sports-Data@main/Sports_data.json',
];
const TIMEOUT_MS = 10000;
const PREMIUM_NETWORK_REGEX =
  /PEACOCK|NBC|SKY|FUBO|TNT|BEIN|PARAMOUNT|SUPERSPORT|DAZN|CANAL|OPTUS|PREMIER|ESPN|TSN|CBS|FOX|STAN|EUROSPORT|NOVA|SPORTDIGITAL|SETANTA/i;

interface RawStream {
  channel_name?: string;
  stream_url?: string;
  user_agent?: string;
  referer?: string;
  kid?: string;
  key?: string;
}

interface RawSportsEvent {
  status: string;
  Category: string;
  event_name: string;
  eventInfo?: {
    teamA?: string;
    teamB?: string;
    teamAFlag?: string;
    teamBFlag?: string;
    eventName?: string;
    event_logo?: string;
    startTime?: string;
  };
  streams?: RawStream[];
}

/**
 * Parse Sports_data.json kickoff timestamps (Bangladesh Time, UTC+6) into UTC epoch ms.
 * Supports:
 *   - "2026-12-27 02:00:00 AM" (YYYY-MM-DD hh:mm:ss A)
 *   - "2026-12-27 14:00:00"    (YYYY-MM-DD HH:mm:ss)
 *   - "07/11/2026 06:30:00 PM" (DD/MM/YYYY hh:mm:ss A)
 *   - "07/11/2026 18:30:00"    (DD/MM/YYYY HH:mm:ss)
 *   - ISO 8601 strings with explicit timezone offset / Z
 */
export function parseSportsDataKickoff(timeStr?: string): number {
  if (!timeStr) return Date.now();
  const trimmed = timeStr.trim();

  // ISO 8601 with explicit timezone (e.g. 2026-12-26T20:00:00Z or +06:00)
  if (/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    if (!isNaN(parsed)) return parsed;
  }

  let year: number;
  let month: number;
  let day: number;
  let hours: number;
  let mins: number;
  let secs: number;
  let meridiem: string | undefined;

  // Format 1: YYYY-MM-DD hh:mm:ss [AM|PM]
  const ymd = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s+([AP]M))?$/i);
  // Format 2: DD/MM/YYYY hh:mm:ss [AM|PM]
  const dmy = !ymd
    ? trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s+([AP]M))?$/i)
    : null;

  if (ymd) {
    year = parseInt(ymd[1], 10);
    month = parseInt(ymd[2], 10);
    day = parseInt(ymd[3], 10);
    hours = parseInt(ymd[4], 10);
    mins = parseInt(ymd[5], 10);
    secs = ymd[6] ? parseInt(ymd[6], 10) : 0;
    meridiem = ymd[7];
  } else if (dmy) {
    day = parseInt(dmy[1], 10);
    month = parseInt(dmy[2], 10);
    year = parseInt(dmy[3], 10);
    hours = parseInt(dmy[4], 10);
    mins = parseInt(dmy[5], 10);
    secs = dmy[6] ? parseInt(dmy[6], 10) : 0;
    meridiem = dmy[7];
  } else {
    const d = new Date(trimmed);
    return isNaN(d.getTime()) ? Date.now() : d.getTime();
  }

  if (meridiem) {
    const upper = meridiem.toUpperCase();
    if (upper === 'PM' && hours < 12) hours += 12;
    if (upper === 'AM' && hours === 12) hours = 0;
  }

  // Convert Bangladesh Time (UTC+6) to UTC epoch
  return Date.UTC(year, month - 1, day, hours - 6, mins, secs);
}

interface NormalizedRawStream {
  name: string;
  url: string;
  quality: string;
  streamType: ReturnType<typeof detectStreamTypeFromUrl>;
  isPlaceholder: boolean;
  drm?: { kid: string; key: string };
  headers?: Record<string, string>;
}

function normalizeEventStreams(rawStreams?: RawStream[]): NormalizedRawStream[] {
  const seen = new Set<string>();
  const normalized: NormalizedRawStream[] = [];

  for (const s of rawStreams || []) {
    const cleanUrl = sanitizeStreamUrl(s.stream_url);
    if (!cleanUrl) continue;

    const lowerUrl = cleanUrl.toLowerCase();
    if (lowerUrl.includes('v3.cdnlive.tv') || lowerUrl.includes('watchfooty')) continue;
    if (seen.has(cleanUrl)) continue;
    seen.add(cleanUrl);

    const streamType = detectStreamTypeFromUrl(cleanUrl);
    const isPlaceholder = isPlaceholderStreamUrl(cleanUrl);
    const rawName = (s.channel_name || '').trim();
    const drm = sanitizeClearKeyDrm(s.kid, s.key);
    const headers: Record<string, string> = {};
    if (s.user_agent?.trim()) headers['User-Agent'] = s.user_agent.trim();
    if (s.referer?.trim()) headers['Referer'] = s.referer.trim();

    const quality = rawName.toUpperCase().includes('FHD')
      ? 'FHD'
      : rawName.toUpperCase().includes('HD') || rawName.toUpperCase().includes('AQ')
        ? 'HD'
        : 'SD';

    normalized.push({
      name: rawName || `82 Server ${normalized.length + 1} (${streamType.toUpperCase()})`,
      url: cleanUrl,
      quality,
      streamType,
      isPlaceholder,
      drm,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
    });
  }

  // Drop placeholder bumpers whenever real live streams are present
  const realStreams = normalized.filter((s) => !s.isPlaceholder);
  const effective = realStreams.length > 0 ? realStreams : normalized;

  // Baseline heuristic order (refined further by live health probing in streamEngine)
  effective.sort((a, b) => {
    if (a.isPlaceholder !== b.isPlaceholder) return a.isPlaceholder ? 1 : -1;

    const aHttps = a.url.startsWith('https://') ? 0 : 1;
    const bHttps = b.url.startsWith('https://') ? 0 : 1;
    if (aHttps !== bHttps) return aHttps - bHttps;

    const aAiv = a.url.includes('aiv-cdn.net') || a.url.includes('antik.sk') ? 0 : 1;
    const bAiv = b.url.includes('aiv-cdn.net') || b.url.includes('antik.sk') ? 0 : 1;
    if (aAiv !== bAiv) return aAiv - bAiv;

    const aPrem = PREMIUM_NETWORK_REGEX.test(a.name) ? 0 : 1;
    const bPrem = PREMIUM_NETWORK_REGEX.test(b.name) ? 0 : 1;
    if (aPrem !== bPrem) return aPrem - bPrem;

    const typeRank = (t: string) => (t === 'dash' || t === 'hls' ? 0 : t === 'mp4' ? 1 : t === 'flv' ? 2 : 3);
    return typeRank(a.streamType) - typeRank(b.streamType);
  });

  return effective;
}

export class SportsDataProvider implements StreamProvider {
  id = 'sportsdata';
  name = 'Live Sports Engine';

  async fetchRawEvents(): Promise<RawSportsEvent[]> {
    const cache = getCacheManager();
    return cache.swr(
      'sportsdata_raw_events_v2',
      async () => {
        let lastErr: any = null;
        for (const endpoint of SPORTS_DATA_ENDPOINTS) {
          try {
            const data = await fetchWithTimeout(endpoint, TIMEOUT_MS);
            if (data && Array.isArray(data.matches)) {
              const football = data.matches.filter(
                (m: RawSportsEvent) => (m.Category || '').toLowerCase() === 'football'
              );
              if (football.length > 0) {
                // Best-effort local disk cache for Node dev/offline resilience (silently skipped on read-only edge runtimes)
                try {
                  const cachePath = path.join(process.cwd(), 'data', 'sports_data_cache.json');
                  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
                  fs.writeFile(cachePath, JSON.stringify(data), () => {});
                } catch {}
                return football;
              }
            }
          } catch (err) {
            lastErr = err;
          }
        }
        logger.error('All SportsData endpoints failed, checking memory fallback', lastErr);
        const existing = await cache.get<RawSportsEvent[]>('sportsdata_raw_events_v2');
        if (existing && existing.length > 0) {
          logger.warn('Returning previously cached SportsData events due to fetch failure');
          return existing;
        }

        // Check local persistent disk fallback cache
        try {
          const cachePath = path.join(process.cwd(), 'data', 'sports_data_cache.json');
          if (fs.existsSync(cachePath)) {
            const raw = JSON.parse(fs.readFileSync(cachePath, 'utf-8'));
            if (raw && Array.isArray(raw.matches)) {
              const diskFootball = raw.matches.filter(
                (m: RawSportsEvent) => (m.Category || '').toLowerCase() === 'football'
              );
              if (diskFootball.length > 0) {
                logger.warn('Loaded SportsData fallback events from local disk cache', {
                  count: diskFootball.length,
                });
                return diskFootball;
              }
            }
          }
        } catch (diskErr) {
          logger.error('Failed loading SportsData disk cache', diskErr);
        }

        return [];
      },
      45
    );
  }

  async fetchMatches(): Promise<Match[]> {
    const events = await this.fetchRawEvents();
    const now = Date.now();

    return events.map((event, eventIdx) => {
      const info = event.eventInfo || {};
      const splitTeams = (event.event_name || '').split(/\s+vs\.?\s+/i);
      const teamA = (info.teamA || splitTeams[0] || 'Home').trim();
      const teamB = (info.teamB || splitTeams[1] || 'Away').trim();
      const title = event.event_name || `${teamA} vs ${teamB}`;

      const kickoffTime = parseSportsDataKickoff(info.startTime);
      const diffMinutes = kickoffTime ? Math.floor((now - kickoffTime) / 60000) : -1;

      const rawStatus = (event.status || '').toUpperCase();
      const isExplicitFinished = rawStatus === 'FINISHED' || rawStatus === 'FT' || rawStatus === 'ENDED';
      const isExplicitLive = rawStatus === 'LIVE';
      const isTimeLive = !isExplicitFinished && kickoffTime && diffMinutes >= 0 && diffMinutes < 130;
      const status: 'live' | 'upcoming' | 'finished' = isExplicitFinished
        ? 'finished'
        : isExplicitLive || isTimeLive
          ? 'live'
          : 'upcoming';

      const validStreams = normalizeEventStreams(event.streams);

      const tournament = info.eventName || 'Football';
      const homeBadge = info.teamAFlag || '';
      const awayBadge = info.teamBFlag || '';
      const leagueLogo = (info.event_logo || '').replace(/^http:/, 'https:');

      const slug = (title || `match-${eventIdx}`)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');

      const sources: StreamSource[] = validStreams.map((s, idx) => ({
        source: 'sportsdata',
        id: `sd-${slug}-${idx}`,
        url: s.url,
        label: s.name,
        quality: s.quality,
        streamType: s.streamType,
        isPlaceholder: s.isPlaceholder,
        drm: s.drm,
        headers: s.headers,
      }));

      const fallbackChannels = validStreams.map((s) => ({
        name: s.name,
        url: s.url,
      }));

      return {
        id: `sportsdata-${slug}`,
        title,
        sport: 'football',
        status,
        timestamp: kickoffTime || Date.now(),
        tournament,
        country: getCountryForLeague(tournament),
        priority: getLeaguePriority(tournament),
        homeTeam: { name: teamA, badge: homeBadge },
        awayTeam: { name: teamB, badge: awayBadge },
        leagueLogo,
        poster: '',
        venue: '',
        note: status === 'live' ? '🔴 LIVE' : status === 'finished' ? 'FT' : tournament,
        sources,
        fallbackChannels,
        currentMinute:
          status === 'live'
            ? diffMinutes >= 0 && diffMinutes <= 90
              ? `${diffMinutes}'`
              : 'LIVE'
            : status === 'finished'
              ? 'FT'
              : '',
        currentMinuteNumber:
          status === 'live' ? (diffMinutes >= 0 ? diffMinutes : 45) : status === 'finished' ? 90 : -1,
        homeScore: 0,
        awayScore: 0,
      };
    });
  }

  async resolveStreams(
    matchTitle: string,
    homeTeam: string,
    awayTeam: string,
    matchId: string,
    preFetchedMatch?: Match | null
  ): Promise<Channel[]> {
    try {
      const collected: Channel[] = [];
      const seenUrls = new Set<string>();

      const pushChannel = (ch: Channel) => {
        const cleanUrl = sanitizeStreamUrl(ch.url);
        if (!cleanUrl || seenUrls.has(cleanUrl)) return;
        seenUrls.add(cleanUrl);
        collected.push({
          ...ch,
          url: cleanUrl,
          streamType: ch.streamType || detectStreamTypeFromUrl(cleanUrl),
          isPlaceholder: ch.isPlaceholder ?? isPlaceholderStreamUrl(cleanUrl),
        });
      };

      // 1. ALWAYS inspect fresh raw events first so newly added kickoff streams aren't masked by stale preFetchedMatch cache
      const events = await this.fetchRawEvents();
      const rawId = matchId.replace(/^sportsdata-/, '');
      const titleQuery = matchTitle || `${homeTeam} vs ${awayTeam}`;

      let target = events.find((e) => {
        const title = e.event_name || '';
        const slug = title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '');
        return slug === rawId || (rawId.length > 4 && (slug.includes(rawId) || rawId.includes(slug)));
      });

      if (!target) {
        target = events.find((e) => {
          const evTitle =
            e.event_name ||
            (e.eventInfo?.teamA && e.eventInfo?.teamB
              ? `${e.eventInfo.teamA} vs ${e.eventInfo.teamB}`
              : '');
          return teamsMatch(titleQuery, evTitle);
        });
      }

      if (target && target.streams && target.streams.length > 0) {
        const freshStreams = normalizeEventStreams(target.streams);
        for (const s of freshStreams) {
          pushChannel({
            name: s.name,
            url: s.url,
            provider: this.id,
            quality: s.quality,
            streamType: s.streamType,
            isPlaceholder: s.isPlaceholder,
            drm: s.drm,
            headers: s.headers,
          });
        }
      }

      // 2. Merge any additional sources from preFetchedMatch (e.g. if raw events temporarily failed)
      if (preFetchedMatch?.sources && preFetchedMatch.sources.length > 0) {
        for (let idx = 0; idx < preFetchedMatch.sources.length; idx++) {
          const s = preFetchedMatch.sources[idx];
          if (!s.url) continue;
          pushChannel({
            name: s.label || `82 Server ${idx + 1}`,
            url: s.url,
            provider: this.id,
            quality: s.quality || 'HD',
            streamType: s.streamType,
            isPlaceholder: s.isPlaceholder,
            drm: s.drm,
            headers: s.headers,
          });
        }
      }

      // If any real (non-placeholder) streams exist, drop placeholder bumpers
      const nonPlaceholders = collected.filter((c) => !c.isPlaceholder);
      return nonPlaceholders.length > 0 ? nonPlaceholders : collected;
    } catch (err) {
      logger.error('SportsData streams resolution failed', err, { matchTitle });
      return [];
    }
  }
}
