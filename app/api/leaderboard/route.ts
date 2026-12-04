import { createAdminClient } from '@/lib/supabase/admin';
import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";

type StandingRow = {
  entryId: string;
  name: string;
  rank: number;
  status: string;
  score: number;
  detail: string;
  alive?: boolean;
  picks?: Array<{
    week: number;
    teamCode: string | null;
    locked: boolean;
    result: "WIN" | "LOSS" | "PENDING";
  }>;
};

type LeaderboardEntry = {
  entry_id: string;
  entry_name: string;
  entry_status: string;
  score: number | string | null;
  secondary_value: number | null;
};

type PickemWeeklyEntry = {
  entry_id: string;
  entry_name: string;
  weekly_score: number;
  weekly_graded: number;
  total_score: number;
  total_graded: number;
};

type SurvivorGridEntry = {
  entry_id: string;
  entry_name: string;
  entry_status: string;
  picks: StandingRow["picks"];
};

function rankRows(rows: Omit<StandingRow, "rank">[]) {
  let priorKey = "";
  let priorRank = 0;
  return rows.map((row, index) => {
    const key = `${row.alive ?? ""}:${row.score}`;
    if (key !== priorKey) priorRank = index + 1;
    priorKey = key;
    return { ...row, rank: priorRank };
  });
}

export async function GET(request: Request) {
  try {
    const { supabase, user } = await requireUser();
    const params = new URL(request.url).searchParams;
    const poolId = params.get("poolId");
    const requestedWeek = params.get("week");
    const week = requestedWeek === null ? null : Number(requestedWeek);
    if (!poolId) return NextResponse.json({ error: "Choose a pool." }, { status: 400 });
    if (week !== null && (!Number.isInteger(week) || week < 1 || week > 18)) {
      return NextResponse.json({ error: "Week must be between 1 and 18." }, { status: 400 });
    }

    // This user-scoped lookup is the access check. Pool RLS only returns leagues
    // the signed-in user belongs to or manages.
    const { data: pool, error: poolError } = await supabase
      .from("pools")
      .select("id,name,pool_type")
      .eq("id", poolId)
      .single();
    if (poolError || !pool) return NextResponse.json({ error: "Pool not found or access denied." }, { status: 403 });

    if (pool.pool_type === "SURVIVOR") {
      const { data: gridData, error: gridError } = await supabase.rpc(
        "get_survivor_grid_rows",
        { p_pool_id: pool.id },
      );
      if (gridError) {
        console.error("Survivor grid query failed", gridError);
        throw new Error(gridError.message);
      }
      const prepared = ((gridData || []) as SurvivorGridEntry[])
        .map((entry) => {
          const picks = Array.isArray(entry.picks) ? entry.picks : [];
          const wins = picks.filter((pick) => pick.result === "WIN").length;
          const loss = picks.find((pick) => pick.result === "LOSS");
          const alive = entry.entry_status === "ACTIVE";
          return {
            entryId: entry.entry_id,
            name: entry.entry_name,
            status: alive ? "Alive" : "Eliminated",
            score: wins,
            detail: alive
              ? `${wins} win${wins === 1 ? "" : "s"}`
              : loss
                ? `Out in Week ${loss.week}`
                : "Eliminated",
            alive,
            picks,
          };
        })
        .sort(
          (a, b) =>
            Number(b.alive) - Number(a.alive) ||
            b.score - a.score ||
            a.name.localeCompare(b.name),
        );
      return NextResponse.json({
        pool: { id: pool.id, name: pool.name, type: pool.pool_type },
        rows: rankRows(prepared),
      });
    }

    if (pool.pool_type === "PICKEM" && week !== null) {
      const { data: weeklyData, error: weeklyError } = await supabase.rpc(
        "get_pickem_weekly_rows",
        { p_pool_id: pool.id, p_week: week },
      );
      if (weeklyError) {
        console.error("weekly Pick'em leaderboard query failed", weeklyError);
        throw new Error(weeklyError.message);
      }
      const prepared = ((weeklyData || []) as PickemWeeklyEntry[])
        .map((entry) => ({
          entryId: entry.entry_id,
          name: entry.entry_name,
          status: "Points",
          score: Number(entry.weekly_score || 0),
          detail: `${Number(entry.weekly_score || 0)} Week ${week} point${Number(entry.weekly_score || 0) === 1 ? "" : "s"} · ${Number(entry.total_score || 0)} season point${Number(entry.total_score || 0) === 1 ? "" : "s"}`,
        }))
        .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
      return NextResponse.json({
        pool: { id: pool.id, name: pool.name, type: pool.pool_type },
        week,
        rows: rankRows(prepared),
      });
    }

    const { data, error: standingsError } = await supabase.rpc("get_leaderboard_rows", { p_pool_id: pool.id });
    if (standingsError) {
      console.error("leaderboard query failed", standingsError);
      throw new Error(standingsError.message);
    }

    const entries = (data || []) as LeaderboardEntry[];
    if (!entries.length) {
      return NextResponse.json({ pool: { id: pool.id, name: pool.name, type: pool.pool_type }, rows: [] });
    }

    let rows: StandingRow[] = [];
    if (pool.pool_type === "PICKEM") {
      const prepared = entries.map((entry) => {
        const correct = Number(entry.score || 0);
        const graded = Number(entry.secondary_value || 0);
        return {
          entryId: entry.entry_id,
          name: entry.entry_name,
          status: "Points",
          score: correct,
          detail: `${correct} point${correct === 1 ? "" : "s"} · ${graded} graded pick${graded === 1 ? "" : "s"}`,
        };
      }).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
      rows = rankRows(prepared);
    } else if (pool.pool_type === "PLAYOFF_FANTASY") {
      if (week !== null && week > 4) return NextResponse.json({ error: "Choose a playoff round from 1 to 4." }, { status: 400 });
      // Get authorized entry IDs from the existing access-checked RPC above.
      // The privileged read only handles those entries and rounds in this pool.
      const admin = createAdminClient();
      const { data: rounds, error: roundError } = await admin.from("rounds").select("id,round_order").eq("pool_id", pool.id);
      if (roundError) throw roundError;
      const ids = entries.map(entry => entry.entry_id);
      const roundOrders = new Map((rounds || []).map(row => [row.id, Number(row.round_order)]));
      const totals = new Map<string, { points: number; graded: number; count: number; roundPoints: number; roundGraded: number; roundCount: number }>();
      const mine = new Set<string>();
      for (let offset = 0; offset < ids.length; offset += 25) {
        const batch = ids.slice(offset, offset + 25);
        const [{ data: picks, error: picksError }, { data: owned, error: ownedError }] = await Promise.all([
          admin.from("playoff_fantasy_picks").select("entry_id,round_id,athlete_id,playoff_official_scores(athlete_id,points)").in("entry_id", batch),
          supabase.from("entries").select("id").eq("pool_id", pool.id).eq("user_id", user.id).in("id", batch),
        ]);
        if (picksError || ownedError) throw picksError || ownedError;
        for (const own of owned || []) mine.add(own.id);
        for (const pick of picks || []) {
          if (!roundOrders.has(pick.round_id)) continue;
          const total = totals.get(pick.entry_id) || { points: 0, graded: 0, count: 0, roundPoints: 0, roundGraded: 0, roundCount: 0 };
          const score = Array.isArray(pick.playoff_official_scores) ? pick.playoff_official_scores[0] : pick.playoff_official_scores;
          const graded = score?.athlete_id === pick.athlete_id && score?.points != null;
          total.count++;
          if (graded) { total.points += Number(score.points); total.graded++; }
          if (roundOrders.get(pick.round_id) === week) {
            total.roundCount++;
            if (graded) { total.roundPoints += Number(score.points); total.roundGraded++; }
          }
          totals.set(pick.entry_id, total);
        }
      }
      const prepared = entries.map(entry => {
        const t = totals.get(entry.entry_id);
        const graded = (week === null ? t?.graded : t?.roundGraded) ?? 0;
        const count = (week === null ? t?.count : t?.roundCount) ?? 0;
        const total = t?.graded ? Number(t.points.toFixed(2)) : null;
        const roundPoints = t?.roundGraded ? Number(t.roundPoints.toFixed(2)) : null;
        const status = !count ? "No picks" : !graded ? "Awaiting scoring" : graded < count ? "Partially graded" : week === null ? "Graded to date" : "Final";
        return { entryId: entry.entry_id, name: entry.entry_name, ownEntry: mine.has(entry.entry_id), status, total, roundPoints };
      }).sort((a,b) => Number(b.total !== null) - Number(a.total !== null) || (b.total ?? 0) - (a.total ?? 0) || a.name.localeCompare(b.name));
      let rank = 0;
      return NextResponse.json({ pool: { id: pool.id, name: pool.name, type: pool.pool_type }, rows: prepared.map((row,index) => {
        if (index === 0 || prepared[index-1].total !== row.total) rank = index+1;
        return { ...row, rank: row.total === null ? null : rank, score: row.total, detail: row.total === null ? "No graded playoff points" : `Playoff total: ${row.total.toFixed(2)} PPR` };
      }) });
    }

    return NextResponse.json({ pool: { id: pool.id, name: pool.name, type: pool.pool_type }, rows });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not load standings.";
    return NextResponse.json({ error: message }, { status: message === "UNAUTHENTICATED" ? 401 : 500 });
  }
}
