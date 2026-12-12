// Testy czystych funkcji z server.js (bez sieci). Uruchom: npm test
process.env.DATABASE_URL = ""; // atrapa bazy w pamięci
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../server.js");

const team = (id, name) => ({ team_id: id, name });
const match = (id, h, a, hs, as, status = "finished", round = "Kolejka 1", timestamp = 1_700_000_000) =>
  ({ match_id: id, home_team: h, away_team: a, home: hs, away: as, status, round, timestamp });
const A = team("1", "Alfa"), B = team("2", "Beta"), C = team("3", "Gamma");

test("roundNo wyciąga numer kolejki", () => {
  assert.equal(S.roundNo("Kolejka 14"), 14);
  assert.equal(S.roundNo("Round 3"), 3);
  assert.equal(S.roundNo(""), null);
  assert.equal(S.roundNo(null), null);
});

test("tableFrom: punkty, bramki i kolejność", () => {
  const rows = S.tableFrom([
    match("m1", A, B, 2, 0),
    match("m2", B, C, 1, 1),
    match("m3", C, A, 0, 3),
    match("m4", A, C, null, null, "notstarted"),
  ]);
  assert.deepEqual(rows.map((r) => r.team.name), ["Alfa", "Beta", "Gamma"]);
  const alfa = rows[0];
  assert.equal(alfa.points, 6); assert.equal(alfa.matches, 2); assert.equal(alfa.wins, 2);
  assert.equal(alfa.scoresFor, 5); assert.equal(alfa.scoresAgainst, 0);
  assert.equal(alfa.team.id, "fs-1");
  assert.equal(rows[1].points, 1); assert.equal(rows[2].points, 1);
  // Beta i Gamma po 1 pkt: Beta ma lepszy bilans (1:3 wobec 1:4)
  assert.equal(rows[1].position, 2); assert.equal(rows[2].scoresAgainst, 4);
});

test("tableFrom: przy równych punktach decyduje bilans bramek", () => {
  const rows = S.tableFrom([match("m1", A, C, 5, 0), match("m2", B, C, 1, 0)]);
  assert.equal(rows[0].team.name, "Alfa");
  assert.equal(rows[1].team.name, "Beta");
});

test("mergeMatches: wynik zakończonego meczu nie jest nadpisywany terminarzem", () => {
  const fin = match("x", A, B, 1, 0, "finished");
  const sched = match("x", A, B, null, null, "notstarted");
  const out = S.mergeMatches([fin], [sched]);
  assert.equal(out.length, 1); assert.equal(out[0].status, "finished");
  assert.equal(S.mergeMatches([sched], [fin])[0].status, "finished");
});

test("fsStatus mapuje status meczu", () => {
  assert.equal(S.fsStatus({ is_finished: true }), "finished");
  assert.equal(S.fsStatus({ is_in_progress: true }), "inprogress");
  assert.equal(S.fsStatus({ is_postponed: true, is_finished: true }), "postponed");
  assert.equal(S.fsStatus({}), "notstarted");
});

test("fsRounds: bieżąca kolejka = najbliższy nierozegrany mecz", () => {
  const now = Math.floor(Date.now() / 1000);
  const r = S.fsRounds([
    match("1", A, B, 1, 0, "finished", "Kolejka 1", now - 7 * 86400),
    match("2", B, C, 1, 0, "finished", "Kolejka 2", now - 86400),
    match("3", C, A, null, null, "notstarted", "Kolejka 3", now + 86400),
  ]);
  assert.equal(r.currentRound.round, 3);
  assert.equal(r.rounds.length, 34); // Ekstraklasa: co najmniej 34 kolejki
});

test("parseJson wyciąga JSON z tekstu modelu", () => {
  assert.deepEqual(S.parseJson('Oto wynik: {"a": 1, "b": [2]} koniec'), { a: 1, b: [2] });
  assert.equal(S.parseJson("brak"), null);
  assert.equal(S.parseJson("{zepsuty"), null);
});

test("poisPmf i lvProbs: rozkłady sumują się do 1", () => {
  const pmf = S.poisPmf(1.4, 30);
  assert.ok(Math.abs(pmf.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  const p = S.lvProbs(1.2, 0.9, 0, 0);
  assert.ok(Math.abs(p.p1 + p.px + p.p2 - 1) < 1e-9);
  assert.ok(p.p1 > p.p2); // gospodarz z większą oczekiwaną liczbą goli
  const led = S.lvProbs(0.01, 0.01, 2, 0); // prawie koniec meczu, 2:0
  assert.ok(led.p1 > 0.99);
});

test("memSql: zapis i rozliczenie typu w atrapie bazy", () => {
  const ko = Math.floor(Date.now() / 1000) + 3 * 3600;
  S.memSql("INSERT INTO ai_tips (comp, match_id, round, kickoff, home, away, home_id, away_id, p_home, p_draw, p_away, pick, xg_home, xg_away, score_h, score_a) VALUES ($1)",
    ["T1", "m1", 1, ko, "Alfa", "Beta", "1", "2", 0.5, 0.3, 0.2, "1", 1.4, 0.9, 2, 1]);
  let rows = S.memSql("SELECT * FROM ai_tips WHERE comp = $1", ["T1"]);
  assert.equal(rows.length, 1); assert.equal(rows[0].pick, "1"); assert.equal(rows[0].settled_at, null);
  S.memSql("UPDATE ai_tips SET res_h = $3, res_a = $4, correct = $5, exact = $6, brier = $7, settled_at = now() WHERE comp = $1 AND match_id = $2", ["T1", "m1", 2, 1, true, true, 0.1]);
  rows = S.memSql("SELECT * FROM ai_tips WHERE comp = $1", ["T1"]);
  assert.equal(rows[0].correct, true); assert.ok(rows[0].settled_at);
  // app_kv
  S.memSql("INSERT INTO app_kv (k, v) VALUES ('x', $1) ON CONFLICT (k) DO NOTHING", ["1"]);
  S.memSql("INSERT INTO app_kv (k, v) VALUES ('x', $1) ON CONFLICT (k) DO NOTHING", ["2"]);
  assert.deepEqual(S.memSql("SELECT v FROM app_kv WHERE k = 'x'"), [{ v: "1" }]);
});

test("rateCheck blokuje po przekroczeniu limitu i odblokowuje po oknie", () => {
  const ip = "test-" + Math.random(), t0 = 1_000_000;
  for (let i = 0; i < S.RATE.heavy.max; i++) assert.equal(S.rateCheck("heavy", ip, t0), 0);
  assert.ok(S.rateCheck("heavy", ip, t0) > 0);
  assert.equal(S.rateCheck("heavy", ip, t0 + S.RATE.heavy.win), 0);
});

test("clientIp: CF-Connecting-IP albo ostatni wpis X-Forwarded-For", () => {
  assert.equal(S.clientIp({ headers: { "x-forwarded-for": "6.6.6.6, 1.2.3.4" }, socket: {} }), "1.2.3.4");
  assert.equal(S.clientIp({ headers: {}, socket: { remoteAddress: "9.9.9.9" } }), "9.9.9.9");
  assert.equal(S.clientIp({ headers: { "cf-connecting-ip": "5.5.5.5", "x-forwarded-for": "1.1.1.1, 2.2.2.2" }, socket: {} }), "5.5.5.5");
});

test("pruneMap usuwa stare i nadmiarowe wpisy", () => {
  const m = new Map([["a", { t: 0 }], ["b", { t: 900 }], ["c", { t: 950 }], ["d", { t: 990 }]]);
  S.pruneMap(m, { max: 2, maxAgeMs: 500, now: 1000 });
  assert.deepEqual([...m.keys()], ["c", "d"]);
});

test("errBody nie ujawnia szczegółów nieznanych błędów", () => {
  const orig = console.error; console.error = () => {};
  try {
    assert.deepEqual(S.errBody(new S.HttpErr(404, "Nie ma")), { status: 404, error: "Nie ma" });
    const b = S.errBody(new Error("connect ECONNREFUSED 10.0.0.1:5432 password=xyz"));
    assert.equal(b.status, 502); assert.ok(!b.error.includes("password"));
  } finally { console.error = orig; }
});
