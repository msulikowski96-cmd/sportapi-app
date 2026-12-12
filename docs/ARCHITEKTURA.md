# Architektura i plan podziału `server.js`

## Stan obecny
Cały backend to jeden plik `server.js` (~2500 linii, Node 18+, bez zależności). Frontend to `index.html` (SPA/PWA).
Kod jest podzielony komentarzami `// ---------- … ----------` na sekcje, które już dziś są prawie niezależnymi modułami:

| Linie (ok.) | Sekcja | Docelowy moduł |
|---|---|---|
| 1–60 | konfiguracja, kontekst rozgrywek (`ALS`, `COMPS`, `STATE`), cache, SportAPI7 | `src/config.js`, `src/context.js`, `src/cache.js`, `src/sources/sportapi7.js` |
| 63–88 | klient NVIDIA, `parseJson`, wspólny limit AI | `src/ai/nvidia.js` |
| 89–160 | API-Football | `src/sources/apiFootball.js` |
| 160–364 | Flashscore + `tableFrom`, `fsRounds` | `src/sources/flashscore.js`, `src/domain/table.js` |
| 364–515 | Transfermarkt (sezon, mecze, drużyny) | `src/sources/transfermarkt.js` |
| 514–665 | wyceny FMV (`fmv-values.json`) | `src/features/values.js` |
| 690–912 | tabele cząstkowe, rankingi, profil gry drużyny | `src/features/profiles.js`, `src/features/leaders.js` |
| 913–960 | opis stylu (AI), podgląd meczu | `src/features/preview.js` |
| 960–1238 | model typów (Poisson / Dixon-Coles), backtest | `src/model/tips.js` (czyste funkcje – łatwe testy) |
| 1093–1170 | baza: `sql()` + atrapa `memSql()` | `src/db/index.js`, `src/db/memory.js` |
| 1238–1506 | prognozy, artykuły, podsumowanie kolejki (AI) | `src/features/forecasts.js`, `articles.js`, `recap.js` |
| 1506–1596 | wyszukiwarka, Telegram, śledzenie meczów na żywo | `src/features/search.js`, `src/notify/telegram.js` |
| 1596–1688 | Web Push (VAPID, szyfrowanie) | `src/notify/push.js` |
| 1688–1790 | analiza na żywo | `src/model/live.js` |
| 1790–1994 | uczenie modelu, rynki dodatkowe | `src/model/learn.js`, `src/model/markets.js` |
| 1994–2300 | Superbet, value betting, `tick()` | `src/features/superbet.js`, `src/features/valueBets.js`, `src/jobs/tick.js` |
| 2300–koniec | routing, limity, admin, serwer HTTP | `src/http/router.js`, `src/http/security.js`, `server.js` (sam start) |

## Plan (małymi krokami, każdy krok = osobny PR z zielonymi testami)
1. **Szkielet:** `src/` + przeniesienie czystych funkcji bez stanu (`roundNo`, `tableFrom`, `fsRounds`, `mergeMatches`,
   `poisPmf`, `lvProbs`, `parseJson`). `server.js` je importuje; testy z `test/` przechodzą bez zmian.
2. **Bezpieczeństwo HTTP:** `rateCheck`, `clientIp`, `requireAdmin`, `errBody` → `src/http/security.js`.
3. **Baza:** `sql`, `memSql`, schematy tabel w jednym miejscu (`src/db`). Zamiast regexów w `memSql` rozważyć
   prawdziwego Postgresa w testach (np. `pglite`) albo repozytorium z jawnymi metodami (`tips.insert`, `tips.settle` …),
   żeby atrapa nie zwracała po cichu `[]` dla nowych zapytań.
4. **Źródła danych:** każdy klient (Transfermarkt, Flashscore, SportAPI7, API-Football, Superbet, NVIDIA) w osobnym pliku
   z tym samym kształtem: `call(path, ttl)` + mapowanie na wspólny format meczu.
5. **Model i funkcje:** model typów, rynki, uczenie, potem funkcje AI (opisy, artykuły, podsumowania).
6. **Zadania w tle:** `tick()` i `pushJob()` do `src/jobs`; jedno miejsce z harmonogramem.
7. **Frontend:** wydzielić CSS i JS z `index.html` do `app.css` / `app.js` (bez bundlera), potem podzielić widoki.

Zasady: żadnej zmiany zachowania w krokach przenoszenia; po każdym kroku `npm test` + ręczne sprawdzenie
`/api/status`, `/api/table`, `/api/rounds` na Render. Kontekst rozgrywek (`ALS`) zostaje jako wspólny moduł.

## Do decyzji
- `fmv-values.json` (3 MB danych z Transfermarktu) leży w publicznym repozytorium, a README mówi „tylko do prywatnego użytku”.
- Użycie nieoficjalnych API Transfermarktu i oferty Superbetu bez umowy (ryzyko blokady lub roszczeń).
- README mówi, że aplikacja „nie jest narzędziem do typowania”, a kod liczy typy, rynki i value bety: warto ujednolicić opis.
