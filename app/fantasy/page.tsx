"use client";

import { useEffect, useState } from "react";

type Entry = { id: string; entry_name: string; pool_id: string; entry_status: string };
type Round = { id: string; pool_id: string; label: string; round_order: number };
type Player = { id: string; full_name: string; team_code: string; position: string; used: boolean; kickoff: string | null };
type FantasyPick = { entry_id: string; round_id: string; slot: string; athlete_id: string; athletes?: { id: string; name: string; team_code: string; position: string } | null };

const slots = ["QB", "RB1", "RB2", "WR1", "WR2", "TE"] as const;
const positionFor = (slot: string) => slot === "QB" ? "QB" : slot.startsWith("RB") ? "RB" : slot.startsWith("WR") ? "WR" : "TE";

export default function Fantasy() {
  const [entries, setEntries] = useState<Entry[]>([]), [rounds, setRounds] = useState<Round[]>([]), [entryId, setEntryId] = useState(""), [roundId, setRoundId] = useState(""), [players, setPlayers] = useState<Player[]>([]), [picks, setPicks] = useState<FantasyPick[]>([]), [teams, setTeams] = useState<string[]>([]), [roundStatus, setRoundStatus] = useState({ startsAt: null as string | null, locked: false }), [notice, setNotice] = useState(""), [loading, setLoading] = useState(true);

  const [loadedKey, setLoadedKey] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    fetch("/api/bootstrap").then((r) => r.json()).then((b) => {
      const fantasyPoolIds = new Set((b.pools || []).filter((p: any) => p.sport === "NFL" && p.pool_type === "PLAYOFF_FANTASY").map((p: any) => p.id));
      const nextEntries = (b.entries || []).filter((e: any) => fantasyPoolIds.has(e.pool_id));
      const nextRounds = (b.rounds || []).filter((r: any) => fantasyPoolIds.has(r.pool_id)).sort((a: Round, b: Round) => a.round_order - b.round_order);
      setEntries(nextEntries); setRounds(nextRounds); setPicks((b.fantasy || []).filter((p: FantasyPick) => nextEntries.some((e: Entry) => e.id === p.entry_id)));
      if (nextEntries[0]) setEntryId(nextEntries[0].id); if (nextRounds[0]) setRoundId(nextRounds[0].id); setLoading(false);
    }).catch(() => { setNotice("Could not load your playoff fantasy pool."); setLoading(false); });
  }, []);

  const entry = entries.find((item) => item.id === entryId);
  const entryRounds = rounds.filter((item) => item.pool_id === entry?.pool_id);
  const round = entryRounds.find((item) => item.id === roundId) || entryRounds[0];
  const entryPicks = picks.filter((pick) => pick.entry_id === entryId);
  const key = JSON.stringify([entry?.id, round?.id]);
  const ready = loadedKey === key;
  const selectedCount = picks.filter((pick) => pick.entry_id === entryId && pick.round_id === round?.id).length;

  useEffect(() => {
    if (!entry || !round) return;
    const controller = new AbortController();
    setLoadedKey("");
    setNotice("");
    fetch(`/api/fantasy/players?entryId=${encodeURIComponent(entry.id)}&roundId=${encodeURIComponent(round.id)}`, { signal: controller.signal })
      .then(async (r) => {
        const j = await r.json();
        if (controller.signal.aborted) return;
        if (!r.ok) throw new Error(j.error || "Could not load the playoff player pool.");
        setPlayers(j.players || []);
        setTeams(j.teams || []);
        setRoundStatus({ startsAt: j.round?.startsAt || null, locked: Boolean(j.round?.locked) });
        setLoadedKey(key);
      }).catch((error) => { if (!controller.signal.aborted) setNotice(error.message); });
    return () => controller.abort();
  }, [entry?.id, round?.id, key]);

  const usedInAnotherSlot = (id: string, slot: string) => entryPicks.some(
    (pick) => pick.athlete_id === id && (pick.round_id !== round?.id || pick.slot !== slot),
  );

  async function choose(slot: string, id: string) {
    const player = players.find((item) => item.id === id && item.position === positionFor(slot));
    if (!entry || !round || !ready || !player || saving || entry.entry_status !== "ACTIVE" || usedInAnotherSlot(id, slot) || roundStatus.locked) return;
    setSaving(true);
    setNotice("");
    try {
      const response = await fetch("/api/picks/fantasy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ entryId: entry.id, roundId: round.id, slot, athleteId: id }) });
      const body = await response.json();
      if (!response.ok) { setNotice(body.error || "Could not save player."); return; }
      setPicks((current) => [...current.filter((pick) => !(pick.entry_id === entry.id && pick.round_id === round.id && pick.slot === slot)), { entry_id: entry.id, round_id: round.id, slot, athlete_id: id, athletes: { id, name: player.full_name, team_code: player.team_code, position: player.position } }]);
      setNotice(`${player.full_name} saved to ${slot}.`);
    } catch { setNotice("Could not confirm the save. Check your connection and try again."); }
    finally { setSaving(false); }
  }

  const [live, setLive] = useState<{ key: string; rows: { slot: string; points: number | null }[]; unavailable: boolean } | null>(null);
  const liveKey = JSON.stringify([entry?.id, round?.id, entryPicks.filter(p => p.round_id === round?.id).map(p => p.athlete_id)]);
  useEffect(() => {
    if (!entry?.id || !round?.id || !selectedCount || !ready || !roundStatus.startsAt) return;
    const controller = new AbortController();
    const refresh = async () => {
      if (Date.now() < new Date(roundStatus.startsAt!).getTime()) return;
      try {
        const params = new URLSearchParams({ entryId: entry.id, roundId: round.id });
        const response = await fetch(`/api/fantasy/live?${params}`, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error("Stats unavailable");
        const data = await response.json();
        if (!controller.signal.aborted) setLive({ key: liveKey, rows: data.rows, unavailable: false });
      } catch {
        if (!controller.signal.aborted) setLive({ key: liveKey, rows: [], unavailable: true });
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 300000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [entry?.id, round?.id, selectedCount, liveKey, ready, roundStatus.startsAt]);
  const liveRows = live?.key === liveKey ? live.rows : [];
  const liveTotal = liveRows.some(row => row.points !== null) ? liveRows.reduce((sum, row) => sum + (row.points ?? 0), 0) : null;

  const lineupStatus = !ready ? "Loading round…" : roundStatus.locked ? "Locked" : !teams.length ? "Waiting for matchups" : selectedCount === slots.length ? "Lineup complete" : `${selectedCount} of ${slots.length} picks saved`;
  const deadline = ready && roundStatus.startsAt ? new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(new Date(roundStatus.startsAt)) : null;

  if (loading) return <main className="featurePage"><section className="featureShell"><div className="notice">Loading playoff fantasy…</div></section></main>;
  if (!entries.length) return <main className="featurePage"><header className="featureTop"><a href="/">← Home</a><b>NFL PLAYOFF FANTASY</b></header><section className="featureShell"><div className="featureHero"><span>FULL-PPR PLAYOFF POOL</span><h1>No playoff fantasy entry yet</h1><p>Join the NFL Playoff Fantasy pool first, then return here to build your lineups.</p></div><a className="primary" href="/join">Join a Pool</a></section></main>;

  return <main className="featurePage"><header className="featureTop"><a href="/">← Home</a><b>NFL PLAYOFF FANTASY</b><a href="/">Home</a></header><section className="featureShell"><div className="featureHero"><span>FULL PPR · QB · RB · RB · WR · WR · TE</span><h1>Build every playoff round</h1><p>Choose from the teams still alive in each round. Every player can be used once per entry for the entire postseason.</p></div><div className="fantasyRules"><strong>Scoring: full PPR</strong><span>1 point per reception · 1 point per 10 receiving/rushing yards · 1 point per 25 passing yards · TDs 4/6 · INT −2 · fumble lost −2</span></div><label className="fieldLabel">Entry<select className="textInput" value={entryId} disabled={saving} onChange={(e) => setEntryId(e.target.value)}>{entries.map((item) => <option key={item.id} value={item.id}>{item.entry_name}</option>)}</select></label><nav className="weekTabs" aria-label="Choose playoff round">{entryRounds.map((item) => <button type="button" disabled={saving} key={item.id} className={item.id === round?.id ? "weekActive" : ""} onClick={() => { setRoundId(item.id); setNotice(""); }}>{item.label}</button>)}</nav>{round && <div className="roundSummary"><strong>{round.label} · {lineupStatus}</strong><span>{deadline ? `${roundStatus.locked ? "Locked at" : "Locks at"} ${deadline}` : "Lock time pending"}</span></div>}<div className="lineupSlots">{slots.map((item) => {
    const pick = entryPicks.find((p) => p.round_id === round?.id && p.slot === item);
    const options = ready ? players.filter((p) => p.position === positionFor(item)) : [];
    return <label className="fieldLabel" key={item}>{item}
      <select className="textInput" value={pick?.athlete_id || ""} disabled={!ready || saving || roundStatus.locked || entry?.entry_status !== "ACTIVE" || !options.length} onChange={(event) => void choose(item, event.target.value)}>
        <option value="" disabled>Select player</option>
        {pick && !options.some((p) => p.id === pick.athlete_id) && <option value={pick.athlete_id}>{pick.athletes?.name || "Saved player"}</option>}
        {options.map((player) => {
          const used = usedInAnotherSlot(player.id, item);
          return <option key={player.id} value={player.id} disabled={used}>{player.full_name} · {player.team_code}{used ? " — Already used" : ""}</option>;
        })}
      </select>
    </label>;
  })}</div>{ready && roundStatus.locked && <div className="warning">This round is locked because playoff games have started.</div>}{ready && !players.length && <div className="notice">No players are available for this round yet.</div>}{notice && <div className="notice">{notice}</div>}{live?.key === liveKey && <section className="fantasyRules" aria-label="Live lineup scoring">
    <strong>Live lineup · Provisional{liveTotal !== null ? ` · ${liveTotal.toFixed(2)} PPR` : ""}</strong>
    {live.unavailable ? <span>Live stats are temporarily unavailable.</span> : slots.map(slot => {
      const pick = entryPicks.find(p => p.round_id === round?.id && p.slot === slot);
      if (!pick) return null;
      const points = liveRows.find(row => row.slot === slot)?.points;
      return <span key={slot}>{slot} · {pick.athletes?.name || "Saved player"} · {points == null ? "Awaiting stats" : `${points.toFixed(2)} PPR`}</span>;
    })}
    <small>Checks for updates every five minutes. Official standings are unchanged.</small>
  </section>}<div className="roundProgress"><strong>{selectedCount}/6 slots filled</strong><span>{new Set(entryPicks.map((pick) => pick.athlete_id)).size} players saved across the postseason.</span></div></section></main>;
}
