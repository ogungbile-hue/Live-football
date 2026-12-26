export type StreamType = 'hls' | 'dash' | 'flv' | 'mp4' | 'iframe';

export type StreamHealth = 'live' | 'unverified' | 'placeholder' | 'dead';

export interface Team {
  name: string;
  badge: string;
}

export interface StreamSource {
  source: string;
  id: string;
  url: string;
  label: string;
  quality?: string;
  streamType?: StreamType;
  isPlaceholder?: boolean;
  drm?: {
    kid: string;
    key: string;
  };
  headers?: Record<string, string>;
}

export interface Channel {
  name: string;
  url: string;
  proxiedUrl?: string;
  proxyUrl?: string;
  dashProxyBase?: string;
  preferProxy?: boolean;
  streamType?: StreamType;
  health?: StreamHealth;
  isPlaceholder?: boolean;
  provider?: string;
  quality?: string;
  drm?: {
    kid: string;
    key: string;
  };
  headers?: Record<string, string>;
}

export interface Match {
  id: string;
  title: string;
  sport: string;
  status: 'live' | 'upcoming' | 'finished';
  timestamp: number;
  tournament: string;
  country: string;
  priority: number;
  homeTeam: Team;
  awayTeam: Team;
  leagueLogo: string;
  poster: string;
  venue: string;
  note: string;
  sources: StreamSource[];
  fallbackChannels: { name: string; url: string }[];
  currentMinute: string;
  currentMinuteNumber: number;
  homeScore: number;
  awayScore: number;
}

export interface MatchStats {
  venue: string;
  leagueLogo: string;
  poster: string;
  boxscore: any;
  rosters: any;
  commentary: any;
}
