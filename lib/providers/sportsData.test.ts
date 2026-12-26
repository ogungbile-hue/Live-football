import { describe, it, expect } from 'vitest';
import { parseSportsDataKickoff } from './sportsData';
import { rankResolvedChannels } from '../streamEngine';
import { Channel } from '../types';

describe('SportsData Kickoff Timestamp Parsing (BD UTC+6 -> UTC)', () => {
  it('parses YYYY-MM-DD hh:mm:ss A format accurately from UTC+6', () => {
    // 2026-12-27 02:00:00 AM BD (UTC+6) === 2026-12-26T20:00:00.000Z
    const ts = parseSportsDataKickoff('2026-12-27 02:00:00 AM');
    expect(new Date(ts).toISOString()).toBe('2026-12-26T20:00:00.000Z');

    // 2026-12-27 08:00:00 PM BD (UTC+6) === 2026-12-27T14:00:00.000Z
    const evening = parseSportsDataKickoff('2026-12-27 08:00:00 PM');
    expect(new Date(evening).toISOString()).toBe('2026-12-27T14:00:00.000Z');

    // Midnight 12:00:00 AM BD === 18:00:00 UTC previous day
    const midnight = parseSportsDataKickoff('2026-12-27 12:00:00 AM');
    expect(new Date(midnight).toISOString()).toBe('2026-12-26T18:00:00.000Z');

    // Noon 12:00:00 PM BD === 06:00:00 UTC same day
    const noon = parseSportsDataKickoff('2026-12-27 12:00:00 PM');
    expect(new Date(noon).toISOString()).toBe('2026-12-27T06:00:00.000Z');
  });

  it('parses legacy DD/MM/YYYY hh:mm:ss A format accurately from UTC+6', () => {
    const ts = parseSportsDataKickoff('07/11/2026 06:30:00 PM');
    expect(new Date(ts).toISOString()).toBe('2026-11-07T12:30:00.000Z');
  });

  it('preserves explicit ISO 8601 UTC timestamps', () => {
    const ts = parseSportsDataKickoff('2026-12-26T20:00:00Z');
    expect(new Date(ts).toISOString()).toBe('2026-12-26T20:00:00.000Z');
  });
});

describe('Stream Channel Health-First Ranking', () => {
  it('ranks verified live DASH ahead of dead BeIN HLS and ranks proxied live HLS ahead of unverified/dead streams', () => {
    const channels: Channel[] = [
      {
        name: 'BeIN Arabic HD',
        url: 'https://cdn.ylpkooralive.online/live1/master.m3u8',
        streamType: 'hls',
        health: 'dead',
        preferProxy: false,
        quality: 'HD',
      },
      {
        name: 'BeIN Arabic',
        url: 'https://20iptv.s3.us-east-1.amazonaws.com/bein1/720p/manifest.m3u8',
        streamType: 'hls',
        health: 'live',
        preferProxy: true,
        quality: 'HD',
      },
      {
        name: 'PEACOCK TV - AQ',
        url: 'https://otte.cache.aiv-cdn.net/cenc.mpd',
        streamType: 'dash',
        health: 'live',
        preferProxy: false,
        quality: 'HD',
      },
      {
        name: 'SM IPTV Live',
        url: 'https://playztv.pages.dev/sss/index.m3u8',
        streamType: 'hls',
        health: 'placeholder',
        preferProxy: false,
        quality: 'SD',
      },
    ];

    const ranked = rankResolvedChannels(channels);
    expect(ranked.map((c) => c.name)).toEqual([
      'PEACOCK TV - AQ',
      'BeIN Arabic',
      'SM IPTV Live',
      'BeIN Arabic HD',
    ]);
  });
});
