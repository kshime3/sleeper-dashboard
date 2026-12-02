// Wires it all together: loads data, remembers your choices, switches tabs and leagues.
const app = {
  me: null, players: null, playersSavedAt: null, schedule: null,
  leagueData: {},      // league_id -> { rosters, users, matchups }
  leagueId: null,
  tab: ['team', 'gameday', 'waivers', 'trade', 'standings', 'playoffs'].includes(Store.get('sd_tab')) ? Store.get('sd_tab') : 'team', // reopen on your last tab
  tradePos: 'ALL',
  ideaFilter: Object.assign({ size: 'any', pos: 'ANY', picks: 'any' }, Store.get('sd_idea_filter') || {}),
  uiKeep: {},          // league_id -> on-screen choices kept across refreshes
  loadedAt: 0,
  fp: null,            // FantasyPros dynasty values (data/dynasty-values.json)
  gdOpts: Object.assign({ includeBench: false }, Store.get('sd_gameday_opts') || {}),
  waiverOpts: Object.assign({ filter: 'ALL', sort: 'trend' }, Store.get('sd_waiver_opts') || {}),
};

const $ = sel => document.querySelector(sel);

function currentWeek() {
  const s = app.me.state;
  return s.season_type === 'regular' || s.season_type === 'post' ? (s.week || s.display_week || 0) : 0;
}

function timeOf(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function setStatus(phase) {
  const parts = [];
  if (phase === 'saved') parts.push('Showing saved data' + (NET.oldest ? ' from ' + timeOf(NET.oldest) : '') + ' · updating…');
  else if (NET.offline) parts.push('📴 Offline — showing data saved' + (NET.oldest ? ' at ' + timeOf(NET.oldest) : ''));
  else parts.push('Updated ' + timeOf(app.loadedAt || Date.now()));
  if (app.playersSavedAt) parts.push('players ' + ago(app.playersSavedAt));
  parts.push('<a href="#" id="refresh-players">refresh player list</a>');
  $('#status').innerHTML = parts.join(' · ');
  $('#refresh-players').onclick = e => { e.preventDefault(); reloadAll(true); };
}

async function showLeague() {
  const league = app.me.leagues.find(l => l.league_id === app.leagueId);
  const view = $('#view');
  if (!league) { view.innerHTML = renderError('No leagues found for ' + CONFIG.username + '.'); return; }

  const week = currentWeek();
  const tab = app.tab;
  document.body.classList.toggle('no-picker', tab === 'gameday'); // Game Day covers every league
  if (tab === 'gameday') return showGameDay(week);
  const stillHere = () => app.leagueId === league.league_id && app.tab === tab; // you may switch while it loads
  try {
    if (!app.leagueData[league.league_id]) {
      if (NET.mode !== 'cache') view.innerHTML = chalkMsg('🏈 Huddling up…', 'Loading ' + league.name);
      // Keep your trade picks and chosen recap week when the data refreshes.
      app.leagueData[league.league_id] = Object.assign(await loadLeague(league, week), app.uiKeep[league.league_id] || {});
    }
    if (!stillHere()) return;
    const d = app.leagueData[league.league_id];
    const byes = byeTeams(app.schedule, week, app.players);
    const team = analyzeMyTeam({
      league, rosters: d.rosters, users: d.users, matchups: d.matchups,
      players: app.players, week, userId: app.me.user.user_id, byes, games: app.games,
    });

    if (tab === 'playoffs') return showPlayoffs(league, week);

    if (tab === 'team') {
      if (app.games && app.games.anyLive) team.liveNote = '🟢 Games live — scores update every minute' + (app.liveAt ? ' (last ' + timeOf(app.liveAt) + ')' : '');
      view.innerHTML = renderMyTeam(team, league);
      scheduleLive();
      return;
    }

    if (tab === 'standings') {
      const st = standingsTable({ league, rosters: d.rosters, users: d.users, userId: app.me.user.user_id });
      const weeks = [];
      for (let w = week; w >= 1; w--) weeks.push(w);
      if (!d.recapWeek) d.recapWeek = week > 1 ? week - 1 : week; // last week by default
      const rw = d.recapWeek;
      d.recapMatchups = d.recapMatchups || { [week]: d.matchups };
      if (!d.recapMatchups[rw] && rw > 0) {
        view.innerHTML = renderStandings(st, null, league, weeks, rw, week);
        d.recapMatchups[rw] = isEspn(league) ? espnMatchups(league.espn, d.rosters, rw)
          : await getJSON(SLEEPER + '/league/' + league.league_id + '/matchups/' + rw);
        if (!stillHere()) return;
      }
      const recap = rw > 0 ? weeklyRecap({ league, rosters: d.rosters, users: d.users, matchups: d.recapMatchups[rw] || [], players: app.players, week: rw }) : { empty: true, week: rw };
      d.recapCache = { recap, league };
      view.innerHTML = renderStandings(st, recap, league, weeks, rw, week) +
        (isEspn(league) ? '<div class="card"><h2>📜 League history</h2><div class="pmeta">League history is for Sleeper leagues for now.</div></div>' : renderHistory(histFor(league.league_id)));
      return;
    }

    // ESPN leagues need their scoring rules + FAAB before Waivers/Trade (two small downloads, once)
    if (isEspn(league) && (tab === 'trade' || tab === 'waivers') && !league.espnRules) {
      view.innerHTML = chalkMsg('📋 Reading the ESPN rulebook…', 'Loading ' + league.name + ' scoring');
      await loadEspnExtras(league);
      if (!stillHere()) return;
      app.leagueData[league.league_id] = Object.assign(await loadLeague(league, week), app.uiKeep[league.league_id] || {});
      return showLeague();
    }

    if (tab === 'trade') {
      if (!d.points || !d.tradeExtrasLoaded) {
        view.innerHTML = chalkMsg('📼 Reviewing the tape…', 'Loading stats');
        d.points = await loadPoints(league, app.me.season, week, app.players);
        app.fp = await loadDynastyValues();
        d.tradedPicks = leagueFormat(league) === 'dynasty' && !isEspn(league)
          ? await getJSON(SLEEPER + '/league/' + league.league_id + '/traded_picks').catch(() => []) : [];
        d.tradeExtrasLoaded = true;
      }
      if (!stillHere()) return;
      d.byes = byes;
      view.innerHTML = renderTrade(buildTrade(league, d));
      return;
    }

    // Waiver Wire: needs season stats, last week's stats and trending adds (a few MB, once per visit).
    if (!d.waivers) {
      view.innerHTML = chalkMsg('📋 Checking the wire…', 'Loading stats and trending players');
      const [points, trending] = await Promise.all([
        loadPoints(league, app.me.season, week, app.players),
        loadTrending().catch(() => []),
      ]);
      d.points = points;
      d.waivers = analyzeWaivers({
        league, rosters: d.rosters, players: app.players, points, trending,
        userId: app.me.user.user_id, byes, team,
      });
    }
    if (!stillHere()) return;
    view.innerHTML = renderWaivers(d.waivers, app.waiverOpts);
  } catch (err) {
    // While drawing from saved copies, a missing copy just means "wait for the live data".
    if (stillHere() && NET.mode !== 'cache') view.innerHTML = renderError(err.message);
  }
}

// Waiver filter and sort buttons (no new downloads, just redraw).
$('#view').addEventListener('click', e => {
  const f = e.target.closest('[data-wfilter]'), srt = e.target.closest('[data-wsort]');
  if (!f && !srt) return;
  if (f) app.waiverOpts.filter = f.dataset.wfilter;
  if (srt) app.waiverOpts.sort = srt.dataset.wsort;
  Store.set('sd_waiver_opts', app.waiverOpts);
  const d = app.leagueData[app.leagueId];
  if (d && d.waivers) $('#view').innerHTML = renderWaivers(d.waivers, app.waiverOpts);
});

// ---------- Trade Analyzer state ----------
function tradeSettingsFor(league) {
  return Object.assign(defaultTradeSettings(league), Store.get('sd_trade_' + league.league_id) || {});
}

// The saved idea filters, minus any that don't apply in this league (no picks, or a position it doesn't use).
function ideaFilterFor(league, hasPicks) {
  const f = Object.assign({}, app.ideaFilter);
  if (!hasPicks) f.picks = 'any';
  if (f.pos !== 'ANY' && !leaguePositions(league).includes(f.pos)) f.pos = 'ANY';
  return f;
}

function buildTrade(league, d) {
  const userId = app.me.user.user_id;
  const mine = d.rosters.find(r => isMine(r, userId));
  const hasTeam = !!(mine && (mine.players || []).length);
  if (!hasTeam) return { hasTeam };
  const others = d.rosters.filter(r => r !== mine && (r.players || []).length)
    .map(r => ({ roster_id: r.roster_id, name: teamName(d.users, r), roster: r }));
  // Start on "Any team": the trade ideas search the whole league. Pick a team to browse its roster.
  if (!d.trade) d.trade = { opp: 'any', give: [], get: [] };
  if (d.trade.opp !== 'any' && !others.some(o => o.roster_id === d.trade.opp)) d.trade = { opp: 'any', give: d.trade.give, get: [] };
  const opp = others.find(o => o.roster_id === d.trade.opp) || null;
  const settings = tradeSettingsFor(league);
  const values = tradeValues({
    league, rosters: d.rosters, players: app.players,
    points: d.points, byes: d.byes, fp: app.fp, schedule: app.schedule,
  }, settings);
  // Dynasty + FantasyPros: add each team's draft picks to its list.
  const fpOn = usesFP(league, settings, app.fp);
  const picks = fpOn && !isEspn(league) ? draftPickValues({ league, rosters: d.rosters, users: d.users, tradedPicks: d.tradedPicks, fp: app.fp }) : {};
  Object.assign(values, picks);
  const picksOf = rosterId => Object.keys(picks).filter(id => picks[id].owner === rosterId)
    .sort((a, b) => picks[b].value - picks[a].value);
  const cmp = compareTrade(values, d.trade.give, d.trade.get);
  cmp.fp = usesFP(league, settings, app.fp) ? app.fp : null;
  cmp.anyTeam = !opp;
  // Trade ideas for the players you picked to give (all teams, not just the one selected above).
  const ideaFilter = ideaFilterFor(league, Object.keys(picks).length > 0);
  let ideas = null;
  if (d.trade.give.length) {
    // You picked your own player(s): what could you get for them, from any team?
    ideas = tradeIdeas({
      values, mine, giveIds: d.trade.give, filter: ideaFilter,
      needs: teamNeeds(league, d.rosters, app.players, d.points),
      others: others.map(o => ({ roster_id: o.roster_id, name: o.name, ids: o.roster.players.concat(picksOf(o.roster_id)) })),
    });
  } else if (d.trade.get.length && opp) {
    // You picked someone else's player(s): what could you offer for them?
    ideas = offerIdeas({
      values, myIds: mine.players.concat(picksOf(mine.roster_id)), getIds: d.trade.get, filter: ideaFilter,
      target: { roster_id: opp.roster_id, name: opp.name }, myRid: mine.roster_id,
      needs: teamNeeds(league, d.rosters, app.players, d.points),
    });
  }
  app.tradeIdeasNow = ideas;
  return {
    hasTeam, settings, values, state: d.trade, pos: app.tradePos, positions: leaguePositions(league), opponents: others, oppName: opp ? opp.name : '',
    myIds: mine.players.concat(picksOf(mine.roster_id)), oppIds: opp ? opp.roster.players.concat(picksOf(opp.roster_id)) : [],
    hasPicks: Object.keys(picks).length > 0,
    cmp, ideas, ideaFilter, fpAvailable: !!app.fp && leagueFormat(league) === 'dynasty',
  };
}

function currentLeague() { return app.me.leagues.find(l => l.league_id === app.leagueId); }

// Taps on players and "clear"/"reset" buttons
$('#view').addEventListener('click', e => {
  const d = app.leagueData[app.leagueId];
  if (app.tab !== 'trade' || !d || !d.trade) return;
  const pick = e.target.closest('[data-tpick]'), reset = e.target.closest('[data-treset]'), posChip = e.target.closest('[data-tpos]');
  if (posChip) {
    app.tradePos = posChip.dataset.tpos;
    $('#trade-dyn').innerHTML = renderTradeDynamic(buildTrade(currentLeague(), d));
    return;
  }
  const tryIt = e.target.closest('[data-ttry]');
  if (tryIt && app.tradeIdeasNow) {
    // "Try it": load this idea into the trade check (switches the trade partner if needed).
    const [kind, i] = tryIt.dataset.ttry.split(':');
    const idea = kind === 'idea' ? app.tradeIdeasNow.ideas[+i] : app.tradeIdeasNow.similar[+i];
    if (!idea) return;
    const pieces = (idea.pkg || [idea.b]).map(b => b.player.id);
    if (app.tradeIdeasNow.mode === 'offer') d.trade = { opp: d.trade.opp, give: pieces, get: d.trade.get.slice() }; // fills YOUR side
    else d.trade = { opp: idea.team.roster_id, give: d.trade.give.slice(), get: pieces };
    showLeague().then(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
    return;
  }
  if (pick) {
    const list = pick.dataset.tpick === 'give' ? d.trade.give : d.trade.get;
    const i = list.indexOf(pick.dataset.id);
    if (i >= 0) list.splice(i, 1); else list.push(pick.dataset.id);
    $('#trade-dyn').innerHTML = renderTradeDynamic(buildTrade(currentLeague(), d));
    return;
  }
  if (reset) {
    if (reset.dataset.treset === 'picks') { d.trade.give = []; d.trade.get = []; }
    else Store.set('sd_trade_' + app.leagueId, null);
    showLeague();
  }
});

// ---------- League history (bottom of Standings) ----------
// Kept per league outside leagueData, so refreshes (saved copy -> live data) don't lose it mid-load.
app.history = {};
function histFor(id) {
  return app.history[id] = app.history[id] || {
    hist: null, view: 'trades', loading: '', error: '', limit: CONFIG.history.pageSize,
    f: { season: 'all', team: 'all', q: '', type: 'all', failed: false, sort: 'newest' },
  };
}

// Load a league's history once (shared by the Standings card and the player panel).
// onUpdate is called as it progresses and when it's done.
async function loadHistoryFor(league, onUpdate) {
  const h = histFor(league.league_id);
  if (h.hist) return h;
  if (h.promise) { await h.promise; return h; }
  h.loading = 'Loading…'; h.error = ''; onUpdate();
  h.promise = (async () => {
    try {
      const raw = await loadHistory(league, (n, total) => { h.loading = 'Loading seasons… ' + n + ' of ' + total + ' done'; onUpdate(); });
      h.hist = buildHistory(raw, league, app.players);
    } catch (err) {
      h.error = 'Couldn\'t load the history: ' + err.message;
    }
    h.loading = ''; h.promise = null;
  })();
  await h.promise;
  onUpdate();
  return h;
}

function redrawHistory(listOnly) {
  if (app.tab !== 'standings') return;
  const h = histFor(app.leagueId);
  if (listOnly && h.hist && $('#hist-list')) $('#hist-list').innerHTML = renderHistoryList(h.hist, h);
  else if ($('#history')) $('#history').outerHTML = renderHistory(h);
}

$('#view').addEventListener('click', async e => {
  if (app.tab !== 'standings') return;
  const h = histFor(app.leagueId);
  if (e.target.closest('[data-hload]')) {
    const league = currentLeague(), id = league.league_id;
    await loadHistoryFor(league, () => { if (app.leagueId === id) redrawHistory(); });
    return;
  }
  const v = e.target.closest('[data-hview]');
  if (v) { h.view = v.dataset.hview; h.limit = CONFIG.history.pageSize; redrawHistory(); return; }
  if (e.target.closest('[data-rload]') && h.hist && !h.records && !h.recLoading) {
    const id = app.leagueId;
    h.recLoading = 'Loading…'; h.recError = ''; redrawHistory();
    try {
      h.records = await loadRecords(h.hist, currentWeek(), (n, total) => {
        h.recLoading = 'Loading seasons… ' + n + ' of ' + total + ' done';
        if (app.leagueId === id) redrawHistory();
      });
      h.hind = tradeHindsight(h.hist); // same weekly scores power "trades in hindsight"
    } catch (err) {
      h.recError = 'Couldn\'t load the records: ' + err.message;
    }
    h.recLoading = '';
    if (app.leagueId === id) redrawHistory();
    return;
  }
  if (e.target.closest('[data-hmore]')) { h.limit += CONFIG.history.pageSize; redrawHistory(true); }
});

$('#view').addEventListener('change', e => {
  const key = e.target.dataset && e.target.dataset.hfilter;
  if (!key || key === 'q' || app.tab !== 'standings') return;
  const h = histFor(app.leagueId);
  h.f[key] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
  h.limit = CONFIG.history.pageSize;
  redrawHistory(true);
});

// Typing in the search box: redraw just the list so the keyboard stays open.
$('#view').addEventListener('input', e => {
  if (!(e.target.dataset && e.target.dataset.hfilter === 'q')) return;
  const h = histFor(app.leagueId);
  h.f.q = e.target.value;
  h.limit = CONFIG.history.pageSize;
  redrawHistory(true);
});

// Recap: pick a week, copy or share the text.
$('#view').addEventListener('change', e => {
  if (e.target.id !== 'recap-week') return;
  app.leagueData[app.leagueId].recapWeek = Number(e.target.value);
  showLeague();
});

function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  // Fallback for older browsers
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  return ok ? Promise.resolve() : Promise.reject(new Error('copy failed'));
}

$('#view').addEventListener('click', e => {
  const b = e.target.closest('[data-recap]');
  if (!b) return;
  const d = app.leagueData[app.leagueId];
  const text = recapText(d.recapCache.league, d.recapCache.recap);
  const msg = $('#recap-msg');
  if (b.dataset.recap === 'share') {
    navigator.share({ text }).catch(() => {});
  } else {
    copyText(text)
      .then(() => { msg.textContent = '✓ Copied! Open your league chat in Sleeper and paste.'; })
      .catch(() => { msg.textContent = 'Couldn\'t copy automatically — open "Preview chat text", press and hold the text, and copy it.'; });
  }
});

// Trade idea filters (pieces / position / picks)
$('#view').addEventListener('change', e => {
  const key = e.target.dataset && e.target.dataset.ifilter;
  if (!key) return;
  app.ideaFilter[key] = e.target.value;
  Store.set('sd_idea_filter', app.ideaFilter);
  $('#trade-dyn').innerHTML = renderTradeDynamic(buildTrade(currentLeague(), app.leagueData[app.leagueId]));
});

// "Find a player on another team": search every other roster, tap to pick him.
$('#view').addEventListener('input', e => {
  if (!(e.target.dataset && 'tfind' in e.target.dataset)) return;
  const league = currentLeague(), d = app.leagueData[app.leagueId];
  const q = e.target.value.trim().toLowerCase();
  let matches = [];
  if (q.length >= 2 && d) {
    const t = buildTrade(league, d);
    for (const o of t.opponents || []) {
      for (const id of o.roster.players || []) {
        const b = t.values[id];
        if (b && b.player.name.toLowerCase().includes(q)) matches.push({ rid: o.roster_id, team: o.name, b });
      }
    }
    matches = matches.sort((a, b) => b.b.value - a.b.value).slice(0, CONFIG.trade.findResults);
  }
  $('#tfind-results').innerHTML = renderFindResults(matches, q);
});

$('#view').addEventListener('click', e => {
  const row = e.target.closest('[data-tfindpick]');
  if (!row) return;
  const d = app.leagueData[app.leagueId];
  const [rid, pid] = row.dataset.tfindpick.split(':');
  d.trade = { opp: Number(rid), give: (d.trade && d.trade.give) || [], get: [pid] };
  showLeague().then(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
});

// Changing the trade partner
$('#view').addEventListener('change', e => {
  if (e.target.id !== 'trade-opp') return;
  const d = app.leagueData[app.leagueId];
  d.trade = { opp: e.target.value === 'any' ? 'any' : Number(e.target.value), give: d.trade.give, get: [] };
  showLeague();
});

// Sliders: update live while dragging, without redrawing the slider itself.
$('#view').addEventListener('input', e => {
  const key = e.target.dataset && e.target.dataset.tset;
  if (!key) return;
  const league = currentLeague(), d = app.leagueData[app.leagueId];
  const settings = tradeSettingsFor(league);
  if (e.target.type === 'checkbox') {
    settings[key] = e.target.checked;
    Store.set('sd_trade_' + league.league_id, settings);
    showLeague(); // redraw everything (the explanation text changes too)
    return;
  }
  settings[key] = Number(e.target.value);
  Store.set('sd_trade_' + league.league_id, settings);
  $('[data-tlabel="' + key + '"]').textContent = settings[key] + '%';
  $('#trade-dyn').innerHTML = renderTradeDynamic(buildTrade(league, d));
});

function fillLeaguePicker() {
  const sel = $('#league-picker');
  // Guillotine leagues go last (you're usually eliminated there; still handy for standings and recaps).
  app.me.leagues.sort((a, b) => isGuillotine(a) - isGuillotine(b));
  sel.innerHTML = app.me.leagues.map(l =>
    '<option value="' + esc(l.league_id) + '">' + esc(l.name) + (isEspn(l) ? ' · ESPN' : '') + '</option>').join('');
  const remembered = Store.get('sd_league');
  app.leagueId = app.me.leagues.some(l => l.league_id === remembered) ? remembered : (app.me.leagues[0] || {}).league_id;
  sel.value = app.leagueId;
}

// One full load. In 'cache' mode everything comes from saved copies (instant); errors stay quiet.
async function loadAll(forcePlayers, mode) {
  NET.mode = mode; NET.offline = false; NET.oldest = null;
  // Remember on-screen choices (trade picks, recap week) so a refresh doesn't wipe them.
  for (const id in app.leagueData) {
    const d = app.leagueData[id];
    app.uiKeep[id] = { trade: d.trade, recapWeek: d.recapWeek };
  }
  app.leagueData = {};
  app.playoffs = {};
  clearStatsCache();
  // Wait for both to finish (even if one fails) so nothing from this pass keeps running into the next.
  const [meR, plR] = await Promise.allSettled([loadMe(CONFIG.username), loadPlayers(forcePlayers)]);
  if (meR.status === 'rejected') throw meR.reason;
  if (plR.status === 'rejected') throw plR.reason;
  const me = meR.value, pl = plR.value;
  app.me = me;
  app.players = pl.players;
  app.playersSavedAt = pl.savedAt;
  app.schedule = await loadSchedule(me.season);
  app.games = await loadGames(me.season, currentWeek());
  if (!me.leagues.length) throw new Error('No ' + me.season + ' leagues found for ' + CONFIG.username + '.');
  fillLeaguePicker();
  await showLeague();
  updateJumbo();
  // Jumbotron covers every league: load the rest quietly (live pass only).
  if (mode === 'network') loadAllLeagues(currentWeek()).then(updateJumbo).catch(() => {});
}

async function reloadAll(forcePlayers) {
  const btn = $('#refresh');
  btn.classList.add('spin');
  try {
    // 1. Draw instantly from saved copies (only when opening the app; skipped if nothing saved yet).
    if (!app.me && !forcePlayers) {
      try { await loadAll(false, 'cache'); setStatus('saved'); } catch (e) { /* first visit: nothing saved */ }
    }
    // 2. Fresh data (or saved copies if there's no signal).
    await loadAll(forcePlayers, 'network');
    app.loadedAt = Date.now();
    setStatus();
  } catch (err) {
    if (!app.me) $('#view').innerHTML = renderError(err.message);
    else setStatus();
  } finally {
    NET.mode = 'network';
    btn.classList.remove('spin');
  }
}

// ---------- Playoffs tab ----------
// Works out every league (for the "Playoff picture" at the top), this league first.
app.playoffs = {}; // league_id -> promise of loadPlayoffs result
function playoffsFor(league, week) {
  const id = league.league_id;
  if (!app.playoffs[id]) {
    app.playoffs[id] = loadPlayoffs(league, app.leagueData[id], {
      week, players: app.players, games: app.games, userId: app.me.user.user_id,
    }).then(res => (app.playoffs[id].res = res), err => { app.playoffs[id].error = err; throw err; });
    app.playoffs[id].catch(() => {});
  }
  return app.playoffs[id];
}

function playoffPicture() {
  return renderPlayoffPicture(app.me.leagues.map(l => {
    const p = app.playoffs[l.league_id];
    return { id: l.league_id, short: leagueShortName(l), guillotine: isGuillotine(l), res: p && p.res, error: p && p.error };
  }), app.leagueId);
}

async function showPlayoffs(league, week) {
  const view = $('#view');
  const id = league.league_id;
  const stillHere = () => app.leagueId === id && app.tab === 'playoffs';
  const draw = () => {
    if (!stillHere()) return;
    const p = app.playoffs[id];
    if (isGuillotine(league)) view.innerHTML = playoffPicture() + '<div class="card"><h2>🪓 ' + esc(league.name) + '</h2><div class="pmeta">Guillotine leagues have no playoffs — the last team standing wins.</div></div>';
    else if (p && p.res) view.innerHTML = renderPlayoffs(p.res, league, playoffPicture());
    else if (p && p.error) view.innerHTML = playoffPicture() + renderError(p.error.message);
  };
  if (!isGuillotine(league)) {
    if (!(app.playoffs[id] && app.playoffs[id].res) && NET.mode !== 'cache') view.innerHTML = chalkMsg('🏆 Running the numbers…', 'Playing out the rest of the season 10,000 times');
    await playoffsFor(league, week).catch(() => {});
  }
  draw();
  if (NET.mode === 'cache') return; // the rest of the leagues on the live pass
  // Then every other league for the picture card (redraw as each one finishes).
  await loadAllLeagues(week).catch(() => {});
  await Promise.all(app.me.leagues.filter(l => !isGuillotine(l) && app.leagueData[l.league_id]).map(l => playoffsFor(l, week).then(draw, draw)));
  draw();
}

// Tap a league in the Playoff picture: open it (stay on Playoffs).
$('#view').addEventListener('click', e => {
  const row = e.target.closest('[data-poleague]');
  if (!row) return;
  app.leagueId = row.dataset.poleague;
  Store.set('sd_league', app.leagueId);
  $('#league-picker').value = app.leagueId;
  showLeague();
  window.scrollTo(0, 0);
});

// ---------- Game Day tab: every league at once ----------
async function loadAllLeagues(week) {
  await Promise.all(app.me.leagues.map(async league => {
    const id = league.league_id;
    if (!app.leagueData[id]) app.leagueData[id] = Object.assign(await loadLeague(league, week), app.uiKeep[id] || {});
  }));
}

async function showGameDay(week) {
  const view = $('#view');
  try {
    if (app.me.leagues.some(l => !app.leagueData[l.league_id])) {
      if (NET.mode !== 'cache') view.innerHTML = chalkMsg('📺 Warming up the jumbotron…', 'Loading all your leagues');
      await loadAllLeagues(week);
    }
    if (app.tab !== 'gameday') return;
    const gd = analyzeGameDay({
      leagues: app.me.leagues, leagueData: app.leagueData, players: app.players, games: app.games,
      userId: app.me.user.user_id, includeBench: app.gdOpts.includeBench,
    });
    const note = app.games && app.games.anyLive ? '🟢 Games live — updates every minute' + (app.liveAt ? ' (last ' + timeOf(app.liveAt) + ')' : '') : '';
    view.innerHTML = renderGameDay(gd, app.gdOpts, note);
    scheduleLive();
  } catch (err) {
    if (app.tab === 'gameday' && NET.mode !== 'cache') view.innerHTML = renderError(err.message);
  }
}

// Tap a league's score card on Game Day: open that league on My Team.
$('#view').addEventListener('click', e => {
  const card = e.target.closest('[data-goleague]');
  if (!card) return;
  app.leagueId = card.dataset.goleague;
  Store.set('sd_league', app.leagueId);
  $('#league-picker').value = app.leagueId;
  switchTab('team');
});

$('#view').addEventListener('click', e => {
  const b = e.target.closest('[data-gdbench]');
  if (!b) return;
  app.gdOpts.includeBench = b.dataset.gdbench === '1';
  Store.set('sd_gameday_opts', app.gdOpts);
  showLeague();
});

// ---------- Player details panel ----------
// Tap a player on My Team, Game Day or Waivers. (On Trade, a tap picks players for the trade instead.)
let sheetPid = null, sheetRedraw = () => {}, sheetLeague = () => null;
async function openPlayer(id) {
  sheetPid = id;
  const sheet = $('#sheet'), body = $('#sheet-body');
  sheet.classList.remove('hidden');
  document.body.classList.add('sheet-open');
  if (!history.state || !history.state.sheet) history.pushState({ sheet: true }, ''); // phone Back button closes it
  let lastPoints = null, lastLeague = null;
  const draw = (points, pointsLeague) => {
    if (sheetPid !== id) return;
    lastPoints = points; lastLeague = pointsLeague;
    const jl0 = pointsLeague || currentLeague();
    const jl = isEspn(jl0) ? null : jl0;
    body.innerHTML = renderPlayerSheet(playerDetails({
      id, players: app.players, games: app.games, leagues: app.me.leagues, leagueData: app.leagueData,
      userId: app.me.user.user_id, points, pointsLeague,
      journeyLeague: jl, history: jl ? (app.history[jl.league_id] || null) : null,
    }));
  };
  sheetRedraw = () => draw(lastPoints, lastLeague);
  sheetLeague = () => lastLeague || currentLeague();
  draw(null, null);
  try {
    const week = currentWeek();
    await loadAllLeagues(week); // so "Your leagues" covers every league
    // Points use the league you're looking at (on Game Day: the first league where he's yours).
    let league = currentLeague();
    if (app.tab === 'gameday') {
      league = app.me.leagues.find(l => {
        const d = app.leagueData[l.league_id], r = d && d.rosters.find(x => isMine(x, app.me.user.user_id));
        return r && (r.players || []).includes(id);
      }) || league;
    }
    const points = await loadPoints(league, app.me.season, week, app.players);
    draw(points, league);
  } catch (e) {
    draw(null, null);
  }
}

function closePlayer(fromBack) {
  if ($('#sheet').classList.contains('hidden')) return;
  $('#sheet').classList.add('hidden');
  document.body.classList.remove('sheet-open');
  sheetPid = null;
  if (!fromBack && history.state && history.state.sheet) history.back();
}

$('#view').addEventListener('click', e => {
  if (app.tab === 'trade') return;
  const row = e.target.closest('[data-pid]');
  if (row && app.players[row.dataset.pid]) openPlayer(row.dataset.pid);
});
$('#sheet').addEventListener('click', e => {
  if (e.target.closest('[data-sheet-close]')) return closePlayer(false);
  // "Load history" inside the panel: load this league's history, then show his journey.
  if (e.target.closest('[data-jload]')) {
    const league = sheetLeague();
    if (league) loadHistoryFor(league, () => { sheetRedraw(); if (app.leagueId === league.league_id) redrawHistory(); });
  }
});
window.addEventListener('popstate', () => closePlayer(true));
document.addEventListener('keydown', e => { if (e.key === 'Escape') closePlayer(false); });

// ---------- Jumbotron (header): the week + how you're doing across leagues ----------
function updateJumbo() {
  const el = $('#jumbo');
  if (!el || !app.me) return;
  const week = currentWeek();
  let win = 0, lose = 0, tie = 0;
  for (const league of app.me.leagues) {
    const d = app.leagueData[league.league_id];
    if (!d) continue;
    const mine = d.rosters.find(r => isMine(r, app.me.user.user_id));
    if (!mine || !(mine.players || []).length) continue;
    const m = d.matchups.find(x => x.roster_id === mine.roster_id);
    if (!m || m.matchup_id == null) continue;
    const opp = d.matchups.find(x => x.matchup_id === m.matchup_id && x.roster_id !== mine.roster_id);
    if (!opp) continue;
    if (m.points > opp.points) win++; else if (m.points < opp.points) lose++; else tie++;
  }
  const g = app.games || {};
  const status = g.anyLive ? '<span class="jgood jlive">● LIVE</span>' : g.allDone ? '<span class="jw">FINAL</span>' : '';
  const parts = [week ? '<span class="jw">WEEK ' + week + '</span>' : '<span class="jw">OFFSEASON</span>'];
  if (win + lose + tie) {
    parts.push((win ? '<span class="jgood">UP ' + win + '</span>' : '') + (win && (lose || tie) ? ' · ' : '') +
      (lose ? '<span class="jbad">DOWN ' + lose + '</span>' : '') + (tie ? (win || lose ? ' · ' : '') + 'TIED ' + tie : ''));
  }
  el.innerHTML = parts.join('<span>  ·  </span>') + (status ? '<span>' + status + '</span>' : '');
}
$('#jumbo').addEventListener('click', () => { if (app.me) switchTab('gameday'); });

// ---------- Live scores on game day ----------
// While any NFL game is being played and you're looking at My Team, quietly re-download this
// league's scores and the NFL scoreboard every minute (paused while the app is in the background).
let liveTimer = null;
function scheduleLive() {
  clearTimeout(liveTimer);
  if (app.games && app.games.anyLive) liveTimer = setTimeout(refreshLive, CONFIG.liveRefreshSeconds * 1000);
}

async function refreshLive() {
  const tab = app.tab;
  if (document.hidden || (tab !== 'team' && tab !== 'gameday') || NET.mode !== 'network') return scheduleLive();
  // My Team: just this league. Game Day: every league you've loaded.
  const ids = tab === 'gameday' ? Object.keys(app.leagueData) : [app.leagueId];
  if (!ids.length || !app.leagueData[ids[0]]) return scheduleLive();
  try {
    const week = currentWeek();
    const leagueOf = id => app.me.leagues.find(l => l.league_id === id);
    const [games, ...fresh] = await Promise.all([loadGames(app.me.season, week)].concat(ids.map(id => {
      const lg = leagueOf(id);
      if (isEspn(lg)) {
        // ESPN: fetch a fresh summary from the relay and rebuild the league from it
        return loadEspnSummary(lg.espnId, app.me.season).then(sum => {
          lg.espn = sum;
          const a = adaptEspnLeague(lg, sum, app.players, app.me.user.user_id);
          return [a.matchups, a.rosters, a.users];
        });
      }
      return Promise.all([
        getJSON(SLEEPER + '/league/' + id + '/matchups/' + week),
        getJSON(SLEEPER + '/league/' + id + '/rosters'),
      ]);
    })));
    app.games = games;
    ids.forEach((id, i) => {
      const d = app.leagueData[id];
      if (!d) return;
      d.matchups = fresh[i][0]; d.rosters = fresh[i][1];
      if (fresh[i][2]) d.users = fresh[i][2];
      if (d.recapMatchups) d.recapMatchups[week] = d.matchups;
      d.waivers = null; // lineups may have changed
    });
    app.liveAt = Date.now();
    updateJumbo();
    if (app.tab === tab) await showLeague();
    else scheduleLive();
  } catch (e) {
    scheduleLive(); // try again next minute
  }
}

// Coming back to the app after a while? Refresh automatically.
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (app.me && hiddenAt && Date.now() - hiddenAt > CONFIG.refreshAfterAwayMinutes * 60000) reloadAll(false);
  else if (app.games && app.games.anyLive) { clearTimeout(liveTimer); refreshLive(); }
});

// Saves the page itself on the phone so it opens with no signal (sw.js).
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

$('#league-picker').addEventListener('change', e => {
  app.leagueId = e.target.value;
  Store.set('sd_league', app.leagueId);
  showLeague();
});

function switchTab(tab) {
  document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('active', x.dataset.tab === tab));
  app.tab = tab;
  Store.set('sd_tab', app.tab);
  if (app.me) showLeague();
  window.scrollTo(0, 0);
}
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));

$('#refresh').addEventListener('click', () => reloadAll(false));

// Highlight the tab you were last on.
document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('active', x.dataset.tab === app.tab));

reloadAll(false);
