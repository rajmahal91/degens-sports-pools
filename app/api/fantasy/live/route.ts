import { NextResponse } from 'next/server';
import { unstable_cache } from 'next/cache';
import { requireUser } from '@/lib/auth';
import { getNFLProvider } from '@/lib/sports/provider';
import { calculateFullPprPoints } from '@/lib/sports/fantasy-scoring';

// Share upstream round data, never account or lineup data.
const fetchStats = unstable_cache(async (season: number, round: number) => {
  const provider = getNFLProvider();
  if (provider.name !== 'sportsdataio') throw new Error('Live stats feed unavailable');
  return provider.playerStatsByWeek(String(season), round, 'POST');
}, ['nfl-live-player-stats-v1'], { revalidate: 300 });

export async function GET(request: Request) {
  try {
    const { supabase, user } = await requireUser();
    const params = new URL(request.url).searchParams;
    const entryId = params.get('entryId');
    const roundId = params.get('roundId');
    if (!entryId || !roundId) return NextResponse.json({ error: 'Choose an entry and round.' }, { status: 400 });
    const { data: entry } = await supabase.from('entries').select('pool_id').eq('id', entryId).eq('user_id', user.id).maybeSingle();
    if (!entry) return NextResponse.json({ error: 'Entry not found.' }, { status: 403 });
    const [{ data: pool }, { data: round }] = await Promise.all([
      supabase.from('pools').select('sport,pool_type,season,scoring_settings').eq('id', entry.pool_id).single(),
      supabase.from('rounds').select('round_order').eq('id', roundId).eq('pool_id', entry.pool_id).single(),
    ]);
    if (pool?.sport !== 'NFL' || pool.pool_type !== 'PLAYOFF_FANTASY' || !round || ![1, 2, 3, 4].includes(round.round_order)) {
      return NextResponse.json({ error: 'Invalid playoff round.' }, { status: 400 });
    }
    const { data: picks, error } = await supabase.from('playoff_fantasy_picks').select('slot,athletes(provider_athlete_id)').eq('entry_id', entryId).eq('round_id', roundId);
    if (error) throw error;
    if (!picks?.length) return NextResponse.json({ rows: [] });
    const stats = await fetchStats(Number(pool.season), round.round_order);
    const byPlayer = new Map(stats.map(stat => [String(stat.athleteId), stat]));
    const rows = picks.map(pick => {
      const athlete = Array.isArray(pick.athletes) ? pick.athletes[0] : pick.athletes;
      const stat = byPlayer.get(String(athlete?.provider_athlete_id ?? ''));
      const points = stat ? calculateFullPprPoints(stat, pool.scoring_settings) : null;
      return { slot: pick.slot, points: Number.isFinite(points) ? points : null };
    });
    return NextResponse.json({ rows }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    const unauthenticated = error instanceof Error && error.message === 'UNAUTHENTICATED';
    return NextResponse.json({ error: unauthenticated ? 'Sign in to see your lineup.' : 'Live player stats are temporarily unavailable.' }, { status: unauthenticated ? 401 : 503 });
  }
}
