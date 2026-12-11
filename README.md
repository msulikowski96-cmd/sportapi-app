# Ekstraklasa – aplikacja webowa

Mecze na żywo, kolejki, tabela, profile gry drużyn i analiza AI (NVIDIA Nemotron) polskiej Ekstraklasy oraz pucharów europejskich.
Od końca listopada 2026 aplikacja typuje też wyniki: model Poissona z testem wstecznym, value betting 1X2 na kursach Superbet,
wybór AI z oferty Superbet oraz osobna zakładka NBA z value bettingiem. Opis w sekcjach „Typy i value betting” i „NBA: value betting”.

## Źródła danych
1. **Transfermarkt** (JSON API, bez klucza) – główne od 10.11.2026, opis niżej.
2. **Flashscore API** (RapidAPI `flashscore-api1`) – zapasowe. Plan darmowy = **30 zapytań na dobę**, dlatego serwer
   pobiera cały sezon (wyniki + terminarz = 4 zapytania, cache 2–6 h) i z niego liczy kolejki, tabelę i formę.
   Gdy limit się skończy, używa ostatnich danych z pamięci albo zapisu `fs-seed.json`.
3. **SportAPI7** (RapidAPI) – zapasowe; jedyne źródło heatmap zawodników.
4. **API-Football** – zapasowe dla meczów na żywo (okno wczoraj–jutro).
5. **football-data.co.uk** (`POL.csv`) – historia Ekstraklasy z kursami zamknięcia, do modelu i testu wstecznego value bettingu 1X2.
6. **Superbet** – publiczna oferta przedmeczowa (JSON), kursy do porównania z modelem i do wyboru AI.
7. **ESPN** (nieoficjalne API) – wyniki i przedmeczowe kursy NBA od sezonu 2018/19.

## Zmienne środowiskowe (tylko na serwerze, nie w repozytorium)
Wszystkie są opcjonalne – wzór w `.env.example`.
- `RAPIDAPI_KEY` – Flashscore i SportAPI7 (bez klucza te źródła zwracają 503, Transfermarkt działa dalej).
- `NVIDIA_API_KEY` – opisy i uzasadnienia AI, wybór z oferty Superbet.
- `API_FOOTBALL_KEY` – zapasowe mecze na żywo.
- `DATABASE_URL` – Neon Postgres (HTTP SQL): typy, rozliczenia, subskrypcje push, historia NBA. **Bez niej serwer
  działa na bazie w pamięci** (od 10.12.2026) – wszystko działa, ale dane znikają po restarcie.
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` – powiadomienia Telegram.
- `PORT` – port serwera.

## Uruchomienie
`node server.js` albo `npm start` (Node 18+, bez zależności). `npm run lint` sprawdza składnię `server.js`.
`/api/status` pokazuje pozostały dzienny limit Flashscore.

## Transfermarkt (źródło główne od 10.11.2026)
Tabela, kolejki, mecze na żywo, przebieg, statystyki i składy pochodzą z JSON API Transfermarkt
(`tmapi.transfermarkt.technology`, to samo, z którego korzysta [felipeall/transfermarkt-api](https://github.com/felipeall/transfermarkt-api)) –
bez klucza i bez dziennego limitu. API jest nieudokumentowane; gdy zablokuje zapytania, serwer przechodzi na Flashscore.

## Nowe (10.11.2026)
- **Analiza AI** dostaje też dane z Transfermarkt: skład i wartości rynkowe, kontuzje/zawieszenia (22 najcenniejszych zawodników), trenera i strzelców.
- **Zakładka Drużyny** (`/api/team/tm-ID`): skład z wartościami, niedostępni, strzelcy, forma, następny mecz i bilans z rywalem.
- **Trafność prognoz:** typy zapisują się w bazie i rozliczają po meczu. Dziś to widok Tabela → Typy AI (`/api/tips`), opis niżej.


## Profil gry drużyn (listopad 2026)
Aplikacja pokazuje, **jak grają drużyny**. Opis stylu gry (AI) nie zawiera prognoz – typy i zakłady są w osobnych widokach (patrz niżej).
- **Profil drużyny:** ~25 statystyk z meczów sezonu (posiadanie, podania, strzały, odbiory, faule, rożne, minuty goli, rodzaje goli, ustawienia taktyczne) z pozycją na tle ligi, etykiety stylu oraz automatycznie wyliczone mocne i słabe strony.
- **Opis stylu gry (AI):** model Nemotron opisuje styl na podstawie tych statystyk, bez prognoz.
- **Porównanie drużyn** i zestawienie stylów przed meczem, tabele U siebie / Na wyjeździe / Forma, rankingi strzelców, asyst i kartek.
- **Na żywo:** auto-odświeżanie, szacowana minuta, opcjonalne powiadomienia Telegram (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, test: `/api/telegram-test`).
- **PWA:** manifest, service worker (API nie jest cache'owane), ikony. `/api/tick` budzi serwis (`deploy/tick.yml.example` – opcjonalny ping z GitHub Actions).

## Typy i value betting (27.11–10.12.2026)
Dotyczy Ekstraklasy, chyba że zaznaczono inaczej. Typy zapisują się w bazie na 7 dni przed meczem i zamrażają godzinę przed startem; po meczu są rozliczane.

- **Model typów** (Poisson / Dixon-Coles): szanse 1X2, przewidywany wynik i xG na każdy mecz. Model sam dostraja parametry i kalibruje
  prawdopodobieństwa (`/api/learn`, ręczne uruchomienie `?run=1`). Cechy „jakość okazji” i „odpoczynek” są wyłączone, dopóki test wsteczny
  nie wykaże poprawy (eksperyment: `/api/learn?exp=1`).
- **Zakładka Prognozy** (`/api/forecasts`, `/api/tip/tm-ID`): typ na każdy mecz najbliższego tygodnia z krótkim uzasadnieniem AI (do 300 znaków,
  z konkretną liczbą, oparte na rzeczywistych czynnikach modelu), filtr „Najpewniejsze”.
- **Tabela → Typy AI** (`/api/tips`): skuteczność typów zapisanych przed meczem i test wsteczny bieżącego sezonu (kolejka po kolejce).
  W profilu drużyny: jak model trafiał jej mecze.
- **Rynki dodatkowe** (`/api/markets/tm-ID`): gole (powyżej/poniżej), obie strzelą, podwójna szansa, rożne i kartki – każdy z trafnością z testu wstecznego.
- **Analiza na żywo** (`/api/live-analysis/tm-ID`): szanse w trakcie meczu (Poisson z korektą ze strzałów, kartek i wyniku), oś czasu i komentarz AI.
- **Value betting 1X2** (`/api/value`, karta w Tabela → Typy AI): model Poissona uczony na historii Ekstraklasy z football-data.co.uk
  (walk-forward, tylko mecze sprzed danego dnia). Wagę modelu względem rynku i próg EV dobiera na sezonach 2014/15–2019/20, a wynik
  (ROI z przedziałem ufności, trafność, średni kurs) raportuje osobno na sezonach 2020/21+, na kursach zamknięcia. Dla meczów z najbliższych
  8 dni porównuje swoje szanse z kursami Superbet i pokazuje zdarzenia z dodatnią wartością oczekiwaną.
- **Oferta Superbet: wybór AI** (`/api/sb/tm-ID`, karta w szczegółach meczu): z oferty Superbet (kursy przeliczone na szanse bez marży)
  i oceny modelu AI wybiera jedno najpewniejsze zdarzenie na mecz. Wybory są rozliczane, a statystyki (trafność, średni kurs, bilans przy stawce 1 j.)
  widać razem z typami.
- **Powiadomienia push** (Web Push, VAPID bez zewnętrznych bibliotek; `/api/push/…`): typ AI godzinę przed meczem i wynik po meczu.
  Klucze VAPID generują się same i są trzymane w bazie.

## NBA: value betting (8.12.2026)
Zakładka **NBA** (`/api/nba`) ma własny nagłówek, bez przełącznika rozgrywek.
- **Dane:** wyniki i przedmeczowe kursy z API ESPN od sezonu 2018/19 (sezon zasadniczy i play-off). ESPN nie obsługuje zakresu dat,
  więc serwer przegląda kalendarz dzień po dniu w tle i zapisuje mecze w tabeli `nba_games` (`/api/nba/scan?n=700` uruchamia kolejną porcję).
- **Model:** ratingi ataku i obrony (punkty z rozkładu normalnego) z wagą świeżości.
- **Test wsteczny** walk-forward liczony w tle: parametry dobrane na sezonach do 2021/22, wynik raportowany na sezonach od 2022/23.
- **Rynki:** zwycięzca (z dogrywką), handicap i suma punktów, tylko główne linie – bo tylko takie sprawdza test wsteczny. Przy każdym meczu
  linie z szansą modelu i rynku, kursy z oferty Superbet (gdy meczu tam nie ma – kursy z ESPN). Pary play-off bez ustalonych drużyn (TBD) są pomijane.

Test wsteczny nie gwarantuje zysku w przyszłości. Zakłady bukmacherskie są dla osób pełnoletnich; graj odpowiedzialnie.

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

## GitHub Pages
Strona może działać też pod https://msulikowski96-cmd.github.io/sportapi-app/ (dane z serwera na Render). Instrukcja: `deploy/GITHUB_PAGES.md`.
