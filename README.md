# Ekstraklasa – aplikacja webowa

Mecze na żywo, kolejki, tabela, szczegóły meczu i analiza AI (NVIDIA Nemotron) polskiej Ekstraklasy.

## Źródła danych
2. **Flashscore API** (RapidAPI `flashscore-api1`) – główne. Plan darmowy = **30 zapytań na dobę**, dlatego serwer
   pobiera cały sezon (wyniki + terminarz = 4 zapytania, cache 2–6 h) i z niego liczy kolejki, tabelę i formę.
   Gdy limit się skończy, używa ostatnich danych z pamięci albo zapisu `fs-seed.json`.
3. **SportAPI7** (RapidAPI) – zapasowe; jedyne źródło heatmap zawodników.
4. **API-Football** – zapasowe dla meczów na żywo (okno wczoraj–jutro).

## Zmienne środowiskowe (tylko na serwerze, nie w repozytorium)
`RAPIDAPI_KEY` (wspólny dla Flashscore i SportAPI7), `NVIDIA_API_KEY`, `API_FOOTBALL_KEY` (opcjonalny).

## Uruchomienie
`node server.js` (Node 18+, bez zależności). `/api/status` pokazuje pozostały dzienny limit Flashscore.

## Testy i CI
`npm test` uruchamia testy `node:test` z katalogu `test/` (bez sieci i bez kluczy): tabela, kolejki, atrapa bazy, limity zapytań,
serwer HTTP, model typów (Poisson / Dixon-Coles, kalibracja, dopasowanie sił drużyn, rynki dodatkowe, value betting)
i rozliczanie typów oraz zdarzeń bukmacherskich (`test/model.test.js`, `test/settle.test.js`). `npm run lint` sprawdza składnię. Workflow `deploy/workflows/ci.yml` (do przeniesienia do `.github/workflows/`, patrz `deploy/workflows/README.md`) robi to samo na Node 18/20/22
i buduje obraz Dockera przy każdym pushu i PR.

## Bezpieczeństwo i limity
- **Endpointy administracyjne** (`/api/telegram-test`, `/api/learn?run=1`, `/api/learn?exp=1`) wymagają zmiennej `ADMIN_TOKEN`
  i nagłówka `X-Admin-Token: …` (albo `Authorization: Bearer …`). Bez `ADMIN_TOKEN` są wyłączone.
- **Limit zapytań na IP:** 120/min dla całego `/api` (`RATE_GENERAL`) i 20 na 10 min dla kosztownych endpointów, które zużywają
  limity RapidAPI/API-Football lub AI (`RATE_HEAVY`). Po przekroczeniu serwer zwraca 429 z `Retry-After`.
  Adres klienta: `CF-Connecting-IP` (Render stoi za Cloudflare; wyłączenie: `TRUST_CF_IP=0`), a bez niego `X-Forwarded-For`
  z `TRUST_PROXY_HOPS` (domyślnie 1) zaufanymi proxy.
- Pamięci podręczne są okresowo czyszczone, a nieoczekiwane błędy nie wywracają procesu.

## Transfermarkt (źródło główne od 10.11.2026)
Tabela, kolejki, mecze na żywo, przebieg, statystyki i składy pochodzą z JSON API Transfermarkt
(`tmapi.transfermarkt.technology`, to samo, z którego korzysta [felipeall/transfermarkt-api](https://github.com/felipeall/transfermarkt-api)) –
bez klucza i bez dziennego limitu. API jest nieudokumentowane; gdy zablokuje zapytania, serwer przechodzi na Flashscore.

## Nowe (10.11.2026)
- **Analiza AI** dostaje też dane z Transfermarkt: skład i wartości rynkowe, kontuzje/zawieszenia (22 najcenniejszych zawodników), trenera i strzelców.
- **Zakładka Drużyny** (`/api/team/tm-ID`): skład z wartościami, niedostępni, strzelcy, forma, następny mecz i bilans z rywalem.
- **Zakładka Trafność** (`/api/predictions`): prognozy z analiz zapisują się w bazie Neon Postgres (zmienna `DATABASE_URL`) i rozliczają po meczu.


## Profil gry drużyn (listopad 2026)
Aplikacja pokazuje, **jak grają drużyny** (nie jest narzędziem do typowania wyników).
- **Profil drużyny:** ~25 statystyk z meczów sezonu (posiadanie, podania, strzały, odbiory, faule, rożne, minuty goli, rodzaje goli, ustawienia taktyczne) z pozycją na tle ligi, etykiety stylu oraz automatycznie wyliczone mocne i słabe strony.
- **Opis stylu gry (AI):** model Nemotron opisuje styl na podstawie tych statystyk, bez prognoz.
- **Porównanie drużyn** i zestawienie stylów przed meczem, tabele U siebie / Na wyjeździe / Forma, rankingi strzelców, asyst i kartek.
- **Na żywo:** auto-odświeżanie, szacowana minuta, opcjonalne powiadomienia Telegram (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, test: `/api/telegram-test`).
- **PWA:** manifest, service worker (API nie jest cache'owane), ikony. `/api/tick` budzi serwis (`deploy/tick.yml.example` – opcjonalny ping z GitHub Actions).

## Puchary europejskie (Liga Mistrzów, Liga Europy, Liga Konferencji)
Przełącznik w nagłówku (lub adres `/?c=CL`, `/?c=EL`, `/?c=UCOL`) pokazuje to samo dla pucharów europejskich: mecze, tabelę fazy ligowej, rankingi, profile gry drużyn, porównanie i opisy AI.
Dane pochodzą z Transfermarkt (kody `CL`, `EL`, `UCOL`). API przyjmuje parametr `?c=PL1|CL|EL|UCOL` (domyślnie Ekstraklasa); zapasowe źródła (Flashscore, SportAPI7, API-Football) i Telegram działają tylko dla Ekstraklasy.
Mecze fazy pucharowej trafiają do profili drużyn, ale nie mają numeru kolejki w widoku „Mecze”.

## Wyceny AI zawodników (silnik z repo `transfer-`)
Wyceny pochodzą z projektu [Football Market Value](https://github.com/msulikowski96-cmd/transfer-): model uczony na prawdziwych kwotach transferów
(CatBoost/LightGBM/XGBoost) liczy wartość rynkową z przedziałem 80%, kwotę transferu, prognozę na 6/12/24 mies. i czynniki wyceny.
Aplikacja nie uruchamia modelu: korzysta z gotowego pliku `fmv-values.json` (klucz = id zawodnika w Transfermarkt).

- Kadra drużyny: pod kwotą Transfermarkt wycena AI, po kliknięciu zawodnika okno z pełną wyceną.
- Tabela → „Wyceny AI”: najwyżej wyceniani oraz największe różnice między AI a Transfermarkt w danych rozgrywkach.
- API: `/api/player-ai/{id}`, `/api/values?c=PL1|CL|EL|UCOL`.

Odświeżenie wycen (np. po oknie transferowym), w katalogu `transfer-/backend`:

    python -m fmv.cli import-tm            # dane (curl, jeśli pobieranie przez urllib zwraca 403)
    python -m fmv.cli fetch-tm-live        # kontrakty, kontuzje, statystyki Ekstraklasy (ok. 40 min)
    python -m fmv.cli import-tm --no-download
    FMV_TRAIN_END=2022-06-20 FMV_VAL_END=2023-06-20 python -m fmv.cli train
    python -m fmv.cli value
    python ../../sportapi-app/tools/fmv_export.py data/fmv.db ../../sportapi-app/fmv-values.json

Model obejmuje zawodników 8 lig (top 5, Portugalia, Holandia, Ekstraklasa). Mediana błędu na transferach testowych to ok. 45–50%,
więc wyceny Transfermarkt są zwykle trafniejsze. Dane pochodzą z Transfermarktu: tylko do prywatnego użytku.

## Architektura
Opis modułów i plan podziału `server.js`: `docs/ARCHITEKTURA.md`.

## GitHub Pages
Strona może działać też pod https://msulikowski96-cmd.github.io/sportapi-app/ (dane z serwera na Render). Instrukcja: `deploy/GITHUB_PAGES.md`.
