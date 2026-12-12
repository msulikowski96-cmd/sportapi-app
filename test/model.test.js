// Testy modelu typów: rozkład Poissona z poprawką Dixona-Colesa, kalibracja, dopasowanie sił drużyn, rynki dodatkowe. Uruchom: npm test
process.env.DATABASE_URL = ""; // atrapa bazy w pamięci
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../server.js");

const near = (a, b, eps = 1e-9, msg) => assert.ok(Math.abs(a - b) < eps, msg || `${a} ≈ ${b} (±${eps})`);
const sum = (a) => a.reduce((x, y) => x + y, 0);
const ID_CAL = { a: 1, bx: 0 };
// parametry modelu są globalne w server.js: każdy test, który je zmienia, przywraca domyślne
const withModel = (tp, cal, fn) => { S.setModelParams(tp, cal || ID_CAL); try { return fn(); } finally { S.setModelParams({}, ID_CAL); } };

// ---------- rozkład Poissona ----------
test("poisPmf: suma ≈ 1, średnia = λ, λ = 0 daje tylko 0 goli", () => {
  for (const l of [0.3, 1.4, 3.2]) {
    const p = S.poisPmf(l, 40);
    near(sum(p), 1, 1e-9);
    near(sum(p.map((x, k) => x * k)), l, 1e-9);
  }
  const z = S.poisPmf(0, 5);
  assert.deepEqual(z, [1, 0, 0, 0, 0, 0]);
  near(S.poisPmf(2, 3)[2], Math.exp(-2) * 2, 1e-12); // P(2) = e^-2 · 2²/2!
});

// ---------- scoreProbs: siatka wyników + poprawka Dixona-Colesa ----------
test("scoreProbs: siatka jest znormalizowana, a 1X2 sumuje się do 1", () => {
  withModel({}, null, () => {
    for (const [lh, la] of [[1.5, 1.1], [0.4, 0.4], [3.5, 0.3], [0.05, 2.2], [6, 5]]) {
      const r = S.scoreProbs(lh, la);
      near(sum(r.grid.map((g) => g[2])), 1, 1e-9);
      near(r.p1 + r.px + r.p2, 1, 1e-9);
      assert.equal(r.grid.length, 100);
      assert.ok(r.grid.every(([a, b, p]) => p >= 0 && Number.isInteger(a) && Number.isInteger(b)));
      assert.equal(r.xgH, lh); assert.equal(r.xgA, la);
    }
  });
});

test("scoreProbs: bez poprawki (rho = 0) to iloczyn dwóch rozkładów Poissona", () => {
  withModel({ rho: 0 }, null, () => {
    const r = S.scoreProbs(1.3, 0.8), A = S.poisPmf(1.3, 9), B = S.poisPmf(0.8, 9), tot = sum(A) * sum(B);
    for (const [a, b, p] of r.grid) near(p, (A[a] * B[b]) / tot, 1e-12);
  });
});

test("scoreProbs: poprawka DC przy rho < 0 podbija 0:0 i 1:1, obniża 1:0 i 0:1", () => {
  const lh = 1.4, la = 1.0;
  const cell = (r, a, b) => r.grid.find((g) => g[0] === a && g[1] === b)[2];
  const ind = withModel({ rho: 0 }, null, () => S.scoreProbs(lh, la));
  const dc = withModel({ rho: -0.1 }, null, () => S.scoreProbs(lh, la));
  assert.ok(cell(dc, 0, 0) > cell(ind, 0, 0));
  assert.ok(cell(dc, 1, 1) > cell(ind, 1, 1));
  assert.ok(cell(dc, 1, 0) < cell(ind, 1, 0));
  assert.ok(cell(dc, 0, 1) < cell(ind, 0, 1));
  assert.ok(dc.px > ind.px, "remis powinien być bardziej prawdopodobny");
  near(cell(dc, 3, 2), cell(ind, 3, 2), cell(ind, 3, 2) * 0.1, "wyższe wyniki zmienia tylko normalizacja");
});

test("scoreProbs: poprawka DC wg wzoru τ (0:0 → 1−λμρ, 0:1 → 1+λρ, 1:0 → 1+μρ, 1:1 → 1−ρ)", () => {
  const lh = 1.2, la = 0.9, rho = -0.07;
  withModel({ rho }, null, () => {
    const r = S.scoreProbs(lh, la), A = S.poisPmf(lh, 9), B = S.poisPmf(la, 9);
    const tau = (a, b) => (a === 0 && b === 0 ? 1 - lh * la * rho : a === 0 && b === 1 ? 1 + lh * rho : a === 1 && b === 0 ? 1 + la * rho : a === 1 && b === 1 ? 1 - rho : 1);
    let tot = 0; for (let a = 0; a <= 9; a++) for (let b = 0; b <= 9; b++) tot += A[a] * B[b] * tau(a, b);
    for (const [a, b, p] of r.grid) near(p, (A[a] * B[b] * tau(a, b)) / tot, 1e-12);
  });
});

test("scoreProbs: symetria – zamiana gospodarza z gościem zamienia p1 z p2", () => {
  withModel({}, null, () => {
    const x = S.scoreProbs(1.7, 0.6), y = S.scoreProbs(0.6, 1.7);
    near(x.p1, y.p2, 1e-12); near(x.p2, y.p1, 1e-12); near(x.px, y.px, 1e-12);
    const eq = S.scoreProbs(1.2, 1.2);
    near(eq.p1, eq.p2, 1e-12);
  });
});

test("scoreProbs: typ to najbardziej prawdopodobny wynik 1X2, a typowany wynik jest z nim zgodny", () => {
  withModel({}, null, () => {
    for (const [lh, la] of [[2.5, 0.5], [0.5, 2.5], [1.1, 1.0], [0.6, 0.6], [1.0, 1.0]]) {
      const r = S.scoreProbs(lh, la), best = Math.max(r.p1, r.px, r.p2);
      assert.equal({ 1: r.p1, X: r.px, 2: r.p2 }[r.pick], best);
      assert.equal(S.outcome(r.score[0], r.score[1]), r.pick);
      // wynik jest najbardziej prawdopodobnym spośród zgodnych z typem
      const inPick = r.grid.filter(([a, b]) => S.outcome(a, b) === r.pick), top = Math.max(...inPick.map((g) => g[2]));
      near(r.pScore, top, 1e-12);
    }
    assert.equal(S.scoreProbs(2.5, 0.5).pick, "1");
    assert.equal(S.scoreProbs(0.5, 2.5).pick, "2");
    assert.deepEqual(S.scoreProbs(2.5, 0.5).score, [2, 0]);
  });
});

test("scoreProbs: przypadki skrajne (λ = 0, bardzo duże λ) nie dają NaN", () => {
  withModel({}, null, () => {
    const z = S.scoreProbs(0, 0);
    assert.equal(z.pick, "X"); near(z.px, 1, 1e-12); assert.deepEqual(z.score, [0, 0]);
    const big = S.scoreProbs(30, 0.1);
    assert.ok(Number.isFinite(big.p1) && big.p1 > 0.999);
    for (const k of ["p1", "px", "p2", "pScore"]) assert.ok(Number.isFinite(big[k]), k);
    const lop = S.scoreProbs(0.0001, 4);
    assert.equal(lop.pick, "2");
  });
});

test("scoreProbs: większa oczekiwana liczba goli gospodarza zwiększa p1 (monotoniczność)", () => {
  withModel({}, null, () => {
    let prev = 0;
    for (const lh of [0.3, 0.7, 1.1, 1.6, 2.2, 3]) { const p = S.scoreProbs(lh, 1.0).p1; assert.ok(p > prev); prev = p; }
  });
});

// ---------- kalibracja ----------
test("calProbs: tożsamość przy a = 1, bx = 0; wynik zawsze sumuje się do 1", () => {
  const q = S.calProbs(0.5, 0.3, 0.2, ID_CAL);
  near(q[0], 0.5); near(q[1], 0.3); near(q[2], 0.2);
  for (const c of [{ a: 0.8, bx: 0.1 }, { a: 1.3, bx: -0.2 }, { a: 0.7, bx: 0.4 }]) near(sum(S.calProbs(0.55, 0.25, 0.2, c)), 1, 1e-12);
});

test("calProbs: a < 1 spłaszcza, a > 1 wyostrza, bx > 0 podnosi remis", () => {
  const flat = S.calProbs(0.6, 0.25, 0.15, { a: 0.7, bx: 0 }), sharp = S.calProbs(0.6, 0.25, 0.15, { a: 1.3, bx: 0 });
  assert.ok(flat[0] < 0.6 && sharp[0] > 0.6);
  const d0 = S.calProbs(0.5, 0.3, 0.2, ID_CAL)[1], d1 = S.calProbs(0.5, 0.3, 0.2, { a: 1, bx: 0.3 })[1];
  assert.ok(d1 > d0);
  assert.ok(S.calProbs(0.5, 0.3, 0.2, { a: 1, bx: -0.3 })[1] < d0);
});

test("calProbs: zerowe prawdopodobieństwa nie psują wyniku (brak NaN/Infinity)", () => {
  for (const q of [S.calProbs(1, 0, 0, { a: 1.4, bx: 0.4 }), S.calProbs(0, 1, 0, { a: 0.7, bx: -0.4 }), S.calProbs(0, 0, 0, ID_CAL)]) {
    assert.ok(q.every(Number.isFinite)); near(sum(q), 1, 1e-9);
  }
});

test("applyCal: bez kalibracji zwraca wynik bez siatki, z kalibracją przelicza typ i wynik", () => {
  const raw = withModel({ rho: -0.05 }, null, () => S.scoreProbs(1.1, 1.0));
  const same = withModel({}, ID_CAL, () => S.applyCal(raw));
  assert.equal(same.grid, undefined); assert.equal(same.p1, raw.p1); assert.equal(same.pick, raw.pick);
  // mocne przesunięcie remisu: remis staje się typem, a typowany wynik jest remisowy
  const cal = withModel({}, { a: 1, bx: 1 }, () => S.applyCal(raw));
  assert.equal(cal.pick, "X"); assert.equal(cal.score[0], cal.score[1]);
  near(cal.p1 + cal.px + cal.p2, 1, 1e-9);
  assert.equal(cal.grid, undefined);
});

// ---------- dopasowanie sił drużyn (fitTips) ----------
// deterministyczny generator liczb losowych, żeby testy były powtarzalne
const lcg = (seed) => () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
function synth(strength, rounds = 24, home = 0.25, seed = 11) {
  const rnd = lcg(seed), pois = (l) => { const L = Math.exp(-l); let k = 0, p = 1; do { k++; p *= rnd(); } while (p > L); return k - 1; };
  const ids = Object.keys(strength), done = []; let t = 1_700_000_000;
  for (let r = 0; r < rounds; r++) for (const h of ids) for (const a of ids) if (h !== a)
    done.push({ h, a, gh: pois(Math.exp(0.15 + home + strength[h] - strength[a])), ga: pois(Math.exp(0.15 + strength[a] - strength[h])), t: (t += 36_000), xh: null, xa: null, dr: 0 });
  return { done, asOf: t + 1000 };
}
const STR = { a: 0.6, b: 0.1, c: -0.1, d: -0.6 };

test("fitTips: silniejsza drużyna dostaje wyższe szanse, rankingi zgodne z prawdziwą siłą", () => {
  withModel({}, null, () => {
    const { done, asOf } = synth(STR), m = S.fitTips(done, new Map(), asOf), P = (h, a) => m.P(h, a, false, 0);
    const sd = P("a", "d"), ds = P("d", "a");
    assert.ok(sd.p1 > 0.7 && sd.pick === "1"); assert.ok(ds.p2 > ds.p1 && ds.pick === "2");
    assert.ok(P("a", "b").p1 > P("b", "a").p1, "przewaga własnego boiska");
    const net = (id) => m.rating(id).att + m.rating(id).def;
    assert.ok(net("a") > net("b") && net("b") > net("c") && net("c") > net("d"));
    assert.equal(m.n, done.length);
    assert.ok(m.h > 0.05 && m.h < 0.6, "przewaga gospodarza wyraźnie dodatnia: " + m.h);
  });
});

test("fitTips: prawdopodobieństwa sumują się do 1, a xG są dodatnie, także dla nieznanych drużyn", () => {
  withModel({}, null, () => {
    const { done, asOf } = synth(STR, 10), m = S.fitTips(done, new Map(), asOf);
    for (const [h, a] of [["a", "b"], ["d", "c"], ["x", "y"], ["a", "x"], ["x", "a"]]) {
      const p = m.P(h, a, false, 0);
      near(p.p1 + p.px + p.p2, 1, 1e-9); assert.ok(p.xgH > 0 && p.xgA > 0);
    }
    assert.equal(m.rating("nie-ma"), null);
    // nieznana drużyna ≈ średnia ligi: pomiędzy najsłabszą a najsilniejszą
    assert.ok(m.P("x", "a", false, 0).p1 < m.P("x", "d", false, 0).p1);
  });
});

test("fitTips: brak meczów i brak wartości kadr daje neutralny model z przewagą gospodarza", () => {
  withModel({}, null, () => {
    const m = S.fitTips([], new Map(), 0), p = m.P("a", "b", false, 0);
    near(p.p1 + p.px + p.p2, 1, 1e-9);
    assert.ok(p.p1 > p.p2, "domyślna przewaga gospodarza");
    assert.ok(p.xgH > p.xgA);
    near(m.P("a", "b", false, 0).xgH, m.P("x", "y", false, 0).xgH, 1e-12, "wszyscy równi");
    assert.equal(m.n, 0);
  });
});

test("fitTips: bez meczów o sile decyduje wartość kadry (im droższa, tym wyżej)", () => {
  withModel({}, null, () => {
    const mv = new Map([["rich", 400], ["mid", 100], ["poor", 15], ["tiny", 5]]), m = S.fitTips([], mv, 0);
    assert.ok(m.P("rich", "poor", false, 0).p1 > m.P("poor", "rich", false, 0).p1);
    assert.ok(m.P("rich", "tiny", false, 0).p1 > m.P("rich", "mid", false, 0).p1);
    assert.ok(m.P("poor", "rich", false, 0).p2 > 0.4, "droższa kadra jako gość i tak jest faworytem");
    assert.ok(m.g > 0);
  });
});

test("fitTips: ściąganie ku zeru (ridge) – siły ataku i obrony po jednym wysokim wyniku są niewielkie", () => {
  withModel({}, null, () => {
    const one = [{ h: "a", a: "b", gh: 6, ga: 0, t: 1000, xh: null, xa: null, dr: 0 }], m = S.fitTips(one, new Map(), 2000);
    for (const v of [m.rating("a").att, m.rating("a").def, m.rating("b").att, m.rating("b").def]) assert.ok(Math.abs(v) < 0.15, String(v));
    const p = m.P("a", "b", false, 0); assert.ok(p.p1 > p.p2);
    // słabszy ridge pozwala na silniejsze wnioski z tych samych danych
    const loose = withModel({ ridge: 1 }, null, () => S.fitTips(one, new Map(), 2000));
    assert.ok(loose.rating("a").att > m.rating("a").att);
  });
});

test("fitTips: nowsze mecze ważą więcej niż stare (zanik czasowy)", () => {
  const day = 86400, asOf = 1_700_000_000, done = [];
  for (let i = 0; i < 12; i++) done.push({ h: "a", a: "b", gh: 3, ga: 0, t: asOf - (400 + i) * day, xh: null, xa: null, dr: 0 }); // dawno: a dominuje
  for (let i = 0; i < 12; i++) done.push({ h: "a", a: "b", gh: 0, ga: 3, t: asOf - (10 + i) * day, xh: null, xa: null, dr: 0 }); // niedawno: b dominuje
  const pA = (decay) => withModel({ decay }, null, () => S.fitTips(done, new Map(), asOf).P("a", "b", false, 0).p1);
  assert.ok(pA(0.02) < pA(0), "z zanikiem szanse a powinny być niższe niż bez zaniku");
  near(pA(0), withModel({ decay: 0 }, null, () => S.fitTips(done.slice().reverse(), new Map(), asOf).P("a", "b", false, 0).p1), 1e-6, "kolejność meczów nie ma znaczenia");
});

test("fitTips: dni odpoczynku (wr) przesuwają oczekiwane gole zgodnie ze znakiem", () => {
  const { done, asOf } = synth(STR, 6);
  withModel({ wr: 0.2 }, null, () => {
    const m = S.fitTips(done, new Map(), asOf), rested = m.P("b", "c", true, 1), tired = m.P("b", "c", true, -1), none = m.P("b", "c", true, 0);
    assert.ok(rested.xgH > none.xgH && none.xgH > tired.xgH);
    assert.ok(rested.xgA < none.xgA && none.xgA < tired.xgA);
  });
  withModel({ wr: 0 }, null, () => {
    const m = S.fitTips(done, new Map(), asOf); near(m.P("b", "c", true, 1).xgH, m.P("b", "c", true, -1).xgH, 1e-12);
  });
});

test("fitTips: kalibracja z CAL jest stosowana tylko przy raw = false", () => {
  const { done, asOf } = synth(STR, 8);
  withModel({}, { a: 0.6, bx: 0 }, () => {
    const m = S.fitTips(done, new Map(), asOf), raw = m.P("a", "d", true, 0), cal = m.P("a", "d", false, 0);
    assert.ok(raw.grid && !cal.grid);
    assert.ok(cal.p1 < raw.p1, "a < 1 spłaszcza faworyta");
    near(cal.p1 + cal.px + cal.p2, 1, 1e-9);
  });
});

// ---------- rynki dodatkowe z siatki wyników ----------
test("goalMarkets: powyżej X goli maleje z linią, BTTS i oczekiwane gole zgodne z siatką", () => {
  withModel({}, null, () => {
    const P = S.scoreProbs(1.6, 1.2), g = S.goalMarkets(P);
    assert.deepEqual(g.goals.map((x) => x.line), [1.5, 2.5, 3.5]);
    assert.ok(g.goals[0].p > g.goals[1].p && g.goals[1].p > g.goals[2].p);
    near(g.exp, 2.8, 1e-12);
    // własne obliczenie z siatki
    const o25 = P.grid.filter(([a, b]) => a + b >= 3).reduce((s, x) => s + x[2], 0); near(g.goals[1].p, o25, 1e-12);
    const btts = P.grid.filter(([a, b]) => a > 0 && b > 0).reduce((s, x) => s + x[2], 0); near(g.btts, btts, 1e-12);
    assert.ok(g.btts > 0 && g.btts < 1);
    // rozkład z dwoma słabymi atakami: mało goli, rzadko obie strzelają
    const low = S.goalMarkets(S.scoreProbs(0.5, 0.5));
    assert.ok(low.goals[1].p < g.goals[1].p && low.btts < g.btts);
  });
});

test("countFit/countDist: za mało meczów → null; rozkład ma właściwą średnią i monotoniczną dystrybuantę", () => {
  const rnd = lcg(5), rows = [];
  for (let i = 0; i < 24; i++) rows.push({ t: i, h: "a", a: "b", co: [5 + (i % 3), 4 + (i % 2)] });
  assert.equal(S.countFit(rows, "co"), null, "24 mecze to za mało");
  for (let i = 24; i < 120; i++) rows.push({ t: i, h: i % 2 ? "a" : "b", a: i % 2 ? "b" : "c", co: [Math.floor(rnd() * 8) + 2, Math.floor(rnd() * 7) + 1], cd: null });
  assert.equal(S.countFit(rows, "cd"), null, "brak danych o kartkach");
  const fit = S.countFit(rows, "co"); assert.ok(fit && fit.n === 120 && fit.phi >= 1);
  const d = S.countDist(fit, "a", "b");
  assert.ok(d.mean > 5 && d.mean < 20);
  let prev = 1; for (const line of [4.5, 8.5, 10.5, 14.5, 25.5]) { const p = d.pOver(line); assert.ok(p <= prev + 1e-12 && p >= 0); prev = p; }
  assert.ok(d.pOver(0.5) > 0.99 && d.pOver(44.5) < 1e-3);
  near(d.parts[0] + d.parts[1], d.mean, 1e-9);
});

test("countDist: przy phi = 1 rozkład to Poisson", () => {
  const fit = { mH: 5, mA: 4, f: new Map(), a: new Map(), fac: () => 1, phi: 1, n: 100 }, d = S.countDist(fit, "x", "y");
  near(d.mean, 9, 1e-12);
  const cdf = S.poisPmf(9, 44).slice(0, 10).reduce((a, b) => a + b, 0); // P(X ≤ 9)
  near(d.pOver(9.5), 1 - cdf, 1e-9);
});

// ---------- rozkład wyniku na żywo ----------
test("lvProbs: gole już strzelone przesuwają wynik, a prawdopodobieństwa są spójne", () => {
  const p = S.lvProbs(0.8, 0.6, 1, 0);
  near(p.p1 + p.px + p.p2, 1, 1e-12);
  assert.ok(p.p1 > 0.5);
  assert.ok(p.exp[0] > 1 && p.exp[0] < 2 && p.exp[1] > 0 && p.exp[1] < 1);
  assert.ok(p.top.length === 3 && p.top[0].p >= p.top[1].p && p.top[1].p >= p.top[2].p);
  // pozostało 0 goli: wynik końcowy = bieżący
  const done = S.lvProbs(0, 0, 2, 2); near(done.px, 1, 1e-12); assert.deepEqual(done.top[0].score, [2, 2]);
  near(done.btts, 1, 1e-12); near(done.over25, 1, 1e-12);
  const none = S.lvProbs(0, 0, 0, 0); near(none.px, 1, 1e-12); near(none.btts, 0, 1e-12); near(none.over25, 0, 1e-12);
});

// ---------- value betting 1X2: kursy sprawiedliwe, symulacja i ocena modelu ----------
test("vbFair: usuwa marżę bukmachera, sumuje się do 1; nieprawidłowe kursy dają null", () => {
  const f = S.vbFair([2.0, 3.5, 4.0]); // suma 1/kurs = 1.0357
  near(sum(f), 1, 1e-12); assert.ok(f[0] > f[1] && f[1] > f[2]);
  near(f[0], (1 / 2) / (1 / 2 + 1 / 3.5 + 1 / 4), 1e-12);
  const fair = S.vbFair([3, 3, 3]); near(fair[0], 1 / 3, 1e-12);
  for (const bad of [null, [1.0, 3, 3], [2, null, 3], [2, 0, 3], [NaN, 2, 3]]) assert.equal(S.vbFair(bad), null);
});

test("vbSim: płaska stawka 1 j. – zysk, ROI i próg EV liczone ręcznie", () => {
  const preds = [
    { season: "s1", res: 0, pm: [0.6, 0.25, 0.15], mk: [0.5, 0.3, 0.2], avg: [2.2, 3.4, 4.5], max: [2.3, 3.5, 4.6] },   // EV(1) = 0.6·2.2−1 = 0.32 → wygrana +1.2
    { season: "s1", res: 1, pm: [0.55, 0.25, 0.2], mk: [0.5, 0.3, 0.2], avg: [2.1, 3.4, 4.5], max: [2.1, 3.4, 4.5] },    // EV(1) = 0.155 → przegrana −1
    { season: "s2", res: 2, pm: [0.3, 0.3, 0.4], mk: [0.3, 0.3, 0.4], avg: [3.0, 3.2, 2.0], max: [3, 3.2, 2] },          // brak wartości przy w = 1: EV < 0
    { season: "s2", res: 0, pm: [0.6, 0.25, 0.15], mk: null, avg: [2, 3, 4], max: [2, 3, 4] },                          // brak kursów rynkowych → pominięty
  ];
  const s = S.vbSim(preds, 1, 0.1);
  assert.equal(s.n, 2); assert.equal(s.won, 1); near(s.profit, 1.2 - 1, 1e-12); near(s.roi, 0.1, 1e-12); near(s.acc, 0.5); near(s.avgOdds, 2.15, 1e-12);
  assert.equal(s.bySeason.s1.n, 2); assert.equal(s.bySeason.s1.won, 1); near(s.bySeason.s1.profit, 0.2, 1e-12);
  assert.equal(S.vbSim(preds, 1, 0.2).n, 1, "wyższy próg EV odsiewa zakłady");
  assert.equal(S.vbSim(preds, 1, 0.5).n, 0);
  assert.equal(S.vbSim(preds, 1, 0.5).roi, null);
  // kursy maksymalne dają ten sam zakład z lepszą wypłatą
  near(S.vbSim(preds, 1, 0.1, "max").profit, 1.3 - 1, 1e-12);
  // w = 0: czysty rynek (kursy sprawiedliwe z tych samych kursów), więc przy marży EV jest zawsze ujemne
  const odds = [2.0, 3.5, 4.0], market = [0, 1, 2].map((res) => ({ season: "s", res, pm: [0.6, 0.2, 0.2], mk: S.vbFair(odds), avg: odds, max: odds }));
  assert.equal(S.vbSim(market, 0, 0).n, 0);
  // przedział ufności obejmuje ROI
  const ci = S.vbSim(preds, 1, 0.1); assert.ok(ci.lo < ci.roi && ci.roi < ci.hi);
});

test("vbScore: log-loss i Brier – model lepszy od rynku wypada lepiej, perfekcyjna prognoza ma zero", () => {
  const preds = [{ res: 0, pm: [0.8, 0.1, 0.1], mk: [0.4, 0.3, 0.3] }, { res: 2, pm: [0.1, 0.1, 0.8], mk: [0.3, 0.3, 0.4] }, { res: 1, pm: [0.3, 0.4, 0.3], mk: null }];
  const model = S.vbScore(preds, 1), market = S.vbScore(preds, 0);
  assert.equal(model.n, 2); // wiersz bez rynku pominięty
  near(model.logloss, -Math.log(0.8), 1e-12);
  near(model.brier, 0.2 ** 2 + 0.1 ** 2 + 0.1 ** 2, 1e-12);
  assert.ok(model.logloss < market.logloss && model.brier < market.brier);
  const mix = S.vbScore(preds, 0.5); assert.ok(mix.logloss < market.logloss && mix.logloss > model.logloss);
  assert.deepEqual(S.vbScore([], 1), { n: 0, logloss: null, brier: null });
  near(S.vbScore([{ res: 0, pm: [1, 0, 0], mk: [1, 0, 0] }], 1).brier, 0, 1e-12);
});
