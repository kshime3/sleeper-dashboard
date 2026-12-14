// Logic: the Playoffs tab — standings with each league's tiebreaker, "paths to the playoffs"
// (playoff odds from simulating the rest of the regular season many times), and brackets.
//
// A league here is described by a simple "season" object, built from Sleeper or ESPN data:
// {
//   teams:    [{ rid, name, owner, w, l, t, pf, scores: [weekly points so far], mine }],
//   remaining:[{ week, games: [[ridA, ridB], ...], partial: { rid: { pts, share } } | null }],
//   median:   true if every week also gives a win/loss vs the league median,
//   tiebreak: 'pf' (points scored) or 'h2h' (head-to-head, then points),
//   h2h:      { 'a|b': wins of a over b } from games already played,
//   spots:    number of playoff teams, byes: teams that skip round 1
// }

// ---------- Standings with tiebreakers ----------
function rankTeams(teams, tiebreak, h2h) {
  const pct = t => t.w + t.t / 2;
  const byPf = (a, b) => b.pf - a.pf;
  const sorted = teams.slice().sort((a, b) => pct(b) - pct(a) || byPf(a, b));
  if (tiebreak !== 'h2h') return sorted;
  // Head-to-head (how ESPN does it): among the tied teams, the best record against the others
  // (then points scored) takes the next seed; then it's worked out again for the teams left.
  const out = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j < sorted.length && pct(sorted[j]) === pct(sorted[i])) j++;
    let left = sorted.slice(i, j);
    const group = [];
    while (left.length) {
      const hp = {};
      for (const a of left) {
        let w = 0, g = 0;
        for (const b of left) {
          if (a === b) continue;
          const aw = h2h[a.rid + '|' + b.rid] || 0, bw = h2h[b.rid + '|' + a.rid] || 0;
          w += aw; g += aw + bw;
        }
        hp[a.rid] = g ? w / g : 0.5;
      }
      const best = left.slice().sort((a, b) => hp[b.rid] - hp[a.rid] || byPf(a, b))[0];
      group.push(best);
      left = left.filter(t => t !== best);
    }
    out.push(...group);
    i = j;
  }
  return out;
}

// Playoff order with a league's own rules on top of the standings. Some leagues (set in
// CONFIG.leagueNotes: playoffPointsSpots) give their last playoff spot(s) to the most points
// scored among the teams that missed out by record.
function playoffOrder(teams, season, h2h) {
  const base = rankTeams(teams, season.tiebreak, h2h || season.h2h);
  const k = season.pointsSpots || 0;
  if (!k) return base;
  const byRecord = Math.max(0, season.spots - k);
  const rest = base.slice(byRecord);
  const wild = rest.slice().sort((a, b) => b.pf - a.pf).slice(0, k);
  return base.slice(0, byRecord).concat(wild, rest.filter(t => !wild.includes(t)));
}

function byesFor(spots) {
  // Smallest bracket size (power of two) that fits, minus the teams in it = byes (6 teams -> 2 byes)
  let size = 1;
  while (size < spots) size *= 2;
  return size - spots;
}

// ---------- Simulation ----------
function makeRng(seed) {
  // Small fast seeded random generator, so results don't jump around each time you open the tab.
  let s = seed >>> 0;
  return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function normal(rng) {
  const u = Math.max(rng(), 1e-12), v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function scoringModel(team) {
  const xs = (team.scores || []).filter(x => x > 0);
  const avg = xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 100;
  const sd = xs.length > 2 ? Math.sqrt(xs.reduce((a, b) => a + (b - avg) ** 2, 0) / (xs.length - 1)) : CONFIG.playoffs.defaultSpread;
  return { avg, sd: Math.max(sd, CONFIG.playoffs.minSpread) };
}

// Play out the rest of the regular season many times.
// Returns odds for every team, and for YOUR team: odds by how many games you win, and this week's rooting guide.
function simulateSeason(season) {
  const n = CONFIG.playoffs.simulations;
  const rng = makeRng(CONFIG.playoffs.seed);
  const model = {};
  for (const t of season.teams) model[t.rid] = scoringModel(t);
  const me = season.teams.find(t => t.mine);
  const tally = {};
  for (const t of season.teams) tally[t.rid] = { in: 0, bye: 0, seeds: new Array(season.teams.length + 1).fill(0) };
  const myGames = [];
  for (const wk of season.remaining) for (const g of wk.games) if (me && g.includes(me.rid)) myGames.push(wk.week);
  const byMyWins = {}; // my H2H wins in remaining games -> { n, in }
  const first = season.remaining[0];
  const rooting = first ? first.games.filter(g => !me || !g.includes(me.rid)).map(g => ({ a: g[0], b: g[1], aWins: 0, aIn: 0, bIn: 0 })) : [];
  let meWinNow = { n: 0, in: 0 }, meLoseNow = { n: 0, in: 0 };

  for (let it = 0; it < n; it++) {
    const rec = {};
    for (const t of season.teams) rec[t.rid] = { rid: t.rid, w: t.w, l: t.l, t: t.t, pf: t.pf };
    const h2h = Object.assign({}, season.h2h);
    let myWins = 0, myWonFirst = null;
    const firstResults = [];
    season.remaining.forEach((wk, wi) => {
      const pts = {};
      for (const t of season.teams) {
        const m = model[t.rid];
        const p = wk.partial && wk.partial[t.rid];
        // A week already under way: points so far + the expected rest (with less uncertainty)
        pts[t.rid] = p ? p.pts + Math.max(0, m.avg * p.share + normal(rng) * m.sd * Math.sqrt(p.share)) : Math.max(0, m.avg + normal(rng) * m.sd);
        rec[t.rid].pf += pts[t.rid];
      }
      for (const [a, b] of wk.games) {
        if (b == null) continue;
        const aw = pts[a] > pts[b];
        rec[aw ? a : b].w++; rec[aw ? b : a].l++;
        const key = (aw ? a : b) + '|' + (aw ? b : a);
        h2h[key] = (h2h[key] || 0) + 1;
        if (me && (a === me.rid || b === me.rid)) {
          const iWon = (a === me.rid) === aw;
          if (iWon) myWins++;
          if (wi === 0) myWonFirst = iWon;
        }
        if (wi === 0) firstResults.push(aw);
      }
      if (season.median) {
        const vals = season.teams.map(t => pts[t.rid]).sort((x, y) => x - y);
        const mid = (vals[Math.floor((vals.length - 1) / 2)] + vals[Math.ceil((vals.length - 1) / 2)]) / 2;
        for (const t of season.teams) { if (pts[t.rid] > mid) rec[t.rid].w++; else rec[t.rid].l++; }
      }
    });
    const order = playoffOrder(Object.values(rec), season, h2h);
    order.forEach((r, i) => {
      const tt = tally[r.rid];
      tt.seeds[i + 1]++;
      if (i < season.spots) tt.in++;
      if (i < season.byes) tt.bye++;
    });
    if (me) {
      const iIn = order.findIndex(r => r.rid === me.rid) < season.spots;
      const b = byMyWins[myWins] = byMyWins[myWins] || { n: 0, in: 0, bye: 0 };
      b.n++; if (iIn) b.in++;
      if (myWonFirst === true) { meWinNow.n++; if (iIn) meWinNow.in++; }
      if (myWonFirst === false) { meLoseNow.n++; if (iIn) meLoseNow.in++; }
      let k = 0;
      for (const [a, b2] of (first ? first.games : [])) {
        if (b2 == null) continue;
        const aw = firstResults[k++];
        if (me && (a === me.rid || b2 === me.rid)) continue;
        const r = rooting.find(x => x.a === a && x.b === b2);
        if (!r) continue;
        if (aw) { r.aWins++; if (iIn) r.aIn++; } else if (iIn) r.bIn++;
      }
    }
  }
  const odds = {};
  for (const t of season.teams) {
    const tt = tally[t.rid];
    const seeds = tt.seeds.map(x => x / n);
    const likely = seeds.reduce((best, p, s) => (p > seeds[best] ? s : best), 1);
    odds[t.rid] = { in: tt.in / n, bye: tt.bye / n, seeds, likelySeed: likely };
  }
  // Rooting guide: how much each other game this week changes YOUR odds
  const guide = rooting.map(r => {
    const bWins = n - r.aWins;
    const pa = r.aWins ? r.aIn / r.aWins : 0, pb = bWins ? r.bIn / bWins : 0;
    return { a: r.a, b: r.b, rootFor: pa >= pb ? r.a : r.b, against: pa >= pb ? r.b : r.a, swing: Math.abs(pa - pb) };
  }).filter(g => g.swing >= CONFIG.playoffs.rootingMinSwing).sort((x, y) => y.swing - x.swing);
  return {
    odds, guide,
    byMyWins: Object.keys(byMyWins).map(Number).sort((a, b) => b - a).map(w => ({ wins: w, of: myGames.length, chance: byMyWins[w].in / byMyWins[w].n, freq: byMyWins[w].n / n })),
    thisWeek: me && first && first.games.some(g => g.includes(me.rid)) ? { win: meWinNow.n ? meWinNow.in / meWinNow.n : 0, lose: meLoseNow.n ? meLoseNow.in / meLoseNow.n : 0, week: first.week } : null,
  };
}

// Sure things, worked out exactly (not by simulation): clinched / eliminated.
function playoffStatus(season) {
  const me = season.teams.find(t => t.mine);
  if (!me) return null;
  const gamesLeft = rid => season.remaining.reduce((a, wk) => a + wk.games.filter(g => g.includes(rid) && g[1] != null).length + (season.median ? 1 : 0), 0);
  const cur = t => t.w + t.t / 2;
  const myMax = cur(me) + gamesLeft(me.rid), myMin = cur(me);
  const others = season.teams.filter(t => t !== me);
  // Eliminated: at least `spots` teams already have more wins than your best possible finish
  if (season.pointsSpots) { // a points spot can't be ruled in or out exactly; only a sure top spot by record counts
    const couldCatch = others.filter(t => cur(t) + gamesLeft(t.rid) >= myMin).length;
    return couldCatch < season.spots - season.pointsSpots ? 'clinched' : 'alive';
  }
  const surelyAbove = others.filter(t => cur(t) > myMax).length;
  if (surelyAbove >= season.spots) return 'eliminated';
  // Clinched: fewer than `spots` teams could possibly reach (or tie) your current total
  const couldCatch = others.filter(t => cur(t) + gamesLeft(t.rid) >= myMin).length;
  if (couldCatch < season.spots) return 'clinched';
  return 'alive';
}

// ---------- Brackets ----------
// A bracket for the screen: { projected, rounds: [{ label, week, games: [game] }], byes: [team], place: [game], consolation: [game] }
// game: { t1, t2 (each { rid, seed, name, pts } or { tbd: 'Winner of …' }), winner rid, label }

function roundLabel(r, total) {
  if (r === total) return 'Championship';
  if (r === total - 1) return 'Semifinals';
  if (r === total - 2) return 'Quarterfinals';
  return 'Round ' + r;
}

// Sleeper publishes winners/losers brackets (projected from current standings until the playoffs start).
function sleeperBracket(bracket, ctx) {
  if (!bracket || !bracket.length) return null;
  const { names, seeds, weekPts, startWeek, projected, roundType, consolation } = ctx;
  const rounds = Math.max(...bracket.map(m => m.r));
  // Which NFL weeks each round covers (Sleeper: 0 = one week each, 1 = two-week final, 2 = two weeks each)
  const weeksOf = r => {
    const two = roundType === 2 || (roundType === 1 && r === rounds);
    const first = startWeek + (roundType === 2 ? (r - 1) * 2 : r - 1);
    return two ? [first, first + 1] : [first];
  };
  const ptsOf = (rid, r) => {
    const ws = weeksOf(r).filter(w => weekPts[w] && weekPts[w][rid] != null);
    return ws.length ? ws.reduce((a, w) => a + weekPts[w][rid], 0) : null;
  };
  const team = (rid, from, r) => {
    if (rid != null) return { rid, seed: seeds[rid], name: names[rid] || 'Team ' + rid, pts: ptsOf(rid, r) };
    if (from) {
      const k = from.w != null ? 'w' : 'l';
      const src = bracket.find(m => m.m === from[k]);
      const known = src && [src.t1, src.t2].find(x => x != null);
      const who = src && src.t1 != null && src.t2 != null ? names[src.t1] + ' / ' + names[src.t2]
        : known != null ? names[known] + '\'s game' : roundLabel(src ? src.r : 1, rounds).toLowerCase() + ' game';
      return { tbd: (k === 'w' ? 'Winner of ' : 'Loser of ') + who };
    }
    return { tbd: r > 1 ? 'Round ' + (r - 1) + ' winner' : 'TBD' };
  };
  const out = { projected, rounds: [], place: [], byes: [] };
  for (let r = 1; r <= rounds; r++) {
    const games = bracket.filter(m => m.r === r && (consolation || !m.p || m.p === 1)).map(m => ({
      m: m.m, t1: team(m.t1, m.t1_from, r), t2: team(m.t2, m.t2_from, r), winner: m.w,
      label: consolation && m.p ? (m.p === 1 ? 'Consolation final' : ordinal(m.p) + ' consolation game') : '',
    }));
    out.rounds.push({ label: consolation ? 'Round ' + r : roundLabel(r, rounds), weeks: weeksOf(r), games });
  }
  if (consolation) return out;
  for (const m of bracket.filter(m => m.p && m.p > 1)) {
    out.place.push({ label: ordinal(m.p) + '-place game', weeks: weeksOf(m.r), t1: team(m.t1, m.t1_from, m.r), t2: team(m.t2, m.t2_from, m.r), winner: m.w });
  }
  // Teams that skip round 1: in round 2 directly, not coming from a round-1 game
  for (const m of bracket.filter(m => m.r === 2 && !m.p)) {
    if (m.t1 != null && !m.t1_from) out.byes.push({ rid: m.t1, seed: seeds[m.t1], name: names[m.t1] });
    if (m.t2 != null && !m.t2_from) out.byes.push({ rid: m.t2, seed: seeds[m.t2], name: names[m.t2] });
  }
  out.byes.sort((a, b) => (a.seed || 99) - (b.seed || 99));
  return out;
}

// Projected bracket from seeds (ESPN before its playoffs start): standard fixed bracket, top seeds get byes.
function projectedBracket(order, spots, startWeek, names) {
  const byes = byesFor(spots);
  const seedTeam = s => { const t = order[s - 1]; return t ? { rid: t.rid, seed: s, name: names[t.rid] || t.name } : { tbd: 'Seed ' + s }; };
  let size = 1; while (size < spots) size *= 2;
  const totalRounds = Math.log2(size);
  // Standard bracket order (1 v 8, 4 v 5, 2 v 7, 3 v 6 …)
  let slots = [1];
  while (slots.length < size) slots = slots.flatMap(s => [s, slots.length * 2 + 1 - s]);
  const out = { projected: true, rounds: [], place: [], byes: [] };
  let current = slots.map(s => (s <= spots ? seedTeam(s) : null));
  for (let r = 1; r <= totalRounds; r++) {
    const games = [], next = [];
    for (let i = 0; i < current.length; i += 2) {
      const a = current[i], b = current[i + 1];
      if (a && !b) { if (r === 1) out.byes.push(a); next.push(a); continue; }
      if (b && !a) { if (r === 1) out.byes.push(b); next.push(b); continue; }
      const label = x => x.tbd ? x.tbd : '#' + x.seed + ' ' + x.name;
      games.push({ t1: a, t2: b });
      next.push({ tbd: 'Winner of ' + label(a) + ' / ' + label(b) });
    }
    out.rounds.push({ label: roundLabel(r, totalRounds), weeks: [startWeek + r - 1], games });
    current = next;
  }
  return out;
}

// ESPN once its playoffs are under way: matchups marked WINNERS_BRACKET / LOSERS_CONSOLATION_LADDER etc.
function espnBracket(schedule, startWeek, names, seeds) {
  const po = (schedule || []).filter(m => m.playoffTierType && m.playoffTierType !== 'NONE');
  if (!po.length) return null;
  const tm = side => side ? { rid: side.teamId, seed: seeds[side.teamId], name: names[side.teamId], pts: side.totalPoints } : { tbd: 'TBD' };
  const make = tier => {
    const games = po.filter(m => m.playoffTierType === tier);
    const weeks = [...new Set(games.map(m => m.matchupPeriodId))].sort((a, b) => a - b);
    return weeks.map((w, i) => ({
      label: tier === 'WINNERS_BRACKET' ? roundLabel(i + 1, weeks.length) : 'Week ' + w, weeks: [w],
      games: games.filter(m => m.matchupPeriodId === w).map(m => ({
        t1: tm(m.home), t2: tm(m.away), winner: m.winner === 'HOME' ? m.home.teamId : m.winner === 'AWAY' && m.away ? m.away.teamId : null,
      })),
    }));
  };
  const winners = make('WINNERS_BRACKET');
  const cons = [].concat(...['WINNERS_CONSOLATION_LADDER', 'LOSERS_CONSOLATION_LADDER'].map(make));
  return { projected: false, rounds: winners, place: [], byes: [], consolation: cons.length ? { rounds: cons, place: [], byes: [] } : null };
}

// ---------- Building the "season" from league data ----------
// How much of a team's week is still to play: 1 = nobody has played yet, 0 = everyone is done.
function shareLeft(starters, players, games) {
  const ids = (starters || []).filter(id => id && id !== '0');
  if (!ids.length || !games) return 1;
  let left = 0;
  for (const id of ids) {
    const g = gameFor(games, players[id]);
    if (g) left += g.state === 'pre' ? 1 : g.state === 'in' ? 0.5 : 0;
  }
  return left / ids.length;
}

// Works for Sleeper and ESPN leagues alike (ESPN weeks come in the same shape via espnMatchups).
// weekly: { week: matchups[] } for every regular-season week; counted: weeks already in the records.
function buildSeason(ctx) {
  const { league, rosters, users, weekly, counted, regEnd, curWeek, players, games, userId } = ctx;
  const teams = rosters.map(r => {
    const rec = recordOf(r);
    return { rid: r.roster_id, name: teamName(users, r), w: rec.wins, l: rec.losses, t: (r.settings || {}).ties || 0, pf: rec.pts, scores: [], mine: isMine(r, userId) };
  });
  const byRid = Object.fromEntries(teams.map(t => [t.rid, t]));
  const pairs = ms => {
    const g = {};
    for (const m of ms || []) if (m.matchup_id != null) (g[m.matchup_id] = g[m.matchup_id] || []).push(m);
    return Object.values(g).filter(x => x.length === 2);
  };
  const h2h = {};
  for (let w = 1; w <= counted; w++) {
    for (const m of weekly[w] || []) if (byRid[m.roster_id] && m.points > 0) byRid[m.roster_id].scores.push(m.points);
    for (const [a, b] of pairs(weekly[w])) {
      if (a.points === b.points) continue;
      const [win, lose] = a.points > b.points ? [a, b] : [b, a];
      const k = win.roster_id + '|' + lose.roster_id;
      h2h[k] = (h2h[k] || 0) + 1;
    }
  }
  const remaining = [];
  for (let w = counted + 1; w <= regEnd; w++) {
    const ms = weekly[w] || [];
    let partial = null;
    if (w === curWeek && ms.some(m => m.points > 0)) {
      partial = {};
      for (const m of ms) partial[m.roster_id] = { pts: m.points || 0, share: shareLeft(m.starters, players, games) };
    }
    remaining.push({ week: w, games: pairs(ms).map(([a, b]) => [a.roster_id, b.roster_id]), partial });
  }
  const spots = Math.min(league.settings.playoff_teams || 0, teams.length);
  return { teams, remaining, median: !!ctx.median, tiebreak: ctx.tiebreak || 'pf', pointsSpots: ctx.pointsSpots || 0, h2h, spots, byes: byesFor(spots), startWeek: regEnd + 1 };
}

// Everything the Playoffs tab shows for one league.
function analyzePlayoffs(season) {
  const sim = season.remaining.length ? simulateSeason(season) : null;
  const order = playoffOrder(season.teams, season);
  const me = season.teams.find(t => t.mine);
  let status = playoffStatus(season);
  const odds = {};
  order.forEach((t, i) => {
    // Regular season over: odds are simply where you finished.
    odds[t.rid] = sim ? sim.odds[t.rid] : { in: i < season.spots ? 1 : 0, bye: i < season.byes ? 1 : 0, likelySeed: i + 1 };
  });
  if (me && odds[me.rid]) {
    if (status === 'alive' && odds[me.rid].in >= 1) status = 'likely';     // never missed in 10,000 tries, but not a sure thing yet
    if (status === 'alive' && odds[me.rid].in <= 0) status = 'longshot';
  }
  return {
    order, odds, status, me, sim, season,
    seedNow: me ? order.indexOf(me) + 1 : null,
    weeksLeft: season.remaining.map(w => w.week),
  };
}

// ---------- Loading (a few small downloads per league; finished weeks are saved on the phone) ----------
// Returns { an (analyzePlayoffs), bracket, consolation, startWeek, names }
async function loadPlayoffs(league, d, ctx) {
  const { week, players, games, userId } = ctx;
  const names = {};
  for (const r of d.rosters) names[r.roster_id] = teamName(d.users, r);
  let season, bracket = null, consolation = null;

  if (isEspn(league)) {
    await loadEspnExtras(league); // tiebreaker rule (and scoring, shared with Trade/Waivers)
    const sum = league.espn;
    const regEnd = sum.regWeeks;
    const weekly = {};
    for (let w = 1; w <= regEnd; w++) weekly[w] = w === sum.week ? d.matchups : espnMatchups(sum, d.rosters, w);
    let counted = 0;
    for (let w = 1; w <= regEnd; w++) {
      const gs = sum.schedule.filter(g => g.w === w);
      if (gs.length && gs.every(g => g.winner && g.winner !== 'UNDECIDED')) counted = w; else break;
    }
    // Two results a week (vs opponent + vs the league median)? Records then hold about twice as many games.
    const t0 = sum.teams[0] || { w: 0, l: 0, t: 0 };
    const median = counted > 0 && (t0.w + t0.l + t0.t) >= counted * 1.5;
    season = buildSeason({ league, rosters: d.rosters, users: d.users, weekly, counted, regEnd, curWeek: sum.week, players, games, userId,
      median, tiebreak: league.espnSeedRule === 'H2H_RECORD' ? 'h2h' : 'pf' });
    const seeds = {};
    for (const t of sum.teams) if (t.seed) seeds[t.id] = t.seed;
    if (sum.week > regEnd) {
      const raw = await cachedJSON(CONFIG.espn.relay + '/league/' + league.season + '/' + league.espnId + '?view=mMatchupScore').catch(() => null);
      const b = raw && espnBracket(raw.schedule, regEnd + 1, names, seeds);
      if (b) { bracket = b; consolation = b.consolation; }
    }
    if (!bracket) {
      const an0 = analyzePlayoffs(season);
      const order = Object.keys(seeds).length ? sum.teams.slice().sort((a, b) => (a.seed || 99) - (b.seed || 99)).map(t => ({ rid: t.id, name: names[t.id] })) : an0.order;
      bracket = projectedBracket(order, season.spots, regEnd + 1, names);
    }
  } else {
    const st = league.settings || {};
    const regEnd = (st.playoff_week_start || 15) - 1;
    const counted = Math.min(st.last_scored_leg != null ? st.last_scored_leg : week - 1, regEnd);
    const base = SLEEPER + '/league/' + league.league_id;
    const weeks = [];
    for (let w = 1; w <= Math.max(regEnd, week); w++) weeks.push(w);
    const weekly = {};
    await inBatches(weeks, 6, async w => {
      weekly[w] = w === week ? d.matchups : await (w <= counted ? savedFirstJSON : cachedJSON)(base + '/matchups/' + w).catch(() => []);
    });
    season = buildSeason({ league, rosters: d.rosters, users: d.users, weekly, counted, regEnd, curWeek: week, players, games, userId,
      median: st.league_average_match === 1, tiebreak: 'pf', pointsSpots: (CONFIG.leagueNotes[league.name] || {}).playoffPointsSpots || 0 });
    const [wb, lb] = await Promise.all([getJSON(base + '/winners_bracket').catch(() => null), getJSON(base + '/losers_bracket').catch(() => null)]);
    const seeds = {};
    playoffOrder(season.teams, season).forEach((t, i) => { seeds[t.rid] = i + 1; });
    const weekPts = {};
    for (const w of weeks) if (w > regEnd && weekly[w]) weekPts[w] = Object.fromEntries(weekly[w].filter(m => m.points > 0).map(m => [m.roster_id, m.points]));
    const bctx = { names, seeds, weekPts, startWeek: regEnd + 1, projected: week <= regEnd, roundType: st.playoff_round_type || 0 };
    if (season.pointsSpots && week <= regEnd) {
      // Sleeper doesn't know the league's points-spot rule, so its projected bracket would be wrong: build our own.
      bracket = projectedBracket(playoffOrder(season.teams, season), season.spots, regEnd + 1, names);
    } else {
      bracket = sleeperBracket(wb, bctx);
      consolation = sleeperBracket(lb, Object.assign({}, bctx, { consolation: true }));
    }
  }
  return { an: analyzePlayoffs(season), bracket, consolation, startWeek: season.startWeek, names };
}
