import { NextRequest, NextResponse } from 'next/server';
import { getMatchDetails, resolveAllStreams } from '@/lib/streamEngine';
import { createSignedProxyUrl, createOriginScopedProxyBase, detectStreamTypeFromUrl } from '@/lib/streamProxy';

export const dynamic = 'force-dynamic';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ matchId: string }> }
) {
  const { matchId } = await params;
  try {
    const match = await getMatchDetails(matchId);
    if (!match) {
      return NextResponse.json({ error: 'Match not found' }, { status: 404 });
    }

    const homeTeam = match.homeTeam?.name || '';
    const awayTeam = match.awayTeam?.name || '';

    const resolved = await resolveAllStreams(match.title, matchId, homeTeam, awayTeam, match);
    const primary = resolved.channels[0];

    return NextResponse.json({
      matchTitle: match.title,
      matchStatus: match.status,
      streams: resolved.channels || [],
      defaultUrl: resolved.proxiedUrl || resolved.url,
      isDirectHls: primary ? primary.streamType !== 'iframe' : false,
    });
  } catch (err: any) {
    const fallbackMatch = await getMatchDetails(matchId);
    if (fallbackMatch?.sources && fallbackMatch.sources.length > 0) {
      const fallbackChannels = fallbackMatch.sources.map((s, idx) => {
        const streamType = s.streamType || detectStreamTypeFromUrl(s.url);
        const proxyUrl = streamType !== 'iframe' ? createSignedProxyUrl(s.url, s.headers) : undefined;
        const dashProxyBase = streamType === 'dash' ? createOriginScopedProxyBase(s.url, s.headers) : undefined;
        const preferProxy = s.url.startsWith('http://') || Boolean(s.headers && Object.keys(s.headers).length > 0);
        return {
          name: s.label || `82 Server ${idx + 1}`,
          url: s.url,
          proxiedUrl: preferProxy && proxyUrl ? proxyUrl : s.url,
          proxyUrl,
          dashProxyBase,
          preferProxy,
          streamType,
          quality: s.quality || 'HD',
          drm: s.drm,
          headers: s.headers,
        };
      });
      return NextResponse.json({
        matchTitle: fallbackMatch.title,
        matchStatus: fallbackMatch.status,
        streams: fallbackChannels,
        defaultUrl: fallbackChannels[0].proxiedUrl || fallbackChannels[0].url,
        isDirectHls: fallbackChannels[0].streamType !== 'iframe',
      });
    }
    return NextResponse.json(
      { error: 'Failed to resolve stream routes: ' + err.message },
      { status: 500 }
    );
  }
}
