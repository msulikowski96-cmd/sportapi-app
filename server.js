// Ekstraklasa – serwer proxy: Flashscore API (główne), SportAPI7 i API-Football (zapasowe) + analiza AI (NVIDIA Nemotron).
// Klucze są tylko w zmiennych środowiskowych: RAPIDAPI_KEY, NVIDIA_API_KEY.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { AsyncLocalStorage } = require("async_hooks");
const crypto = require("crypto");
// rozgrywki: kod Transfermarkt -> nazwy; bieżące rozgrywki trzymane w kontekście zapytania (?c=PL1|CL)
const COMPS = { PL1: { name: "Ekstraklasa", gen: "Ekstraklasy", country: "Polska" }, CL: { name: "Liga Mistrzów", gen: "Ligi Mistrzów", country: "Europa" },
  EL: { name: "Liga Europy", gen: "Ligi Europy", country: "Europa" }, UCOL: { name: "Liga Konferencji", gen: "Ligi Konferencji", country: "Europa" } };
const ALS = new AsyncLocalStorage();
const comp = () => ALS.getStore() || "PL1";
const isPL = () => comp() === "PL1";
const STATE = {};
const CS = () => (STATE[comp()] ||= { tmMem: null, tmFailUntil: 0, profMemo: null,
  GAMES: { map: new Map(), running: null, done: 0, total: 0 }, LD: { running: false, done: 0, total: 0, data: null, at: 0, err: null, n: -1 } });

const PORT = process.env.PORT || 3000;
const KEY = process.env.RAPIDAPI_KEY;
const NV_KEY = process.env.NVIDIA_API_KEY;
const NV_MODEL = "nvidia/nemotron-3-ultra-550b-a55b";
const HOST = "sportapi7.p.rapidapi.com";
const TOURNAMENT = 202; // PKO BP Ekstraklasa

// ---------- cache (oszczędza miesięczny limit zapytań) ----------
const cache = new Map();
class HttpErr extends Error { constructor(status, msg) { super(msg); this.status = status; } }

async function callApi(apiPath, ttlMs = 120000) {
  if (!KEY) throw new HttpErr(503, "Brak zmiennej środowiskowej RAPIDAPI_KEY");
  const hit = cache.get(apiPath);
  if (hit && Date.now() - hit.t < ttlMs) return hit.v;
  try {
    const r = await fetch(`${process.env.SPORTAPI_BASE || `https://${HOST}`}${apiPath}`, {
      headers: { "x-rapidapi-key": KEY, "x-rapidapi-host": HOST },
      signal: AbortSignal.timeout(25000),
    });
    const body = await r.text();
    let data;
    try { data = JSON.parse(body); } catch { data = { raw: body }; }
    const v = { status: r.status, data };
    if (r.ok) { cache.set(apiPath, { t: Date.now(), v }); return v; }
    if (hit) return hit.v; // błąd (np. 429) -> oddaj starsze dane, jeśli są
    if (r.status === 429) v.data = { error: "Limit zapytań SportAPI7 (plan BASIC) został wyczerpany. Spróbuj później." };
    return v;
  } catch (e) {
    if (hit) return hit.v;
    throw e;
  }
}
const must = (r) => {
  if (r.status !== 200) throw new HttpErr(r.status, r.data?.error || r.data?.message || `Błąd SportAPI7 (${r.status})`);
  return r.data;
};

async function seasonId() {
  const d = must(await callApi(`/api/v1/unique-tournament/${TOURNAMENT}/seasons`, 6 * 3600 * 1000));
  const s = d.seasons?.[0];
  if (!s) throw new Error("Nie udało się pobrać sezonu");
  return s.id;
}

// ---------- analiza AI ----------
const league = (e) => e.tournament?.uniqueTournament?.id === TOURNAMENT;
async function nvidia(messages, opt = {}) { // opt.think=false: bez fazy rozumowania (szybciej, do krótkich tekstów)
  if (!NV_KEY) throw new HttpErr(500, "Brak zmiennej środowiskowej NVIDIA_API_KEY");
  const r = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${NV_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: opt.model || NV_MODEL, messages, max_tokens: opt.maxTokens || 6000, temperature: opt.temperature ?? 0.4, top_p: 0.95,
      ...(opt.model && opt.model !== NV_MODEL ? {} : { chat_template_kwargs: opt.think === false ? { enable_thinking: false } : { enable_thinking: true, medium_effort: true } }),
    }),
    signal: AbortSignal.timeout(opt.timeout || 150000),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpErr(502, `Błąd NVIDIA API (${r.status}): ${d.detail || d.error?.message || d.message || ""}`);
  return d.choices?.[0]?.message?.content || "";
}
function parseJson(text) {
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a < 0 || b < a) return null;
  try { return JSON.parse(text.slice(a, b + 1)); } catch { return null; }
}

const analysisCache = new Map();
let analysisLog = []; // prosty limit: max 20 nowych analiz na godzinę (ochrona kluczy)

// ---------- API-Football: opcja zastępcza ----------
// Darmowy plan: 100 zapytań/dzień, dane tylko z okna wczoraj–dziś–jutro (bez tabeli i sezonu 26/27).
const AF_KEY = process.env.API_FOOTBALL_KEY;
const AF_BASE = process.env.AF_BASE || "https://v3.football.api-sports.io";
const AF_STATUS = { NS: "notstarted", TBD: "notstarted", "1H": "inprogress", HT: "inprogress", "2H": "inprogress", ET: "inprogress",
  BT: "inprogress", P: "inprogress", LIVE: "inprogress", INT: "inprogress", SUSP: "inprogress", FT: "finished", AET: "finished", PEN: "finished" };
const AF_DESC = { NS: "Zaplanowany", TBD: "Do ustalenia", "1H": "1. połowa", HT: "Przerwa", "2H": "2. połowa", ET: "Dogrywka", P: "Rzuty karne",
  FT: "Zakończony", AET: "Po dogrywce", PEN: "Po rzutach karnych", PST: "Przełożony", CANC: "Odwołany", SUSP: "Przerwany", INT: "Przerwany", ABD: "Przerwany", LIVE: "Trwa" };

async function afCall(p, ttl = 120000) {
  if (!AF_KEY) throw new HttpErr(503, "Brak zmiennej środowiskowej API_FOOTBALL_KEY (opcja zastępcza wyłączona)");
  const ck = "AF:" + p, hit = cache.get(ck);
  if (hit && Date.now() - hit.t < ttl) return hit.v;
  try {
    const r = await fetch(AF_BASE + p, { headers: { "x-apisports-key": AF_KEY }, signal: AbortSignal.timeout(25000) });
    const d = await r.json().catch(() => ({}));
    const errs = d.errors && typeof d.errors === "object" ? Object.values(d.errors) : [];
    if (!r.ok || errs.length) {
      if (hit) return hit.v;
      const msg = d.errors?.plan || d.errors?.requests || d.errors?.rateLimit || errs[0] || `Błąd API-Football (${r.status})`;
      throw new HttpErr(r.ok ? 403 : r.status, `API-Football: ${msg}`);
    }
    cache.set(ck, { t: Date.now(), v: d.response });
    return d.response;
  } catch (e) {
    if (hit) return hit.v;
    throw e;
  }
}
const afEvent = (f) => ({
  id: `af-${f.fixture.id}`,
  homeTeam: { id: f.teams.home.id, name: f.teams.home.name }, awayTeam: { id: f.teams.away.id, name: f.teams.away.name },
  homeScore: { current: f.goals.home }, awayScore: { current: f.goals.away },
  startTimestamp: f.fixture.timestamp,
  status: { type: AF_STATUS[f.fixture.status.short] || "postponed", description: AF_DESC[f.fixture.status.short] || f.fixture.status.long },
  roundInfo: { round: parseInt((f.league?.round || "").match(/(\d+)\s*$/)?.[1], 10) || undefined },
  venue: { stadium: { name: f.fixture.venue?.name }, city: { name: f.fixture.venue?.city } },
  referee: f.fixture.referee ? { name: f.fixture.referee } : undefined,
  tournament: { name: "Ekstraklasa", category: { name: "Poland" } },
});
const afLeague = (list) => (list || []).filter((f) => f.league?.id === 106).map(afEvent);

async function afEventRoute(id, sub) {
  const fx = (await afCall(`/fixtures?id=${id}`, 120000))[0];
  if (!fx) throw new HttpErr(404, "Nie znaleziono meczu");
  const homeId = fx.teams.home.id;
  if (!sub) return { event: afEvent(fx) };
  if (sub === "incidents") {
    const ev = await afCall(`/fixtures/events?fixture=${id}`, 600000);
    return { incidents: ev.filter((x) => (x.type === "Goal" && x.detail !== "Missed Penalty") || x.type === "Card").map((x) => ({
      incidentType: x.type === "Goal" ? "goal" : "card",
      incidentClass: x.type === "Goal" ? (/Own/i.test(x.detail) ? "ownGoal" : /Penalty/i.test(x.detail) ? "penalty" : "regular") : (/Yellow/i.test(x.detail) && !/Red/i.test(x.detail) ? "yellow" : "red"),
      time: x.time.elapsed, isHome: x.team.id === homeId, player: { name: x.player?.name },
    })) };
  }
  if (sub === "stats") {
    const st = await afCall(`/fixtures/statistics?fixture=${id}`, 600000);
    const h = st.find((s) => s.team.id === homeId)?.statistics || [], a = st.find((s) => s.team.id !== homeId)?.statistics || [];
    const num = (v) => parseFloat(String(v ?? 0).replace("%", "")) || 0;
    const items = h.map((x) => { const y = a.find((z) => z.type === x.type);
      return { name: x.type, home: String(x.value ?? 0), away: String(y?.value ?? 0), homeValue: num(x.value), awayValue: num(y?.value) }; });
    return { statistics: [{ period: "ALL", groups: [{ groupName: "Statystyki", statisticsItems: items }] }] };
  }
  const lu = await afCall(`/fixtures/lineups?fixture=${id}`, 600000);
  const side = (t) => t && { formation: t.formation, players: [
    ...(t.startXI || []).map((x) => ({ player: { id: x.player.id, name: x.player.name }, shirtNumber: x.player.number, substitute: false })),
    ...(t.substitutes || []).map((x) => ({ player: { id: x.player.id, name: x.player.name }, shirtNumber: x.player.number, substitute: true })),
  ] };
  return { home: side(lu.find((t) => t.team.id === homeId)), away: side(lu.find((t) => t.team.id !== homeId)) };
}

// ---------- Flashscore API (RapidAPI) – główne źródło ----------
// Plan darmowy: 30 zapytań na DOBĘ, więc: długi cache, dane sezonu (wyniki + terminarz = 4 zapytania) służą do
// policzenia kolejek, tabeli i formy bez dodatkowych zapytań, a w razie braku limitu używany jest zapis z fs-seed.json.
const FS_HOST = "flashscore-api1.p.rapidapi.com";
const FS_BASE = process.env.FS_BASE || `https://${FS_HOST}/api/flashscore/v2`;
const FS_URL = "/football/poland/ekstraklasa/";
const HOUR = 3600 * 1000;
let SEED = null;
try { SEED = JSON.parse(fs.readFileSync(path.join(__dirname, "fs-seed.json"), "utf8")); } catch {}
let fsLeft = null, fsResetAt = 0;
const inflight = new Map();
const FS_LIMIT_MSG = "Dzienny limit Flashscore API (30 zapytań) został wyczerpany – odnowi się w ciągu doby.";

function fsCall(p, ttl = 2 * HOUR) {
  if (!KEY) return Promise.reject(new HttpErr(503, "Brak zmiennej środowiskowej RAPIDAPI_KEY"));
  const ck = "FS:" + p, hit = cache.get(ck);
  if (hit && Date.now() - hit.t < ttl) return Promise.resolve(hit.v);
  if (inflight.has(ck)) return inflight.get(ck);
  const job = (async () => {
    if (fsLeft !== null && fsLeft <= 0 && Date.now() < fsResetAt) {
      if (hit) return hit.v;
      throw new HttpErr(429, FS_LIMIT_MSG);
    }
    try {
      const r = await fetch(FS_BASE + p, { headers: { "x-rapidapi-key": KEY, "x-rapidapi-host": FS_HOST }, signal: AbortSignal.timeout(25000) });
      const left = r.headers.get("x-ratelimit-requests-remaining"), reset = r.headers.get("x-ratelimit-requests-reset");
      if (left !== null) { fsLeft = Number(left); fsResetAt = Date.now() + (Number(reset) || 3600) * 1000; }
      if (r.status === 429) { fsLeft = 0; fsResetAt = Date.now() + (Number(reset) || 1800) * 1000; }
      const d = await r.json().catch(() => null);
      if (!r.ok || d === null || d?.error === true) {
        if (hit) return hit.v;
        if (r.status === 429) throw new HttpErr(429, FS_LIMIT_MSG);
        throw new HttpErr(r.ok ? 502 : r.status, `Flashscore API: ${d?.message || r.status}`);
      }
      cache.set(ck, { t: Date.now(), v: d });
      return d;
    } catch (e) {
      if (hit) return hit.v;
      throw e;
    }
  })().finally(() => inflight.delete(ck));
  inflight.set(ck, job);
  return job;
}

const roundNo = (s) => parseInt(String(s || "").match(/\d+/)?.[0], 10) || null;
const fsStatus = (ms) => (ms?.is_cancelled || ms?.is_postponed ? "postponed" : ms?.is_finished ? "finished" : ms?.is_in_progress ? "inprogress" : "notstarted");
const fsTeam = (t) => ({ team_id: t.team_id, name: t.name, short_name: t.short_name });
function slimFs(m, round) {
  const ms = m.match_status || {}, sc = m.scores || {};
  return {
    match_id: m.match_id, round: m.round || round || null, timestamp: m.start_timestamp ?? m.timestamp,
    home_team: fsTeam(m.home_team), away_team: fsTeam(m.away_team), status: fsStatus(ms),
    home: sc.home ?? null, away: sc.away ?? null,
    live: ms.live_minute != null ? `${ms.live_minute}'` : ms.live_time || null,
  };
}
function mergeMatches(...lists) {
  const m = new Map();
  for (const l of lists) for (const x of l) { const o = m.get(x.match_id); if (!(o && o.status === "finished" && x.status !== "finished")) m.set(x.match_id, x); }
  return [...m.values()];
}
async function fsIds() {
  try {
    const d = await fsCall(`/tournaments/ids?tournament_url=${encodeURIComponent(FS_URL)}`, 7 * 24 * HOUR);
    if (!d?.tournament_template_id) throw new Error("brak ID turnieju");
    return { season_id: d.season_id, tournament_id: d.tournament_id, tournament_stage_id: d.tournament_stage_id, tournament_template_id: d.tournament_template_id };
  } catch (e) { if (SEED) return SEED.ids; throw e; }
}
async function fsPages(kind, ids, ttl) {
  const out = [];
  for (let pg = 1; pg <= 5; pg++) {
    const d = await fsCall(`/tournaments/${kind}?tournament_template_id=${ids.tournament_template_id}&season_id=${ids.season_id}&page=${pg}&language=pl`, ttl);
    if (!Array.isArray(d)) throw new HttpErr(502, "Flashscore API: nieoczekiwana odpowiedź");
    out.push(...d);
    if (d.length < 100) break; // strona ma ~105-110 pozycji; krótsza = ostatnia
  }
  return out;
}
let seasonMem = null;
async function fsSeason() {
  try {
    const ids = await fsIds();
    const results = (await fsPages("results", ids, 2 * HOUR)).map((m) => slimFs(m));
    const fixtures = (await fsPages("fixtures", ids, 6 * HOUR)).map((m) => slimFs(m));
    seasonMem = { ids, matches: mergeMatches(fixtures, results), stale: false, at: Date.now() };
    return seasonMem;
  } catch (e) {
    if (seasonMem) return { ...seasonMem, stale: true, why: e.message };
    if (SEED) return { ids: SEED.ids, matches: mergeMatches(SEED.fixtures, SEED.results), stale: true, seed: true, why: e.message };
    throw e;
  }
}
const seasonNote = (s) => {
  if (!s.stale) return undefined;
  const why = String(s.why || "Flashscore API chwilowo niedostępne").replace(/\.$/, "");
  return s.seed ? `Dane z zapisu z ${SEED?.savedAt} – ${why}. Odświeżą się, gdy wróci limit zapytań.` : `Dane z pamięci podręcznej – ${why}.`;
};

const pfxOf = (x) => (x.src === "tm" ? "tm-" : "fs-");
const fsDesc = (x) => (x.status === "finished" ? "Zakończony" : x.status === "notstarted" ? "Zaplanowany" : x.status === "postponed" ? "Przełożony" : x.live || "Trwa");
const fsEv = (x) => ({
  id: pfxOf(x) + x.match_id,
  homeTeam: { id: pfxOf(x) + x.home_team.team_id, name: x.home_team.name }, awayTeam: { id: pfxOf(x) + x.away_team.team_id, name: x.away_team.name },
  homeScore: { current: x.home }, awayScore: { current: x.away }, startTimestamp: x.timestamp,
  status: { type: x.status, description: fsDesc(x) }, roundInfo: { round: roundNo(x.round) },
  tournament: { name: COMPS[comp()].name, category: { name: COMPS[comp()].country } },
});

function tableFrom(matches) {
  const P = matches[0] ? pfxOf(matches[0]) : "fs-", t = new Map();
  const get = (tm) => { if (!t.has(tm.team_id)) t.set(tm.team_id, { id: tm.team_id, name: tm.name, n: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, pts: 0 }); return t.get(tm.team_id); };
  for (const m of matches) { get(m.home_team); get(m.away_team); }
  for (const m of matches) {
    if (m.status !== "finished" || m.home == null || m.away == null) continue;
    const h = get(m.home_team), a = get(m.away_team);
    h.n++; a.n++; h.gf += m.home; h.ga += m.away; a.gf += m.away; a.ga += m.home;
    if (m.home > m.away) { h.w++; h.pts += 3; a.l++; } else if (m.home < m.away) { a.w++; a.pts += 3; h.l++; } else { h.d++; a.d++; h.pts++; a.pts++; }
  }
  return [...t.values()]
    .sort((x, y) => y.pts - x.pts || (y.gf - y.ga) - (x.gf - x.ga) || y.gf - x.gf || x.name.localeCompare(y.name, "pl"))
    .map((r, i) => ({ position: i + 1, team: { id: P + r.id, name: r.name }, matches: r.n, wins: r.w, draws: r.d, losses: r.l, scoresFor: r.gf, scoresAgainst: r.ga, points: r.pts }));
}
async function fsTable(season) {
  if (!season.seed || !season.stale) {
    try {
      const d = await fsCall(`/tournaments/standings?tournament_id=${season.ids.tournament_id}&tournament_stage_id=${season.ids.tournament_stage_id}&language=pl`, 2 * HOUR);
      if (Array.isArray(d) && d.length) {
        return d.map((r) => { const [gf, ga] = String(r.goals || "0:0").split(":").map(Number);
          return { position: r.rank, team: { id: "fs-" + r.team_id, name: r.name }, matches: r.matches_played, wins: r.wins, draws: r.draws, losses: r.losses, scoresFor: gf, scoresAgainst: ga, points: r.points }; })
          .sort((a, b) => a.position - b.position);
      }
    } catch {}
  }
  return tableFrom(season.matches); // zapas: tabela policzona z wyników sezonu (0 zapytań)
}
function fsRounds(matches) {
  const max = Math.max(isPL() ? 34 : 1, ...matches.map((m) => roundNo(m.round) || 0));
  const fin = matches.filter((m) => m.status === "finished").map((m) => roundNo(m.round) || 0);
  const last = fin.length ? Math.max(...fin) : 0, now = Date.now() / 1000;
  // bieżąca kolejka = kolejka najbliższego nierozegranego meczu (pomijamy zaległe mecze z wcześniejszych kolejek)
  const nxt = matches.filter((m) => m.status !== "finished" && m.status !== "postponed" && m.timestamp >= now - 4 * 3600 && (roundNo(m.round) || 0) >= last)
    .sort((a, b) => a.timestamp - b.timestamp)[0];
  return { currentRound: { round: Math.min(max, nxt ? roundNo(nxt.round) || last : Math.max(1, last)) }, rounds: Array.from({ length: max }, (_, i) => ({ round: i + 1 })) };
}
async function fsLive(season) {
  const now = Date.now() / 1000;
  // pytamy API o mecze na żywo tylko wtedy, gdy według terminarza coś może się właśnie grać (oszczędność limitu)
  const maybe = season.matches.some((m) => m.status !== "finished" && m.status !== "postponed" && m.timestamp - 900 <= now && now <= m.timestamp + 4 * 3600);
  if (!maybe) return [];
  const d = await fsCall(`/matches/live?sport_id=1&language=pl`, 90000);
  const group = (Array.isArray(d) ? d : []).find((g) => g.tournament_stage_id === season.ids.tournament_stage_id || g.tournament_url === FS_URL);
  const byId = new Map(season.matches.map((m) => [m.match_id, m]));
  return (group?.matches || []).map((m) => fsEv(slimFs(m, byId.get(m.match_id)?.round)));
}

const fsTtl = async (id, finishedTtl = 24 * HOUR, liveTtl = 3 * 60000) => {
  const x = (await fsSeason()).matches.find((m) => m.match_id === id);
  return x?.status === "finished" ? finishedTtl : liveTtl;
};
async function fsEventRoute(id, sub) {
  const q = `match_id=${encodeURIComponent(id)}&language=pl`;
  if (!sub) {
    const x = (await fsSeason()).matches.find((m) => m.match_id === id);
    const now = Date.now() / 1000;
    const inWindow = x && x.status !== "finished" && x.status !== "postponed" && x.timestamp - 900 <= now && now <= x.timestamp + 4 * 3600;
    if (x && !inWindow) return { event: fsEv(x) };
    const d = await fsCall(`/matches/details?${q}`, inWindow ? 60000 : 6 * HOUR); // trwający mecz: świeży wynik + stadion, sędzia
    const ev = fsEv(slimFs(d, x?.round || d.tournament?.name));
    ev.venue = { stadium: { name: d.venue?.name }, city: { name: d.venue?.city } };
    if (d.referee) ev.referee = { name: d.referee };
    return { event: ev };
  }
  const ttl = await fsTtl(id);
  if (sub === "incidents") {
    const list = await fsCall(`/matches/match/summary?${q}`, ttl);
    const out = [];
    for (const it of Array.isArray(list) ? list : []) {
      const isHome = it.team === "home", time = parseInt(it.minutes, 10) || 0;
      for (const p of it.players || []) {
        const t = `${p.type || ""} ${p.sub_type || ""} ${it.description || ""}`;
        if (/assist|substitution/i.test(p.type || "")) continue;
        if (/goal/i.test(p.type || "") && !/disallow|cancel|missed/i.test(t))
          out.push({ incidentType: "goal", incidentClass: /own/i.test(t) ? "ownGoal" : /pen/i.test(t) ? "penalty" : "regular", time, isHome, player: { name: p.name } });
        else if (/card/i.test(p.type || ""))
          out.push({ incidentType: "card", incidentClass: /red/i.test(t) ? "red" : "yellow", time, isHome, player: { name: p.name } });
      }
    }
    return { incidents: out };
  }
  if (sub === "stats") {
    const st = await fsCall(`/matches/match/stats?${q}`, ttl), seen = new Set();
    const num = (v) => parseFloat(String(v ?? 0).replace("%", "")) || 0;
    const items = (st?.match || []).filter((x) => !seen.has(x.name) && seen.add(x.name))
      .map((x) => ({ name: x.name, home: String(x.home_team ?? 0), away: String(x.away_team ?? 0), homeValue: num(x.home_team), awayValue: num(x.away_team) }));
    return { statistics: [{ period: "ALL", groups: [{ groupName: "Statystyki", statisticsItems: items }] }] };
  }
  const lu = await fsCall(`/matches/match/lineups?${q}`, ttl);
  const side = (s) => { const t = (Array.isArray(lu) ? lu : []).find((x) => x.side === s); if (!t) return undefined;
    const pl = (a, sub) => (a || []).map((p) => ({ player: { id: p.player_id, name: p.name }, shirtNumber: p.number, substitute: sub }));
    return { formation: t.formation, players: [...pl(t.startingLineups, false), ...pl(t.substitutes, true)] }; };
  return { home: side("home"), away: side("away") };
}

// ---------- Transfermarkt (oficjalne JSON API strony, bez klucza i bez dziennego limitu) ----------
// Źródło główne dla tabeli, kolejek, meczów na żywo i składów (pomysł: github.com/felipeall/transfermarkt-api).
// API nieudokumentowane i może blokować część adresów IP – wtedy serwer przechodzi na Flashscore.
const TM_BASE = process.env.TM_BASE || "https://tmapi.transfermarkt.technology";
// nazwy klubów z polskimi znakami (Transfermarkt zwraca część bez diakrytyków)
const TM_NAMES = { 238: "Lech Poznań", 428: "Górnik Zabrze", 255: "Legia Warszawa", 324: "Pogoń Szczecin", 168: "Zagłębie Lubin", 2118: "Wisła Płock", 2300: "Jagiellonia Białystok",
  30974: "Wieczysta Kraków", 3527: "Motor Lublin", 422: "Wisła Kraków", 5689: "Cracovia", 6110: "Korona Kielce", 6112: "Piast Gliwice", 6456: "GKS Katowice",
  7154: "Radomiak Radom", 759: "Śląsk Wrocław", 88: "Widzew Łódź", 9644: "Raków Częstochowa" };
const tmName = (id, fallback) => TM_NAMES[id] || fallback || String(id);
function tmCall(p, ttl = 10 * 60000) {
  const ck = "TM:" + p, hit = cache.get(ck);
  if (hit && Date.now() - hit.t < ttl) return Promise.resolve(hit.v);
  if (inflight.has(ck)) return inflight.get(ck);
  const job = (async () => {
    try {
      const get = () => fetch(TM_BASE + p, { headers: { Accept: "application/json", "User-Agent": "transfermarkt-api" }, signal: AbortSignal.timeout(15000) });
      let r; // przy chwilowym błędzie serwera (5xx / zerwane połączenie) jedna ponowna próba po 1,5 s
      try { r = await get(); } catch { r = null; }
      if (!r || r.status >= 500) { await new Promise((ok) => setTimeout(ok, 1500)); r = await get(); }
      const text = await r.text();
      if (r.headers.get("x-amzn-waf-action") || (r.status === 202 && !text)) throw new HttpErr(503, "Transfermarkt zablokował zapytanie (WAF)");
      if (r.status === 403 || r.status === 429) throw new HttpErr(503, `Transfermarkt odmówił zapytania (${r.status})`);
      if (!r.ok) throw new HttpErr(r.status === 404 ? 404 : 502, `Transfermarkt: błąd ${r.status}`);
      let body; try { body = JSON.parse(text); } catch { throw new HttpErr(502, "Transfermarkt: nieprawidłowa odpowiedź"); }
      if (!body?.success || !("data" in body)) throw new HttpErr(502, "Transfermarkt: nieoczekiwana odpowiedź");
      cache.set(ck, { t: Date.now(), v: body.data });
      return body.data;
    } catch (e) {
      if (hit) return hit.v;
      throw e;
    }
  })().finally(() => inflight.delete(ck));
  inflight.set(ck, job);
  return job;
}
const ids100 = (ids) => ids.map((i) => `ids[]=${encodeURIComponent(i)}`).join("&");
async function tmEntities(route, ids) { // /clubs, /players (partiami po 100)
  const u = [...new Set(ids.filter(Boolean).map(String))].sort(), out = {};
  for (let i = 0; i < u.length; i += 100) for (const e of (await tmCall(`${route}?${ids100(u.slice(i, i + 100))}`, 7 * 24 * HOUR)) || []) out[String(e.id)] = e;
  return out;
}
const inWindow = (m, now = Date.now() / 1000) => m.status !== "finished" && m.status !== "postponed" && m.timestamp - 900 <= now && now <= m.timestamp + 4 * 3600;
function estMinute(ts) { // Transfermarkt nie podaje minuty – szacujemy z godziny startu (1. połowa ~45', przerwa ~15', 2. połowa)
  const e = (Date.now() / 1000 - ts) / 60;
  if (!(e >= 0)) return null;
  if (e <= 47) return `~${Math.max(1, Math.floor(e))}'`;
  if (e <= 62) return "przerwa";
  const m = Math.floor(e - 15);
  return m > 90 ? "~90+'" : `~${m}'`;
}
async function tmSeason() {
  if (Date.now() < CS().tmFailUntil && CS().tmMem) return { ...CS().tmMem, stale: true, why: "Transfermarkt chwilowo niedostępny" };
  if (Date.now() < CS().tmFailUntil) throw new HttpErr(503, "Transfermarkt chwilowo niedostępny");
  try {
    const live = CS().tmMem?.matches.some((m) => inWindow(m));
    const fx = await tmCall(`/competition/${comp()}/fixtures`, live ? 90000 : 30 * 60000);
    const games = (fx?.fixtures || []).flatMap((d) => d.games || []);
    if (!games.length) throw new HttpErr(502, "Transfermarkt: pusty terminarz");
    const clubs = await tmEntities("/clubs", games.flatMap((g) => [g.homeClub?.clubId, g.awayClub?.clubId]));
    const nm = (id) => ({ team_id: String(id), name: tmName(id, clubs[id]?.name), short_name: clubs[id]?.baseDetails?.abbreviation, crest: clubs[id]?.crestUrl || null,
      mv18: clubs[id]?.squadDetails?.top18PlayersMarketValue?.value || clubs[id]?.squadDetails?.currentMarketValue?.value || null });
    const matches = games.map((g) => ({
      src: "tm", match_id: g.gameId, round: g.baseDetails?.gameDay ? `Kolejka ${g.baseDetails.gameDay}` : "Faza pucharowa",
      timestamp: Math.floor(Date.parse(g.baseDetails?.date?.dateTimeUTC) / 1000) || 0,
      home_team: nm(g.homeClub.clubId), away_team: nm(g.awayClub.clubId),
      status: g.isFinished ? "finished" : g.isLive ? "inprogress" : "notstarted",
      home: g.score?.home ?? null, away: g.score?.away ?? null, live: g.isLive && !g.isFinished ? estMinute(Math.floor(Date.parse(g.baseDetails?.date?.dateTimeUTC) / 1000)) : null,
    }));
    CS().tmMem = { tm: true, comp: comp(), matches, stale: false, at: Date.now() };
    return CS().tmMem;
  } catch (e) {
    CS().tmFailUntil = Date.now() + 2 * 60000;
    throw e;
  }
}
async function tmTable(season) {
  try {
    const d = await tmCall(`/competition/${comp()}/table`, season.matches.some((m) => inWindow(m)) ? 5 * 60000 : 30 * 60000);
    const names = new Map(season.matches.flatMap((m) => [[m.home_team.team_id, m.home_team.name], [m.away_team.team_id, m.away_team.name]]));
    const clubs = d?.tables?.[0]?.clubs || [];
    if (clubs.length) return clubs.map((c) => ({ position: c.ranking.current, team: { id: "tm-" + c.clubId, name: names.get(String(c.clubId)) || String(c.clubId) },
      matches: c.game.totalCount, wins: c.game.winCount, draws: c.game.drawCount, losses: c.game.lossCount, scoresFor: c.goal.totalCount, scoresAgainst: c.goal.concededCount, points: c.game.points }))
      .sort((a, b) => a.position - b.position);
  } catch {}
  return tableFrom(season.matches);
}
async function anySeason() { // Transfermarkt -> Flashscore (-> zapis); zapasowe źródła tylko dla Ekstraklasy
  if (!isPL()) return tmSeason();
  try { return await tmSeason(); } catch {}
  return fsSeason();
}
const seasonTable = (s) => (s.tm ? tmTable(s) : fsTable(s));

const tmMoney = (v) => v?.compact ? `${v.compact.prefix}${Number(v.compact.content)}${v.compact.suffix}` : "";
async function tmEventRoute(id, sub) {
  const season = await tmSeason();
  const x = season.matches.find((m) => m.match_id === id);
  const ttl = x?.status === "finished" ? 7 * 24 * HOUR : 60000;
  const d = await tmCall(`/game/${encodeURIComponent(id)}`, ttl);
  if (!sub) {
    const ev = fsEv(x || { src: "tm", match_id: id, round: `Kolejka ${d.baseDetails?.gameDay}`, timestamp: Math.floor(Date.parse(d.baseDetails?.date?.dateTimeUTC) / 1000),
      home_team: { team_id: d.homeClub.clubId, name: d.homeClub.clubId }, away_team: { team_id: d.awayClub.clubId, name: d.awayClub.clubId },
      status: "notstarted", home: d.score?.home ?? null, away: d.score?.away ?? null });
    ev.venue = { stadium: { name: d.stadium?.name }, city: { name: d.stadium?.location?.city } };
    return { event: ev };
  }
  const home = String(d.homeClub?.clubId);
  if (sub === "incidents") {
    const pl = await tmEntities("/players", (d.actions || []).map((a) => a.activePlayerId));
    return { incidents: (d.actions || []).filter((a) => a.type === "GOAL" || a.type === "CARD").map((a) => ({
      incidentType: a.type === "GOAL" ? "goal" : "card",
      incidentClass: a.type === "GOAL" ? (a.actionId === 206 ? "ownGoal" : a.actionId === 204 || a.actionId === 205 ? "penalty" : "regular") : a.actionId === 301 ? "yellow" : a.actionId === 302 ? "yellowRed" : "red",
      time: a.minute, isHome: String(a.clubId) === home, player: { name: pl[a.activePlayerId]?.name || "" } })) };
  }
  if (sub === "stats") {
    const h = d.homeClub?.clubStatistics, a = d.awayClub?.clubStatistics;
    if (!h || !a) return { statistics: [] };
    const rows = [["Posiadanie piłki", (c) => c.gameStatistics?.possessionPercentage, "%"], ["Strzały", (c) => c.goalStatistics?.totalShotAttempts],
      ["Strzały celne", (c) => c.goalStatistics?.onTargetShotAttempts], ["Strzały niecelne", (c) => c.goalStatistics?.offTargetShotAttempts],
      ["Strzały zablokowane", (c) => c.goalStatistics?.blockedShotAttempts], ["Rzuty rożne", (c) => c.setPieceStatistics?.cornersTaken],
      ["Podania celne", (c) => c.passingStatistics?.accuratePasses], ["Faule", (c) => c.penaltyStatistics?.freeKicksConcededFromFouls],
      ["Spalone", (c) => c.defensiveStatistics?.offsides], ["Obrony bramkarza", (c) => c.defensiveStatistics?.saves],
      ["Żółte kartki", (c) => c.gameStatistics?.yellowCards], ["Czerwone kartki", (c) => c.gameStatistics?.redCards]];
    const items = rows.map(([name, f, suf]) => ({ name, hv: f(h), av: f(a), suf: suf || "" })).filter((r) => r.hv != null && r.av != null)
      .map((r) => ({ name: r.name, home: `${r.hv}${r.suf}`, away: `${r.av}${r.suf}`, homeValue: Number(r.hv) || 0, awayValue: Number(r.av) || 0 }));
    return { statistics: [{ period: "ALL", groups: [{ groupName: "Statystyki", statisticsItems: items }] }] };
  }
  const all = [d.homeClub, d.awayClub].flatMap((c) => [...(c?.lineup?.players || []), ...(c?.lineup?.substitutes || [])]).map((p) => p.id);
  const pl = all.length ? await tmEntities("/players", all) : {};
  const side = (c) => c?.lineup?.players?.length && { formation: c.tactic?.tactic, players: [
    ...c.lineup.players.map((p) => ({ player: { id: p.id, name: pl[p.id]?.name || p.id }, shirtNumber: p.shirtNumber, substitute: false })),
    ...(c.lineup.substitutes || []).map((p) => ({ player: { id: p.id, name: pl[p.id]?.name || p.id }, shirtNumber: p.shirtNumber, substitute: true })) ] };
  return { home: side(d.homeClub) || undefined, away: side(d.awayClub) || undefined };
}

// ---------- Transfermarkt: dane drużyny (skład, wartości, kontuzje, strzelcy) ----------
async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; try { out[k] = await fn(items[k]); } catch { out[k] = null; } }
  }));
  return out;
}
const POS_PL = { GOALKEEPER: "Bramkarze", DEFENDER: "Obrońcy", MIDFIELDER: "Pomocnicy", ATTACK: "Napastnicy", FORWARD: "Napastnicy" };
const REASON_PL = [[/yellow card suspension/i, "zawieszenie za kartki"], [/red card suspension/i, "zawieszenie za czerwoną kartkę"], [/cruciate ligament/i, "zerwane więzadła krzyżowe"],
  [/groin/i, "uraz pachwiny"], [/ankle/i, "uraz kostki"], [/knee/i, "uraz kolana"], [/hamstring/i, "uraz mięśnia dwugłowego"], [/muscle|muscular/i, "uraz mięśniowy"],
  [/thigh/i, "uraz uda"], [/calf/i, "uraz łydki"], [/foot/i, "uraz stopy"], [/back/i, "uraz pleców"], [/shoulder/i, "uraz barku"], [/ill|virus|flu|pneumonia/i, "choroba"],
  [/fracture|broken/i, "złamanie"], [/surgery|operation/i, "po operacji"], [/injur/i, "kontuzja"]];
const plReason = (n) => REASON_PL.find(([re]) => re.test(String(n || "")))?.[1] || String(n || "kontuzja");
const todayIso = () => new Date().toISOString().slice(0, 10);
// ---------- wyceny AI (silnik Football Market Value z repo transfer-, plik z tools/fmv_export.py) ----------
let FMV;
function fmv() {
  if (FMV === undefined) { try { FMV = JSON.parse(fs.readFileSync(path.join(__dirname, "fmv-values.json"), "utf8")); } catch { FMV = null; } }
  return FMV;
}
const aiOf = (id) => { const r = fmv()?.p?.[String(id)]; return r ? { mv: r[0] * 1e3, lo: r[1] * 1e3, hi: r[2] * 1e3 } : null; };
const fmvMeta = () => fmv() && { asOf: fmv().asOf, model: fmv().model };
async function playerAi(id) {
  const r = fmv()?.p?.[String(id)];
  const e = (await tmEntities("/players", [id]).catch(() => ({})))[String(id)] || {}, mvd = e.marketValueDetails?.current;
  const ix = SIDX.data?.byPlayer.get(String(id)); // klub i rozgrywki z indeksu wyszukiwarki (jeśli gotowy)
  const base = { id: String(id), name: e.name || ix?.name || String(id), age: e.lifeDates?.age ?? null, position: e.attributes?.position?.name || null,
    tm: mvd?.value ?? mvd?.amount ?? null, contract: e.attributes?.contractUntil || null, club: ix ? { id: ix.clubId, name: ix.club, comps: ix.comps } : null, ...fmvMeta() };
  if (!r) { if (!e.name) throw new HttpErr(404, "Nie znaleziono zawodnika"); return { ...base, mv: null }; }
  const K = (v) => (v == null ? null : v * 1e3);
  return { ...base,
    mv: K(r[0]), lo: K(r[1]), hi: K(r[2]), tv: K(r[3]), tvLo: K(r[4]), tvHi: K(r[5]), forecast: { 6: K(r[6]), 12: K(r[7]), 24: K(r[8]) },
    quality: r[9], uncertainty: r[10], summary: r[11], factors: r[12].map(([f, v]) => ({ factor: f, pct: v })), history: r[13].map(([y, v]) => ({ year: y, mv: K(v) })) };
}
async function valuesRoute() { // wszyscy zawodnicy drużyn z bieżących rozgrywek, którzy mają wycenę AI
  const st = CS();
  if (st.VAL && Date.now() - st.VAL.at < 6 * HOUR) return st.VAL.data;
  if (st.VALp) return st.VALp;
  st.VALp = (async () => {
    if (!fmv()) throw new HttpErr(503, "Brak pliku z wycenami AI");
    const season = await tmSeason(), table = await tmTable(season);
    const clubs = table.map((r) => ({ id: r.team.id.replace("tm-", ""), name: r.team.name }));
    const squads = await pool(clubs, 6, (c) => tmCall(`/club/${c.id}/squad`, 12 * HOUR).catch(() => null));
    const members = clubs.flatMap((c, i) => (squads[i]?.squad || []).filter((m) => m.type === "current" || !m.type).map((m) => ({ pid: String(m.playerId), club: c })));
    const valued = members.filter((m) => fmv().p[m.pid]);
    const ents = await tmEntities("/players", valued.map((m) => m.pid));
    const players = valued.map(({ pid, club }) => {
      const e = ents[pid] || {}, mvd = e.marketValueDetails?.current, a = aiOf(pid);
      return { id: pid, name: e.name || pid, club: club.name, clubId: club.id, pos: POS_PL[e.attributes?.positionGroup] || "Inni",
        age: e.lifeDates?.age ?? null, tm: mvd?.value ?? mvd?.amount ?? null, ai: a.mv, lo: a.lo, hi: a.hi };
    });
    const data = { ...fmvMeta(), clubs: clubs.length, squadPlayers: members.length, players };
    st.VAL = { at: Date.now(), data };
    return data;
  })().finally(() => { st.VALp = null; });
  return st.VALp;
}

async function gameRoute() { // gra „Tajemniczy zawodnik”: zawodnicy z obecnych kadr drużyn bieżących rozgrywek
  const st = CS();
  if (st.GAME && Date.now() - st.GAME.at < 6 * HOUR) return st.GAME.data;
  if (st.GAMEp) return st.GAMEp;
  st.GAMEp = (async () => {
    const season = await tmSeason(), table = await tmTable(season);
    const clubs = table.map((r) => ({ id: r.team.id.replace("tm-", ""), name: r.team.name }));
    const squads = await pool(clubs, 6, (c) => tmCall(`/club/${c.id}/squad`, 12 * HOUR).catch(() => null));
    const members = clubs.flatMap((c, i) => (squads[i]?.squad || []).filter((m) => m.type === "current" || !m.type).map((m) => ({ pid: String(m.playerId), num: m.shirtNumber ?? null, club: c })));
    const ents = await tmEntities("/players", members.map((m) => m.pid));
    const GRP = { GOALKEEPER: "BR", DEFENDER: "OBR", MIDFIELDER: "POM", ATTACK: "NAP", FORWARD: "NAP" };
    const players = members.map(({ pid, num, club }) => {
      const e = ents[pid]; if (!e?.name) return null;
      const a = e.attributes || {}, mv = e.marketValueDetails?.current, nat = e.nationalityDetails?.nationalities || {};
      return { id: pid, name: e.name, club: club.name, clubId: club.id, nat: nat.nationalityId ?? null, nat2: nat.secondNationalityId ?? null,
        grp: GRP[a.positionGroup] || null, pos: a.position?.shortName || null, age: e.lifeDates?.age ?? null, num, mv: mv?.value ?? mv?.amount ?? null, img: e.portraitUrl || null };
    }).filter((p) => p && p.grp && p.age && p.nat);
    const data = { comp: comp(), clubs: clubs.length, players };
    st.GAME = { at: Date.now(), data };
    return data;
  })().finally(() => { st.GAMEp = null; });
  return st.GAMEp;
}

const teamMemo = new Map();
function tmTeam(clubId, season) {
  const tk = comp() + ":" + clubId, hit = teamMemo.get(tk);
  if (hit?.v && Date.now() - hit.t < 3 * HOUR) return Promise.resolve(hit.v);
  if (hit?.p) return hit.p; // trwa już liczenie
  const p = (async () => {
    const [club, stadium, coachRec, squadRec] = await Promise.all([
      tmCall(`/club/${clubId}`, 24 * HOUR), tmCall(`/club/${clubId}/stadium`, 24 * HOUR).catch(() => null),
      tmCall(`/club/${clubId}/coach`, 24 * HOUR).catch(() => null), tmCall(`/club/${clubId}/squad`, 12 * HOUR)]);
    const members = (squadRec?.squad || []).filter((m) => m.type === "current" || !m.type);
    const [pl, coaches] = await Promise.all([tmEntities("/players", members.map((m) => m.playerId)),
      coachRec?.coachId ? tmEntities("/coaches", [coachRec.coachId]).catch(() => ({})) : {}]);
    const squad = members.map((m) => {
      const p = pl[m.playerId] || {}, mv = p.marketValueDetails?.current;
      return { id: String(m.playerId), name: p.name || String(m.playerId), shirt: m.shirtNumber, captain: !!m.isCaptain,
        position: POS_PL[p.attributes?.positionGroup] || "Inni", detail: p.attributes?.position?.name || "", age: p.lifeDates?.age ?? null,
        contract: p.attributes?.contractUntil || null, value: mv?.value ?? mv?.amount ?? null, ai: aiOf(m.playerId) };
    }).sort((a, b) => (b.value || 0) - (a.value || 0));
    // niedostępni: sprawdzamy 22 najcenniejszych zawodników (kontuzje + zawieszenia), wynik w cache na 4 h
    const today = todayIso(), tops = squad.slice(0, 22);
    const unavailable = (await pool(tops, 6, async (pl1) => {
      const [inj, abs] = await Promise.all([tmCall(`/player/${pl1.id}/injury`, 4 * HOUR).catch(() => null), tmCall(`/player/${pl1.id}/absence`, 4 * HOUR).catch(() => null)]);
      const out = [];
      for (const x of inj?.injuries || []) if (!x.end || x.end >= today) out.push({ name: pl1.name, type: "kontuzja", reason: plReason(x.name), until: x.end || null });
      for (const x of abs?.absences || []) if (x.seasonId >= 2026 && x.end && x.end >= today) out.push({ name: pl1.name, type: "zawieszenie", reason: plReason(x.name), until: x.end });
      return out.slice(0, 2);
    })).flat().filter(Boolean);
    // strzelcy i asystenci z rozegranych meczów ligowych (mecz z cache 24 h)
    const games = season.matches.filter((m) => m.status === "finished" && (m.home_team.team_id === String(clubId) || m.away_team.team_id === String(clubId)));
    const gd = await pool(games, 4, (m) => tmCall(`/game/${m.match_id}`, 7 * 24 * HOUR));
    const tally = new Map();
    for (const g of gd) for (const a of g?.actions || []) {
      if (a.type !== "GOAL" || a.actionId === 206 || String(a.clubId) !== String(clubId)) continue;
      const add = (id, f) => { if (!id) return; const t = tally.get(String(id)) || { g: 0, a: 0 }; t[f]++; tally.set(String(id), t); };
      add(a.activePlayerId, "g"); add(a.passivePlayerId, "a");
    }
    const missing = [...tally.keys()].filter((id) => !pl[id]);
    const extra = missing.length ? await tmEntities("/players", missing).catch(() => ({})) : {};
    const scorers = [...tally.entries()].map(([id, t]) => ({ name: (pl[id] || extra[id])?.name || id, goals: t.g, assists: t.a }))
      .sort((a, b) => b.goals - a.goals || b.assists - a.assists).slice(0, 6);
    const total = squad.reduce((n, p) => n + (p.value || 0), 0);
    return { name: tmName(clubId, club?.name), stadium: stadium && { name: stadium.name, capacity: stadium.capacity, city: stadium.location?.city },
      coach: coaches[coachRec?.coachId]?.name || null, squad, squadValue: total, unavailable, scorers };
  })();
  teamMemo.set(tk, { t: Date.now(), p });
  p.then((v) => teamMemo.set(tk, { t: Date.now(), v })).catch(() => teamMemo.delete(tk));
  return p;
}
const mln = (v) => (v == null ? null : Math.round(v / 100000) / 10);
const withDeadline = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms))]).catch(() => null);
function teamCtx(t) {
  if (!t) return undefined;
  return { trener: t.coach, wartosc_skladu_mln_eur: mln(t.squadValue),
    najcenniejsi_zawodnicy: t.squad.slice(0, 5).map((p) => `${p.name} (${p.detail || p.position}, ${mln(p.value)} mln €)`),
    niedostepni_zawodnicy: t.unavailable.map((u) => `${u.name} – ${u.reason}${u.until ? " do " + u.until : ""}`),
    najlepsi_strzelcy_druzyny: t.scorers.slice(0, 3).map((s) => `${s.name}: ${s.goals} goli, ${s.assists} asyst`) };
}

async function teamPage(clubId) {
  const P = "tm-", season = await tmSeason(), rows = await tmTable(season);
  const row = rows.find((r) => r.team.id === P + clubId);
  if (!row) throw new HttpErr(404, `Nie znaleziono drużyny w tabeli ${COMPS[comp()].gen}`);
  const fin = season.matches.filter((m) => m.status === "finished" && m.home != null).sort((a, b) => b.timestamp - a.timestamp);
  const mine = fin.filter((m) => m.home_team.team_id === clubId || m.away_team.team_id === clubId);
  const now = Date.now() / 1000;
  const nextM = season.matches.filter((m) => (m.status === "notstarted" || m.status === "inprogress") && m.timestamp > now - 4 * 3600 &&
    (m.home_team.team_id === clubId || m.away_team.team_id === clubId)).sort((a, b) => a.timestamp - b.timestamp)[0];
  let next = null, h2h = [];
  if (nextM) {
    const home = nextM.home_team.team_id === clubId, opp = home ? nextM.away_team : nextM.home_team;
    h2h = fin.filter((m) => [m.home_team.team_id, m.away_team.team_id].includes(clubId) && [m.home_team.team_id, m.away_team.team_id].includes(opp.team_id))
      .map((m) => `${m.home_team.name} ${m.home}:${m.away} ${m.away_team.name} (${m.round})`);
    next = { eventId: P + nextM.match_id, home, opponent: opp.name, opponentId: P + opp.team_id, round: roundNo(nextM.round), date: nextM.timestamp };
  }
  ensureGames(season);
  const info = await tmTeam(clubId, season);
  const profile = CS().GAMES.running ? null : leagueProfiles(season).teams.find((t) => t.id === P + clubId) || null;
  return { profile, profileProgress: { done: CS().GAMES.done, total: CS().GAMES.total }, team: { id: P + clubId, name: row.team.name }, table: row, form: fsFormOf(mine, clubId, 6), next, h2h, stats: fsStats(mine, clubId),
    stadium: info.stadium, coach: info.coach, squad: info.squad, squadValue: info.squadValue, unavailable: info.unavailable, scorers: info.scorers, fmv: fmvMeta(), note: seasonNote(season),
    tips: (() => { try { return teamTips(season, clubId); } catch { return null; } })() };
}

// ---------- analiza AI na danych z Flashscore (wszystko z danych sezonu – 0 dodatkowych zapytań) ----------
function recOf(ms, id, home) {
  const r = { M: 0, Z: 0, R: 0, P: 0, gz: 0, gs: 0 };
  for (const m of ms) {
    const isH = m.home_team.team_id === id; if (home !== undefined && isH !== home) continue;
    const gf = isH ? m.home : m.away, ga = isH ? m.away : m.home;
    r.M++; r.gz += gf; r.gs += ga; if (gf > ga) r.Z++; else if (gf < ga) r.P++; else r.R++;
  }
  return { mecze: r.M, zwyciestwa: r.Z, remisy: r.R, porazki: r.P, bramki: `${r.gz}:${r.gs}`, punkty: r.Z * 3 + r.R };
}
function fsFormOf(ms, id, n = 6) {
  return ms.slice(0, n).map((m) => {
    const home = m.home_team.team_id === id, gf = home ? m.home : m.away, ga = home ? m.away : m.home, o = home ? m.away_team : m.home_team;
    return { eventId: pfxOf(m) + m.match_id, date: new Date(m.timestamp * 1000).toISOString().slice(0, 10), opponent: o.name, home, gf, ga,
      res: gf > ga ? "Z" : gf < ga ? "P" : "R", homeTeamId: pfxOf(m) + m.home_team.team_id, awayTeamId: pfxOf(m) + m.away_team.team_id };
  });
}
function fsStats(ms, id) {
  const n = ms.length || 1; let gf = 0, ga = 0, cs = 0, btts = 0, o25 = 0;
  for (const m of ms) { const h = m.home_team.team_id === id, a = h ? m.home : m.away, b = h ? m.away : m.home;
    gf += a; ga += b; if (b === 0) cs++; if (a > 0 && b > 0) btts++; if (a + b > 2) o25++; }
  const r2 = (x) => Math.round(x * 100) / 100;
  return { mecze: ms.length, srednia_goli_zdobytych: r2(gf / n), srednia_goli_straconych: r2(ga / n), czyste_konta: cs, mecze_z_golami_obu_druzyn: btts, mecze_powyzej_2_5_gola: o25,
    u_siebie: recOf(ms, id, true), na_wyjezdzie: recOf(ms, id, false) };
}

// ---------- tabele cząstkowe (dom / wyjazd / forma) ----------
function splitTable(season, mode) {
  const P = season.tm ? "tm-" : "fs-", t = new Map();
  const get = (tm) => { if (!t.has(tm.team_id)) t.set(tm.team_id, { id: tm.team_id, name: tm.name, n: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, pts: 0 }); return t.get(tm.team_id); };
  const fin = season.matches.filter((m) => m.status === "finished" && m.home != null && m.away != null).sort((a, b) => b.timestamp - a.timestamp);
  for (const m of season.matches) { get(m.home_team); get(m.away_team); }
  const left = new Map(); // forma: ostatnie 5 meczów każdej drużyny
  const add = (r, gf, ga) => { r.n++; r.gf += gf; r.ga += ga; if (gf > ga) { r.w++; r.pts += 3; } else if (gf < ga) r.l++; else { r.d++; r.pts++; } };
  for (const m of fin) {
    const hr = get(m.home_team), ar = get(m.away_team);
    if (mode === "home") add(hr, m.home, m.away);
    else if (mode === "away") add(ar, m.away, m.home);
    else { for (const [r, id, gf, ga] of [[hr, m.home_team.team_id, m.home, m.away], [ar, m.away_team.team_id, m.away, m.home]]) {
      const c = left.get(id) || 0; if (c < 5) { add(r, gf, ga); left.set(id, c + 1); } } }
  }
  return [...t.values()].sort((x, y) => y.pts - x.pts || (y.gf - y.ga) - (x.gf - x.ga) || y.gf - x.gf || x.name.localeCompare(y.name, "pl"))
    .map((r, i) => ({ position: i + 1, team: { id: P + r.id, name: r.name }, matches: r.n, wins: r.w, draws: r.d, losses: r.l, scoresFor: r.gf, scoresAgainst: r.ga, points: r.pts }));
}

// ---------- królowie strzelców / asyst / kartek (agregacja wszystkich meczów z Transfermarkt) ----------
async function computeLeaders(season) {
  const LD = CS().LD;
  LD.running = true; LD.err = null;
  try {
    const games = season.matches.filter((m) => m.status === "finished" && m.home != null);
    LD.done = 0; LD.total = games.length;
    let failed = 0;
    const gd = await pool(games, 5, async (m) => { try { const g = await tmCall(`/game/${m.match_id}`, 7 * 24 * HOUR); LD.done++; return g; } catch { failed++; LD.done++; return null; } });
    const P = new Map(), get = (id, club) => { id = String(id); if (!P.has(id)) P.set(id, { id, club: String(club || ""), g: 0, pen: 0, a: 0, y: 0, r: 0 }); const p = P.get(id); if (club) p.club = String(club); return p; };
    for (const g of gd) for (const a of g?.actions || []) {
      if (a.type === "GOAL" && a.actionId !== 206) {
        if (a.activePlayerId) { const p = get(a.activePlayerId, a.clubId); p.g++; if (a.actionId === 204 || a.actionId === 205) p.pen++; }
        if (a.passivePlayerId) get(a.passivePlayerId, a.clubId).a++;
      } else if (a.type === "CARD" && a.activePlayerId) { const p = get(a.activePlayerId, a.clubId); if (a.actionId === 301) p.y++; else p.r++; }
    }
    const pl = await tmEntities("/players", [...P.keys()]);
    const clubName = new Map(season.matches.flatMap((m) => [[m.home_team.team_id, m.home_team.name], [m.away_team.team_id, m.away_team.name]]));
    const all = [...P.values()].map((p) => ({ id: "tm-" + p.id, name: pl[p.id]?.name || p.id, club: clubName.get(p.club) || "", clubId: "tm-" + p.club, g: p.g, pen: p.pen, a: p.a, y: p.y, r: p.r }));
    const top = (key, f, k = 15) => all.filter((p) => f(p) > 0).sort(key).slice(0, k);
    LD.data = {
      scorers: top((x, y) => y.g - x.g || y.a - x.a || x.name.localeCompare(y.name, "pl"), (p) => p.g),
      assists: top((x, y) => y.a - x.a || y.g - x.g || x.name.localeCompare(y.name, "pl"), (p) => p.a),
      cards: top((x, y) => y.r * 3 + y.y - (x.r * 3 + x.y) || x.name.localeCompare(y.name, "pl"), (p) => p.y + p.r),
      matches: games.length, failed };
    LD.n = failed ? -1 : games.length; LD.at = failed ? Date.now() - 50 * 60000 : Date.now(); // przy błędach odświeżymy po ~10 min
  } catch (e) { LD.err = String(e.message || e); } finally { LD.running = false; }
}
async function leadersRoute() {
  const LD = CS().LD;
  const season = await tmSeason();
  const n = season.matches.filter((m) => m.status === "finished" && m.home != null).length;
  const fresh = LD.data && LD.n === n && Date.now() - LD.at < HOUR;
  if (!fresh && !LD.running && !(LD.err && Date.now() - LD.at < 5 * 60000)) { LD.at = LD.at || 0; computeLeaders(season).then(() => { if (LD.err) LD.at = Date.now(); }); }
  if (LD.data) return { ready: true, refreshing: LD.running, ...LD.data };
  if (LD.err && !LD.running) throw new HttpErr(502, "Nie udało się policzyć rankingów: " + LD.err);
  return { ready: false, done: LD.done, total: LD.total || n };
}

// ---------- dane meczowe: statystyki klubów, minuty i rodzaje goli ze wszystkich rozegranych meczów ----------
function slimGame(g) {
  const side = (c) => { const ps = c?.lineup?.players || [], ages = ps.map((p) => p.ageAtGameDate).filter(Number.isFinite);
    return { id: String(c?.clubId), tactic: c?.tactic?.tactic || null, st: c?.clubStatistics || {}, age: ages.length ? ages.reduce((a, b) => a + b, 0) / ages.length : null, value: c?.squadMarketValue?.value ?? null }; };
  return { home: side(g.homeClub), away: side(g.awayClub), hs: g.score?.home, as: g.score?.away,
    goals: (g.actions || []).filter((a) => a.type === "GOAL").map((a) => ({ min: a.minute || 0, add: a.addedTime || 0, club: String(a.clubId), kind: a.actionId })),
    cards: (g.actions || []).filter((a) => a.type === "CARD").map((a) => ({ club: String(a.clubId), kind: a.actionId })) };
}
function ensureGames(season) {
  const need = season.matches.filter((m) => m.status === "finished" && m.home != null && !CS().GAMES.map.has(String(m.match_id)));
  if (!need.length) return null;
  if (CS().GAMES.running) return CS().GAMES.running;
  CS().GAMES.total = need.length; CS().GAMES.done = 0;
  CS().GAMES.running = pool(need, 5, async (m) => {
    try { const g = await tmCall(`/game/${m.match_id}`, 7 * 24 * HOUR); if (g) CS().GAMES.map.set(String(m.match_id), slimGame(g)); } catch {}
    CS().GAMES.done++;
  }).finally(() => { CS().GAMES.running = null; });
  return CS().GAMES.running;
}

// ---------- profil gry drużyny ----------
const PERIODS = ["1–15'", "16–30'", "31–45'", "46–60'", "61–75'", "76–90'"];
const periodOf = (min) => (min <= 15 ? 0 : min <= 30 ? 1 : min <= 45 ? 2 : min <= 60 ? 3 : min <= 75 ? 4 : 5);
// key, etykieta, grupa, format, wyżej=lepiej (null = cecha stylu, bez oceny), [mocna strona, słaba strona]
const METRICS = [
  ["gf", "Bramki zdobyte / mecz", "Atak", "n2", true, ["Najskuteczniejszy atak", "Mało bramek"]],
  ["shots", "Strzały / mecz", "Atak", "n1", true, ["Dużo strzałów", "Rzadko strzela"]],
  ["sotPct", "Celność strzałów", "Atak", "pct", true, ["Celne strzały", "Strzela niecelnie"]],
  ["conv", "Skuteczność (gole / strzały)", "Atak", "pct", true, ["Zamienia okazje na gole", "Marnuje okazje"]],
  ["corners", "Rzuty rożne / mecz", "Atak", "n1", true, ["Często zmusza rywala do rożnych", "Rzadko wymusza rożne"]],
  ["ga", "Bramki stracone / mecz", "Obrona", "n2", false, ["Szczelna obrona", "Traci dużo bramek"]],
  ["shotsAg", "Strzały rywali / mecz", "Obrona", "n1", false, ["Ogranicza strzały rywali", "Pozwala rywalom strzelać"]],
  ["sotAg", "Celne strzały rywali / mecz", "Obrona", "n1", false, ["Rzadko zagrożona celnymi strzałami", "Dużo celnych strzałów rywali"]],
  ["cs", "Mecze z czystym kontem", "Obrona", "pct", true, ["Często zachowuje czyste konto", "Rzadko zachowuje czyste konto"]],
  ["tackleSucc", "Skuteczność odbiorów", "Obrona", "pct", true, ["Skuteczne w odbiorze", "Przegrywa pojedynki"]],
  ["tackles", "Odbiory / mecz", "Obrona", "n1", null, []],
  ["clearances", "Wybicia / mecz", "Obrona", "n1", null, []],
  ["poss", "Posiadanie piłki", "Kontrola gry", "pct", null, []],
  ["passes", "Podania / mecz", "Kontrola gry", "n0", null, []],
  ["passAcc", "Celność podań", "Kontrola gry", "pct", true, ["Dokładne w rozegraniu", "Niedokładne podania"]],
  ["offsides", "Spalone / mecz", "Kontrola gry", "n1", false, ["Rzadko łapie się na spalonym", "Często łapie się na spalonym"]],
  ["fouls", "Faule / mecz", "Dyscyplina", "n1", false, ["Gra czysto", "Dużo fauli"]],
  ["yellow", "Żółte kartki / mecz", "Dyscyplina", "n2", false, ["Mało kartek", "Dużo kartek"]],
  ["late", "Bramki po 75. minucie (zdobyte)", "Charakter", "n0", true, ["Groźna w końcówkach", "Rzadko trafia w końcówkach"]],
  ["lateAg", "Bramki po 75. minucie (stracone)", "Charakter", "n0", false, ["Pewna w końcówkach", "Traci bramki w końcówkach"]],
  ["firstPts", "Punkty / mecz po zdobyciu pierwszego gola", "Charakter", "n2", true, ["Potrafi dowieźć prowadzenie", "Roztrwania prowadzenie"]],
  ["behindPts", "Punkty / mecz po straconym pierwszym golu", "Charakter", "n2", true, ["Odrabia straty", "Po straconym golu rzadko punktuje"]],
  ["homePpg", "Punkty / mecz u siebie", "Charakter", "n2", true, ["Twierdza na własnym stadionie", "Słabo punktuje u siebie"]],
  ["awayPpg", "Punkty / mecz na wyjeździe", "Charakter", "n2", true, ["Groźna na wyjazdach", "Słabo punktuje na wyjazdach"]],
  ["age", "Średni wiek wyjściowej jedenastki", "Skład", "n1", null, []],
];
const GT = { head: [203], pen: [204, 205], set: [207, 211], long: [209], counter: [208] };
function rawProfile(season, id) {
  const fin = season.matches.filter((m) => m.status === "finished" && m.home != null && (m.home_team.team_id === id || m.away_team.team_id === id)).sort((a, b) => a.timestamp - b.timestamp);
  const acc = { n: 0, ns: 0, goalsFor: 0, goalsAg: 0, gamesCS: 0 }, S = {}, add = (k, v) => { if (Number.isFinite(v)) { (S[k] ||= [0, 0]); S[k][0] += v; S[k][1]++; } };
  const timing = { scored: Array(6).fill(0), conceded: Array(6).fill(0) }, types = { head: 0, pen: 0, set: 0, long: 0, counter: 0, own: 0, open: 0, total: 0 };
  const forms = new Map(), ppg = { h: [0, 0], a: [0, 0] }, first = { sP: 0, sN: 0, cP: 0, cN: 0 }, ages = [];
  const series = []; let late = 0, lateAg = 0, withData = 0, value = null;
  for (const m of fin) {
    const home = m.home_team.team_id === id, gf = home ? m.home : m.away, ga = home ? m.away : m.home, pts = gf > ga ? 3 : gf === ga ? 1 : 0;
    acc.n++; acc.goalsFor += gf; acc.goalsAg += ga; if (ga === 0) acc.gamesCS++;
    const pp = home ? ppg.h : ppg.a; pp[0] += pts; pp[1]++;
    const g = CS().GAMES.map.get(String(m.match_id)); if (!g) continue;
    withData++;
    const me = home ? g.home : g.away, op = home ? g.away : g.home, st = me.st, os = op.st;
    add("poss", st.gameStatistics?.possessionPercentage); add("passes", st.passingStatistics?.totalPasses);
    if (st.passingStatistics?.totalPasses) { add("passAccN", st.passingStatistics.accuratePasses); add("passAccD", st.passingStatistics.totalPasses); }
    add("shots", st.goalStatistics?.totalShotAttempts); add("sot", st.goalStatistics?.onTargetShotAttempts);
    add("shotsAg", os.goalStatistics?.totalShotAttempts); add("sotAg", os.goalStatistics?.onTargetShotAttempts);
    add("tackles", st.defensiveStatistics?.totalTackles); add("tackS", st.defensiveStatistics?.successfulTackles);
    add("clearances", st.defensiveStatistics?.clearances); add("offsides", st.defensiveStatistics?.offsides);
    add("corners", st.setPieceStatistics?.cornersTaken); add("fouls", st.penaltyStatistics?.freeKicksConcededFromFouls);
    add("yellow", st.gameStatistics?.yellowCards);
    series.push({ round: roundNo(m.round), opp: home ? m.away_team.name : m.home_team.name, home, gf, ga, pts, poss: st.gameStatistics?.possessionPercentage ?? null,
      shots: st.goalStatistics?.totalShotAttempts ?? null, shotsAg: os.goalStatistics?.totalShotAttempts ?? null,
      passAcc: st.passingStatistics?.totalPasses ? Math.round((st.passingStatistics.accuratePasses / st.passingStatistics.totalPasses) * 1000) / 10 : null });
    if (me.tactic) forms.set(me.tactic, (forms.get(me.tactic) || 0) + 1);
    if (me.age != null) ages.push(me.age); if (me.value) value = me.value;
    const gl = g.goals.map((x) => ({ ...x, t: x.min + x.add / 100 })).sort((a, b) => a.t - b.t);
    for (const x of gl) {
      const mine = x.club === id; (mine ? timing.scored : timing.conceded)[periodOf(x.min)]++;
      if (x.min > 75) { if (mine) late++; else lateAg++; }
      if (mine) { types.total++; const k = Object.keys(GT).find((q) => GT[q].includes(x.kind)); if (x.kind === 206) { types.own++; } else if (k) types[k]++; else types.open++; }
    }
    if (gl[0]) { if (gl[0].club === id) { first.sP += pts; first.sN++; } else { first.cP += pts; first.cN++; } }
  }
  const avg = (k) => (S[k] ? S[k][0] / S[k][1] : null), ratio = (a, b) => (a != null && b ? a / b : null), per = (a, n) => (n ? a / n : null);
  const sumOf = (k) => (S[k] ? S[k][0] : 0);
  const v = {
    gf: per(acc.goalsFor, acc.n), ga: per(acc.goalsAg, acc.n), cs: per(acc.gamesCS, acc.n) != null ? (acc.gamesCS / acc.n) * 100 : null,
    shots: avg("shots"), sotPct: S.shots ? (sumOf("sot") / sumOf("shots")) * 100 : null, conv: S.shots ? (fin.filter((m) => CS().GAMES.map.has(String(m.match_id))).reduce((a, m) => a + (m.home_team.team_id === id ? m.home : m.away), 0) / sumOf("shots")) * 100 : null,
    corners: avg("corners"), shotsAg: avg("shotsAg"), sotAg: avg("sotAg"), tackles: avg("tackles"), tackleSucc: S.tackles ? (sumOf("tackS") / sumOf("tackles")) * 100 : null,
    clearances: avg("clearances"), poss: avg("poss"), passes: avg("passes"), passAcc: S.passAccD ? (sumOf("passAccN") / sumOf("passAccD")) * 100 : null,
    offsides: avg("offsides"), fouls: avg("fouls"), yellow: avg("yellow"), late, lateAg,
    firstPts: first.sN >= 3 ? first.sP / first.sN : null, behindPts: first.cN >= 3 ? first.cP / first.cN : null,
    homePpg: per(ppg.h[0], ppg.h[1]), awayPpg: per(ppg.a[0], ppg.a[1]), age: ages.length ? ages.reduce((a, b) => a + b, 0) / ages.length : null };
  const gtot = types.total || 1;
  return { v, withData, matches: acc.n, timing, types, typeShare: { head: types.head / gtot, set: types.set / gtot, pen: types.pen / gtot, long: types.long / gtot, counter: types.counter / gtot },
    formations: [...forms.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })), value, first, series };
}
const fmtV = (f, x) => (x == null ? "–" : f === "pct" ? `${Math.round(x * 10) / 10}%` : f === "n0" ? String(Math.round(x * 10) / 10).replace(/\.0$/, "") : f === "n1" ? (Math.round(x * 10) / 10).toFixed(1) : (Math.round(x * 100) / 100).toFixed(2));
function leagueProfiles(season) {
  const key = `${season.matches.filter((m) => m.status === "finished").length}:${CS().GAMES.map.size}`;
  if (CS().profMemo?.key === key) return CS().profMemo.v;
  const ids = [...new Set(season.matches.flatMap((m) => [m.home_team.team_id, m.away_team.team_id]))];
  const names = new Map(season.matches.flatMap((m) => [[m.home_team.team_id, m.home_team.name], [m.away_team.team_id, m.away_team.name]]));
  const raw = new Map(ids.map((id) => [id, rawProfile(season, id)]));
  const ranks = new Map(ids.map((id) => [id, {}])), avgs = {}, ext = {};
  for (const [k, , , , hi] of METRICS) {
    const arr = ids.map((id) => [id, raw.get(id).v[k]]).filter(([, x]) => x != null);
    if (!arr.length) continue;
    const dirHigh = hi !== false; arr.sort((a, b) => (dirHigh ? b[1] - a[1] : a[1] - b[1]));
    arr.forEach(([id], i) => { ranks.get(id)[k] = i + 1; });
    avgs[k] = arr.reduce((a, b) => a + b[1], 0) / arr.length; ext[k] = { n: arr.length, best: arr[0][1], worst: arr[arr.length - 1][1] };
  }
  const RADAR = { "Atak": ["gf", "shots", "conv"], "Obrona": ["ga", "shotsAg", "sotAg"], "Kontrola": ["poss", "passAcc", "passes"], "Dyscyplina": ["fouls", "yellow"], "Końcówki": ["late", "lateAg"], "Charakter": ["firstPts", "behindPts", "homePpg", "awayPpg"] };
  const STYLE = ["gf", "ga", "shots", "shotsAg", "sotPct", "corners", "poss", "passes", "passAcc", "tackles", "clearances", "fouls", "offsides", "late"];
  const mu = {}, sd = {};
  for (const k of STYLE) { const xs = ids.map((id) => raw.get(id).v[k]).filter((x) => x != null); mu[k] = xs.reduce((a, b) => a + b, 0) / (xs.length || 1); sd[k] = Math.sqrt(xs.reduce((a, b) => a + (b - mu[k]) ** 2, 0) / (xs.length || 1)) || 1; }
  const zv = (id) => STYLE.map((k) => { const x = raw.get(id).v[k]; return x == null ? 0 : (x - mu[k]) / sd[k]; });
  const Z = new Map(ids.map((id) => [id, zv(id)]));
  const dist = (a, b) => Math.sqrt(Z.get(a).reduce((s2, x, i) => s2 + (x - Z.get(b)[i]) ** 2, 0) / STYLE.length); // średnia różnica w odchyleniach standardowych
  const maxWD = Math.max(0, ...ids.map((id) => raw.get(id).withData)), minData = Math.min(5, Math.max(2, maxWD - 1));
  const teams = ids.map((id) => {
    const r = raw.get(id), rk = ranks.get(id);
    const N = (k) => ext[k]?.n || ids.length;
    const judged = METRICS.filter(([k, , , , hi]) => hi !== null && rk[k] && r.withData >= minData || (hi !== null && ["homePpg", "awayPpg"].includes(k) && rk[k]));
    const scored = judged.map(([k, label, grp, f, hi, ph]) => ({ k, label, f, ph, r: rk[k], val: r.v[k], s: (N(k) + 1 - 2 * rk[k]) / (N(k) - 1) }));
    const fmtS = (x, top) => `${top ? x.ph[0] : x.ph[1]} — ${x.label.toLowerCase()}: ${fmtV(x.f, x.val)} (${x.r}. w lidze${x.r === 1 ? " – najlepszy wynik" : x.r === N(x.k) ? " – najgorszy wynik" : ""})`;
    const strengths = scored.filter((x) => x.s >= 0.5).sort((a, b) => b.s - a.s).slice(0, 5).map((x) => fmtS(x, true));
    const weaknesses = scored.filter((x) => x.s <= -0.5).sort((a, b) => a.s - b.s).slice(0, 5).map((x) => fmtS(x, false));
    const tags = [], R = (k) => rk[k] || 99, n = ids.length;
    if (r.withData >= minData) {
      if (R("poss") <= 5 && R("passAcc") <= 8) tags.push("Gra pozycyjna"); else if (R("poss") <= 4) tags.push("Dominuje w posiadaniu");
      if (R("poss") >= n - 5) tags.push(R("clearances") <= 5 ? "Głęboka obrona" : "Niskie posiadanie");
      if (R("poss") >= n - 6 && r.typeShare.counter + r.typeShare.long > 0.12) tags.push("Groźna z kontry");
      if (R("ga") <= 3) tags.push("Szczelna defensywa"); if (R("gf") <= 3) tags.push("Skuteczny atak");
      if (R("shots") <= 3) tags.push("Dużo strzałów");
      if (r.types.total >= 8 && r.typeShare.set >= 0.2) tags.push("Groźna po stałych fragmentach");
      if (r.types.total >= 8 && r.typeShare.head >= 0.25) tags.push("Gra górą");
      if (R("late") <= 3) tags.push("Mocna końcówkami");
      if (R("behindPts") <= 3) tags.push("Odrabia straty");
      if (R("fouls") >= n - 2 || R("yellow") >= n - 2) tags.push("Twarda, kartkowa gra");
    }
    const pct = (k) => (rk[k] ? Math.round(((N(k) - rk[k]) / (N(k) - 1)) * 100) : null);
    const radar = Object.fromEntries(Object.entries(RADAR).map(([ax, ks]) => { const ps = ks.map(pct).filter((x) => x != null); return [ax, ps.length ? Math.round(ps.reduce((a, b) => a + b, 0) / ps.length) : null]; }));
    const others = ids.filter((o) => o !== id).map((o) => [o, dist(id, o)]).sort((a, b) => a[1] - b[1]);
    const simPct = (d) => Math.round(100 * Math.exp(-0.7 * d));
    const similar = others.slice(0, 3).map(([o, d]) => ({ id: "tm-" + o, name: names.get(o), sim: simPct(d) })), different = others.slice(-2).reverse().map(([o, d]) => ({ id: "tm-" + o, name: names.get(o), sim: simPct(d) }));
    return { id: "tm-" + id, name: names.get(id), matches: r.matches, withData: r.withData,
      metrics: Object.fromEntries(METRICS.map(([k]) => [k, r.v[k] == null ? null : Math.round(r.v[k] * 100) / 100])),
      ranks: rk, pct: Object.fromEntries(METRICS.map(([k]) => [k, pct(k)])), strengths, weaknesses, tags: tags.slice(0, 5),
      timing: r.timing, types: r.types, formations: r.formations.slice(0, 3), value: r.value, radar, similar, different, series: r.series };
  });
  const v = { defs: METRICS.map(([key, label, group, f, hi]) => ({ key, label, group, fmt: f, better: hi === null ? null : hi ? "high" : "low", avg: avgs[key] ?? null })), teams,
    ready: !CS().GAMES.running && CS().GAMES.map.size > 0, progress: { done: CS().GAMES.done, total: CS().GAMES.total } };
  CS().profMemo = { key, v }; return v;
}
async function profilesRoute() {
  const season = await tmSeason();
  ensureGames(season);
  const v = leagueProfiles(season);
  return { ...v, ready: !CS().GAMES.running, progress: { done: CS().GAMES.done, total: CS().GAMES.total }, note: seasonNote(season) };
}

// ---------- opis stylu gry przez AI (bez prognoz i typów) ----------
async function profileAi(clubId) {
  const season = await tmSeason(); await ensureGames(season);
  const P = leagueProfiles(season), t = P.teams.find((x) => x.id === "tm-" + clubId);
  if (!t) throw new HttpErr(404, "Nie znaleziono drużyny");
  const key = `prof:${comp()}:${clubId}:${t.matches}`, hit = analysisCache.get(key);
  if (hit && Date.now() - hit.t < 6 * HOUR) return hit.v;
  const t0 = Date.now(); analysisLog = analysisLog.filter((x) => t0 - x < HOUR);
  if (analysisLog.length >= 20) throw new HttpErr(429, "Limit 20 opisów na godzinę został osiągnięty. Spróbuj później.");
  const rows = await tmTable(season), row = rows.find((r) => r.team.id === "tm-" + clubId);
  const fin = season.matches.filter((m) => m.status === "finished" && m.home != null).sort((a, b) => b.timestamp - a.timestamp);
  const mine = fin.filter((m) => m.home_team.team_id === clubId || m.away_team.team_id === clubId);
  const info = await withDeadline(tmTeam(clubId, season), 30000);
  const mets = P.defs.map((d) => `${d.label}: ${fmtV(d.fmt, t.metrics[d.key])} (${t.ranks[d.key] ? t.ranks[d.key] + ". w lidze, średnia ligi " + fmtV(d.fmt, d.avg) : "brak"})`);
  const ctx = { druzyna: t.name, tabela: row && { miejsce: row.position, punkty: row.points, bilans: `${row.wins}-${row.draws}-${row.losses}`, bramki: `${row.scoresFor}:${row.scoresAgainst}` },
    forma: fsFormOf(mine, clubId, 6).map((m) => `${m.home ? "(d)" : "(w)"} ${m.opponent} ${m.gf}:${m.ga}`), statystyki_na_tle_ligi: mets,
    mocne_strony_z_danych: t.strengths, slabe_strony_z_danych: t.weaknesses, etykiety_stylu: t.tags,
    minuty_goli: Object.fromEntries(PERIODS.map((p, i) => [p, `zdobyte ${t.timing.scored[i]}, stracone ${t.timing.conceded[i]}`])),
    jak_strzela_bramki: t.types, najczestsze_ustawienia: t.formations, trener: info?.coach, najlepsi_strzelcy: info?.scorers?.slice(0, 4).map((s) => `${s.name}: ${s.goals} goli, ${s.assists} asyst`),
    niedostepni: info?.unavailable?.map((u) => `${u.name} – ${u.reason}`), wartosc_skladu_mln_eur: info ? mln(info.squadValue) : null };
  analysisLog.push(t0);
  const system = `Jesteś analitykiem taktycznym. Analizujesz drużyny w rozgrywkach: ${COMPS[comp()].name}${isPL() ? "" : " (porównanie dotyczy tylko meczów w tych rozgrywkach, a \"liga\" oznacza wszystkie drużyny fazy ligowej)"}. Opisujesz, JAK GRA drużyna: styl, mocne i słabe strony. Opierasz się WYŁĄCZNIE na dostarczonych danych ` +
    "(nie wymyślaj faktów, których tam nie ma). NIE podajesz prognoz wyników, typów ani szans na wygraną i nie odnosisz się do zakładów. Piszesz po polsku, rzeczowo i przystępnie dla kibica. Zwracasz wyłącznie jeden obiekt JSON, bez markdown.";
  const user = `Dane:\n${JSON.stringify(ctx, null, 1)}\n\nZwróć JSON o schemacie:\n{"w_skrocie":"2 zdania: jaką drużyną jest ${t.name}","styl_gry":"3-4 zdania o stylu (posiadanie, tempo, ustawienie, jak buduje akcje)",` +
    `"jak_atakuje":"2-3 zdania","jak_sie_broni":"2-3 zdania","mocne_strony":["..","..",".."],"slabe_strony":["..","..",".."],"kluczowi_zawodnicy":["imię i nazwisko – krótko dlaczego"],"na_co_zwrocic_uwage":["..",".."]}`;
  const text = await nvidia([{ role: "system", content: system }, { role: "user", content: user }]);
  const v = { ai: parseJson(text), raw: null, model: NV_MODEL, generatedAt: Date.now() };
  if (!v.ai) v.raw = text;
  analysisCache.set(key, { t: Date.now(), v });
  return v;
}

// ---------- podgląd meczu przed startem (bez prognoz) ----------
async function previewPage(matchId) {
  const season = await tmSeason(), m = season.matches.find((x) => String(x.match_id) === String(matchId));
  if (!m) throw new HttpErr(404, "Nie znaleziono meczu");
  const rows = await tmTable(season), hid = m.home_team.team_id, aid = m.away_team.team_id;
  const fin = season.matches.filter((x) => x.status === "finished" && x.home != null).sort((a, b) => b.timestamp - a.timestamp);
  const mine = (id) => fin.filter((x) => x.home_team.team_id === id || x.away_team.team_id === id);
  const h2h = fin.filter((x) => [x.home_team.team_id, x.away_team.team_id].includes(hid) && [x.home_team.team_id, x.away_team.team_id].includes(aid))
    .map((x) => ({ eventId: "tm-" + x.match_id, home: x.home_team.name, away: x.away_team.name, score: `${x.home}:${x.away}`, round: x.round, date: x.timestamp }));
  const [th, ta] = await Promise.all([withDeadline(tmTeam(hid, season), 12000), withDeadline(tmTeam(aid, season), 12000)]);
  const side = (id, t) => ({ id: "tm-" + id, table: rows.find((r) => r.team.id === "tm-" + id) || null, form: fsFormOf(mine(id), id, 5), stats: fsStats(mine(id), id),
    unavailable: t ? t.unavailable : null, scorers: t ? t.scorers.slice(0, 3) : null, value: t ? mln(t.squadValue) : null, coach: t?.coach || null });
  return { event: fsEv(m), home: side(hid, th), away: side(aid, ta), h2h, loading: !th || !ta, note: seasonNote(season) };
}

// ---------- typy AI: model Poissona (poprawka Dixona-Colesa) ----------
// log(oczekiwane gole) = poziom + przewaga gospodarza + atak − obrona rywala + γ·(wartość kadry − wartość kadry rywala)
// Siły ataku/obrony ściągane do zera (ridge), więc przy małej liczbie meczów decyduje wartość kadry (top 18, Transfermarkt).
// parametry dobrane testem wstecznym (sezon 2026/27, 4 rozgrywki, ~350 meczów) pod najlepszą kalibrację prawdopodobieństw
const TP0 = { ridge: 30, rho: -0.05, decay: 0.004, g0: 0.25, gs: 100, wx: 0, wr: 0 }; // wx: udział jakości okazji (strzały) w sile drużyn, wr: wpływ dni odpoczynku // domyślne; serwer sam je dostraja (patrz „uczenie modelu” niżej)
let TP = { ...TP0 }, CAL = { a: 1, bx: 0 }, PVER = 0; // aktualne parametry, kalibracja prawdopodobieństw, wersja (unieważnia pamięć podręczną)
// ---- dodatkowe cechy modelu: jakość okazji (strzały) i dni odpoczynku; włączane tylko, gdy test wsteczny pokazuje poprawę ----
let RESTC = { key: "", map: new Map() };
function restMap() { // terminy rozegranych meczów każdej drużyny we wszystkich rozgrywkach (te same id klubów)
  const ms = Object.values(STATE).flatMap((s) => (s.tmMem?.matches || []).filter((m) => m.status === "finished" && m.timestamp)), key = String(ms.length);
  if (RESTC.key !== key) {
    const map = new Map();
    for (const m of ms) for (const t of [m.home_team.team_id, m.away_team.team_id]) (map.get(t) || map.set(t, []).get(t)).push(m.timestamp);
    for (const a of map.values()) a.sort((x, y) => x - y);
    RESTC = { key, map };
  }
  return RESTC.map;
}
function restDays(team, ts) { const a = restMap().get(team); if (!a) return 5; let prev = null; for (const x of a) { if (x >= ts - 3600) break; prev = x; } return prev == null ? 7 : Math.min(7, (ts - prev) / 86400); }
const restDr = (h, a, ts) => Math.max(-4, Math.min(4, restDays(h, ts) - restDays(a, ts))) / 4; // przewaga wypoczęcia gospodarza w skali -1..1
function xgSide(st) { const g = st?.goalStatistics; return g && g.totalShotAttempts != null ? lvXg({ sot: g.onTargetShotAttempts, off: g.offTargetShotAttempts, blk: g.blockedShotAttempts, corners: st.setPieceStatistics?.cornersTaken }) : null; }
function tipData(season) {
  const mv = new Map();
  for (const m of season.matches) for (const t of [m.home_team, m.away_team]) if (t.mv18) mv.set(t.team_id, t.mv18);
  const done = season.matches.filter((m) => m.status === "finished" && m.home != null && m.away != null && m.timestamp)
    .map((m) => { const g = CS().GAMES.map.get(String(m.match_id)), xh = xgSide(g?.home?.st), xa = xgSide(g?.away?.st), h = m.home_team.team_id, a = m.away_team.team_id;
      return { h, a, gh: m.home, ga: m.away, t: m.timestamp, xh: xh != null && xa != null ? xh : null, xa: xh != null && xa != null ? xa : null, dr: restDr(h, a, m.timestamp) }; });
  return { mv, done };
}
function fitTips(done, mv, asOf) {
  const ids = [...new Set([...mv.keys(), ...done.flatMap((m) => [m.h, m.a])])], ix = new Map(ids.map((id, i) => [id, i])), N = ids.length;
  const lmv = ids.map((id) => (mv.get(id) ? Math.log(mv.get(id)) : null)), known = lmv.filter((x) => x != null);
  const mean = known.reduce((a, b) => a + b, 0) / (known.length || 1), sd = Math.sqrt(known.reduce((a, b) => a + (b - mean) ** 2, 0) / (known.length || 1)) || 1;
  const z = lmv.map((x) => (x == null ? 0 : (x - mean) / sd));
  const att = new Float64Array(N), def = new Float64Array(N);
  let mu = Math.log(1.3), h = 0.2, g = TP.g0;
  const xd = done.filter((m) => m.xh != null), sG = xd.reduce((a, m) => a + m.gh + m.ga, 0), sX = xd.reduce((a, m) => a + m.xh + m.xa, 0), xs = xd.length >= 20 && sX > 0 ? sG / sX : 0, wx = xs ? TP.wx : 0;
  const ms = done.map((m) => ({ i: ix.get(m.h), j: ix.get(m.a), dr: m.dr || 0, w: Math.exp(-TP.decay * Math.max(0, (asOf - m.t) / 86400)),
    gh: wx && m.xh != null ? (1 - wx) * m.gh + wx * m.xh * xs : m.gh, ga: wx && m.xh != null ? (1 - wx) * m.ga + wx * m.xa * xs : m.ga }));
  const lam = (m) => { const dz = z[m.i] - z[m.j], o = TP.wr * m.dr; return [Math.exp(mu + h + att[m.i] - def[m.j] + g * dz + o), Math.exp(mu + att[m.j] - def[m.i] - g * dz - o), dz]; };
  // kroki Newtona po kolei dla grup parametrów (poziom, przewaga gospodarza, wpływ kadry, ataki, obrony) – zbiega się stabilnie
  if (ms.length) for (let it = 0; it < 40; it++) {
    let G = 0, H = 0;
    for (const m of ms) { const [lh, la] = lam(m); G += m.w * (m.gh - lh + m.ga - la); H += m.w * (lh + la); } mu += G / H;
    G = 0; H = 0; for (const m of ms) { const [lh] = lam(m); G += m.w * (m.gh - lh); H += m.w * lh; } h += (G - 2 * (h - 0.2)) / (H + 2);
    G = 0; H = 0; for (const m of ms) { const [lh, la, dz] = lam(m); G += m.w * ((m.gh - lh) - (m.ga - la)) * dz; H += m.w * (lh + la) * dz * dz; } g += (G - TP.gs * (g - TP.g0)) / (H + TP.gs);
    const gA = new Float64Array(N), hA = new Float64Array(N);
    for (const m of ms) { const [lh, la] = lam(m); gA[m.i] += m.w * (m.gh - lh); hA[m.i] += m.w * lh; gA[m.j] += m.w * (m.ga - la); hA[m.j] += m.w * la; }
    for (let k = 0; k < N; k++) att[k] += (gA[k] - TP.ridge * att[k]) / (hA[k] + TP.ridge);
    const gD = new Float64Array(N), hD = new Float64Array(N);
    for (const m of ms) { const [lh, la] = lam(m); gD[m.j] -= m.w * (m.gh - lh); hD[m.j] += m.w * lh; gD[m.i] -= m.w * (m.ga - la); hD[m.i] += m.w * la; }
    for (let k = 0; k < N; k++) def[k] += (gD[k] - TP.ridge * def[k]) / (hD[k] + TP.ridge);
  }
  const P = (hid, aid, raw, dr = 0) => {
    const i = ix.get(hid), j = ix.get(aid), zi = i == null ? 0 : z[i], zj = j == null ? 0 : z[j];
    const ai = i == null ? 0 : att[i], aj = j == null ? 0 : att[j], di = i == null ? 0 : def[i], dj = j == null ? 0 : def[j];
    const lh = Math.exp(mu + h + ai - dj + g * (zi - zj) + TP.wr * dr), la = Math.exp(mu + aj - di - g * (zi - zj) - TP.wr * dr);
    const r = scoreProbs(lh, la); return raw ? r : applyCal(r);
  };
  const rating = (id) => { const i = ix.get(id); return i == null ? null : { att: att[i], def: def[i], z: z[i] }; };
  return { P, rating, ids, mu, h, g, n: done.length };
}
function scoreProbs(lh, la) {
  const pois = (l, k) => { let p = Math.exp(-l); for (let x = 1; x <= k; x++) p *= l / x; return p; };
  let p1 = 0, px = 0, p2 = 0, best = [0, 0, 0], tot = 0; const grid = [];
  for (let a = 0; a <= 9; a++) for (let b = 0; b <= 9; b++) {
    let p = pois(lh, a) * pois(la, b);
    if (a === 0 && b === 0) p *= 1 - lh * la * TP.rho; else if (a === 0 && b === 1) p *= 1 + lh * TP.rho;
    else if (a === 1 && b === 0) p *= 1 + la * TP.rho; else if (a === 1 && b === 1) p *= 1 - TP.rho;
    grid.push([a, b, p]); tot += p;
  }
  for (const [a, b, p0] of grid) { const p = p0 / tot; if (a > b) p1 += p; else if (a === b) px += p; else p2 += p; }
  const pick = p1 >= px && p1 >= p2 ? "1" : p2 >= px ? "2" : "X";
  for (const [a, b, p0] of grid) if (outcome(a, b) === pick && p0 / tot > best[2]) best = [a, b, p0 / tot]; // najbardziej prawdopodobny wynik zgodny z typem
  return { p1, px, p2, pick, xgH: lh, xgA: la, score: [best[0], best[1]], pScore: best[2], grid: grid.map(([a, b, p]) => [a, b, p / tot]) };
}
function calProbs(p1, px, p2, c = CAL) { // kalibracja: skala logitów + przesunięcie remisu
  const z = [Math.log(Math.max(p1, 1e-9)), Math.log(Math.max(px, 1e-9)) + c.bx, Math.log(Math.max(p2, 1e-9))].map((v) => v * c.a), m = Math.max(...z), e = z.map((v) => Math.exp(v - m)), t = e[0] + e[1] + e[2];
  return [e[0] / t, e[1] / t, e[2] / t];
}
function applyCal(r) {
  const { grid, ...rest } = r;
  if (CAL.a === 1 && CAL.bx === 0) return rest;
  const [p1, px, p2] = calProbs(r.p1, r.px, r.p2), pick = p1 >= px && p1 >= p2 ? "1" : p2 >= px ? "2" : "X";
  let best = [0, 0, 0]; for (const [a, b, p] of grid) if (outcome(a, b) === pick && p > best[2]) best = [a, b, p];
  return { ...rest, p1, px, p2, pick, score: [best[0], best[1]], pScore: best[2] };
}
const outcome = (a, b) => (a > b ? "1" : a < b ? "2" : "X");
function tipModel(season) { // model na wszystkich zakończonych meczach (pamięć do zmiany liczby meczów)
  const st = CS(), { mv, done } = tipData(season), key = PVER + ":" + done.length + ":" + mv.size + ":" + CS().GAMES.map.size + ":" + RESTC.key;
  if (st.TIPM?.key !== key) st.TIPM = { key, m: fitTips(done, mv, Math.floor(Date.now() / 1000)) };
  return st.TIPM.m;
}
function tipBacktest(season) { // test wsteczny: każdą kolejkę typuje model znający tylko wcześniejsze mecze
  const st = CS(), { mv, done } = tipData(season), key = PVER + ":" + done.length + ":" + mv.size + ":" + CS().GAMES.map.size + ":" + RESTC.key;
  if (st.TIPB?.key === key) return st.TIPB.v;
  const byRound = new Map();
  for (const m of season.matches) { const r = roundNo(m.round); if (!r || m.status !== "finished" || m.home == null) continue; (byRound.get(r) || byRound.set(r, []).get(r)).push(m); }
  let n = 0, hit = 0, exact = 0, brier = 0, home = 0, fav = 0, draws = 0;
  const rounds = [], teams = new Map();
  for (const r of [...byRound.keys()].sort((a, b) => a - b)) {
    const ms = byRound.get(r), start = Math.min(...ms.map((m) => m.timestamp));
    const model = fitTips(done.filter((d) => d.t < start - 3600), mv, start);
    let rn = 0, rh = 0;
    for (const m of ms) {
      const p = model.P(m.home_team.team_id, m.away_team.team_id, false, restDr(m.home_team.team_id, m.away_team.team_id, m.timestamp)), o = outcome(m.home, m.away);
      n++; rn++; if (p.pick === o) { hit++; rh++; } if (p.score[0] === m.home && p.score[1] === m.away) exact++;
      for (const [side, tm] of [["1", m.home_team], ["2", m.away_team]]) { // statystyka trafności per drużyna
        const t = teams.get(tm.team_id) || teams.set(tm.team_id, { n: 0, hit: 0, exact: 0, favN: 0, favHit: 0, undN: 0, undHit: 0, list: [] }).get(tm.team_id);
        const ok = p.pick === o; t.n++; if (ok) t.hit++; if (p.score[0] === m.home && p.score[1] === m.away) t.exact++;
        if (p.pick === side) { t.favN++; if (ok) t.favHit++; } else if (p.pick !== "X") { t.undN++; if (ok) t.undHit++; }
        t.list.push({ id: m.match_id, round: r, home: m.home_team.name, away: m.away_team.name, pick: p.pick, score: p.score, res: [m.home, m.away], ok });
      }
      brier += (p.p1 - (o === "1")) ** 2 + (p.px - (o === "X")) ** 2 + (p.p2 - (o === "2")) ** 2;
      if (o === "1") home++; if (o === "X") draws++;
      const mh = mv.get(m.home_team.team_id) || 0, ma = mv.get(m.away_team.team_id) || 0;
      if ((mh >= ma ? "1" : "2") === o) fav++;
    }
    rounds.push({ round: r, n: rn, hit: rh });
  }
  const v = { n, hit, acc: n ? hit / n : null, exact: n ? exact / n : null, brier: n ? brier / n : null,
    baseHome: n ? home / n : null, baseValue: n ? fav / n : null, drawShare: n ? draws / n : null, rounds };
  st.TIPB = { key, v, teams };
  return v;
}
function teamTips(season, clubId) { // jak model trafiał mecze tej drużyny (test wsteczny sezonu)
  tipBacktest(season);
  const t = CS().TIPB?.teams.get(clubId);
  if (!t || !t.n) return null;
  const pc = (a, b) => (b ? a / b : null);
  return { n: t.n, hit: t.hit, acc: t.hit / t.n, exact: t.exact, favN: t.favN, favAcc: pc(t.favHit, t.favN), undN: t.undN, undAcc: pc(t.undHit, t.undN),
    recent: t.list.slice(-8).reverse() };
}
// --- baza: typ zapisany przed meczem (aktualizowany najpóźniej 1 h przed startem), potem rozliczany ---
const DB_URL = process.env.DATABASE_URL;
const MEM_DB = { tips: new Map(), kv: new Map(), pushSubs: new Map(), nba: new Map() };
if (!DB_URL) console.warn("[AI Studio] DATABASE_URL not set — using in-memory store (data will not persist across restarts)");

function memSql(query, params = []) {
  const q = query.replace(/\s+/g, " ").trim();
  const nowMs = Date.now(), nowIso = () => new Date().toISOString();
  if (/^(CREATE TABLE|ALTER TABLE)\b/i.test(q)) return [];

  if (/FROM app_kv/i.test(q)) {
    const m = q.match(/WHERE k = '([^']+)'/i);
    const k = m ? m[1] : params[0];
    return MEM_DB.kv.has(k) ? [{ v: MEM_DB.kv.get(k) }] : [];
  }
  if (/INSERT INTO app_kv/i.test(q)) {
    const m = q.match(/VALUES \('([^']+)', \$1\)/i);
    const k = m ? m[1] : params[0], v = m ? params[0] : params[1];
    if (/DO NOTHING/i.test(q)) { if (!MEM_DB.kv.has(k)) MEM_DB.kv.set(k, v); }
    else MEM_DB.kv.set(k, v);
    return [];
  }

  if (/SELECT endpoint, p256dh, auth FROM push_subs/i.test(q)) return [...MEM_DB.pushSubs.values()];
  if (/SELECT count\(\*\)::int AS n FROM push_subs/i.test(q)) return [{ n: MEM_DB.pushSubs.size }];
  if (/INSERT INTO push_subs/i.test(q)) {
    MEM_DB.pushSubs.set(params[0], { endpoint: params[0], p256dh: params[1], auth: params[2], created_at: nowIso(), fails: 0 });
    return [];
  }
  if (/DELETE FROM push_subs WHERE endpoint = \$1/i.test(q)) { MEM_DB.pushSubs.delete(params[0]); return []; }
  if (/DELETE FROM push_subs WHERE fails >= 5/i.test(q)) {
    for (const [k, v] of MEM_DB.pushSubs) if (v.fails >= 5) MEM_DB.pushSubs.delete(k);
    return [];
  }
  if (/UPDATE push_subs SET fails = 0/i.test(q)) { const s = MEM_DB.pushSubs.get(params[0]); if (s) s.fails = 0; return []; }
  if (/UPDATE push_subs SET fails = fails \+ 1/i.test(q)) { const s = MEM_DB.pushSubs.get(params[0]); if (s) s.fails++; return []; }

  if (/SELECT id FROM nba_games/i.test(q)) return [...MEM_DB.nba.values()].map((r) => ({ id: r.id }));
  if (/SELECT \* FROM nba_games ORDER BY t/i.test(q)) return [...MEM_DB.nba.values()].sort((a, b) => a.t - b.t);
  if (/INSERT INTO nba_games/i.test(q)) {
    for (let i = 0; i + 15 < params.length; i += 16) {
      const id = params[i];
      if (!MEM_DB.nba.has(id)) {
        MEM_DB.nba.set(id, { id, season: params[i + 1], t: params[i + 2], home: params[i + 3], away: params[i + 4], hs: params[i + 5], aws: params[i + 6],
          ml_h: params[i + 7], ml_a: params[i + 8], spread: params[i + 9], sp_h: params[i + 10], sp_a: params[i + 11], total: params[i + 12], ov: params[i + 13], un: params[i + 14], prov: params[i + 15] });
      }
    }
    return [];
  }

  if (/INSERT INTO ai_tips/i.test(q)) {
    const key = `${params[0]}:${params[1]}`, ex = MEM_DB.tips.get(key), koIso = new Date(Number(params[3]) * 1000).toISOString();
    const row = { comp: params[0], match_id: params[1], round: params[2], kickoff: koIso, home: params[4], away: params[5], home_id: params[6], away_id: params[7],
      p_home: params[8], p_draw: params[9], p_away: params[10], pick: params[11], xg_home: params[12], xg_away: params[13], score_h: params[14], score_a: params[15],
      created_at: ex?.created_at || nowIso(), updated_at: nowIso(), res_h: ex?.res_h ?? null, res_a: ex?.res_a ?? null, settled_at: ex?.settled_at ?? null,
      correct: ex?.correct ?? null, exact: ex?.exact ?? null, brier: ex?.brier ?? null, reason: ex?.reason ?? null, reason_key: ex?.reason_key ?? null, reason_at: ex?.reason_at ?? null,
      pushed_pre: ex?.pushed_pre ?? false, pushed_res: ex?.pushed_res ?? false, sb_pick: ex?.sb_pick ?? null, sb_at: ex?.sb_at ?? null, sb_won: ex?.sb_won ?? null, sb_done: ex?.sb_done ?? false };
    if (!ex || (!ex.settled_at && nowMs < Date.parse(ex.kickoff) - 3600000 && nowMs < Date.parse(koIso) - 3600000)) MEM_DB.tips.set(key, row);
    return [];
  }
  const tipRows = (c) => [...MEM_DB.tips.values()].filter((r) => r.comp === c);
  if (/SELECT \* FROM ai_tips WHERE comp = \$1/i.test(q)) return tipRows(params[0]);
  if (/FROM ai_tips WHERE comp = \$1 AND settled_at IS NULL AND kickoff < now\(\)/i.test(q)) return tipRows(params[0]).filter((r) => !r.settled_at && Date.parse(r.kickoff) < nowMs);
  if (/FROM ai_tips WHERE comp = \$1 AND NOT pushed_pre/i.test(q)) return tipRows(params[0]).filter((r) => !r.pushed_pre && !r.settled_at && Date.parse(r.kickoff) > nowMs && Date.parse(r.kickoff) < nowMs + 90 * 60000).sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff));
  if (/FROM ai_tips WHERE comp = \$1 AND NOT pushed_res/i.test(q)) return tipRows(params[0]).filter((r) => !r.pushed_res && r.settled_at && Date.parse(r.settled_at) > nowMs - 12 * 3600000).sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff));
  if (/FROM ai_tips WHERE comp = \$1 AND settled_at IS NULL AND kickoff > now\(\) \+ interval '1 hour'/i.test(q)) return tipRows(params[0]).filter((r) => !r.settled_at && Date.parse(r.kickoff) > nowMs + 3600000 && Date.parse(r.kickoff) < nowMs + 7 * 86400000).sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff));
  if (/FROM ai_tips WHERE comp = \$1 AND settled_at IS NOT NULL AND sb_pick IS NOT NULL AND NOT sb_done/i.test(q)) return tipRows(params[0]).filter((r) => r.settled_at && r.sb_pick && !r.sb_done);
  if (/SELECT sb_pick, sb_won FROM ai_tips WHERE comp = \$1/i.test(q)) return tipRows(params[0]).filter((r) => r.sb_done && r.sb_won != null).sort((a, b) => Date.parse(b.kickoff) - Date.parse(a.kickoff));
  if (/UPDATE ai_tips SET res_h = \$3/i.test(q)) { const r = MEM_DB.tips.get(`${params[0]}:${params[1]}`); if (r) Object.assign(r, { res_h: params[2], res_a: params[3], correct: params[4], exact: params[5], brier: params[6], settled_at: nowIso() }); return []; }
  if (/UPDATE ai_tips SET reason = \$3/i.test(q)) { const r = MEM_DB.tips.get(`${params[0]}:${params[1]}`); if (r) Object.assign(r, { reason: params[2], reason_key: params[3], reason_at: nowIso() }); return []; }
  if (/UPDATE ai_tips SET pushed_pre = true/i.test(q)) { const set = new Set(params[1] || []); for (const r of tipRows(params[0])) if (set.has(r.match_id)) r.pushed_pre = true; return []; }
  if (/UPDATE ai_tips SET pushed_res = true/i.test(q)) { const set = new Set(params[1] || []); for (const r of tipRows(params[0])) if (set.has(r.match_id)) r.pushed_res = true; return []; }
  if (/UPDATE ai_tips SET sb_pick = \$3/i.test(q)) { const r = MEM_DB.tips.get(`${params[0]}:${params[1]}`); if (r && (!/settled_at IS NULL/i.test(q) || (!r.settled_at && nowMs < Date.parse(r.kickoff) - 3600000))) Object.assign(r, { sb_pick: params[2], sb_at: nowIso() }); return []; }
  if (/UPDATE ai_tips SET sb_done = true/i.test(q)) { const r = MEM_DB.tips.get(`${params[0]}:${params[1]}`); if (r) r.sb_done = true; return []; }
  if (/UPDATE ai_tips SET sb_won = \$3/i.test(q)) { const r = MEM_DB.tips.get(`${params[0]}:${params[1]}`); if (r) Object.assign(r, { sb_won: params[2], sb_done: true }); return []; }
  return [];
}

async function sql(query, params = []) {
  if (!DB_URL) return memSql(query, params);
  const r = await fetch(`https://${new URL(DB_URL).host}/sql`, { method: "POST", headers: { "Neon-Connection-String": DB_URL, "Content-Type": "application/json" },
    body: JSON.stringify({ query, params }), signal: AbortSignal.timeout(20000) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpErr(502, `Baza danych: ${d.message || r.status}`);
  return d.rows || [];
}
let tipsSchema = null;
const ensureTipsSchema = () => (tipsSchema ||= sql(`CREATE TABLE IF NOT EXISTS ai_tips (
  comp text NOT NULL, match_id text NOT NULL, round int, kickoff timestamptz NOT NULL, home text, away text, home_id text, away_id text,
  p_home real, p_draw real, p_away real, pick text, xg_home real, xg_away real, score_h int, score_a int,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  res_h int, res_a int, settled_at timestamptz, correct boolean, exact boolean, brier real, PRIMARY KEY (comp, match_id))`).catch((e) => { tipsSchema = null; throw e; }));
const TIP_HORIZON = 7 * 86400, TIP_FREEZE = 3600;
async function syncTips() { // zapis typów na najbliższe 7 dni + rozliczenie zakończonych meczów (bieżące rozgrywki)
  await ensureTipsSchema();
  const season = await tmSeason(), model = tipModel(season), now = Math.floor(Date.now() / 1000), c = comp();
  const up = season.matches.filter((m) => m.status === "notstarted" && m.timestamp > now + TIP_FREEZE && m.timestamp < now + TIP_HORIZON);
  let saved = 0, settled = 0;
  for (const m of up) {
    const p = model.P(m.home_team.team_id, m.away_team.team_id, false, restDr(m.home_team.team_id, m.away_team.team_id, m.timestamp));
    await sql(`INSERT INTO ai_tips (comp, match_id, round, kickoff, home, away, home_id, away_id, p_home, p_draw, p_away, pick, xg_home, xg_away, score_h, score_a)
      VALUES ($1,$2,$3,to_timestamp($4),$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
      ON CONFLICT (comp, match_id) DO UPDATE SET kickoff = EXCLUDED.kickoff, p_home = EXCLUDED.p_home, p_draw = EXCLUDED.p_draw, p_away = EXCLUDED.p_away, pick = EXCLUDED.pick,
        xg_home = EXCLUDED.xg_home, xg_away = EXCLUDED.xg_away, score_h = EXCLUDED.score_h, score_a = EXCLUDED.score_a, updated_at = now()
      WHERE ai_tips.settled_at IS NULL AND now() < ai_tips.kickoff - interval '1 hour' AND now() < EXCLUDED.kickoff - interval '1 hour'`,
      [c, String(m.match_id), roundNo(m.round), m.timestamp, m.home_team.name, m.away_team.name, m.home_team.team_id, m.away_team.team_id,
        p.p1, p.px, p.p2, p.pick, p.xgH, p.xgA, p.score[0], p.score[1]]);
    saved++;
  }
  const open = await sql(`SELECT match_id, p_home, p_draw, p_away, pick, score_h, score_a FROM ai_tips WHERE comp = $1 AND settled_at IS NULL AND kickoff < now()`, [c]);
  const byId = new Map(season.matches.map((m) => [String(m.match_id), m]));
  for (const t of open) {
    const m = byId.get(t.match_id); if (!m || m.status !== "finished" || m.home == null) continue;
    const o = outcome(m.home, m.away), br = (t.p_home - (o === "1")) ** 2 + (t.p_draw - (o === "X")) ** 2 + (t.p_away - (o === "2")) ** 2;
    await sql(`UPDATE ai_tips SET res_h = $3, res_a = $4, correct = $5, exact = $6, brier = $7, settled_at = now() WHERE comp = $1 AND match_id = $2`,
      [c, t.match_id, m.home, m.away, t.pick === o, t.score_h === m.home && t.score_a === m.away, br]);
    settled++;
  }
  CS().TIPS_AT = 0; // odśwież pamięć typów
  return { saved, settled };
}
async function storedTips() { // zapisane typy bieżących rozgrywek (pamięć 60 s)
  const st = CS();
  if (st.TIPS && Date.now() - st.TIPS_AT < 60000) return st.TIPS;
  try { await ensureTipsSchema(); const rows = await sql(`SELECT * FROM ai_tips WHERE comp = $1`, [comp()]); st.TIPS = new Map(rows.map((r) => [r.match_id, r])); st.TIPS_AT = Date.now(); }
  catch { st.TIPS ||= new Map(); }
  return st.TIPS;
}
function tipFor(m, model, stored) { // typ do pokazania przy meczu: zapisany (zamrożony) albo wstępny
  const s = stored.get(String(m.match_id));
  if (s) return { p1: s.p_home, px: s.p_draw, p2: s.p_away, pick: s.pick, score: [s.score_h, s.score_a], xg: [s.xg_home, s.xg_away], saved: true, savedAt: s.updated_at,
    settled: !!s.settled_at, correct: s.correct, exact: s.exact };
  if (m.status !== "notstarted") return null; // po starcie bez zapisanego typu nic nie pokazujemy (nie dopisujemy typów wstecz)
  const p = model.P(m.home_team.team_id, m.away_team.team_id, false, restDr(m.home_team.team_id, m.away_team.team_id, m.timestamp));
  return { p1: p.p1, px: p.px, p2: p.p2, pick: p.pick, score: p.score, xg: [p.xgH, p.xgA], saved: false };
}
async function tipsRoute() {
  const season = await tmSeason(), stored = await storedTips(), bt = tipBacktest(season);
  syncTips().catch(() => {});
  const rows = [...stored.values()].sort((a, b) => Date.parse(b.kickoff) - Date.parse(a.kickoff));
  const set = rows.filter((r) => r.settled_at), n = set.length;
  const home = set.filter((r) => r.res_h > r.res_a).length;
  const live = { n, hit: set.filter((r) => r.correct).length, exact: set.filter((r) => r.exact).length, brier: n ? set.reduce((a, r) => a + r.brier, 0) / n : null, baseHome: n ? home / n : null };
  const T = (r) => ({ id: "tm-" + r.match_id, round: r.round, kickoff: r.kickoff, home: r.home, away: r.away, p1: r.p_home, px: r.p_draw, p2: r.p_away, pick: r.pick,
    score: [r.score_h, r.score_a], res: r.settled_at ? [r.res_h, r.res_a] : null, correct: r.correct, exact: r.exact });
  await loadLearn();
  return { db: true, since: rows.length ? rows[rows.length - 1].created_at : null, live, backtest: bt, learn: learnState(), sb: await sbStats().catch(() => null), markets: (() => { try { return Object.values(mkBacktest(season)); } catch { return []; } })(),
    upcoming: rows.filter((r) => !r.settled_at && Date.parse(r.kickoff) > Date.now()).reverse().map(T), recent: set.slice(0, 40).map(T) };
}
async function tipRoute(matchId) {
  const season = await tmSeason(), m = season.matches.find((x) => String(x.match_id) === String(matchId));
  if (!m) throw new HttpErr(404, "Nie znaleziono meczu");
  const model = tipModel(season), tip = tipFor(m, model, await storedTips());
  const { mv } = tipData(season), rh = model.rating(m.home_team.team_id), ra = model.rating(m.away_team.team_id);
  return { tip, home: { name: m.home_team.name, mv: mv.get(m.home_team.team_id) || null, ...rh }, away: { name: m.away_team.name, mv: mv.get(m.away_team.team_id) || null, ...ra },
    homeAdv: Math.exp(model.h) - 1, matches: model.n, kickoff: m.timestamp };
}

// ---------- prognozy: typ modelu + krótkie uzasadnienie AI dla każdego nadchodzącego meczu ----------
let reasonCols = null;
const ensureReasonCols = () => (reasonCols ||= ensureTipsSchema()
  .then(() => sql(`ALTER TABLE ai_tips ADD COLUMN IF NOT EXISTS reason text, ADD COLUMN IF NOT EXISTS reason_key text, ADD COLUMN IF NOT EXISTS reason_at timestamptz`))
  .catch((e) => { reasonCols = null; throw e; }));
const reasonKey = (r) => `v4:${r.pick}:${Math.round(r.p_home * 20)}:${Math.round(r.p_draw * 20)}:${Math.round(r.p_away * 20)}`; // nowe uzasadnienie, gdy typ zmieni się o ≥5 pkt proc.
function trimReason(t, n = 300) { // twardy limit znaków, cięcie na końcu zdania
  t = String(t).replace(/\s+/g, " ").trim(); if (t.length <= n) return t;
  const cut = t.slice(0, n), i = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "), /[.!?]$/.test(cut) ? n - 1 : -1);
  if (i > 100) return cut.slice(0, i + 1);
  return cut.slice(0, cut.lastIndexOf(" ")).replace(/[,;:\s]+$/, "") + "…";
}
function teamFacts(season, id, P) {
  const fin = season.matches.filter((m) => m.status === "finished" && m.home != null && (m.home_team.team_id === id || m.away_team.team_id === id)).sort((a, b) => a.timestamp - b.timestamp);
  const res = (m) => { const h = m.home_team.team_id === id, gf = h ? m.home : m.away, ga = h ? m.away : m.home;
    return { h, gf, ga, opp: h ? m.away_team.name : m.home_team.name, r: gf > ga ? "W" : gf < ga ? "P" : "R", pts: gf > ga ? 3 : gf === ga ? 1 : 0 }; };
  const all = fin.map(res), rec = (a) => (a.length ? { mecze: a.length, pkt_na_mecz: +(a.reduce((s, x) => s + x.pts, 0) / a.length).toFixed(2),
    bramki: `${a.reduce((s, x) => s + x.gf, 0)}:${a.reduce((s, x) => s + x.ga, 0)}` } : null);
  const prof = P?.teams?.find((t) => t.id === "tm-" + id);
  return { forma_ostatnie_5: all.slice(-5).map((x) => `${x.r} ${x.gf}:${x.ga} ${x.h ? "u siebie" : "na wyjeździe"} z ${x.opp}`), caly_sezon: rec(all),
    u_siebie: rec(all.filter((x) => x.h)), na_wyjezdzie: rec(all.filter((x) => !x.h)), styl_gry: prof?.tags || [], mocne_strony: prof?.strengths?.slice(0, 2) || [], slabe_strony: prof?.weaknesses?.slice(0, 2) || [] };
}
function reasonsJob() { // dopisuje uzasadnienia AI do zapisanych typów (po 3 mecze w jednym zapytaniu)
  const st = CS();
  if (st.REASONJOB || !NV_KEY) return st.REASONJOB || null;
  st.REASONJOB = (async () => {
    await ensureReasonCols();
    st.TIPS_AT = 0;
    const stored = await storedTips(), now = Date.now();
    const todo = [...stored.values()].filter((r) => !r.settled_at && Date.parse(r.kickoff) > now && (!r.reason || r.reason_key !== reasonKey(r)))
      .sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff)).slice(0, 3);
    if (!todo.length) return;
    analysisLog = analysisLog.filter((x) => now - x < HOUR);
    if (analysisLog.length >= 18) { st.REASON_ERR = "limit zapytań AI na godzinę"; return; }
    analysisLog.push(now);
    const season = await tmSeason(), model = tipModel(season), { mv } = tipData(season);
    const P = CS().GAMES.running ? null : (() => { try { return leagueProfiles(season); } catch { return null; } })();
    const table = new Map(standingsUpTo(season, 999).map((e) => [e.id, e]));
    const rel = (x) => (x == null ? null : (x >= 0 ? "+" : "") + Math.round((Math.exp(x) - 1) * 100) + "%");
    const side = (id, name) => { const t = table.get(id), r = model.rating(id);
      return { nazwa: name, tabela: t ? `${t.pos}. miejsce, ${t.p} pkt` : null, wartosc_kadry_top18_mln_eur: mv.get(id) ? Math.round(mv.get(id) / 1e5) / 10 : null,
        atak_wzgledem_sredniej: rel(r?.att), obrona_wzgledem_sredniej: r ? rel(r.def) : null, ...teamFacts(season, id, P) }; };
    const drivers = (r) => { // co NAPRAWDĘ przesądziło o typie modelu: wpływ każdego składnika na stosunek oczekiwanych goli
      const a = model.rating(r.home_id), b = model.rating(r.away_id); if (!a || !b) return [];
      const f = [["wartość kadry", 2 * model.g * (a.z - b.z)], [`atak ${r.home} kontra obrona ${r.away}`, a.att - b.def], [`atak ${r.away} kontra obrona ${r.home}`, -(b.att - a.def)]];
      return f.sort((x, y) => Math.abs(y[1]) - Math.abs(x[1])).slice(0, 3).map(([n, v]) => `${n}: sprzyja ${v >= 0 ? r.home : r.away} (ok. ${Math.round((Math.exp(Math.abs(v)) - 1) * 100)}% więcej goli względem rywala)`);
    };
    const items = todo.map((r) => {
      const h2h = season.matches.filter((m) => m.status === "finished" && m.home != null && [m.home_team.team_id, m.away_team.team_id].sort().join() === [r.home_id, r.away_id].sort().join())
        .map((m) => `${m.home_team.name} – ${m.away_team.name} ${m.home}:${m.away}`);
      return { id: r.match_id, mecz: `${r.home} – ${r.away}`, typ_modelu: r.pick, szanse_proc: { gospodarze: Math.round(r.p_home * 100), remis: Math.round(r.p_draw * 100), goscie: Math.round(r.p_away * 100) },
        najbardziej_prawdopodobny_wynik: `${r.score_h}:${r.score_a}`, oczekiwane_gole: [+r.xg_home.toFixed(1), +r.xg_away.toFixed(1)],
        glowne_czynniki_modelu: drivers(r), gospodarze: side(r.home_id, r.home), goscie: side(r.away_id, r.away), mecze_bezposrednie_w_sezonie: h2h };
    });
    const system = `Jesteś komentatorem piłkarskim. Model statystyczny wytypował mecze rozgrywek: ${COMPS[comp()].name}. Piszesz KRÓTKĄ analizę, dlaczego taki typ, dla kibica, który nie zna statystyki. ` +
      "Format: 1–2 zdania, NAJWYŻEJ 300 znaków (twardy limit). Zacznij od werdyktu zgodnego z typem modelu, np. „Legia jest faworytem, bo…”, „Spodziewam się remisu, bo…”, „Goście mają lekką przewagę, bo…”. " +
      "Uzasadnij go głównie tym, co w polu glowne_czynniki_modelu (to rzeczywiste powody typu); jeden z nich opisz prostym językiem, a z pozostałych danych dodaj najwyżej jedną liczbę (np. forma albo bilans bramek). " +
      "Przewaga własnego boiska jest w każdym meczu taka sama, więc nie podawaj jej w procentach i nie rób z niej głównego powodu; wspomnij ją co najwyżej słowem „u siebie”. Każdy opis ma brzmieć inaczej, bo opiera się na innych czynnikach tego meczu. Zakazy: nie wymieniaj kilku statystyk po przecinku, nie pisz „pkt/mecz”, nie cytuj liczb z kropką dziesiętną, nie dawaj wstępu, nie przeczysz sobie („ale…, ale…”). Gdy żaden wynik nie ma 45% szans, napisz, że mecz jest otwarty i dlaczego. " +
      "Typ modelu jest nienaruszalny: tłumaczysz go, nie oceniasz. Opierasz się WYŁĄCZNIE na dostarczonych danych, bez kontuzji, składów, transferów i historii spoza danych. Litera W w formie to wygrana, R remis, P porażka. " +
      "Nie zachęcasz do zakładów, nie podajesz kursów. Piszesz naturalną polszczyzną, jak dobry komentator, bez żargonu. Zwracasz wyłącznie jeden obiekt JSON, bez markdown.";
    const user = `Mecze:\n${JSON.stringify(items)}\n\nZwróć JSON: {"uzasadnienia":[{"id":"id meczu","tekst":"analiza, najwyżej 300 znaków"}]}`;
    const text = await nvidia([{ role: "system", content: system }, { role: "user", content: user }], { think: false, maxTokens: 1500, timeout: 120000 }), out = parseJson(text);
    st.REASON_ERR = out?.uzasadnienia?.length ? null : "nieczytelna odpowiedź AI: " + String(text).slice(0, 300);
    for (const u of out?.uzasadnienia || []) {
      const r = todo.find((x) => x.match_id === String(u.id)); if (!r || !u.tekst) continue;
      await sql(`UPDATE ai_tips SET reason = $3, reason_key = $4, reason_at = now() WHERE comp = $1 AND match_id = $2`, [comp(), r.match_id, trimReason(u.tekst, 300), reasonKey(r)]);
    }
    st.TIPS_AT = 0;
  })().catch((e) => { st.REASON_ERR = String(e.message || e); }).finally(() => { st.REASONJOB = null; });
  return st.REASONJOB;
}
async function forecastsRoute() {
  const season = await tmSeason(), stored = await storedTips(), now = Date.now();
  if (now - (CS().TIPSYNC || 0) > 10 * 60000) { CS().TIPSYNC = now; syncTips().catch(() => {}); }
  const rows = [...stored.values()].filter((r) => !r.settled_at && Date.parse(r.kickoff) > now - 3 * HOUR).sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff));
  const pending = rows.filter((r) => Date.parse(r.kickoff) > now && (!r.reason || r.reason_key !== reasonKey(r))).length;
  if (pending) reasonsJob();
  if (rows.some((r) => !r.sb_pick && Date.parse(r.kickoff) > now + HOUR)) sbJob();
  const next = season.matches.filter((m) => m.status === "notstarted").sort((a, b) => a.timestamp - b.timestamp)[0];
  let mkFor = () => [];
  try { const model = tipModel(season), hist = mkBacktest(season); mkFor = (r) => mkBest(marketsFor(season, r.home_id, r.away_id, model, restDr(r.home_id, r.away_id, Date.parse(r.kickoff) / 1000)), hist); } catch {}
  return { db: true, ai: !!NV_KEY, pending, aiError: CS().REASON_ERR || null, aiRunning: !!CS().REASONJOB, nextMatch: next ? next.timestamp : null,
    matches: rows.map((r) => ({ mk: mkFor(r), id: "tm-" + r.match_id, round: r.round, kickoff: r.kickoff, home: r.home, away: r.away, p1: r.p_home, px: r.p_draw, p2: r.p_away, pick: r.pick,
      score: [r.score_h, r.score_a], xg: [r.xg_home, r.xg_away], started: Date.parse(r.kickoff) <= now,
      sb: (() => { try { const x = r.sb_pick && JSON.parse(r.sb_pick); return x?.pick ? { pick: x.pick, why: x.why, won: r.sb_won } : null; } catch { return null; } })(),
      reason: r.reason && r.reason_key === reasonKey(r) ? r.reason : null, staleReason: r.reason && r.reason_key !== reasonKey(r) ? r.reason : null })) };
}

// ---------- analizy: AI wybiera 2–3 najciekawsze mecze najbliższej kolejki i pisze do każdego artykuł (do 1000 słów) ----------
const ART_MODEL = "nvidia/nemotron-3-ultra-550b-a55b";
let artTbl = null; const ART_MEM = new Map();
const ensureArt = () => (artTbl ||= (DB_URL ? sql(`CREATE TABLE IF NOT EXISTS ai_articles (comp text NOT NULL, match_id text NOT NULL, round text, kickoff timestamptz, home text, away text,
  title text, lead text, body text, words int, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (comp, match_id))`) : Promise.resolve()).catch((e) => { artTbl = null; throw e; }));
async function artRows() {
  await ensureArt();
  if (!DB_URL) return [...ART_MEM.values()].filter((a) => a.comp === comp());
  return sql(`SELECT * FROM ai_articles WHERE comp = $1 ORDER BY kickoff DESC LIMIT 40`, [comp()]);
}
async function artSave(a) {
  if (!DB_URL) { ART_MEM.set(a.comp + ":" + a.match_id, { ...a, created_at: new Date().toISOString() }); return; }
  await sql(`INSERT INTO ai_articles (comp, match_id, round, kickoff, home, away, title, lead, body, words) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT (comp, match_id) DO UPDATE SET title = $7, lead = $8, body = $9, words = $10, created_at = now()`, [a.comp, a.match_id, a.round, a.kickoff, a.home, a.away, a.title, a.lead, a.body, a.words]);
}
function artPick(rows, season, mv) { // najciekawsze mecze najbliższej kolejki: wyrównane szanse + klasa drużyn + miejsca w tabeli
  const now = Date.now(), up = rows.filter((r) => !r.settled_at && Date.parse(r.kickoff) > now + 2 * HOUR && Date.parse(r.kickoff) < now + 9 * 86400000);
  if (!up.length) return [];
  const round = up.sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff))[0].round, inRound = up.filter((r) => r.round === round);
  const table = new Map(standingsUpTo(season, 999).map((e) => [e.id, e])), n = table.size || 18, vals = inRound.map((r) => (mv.get(r.home_id) || 0) + (mv.get(r.away_id) || 0)).sort((a, b) => a - b);
  const score = (r) => { const close = 1 - Math.abs(r.p_home - r.p_away), v = vals.indexOf((mv.get(r.home_id) || 0) + (mv.get(r.away_id) || 0)) / Math.max(1, vals.length - 1);
    const pos = [table.get(r.home_id)?.pos, table.get(r.away_id)?.pos].filter(Boolean), top = pos.length ? 1 - (pos.reduce((a, b) => a + b, 0) / pos.length - 1) / n : 0.5;
    return 0.4 * close + 0.35 * v + 0.25 * top; };
  return inRound.sort((a, b) => score(b) - score(a)).slice(0, inRound.length >= 6 ? 3 : 2);
}
function artJob() {
  const st = CS();
  if (st.ARTJOB || !NV_KEY) return st.ARTJOB || null;
  st.ARTJOB = (async () => {
    const stored = await storedTips(), season = await tmSeason(), { mv } = tipData(season), have = new Set((await artRows()).map((a) => a.match_id));
    const todo = artPick([...stored.values()], season, mv).filter((r) => !have.has(r.match_id)).slice(0, 1); // jeden artykuł na przebieg
    if (!todo.length) return;
    const now = Date.now(); analysisLog = analysisLog.filter((x) => now - x < HOUR);
    if (analysisLog.length >= 18) { st.ART_ERR = "limit zapytań AI na godzinę"; return; }
    analysisLog.push(now);
    const r = todo[0], model = tipModel(season);
    const P = CS().GAMES.running ? null : (() => { try { return leagueProfiles(season); } catch { return null; } })();
    const table = new Map(standingsUpTo(season, 999).map((e) => [e.id, e]));
    const rel = (x) => (x == null ? null : (x >= 0 ? "+" : "") + Math.round((Math.exp(x) - 1) * 100) + "%");
    const [th, ta] = await Promise.all([withDeadline(tmTeam(r.home_id, season), 60000), withDeadline(tmTeam(r.away_id, season), 60000)]);
    const side = (id, name, t) => { const tb = table.get(id), rt = model.rating(id);
      return { nazwa: name, tabela: tb ? `${tb.pos}. miejsce, ${tb.p} pkt, strzelone ${tb.gf}, bilans bramek ${tb.gd > 0 ? "+" : ""}${tb.gd}` : null, wartosc_kadry_top18_mln_eur: mv.get(id) ? Math.round(mv.get(id) / 1e5) / 10 : null,
        atak_wzgledem_sredniej_ligi: rel(rt?.att), obrona_wzgledem_sredniej_ligi: rt ? rel(rt.def) : null, ...teamFacts(season, id, P), ...(teamCtx(t) || {}) }; };
    const h2h = season.matches.filter((m) => m.status === "finished" && m.home != null && [m.home_team.team_id, m.away_team.team_id].sort().join() === [r.home_id, r.away_id].sort().join())
      .map((m) => `${m.home_team.name} – ${m.away_team.name} ${m.home}:${m.away}`);
    const data = { rozgrywki: COMPS[comp()].name, kolejka: r.round, mecz: `${r.home} – ${r.away}`, termin: new Date(r.kickoff).toLocaleString("pl-PL", { timeZone: "Europe/Warsaw", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }),
      model: { szanse_proc: { gospodarze: Math.round(r.p_home * 100), remis: Math.round(r.p_draw * 100), goscie: Math.round(r.p_away * 100) }, najbardziej_prawdopodobny_wynik: `${r.score_h}:${r.score_a}`,
        oczekiwane_gole: [+Number(r.xg_home).toFixed(1), +Number(r.xg_away).toFixed(1)], krotkie_uzasadnienie: r.reason || null },
      gospodarze: side(r.home_id, r.home, th), goscie: side(r.away_id, r.away, ta), mecze_bezposrednie_w_sezonie: h2h };
    const system = "Jesteś dziennikarzem sportowym piszącym zapowiedzi meczów dla polskiego portalu piłkarskiego. Piszesz żywo, konkretnie i rzetelnie, jak dobry publicysta, nie jak raport. " +
      "Opierasz się WYŁĄCZNIE na danych z wiadomości: nie wymyślasz kontuzji, transferów, wypowiedzi, historii klubów ani faktów spoza danych. Litera W w formie to wygrana, R remis, P porażka. " +
      "Liczby wplatasz w tekst i tłumaczysz, co znaczą; nie wypisujesz ich ciągiem. Nie piszesz o zakładach, kursach ani bukmacherach. Prognozę modelu przedstawiasz jako ocenę statystyczną, nie pewnik. " +
      "Zakazane, bo nie ma tego w danych: nazwy stadionów, przydomki klubów, narodowości zawodników, przewidywane składy, ustawienia i zmiany pozycji („X przesunie się na…”), wypowiedzi trenerów. Drużynę nazywasz liderem tylko, gdy jest na 1. miejscu. " +
      "Klub nazywasz jego nazwą (np. Lech, Lech Poznań), nigdy samym miastem. Dbasz o poprawną odmianę nazw i nazwisk.";
    const user = `Dane meczu:\n${JSON.stringify(data)}\n\nNapisz zapowiedź tego meczu: 600–1000 słów (NIE więcej niż 1000), po polsku. Struktura:\n` +
      "TYTUŁ: jedna linia, chwytliwy, ale bez clickbaitu\nLEAD: 1–2 zdania zachęty do lektury\nPotem treść w 4–6 sekcjach, każda z nagłówkiem w osobnej linii zaczynającej się od \"## \". Sekcje mniej więcej: sytuacja obu drużyn (tabela, forma), jak grają (styl, mocne i słabe strony), kluczowe starcie na boisku (atak jednej kontra obrona drugiej, najgroźniejsi zawodnicy i kogo zabraknie), co mówi model i dlaczego, oraz werdykt.\n" +
      "Akapity oddzielaj pustą linią. Możesz pogrubić kluczowe nazwiska **tak**. Bez list wypunktowanych i bez tabel. Zwróć sam tekst w tym formacie, zaczynając od linii TYTUŁ:.";
    let text = await nvidia([{ role: "system", content: system }, { role: "user", content: user }], { think: false, maxTokens: 3200, timeout: 240000, model: process.env.ART_MODEL || ART_MODEL });
    let text2 = text;
    try { // drugi przebieg: redaktor sprawdza zgodność z danymi i poprawia polszczyznę
      const ed = await nvidia([{ role: "system", content: "Jesteś redaktorem prowadzącym portalu sportowego. Dostajesz dane meczu i tekst dziennikarza. Twoje zadanie: (1) usuń albo przepisz każde zdanie, które podaje fakt nieobecny w danych (nazwy stadionów, przydomki, narodowości, przewidywane składy i ustawienia, zmiany pozycji, wypowiedzi, wydarzenia spoza danych) lub przeczy danym (np. miejsce w tabeli, liczby, nazwisko trenera); (2) popraw błędy językowe, odmianę i literówki, niezręczne zdania; (3) zachowaj format: linia TYTUŁ:, linia LEAD:, sekcje z nagłówkami \"## \", akapity oddzielone pustą linią; (4) nie skracaj poniżej 600 słów i nie przekraczaj 1000. Zwróć wyłącznie poprawiony tekst, bez komentarzy." },
        { role: "user", content: `Dane meczu:\n${JSON.stringify(data)}\n\nTekst do redakcji:\n${text}` }], { think: false, maxTokens: 3200, timeout: 240000 });
      if (/TYTU[ŁL]:/i.test(ed) && ed.split(/\s+/).length > 400) text2 = ed;
    } catch {}
    text = text2;
    const tm = text.match(/^\s*TYTU[ŁL]:\s*(.+)$/mi), lm = text.match(/^\s*LEAD:\s*([\s\S]+?)(?:\n\s*\n|\n##)/mi);
    let body = text.replace(/^\s*TYTU[ŁL]:.*$/mi, "").replace(/^\s*LEAD:[\s\S]+?(?=\n\s*\n|\n##)/mi, "").trim();
    const words = body.split(/\s+/).filter(Boolean);
    if (words.length > 1050) body = words.slice(0, 1000).join(" ").replace(/[^.!?]*$/, "").trim(); // twardy limit 1000 słów, ucięcie na końcu zdania
    if (!tm || body.split(/\s+/).length < 250) { st.ART_ERR = "nieczytelna odpowiedź AI: " + String(text).slice(0, 200); return; }
    await artSave({ comp: comp(), match_id: r.match_id, round: r.round, kickoff: r.kickoff, home: r.home, away: r.away, title: tm[1].trim().replace(/^["„]|["”]$/g, ""),
      lead: lm ? lm[1].trim() : "", body, words: body.split(/\s+/).filter(Boolean).length });
    st.ART_ERR = null;
  })().catch((e) => { st.ART_ERR = String(e.message || e); }).finally(() => { st.ARTJOB = null; });
  return st.ARTJOB;
}
async function articlesRoute(id) {
  const rows = await artRows(), stored = await storedTips();
  const withRes = (a) => { const t = stored.get(a.match_id); return { id: a.match_id, matchId: "tm-" + a.match_id, round: a.round, kickoff: a.kickoff, home: a.home, away: a.away, title: a.title, lead: a.lead, words: a.words,
    createdAt: a.created_at, result: t?.settled_at ? [t.res_h, t.res_a] : null, ...(id ? { body: a.body } : {}) }; };
  if (id) { const a = rows.find((x) => x.match_id === String(id)); if (!a) throw new HttpErr(404, "Nie ma takiej analizy"); return withRes(a); }
  const season = await tmSeason(), { mv } = tipData(season), have = new Set(rows.map((a) => a.match_id));
  const planned = artPick([...stored.values()], season, mv), missing = planned.filter((r) => !have.has(r.match_id));
  if (missing.length) artJob();
  return { ai: !!NV_KEY, writing: !!CS().ARTJOB, error: CS().ART_ERR || null, pending: missing.map((r) => ({ home: r.home, away: r.away, kickoff: r.kickoff })),
    articles: rows.sort((a, b) => Date.parse(b.kickoff) - Date.parse(a.kickoff)).map(withRes) };
}

// ---------- podsumowanie kolejki (liczby + odstępstwa od normy + tekst AI, bez prognoz) ----------
function standingsUpTo(season, r) {
  const t = new Map();
  for (const m of season.matches) {
    const rn = roundNo(m.round);
    if (!rn || rn > r || m.status !== "finished" || m.home == null) continue;
    for (const [id, name, gf, ga] of [[m.home_team.team_id, m.home_team.name, m.home, m.away], [m.away_team.team_id, m.away_team.name, m.away, m.home]]) {
      const e = t.get(id) || { id, name, p: 0, gd: 0, gf: 0 };
      e.p += gf > ga ? 3 : gf === ga ? 1 : 0; e.gd += gf - ga; e.gf += gf; t.set(id, e);
    }
  }
  return [...t.values()].sort((a, b) => b.p - a.p || b.gd - a.gd || b.gf - a.gf).map((e, i) => ({ ...e, pos: i + 1 }));
}
const roundDone = (season, r) => { const ms = season.matches.filter((m) => roundNo(m.round) === r);
  return ms.length > 0 && ms.every((m) => m.status === "finished" || m.status === "postponed") && ms.some((m) => m.status === "finished"); };
const DEV = [["poss", "posiadanie piłki", "%", 12], ["shots", "strzały", "", 6], ["shotsAg", "strzały rywali", "", 6], ["passAcc", "celność podań", "%", 7], ["gf", "bramki zdobyte", "", 2.5], ["ga", "bramki stracone", "", 2.5]];
function recapFacts(season, r) {
  const ms = season.matches.filter((m) => roundNo(m.round) === r && m.status === "finished" && m.home != null).sort((a, b) => a.timestamp - b.timestamp);
  const P = leagueProfiles(season), byId = new Map(P.teams.map((t) => [t.id.replace("tm-", ""), t]));
  const goals = ms.reduce((a, m) => a + m.home + m.away, 0);
  const matches = ms.map((m) => { const g = CS().GAMES.map.get(String(m.match_id)), st = (s) => s?.st?.gameStatistics?.possessionPercentage ?? null, sh = (s) => s?.st?.goalStatistics?.totalShotAttempts ?? null;
    return { id: "tm-" + m.match_id, home: m.home_team.name, away: m.away_team.name, hs: m.home, as: m.away, possH: st(g?.home), possA: st(g?.away), shotsH: sh(g?.home), shotsA: sh(g?.away) }; });
  const big = [...matches].sort((a, b) => Math.abs(b.hs - b.as) - Math.abs(a.hs - a.as) || (b.hs + b.as) - (a.hs + a.as))[0];
  const most = [...matches].sort((a, b) => (b.hs + b.as) - (a.hs + a.as))[0];
  const shotTop = matches.flatMap((x) => [[x.home, x.shotsH, x.away], [x.away, x.shotsA, x.home]]).filter((x) => x[1] != null).sort((a, b) => b[1] - a[1])[0];
  const numbers = { matches: ms.length, goals, perMatch: ms.length ? Math.round((goals / ms.length) * 100) / 100 : 0,
    homeWins: ms.filter((m) => m.home > m.away).length, draws: ms.filter((m) => m.home === m.away).length, awayWins: ms.filter((m) => m.home < m.away).length,
    biggestWin: big && big.hs !== big.as ? `${big.home} – ${big.away} ${big.hs}:${big.as}` : null, mostGoals: most ? `${most.home} – ${most.away} ${most.hs}:${most.as}` : null,
    mostShots: shotTop ? `${shotTop[0]}: ${shotTop[1]} strzałów (z ${shotTop[2]})` : null };
  // odstępstwa od normy: mecz z tej kolejki vs średnia z pozostałych meczów drużyny
  const deviations = [];
  for (const m of ms) for (const [id, opp] of [[m.home_team.team_id, m.away_team.name], [m.away_team.team_id, m.home_team.name]]) {
    const t = byId.get(id); if (!t?.series) continue;
    const cur = t.series.find((s) => s.round === r), rest = t.series.filter((s) => s.round !== r);
    if (!cur || rest.length < 3) continue;
    for (const [k, label, unit, thr] of DEV) {
      const vals = rest.map((s) => s[k]).filter((x) => x != null); if (cur[k] == null || vals.length < 3) continue;
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length, sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length) || 1, diff = cur[k] - mean;
      if (Math.abs(diff) >= thr && Math.abs(diff) / sd >= 1.4) deviations.push({ team: t.name, opp, key: k, label, unit, value: Math.round(cur[k] * 10) / 10, norm: Math.round(mean * 10) / 10, z: Math.round((diff / sd) * 10) / 10 });
    }
  }
  deviations.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
  // forma: ostatnie 3 mecze (do tej kolejki włącznie) vs średnia sezonu
  const form = P.teams.map((t) => { const s = (t.series || []).filter((x) => x.round != null && x.round <= r); if (s.length < 4) return null;
    const last = s.slice(-3), pts = last.reduce((a, x) => a + x.pts, 0), ppg = s.reduce((a, x) => a + x.pts, 0) / s.length;
    return { team: t.name, last3: pts, ppg: Math.round(ppg * 100) / 100, results: last.map((x) => `${x.home ? "d" : "w"} ${x.opp} ${x.gf}:${x.ga}`) }; }).filter(Boolean);
  const hot = form.filter((f) => f.last3 >= 7 && f.last3 / 3 >= f.ppg + 0.3).sort((a, b) => b.last3 - a.last3 || (b.last3 / 3 - b.ppg) - (a.last3 / 3 - a.ppg)).slice(0, 3);
  const cold = form.filter((f) => f.last3 <= 1 && f.ppg >= 1.2).sort((a, b) => a.last3 - b.last3 || b.ppg - a.ppg).slice(0, 3);
  // ruchy w tabeli
  const before = new Map(standingsUpTo(season, r - 1).map((e) => [e.id, e.pos])), after = standingsUpTo(season, r);
  const moves = after.filter((e) => before.has(e.id)).map((e) => ({ team: e.name, from: before.get(e.id), to: e.pos, d: before.get(e.id) - e.pos })).filter((x) => x.d);
  const up = [...moves].sort((a, b) => b.d - a.d).slice(0, 3), down = [...moves].sort((a, b) => a.d - b.d).slice(0, 3);
  return { numbers, matches, deviations: deviations.slice(0, 8), hot, cold, moves: { up: up.filter((x) => x.d > 0), down: down.filter((x) => x.d < 0) }, leader: after[0] ? { team: after[0].name, points: after[0].p } : null };
}
function recapAiStart(r, facts) { // generuje tekst w tle (NVIDIA trwa do ~1,5 min); wynik w CS().RECAP
  const st = CS(), key = `${r}:${facts.matches.length}`;
  st.RECAP ||= new Map();
  const cur = st.RECAP.get(key);
  if (cur && (cur.status === "running" || cur.status === "done" || Date.now() - cur.at < 10 * 60000)) return cur;
  analysisLog = analysisLog.filter((x) => Date.now() - x < HOUR);
  if (analysisLog.length >= 20) return { status: "limit" };
  analysisLog.push(Date.now());
  const entry = { status: "running", at: Date.now() }; st.RECAP.set(key, entry);
  const system = `Jesteś dziennikarzem i analitykiem taktycznym. Piszesz podsumowanie ${r}. kolejki rozgrywek: ${COMPS[comp()].name}. Skupiasz się na tym, JAK grały drużyny: kto zagrał inaczej niż zwykle, kto jest w formie, a kto w kryzysie. ` +
    "Opierasz się WYŁĄCZNIE na dostarczonych danych, nie wymyślasz faktów (np. strzelców czy przebiegu meczów, których nie ma w danych). " +
    "Nie twórz superlatyw ani rekordów sezonu (np. 'najwięcej w sezonie', 'rekord'), jeśli nie wynikają wprost z danych; 'zwykle' oznacza średnią drużyny z pozostałych meczów sezonu. " +
    "Nie używaj żargonu statystycznego (σ, odchylenie standardowe, z-score) – pisz językiem kibica, np. 'zwykle ma 54% posiadania, tym razem 74%'. " +
    "NIE podajesz prognoz, typów ani szans i nie wspominasz o zakładach. Piszesz po polsku, żywo, ale rzeczowo. Zwracasz wyłącznie jeden obiekt JSON, bez markdown.";
  const forAi = { ...facts, deviations: facts.deviations.map(({ z, key, ...x }) => x) };
  const user = `Dane kolejki:\n${JSON.stringify(forAi, null, 1)}\n\nZwróć JSON:\n{"tytul":"krótki tytuł podsumowania (do 8 słów)","wstep":"2-3 zdania o tym, czym zapamiętamy tę kolejkę",` +
    `"najwazniejsze":["3-5 krótkich punktów: najważniejsze wydarzenia i liczby kolejki"],"inaczej_niz_zwykle":["2-4 punkty: drużyny, które zagrały wyraźnie inaczej niż w sezonie i co to mówi o ich grze"],"forma":"1-2 zdania o drużynach w formie i w kryzysie"}`;
  nvidia([{ role: "system", content: system }, { role: "user", content: user }])
    .then((text) => { const ai = parseJson(text); Object.assign(entry, ai ? { status: "done", v: ai } : { status: "error", err: "Nie udało się odczytać odpowiedzi AI" }); })
    .catch((e) => Object.assign(entry, { status: "error", err: String(e.message || e) }))
    .finally(() => { entry.at = Date.now(); });
  return entry;
}
async function recapRoute(rArg) {
  const season = await tmSeason();
  const rounds = [...new Set(season.matches.map((m) => roundNo(m.round)).filter(Boolean))].sort((a, b) => a - b), done = rounds.filter((r) => roundDone(season, r));
  if (!done.length) throw new HttpErr(404, "Żadna kolejka nie jest jeszcze zakończona");
  const r = rArg ?? done[done.length - 1];
  const nav = { prev: [...done].reverse().find((x) => x < r) ?? null, next: done.find((x) => x > r) ?? null, latest: done[done.length - 1] };
  if (!roundDone(season, r)) return { round: r, complete: false, ...nav };
  const need = season.matches.filter((m) => roundNo(m.round) === r && m.status === "finished" && !CS().GAMES.map.has(String(m.match_id)));
  const job = ensureGames(season);
  if (need.length && job) return { round: r, complete: true, loading: true, progress: { done: CS().GAMES.done, total: CS().GAMES.total }, ...nav };
  const facts = recapFacts(season, r);
  const ai = NV_KEY ? recapAiStart(r, facts) : { status: "off" };
  return { round: r, complete: true, comp: COMPS[comp()].name, ...nav, facts, ai: { status: ai.status, v: ai.v || null, err: ai.err || null } };
}

// ---------- wyszukiwarka klubów i zawodników (wszystkie rozgrywki) ----------
const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/ł/g, "l").replace(/Ł/g, "L").replace(/ø/g, "o").replace(/ß/g, "ss").toLowerCase();
const SIDX = { at: 0, data: null, running: null, done: 0, total: 0 };
function searchIndex() {
  if (SIDX.data && Date.now() - SIDX.at < 12 * HOUR) return SIDX.data;
  if (SIDX.running) return null;
  SIDX.running = (async () => {
    const clubs = new Map();
    for (const c of Object.keys(COMPS)) await ALS.run(c, async () => {
      const season = await tmSeason();
      for (const m of season.matches) for (const t of [m.home_team, m.away_team]) {
        const e = clubs.get(t.team_id) || { id: t.team_id, name: t.name, crest: t.crest, comps: [] };
        if (!e.comps.includes(c)) e.comps.push(c);
        clubs.set(t.team_id, e);
      }
    }).catch(() => {});
    const list = [...clubs.values()]; SIDX.total = list.length; SIDX.done = 0;
    const squads = await pool(list, 6, async (c) => { const s = await tmCall(`/club/${c.id}/squad`, 12 * HOUR).catch(() => null); SIDX.done++; return s; });
    const members = list.flatMap((c, i) => (squads[i]?.squad || []).filter((m) => m.type === "current" || !m.type).map((m) => ({ pid: String(m.playerId), club: c })));
    const ents = await tmEntities("/players", members.map((m) => m.pid));
    const seen = new Set(), players = [];
    for (const { pid, club } of members) {
      if (seen.has(pid)) continue; seen.add(pid);
      const e = ents[pid] || {}, mvd = e.marketValueDetails?.current;
      if (!e.name) continue;
      players.push({ id: pid, name: e.name, n: norm(e.name), clubId: club.id, club: club.name, comps: club.comps, pos: POS_PL[e.attributes?.positionGroup] || "Inni",
        age: e.lifeDates?.age ?? null, tm: mvd?.value ?? mvd?.amount ?? null, ai: !!fmv()?.p?.[pid] });
    }
    SIDX.data = { clubs: list.map((c) => ({ ...c, n: norm(c.name) })), players, byPlayer: new Map(players.map((p) => [p.id, p])) };
    SIDX.at = Date.now();
    return SIDX.data;
  })().catch(() => null).finally(() => { SIDX.running = null; });
  return SIDX.data; // stare dane (jeśli są) podczas odświeżania
}
function matchScore(n, q) { // 3: początek nazwy, 2: początek słowa, 1: gdziekolwiek
  if (n.startsWith(q)) return 3;
  if (n.split(/[\s\-'.]+/).some((w) => w.startsWith(q))) return 2;
  return n.includes(q) ? 1 : 0;
}
function searchRoute(q) {
  const idx = searchIndex();
  if (!idx) return { ready: false, progress: { done: SIDX.done, total: SIDX.total } };
  const nq = norm(q).trim();
  if (nq.length < 2) return { ready: true, clubs: [], players: [] };
  const terms = nq.split(/\s+/);
  const score = (n) => { let s = 0; for (const t of terms) { const x = matchScore(n, t); if (!x) return 0; s += x; } return s; };
  const clubs = idx.clubs.map((c) => [score(c.n), c]).filter(([s]) => s).sort((a, b) => b[0] - a[0] || a[1].name.localeCompare(b[1].name)).slice(0, 8)
    .map(([, c]) => ({ id: c.id, name: c.name, crest: c.crest, comps: c.comps }));
  const players = idx.players.map((p) => [score(p.n), p]).filter(([s]) => s).sort((a, b) => b[0] - a[0] || (b[1].tm || 0) - (a[1].tm || 0)).slice(0, 25)
    .map(([, p]) => ({ id: p.id, name: p.name, clubId: p.clubId, club: p.club, comps: p.comps, pos: p.pos, age: p.age, tm: p.tm, ai: p.ai }));
  return { ready: true, clubs, players };
}

const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN, TG_CHAT = process.env.TELEGRAM_CHAT_ID;
async function tgSend(text) {
  if (!TG_TOKEN || !TG_CHAT) throw new HttpErr(503, "Brak TELEGRAM_BOT_TOKEN lub TELEGRAM_CHAT_ID");
  const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: TG_CHAT, text, disable_web_page_preview: true }), signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new HttpErr(502, `Telegram: ${r.status}`);
}
const liveSeen = new Map(); let watchInit = false;
async function lastScorer(m) { // kto strzelił ostatnią bramkę (best effort)
  try {
    const g = await withDeadline(tmCall(`/game/${m.match_id}`, 30000), 6000);
    const a = [...(g?.actions || [])].reverse().find((x) => x.type === "GOAL");
    if (!a?.activePlayerId) return "";
    const p = await withDeadline(tmEntities("/players", [a.activePlayerId]), 4000);
    const n = p?.[String(a.activePlayerId)]?.name;
    return n ? ` — ${n}${a.actionId === 206 ? " (sam.)" : a.actionId === 204 || a.actionId === 205 ? " (k.)" : ""}` : "";
  } catch { return ""; }
}
async function watchLive(season) {
  if (!season?.tm) return;
  const msgs = [];
  for (const m of season.matches) {
    const key = m.match_id, prev = liveSeen.get(key), cur = { status: m.status, home: m.home, away: m.away };
    if (watchInit && m.status !== "notstarted" && m.status !== "postponed") {
      const nm = `${m.home_team.name} ${m.home ?? 0}:${m.away ?? 0} ${m.away_team.name}`;
      if (!prev || prev.status === "notstarted") { if (m.status === "inprogress") msgs.push(`🟢 Początek meczu: ${m.home_team.name} – ${m.away_team.name}`); }
      else if (prev.status === "inprogress" && m.status === "finished") msgs.push(`🏁 Koniec: ${nm}`);
      if (prev && (prev.home !== m.home || prev.away !== m.away) && m.home != null && prev.status !== "finished") msgs.push(`⚽ GOL! ${nm}${m.live ? ` (${m.live})` : ""}${await lastScorer(m)}`);
    }
    liveSeen.set(key, cur);
  }
  watchInit = true;
  if (TG_TOKEN && TG_CHAT) for (const t of msgs) await tgSend(t).catch((e) => console.error("telegram:", e.message));
  return msgs.length;
}


// ---------- powiadomienia push (Web Push: VAPID + szyfrowanie aes128gcm, bez zewnętrznych bibliotek) ----------
const PUSH_HOSTS = /(^|\.)(googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
const safeHost = (u) => { try { const x = new URL(u); return x.protocol === "https:" ? x.hostname : ""; } catch { return ""; } };
const b64u = (b) => Buffer.from(b).toString("base64url"), unb64u = (s) => Buffer.from(s, "base64url");
let pushReady = null, VAPID = null;
const ensurePush = () => (pushReady ||= (async () => {
  await sql(`CREATE TABLE IF NOT EXISTS app_kv (k text PRIMARY KEY, v text NOT NULL)`);
  await sql(`CREATE TABLE IF NOT EXISTS push_subs (endpoint text PRIMARY KEY, p256dh text NOT NULL, auth text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), fails int NOT NULL DEFAULT 0)`);
  await ensureTipsSchema();
  await sql(`ALTER TABLE ai_tips ADD COLUMN IF NOT EXISTS pushed_pre boolean NOT NULL DEFAULT false, ADD COLUMN IF NOT EXISTS pushed_res boolean NOT NULL DEFAULT false`);
  const r = await sql(`SELECT v FROM app_kv WHERE k = 'vapid'`);
  if (r[0]) VAPID = JSON.parse(r[0].v);
  else {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const j = publicKey.export({ format: "jwk" });
    VAPID = { pub: b64u(Buffer.concat([Buffer.from([4]), unb64u(j.x), unb64u(j.y)])), priv: privateKey.export({ format: "jwk" }) };
    await sql(`INSERT INTO app_kv (k, v) VALUES ('vapid', $1) ON CONFLICT (k) DO NOTHING`, [JSON.stringify(VAPID)]);
    const r2 = await sql(`SELECT v FROM app_kv WHERE k = 'vapid'`); VAPID = JSON.parse(r2[0].v); // przy wyścigu wygrywa pierwszy zapis
  }
})().catch((e) => { pushReady = null; throw e; }));
function vapidJwt(aud) {
  const head = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" })), body = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "mailto:admin@sportapi-app.onrender.com" }));
  const sig = crypto.sign("sha256", Buffer.from(head + "." + body), { key: crypto.createPrivateKey({ key: VAPID.priv, format: "jwk" }), dsaEncoding: "ieee-p1363" });
  return `${head}.${body}.${b64u(sig)}`;
}
function encryptPush(payload, p256dh, auth) { // RFC 8291 (aes128gcm)
  const uaPub = unb64u(p256dh), authSecret = unb64u(auth), ecdh = crypto.createECDH("prime256v1"), asPub = ecdh.generateKeys();
  const secret = ecdh.computeSecret(uaPub), salt = crypto.randomBytes(16);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", secret, authSecret, Buffer.concat([Buffer.from("WebPush: info\0"), uaPub, asPub]), 32));
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const c = crypto.createCipheriv("aes-128-gcm", cek, nonce), ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, ct]);
}
async function pushTo(sub, msg) {
  const aud = new URL(sub.endpoint).origin;
  const r = await fetch(sub.endpoint, { method: "POST", signal: AbortSignal.timeout(15000),
    headers: { Authorization: `vapid t=${vapidJwt(aud)}, k=${VAPID.pub}`, "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "7200", Urgency: "normal" },
    body: encryptPush(JSON.stringify(msg), sub.p256dh, sub.auth) });
  return r.status;
}
async function pushAll(msg) { // wysyła do wszystkich subskrybentów, usuwa wygasłe (404/410)
  await ensurePush();
  const subs = await sql(`SELECT endpoint, p256dh, auth FROM push_subs`);
  let ok = 0;
  for (const s of subs) {
    try {
      const st = await pushTo(s, msg);
      if (st === 404 || st === 410) await sql(`DELETE FROM push_subs WHERE endpoint = $1`, [s.endpoint]);
      else if (st >= 200 && st < 300) { ok++; await sql(`UPDATE push_subs SET fails = 0 WHERE endpoint = $1`, [s.endpoint]); }
      else await sql(`UPDATE push_subs SET fails = fails + 1 WHERE endpoint = $1`, [s.endpoint]);
    } catch { await sql(`UPDATE push_subs SET fails = fails + 1 WHERE endpoint = $1`, [s.endpoint]).catch(() => {}); }
  }
  await sql(`DELETE FROM push_subs WHERE fails >= 5`).catch(() => {});
  return ok;
}
const tipLabel = (t) => `${t.home} – ${t.away}: typ ${t.pick === "1" ? "gospodarz" : t.pick === "2" ? "gość" : "remis"} ${t.score_h}:${t.score_a} (${Math.round(Math.max(t.p_home, t.p_draw, t.p_away) * 100)}%)`;
async function pushJob() { // typy godzinę przed meczem i rozliczenia po meczach (bieżące rozgrywki)
  await ensurePush();
  const c = comp(), out = { pre: 0, res: 0 };
  const nSubs = Number((await sql(`SELECT count(*)::int AS n FROM push_subs`))[0]?.n || 0);
  if (!nSubs) return out;
  const pre = await sql(`SELECT match_id, home, away, pick, score_h, score_a, p_home, p_draw, p_away FROM ai_tips WHERE comp = $1 AND NOT pushed_pre AND settled_at IS NULL AND kickoff > now() AND kickoff < now() + interval '90 minutes' ORDER BY kickoff`, [c]);
  if (pre.length) {
    const body = pre.slice(0, 5).map(tipLabel).join("\n") + (pre.length > 5 ? `\n…i ${pre.length - 5} więcej` : "");
    await pushAll({ title: pre.length === 1 ? `Typ AI · ${COMPS[c].name}` : `Typy AI · ${COMPS[c].name} (${pre.length})`, body, url: `?v=fc&c=${c}`, tag: "pre-" + c });
    await sql(`UPDATE ai_tips SET pushed_pre = true WHERE comp = $1 AND match_id = ANY($2)`, [c, pre.map((t) => t.match_id)]); out.pre = pre.length;
  }
  const res = await sql(`SELECT match_id, home, away, pick, score_h, score_a, res_h, res_a, correct FROM ai_tips WHERE comp = $1 AND NOT pushed_res AND settled_at IS NOT NULL AND settled_at > now() - interval '12 hours' ORDER BY kickoff`, [c]);
  if (res.length) {
    const hit = res.filter((t) => t.correct).length;
    const body = res.slice(0, 5).map((t) => `${t.correct ? "✓" : "✗"} ${t.home} ${t.res_h}:${t.res_a} ${t.away} (typ ${t.pick} ${t.score_h}:${t.score_a})`).join("\n") + (res.length > 5 ? `\n…i ${res.length - 5} więcej` : "");
    await pushAll({ title: `Rozliczone typy · ${COMPS[c].name}: ${hit} z ${res.length} trafionych`, body, url: `?v=tips&c=${c}`, tag: "res-" + c });
    await sql(`UPDATE ai_tips SET pushed_res = true WHERE comp = $1 AND match_id = ANY($2)`, [c, res.map((t) => t.match_id)]); out.res = res.length;
  }
  return out;
}
async function pushRoute(p, body) {
  await ensurePush();
  if (p === "/api/push/key") return { key: VAPID.pub };
  const sub = body?.subscription || body;
  if (!sub?.endpoint || !PUSH_HOSTS.test(safeHost(sub.endpoint))) throw new HttpErr(400, "Nieobsługiwany adres powiadomień");
  if (p === "/api/push/unsubscribe") { await sql(`DELETE FROM push_subs WHERE endpoint = $1`, [sub.endpoint]); return { ok: true }; }
  const k = sub.keys || {};
  if (!k.p256dh || !k.auth) throw new HttpErr(400, "Brak kluczy subskrypcji");
  await sql(`INSERT INTO push_subs (endpoint, p256dh, auth) VALUES ($1,$2,$3) ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, fails = 0`, [sub.endpoint, k.p256dh, k.auth]);
  if (p === "/api/push/test") { const st = await pushTo({ endpoint: sub.endpoint, p256dh: k.p256dh, auth: k.auth }, { title: "Powiadomienia działają", body: "Dostaniesz typ AI godzinę przed meczem i wynik po jego rozliczeniu.", url: "?v=fc", tag: "test" }); return { ok: st >= 200 && st < 300, status: st }; }
  return { ok: true };
}


// ---------- analiza meczu na żywo ----------
// Model: oczekiwane gole z modelu przedmeczowego (Dixon-Coles) rozkładane na minuty; korekta Bayesa (gamma-Poisson) o to, jak drużyna
// rzeczywiście atakuje (xG ze strzałów), kartki czerwone, stan meczu. Pozostałe gole ~ Poisson -> szanse na wynik końcowy.
const LV_SHOT = { sot: 0.30, off: 0.035, blk: 0.045, corner: 0.03 }, LV_K = 4;
const lvF = (t) => Math.pow(Math.min(Math.max(t, 0), 90) / 90, 1.1); // jaka część goli pada do minuty t (lekko rośnie pod koniec)
const poisPmf = (l, n = 10) => { const a = [Math.exp(-l)]; for (let k = 1; k <= n; k++) a.push(a[k - 1] * l / k); return a; };
function lvGameMinute(ts) { // minuta gry z godziny startu (Transfermarkt nie podaje zegara)
  const e = (Date.now() / 1000 - ts) / 60;
  if (e <= 47) return { min: Math.max(0, Math.min(45, e)), period: 1 };
  if (e <= 62) return { min: 45, period: "ht" };
  return { min: Math.min(95, e - 15), period: 2 };
}
function lvStatsOf(d) {
  const g = (c) => ({ poss: c?.gameStatistics?.possessionPercentage, shots: c?.goalStatistics?.totalShotAttempts, sot: c?.goalStatistics?.onTargetShotAttempts,
    off: c?.goalStatistics?.offTargetShotAttempts, blk: c?.goalStatistics?.blockedShotAttempts, corners: c?.setPieceStatistics?.cornersTaken,
    yellow: c?.gameStatistics?.yellowCards, red: c?.gameStatistics?.redCards, saves: c?.defensiveStatistics?.saves });
  const h = g(d.homeClub?.clubStatistics), a = g(d.awayClub?.clubStatistics);
  return h.shots == null && h.sot == null ? null : { h, a };
}
const lvXg = (x) => (x.sot || 0) * LV_SHOT.sot + (x.off || 0) * LV_SHOT.off + (x.blk || 0) * LV_SHOT.blk + (x.corners || 0) * LV_SHOT.corner;
function lvProbs(lhRem, laRem, gh, ga) { // rozkład wyniku końcowego przy pozostałych golach ~ Poisson
  const ph = poisPmf(lhRem), pa = poisPmf(laRem); let p1 = 0, px = 0, p2 = 0, over25 = 0, btts = 0, eh = 0, ea = 0; const sc = [];
  for (let i = 0; i < ph.length; i++) for (let j = 0; j < pa.length; j++) {
    const p = ph[i] * pa[j], H = gh + i, A = ga + j;
    if (H > A) p1 += p; else if (H < A) p2 += p; else px += p;
    if (H + A > 2.5) over25 += p; if (H > 0 && A > 0) btts += p; eh += p * H; ea += p * A; sc.push([H, A, p]);
  }
  const z = p1 + px + p2; sc.sort((x, y) => y[2] - x[2]);
  return { p1: p1 / z, px: px / z, p2: p2 / z, over25: over25 / z, btts: btts / z, exp: [eh / z, ea / z], top: sc.slice(0, 3).map(([H, A, p]) => ({ score: [H, A], p: p / z })) };
}
function lvModel(pre, t, gh, ga, redH, redA, st) { // pre: {xgH, xgA}; t: minuta; zwraca szanse + składowe
  const r = 1 - lvF(t), el = lvF(t);
  const xgH = st ? lvXg(st.h) : 0, xgA = st ? lvXg(st.a) : 0;
  const clip = (v) => Math.min(1.8, Math.max(0.6, v));
  const mH = st && el > 0.02 ? clip((LV_K + xgH) / (LV_K + pre.xgH * el)) : 1, mA = st && el > 0.02 ? clip((LV_K + xgA) / (LV_K + pre.xgA * el)) : 1;
  const d = gh - ga, trail = (g) => 1 + 0.06 * Math.min(2, Math.max(-2, g)); // przegrywający atakuje chętniej
  const redF = (own, opp) => Math.pow(0.72, own) * Math.pow(1.28, opp);
  const lh = pre.xgH * r * mH * trail(-d) * redF(redH, redA), la = pre.xgA * r * mA * trail(d) * redF(redA, redH);
  const pr = lvProbs(lh, la, gh, ga), none = Math.exp(-(lh + la));
  return { ...pr, lam: [lh, la], mult: [mH, mA], liveXg: [xgH, xgA], next: { home: lh / (lh + la || 1) * (1 - none), away: la / (lh + la || 1) * (1 - none), none } };
}
async function liveAnalysis(id) {
  const season = await tmSeason(), x = season.matches.find((m) => m.match_id === id);
  if (!x) throw new HttpErr(404, "Nie znaleziono meczu");
  const status = x.status === "finished" ? "finished" : x.status === "notstarted" && x.timestamp > Date.now() / 1000 ? "notstarted" : "inprogress";
  if (status !== "inprogress") return { live: false, status };
  const d = await tmCall(`/game/${encodeURIComponent(id)}`, 30000);
  const model = tipModel(season), pre = model.P(x.home_team.team_id, x.away_team.team_id, false, restDr(x.home_team.team_id, x.away_team.team_id, x.timestamp)), { min, period } = lvGameMinute(x.timestamp);
  const home = String(d.homeClub?.clubId), acts = (d.actions || []).filter((a) => a.type === "GOAL" || a.type === "CARD");
  const st = lvStatsOf(d);
  let gh = x.home ?? d.score?.home ?? 0, ga = x.away ?? d.score?.away ?? 0;
  const mins = acts.map((a) => a.minute).filter((m) => Number.isFinite(m)), tNow = Math.max(min, ...mins, 0);
  const redOf = (isH) => acts.filter((a) => a.type === "CARD" && a.actionId !== 301 && (String(a.clubId) === home) === isH).length;
  const redH = Math.max(redOf(true), st?.h.red || 0), redA = Math.max(redOf(false), st?.a.red || 0);
  const now = lvModel(pre, tNow, gh, ga, redH, redA, st);
  // oś czasu: co 5 min, z samego wyniku i kartek (bez statystyk z przeszłości – tych nie mamy), ostatni punkt = pełny model
  const goals = acts.filter((a) => a.type === "GOAL").map((a) => ({ m: a.minute, h: String(a.clubId) === home })).sort((p, q) => p.m - q.m);
  const goalsOk = goals.filter((g) => g.h).length === gh && goals.filter((g) => !g.h).length === ga;
  const cards = acts.filter((a) => a.type === "CARD" && a.actionId !== 301).map((a) => ({ m: a.minute, h: String(a.clubId) === home }));
  const line = [];
  for (let t = 0; t < tNow; t += 5) {
    const gg = goalsOk ? goals.filter((g) => g.m <= t) : [], H = gg.filter((g) => g.h).length, A = gg.length - H;
    const rh = cards.filter((c) => c.m <= t && c.h).length, ra = cards.filter((c) => c.m <= t && !c.h).length;
    const q = lvModel(pre, t, goalsOk ? H : 0, goalsOk ? A : 0, rh, ra, null); line.push({ t, p1: q.p1, px: q.px, p2: q.p2 });
  }
  line.push({ t: Math.round(tNow), p1: now.p1, px: now.px, p2: now.p2 });
  const sh = st ? lvXg(st.h) : 0, sa = st ? lvXg(st.a) : 0, tot = sh + sa;
  return { live: true, id: "tm-" + id, home: x.home_team.name, away: x.away_team.name, score: [gh, ga], minute: Math.round(tNow), period,
    pre: { p1: pre.p1, px: pre.px, p2: pre.p2, xg: [pre.xgH, pre.xgA] }, now: { p1: now.p1, px: now.px, p2: now.p2, over25: now.over25, btts: now.btts, exp: now.exp, top: now.top, next: now.next },
    xgLive: st ? [sh, sa] : null, pressure: st && tot > 0.05 ? sh / tot : null, stats: st, reds: [redH, redA], mult: now.mult, timeline: line, hasStats: !!st };
}
const LVAI = new Map(); // komentarz AI do meczu (pamięć)
function liveCommentFacts(a) {
  const s = a.stats, f = (x) => (x == null ? "brak danych" : x);
  return { mecz: `${a.home} – ${a.away}`, wynik: a.score.join(":"), minuta: a.minute, kartki_czerwone: { gospodarze: a.reds[0], goscie: a.reds[1] },
    szanse_przed_meczem_proc: [a.pre.p1, a.pre.px, a.pre.p2].map((v) => Math.round(v * 100)), szanse_teraz_proc: [a.now.p1, a.now.px, a.now.p2].map((v) => Math.round(v * 100)),
    spodziewany_wynik_koncowy: a.now.exp.map((v) => +v.toFixed(1)), najbardziej_prawdopodobne_wyniki: a.now.top.map((t) => `${t.score.join(":")} (${Math.round(t.p * 100)}%)`),
    xG_na_zywo: a.xgLive ? a.xgLive.map((v) => +v.toFixed(2)) : "brak", napor_gospodarzy_proc: a.pressure == null ? "brak" : Math.round(a.pressure * 100),
    statystyki: s ? { posiadanie: [f(s.h.poss), f(s.a.poss)], strzaly: [f(s.h.shots), f(s.a.shots)], celne: [f(s.h.sot), f(s.a.sot)], rozne: [f(s.h.corners), f(s.a.corners)], zolte: [f(s.h.yellow), f(s.a.yellow)] } : "brak" };
}
function liveComment(a) { // zwraca {text, pending}; generuje w tle (cache 4 min lub do zmiany wyniku/kartek)
  const key = `${a.score.join(":")}|${a.reds.join(",")}|${Math.floor(a.minute / 10)}`, c = LVAI.get(a.id);
  if (c && c.key === key && Date.now() - c.at < 4 * 60000 && c.text) return { text: c.text, pending: false };
  if (c?.running) return { text: c.text || null, pending: !c.text, err: c.err };
  if (!NV_KEY || analysisLog.filter((t) => Date.now() - t < HOUR).length >= 18) return { text: c?.text || null, pending: false, err: NV_KEY ? "limit zapytań AI na godzinę" : null };
  const rec = c || {}; rec.running = true; rec.err = null; LVAI.set(a.id, rec); analysisLog.push(Date.now());
  nvidia([{ role: "system", content: "Jesteś komentatorem piłkarskim. Piszesz po polsku, zwięźle i konkretnie. Opierasz się WYŁĄCZNIE na przekazanych liczbach, niczego nie zmyślasz (nie znasz składów ani przebiegu akcji). To nie jest porada do zakładów." },
    { role: "user", content: `Opisz w 3 krótkich zdaniach, co dzieje się w tym meczu na żywo: kto ma przewagę i na czym ona polega (strzały, xG, posiadanie), jak wynik i kartki zmieniły szanse względem prognozy przed meczem, i czego można się spodziewać do końca. Bez nagłówków i list, sam tekst.\n\n${JSON.stringify(liveCommentFacts(a))}` }],
    { think: false, maxTokens: 500, timeout: 60000 })
    .then((t) => { rec.text = String(t).trim(); rec.key = key; rec.at = Date.now(); })
    .catch((e) => { rec.err = String(e.message || e); })
    .finally(() => { rec.running = false; });
  return { text: rec.text || null, pending: true };
}
async function liveRoute(id) {
  const a = await liveAnalysis(id);
  if (!a.live) return a;
  a.comment = liveComment(a);
  return a;
}


// ---------- uczenie modelu typów: samodostrajanie parametrów + kalibracja prawdopodobieństw ----------
// Dane: test wsteczny (każdy mecz typowany przez model znający tylko wcześniejsze mecze), wszystkie 4 rozgrywki razem. Ocena: wynik Briera.
let LEARN = { params: null, cal: null, at: 0, n: 0, before: null, after: null, calBrier: null, rawBrier: null, bins: null, history: [], running: false, err: null }, learnLoaded = false;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
function btPreds(season) { return ALS.run(season.comp || comp(), () => btPreds0(season)); }
function btPreds0(season) { // surowe prognozy testu wstecznego: [{p1,px,p2,o}]
  const { mv, done } = tipData(season), byRound = new Map(), out = [];
  for (const m of season.matches) { const r = roundNo(m.round); if (!r || m.status !== "finished" || m.home == null) continue; (byRound.get(r) || byRound.set(r, []).get(r)).push(m); }
  for (const r of [...byRound.keys()].sort((a, b) => a - b)) {
    const ms = byRound.get(r), start = Math.min(...ms.map((m) => m.timestamp)), model = fitTips(done.filter((d) => d.t < start - 3600), mv, start);
    for (const m of ms) { const p = model.P(m.home_team.team_id, m.away_team.team_id, true, restDr(m.home_team.team_id, m.away_team.team_id, m.timestamp)); out.push({ p1: p.p1, px: p.px, p2: p.p2, o: outcome(m.home, m.away), t: m.timestamp }); }
  }
  return out;
}
const brierOf = (ps) => (ps.length ? ps.reduce((a, p) => a + (p.p1 - (p.o === "1")) ** 2 + (p.px - (p.o === "X")) ** 2 + (p.p2 - (p.o === "2")) ** 2, 0) / ps.length : null);
function withParams(params, fn) { const old = TP; TP = params; try { return fn(); } finally { TP = old; } }
const learnPreds = (seasons, params) => withParams(params, () => seasons.flatMap((s) => btPreds(s)));
async function learnTune(seasons) { // spadek współrzędnych: po kolei każdy parametr o krok w górę/dół, zostaje, jeśli Brier spada
  const lo = { ridge: 10, rho: -0.15, decay: 0, g0: 0.1, gs: 30, wx: 0, wr: -0.1 }, hi = { ridge: 80, rho: 0.05, decay: 0.02, g0: 0.4, gs: 300, wx: 1, wr: 0.2 };
  const step = { ridge: (v, d) => v * (d > 0 ? 1.4 : 1 / 1.4), rho: (v, d) => v + d * 0.03, decay: (v, d) => v + d * 0.002, g0: (v, d) => v + d * 0.05, gs: (v, d) => v * (d > 0 ? 1.5 : 1 / 1.5), wx: (v, d) => v + d * 0.25, wr: (v, d) => v + d * 0.05 };
  let cur = { ...TP }, best = brierOf(learnPreds(seasons, cur)); const start = best;
  for (let pass = 0; pass < 2; pass++) for (const k of Object.keys(step)) for (const d of [1, -1]) {
    const cand = { ...cur, [k]: Math.min(hi[k], Math.max(lo[k], step[k](cur[k], d))) };
    if (cand[k] === cur[k]) continue;
    const c = brierOf(learnPreds(seasons, cand)); await sleepMs(30);
    if (c < best - 0.0003) { cur = cand; best = c; }
  }
  return { cur, start, best };
}
function learnCalibrate(preds) { // a (skala logitów) i bx (poprawka remisu) z maksymalizacji wiarygodności z karą za odejście od 1 i 0
  if (preds.length < 100) return { a: 1, bx: 0 };
  let bestC = { a: 1, bx: 0 }, bestV = -Infinity;
  for (let a = 0.7; a <= 1.401; a += 0.05) for (let bx = -0.4; bx <= 0.401; bx += 0.05) {
    const c = { a: +a.toFixed(2), bx: +bx.toFixed(2) }; let ll = 0;
    for (const p of preds) { const q = calProbs(p.p1, p.px, p.p2, c); ll += Math.log(Math.max(q[p.o === "1" ? 0 : p.o === "X" ? 1 : 2], 1e-9)); }
    const v = ll - 10 * ((c.a - 1) ** 2 + c.bx ** 2); if (v > bestV) { bestV = v; bestC = c; }
  }
  return bestC;
}
function learnBins(preds, cal) { // wiarygodność: gdy model daje X% na swój typ, jak często trafia
  const edges = [0, 0.4, 0.5, 0.6, 0.7, 1.01], bins = edges.slice(0, -1).map((e, i) => ({ from: e, to: Math.min(1, edges[i + 1]), n: 0, pred: 0, hit: 0 }));
  for (const p of preds) {
    const q = calProbs(p.p1, p.px, p.p2, cal), mx = Math.max(...q), k = q.indexOf(mx), b = bins.find((x) => mx >= x.from && mx < x.to);
    if (b) { b.n++; b.pred += mx; if ((k === 0 ? "1" : k === 1 ? "X" : "2") === p.o) b.hit++; }
  }
  return bins.filter((b) => b.n).map((b) => ({ from: b.from, to: b.to, n: b.n, pred: b.pred / b.n, hit: b.hit / b.n }));
}
async function loadLearn() {
  if (learnLoaded) return;
  try {
    await sql(`CREATE TABLE IF NOT EXISTS app_kv (k text PRIMARY KEY, v text NOT NULL)`);
    const r = await sql(`SELECT v FROM app_kv WHERE k = 'tiplearn'`);
    if (r[0]) { const j = JSON.parse(r[0].v); LEARN = { ...LEARN, ...j, running: false, err: null }; if (j.params) TP = { ...TP0, ...j.params }; if (j.cal) CAL = j.cal; PVER++; }
    learnLoaded = true;
  } catch {}
}
async function learnJob(force = false) { // uruchamiane w tle; rzadko: gdy przybyło ≥20 zakończonych meczów lub minęły 3 dni
  if (LEARN.running) return { running: true };
  await loadLearn();
  const seasons = [];
  for (const c of Object.keys(COMPS)) { try { seasons.push(await ALS.run(c, () => tmSeason())); } catch {} }
  const n = seasons.reduce((a, s) => a + s.matches.filter((m) => m.status === "finished" && m.home != null).length, 0);
  if (!force && LEARN.at && n - LEARN.n < 20 && Date.now() - LEARN.at < 3 * 86400e3) return { skipped: true };
  if (n < 60) return { skipped: "za mało meczów" };
  LEARN.running = true;
  try {
    const t = await learnTune(seasons), gain = t.start - t.best;
    let adopted = false;
    if (gain >= 0.0015) { const nt = {}; for (const k of Object.keys(TP0)) nt[k] = (TP[k] ?? TP0[k]) + 0.5 * (t.cur[k] - (TP[k] ?? TP0[k])); TP = nt; adopted = true; }
    const preds = learnPreds(seasons, TP), cal = learnCalibrate(preds), raw = brierOf(preds), calB = brierOf(preds.map((p) => { const q = calProbs(p.p1, p.px, p.p2, cal); return { p1: q[0], px: q[1], p2: q[2], o: p.o }; }));
    const useCal = raw - calB >= 0.0005 ? cal : { a: 1, bx: 0 };
    CAL = useCal; PVER++;
    const rec = { at: Date.now(), n, tuneAdopted: adopted, before: t.start, after: adopted ? brierOf(preds) : t.start, tuneGain: gain, cal: useCal, rawBrier: raw, calBrier: useCal === cal ? calB : raw };
    LEARN = { ...LEARN, params: TP, cal: useCal, at: rec.at, n, before: rec.before, after: rec.after, calBrier: rec.calBrier, rawBrier: raw, bins: learnBins(preds, useCal), history: [rec, ...(LEARN.history || [])].slice(0, 10), err: null };
    await sql(`INSERT INTO app_kv (k, v) VALUES ('tiplearn', $1) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v`, [JSON.stringify({ ...LEARN, running: false })]);
    for (const c of Object.keys(COMPS)) await ALS.run(c, async () => { CS().TIPS_AT = 0; }).catch(() => {});
    return rec;
  } catch (e) { LEARN.err = String(e.message || e); throw e; } finally { LEARN.running = false; }
}

async function learnExperiment() { // każda nowa cecha osobno na całej historii (Brier + połowy sezonu); nic nie zmienia
  const seasons = [];
  for (const c of Object.keys(COMPS)) { try { seasons.push(await ALS.run(c, () => tmSeason())); } catch {} }
  const run = (over) => withParams({ ...TP, ...over }, () => { const ps = seasons.flatMap((x) => btPreds(x)).sort((a, b) => a.t - b.t), h = Math.floor(ps.length / 2);
    return { ...over, n: ps.length, brier: brierOf(ps), first: brierOf(ps.slice(0, h)), second: brierOf(ps.slice(h)), acc: ps.filter((p) => (p.p1 >= p.px && p.p1 >= p.p2 ? "1" : p.p2 >= p.px ? "2" : "X") === p.o).length / (ps.length || 1) }; });
  const base = run({ wx: 0, wr: 0 }), out = { base, xg: [], rest: [] };
  for (const wx of [0.25, 0.5, 0.75, 1]) { out.xg.push(run({ wx, wr: 0 })); await sleepMs(20); }
  for (const wr of [-0.05, 0.05, 0.1, 0.15]) { out.rest.push(run({ wx: 0, wr })); await sleepMs(20); }
  return out;
}
const learnState = () => ({ ...LEARN, active: { params: TP, cal: CAL }, defaults: TP0 });


// ---------- rynki dodatkowe: gole (powyżej/poniżej), obie strzelą, podwójna szansa, rożne, kartki ----------
// Gole i podwójna szansa: z tego samego modelu Dixon-Coles co typy. Rożne i kartki: oczekiwana liczba = średnia ligi × siła zespołu (zdobywa/pozwala),
// ściągnięta ku średniej, rozkład ujemny dwumianowy (liczba rożnych/kartek ma większy rozrzut niż Poisson). Trafność każdego rynku liczy test wsteczny.
const MK_LINES = { goals: [1.5, 2.5, 3.5], corners: [8.5, 9.5, 10.5, 11.5], cards: [3.5, 4.5, 5.5] };
const MK_GROUP = { goals: "Gole", corners: "Rożne", cards: "Kartki", btts: "Obie strzelą", dc: "Podwójna szansa" };
const mkNum = (x) => (x == null || x === "" || !Number.isFinite(Number(x)) ? null : Number(x));
const mkAvg = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1);
function mkRows(season) { // zakończone mecze ze statystykami, chronologicznie
  const rows = [];
  for (const m of season.matches) {
    if (m.status !== "finished" || m.home == null) continue;
    const g = CS().GAMES.map.get(String(m.match_id)); if (!g) continue;
    const hs = g.home?.st || {}, as = g.away?.st || {};
    const co = [mkNum(hs.setPieceStatistics?.cornersTaken), mkNum(as.setPieceStatistics?.cornersTaken)];
    const yc = [mkNum(hs.gameStatistics?.yellowCards), mkNum(as.gameStatistics?.yellowCards)], rc = [mkNum(hs.gameStatistics?.redCards) ?? 0, mkNum(as.gameStatistics?.redCards) ?? 0];
    rows.push({ t: m.timestamp, h: m.home_team.team_id, a: m.away_team.team_id, co: co[0] != null && co[1] != null ? co : null,
      cd: yc[0] != null && yc[1] != null ? [yc[0] + rc[0], yc[1] + rc[1]] : null });
  }
  return rows.sort((x, y) => x.t - y.t);
}
function countFit(rows, key) {
  const R = rows.filter((r) => r[key]); if (R.length < 25) return null;
  const mH = mkAvg(R.map((r) => r[key][0])), mA = mkAvg(R.map((r) => r[key][1])); if (!(mH > 0 && mA > 0)) return null;
  const f = new Map(), a = new Map(), add = (mp, id, v) => { const x = mp.get(id) || { s: 0, n: 0 }; x.s += v; x.n++; mp.set(id, x); };
  for (const r of R) { add(f, r.h, r[key][0] / mH); add(a, r.a, r[key][0] / mH); add(f, r.a, r[key][1] / mA); add(a, r.h, r[key][1] / mA); }
  const tot = R.map((r) => r[key][0] + r[key][1]), mt = mkAvg(tot), vt = mkAvg(tot.map((x) => (x - mt) ** 2));
  const fac = (mp, id) => { const x = mp.get(id); return x ? (x.s + 6) / (x.n + 6) : 1; }; // ściąganie ku średniej: 6 „wirtualnych” meczów
  return { mH, mA, f, a, fac, phi: Math.max(1, vt / mt), n: R.length };
}
function countDist(fit, h, a) { // rozkład łącznej liczby (ujemny dwumianowy), zwraca {mean, cdf(k)}
  const eH = fit.mH * fit.fac(fit.f, h) * fit.fac(fit.a, a), eA = fit.mA * fit.fac(fit.f, a) * fit.fac(fit.a, h), mean = eH + eA, ph = fit.phi - 1;
  const pmf = [], N = 45; let p0, step;
  if (ph < 0.03) { p0 = Math.exp(-mean); step = (k) => mean / (k + 1); } else { const r = mean / ph, p = r / (r + mean); p0 = Math.pow(p, r); step = (k) => ((k + r) / (k + 1)) * (1 - p); }
  pmf.push(p0); for (let k = 0; k < N; k++) pmf.push(pmf[k] * step(k));
  const z = pmf.reduce((x, y) => x + y, 0), cdf = (k) => pmf.slice(0, Math.floor(k) + 1).reduce((x, y) => x + y, 0) / z;
  return { mean, parts: [eH, eA], pOver: (line) => 1 - cdf(line) };
}
function goalMarkets(P) { // z siatki wyników (Dixon-Coles)
  const out = { goals: MK_LINES.goals.map((line) => ({ line, p: P.grid.reduce((x, [a, b, p]) => x + (a + b > line ? p : 0), 0) })), btts: P.grid.reduce((x, [a, b, p]) => x + (a > 0 && b > 0 ? p : 0), 0),
    exp: P.xgH + P.xgA };
  return out;
}
function mkFits(season) {
  const st = CS(), rows = mkRows(season), key = rows.length + ":" + PVER;
  if (st.MKF?.key !== key) st.MKF = { key, rows, co: countFit(rows, "co"), cd: countFit(rows, "cd") };
  return st.MKF;
}
function marketsFor(season, hid, aid, model, dr = 0) {
  const fits = mkFits(season), raw = model.P(hid, aid, true, dr), cal = model.P(hid, aid, false, dr), g = goalMarkets(raw);
  const out = { goals: { exp: g.exp, lines: g.lines || g.goals }, btts: g.btts, dc: { x1: cal.p1 + cal.px, x2: cal.p2 + cal.px, x12: cal.p1 + cal.p2 } };
  for (const [k, fk] of [["corners", "co"], ["cards", "cd"]]) {
    if (!fits[fk]) { out[k] = null; continue; }
    const d = countDist(fits[fk], hid, aid); out[k] = { exp: d.mean, parts: d.parts, lines: MK_LINES[k].map((line) => ({ line, p: d.pOver(line) })) };
  }
  return out;
}
const fmtLine = (l) => String(l).replace(".", ",");
function mkCandidates(mk) { // wszystkie warianty rynków: {id, group, label, p (szansa wskazanego wariantu)}
  const c = [], ou = (grp, key, unit) => { if (!mk[key]) return; for (const { line, p } of mk[key].lines) { const over = p >= 0.5;
    c.push({ id: (key === "goals" ? "g" : key === "corners" ? "co" : "cd") + line, group: MK_GROUP[key], label: `${MK_GROUP[key]}: ${over ? "powyżej" : "poniżej"} ${fmtLine(line)}`, p: over ? p : 1 - p }); } };
  ou("Gole", "goals"); ou("Rożne", "corners"); ou("Kartki", "cards");
  c.push({ id: "btts", group: MK_GROUP.btts, label: `Obie strzelą: ${mk.btts >= 0.5 ? "tak" : "nie"}`, p: Math.max(mk.btts, 1 - mk.btts) });
  for (const [id, lab, p] of [["1x", "1X (gospodarz lub remis)", mk.dc.x1], ["x2", "X2 (remis lub gość)", mk.dc.x2], ["12", "12 (bez remisu)", mk.dc.x12]]) c.push({ id: "dc" + id, group: MK_GROUP.dc, label: `Podwójna szansa: ${lab}`, p });
  return c;
}
function mkBest(mk, hist, n = 3, min = 0.6) { // najpewniejsze: po jednym wariancie z grupy (z linią o największej pewności), z historyczną trafnością rynku
  const best = new Map();
  for (const x of mkCandidates(mk)) { const g = x.group === "Podwójna szansa" ? x.id : x.group; if (!best.has(g) || best.get(g).p < x.p) best.set(g, x); }
  return [...best.values()].filter((x) => x.p >= min).sort((a, b) => b.p - a.p).slice(0, n).map((x) => ({ ...x, hist: hist?.[x.id]?.acc ?? null, base: hist?.[x.id]?.base ?? null, histN: hist?.[x.id]?.n ?? null }));
}
function mkBacktest(season) { // każdy mecz „typowany” przez model znający tylko wcześniejsze; trafność per rynek
  const st = CS(), { done } = tipData(season), rows = mkRows(season), key = PVER + ":" + done.length + ":" + rows.length;
  if (st.MKB?.key === key) return st.MKB.v;
  const S = {}, rec = (id, group, label, p, y) => {
    const x = S[id] ||= { id, group, label, n: 0, hit: 0, hi: 0, hiHit: 0, brier: 0, ones: 0 }; const pick = p >= 0.5, conf = Math.max(p, 1 - p), ok = pick === y;
    x.n++; if (ok) x.hit++; if (conf >= 0.6) { x.hi++; if (ok) x.hiHit++; } x.brier += (p - (y ? 1 : 0)) ** 2; if (y) x.ones++; };
  // gole, BTTS, podwójna szansa: jak test wsteczny typów (model dopasowany do danych sprzed kolejki)
  const { mv } = tipData(season), byRound = new Map();
  for (const m of season.matches) { const r = roundNo(m.round); if (!r || m.status !== "finished" || m.home == null) continue; (byRound.get(r) || byRound.set(r, []).get(r)).push(m); }
  for (const r of [...byRound.keys()].sort((a, b) => a - b)) {
    const ms = byRound.get(r), start = Math.min(...ms.map((m) => m.timestamp)), model = fitTips(done.filter((d) => d.t < start - 3600), mv, start);
    for (const m of ms) {
      const dr = restDr(m.home_team.team_id, m.away_team.team_id, m.timestamp), raw = model.P(m.home_team.team_id, m.away_team.team_id, true, dr), cal = model.P(m.home_team.team_id, m.away_team.team_id, false, dr), g = goalMarkets(raw), tot = m.home + m.away, o = outcome(m.home, m.away);
      for (const { line, p } of g.goals) rec("g" + line, "Gole", `Gole: powyżej ${fmtLine(line)}`, p, tot > line);
      rec("btts", "Obie strzelą", "Obie strzelą: tak", g.btts, m.home > 0 && m.away > 0);
      rec("dc1x", "Podwójna szansa", "Podwójna szansa 1X", cal.p1 + cal.px, o !== "2"); rec("dcx2", "Podwójna szansa", "Podwójna szansa X2", cal.p2 + cal.px, o !== "1"); rec("dc12", "Podwójna szansa", "Podwójna szansa 12", cal.p1 + cal.p2, o !== "X");
    }
  }
  // rożne i kartki: rosnące okno (tylko mecze sprzed danego)
  for (const [k, fk, idp] of [["corners", "co", "co"], ["cards", "cd", "cd"]]) {
    for (const r of rows) {
      if (!r[fk]) continue;
      const fit = countFit(rows.filter((x) => x.t < r.t - 3600), fk); if (!fit) continue;
      const d = countDist(fit, r.h, r.a), tot = r[fk][0] + r[fk][1];
      for (const line of MK_LINES[k]) rec(idp + line, MK_GROUP[k], `${MK_GROUP[k]}: powyżej ${fmtLine(line)}`, d.pOver(line), tot > line);
    }
  }
  const v = {}; for (const x of Object.values(S)) { const base = x.n ? Math.max(x.ones, x.n - x.ones) / x.n : null;
    v[x.id] = { id: x.id, group: x.group, label: x.label, n: x.n, acc: x.n ? x.hit / x.n : null, base, hi: x.hi, hiAcc: x.hi ? x.hiHit / x.hi : null, brier: x.n ? x.brier / x.n : null,
      brierBase: x.n ? (x.ones / x.n) * (1 - x.ones / x.n) : null, overRate: x.n ? x.ones / x.n : null }; }
  st.MKB = { key, v };
  return v;
}
async function marketsRoute(id) {
  const season = await tmSeason(), m = season.matches.find((x) => String(x.match_id) === String(id));
  if (!m) throw new HttpErr(404, "Nie znaleziono meczu");
  await ensureGames(season);
  const mk = marketsFor(season, m.home_team.team_id, m.away_team.team_id, tipModel(season), restDr(m.home_team.team_id, m.away_team.team_id, m.timestamp)), hist = mkBacktest(season);
  return { home: m.home_team.name, away: m.away_team.name, kickoff: m.timestamp, markets: mk, best: mkBest(mk, hist, 4, 0.55), hist, gamesLoaded: CS().GAMES.map.size };
}

// ---------- oferta Superbet: AI wybiera najpewniejsze zdarzenie z oferty na mecz ----------
// Publiczna oferta przedmeczowa Superbet (JSON). Kursy → szansa wg bukmachera (bez marży); model aplikacji → druga ocena; AI wybiera jedno zdarzenie z listy.
const SB_BASE = "https://production-superbet-offer-pl.freetls.fastly.net/v2/pl-PL";
const SB = { list: null, at: 0, running: null, ev: new Map() };
const sbClean = (s) => String(s || "").replace(/&amp;/g, "&").replace(/&#39;/g, "'");
const sbNorm = (s) => norm(sbClean(s)).replace(/\b(fc|ks|sk|cf|ac|afc|fk|nk|sc|cd|club|klub|ssc|as|rc|sv|vfl|vfb|bk|if|tc|sl|cp|ud|sd)\b/g, " ").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
function sbSim(a, b) {
  a = sbNorm(a); b = sbNorm(b); if (!a || !b) return 0; if (a === b) return 1; if (a.includes(b) || b.includes(a)) return 0.9;
  const A = new Set(a.split(" ").filter((w) => w.length > 2)), B = b.split(" ").filter((w) => w.length > 2), hit = B.filter((w) => A.has(w) || [...A].some((x) => x.length > 4 && w.length > 4 && (x.startsWith(w.slice(0, 5)) || w.startsWith(x.slice(0, 5))))).length;
  return hit / Math.max(A.size, B.length, 1);
}
async function sbList() {
  if (SB.list && Date.now() - SB.at < 15 * 60000) return SB.list;
  SB.running ||= (async () => {
    const f = (d) => d.toISOString().slice(0, 19).replace("T", "+"), s = new Date(Date.now() - 3 * HOUR), e = new Date(Date.now() + 8 * 86400000);
    const r = await fetch(`${SB_BASE}/events/by-date?currentStatus=active&offerState=prematch&startDate=${f(s)}&endDate=${f(e)}`, { signal: AbortSignal.timeout(40000) });
    if (!r.ok) throw new HttpErr(502, "Superbet: " + r.status);
    const d = await r.json();
    SB.list = (d.data || []).filter((x) => String(x.matchName || "").includes("·")).map((x) => ({ id: x.eventId, name: sbClean(x.matchName), t: Date.parse(x.utcDate) / 1000, sport: x.sportId, n: x.marketCount }));
    SB.at = Date.now();
    return SB.list;
  })().finally(() => { SB.running = null; });
  return SB.running;
}
async function sbFind(home, away, ts) {
  const list = await sbList(); let best = null;
  for (const e of list) {
    if (Math.abs(e.t - ts) > 4 * 3600) continue;
    const [h, a] = e.name.split("·"), sc = sbSim(home, h) + sbSim(away, a);
    if (sc >= 1.2 && (!best || sc > best.sc)) best = { ...e, sc, home: h.trim(), away: a.trim() };
  }
  return best;
}
async function sbOdds(id) {
  const c = SB.ev.get(id); if (c && Date.now() - c.at < 10 * 60000) return c.odds;
  const r = await fetch(`${SB_BASE}/events/${id}`, { signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new HttpErr(502, "Superbet: " + r.status);
  const odds = ((await r.json()).data?.[0]?.odds || []).filter((o) => o.status === "active" && o.price > 1);
  SB.ev.set(id, { at: Date.now(), odds }); if (SB.ev.size > 200) SB.ev.delete(SB.ev.keys().next().value);
  return odds;
}
// rozstrzyganie zdarzenia po meczu: k = rodzaj, h/a = gole, co/cd = rożne/kartki łącznie
function sbWon(k, r) {
  const v = (x, line, over) => (x == null ? null : over ? x > line : x < line);
  switch (k.t) {
    case "1x2": return (r.h > r.a ? "1" : r.h < r.a ? "2" : "X") === k.o;
    case "dc": return k.o.includes(r.h > r.a ? "1" : r.h < r.a ? "2" : "X");
    case "g": return v(r.h + r.a, k.line, k.over);
    case "btts": return (r.h > 0 && r.a > 0) === k.yes;
    case "tg": return v(k.side === "h" ? r.h : r.a, k.line, k.over);
    case "ts": return ((k.side === "h" ? r.h : r.a) > 0) === k.yes;
    case "co": return v(r.co, k.line, k.over);
    case "cd": return v(r.cd, k.line, k.over);
  }
  return null;
}
async function sbCandidates(season, m) {
  const ev = await sbFind(m.home_team.name, m.away_team.name, m.timestamp); if (!ev) return null;
  const odds = await sbOdds(ev.id), hid = m.home_team.team_id, aid = m.away_team.team_id, dr = restDr(hid, aid, m.timestamp), model = tipModel(season);
  const raw = model.P(hid, aid, true, dr), cal = model.P(hid, aid, false, dr), G = raw.grid, fits = mkFits(season), hist = (() => { try { return mkBacktest(season); } catch { return {}; } })();
  const gp = (f) => G.reduce((s, [a, b, p]) => s + (f(a, b) ? p : 0), 0);
  const co = fits.co ? countDist(fits.co, hid, aid) : null, cd = fits.cd ? countDist(fits.cd, hid, aid) : null;
  const side = (mn) => (sbSim(mn, ev.home) >= sbSim(mn, ev.away) ? "h" : "a");
  const line = (o) => Number(o.specialBetValue), over = (o) => /powy/i.test(o.name), yes = (o) => /^tak/i.test(o.name);
  const out = [];
  for (const o of odds) {
    const mn = sbClean(o.marketName), id = o.marketId; let k = null, p = null, hk = null;
    if (id === 547 && ["1", "X", "2"].includes(o.name)) { k = { t: "1x2", o: o.name }; p = { 1: cal.p1, X: cal.px, 2: cal.p2 }[o.name]; }
    else if (id === 531 && ["1X", "X2", "12"].includes(o.name)) { k = { t: "dc", o: o.name }; p = o.name === "1X" ? cal.p1 + cal.px : o.name === "X2" ? cal.p2 + cal.px : cal.p1 + cal.p2; hk = "dc" + o.name.toLowerCase(); }
    else if (id === 200734 && o.specialBetValue) { const L = line(o), ov = over(o); k = { t: "g", line: L, over: ov }; p = gp((a, b) => (ov ? a + b > L : a + b < L)); hk = ov ? "g" + L : null; }
    else if (id === 539) { k = { t: "btts", yes: yes(o) }; const q = gp((a, b) => a > 0 && b > 0); p = k.yes ? q : 1 - q; hk = "btts"; }
    else if ((id === 544 || id === 535) && o.specialBetValue && /liczba goli$/i.test(mn)) { const s = side(mn.replace(/ - liczba goli$/i, "")), L = line(o), ov = over(o); k = { t: "tg", side: s, line: L, over: ov };
      p = gp((a, b) => { const x = s === "h" ? a : b; return ov ? x > L : x < L; }); }
    else if ((id === 2528 || id === 2530) && /strzeli gola$/i.test(mn)) { const s = side(mn.replace(/ strzeli gola$/i, "")); k = { t: "ts", side: s, yes: yes(o) }; const q = gp((a, b) => (s === "h" ? a : b) > 0); p = k.yes ? q : 1 - q; }
    else if (id === 704 && co && o.specialBetValue) { const L = line(o), ov = over(o); k = { t: "co", line: L, over: ov }; const q = co.pOver(L); p = ov ? q : 1 - q; hk = "co" + L; }
    else if (id === 690 && cd && o.specialBetValue) { const L = line(o), ov = over(o); k = { t: "cd", line: L, over: ov }; const q = cd.pOver(L); p = ov ? q : 1 - q; hk = "cd" + L; }
    if (!k || p == null) continue;
    out.push({ uid: o.uuid, mk: o.marketUuid + ":" + (o.specialBetValue || ""), k, label: sbClean(o.info) || `${mn}: ${o.name}`, odds: o.price, pm: Math.max(0, Math.min(1, p)),
      hist: hk && hist[hk] ? { acc: hist[hk].acc, base: hist[hk].base, n: hist[hk].n } : null });
  }
  const sum = new Map(); for (const c of out) sum.set(c.mk, (sum.get(c.mk) || 0) + 1 / c.odds);
  for (const c of out) { const s = sum.get(c.mk); c.pb = s > 1 ? 1 / c.odds / s : 1 / c.odds / 1.06; c.p = 0.65 * c.pb + 0.35 * c.pm; c.edge = c.pm * c.odds - 1; }
  const pool = out.filter((c) => c.odds >= 1.35 && c.odds <= 3.2 && c.pm >= c.pb - 0.04).sort((a, b) => b.p - a.p || b.edge - a.edge);
  const strong = pool.filter((c) => c.p >= 0.5 && c.pb >= 0.47);
  return { ev: { id: ev.id, name: ev.name }, strong: (strong.length >= 2 ? strong : pool).slice(0, 5), exp: { gole: +(raw.xgH + raw.xgA).toFixed(2), rozne: co ? +co.mean.toFixed(1) : null, kartki: cd ? +cd.mean.toFixed(1) : null }, all: out.length, top: pool.slice(0, 8) };
}
let sbCols = null;
const ensureSbCols = () => (sbCols ||= ensureTipsSchema()
  .then(() => sql(`ALTER TABLE ai_tips ADD COLUMN IF NOT EXISTS sb_pick text, ADD COLUMN IF NOT EXISTS sb_at timestamptz, ADD COLUMN IF NOT EXISTS sb_won boolean, ADD COLUMN IF NOT EXISTS sb_done boolean NOT NULL DEFAULT false`))
  .catch((e) => { sbCols = null; throw e; }));
const sbShort = (c) => c && { label: c.label, odds: c.odds, p: c.p, pb: c.pb, pm: c.pm, k: c.k, hist: c.hist };
async function sbAI(items) { // items: [{id, mecz, oczekiwane, kandydaci}] → Map(id → {i, tekst})
  const system = "Jesteś analitykiem piłkarskim. Dla każdego meczu dostajesz listę zdarzeń z oferty bukmachera z kursem, szansą wg bukmachera (po odjęciu marży), szansą wg modelu statystycznego aplikacji i, jeśli jest, trafnością takiego rynku w historii sezonu. " +
    "Wybierz JEDNO zdarzenie, które najprawdopodobniej wejdzie, a przy tym nie jest oczywiste (unikaj, gdy szanse są równe, zdarzeń z kursem poniżej 1,45). Preferuj zdarzenia, gdzie model i bukmacher się zgadzają albo model ocenia szansę wyżej. " +
    "Uzasadnij wybór 1–2 zdaniami, NAJWYŻEJ 250 znaków, prostym językiem kibica, na podstawie podanych liczb (np. oczekiwane gole, rożne, kartki). Nie obiecuj wygranej, nie zachęcaj do gry, nie podawaj stawek i nie oceniaj kursu (bez słów „wartość”, „value”, „pewniak”, „okazja”). " +
    "Opierasz się wyłącznie na danych. Zwracasz tylko JSON bez markdown.";
  const user = `Mecze:\n${JSON.stringify(items)}\n\nZwróć JSON: {"wybory":[{"id":"id meczu","nr":numer zdarzenia z listy,"tekst":"uzasadnienie"}]}`;
  const out = parseJson(await nvidia([{ role: "system", content: system }, { role: "user", content: user }], { think: false, maxTokens: 1200, timeout: 120000 }));
  return new Map((out?.wybory || []).map((w) => [String(w.id), { i: Number(w.nr), tekst: trimReason(w.tekst || "", 260) }]));
}
function sbJob() { // dla zapisanych typów: dobiera zdarzenie z oferty Superbet (po 3 mecze na zapytanie AI); zamraża godzinę przed meczem
  const st = CS();
  if (st.SBJOB) return st.SBJOB || null;
  st.SBJOB = (async () => {
    await ensureSbCols();
    const season = await tmSeason(), byId = new Map(season.matches.map((m) => [String(m.match_id), m])), now = Date.now();
    const rows = await sql(`SELECT match_id, sb_pick, sb_at, kickoff FROM ai_tips WHERE comp = $1 AND settled_at IS NULL AND kickoff > now() + interval '1 hour' AND kickoff < now() + interval '7 days' ORDER BY kickoff`, [comp()]);
    const todo = rows.filter((r) => !r.sb_pick || now - Date.parse(r.sb_at) > 12 * HOUR).slice(0, 3);
    if (!todo.length) return;
    const items = [], cand = new Map();
    for (const r of todo) {
      const m = byId.get(r.match_id); if (!m) continue;
      let c = null; try { c = await sbCandidates(season, m); } catch (e) { st.SB_ERR = String(e.message || e); continue; }
      if (!c || !c.top.length || !c.strong.length) { await sql(`UPDATE ai_tips SET sb_pick = $3, sb_at = now() WHERE comp = $1 AND match_id = $2`, [comp(), r.match_id, JSON.stringify({ none: true, ev: c?.ev || null })]); continue; }
      cand.set(r.match_id, c);
      items.push({ id: r.match_id, mecz: `${m.home_team.name} – ${m.away_team.name}`, oczekiwane: c.exp,
        kandydaci: c.strong.map((x, i) => ({ nr: i + 1, zdarzenie: x.label, kurs: x.odds, szansa_buk: Math.round(x.pb * 100), szansa_model: Math.round(x.pm * 100), trafnosc_rynku_w_sezonie: x.hist ? Math.round(x.hist.acc * 100) : undefined })) });
    }
    let ai = new Map();
    if (items.length && NV_KEY) {
      analysisLog = analysisLog.filter((x) => now - x < HOUR);
      if (analysisLog.length < 18) { analysisLog.push(now); try { ai = await sbAI(items); st.SB_ERR = null; } catch (e) { st.SB_ERR = String(e.message || e); } }
    }
    for (const [mid, c] of cand) {
      const a = ai.get(mid), i = a && a.i >= 1 && a.i <= c.strong.length ? a.i - 1 : 0, pick = c.strong[i];
      await sql(`UPDATE ai_tips SET sb_pick = $3, sb_at = now() WHERE comp = $1 AND match_id = $2 AND settled_at IS NULL AND now() < kickoff - interval '1 hour'`,
        [comp(), mid, JSON.stringify({ ev: c.ev, exp: c.exp, pick: sbShort(pick), why: a ? a.tekst : null, ai: !!a, alt: c.top.filter((x) => x !== pick).slice(0, 4).map(sbShort) })]);
    }
    st.TIPS_AT = 0;
  })().catch((e) => { st.SB_ERR = String(e.message || e); }).finally(() => { st.SBJOB = null; });
  return st.SBJOB;
}
async function sbSettle() { // rozlicza wybrane zdarzenia po meczu (rożne i kartki ze statystyk meczu)
  await ensureSbCols();
  const rows = await sql(`SELECT match_id, sb_pick, res_h, res_a, kickoff FROM ai_tips WHERE comp = $1 AND settled_at IS NOT NULL AND sb_pick IS NOT NULL AND NOT sb_done`, [comp()]);
  let n = 0;
  for (const r of rows) {
    let pk = null; try { pk = JSON.parse(r.sb_pick); } catch {}
    if (!pk?.pick) { await sql(`UPDATE ai_tips SET sb_done = true WHERE comp = $1 AND match_id = $2`, [comp(), r.match_id]); continue; }
    const g = CS().GAMES.map.get(String(r.match_id)), hs = g?.home?.st || {}, as = g?.away?.st || {}, num = (x) => (x == null ? null : Number(x));
    const c1 = num(hs.setPieceStatistics?.cornersTaken), c2 = num(as.setPieceStatistics?.cornersTaken), y1 = num(hs.gameStatistics?.yellowCards), y2 = num(as.gameStatistics?.yellowCards);
    const res = { h: r.res_h, a: r.res_a, co: c1 != null && c2 != null ? c1 + c2 : null, cd: y1 != null && y2 != null ? y1 + y2 + (num(hs.gameStatistics?.redCards) || 0) + (num(as.gameStatistics?.redCards) || 0) : null };
    const won = sbWon(pk.pick.k, res);
    if (won == null && Date.now() - Date.parse(r.kickoff) < 4 * 86400000) continue; // czekamy na statystyki meczu
    await sql(`UPDATE ai_tips SET sb_won = $3, sb_done = true WHERE comp = $1 AND match_id = $2`, [comp(), r.match_id, won]); n++;
  }
  return n;
}
async function sbStats() {
  await ensureSbCols();
  const rows = await sql(`SELECT sb_pick, sb_won FROM ai_tips WHERE comp = $1 AND sb_done AND sb_won IS NOT NULL ORDER BY kickoff DESC`, [comp()]);
  const L = rows.map((r) => { try { return { won: r.sb_won, odds: JSON.parse(r.sb_pick).pick.odds, label: JSON.parse(r.sb_pick).pick.label }; } catch { return null; } }).filter(Boolean);
  const n = L.length, w = L.filter((x) => x.won).length;
  return { n, won: w, acc: n ? w / n : null, avgOdds: n ? L.reduce((s, x) => s + x.odds, 0) / n : null, balance: L.reduce((s, x) => s + (x.won ? x.odds - 1 : -1), 0) };
}
async function sbRoute(id) {
  const season = await tmSeason(), m = season.matches.find((x) => String(x.match_id) === String(id));
  if (!m) throw new HttpErr(404, "Nie znaleziono meczu");
  const stored = (await storedTips()).get(String(id)); let saved = null;
  try { saved = stored?.sb_pick ? JSON.parse(stored.sb_pick) : null; } catch {}
  let live = null, err = null;
  if (m.status === "notstarted") { try { live = await sbCandidates(season, m); } catch (e) { err = String(e.message || e); } }
  return { saved, savedAt: stored?.sb_at || null, won: stored?.sb_won ?? null, live: live && { ev: live.ev, exp: live.exp, all: live.all, top: live.top.map(sbShort) }, error: err };
}

// ---------- value betting 1X2 (Ekstraklasa): Poisson / Dixon-Coles na historii football-data.co.uk + test wsteczny na kursach zamknięcia ----------
// Model uczony tylko na meczach sprzed danego dnia (walk-forward). Parametry (waga modelu względem rynku, próg EV) wybierane na sezonach 2014/15–2019/20,
// a wynik raportowany osobno na sezonach 2020/21+ (dane, których wybór parametrów „nie widział”).
const VB = { csv: null, at: 0, bt: null, btKey: "", running: null };
const VB_XI = 0.0035, VB_R = 6, VB_RHO = -0.08, VB_WIN = 3 * 365 * 86400;
async function vbData() {
  if (VB.csv && Date.now() - VB.at < 12 * HOUR) return VB.csv;
  const r = await fetch("https://football-data.co.uk/new/POL.csv", { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(40000) });
  if (!r.ok) throw new HttpErr(502, "football-data.co.uk: " + r.status);
  const lines = (await r.text()).replace(/^﻿/, "").split(/\r?\n/).filter(Boolean), head = lines.shift().split(",");
  const ix = (k) => head.indexOf(k), n = (v) => (v === "" || v == null ? null : Number(v));
  VB.csv = lines.map((l) => { const c = l.split(","), [d, mo, y] = c[ix("Date")].split("/"), tm = c[ix("Time")] || "18:00";
    return { season: c[ix("Season")], t: Date.parse(`${y.length === 2 ? "20" + y : y}-${mo}-${d}T${tm}:00Z`) / 1000, h: c[ix("Home")], a: c[ix("Away")], hg: n(c[ix("HG")]), ag: n(c[ix("AG")]),
      avg: [n(c[ix("AvgCH")]), n(c[ix("AvgCD")]), n(c[ix("AvgCA")])], max: [n(c[ix("MaxCH")]), n(c[ix("MaxCD")]), n(c[ix("MaxCA")])], pin: [n(c[ix("PSCH")]), n(c[ix("PSCD")]), n(c[ix("PSCA")])] }; })
    .filter((m) => m.t && m.hg != null).sort((x, y) => x.t - y.t);
  VB.at = Date.now();
  return VB.csv;
}
function vbFit(all, asOf) { // siła ataku/obrony z wagą czasu, ściąganie ku średniej (beniaminki ku słabszej średniej)
  const ms = all.filter((m) => m.t < asOf - 3600 && m.t > asOf - VB_WIN); if (ms.length < 80) return null;
  const T = new Map(), first = new Map(); let k = 0;
  for (const m of ms) for (const x of [m.h, m.a]) { if (!T.has(x)) T.set(x, k++); if (!first.has(x)) first.set(x, m.t); }
  const N = k, att = new Float64Array(N), def = new Float64Array(N), p0 = new Float64Array(N);
  for (const [x, i] of T) p0[i] = asOf - first.get(x) < 200 * 86400 ? -0.12 : 0; att.set(p0); def.set(p0);
  const I = ms.map((m) => ({ i: T.get(m.h), j: T.get(m.a), hg: m.hg, ag: m.ag, w: Math.exp(-VB_XI * (asOf - m.t) / 86400) }));
  let mu = Math.log(1.3), h = 0.25;
  const step = (kind) => { // blokowy krok Newtona: najpierw ataki, potem obrony, potem stałe (bez oscylacji)
    const g = new Float64Array(N), H = new Float64Array(N); let gh = 0, hh = 0, gm = 0, hm = 0;
    for (const m of I) {
      const lh = Math.exp(mu + h + att[m.i] - def[m.j]), la = Math.exp(mu + att[m.j] - def[m.i]);
      if (kind === "a") { g[m.i] += m.w * (m.hg - lh); H[m.i] += m.w * lh; g[m.j] += m.w * (m.ag - la); H[m.j] += m.w * la; }
      else if (kind === "d") { g[m.j] += m.w * (lh - m.hg); H[m.j] += m.w * lh; g[m.i] += m.w * (la - m.ag); H[m.i] += m.w * la; }
      else { gh += m.w * (m.hg - lh); hh += m.w * lh; gm += m.w * (m.hg - lh + m.ag - la); hm += m.w * (lh + la); }
    }
    if (kind === "a") for (let i = 0; i < N; i++) att[i] += (g[i] - VB_R * (att[i] - p0[i])) / (H[i] + VB_R);
    else if (kind === "d") for (let i = 0; i < N; i++) def[i] += (g[i] - VB_R * (def[i] - p0[i])) / (H[i] + VB_R);
    else if (kind === "h") h += gh / hh; else mu += gm / hm;
  };
  for (let it = 0; it < 15; it++) { step("m"); step("h"); step("a"); step("d"); }
  const team = (x) => (T.has(x) ? T.get(x) : -1);
  return { T, P(hn, an) {
    const i = team(hn), j = team(an), ai = i < 0 ? -0.12 : att[i], di = i < 0 ? -0.12 : def[i], aj = j < 0 ? -0.12 : att[j], dj = j < 0 ? -0.12 : def[j];
    const lh = Math.exp(mu + h + ai - dj), la = Math.exp(mu + aj - di), A = poisPmf(lh, 10), B = poisPmf(la, 10); let p1 = 0, px = 0, p2 = 0, s = 0;
    for (let x = 0; x <= 10; x++) for (let y = 0; y <= 10; y++) {
      let p = A[x] * B[y];
      if (x === 0 && y === 0) p *= 1 - lh * la * VB_RHO; else if (x === 0 && y === 1) p *= 1 + lh * VB_RHO; else if (x === 1 && y === 0) p *= 1 + la * VB_RHO; else if (x === 1 && y === 1) p *= 1 - VB_RHO;
      s += p; if (x > y) p1 += p; else if (x === y) px += p; else p2 += p;
    }
    return [p1 / s, px / s, p2 / s, lh, la];
  } };
}
const vbFair = (o) => { if (!o || o.some((x) => !(x > 1))) return null; const s = o.reduce((a, x) => a + 1 / x, 0); return o.map((x) => 1 / x / s); };
function vbPreds(all) { // prognozy walk-forward (model odświeżany co 7 dni)
  const out = []; let fit = null, fitAt = 0;
  for (const m of all) {
    if (!fit || m.t - fitAt > 7 * 86400) { fit = vbFit(all, m.t); fitAt = m.t; }
    if (!fit) continue;
    const p = fit.P(m.h, m.a), o = m.hg > m.ag ? 0 : m.hg === m.ag ? 1 : 2;
    out.push({ season: m.season, t: m.t, h: m.h, a: m.a, res: o, pm: p.slice(0, 3), mk: vbFair(m.avg), avg: m.avg, max: m.max });
  }
  return out;
}
function vbSim(preds, w, th, oddsKey = "avg") { // płaska stawka 1 j. na każde zdarzenie z EV > th
  let n = 0, won = 0, profit = 0, sq = 0, sumOdds = 0; const bySeason = {};
  for (const r of preds) {
    if (!r.mk || !r[oddsKey].every((x) => x > 1)) continue;
    for (let k = 0; k < 3; k++) {
      const p = w * r.pm[k] + (1 - w) * r.mk[k], odds = r[oddsKey][k], ev = p * odds - 1; if (ev <= th) continue;
      const g = r.res === k ? odds - 1 : -1; n++; won += r.res === k; profit += g; sq += g * g; sumOdds += odds;
      const s = (bySeason[r.season] ||= { n: 0, won: 0, profit: 0 }); s.n++; s.won += r.res === k; s.profit += g;
    }
  }
  const roi = n ? profit / n : null, sd = n > 1 ? Math.sqrt((sq - n * roi * roi) / (n - 1)) : null, se = sd && n ? sd / Math.sqrt(n) : null;
  return { n, won, acc: n ? won / n : null, avgOdds: n ? sumOdds / n : null, profit, roi, lo: se != null ? roi - 1.96 * se : null, hi: se != null ? roi + 1.96 * se : null, bySeason };
}
function vbScore(preds, w) { let ll = 0, br = 0, n = 0;
  for (const r of preds) { if (!r.mk) continue; const p = [0, 1, 2].map((k) => w * r.pm[k] + (1 - w) * r.mk[k]); ll -= Math.log(Math.max(1e-9, p[r.res])); br += p.reduce((a, x, k) => a + (x - (k === r.res)) ** 2, 0); n++; }
  return { n, logloss: n ? ll / n : null, brier: n ? br / n : null }; }
const VB_TRAIN = (s) => s >= "2014/2015" && s <= "2019/2020", VB_TEST = (s) => s >= "2020/2021";
async function vbBacktest() {
  const all = await vbData(), key = String(all.length) + ":" + (all.at(-1)?.t || 0);
  if (VB.bt && VB.btKey === key) return VB.bt;
  VB.running ||= (async () => {
    await sleepMs(10);
    const preds = vbPreds(all), train = preds.filter((r) => VB_TRAIN(r.season)), test = preds.filter((r) => VB_TEST(r.season));
    const W = [0, 0.2, 0.35, 0.5, 0.65, 0.8, 1], TH = [0.02, 0.05, 0.08, 0.12, 0.2];
    const wScores = W.map((w) => ({ w, ...vbScore(train, w) })), wBest = wScores.reduce((a, b) => (b.logloss < a.logloss ? b : a));
    const grid = []; for (const w of W.filter((x) => x > 0)) for (const th of TH) { const s = vbSim(train, w, th); grid.push({ w, th, n: s.n, roi: s.roi }); }
    const ok = grid.filter((g) => g.n >= 150), pick = ok.length ? ok.reduce((a, b) => (b.roi > a.roi ? b : a)) : { w: wBest.w, th: 0.05 };
    const testSim = vbSim(test, pick.w, pick.th), testMax = vbSim(test, pick.w, pick.th, "max");
    const v = { built: new Date().toISOString(), matches: all.length, seasons: [...new Set(all.map((m) => m.season))].length, from: all[0]?.season, to: all.at(-1)?.season,
      trainSeasons: "2014/15–2019/20", testSeasons: "2020/21–" + (all.at(-1)?.season || "").replace(/^(\d{4})\/\d\d(\d\d)$/, "$1/$2"),
      quality: { market: vbScore(test, 0), model: vbScore(test, 1), blendTrainBest: { w: wBest.w } },
      chosen: { w: pick.w, th: pick.th, trainRoi: pick.roi ?? null, trainN: pick.n ?? null },
      test: { ...testSim, bySeason: Object.entries(testSim.bySeason).map(([s, x]) => ({ season: s, ...x, roi: x.n ? x.profit / x.n : null })) }, testMax: { n: testMax.n, roi: testMax.roi, lo: testMax.lo, hi: testMax.hi, profit: testMax.profit },
      thresholds: TH.map((th) => { const s = vbSim(test, pick.w, th); return { th, n: s.n, acc: s.acc, avgOdds: s.avgOdds, roi: s.roi, lo: s.lo, hi: s.hi }; }),
      pureModel: (() => { const s = vbSim(test, 1, pick.th); return { n: s.n, roi: s.roi, lo: s.lo, hi: s.hi }; })() };
    VB.bt = v; VB.btKey = key; return v;
  })().finally(() => { VB.running = null; });
  return VB.running;
}
async function valueRoute() { // nadchodzące mecze Ekstraklasy: model vs kursy Superbet (1X2)
  const bt = await vbBacktest(), all = await vbData(), fit = vbFit(all, Date.now() / 1000 + 3600);
  const cur = [...new Set(all.filter((m) => m.season === all.at(-1).season).flatMap((m) => [m.h, m.a]))];
  const csvName = (n) => cur.map((c) => [c, sbSim(n, c)]).sort((a, b) => b[1] - a[1])[0];
  const season = await ALS.run("PL1", () => tmSeason()), now = Date.now() / 1000;
  const up = season.matches.filter((m) => m.status === "notstarted" && m.timestamp > now && m.timestamp < now + 8 * 86400).sort((a, b) => a.timestamp - b.timestamp);
  const rows = [];
  for (const m of up) {
    const ch = csvName(m.home_team.name), ca = csvName(m.away_team.name); if (!ch || !ca || ch[1] < 0.5 || ca[1] < 0.5) continue;
    let ev = null, odds = null;
    try { ev = await sbFind(m.home_team.name, m.away_team.name, m.timestamp); if (ev) { const o = await sbOdds(ev.id), g = (n) => o.find((x) => x.marketId === 547 && x.name === n)?.price; odds = [g("1"), g("X"), g("2")]; } } catch {}
    const pm = fit.P(ch[0], ca[0]), mk = vbFair(odds), names = [m.home_team.name, "remis", m.away_team.name];
    const out = [0, 1, 2].map((k) => { const p = mk ? bt.chosen.w * pm[k] + (1 - bt.chosen.w) * mk[k] : pm[k]; return { k: ["1", "X", "2"][k], label: k === 1 ? "Remis" : `Wygra ${names[k]}`, odds: odds?.[k] ?? null, pm: pm[k], pmk: mk?.[k] ?? null, p, ev: odds?.[k] ? p * odds[k] - 1 : null }; });
    rows.push({ id: "tm-" + m.match_id, kickoff: m.timestamp, home: m.home_team.name, away: m.away_team.name, xg: [pm[3], pm[4]], sb: !!odds, out, value: out.filter((x) => x.ev != null && x.ev > bt.chosen.th) });
  }
  return { backtest: bt, matches: rows };
}

// ---------- NBA: value betting (zwycięzca, handicap, suma punktów) ----------
// Historia: wyniki i przedmeczowe kursy z API ESPN (od 2018/19), trzymane w Neon (nba_games), uzupełniane w tle.
// Model: ratingi ataku i obrony (punkty ~ rozkład normalny), waga świeżości; test wsteczny walk-forward jak dla Ekstraklasy.
const NBA = { games: null, at: 0, bt: null, btKey: "", running: null, scan: null, scanInfo: null };
const ESPN_SITE = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba", ESPN_CORE = "https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba";
const amDec = (a) => { a = Number(a); return a == null || !Number.isFinite(a) || a === 0 ? null : a > 0 ? 1 + a / 100 : 1 + 100 / -a; };
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");
const NBA_FROM = Date.parse("2018-10-01T00:00:00Z");
let nbaTbl = null;
const ensureNba = () => (nbaTbl ||= sql(`CREATE TABLE IF NOT EXISTS nba_games (id text PRIMARY KEY, season int, t bigint, home text, away text, hs int, aws int, ml_h real, ml_a real, spread real, sp_h real, sp_a real, total real, ov real, un real, prov text)`)
  .then(() => sql(`CREATE TABLE IF NOT EXISTS app_kv (k text PRIMARY KEY, v text NOT NULL)`)).catch((e) => { nbaTbl = null; throw e; }));
async function jget(u) { const r = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(25000) }); if (!r.ok) throw new Error("ESPN " + r.status); return r.json(); }
async function nbaOddsOf(id) {
  const o = await jget(`${ESPN_CORE}/events/${id}/competitions/${id}/odds?limit=50`), items = (o.items || []).filter((i) => !/live/i.test(i.provider?.name || ""));
  const p = items.find((i) => /consensus/i.test(i.provider?.name || "") && i.homeTeamOdds?.moneyLine != null) || items.find((i) => i.homeTeamOdds?.moneyLine != null && i.awayTeamOdds?.moneyLine != null) || items[0];
  if (!p) return null;
  return { prov: p.provider?.name || null, ml_h: amDec(p.homeTeamOdds?.moneyLine), ml_a: amDec(p.awayTeamOdds?.moneyLine), spread: p.spread ?? null, sp_h: amDec(p.homeTeamOdds?.spreadOdds), sp_a: amDec(p.awayTeamOdds?.spreadOdds),
    total: p.overUnder ?? null, ov: amDec(p.overOdds), un: amDec(p.underOdds) };
}
async function pool(items, n, fn) { const out = []; let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; try { out[k] = await fn(items[k]); } catch (e) { out[k] = { err: String(e.message || e) }; } } })); return out; }
function nbaScanJob(budget = 700) { // przegląd kalendarza dzień po dniu (ESPN nie przyjmuje zakresu dat); zapisuje zakończone mecze (sezon zasadniczy i play-off) z kursami
  if (NBA.scan) return NBA.scan;
  NBA.scan = (async () => {
    await ensureNba();
    const kv = await sql(`SELECT v FROM app_kv WHERE k = 'nba_scan'`), cur0 = kv[0] ? Number(kv[0].v) : NBA_FROM, known = new Set((await sql(`SELECT id FROM nba_games`)).map((r) => r.id));
    let cur = Math.min(cur0, Date.now() - 4 * 86400000), req = 0, added = 0; const end = Date.now() - 6 * HOUR;
    while (cur < end && req < budget) {
      const to = cur, sb = await jget(`${ESPN_SITE}/scoreboard?dates=${ymd(cur)}&limit=100`); req++;
      const done = (sb.events || []).filter((e) => e.status?.type?.completed && [2, 3].includes(e.season?.type) && !known.has(String(e.id)));
      const odds = await pool(done, 6, (e) => nbaOddsOf(e.id)); req += done.length;
      const rows = [];
      done.forEach((e, k) => {
        const c = e.competitions?.[0], H = c?.competitors?.find((x) => x.homeAway === "home"), A = c?.competitors?.find((x) => x.homeAway === "away"), o = odds[k];
        if (!H || !A || o?.err) return;
        rows.push([String(e.id), e.season?.year, Math.round(Date.parse(e.date) / 1000), H.team.displayName, A.team.displayName, Number(H.score), Number(A.score),
          o?.ml_h ?? null, o?.ml_a ?? null, o?.spread ?? null, o?.sp_h ?? null, o?.sp_a ?? null, o?.total ?? null, o?.ov ?? null, o?.un ?? null, o?.prov ?? null]);
      });
      for (let i = 0; i < rows.length; i += 40) {
        const part = rows.slice(i, i + 40), vals = part.map((_, r) => `(${Array.from({ length: 16 }, (_, c) => "$" + (r * 16 + c + 1)).join(",")})`).join(",");
        await sql(`INSERT INTO nba_games (id, season, t, home, away, hs, aws, ml_h, ml_a, spread, sp_h, sp_a, total, ov, un, prov) VALUES ${vals} ON CONFLICT (id) DO NOTHING`, part.flat());
        part.forEach((r) => known.add(r[0])); added += part.length;
      }
      if (odds.some((o) => o?.err)) break; // błąd sieci: ten tydzień jeszcze raz przy następnym przebiegu
      cur = to + 86400000;
      await sql(`INSERT INTO app_kv (k, v) VALUES ('nba_scan', $1) ON CONFLICT (k) DO UPDATE SET v = $1`, [String(cur)]);
    }
    NBA.scanInfo = { at: new Date().toISOString(), upTo: new Date(Math.min(cur, end)).toISOString().slice(0, 10), added, req, total: known.size };
    if (added) { NBA.games = null; }
  })().catch((e) => { NBA.scanInfo = { ...(NBA.scanInfo || {}), err: String(e.message || e) }; }).finally(() => { NBA.scan = null; });
  return NBA.scan;
}
async function nbaGames() {
  if (NBA.games && Date.now() - NBA.at < 30 * 60000) return NBA.games;
  await ensureNba();
  NBA.games = (await sql(`SELECT * FROM nba_games ORDER BY t`)).map((r) => ({ id: r.id, season: Number(r.season), t: Number(r.t), h: r.home, a: r.away, hs: Number(r.hs), as: Number(r.aws),
    ml: [r.ml_h, r.ml_a].map((x) => (x == null ? null : Number(x))), spread: r.spread == null ? null : Number(r.spread), sp: [r.sp_h, r.sp_a].map((x) => (x == null ? null : Number(x))),
    total: r.total == null ? null : Number(r.total), ou: [r.ov, r.un].map((x) => (x == null ? null : Number(x))) }));
  NBA.at = Date.now();
  return NBA.games;
}
const nbaPhi = (x) => { const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989423 * Math.exp(-x * x / 2), p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return x > 0 ? 1 - p : p; };
function nbaFit(all, asOf, xi = 0.004, R = 12) {
  const ms = all.filter((g) => g.t < asOf - 3600 && g.t > asOf - 500 * 86400); if (ms.length < 300) return null;
  const T = new Map(); for (const g of ms) for (const x of [g.h, g.a]) if (!T.has(x)) T.set(x, T.size);
  const N = T.size, off = new Float64Array(N), def = new Float64Array(N);
  const I = ms.map((g) => ({ i: T.get(g.h), j: T.get(g.a), yh: g.hs, ya: g.as, w: Math.exp(-xi * (asOf - g.t) / 86400) }));
  const W = I.reduce((s, m) => s + m.w, 0); let mu = I.reduce((s, m) => s + m.w * (m.yh + m.ya), 0) / (2 * W), H = 2.5;
  for (let it = 0; it < 20; it++) {
    let sH = 0; for (const m of I) sH += m.w * ((m.yh - mu - off[m.i] + def[m.j]) - (m.ya - mu - off[m.j] + def[m.i])); H = sH / W;
    const so = new Float64Array(N), sw = new Float64Array(N);
    for (const m of I) { so[m.i] += m.w * (m.yh - mu - H / 2 + def[m.j]); sw[m.i] += m.w; so[m.j] += m.w * (m.ya - mu + H / 2 + def[m.i]); sw[m.j] += m.w; }
    for (let i = 0; i < N; i++) off[i] = so[i] / (sw[i] + R);
    const sd = new Float64Array(N); sw.fill(0);
    for (const m of I) { sd[m.j] += m.w * (mu + H / 2 + off[m.i] - m.yh); sw[m.j] += m.w; sd[m.i] += m.w * (mu - H / 2 + off[m.j] - m.ya); sw[m.i] += m.w; }
    for (let i = 0; i < N; i++) def[i] = sd[i] / (sw[i] + R);
    let sm = 0; for (const m of I) sm += m.w * (m.yh - H / 2 - off[m.i] + def[m.j] + m.ya + H / 2 - off[m.j] + def[m.i]); mu = sm / (2 * W);
  }
  let vm = 0, vt = 0; for (const m of I) { const ph = mu + H / 2 + off[m.i] - def[m.j], pa = mu - H / 2 + off[m.j] - def[m.i]; vm += m.w * (m.yh - m.ya - ph + pa) ** 2; vt += m.w * (m.yh + m.ya - ph - pa) ** 2; }
  const sM = Math.sqrt(vm / W) * 1.04, sT = Math.sqrt(vt / W) * 1.04; // lekko szerzej niż na danych treningowych
  return { H, mu, sM, sT, T, P(h, a) {
    const i = T.get(h), j = T.get(a), oi = i == null ? 0 : off[i], di = i == null ? 0 : def[i], oj = j == null ? 0 : off[j], dj = j == null ? 0 : def[j];
    const ph = mu + H / 2 + oi - dj, pa = mu - H / 2 + oj - di; return { ph, pa, m: ph - pa, T: ph + pa, sM, sT };
  } };
}
const nbaPm = (P, kind, line) => (kind === "ml" ? nbaPhi(P.m / P.sM) : kind === "sp" ? nbaPhi((P.m + line) / P.sM) : nbaPhi((P.T - line) / P.sT)); // szansa gospodarza / gospodarza z handicapem / over
function nbaPreds(all) {
  const out = []; let fit = null, at = 0;
  for (const g of all) {
    if (!fit || g.t - at > 3 * 86400) { fit = nbaFit(all, g.t); at = g.t; }
    if (!fit) continue;
    const P = fit.P(g.h, g.a), mg = g.hs - g.as, tot = g.hs + g.as;
    out.push({ season: g.season, t: g.t, ml: g.ml, sp: g.sp, ou: g.ou, spread: g.spread, total: g.total,
      pm: { ml: nbaPm(P, "ml"), sp: g.spread != null ? nbaPm(P, "sp", g.spread) : null, ou: g.total != null ? nbaPm(P, "ou", g.total) : null },
      res: { ml: mg > 0 ? 0 : 1, sp: g.spread == null ? null : mg + g.spread > 0 ? 0 : mg + g.spread < 0 ? 1 : -1, ou: g.total == null ? null : tot > g.total ? 0 : tot < g.total ? 1 : -1 } });
  }
  return out;
}
const NBA_STD = 1.909; // standardowy kurs -110, gdy źródło nie podało kursu handicapu/sumy
function nbaOddsPair(r, k) { const o = r[k]; if (k === "ml") return o[0] > 1 && o[1] > 1 ? o : null; if ((k === "sp" && r.spread == null) || (k === "ou" && r.total == null)) return null; return [o[0] > 1 ? o[0] : NBA_STD, o[1] > 1 ? o[1] : NBA_STD]; }
function nbaSim(preds, k, w, th) { // płaska stawka 1; zwrot przy remisie z linią (push)
  let n = 0, won = 0, profit = 0, sq = 0, so = 0; const by = {};
  for (const r of preds) {
    const o = nbaOddsPair(r, k), pm = r.pm[k]; if (!o || pm == null || r.res[k] == null) continue;
    const mk = vbFair(o), ps = [pm, 1 - pm];
    for (let s = 0; s < 2; s++) {
      const p = w * ps[s] + (1 - w) * mk[s], ev = p * o[s] - 1; if (ev <= th) continue;
      const g = r.res[k] === -1 ? 0 : r.res[k] === s ? o[s] - 1 : -1; n++; won += g > 0; profit += g; sq += g * g; so += o[s];
      const b = (by[r.season] ||= { n: 0, won: 0, profit: 0 }); b.n++; b.won += g > 0; b.profit += g;
    }
  }
  const roi = n ? profit / n : null, sd = n > 1 ? Math.sqrt(Math.max(0, sq - n * roi * roi) / (n - 1)) : null, se = sd && n ? sd / Math.sqrt(n) : null;
  return { n, won, acc: n ? won / n : null, avgOdds: n ? so / n : null, profit, roi, lo: se != null ? roi - 1.96 * se : null, hi: se != null ? roi + 1.96 * se : null,
    bySeason: Object.entries(by).map(([s, x]) => ({ season: `${s - 1}/${String(s).slice(2)}`, ...x, roi: x.n ? x.profit / x.n : null })) };
}
function nbaScore(preds, k, w) { let ll = 0, n = 0; for (const r of preds) { const o = nbaOddsPair(r, k), pm = r.pm[k]; if (!o || pm == null || r.res[k] == null || r.res[k] < 0) continue;
  const mk = vbFair(o), p = [w * pm + (1 - w) * mk[0], w * (1 - pm) + (1 - w) * mk[1]]; ll -= Math.log(Math.max(1e-9, p[r.res[k]])); n++; } return { n, logloss: n ? ll / n : null }; }
const NBA_TRAIN = (s) => s <= 2022, NBA_TEST = (s) => s >= 2023; // sezony ESPN: 2022 = 2021/22
const NBA_MK = { ml: "Zwycięzca (moneyline)", sp: "Handicap (spread)", ou: "Suma punktów (over/under)" };
async function nbaBacktest() {
  const all = await nbaGames(), key = all.length + ":" + (all.at(-1)?.t || 0);
  if (NBA.bt && NBA.btKey === key) return NBA.bt;
  NBA.running ||= (async () => {
    await sleepMs(10);
    const preds = nbaPreds(all), train = preds.filter((r) => NBA_TRAIN(r.season)), test = preds.filter((r) => NBA_TEST(r.season));
    const W = [0, 0.2, 0.35, 0.5, 0.65, 0.8, 1], TH = [0.02, 0.04, 0.06, 0.1, 0.15], markets = {};
    for (const k of Object.keys(NBA_MK)) {
      const grid = []; for (const w of W.filter((x) => x > 0)) for (const th of TH) { const s = nbaSim(train, k, w, th); grid.push({ w, th, n: s.n, roi: s.roi }); }
      const ok = grid.filter((g) => g.n >= 150), pick = ok.length ? ok.reduce((a, b) => (b.roi > a.roi ? b : a)) : { w: 0.5, th: 0.04, n: 0, roi: null };
      const wBest = W.map((w) => ({ w, ...nbaScore(train, k, w) })).reduce((a, b) => (b.logloss < a.logloss ? b : a));
      markets[k] = { name: NBA_MK[k], chosen: { w: pick.w, th: pick.th, trainRoi: pick.roi, trainN: pick.n }, calibBestW: wBest.w,
        quality: { market: nbaScore(test, k, 0), model: nbaScore(test, k, 1) }, test: nbaSim(test, k, pick.w, pick.th), pureModel: (() => { const s = nbaSim(test, k, 1, pick.th); return { n: s.n, roi: s.roi, lo: s.lo, hi: s.hi }; })(),
        thresholds: TH.map((th) => { const s = nbaSim(test, k, pick.w, th); return { th, n: s.n, roi: s.roi, lo: s.lo, hi: s.hi }; }) };
    }
    const seasons = [...new Set(all.map((g) => g.season))].sort();
    const v = { built: new Date().toISOString(), games: all.length, withOdds: all.filter((g) => g.ml[0]).length, seasons: seasons.map((s) => `${s - 1}/${String(s).slice(2)}`),
      trainSeasons: "2018/19–2021/22", testSeasons: `2022/23–${seasons.length ? `${seasons.at(-1) - 1}/${String(seasons.at(-1)).slice(2)}` : ""}`, markets };
    NBA.bt = v; NBA.btKey = key; return v;
  })().finally(() => { NBA.running = null; });
  return NBA.running;
}
async function nbaRoute() {
  const all = await nbaGames();
  if (all.length < 1500) { nbaScanJob(); return { loading: true, scan: NBA.scanInfo, games: all.length }; }
  const bt = await nbaBacktest(), fit = nbaFit(all, Date.now() / 1000 + 3600), now = Date.now();
  const days = await Promise.all([0, 1, 2, 3].map((k) => jget(`${ESPN_SITE}/scoreboard?dates=${ymd(now + k * 86400000)}&limit=100`).catch(() => ({ events: [] }))));
  const seen = new Set(), up = days.flatMap((x) => x.events || []).filter((e) => !seen.has(e.id) && seen.add(e.id)).filter((e) => e.status?.type?.state === "pre"), rows = [];
  for (const e of up.slice(0, 30)) {
    const c = e.competitions?.[0], H = c?.competitors?.find((x) => x.homeAway === "home"), A = c?.competitors?.find((x) => x.homeAway === "away"); if (!H || !A || /^TBD$/i.test(H.team?.displayName || "") || /^TBD$/i.test(A.team?.displayName || "")) continue;
    const home = H.team.displayName, away = A.team.displayName, t = Date.parse(e.date) / 1000, P = fit.P(home, away), offers = []; let src = null;
    try { // Superbet: zwycięzca z dogrywką, handicap i suma punktów (różne linie)
      const ev = (await sbList()).filter((x) => x.sport === 4 && Math.abs(x.t - t) < 4 * 3600).map((x) => { const [h, a] = x.name.split("·"); return { ...x, h, a, sc: sbSim(home, h) + sbSim(away, a) }; }).sort((x, y) => y.sc - x.sc)[0];
      if (ev && ev.sc >= 1.6) {
        const odds = await sbOdds(ev.id), grp = new Map();
        for (const o of odds) {
          const mn = sbClean(o.marketName); let k = null, line = null, side = null;
          if (/^Zwycięzca \(z dogrywką\)$/.test(mn) && ["1", "2"].includes(o.name)) { k = "ml"; side = o.name === "1" ? 0 : 1; }
          else if (/^Handicap \(z dogrywką\)$/.test(mn) && o.specialBetValue) { k = "sp"; line = Number(o.specialBetValue); side = sbSim(sbClean(o.name).replace(/\s*\([-+\d.]+\)\s*$/, ""), ev.h) >= sbSim(sbClean(o.name).replace(/\s*\([-+\d.]+\)\s*$/, ""), ev.a) ? 0 : 1; }
          else if (/^Liczba punktów \(z dogrywką\)$/.test(mn) && o.specialBetValue) { k = "ou"; line = Number(o.specialBetValue); side = /powy/i.test(o.name) ? 0 : 1; }
          if (!k) continue;
          const g = k + ":" + (line ?? ""); const x = grp.get(g) || { k, line, o: [null, null] }; x.o[side] = o.price; grp.set(g, x);
        }
        const best = new Map(); // tylko główna linia (najbardziej wyrównane kursy), bo tylko takie sprawdza test wsteczny
        for (const x of grp.values()) if (x.o[0] && x.o[1]) { const b = best.get(x.k); if (!b || Math.abs(x.o[0] - x.o[1]) < Math.abs(b.o[0] - b.o[1])) best.set(x.k, x); }
        offers.push(...best.values());
        if (offers.length) src = "Superbet";
      }
    } catch {}
    if (!offers.length) { try { const o = await nbaOddsOf(e.id); if (o) { src = o.prov || "ESPN";
      if (o.ml_h && o.ml_a) offers.push({ k: "ml", line: null, o: [o.ml_h, o.ml_a] });
      if (o.spread != null) offers.push({ k: "sp", line: o.spread, o: [o.sp_h || NBA_STD, o.sp_a || NBA_STD] });
      if (o.total != null) offers.push({ k: "ou", line: o.total, o: [o.ov || NBA_STD, o.un || NBA_STD] }); } } catch {} }
    const outs = [];
    for (const x of offers) {
      const pm = nbaPm(P, x.k, x.line), mk = vbFair(x.o), cfg = bt.markets[x.k].chosen;
      [0, 1].forEach((s) => { const p = cfg.w * (s ? 1 - pm : pm) + (1 - cfg.w) * mk[s], ev = p * x.o[s] - 1;
        const label = x.k === "ml" ? `Wygra ${s ? away : home}` : x.k === "sp" ? `${s ? away : home} ${fmtHcp(s ? -x.line : x.line)}` : `${s ? "Poniżej" : "Powyżej"} ${String(x.line).replace(".", ",")} pkt`;
        outs.push({ k: x.k, label, line: x.line, odds: x.o[s], pm: s ? 1 - pm : pm, pmk: mk[s], p, ev, value: ev > cfg.th }); });
    }
    rows.push({ id: e.id, t, home, away, src, exp: { home: P.ph, away: P.pa }, value: outs.filter((x) => x.value).sort((a, b) => b.ev - a.ev),
      main: outs });
  }
  return { backtest: bt, scan: NBA.scanInfo, matches: rows };
}
const fmtHcp = (x) => (x > 0 ? "+" : "") + String(x).replace(".", ",");

let lastTick = 0, tickRunning = false, lastTickInfo = null;
async function tick(force = false) { // budzi serwis, odświeża dane meczowe i pilnuje powiadomień o meczach
  if (tickRunning) return { skipped: "trwa", last: lastTickInfo };
  if (!force && Date.now() - lastTick < 5 * 60000) return { skipped: "za wcześnie", last: lastTickInfo };
  tickRunning = true; lastTick = Date.now();
  const info = { at: new Date().toISOString(), games: 0, notified: 0 };
  try {
    await loadLearn();
    const season = await tmSeason();
    info.notified = (await watchLive(season).catch(() => 0)) || 0;
    ensureGames(season); info.games = CS().GAMES.map.size;
    for (const c of ["CL", "EL", "UCOL"]) await ALS.run(c, async () => { const s2 = await tmSeason(); await ensureGames(s2); info["games" + c] = CS().GAMES.map.size; }).catch(() => {});
    await ensureGames(season);
    for (const c of Object.keys(COMPS)) await ALS.run(c, async () => { info["tips" + c] = await syncTips(); CS().TIPSYNC = Date.now(); await reasonsJob(); await artJob(); await sbJob(); info["sb" + c] = await sbSettle().catch((e) => String(e.message || e)); info["push" + c] = await pushJob().catch((e) => String(e.message || e)); }).catch((e) => { info["tips" + c] = String(e.message || e); });
    for (const c of Object.keys(COMPS)) await ALS.run(c, async () => { if (analysisLog.filter((t) => Date.now() - t < HOUR).length < 14) await recapRoute(); }).catch(() => {});
    learnJob().catch(() => {});
    vbBacktest().catch(() => {});
    Promise.resolve(nbaScanJob()).then(() => nbaGames()).then((g) => g.length >= 1500 && nbaBacktest()).catch(() => {});
    searchIndex();
  } catch (e) { info.error = String(e.message || e); } finally { tickRunning = false; lastTickInfo = info; }
  return info;
}

// ---------- routing ----------
// Flashscore jako źródło główne; przy błędzie – stare źródło (SportAPI7).
async function withFs(fsFn, oldFn) {
  if (!isPL()) return { status: 200, data: await fsFn() };
  let fsErr;
  try { return { status: 200, data: await fsFn() }; } catch (e) { fsErr = e; }
  const r = await oldFn();
  if (r.status !== 200) return { status: r.status, data: { error: `Flashscore: ${fsErr.message} · SportAPI7: ${r.data?.error || r.status}` } };
  return r;
}
function send(res, status, obj) {
  // CORS: strona na GitHub Pages pobiera dane z tego serwera (API jest tylko do odczytu)
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(obj));
}

async function route(p, qs = new URLSearchParams()) {
  let m;
  if (p === "/api/status") {
    return { status: 200, data: { transfermarkt: { ok: Date.now() >= CS().tmFailUntil }, flashscore: { remaining: fsLeft, resetAt: fsLeft === null ? null : new Date(fsResetAt).toISOString(), limit: 30 }, seed: SEED?.savedAt || null, telegram: !!(TG_TOKEN && TG_CHAT), aiLastHour: analysisLog.filter((t) => Date.now() - t < HOUR).length, lastTick: lastTickInfo } };
  }
  if ((m = p.match(/^\/api\/table\/(home|away|form)$/))) { const s = await anySeason(); return { status: 200, data: { standings: [{ rows: splitTable(s, m[1]) }], note: seasonNote(s) } }; }
  if (p === "/api/leaders") return { status: 200, data: await leadersRoute() };
  if ((m = p.match(/^\/api\/preview\/tm-(\d+)$/))) return { status: 200, data: await previewPage(m[1]) };
  if (p === "/api/tick") return { status: 200, data: await tick() };
  if (p === "/api/telegram-test") { await tgSend("✅ Ekstraklasa: powiadomienia Telegram działają."); return { status: 200, data: { ok: true } }; }
  if ((m = p.match(/^\/api\/team\/tm-(\d+)$/))) return { status: 200, data: await teamPage(m[1]) };
  if (p === "/api/table") {
    return withFs(async () => {
      const s = await anySeason();
      return { standings: [{ rows: await seasonTable(s) }], note: seasonNote(s) };
    }, async () => {
      const s = await seasonId();
      return callApi(`/api/v1/unique-tournament/${TOURNAMENT}/season/${s}/standings/total`, 600000);
    });
  }
  if (p === "/api/rounds") {
    return withFs(async () => { const s = await anySeason(); return { ...fsRounds(s.matches), note: seasonNote(s) }; }, async () => {
      const s = await seasonId();
      return callApi(`/api/v1/unique-tournament/${TOURNAMENT}/season/${s}/rounds`, 1800000);
    });
  }
  if ((m = p.match(/^\/api\/round\/(\d{1,2})$/))) {
    return withFs(async () => {
      const s = await anySeason();
      let tipOf = () => null;
      if (s.tm) { try { const model = tipModel(s), stored = await storedTips(); tipOf = (x) => tipFor(x, model, stored); } catch {} }
      return { events: s.matches.filter((x) => roundNo(x.round) === Number(m[1])).map((x) => ({ ...fsEv(x), tip: tipOf(x) })), note: seasonNote(s) };
    }, async () => {
      const s = await seasonId();
      return callApi(`/api/v1/unique-tournament/${TOURNAMENT}/season/${s}/events/round/${m[1]}`, 300000);
    });
  }
  if (p === "/api/live") {
    if (!isPL()) { const s = await tmSeason(); return { status: 200, data: { source: "transfermarkt", events: s.matches.filter((x) => x.status === "inprogress").map(fsEv), note: seasonNote(s) } }; }
    try {
      const s = await anySeason();
      const events = s.tm ? s.matches.filter((m) => m.status === "inprogress").map(fsEv) : await fsLive(s);
      if (s.tm) watchLive(s).catch(() => {});
      return { status: 200, data: { source: s.tm ? "transfermarkt" : "flashscore", events, note: seasonNote(s) } };
    } catch {}
    let r;
    try { r = await callApi(`/api/v1/sport/football/events/live`, 90000); } catch (e) { r = { status: 502, data: { error: String(e.message || e) } }; }
    if (r.status === 200) {
      return { status: 200, data: { source: "sportapi7", events: (r.data?.events || []).filter((e) => e.tournament?.uniqueTournament?.id === TOURNAMENT) } };
    }
    if (AF_KEY) {
      try { return { status: 200, data: { source: "api-football", events: afLeague(await afCall("/fixtures?live=all", 60000)) } }; } catch {}
    }
    return r;
  }
  if ((m = p.match(/^\/api\/day\/(\d{4}-\d{2}-\d{2})$/))) { // tylko API-Football (wczoraj–dziś–jutro)
    if (!isPL()) throw new HttpErr(503, "Transfermarkt chwilowo niedostępny");
    const list = await afCall(`/fixtures?date=${m[1]}&timezone=Europe/Warsaw`, 120000);
    return { status: 200, data: { source: "api-football", events: afLeague(list) } };
  }
  if ((m = p.match(/^\/api\/event\/(fs-[A-Za-z0-9]+|tm-\d+|af-\d+|\d+)(?:\/(stats|lineups|incidents))?$/))) {
    if (m[1].startsWith("fs-")) return { status: 200, data: await fsEventRoute(m[1].slice(3), m[2]) };
    if (m[1].startsWith("tm-")) return { status: 200, data: await tmEventRoute(m[1].slice(3), m[2]) };
    if (m[1].startsWith("af-")) return { status: 200, data: await afEventRoute(m[1].slice(3), m[2]) };
    const sub = { stats: "/statistics", lineups: "/lineups", incidents: "/incidents" }[m[2]] || "";
    return callApi(`/api/v1/event/${m[1]}${sub}`, m[2] ? 3600000 : 120000);
  }
  if ((m = p.match(/^\/api\/heatmap\/(\d+)\/(\d+)$/))) {
    return callApi(`/api/v1/event/${m[1]}/player/${m[2]}/heatmap`, 3600000);
  }
  if ((m = p.match(/^\/api\/profile-ai\/tm-(\d+)$/))) return { status: 200, data: await profileAi(m[1]) };
  if (p === "/api/crests") { // herby klubów: nazwa -> adres obrazka (Transfermarkt)
    const s = await tmSeason(), out = {};
    for (const m of s.matches) for (const t of [m.home_team, m.away_team]) if (t.crest) out[t.name] = t.crest;
    return { status: 200, data: out };
  }
  if (p === "/api/profiles") return { status: 200, data: await profilesRoute() };
  if ((m = p.match(/^\/api\/recap(?:\/(\d+))?$/))) return { status: 200, data: await recapRoute(m[1] ? +m[1] : undefined) };
  if ((m = p.match(/^\/api\/live-analysis\/tm-(\d+)$/))) return { status: 200, data: await liveRoute(m[1]) };
  if (p === "/api/learn" && qs.get("exp") === "1") return { status: 200, data: await learnExperiment() };
  if (p === "/api/learn") { await loadLearn(); if (qs.get("run") === "1") learnJob(true).catch(() => {}); return { status: 200, data: learnState() }; }
  if ((m = p.match(/^\/api\/markets\/tm-(\d+)$/))) return { status: 200, data: await marketsRoute(m[1]) };
  if ((m = p.match(/^\/api\/sb\/tm-(\d+)$/))) return { status: 200, data: await sbRoute(m[1]) };
  if (p === "/api/nba") return { status: 200, data: await nbaRoute() };
  if (p === "/api/nba/scan") { nbaScanJob(Number(qs.get("n")) || 700); return { status: 200, data: { started: true, info: NBA.scanInfo } }; }
  if (p === "/api/value") return { status: 200, data: await valueRoute() };
  if (p === "/api/tips") return { status: 200, data: await tipsRoute() };
  if (p === "/api/articles") return { status: 200, data: await articlesRoute(qs.get("id")) };
  if (p === "/api/forecasts") return { status: 200, data: await forecastsRoute() };
  if ((m = p.match(/^\/api\/tip\/tm-(\d+)$/))) return { status: 200, data: await tipRoute(m[1]) };
  if (p === "/api/search") return { status: 200, data: searchRoute(qs.get("q") || "") };
  if (p === "/api/game") return { status: 200, data: await gameRoute() };
  if (p === "/api/values") return { status: 200, data: await valuesRoute() };
  if ((m = p.match(/^\/api\/player-ai\/(\d+)$/))) return { status: 200, data: await playerAi(m[1]) };
  return { status: 404, data: { error: "Nieznany endpoint" } };
}

const STATIC = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/manifest.webmanifest": { file: "manifest.webmanifest", type: "application/manifest+json" },
  "/sw.js": { file: "sw.js", type: "text/javascript; charset=utf-8" },
  "/icon.svg": { file: "icon.svg", type: "image/svg+xml" },
  "/icon-192.png": { file: "icon-192.png", type: "image/png" },
  "/icon-512.png": { file: "icon-512.png", type: "image/png" },
};
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host}`), p = u.pathname;
  const c = COMPS[u.searchParams.get("c")] ? u.searchParams.get("c") : "PL1";

  if (p.startsWith("/api/push/")) {
    res.setHeader("Access-Control-Allow-Origin", "*"); res.setHeader("Access-Control-Allow-Headers", "Content-Type"); res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
    try {
      let raw = ""; if (req.method === "POST") for await (const ch of req) { raw += ch; if (raw.length > 20000) throw new HttpErr(413, "Za duże żądanie"); }
      return send(res, 200, await ALS.run(c, () => pushRoute(p, raw ? JSON.parse(raw) : null)));
    } catch (e) { return send(res, e.status || 400, { error: String(e.message || e) }); }
  }
  if (p.startsWith("/api/")) {
    try {
      const r = await ALS.run(c, () => route(p, u.searchParams));
      return send(res, r.status, r.data);
    } catch (e) {
      return send(res, e.status || 502, { error: String(e.message || e) });
    }
  }

  const f = STATIC[p] || STATIC["/"];
  fs.readFile(path.join(__dirname, f.file), (err, buf) => {
    if (err) { res.writeHead(500); return res.end("Brak pliku " + f.file); }
    res.writeHead(200, { "Content-Type": f.type, "Cache-Control": f.file === "index.html" || f.file === "sw.js" ? "no-cache" : "public, max-age=86400" });
    res.end(buf);
  });
});

server.listen(PORT, "0.0.0.0", () => console.log(`Ekstraklasa działa na http://0.0.0.0:${PORT}`));
// pętla w procesie (gdy serwis nie śpi); gdy śpi – budzi go zewnętrzny ping /api/tick
setInterval(() => { tick().catch(() => {}); }, 10 * 60000).unref();
setTimeout(() => { tick().catch(() => {}); }, 20000).unref();
