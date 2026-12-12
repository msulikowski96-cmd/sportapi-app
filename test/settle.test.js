// Testy rozliczania typów i zdarzeń bukmacherskich oraz tabel ligowych. Uruchom: npm test
process.env.DATABASE_URL = ""; // atrapa bazy w pamięci
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../server.js");

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);
const now = () => Math.floor(Date.now() / 1000);
const H = 3600, D = 86400;
const tm = (id, name) => ({ team_id: String(id), name, mv18: null });
const mt = (id, h, a, hs, as, status, ts, round = 1) => ({ src: "tm", match_id: id, round: `Kolejka ${round}`, timestamp: ts, home_team: h, away_team: a, status, home: hs, away: as });
const [A, B, C, D4] = [tm(1, "Alfa"), tm(2, "Beta"), tm(3, "Gamma"), tm(4, "Delta")];

// każdy test dostaje własne „rozgrywki”, więc stan w pamięci (typy, sezon) się nie miesza
const COMPS = ["CL", "EL", "UCOL"]; let nextComp = 0;
async function inComp(fn) { return S.ALS.run(COMPS[nextComp++ % COMPS.length] + "", fn); }
function seed(matches) { const c = S.CS(); c.tmMem = { tm: true, comp: "x", matches, stale: false, at: Date.now() }; c.tmFailUntil = Date.now() + 1e9; c.TIPS_AT = 0; }
const tips = (c) => S.memSql("SELECT * FROM ai_tips WHERE comp = $1", [c]);
const insertTip = (c, id, ko, o = {}) => S.memSql("INSERT INTO ai_tips (comp, match_id, round, kickoff, home, away, home_id, away_id, p_home, p_draw, p_away, pick, xg_home, xg_away, score_h, score_a) VALUES ($1)",
  [c, String(id), 1, ko, "Alfa", "Beta", "1", "2", o.p1 ?? 0.5, o.px ?? 0.3, o.p2 ?? 0.2, o.pick ?? "1", 1.4, 0.9, o.sh ?? 2, o.sa ?? 1]);

// ---------- sbWon: rozstrzyganie zdarzeń z oferty bukmachera ----------
test("sbWon: 1X2 i podwójna szansa", () => {
  const r = (h, a) => ({ h, a });
  assert.equal(S.sbWon({ t: "1x2", o: "1" }, r(2, 1)), true);
  assert.equal(S.sbWon({ t: "1x2", o: "1" }, r(1, 1)), false);
  assert.equal(S.sbWon({ t: "1x2", o: "X" }, r(0, 0)), true);
  assert.equal(S.sbWon({ t: "1x2", o: "2" }, r(0, 3)), true);
  assert.equal(S.sbWon({ t: "dc", o: "1X" }, r(1, 1)), true);
  assert.equal(S.sbWon({ t: "dc", o: "1X" }, r(0, 1)), false);
  assert.equal(S.sbWon({ t: "dc", o: "X2" }, r(0, 1)), true);
  assert.equal(S.sbWon({ t: "dc", o: "X2" }, r(2, 1)), false);
  assert.equal(S.sbWon({ t: "dc", o: "12" }, r(2, 2)), false); // remis przegrywa „12”
  assert.equal(S.sbWon({ t: "dc", o: "12" }, r(2, 1)), true);
  assert.equal(S.sbWon({ t: "dc", o: "12" }, r(0, 1)), true);
});

test("sbWon: gole łącznie i drużynowe (powyżej / poniżej linii)", () => {
  assert.equal(S.sbWon({ t: "g", line: 2.5, over: true }, { h: 2, a: 1 }), true);
  assert.equal(S.sbWon({ t: "g", line: 2.5, over: true }, { h: 1, a: 1 }), false);
  assert.equal(S.sbWon({ t: "g", line: 2.5, over: false }, { h: 1, a: 1 }), true);
  assert.equal(S.sbWon({ t: "g", line: 2.5, over: false }, { h: 3, a: 0 }), false);
  assert.equal(S.sbWon({ t: "tg", side: "h", line: 1.5, over: true }, { h: 2, a: 0 }), true);
  assert.equal(S.sbWon({ t: "tg", side: "a", line: 1.5, over: true }, { h: 2, a: 0 }), false);
  assert.equal(S.sbWon({ t: "tg", side: "a", line: 0.5, over: false }, { h: 2, a: 0 }), true);
});

test("sbWon: linia całkowita trafiona dokładnie to zwrot stawki, nie przegrana ani wygrana", () => {
  assert.equal(S.sbWon({ t: "g", line: 2, over: true }, { h: 1, a: 1 }), "void");
  assert.equal(S.sbWon({ t: "g", line: 2, over: false }, { h: 1, a: 1 }), "void");
  assert.equal(S.sbWon({ t: "g", line: 2, over: true }, { h: 2, a: 1 }), true);
  assert.equal(S.sbWon({ t: "g", line: 2, over: false }, { h: 0, a: 1 }), true);
  assert.equal(S.sbWon({ t: "tg", side: "h", line: 1, over: true }, { h: 1, a: 3 }), "void");
  assert.equal(S.sbWon({ t: "co", line: 10, over: false }, { h: 0, a: 0, co: 10 }), "void");
  assert.equal(S.sbWon({ t: "cd", line: 4, over: true }, { h: 0, a: 0, cd: 4 }), "void");
});

test("sbWon: obie strzelą i strzeli gola", () => {
  assert.equal(S.sbWon({ t: "btts", yes: true }, { h: 1, a: 1 }), true);
  assert.equal(S.sbWon({ t: "btts", yes: true }, { h: 2, a: 0 }), false);
  assert.equal(S.sbWon({ t: "btts", yes: false }, { h: 2, a: 0 }), true);
  assert.equal(S.sbWon({ t: "btts", yes: false }, { h: 0, a: 0 }), true);
  assert.equal(S.sbWon({ t: "ts", side: "h", yes: true }, { h: 0, a: 2 }), false);
  assert.equal(S.sbWon({ t: "ts", side: "a", yes: true }, { h: 0, a: 2 }), true);
  assert.equal(S.sbWon({ t: "ts", side: "h", yes: false }, { h: 0, a: 2 }), true);
});

test("sbWon: rożne i kartki – brak statystyk to null (czekamy), nieznany rodzaj to null", () => {
  assert.equal(S.sbWon({ t: "co", line: 9.5, over: true }, { h: 1, a: 0, co: 11 }), true);
  assert.equal(S.sbWon({ t: "co", line: 9.5, over: true }, { h: 1, a: 0, co: 9 }), false);
  assert.equal(S.sbWon({ t: "co", line: 9.5, over: false }, { h: 1, a: 0, co: 9 }), true);
  assert.equal(S.sbWon({ t: "co", line: 9.5, over: true }, { h: 1, a: 0, co: null }), null);
  assert.equal(S.sbWon({ t: "cd", line: 4.5, over: true }, { h: 1, a: 0, cd: 6 }), true);
  assert.equal(S.sbWon({ t: "cd", line: 4.5, over: true }, { h: 1, a: 0 }), null);
  assert.equal(S.sbWon({ t: "nieznany" }, { h: 1, a: 0 }), null);
});

// ---------- syncTips: zapis i rozliczanie typów AI ----------
test("syncTips: zapisuje typy tylko dla meczów od godziny do 7 dni naprzód", () => inComp(async () => {
  const t = now();
  seed([
    mt(10, A, B, null, null, "notstarted", t + 3 * D),       // zapisany
    mt(11, B, C, null, null, "notstarted", t + 30 * 60),    // za blisko startu (zamrożony)
    mt(12, C, A, null, null, "notstarted", t + 20 * D),     // za daleko
    mt(13, A, C, 2, 0, "finished", t - 3 * D),              // już rozegrany
  ]);
  const r = await S.syncTips(), rows = tips(S.ALS.getStore());
  assert.deepEqual({ saved: r.saved, settled: r.settled }, { saved: 1, settled: 0 });
  assert.deepEqual(rows.map((x) => x.match_id), ["10"]);
  const x = rows[0]; near(x.p_home + x.p_draw + x.p_away, 1, 1e-9);
  assert.ok(["1", "X", "2"].includes(x.pick)); assert.equal(x.home, "Alfa"); assert.equal(x.settled_at, null);
}));

test("syncTips: rozlicza zakończony mecz – trafiony typ, dokładny wynik i wynik Briera", () => inComp(async () => {
  const c = S.ALS.getStore(), t = now();
  insertTip(c, 20, t - 2 * H, { p1: 0.5, px: 0.3, p2: 0.2, pick: "1", sh: 2, sa: 1 });
  seed([mt(20, A, B, 2, 1, "finished", t - 2 * H)]);
  assert.equal((await S.syncTips()).settled, 1);
  const x = tips(c)[0];
  assert.equal(x.res_h, 2); assert.equal(x.res_a, 1); assert.equal(x.correct, true); assert.equal(x.exact, true); assert.ok(x.settled_at);
  near(x.brier, (0.5 - 1) ** 2 + 0.3 ** 2 + 0.2 ** 2); // = 0.38
}));

test("syncTips: rozliczenie – pudło, remis, zły wynik dokładny i Brier dla remisu", () => inComp(async () => {
  const c = S.ALS.getStore(), t = now();
  insertTip(c, 30, t - 5 * H, { p1: 0.6, px: 0.25, p2: 0.15, pick: "1", sh: 1, sa: 0 }); // wynik 1:1 → pudło
  insertTip(c, 31, t - 5 * H, { p1: 0.3, px: 0.4, p2: 0.3, pick: "X", sh: 1, sa: 1 });   // wynik 0:0 → trafiony typ, zły wynik dokładny
  insertTip(c, 32, t - 5 * H, { p1: 0.2, px: 0.2, p2: 0.6, pick: "2", sh: 0, sa: 2 });   // wynik 0:2 → trafiony wszystko
  seed([mt(30, A, B, 1, 1, "finished", t - 5 * H), mt(31, B, C, 0, 0, "finished", t - 5 * H), mt(32, C, A, 0, 2, "finished", t - 5 * H)]);
  assert.equal((await S.syncTips()).settled, 3);
  const by = Object.fromEntries(tips(c).map((x) => [x.match_id, x]));
  assert.deepEqual([by[30].correct, by[30].exact], [false, false]);
  assert.deepEqual([by[31].correct, by[31].exact], [true, false]);
  assert.deepEqual([by[32].correct, by[32].exact], [true, true]);
  near(by[30].brier, 0.6 ** 2 + (0.25 - 1) ** 2 + 0.15 ** 2); // wynik remisowy: kara za typ „1”
  near(by[31].brier, 0.3 ** 2 + (0.4 - 1) ** 2 + 0.3 ** 2);
  near(by[32].brier, 0.2 ** 2 + 0.2 ** 2 + (0.6 - 1) ** 2);
}));

test("syncTips: nierozegrany lub trwający mecz nie jest rozliczany, a ponowne uruchomienie niczego nie dubluje", () => inComp(async () => {
  const c = S.ALS.getStore(), t = now();
  insertTip(c, 40, t - 1 * H, { pick: "1" }); insertTip(c, 41, t - 1 * H, { pick: "1" }); insertTip(c, 42, t - 4 * H, { pick: "1", sh: 1, sa: 0 });
  seed([mt(40, A, B, 1, 0, "inprogress", t - 1 * H), mt(41, B, C, null, null, "postponed", t - 1 * H), mt(42, C, A, 1, 0, "finished", t - 4 * H)]);
  assert.equal((await S.syncTips()).settled, 1);
  const by = () => Object.fromEntries(tips(c).map((x) => [x.match_id, x]));
  assert.equal(by()[40].settled_at, null); assert.equal(by()[41].settled_at, null); assert.ok(by()[42].settled_at);
  const first = by()[42].settled_at;
  assert.equal((await S.syncTips()).settled, 0);
  assert.equal(by()[42].settled_at, first, "rozliczony typ zostaje nietknięty");
  // mecz 40 się kończy → rozliczenie przy następnym uruchomieniu
  seed([mt(40, A, B, 3, 1, "finished", t - 1 * H), mt(42, C, A, 1, 0, "finished", t - 4 * H)]);
  assert.equal((await S.syncTips()).settled, 1);
  assert.equal(by()[40].correct, true); assert.equal(by()[40].res_h, 3);
}));

test("syncTips: typ zamrożony godzinę przed meczem nie zmienia się po ponownej synchronizacji", () => inComp(async () => {
  const c = S.ALS.getStore(), t = now();
  insertTip(c, 50, t + 30 * 60, { pick: "X", p1: 0.3, px: 0.4, p2: 0.3, sh: 1, sa: 1 }); // start za 30 min – zamrożony
  insertTip(c, 51, t + 3 * H, { pick: "X", p1: 0.3, px: 0.4, p2: 0.3, sh: 1, sa: 1 });    // jeszcze nie zamrożony
  seed([mt(50, A, B, null, null, "notstarted", t + 2 * H), mt(51, A, B, null, null, "notstarted", t + 3 * H)]);
  await S.syncTips();
  const by = Object.fromEntries(tips(c).map((x) => [x.match_id, x]));
  assert.equal(by[50].pick, "X"); assert.equal(by[50].p_draw, 0.4);
  assert.notEqual(by[51].p_draw, 0.4, "typ przed zamrożeniem jest odświeżany modelem");
}));

// ---------- sbSettle / sbStats: rozliczanie zdarzeń Superbet ----------
const gameStats = (hc, ac, hy, ay, hr = 0, ar = 0) => ({ home: { st: { setPieceStatistics: { cornersTaken: hc }, gameStatistics: { yellowCards: hy, redCards: hr } } },
  away: { st: { setPieceStatistics: { cornersTaken: ac }, gameStatistics: { yellowCards: ay, redCards: ar } } } });
const sbPick = (k, odds) => JSON.stringify({ pick: { label: "x", odds, k } });
function settledTip(c, id, ko, rh, ra, pickJson) {
  insertTip(c, id, ko);
  S.memSql("UPDATE ai_tips SET res_h = $3, res_a = $4, correct = $5, exact = $6, brier = $7, settled_at = now() WHERE comp = $1 AND match_id = $2", [c, String(id), rh, ra, true, false, 0.2]);
  if (pickJson) S.memSql("UPDATE ai_tips SET sb_pick = $3, sb_at = now() WHERE comp = $1 AND match_id = $2", [c, String(id), pickJson]);
}

test("sbSettle: rozlicza gole i statystyki, zwrot stawki nie liczy się do bilansu", () => inComp(async () => {
  const c = S.ALS.getStore(), old = now() - 10 * D;
  settledTip(c, 60, old, 2, 1, sbPick({ t: "1x2", o: "1" }, 1.8));                       // wygrany: +0.8
  settledTip(c, 61, old, 1, 1, sbPick({ t: "g", line: 2.5, over: true }, 2.0));         // przegrany: −1
  settledTip(c, 62, old, 1, 1, sbPick({ t: "g", line: 2, over: true }, 1.9));           // zwrot stawki: poza bilansem
  settledTip(c, 63, old, 0, 0, sbPick({ t: "co", line: 9.5, over: true }, 1.7));        // rożne 12 → wygrany: +0.7
  settledTip(c, 64, old, 0, 0, sbPick({ t: "cd", line: 4.5, over: true }, 2.1));        // kartki 3 + 1 + czerwona = 5 → wygrany: +1.1
  S.CS().GAMES.map.set("63", gameStats(7, 5, 1, 1)); S.CS().GAMES.map.set("64", gameStats(3, 3, 2, 1, 1, 1));
  settledTip(c, 65, old, 1, 0, JSON.stringify({ none: true }));                          // brak zdarzenia: tylko zamknięte
  assert.equal(await S.sbSettle(), 5);
  const by = Object.fromEntries(tips(c).map((x) => [x.match_id, x]));
  assert.deepEqual([60, 61, 62, 63, 64].map((i) => by[i].sb_won), [true, false, null, true, true]);
  assert.ok([60, 61, 62, 63, 64, 65].every((i) => by[i].sb_done === true));
  const st = await S.sbStats();
  assert.equal(st.n, 4); assert.equal(st.won, 3); near(st.acc, 0.75);
  near(st.balance, 0.8 - 1 + 0.7 + 1.1, 1e-9);
  near(st.avgOdds, (1.8 + 2.0 + 1.7 + 2.1) / 4, 1e-9);
  assert.equal(await S.sbSettle(), 0, "rozliczone zdarzenia nie wracają");
}));

test("sbSettle: brak statystyk meczu – czeka do 4 dni, potem zamyka bez rozstrzygnięcia", () => inComp(async () => {
  const c = S.ALS.getStore();
  settledTip(c, 70, now() - 1 * D, 0, 0, sbPick({ t: "co", line: 9.5, over: true }, 1.8));  // świeży, bez statystyk
  settledTip(c, 71, now() - 6 * D, 0, 0, sbPick({ t: "co", line: 9.5, over: true }, 1.8));  // stary, bez statystyk
  assert.equal(await S.sbSettle(), 1);
  const by = Object.fromEntries(tips(c).map((x) => [x.match_id, x]));
  assert.equal(by[70].sb_done, false); assert.equal(by[70].sb_won, null);
  assert.equal(by[71].sb_done, true); assert.equal(by[71].sb_won, null);
  assert.equal((await S.sbStats()).n, 0, "bez rozstrzygnięcia nie wchodzi do statystyki");
  S.CS().GAMES.map.set("70", gameStats(6, 5, 2, 2)); // statystyki się pojawiły
  assert.equal(await S.sbSettle(), 1);
  assert.equal(tips(c).find((x) => x.match_id === "70").sb_won, true);
}));

test("sbSettle: typ nierozliczony (mecz jeszcze się nie odbył) nie jest ruszany", () => inComp(async () => {
  const c = S.ALS.getStore();
  insertTip(c, 80, now() + 2 * D); S.memSql("UPDATE ai_tips SET sb_pick = $3, sb_at = now() WHERE comp = $1 AND match_id = $2", [c, "80", sbPick({ t: "1x2", o: "1" }, 1.5)]);
  assert.equal(await S.sbSettle(), 0);
  assert.equal(tips(c)[0].sb_done, false);
}));

// ---------- tabela ligowa ----------
const FIN = "finished";
const m2 = (id, h, a, hs, as, status = FIN, round = 1, ts = 1_700_000_000 + id * 100) => mt(id, h, a, hs, as, status, ts, round);
const row = (rows, name) => rows.find((r) => r.team.name === name);

test("tableFrom: punktacja 3-1-0, bilans bramek i liczniki zgadzają się z ręcznym rachunkiem", () => {
  const rows = S.tableFrom([m2(1, A, B, 3, 1), m2(2, C, A, 0, 0), m2(3, B, C, 2, 2), m2(4, A, D4, 1, 2), m2(5, D4, B, 0, 4)]);
  const a = row(rows, "Alfa"), b = row(rows, "Beta"), c = row(rows, "Gamma"), d = row(rows, "Delta");
  assert.deepEqual([a.matches, a.wins, a.draws, a.losses, a.scoresFor, a.scoresAgainst, a.points], [3, 1, 1, 1, 4, 3, 4]);
  assert.deepEqual([b.matches, b.wins, b.draws, b.losses, b.scoresFor, b.scoresAgainst, b.points], [3, 1, 1, 1, 7, 5, 4]);
  assert.deepEqual([c.matches, c.draws, c.points], [2, 2, 2]);
  assert.deepEqual([d.matches, d.wins, d.losses, d.points], [2, 1, 1, 3]);
  assert.deepEqual(rows.map((r) => r.team.name), ["Beta", "Alfa", "Delta", "Gamma"], "Beta i Alfa po 4 pkt: lepszy bilans ma Beta (+2 wobec +1)");
  assert.deepEqual(rows.map((r) => r.position), [1, 2, 3, 4]);
});

test("tableFrom: niezmienniki – suma bramek zdobytych = straconych, suma punktów zależy od liczby remisów", () => {
  const ms = [m2(1, A, B, 3, 1), m2(2, C, A, 0, 0), m2(3, B, C, 2, 2), m2(4, A, D4, 1, 2), m2(5, D4, B, 0, 4), m2(6, C, D4, 1, 0)];
  const rows = S.tableFrom(ms), tot = (k) => rows.reduce((s, r) => s + r[k], 0);
  assert.equal(tot("scoresFor"), tot("scoresAgainst"));
  assert.equal(tot("matches"), 2 * ms.length);
  const draws = ms.filter((x) => x.home === x.away).length;
  assert.equal(tot("points"), 3 * (ms.length - draws) + 2 * draws);
  assert.equal(tot("wins"), tot("losses"));
  assert.ok(rows.every((r) => r.wins + r.draws + r.losses === r.matches && r.points === 3 * r.wins + r.draws));
});

test("tableFrom: kolejność przy równych punktach – bilans, potem bramki zdobyte, potem nazwa (po polsku)", () => {
  // Beta i Gamma: 3 pkt, bilans +1 i +1; Beta strzeliła więcej
  let rows = S.tableFrom([m2(1, B, A, 3, 2), m2(2, C, D4, 1, 0)]);
  assert.deepEqual(rows.slice(0, 2).map((r) => r.team.name), ["Beta", "Gamma"]);
  // identyczne we wszystkim: decyduje nazwa; „Łódź” po „Zeta”? w polskim alfabecie Ł jest między L a M
  const Z = tm(9, "Zeta"), L = tm(8, "Łódź"), M = tm(7, "Motor");
  rows = S.tableFrom([m2(1, Z, A, 1, 0), m2(2, L, B, 1, 0), m2(3, M, C, 1, 0)]);
  assert.deepEqual(rows.slice(0, 3).map((r) => r.team.name), ["Łódź", "Motor", "Zeta"]);
});

test("tableFrom: ignoruje mecze niezakończone, przełożone i bez wyniku, ale drużyny trafiają do tabeli", () => {
  const rows = S.tableFrom([m2(1, A, B, 1, 0, "inprogress"), m2(2, B, C, 2, 2, "postponed"), m2(3, C, D4, null, null, "notstarted"), m2(4, D4, A, null, null, FIN)]);
  assert.equal(rows.length, 4);
  assert.ok(rows.every((r) => r.matches === 0 && r.points === 0));
  assert.deepEqual(rows.map((r) => r.team.name), ["Alfa", "Beta", "Delta", "Gamma"]);
});

test("tableFrom: wynik 0:0 liczy się jako remis (0 to nie brak wyniku)", () => {
  const rows = S.tableFrom([m2(1, A, B, 0, 0)]);
  assert.deepEqual([row(rows, "Alfa").draws, row(rows, "Alfa").points, row(rows, "Beta").matches], [1, 1, 1]);
});

test("tableFrom: kolejność wejściowych meczów nie wpływa na wynik; prefiks id i pusta lista", () => {
  const ms = [m2(1, A, B, 1, 0), m2(2, C, D4, 1, 0), m2(3, B, C, 0, 0), m2(4, D4, A, 2, 2)];
  assert.deepEqual(S.tableFrom([...ms].reverse()), S.tableFrom(ms));
  assert.ok(S.tableFrom(ms).every((r) => r.team.id.startsWith("tm-")));
  assert.ok(S.tableFrom([{ ...ms[0], src: "fs" }]).every((r) => r.team.id.startsWith("fs-")));
  assert.deepEqual(S.tableFrom([]), []);
});

// ---------- tabele cząstkowe i kolejki ----------
test("splitTable: dom i wyjazd liczą tylko swoje mecze, a razem dają tabelę pełną", () => {
  const ms = [m2(1, A, B, 3, 1), m2(2, C, A, 0, 0), m2(3, B, C, 2, 2), m2(4, A, D4, 1, 2), m2(5, D4, B, 0, 4)], season = { tm: true, matches: ms };
  const home = S.splitTable(season, "home"), away = S.splitTable(season, "away"), full = S.tableFrom(ms);
  assert.deepEqual([row(home, "Alfa").matches, row(home, "Alfa").points, row(home, "Alfa").scoresFor], [2, 3, 4]);
  assert.deepEqual([row(away, "Alfa").matches, row(away, "Alfa").points], [1, 1]);
  assert.equal(row(home, "Gamma").matches, 1); assert.equal(row(away, "Delta").matches, 1);
  for (const f of full) { const h = row(home, f.team.name), a = row(away, f.team.name);
    assert.equal(h.matches + a.matches, f.matches); assert.equal(h.points + a.points, f.points);
    assert.equal(h.scoresFor + a.scoresFor, f.scoresFor); assert.equal(h.scoresAgainst + a.scoresAgainst, f.scoresAgainst); }
  assert.ok(home.every((r) => r.team.id.startsWith("tm-")));
});

test("splitTable (forma): tylko ostatnie 5 meczów każdej drużyny, od najnowszych", () => {
  const ms = []; // Alfa wygrywa pierwsze 3 mecze, potem przegrywa 5 – w formie same porażki
  for (let i = 1; i <= 3; i++) ms.push(m2(i, A, B, 2, 0, FIN, i, 1_700_000_000 + i * D));
  for (let i = 4; i <= 8; i++) ms.push(m2(i, A, C, 0, 1, FIN, i, 1_700_000_000 + i * D));
  const form = S.splitTable({ tm: true, matches: ms }, "form");
  assert.deepEqual([row(form, "Alfa").matches, row(form, "Alfa").points, row(form, "Alfa").losses], [5, 0, 5]);
  assert.equal(row(form, "Beta").matches, 3); assert.equal(row(form, "Gamma").matches, 5);
  assert.equal(row(form, "Gamma").points, 15);
  assert.equal(form[0].team.name, "Gamma");
});

test("standingsUpTo: tylko mecze do wskazanej kolejki włącznie, miejsca rosnąco", () => {
  const ms = [m2(1, A, B, 2, 0, FIN, 1), m2(2, C, D4, 1, 1, FIN, 1), m2(3, B, C, 3, 0, FIN, 2), m2(4, D4, A, 0, 1, FIN, 2), m2(5, A, C, 5, 0, FIN, 3)];
  const r1 = S.standingsUpTo({ matches: ms }, 1);
  assert.deepEqual(r1.map((e) => [e.name, e.p, e.pos]), [["Alfa", 3, 1], ["Delta", 1, 2], ["Gamma", 1, 3], ["Beta", 0, 4]]);
  assert.equal(S.standingsUpTo({ matches: ms }, 0).length, 0);
  const r2 = S.standingsUpTo({ matches: ms }, 2);
  assert.equal(r2[0].name, "Alfa"); assert.equal(r2[0].p, 6); assert.equal(r2[0].gd, 3);
  assert.equal(S.standingsUpTo({ matches: ms }, 999).find((e) => e.name === "Alfa").gf, 8);
});

test("standingsUpTo: pomija mecze niezakończone i bez numeru kolejki", () => {
  const ms = [m2(1, A, B, 2, 0, FIN, 1), m2(2, C, D4, null, null, "notstarted", 1), { ...m2(3, B, C, 9, 0, FIN, 1), round: "Faza pucharowa" }, m2(4, A, C, 1, 0, "inprogress", 2)];
  const r = S.standingsUpTo({ matches: ms }, 99);
  assert.deepEqual(r.map((e) => e.name), ["Alfa", "Beta"]);
  assert.equal(r[0].p, 3);
});

test("standingsUpTo: zgodna z tableFrom, także przy remisach (kolejność nie zależy od kolejności meczów)", () => {
  // Alfa i Beta mają identyczne punkty, bilans i bramki – decyduje nazwa, jak w tabeli głównej
  const ms = [m2(1, B, C, 1, 0, FIN, 1), m2(2, A, D4, 1, 0, FIN, 1), m2(3, A, B, 0, 0, FIN, 2), m2(4, C, D4, 2, 2, FIN, 2)];
  const names = (x) => x.map((e) => e.name || e.team.name);
  const exp = names(S.tableFrom(ms));
  assert.deepEqual(names(S.standingsUpTo({ matches: ms }, 99)), exp);
  assert.deepEqual(names(S.standingsUpTo({ matches: [...ms].reverse() }, 99)), exp);
  assert.deepEqual(names(S.standingsUpTo({ matches: ms }, 99)).slice(0, 2), ["Alfa", "Beta"]);
});

test("recOf / fsFormOf / fsStats: bilans drużyny, forma i statystyki meczów", () => {
  const ms = [m2(5, A, B, 2, 0), m2(4, C, A, 1, 1), m2(3, A, D4, 0, 3), m2(2, B, A, 2, 1)]; // od najnowszego
  const rec = S.recOf(ms, "1");
  assert.deepEqual([rec.mecze, rec.zwyciestwa, rec.remisy, rec.porazki, rec.bramki, rec.punkty], [4, 1, 1, 2, "4:6", 4]);
  const home = S.recOf(ms, "1", true), away = S.recOf(ms, "1", false);
  assert.deepEqual([home.mecze, home.bramki, home.punkty], [2, "2:3", 3]);
  assert.deepEqual([away.mecze, away.bramki, away.punkty], [2, "2:3", 1]);
  const form = S.fsFormOf(ms, "1", 3);
  assert.deepEqual(form.map((f) => [f.res, f.home, f.gf, f.ga, f.opponent]), [["Z", true, 2, 0, "Beta"], ["R", false, 1, 1, "Gamma"], ["P", true, 0, 3, "Delta"]]);
  const st = S.fsStats(ms, "1");
  assert.equal(st.mecze, 4); assert.equal(st.czyste_konta, 1); assert.equal(st.mecze_z_golami_obu_druzyn, 2); assert.equal(st.mecze_powyzej_2_5_gola, 2);
  near(st.srednia_goli_zdobytych, 1); near(st.srednia_goli_straconych, 1.5);
  assert.deepEqual(S.fsStats([], "1").srednia_goli_zdobytych, 0);
});
