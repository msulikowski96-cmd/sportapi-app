// Testy serwera HTTP na losowym porcie, bez wywołań zewnętrznych API.
process.env.DATABASE_URL = "";
process.env.ADMIN_TOKEN = "sekret-testowy";
process.env.API_FOOTBALL_KEY = ""; // /api/day kończy się od razu błędem 503 (bez sieci)
process.env.RATE_GENERAL = "1000";
const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const S = require("../server.js");

let base, port;
test.before(async () => {
  await new Promise((ok) => S.server.listen(0, "127.0.0.1", ok));
  port = S.server.address().port; base = `http://127.0.0.1:${port}`;
});
test.after(() => S.server.close());

const raw = (text) => new Promise((ok, fail) => {
  const s = net.connect(port, "127.0.0.1", () => s.write(text)); let out = "";
  s.on("data", (d) => (out += d)); s.on("end", () => ok(out)); s.on("error", fail);
  setTimeout(() => { s.destroy(); ok(out); }, 2000);
});

test("błędny nagłówek Host nie wywraca serwera", async () => {
  const r = await raw("GET /api/status HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n");
  assert.match(r, /^HTTP\/1\.1 200/);
  const ok = await fetch(base + "/api/status"); // serwer nadal żyje
  assert.equal(ok.status, 200);
});

test("/api/status zwraca stan źródeł", async () => {
  const j = await (await fetch(base + "/api/status")).json();
  assert.ok("flashscore" in j); assert.ok("transfermarkt" in j);
});

test("nieznany endpoint -> 404", async () => {
  const r = await fetch(base + "/api/nie-ma-takiego");
  assert.equal(r.status, 404);
});

test("strona główna ma nagłówki bezpieczeństwa", async () => {
  const r = await fetch(base + "/");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.match(await r.text(), /<html/i);
});

test("endpointy administracyjne wymagają tokenu", async () => {
  assert.equal((await fetch(base + "/api/telegram-test")).status, 401);
  assert.equal((await fetch(base + "/api/learn?run=1")).status, 401);
  assert.equal((await fetch(base + "/api/learn?exp=1&token=zly")).status, 401);
});

test("push: zły JSON -> 400, obcy host -> 400", async () => {
  let r = await fetch(base + "/api/push/subscribe", { method: "POST", body: "{nie json" });
  assert.equal(r.status, 400);
  r = await fetch(base + "/api/push/subscribe", { method: "POST", body: JSON.stringify({ endpoint: "https://evil.example.com/x", keys: { p256dh: "a", auth: "b" } }) });
  assert.equal(r.status, 400);
});

test("limit zapytań na IP zwraca 429 z Retry-After", async () => {
  S.rateHits.clear();
  let last;
  for (let i = 0; i <= S.RATE.heavy.max; i++) last = await fetch(base + "/api/day/2026-01-01", { headers: { "x-forwarded-for": "10.9.9.9" } }).catch(() => null);
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers.get("retry-after")) > 0);
});
