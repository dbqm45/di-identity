# Admin Console: Connections — plan

Stan: 2026-12-01, projekt ekranu bez kodu. Źródło: AC2 w `dbqm45/pdi` `docs/plan-budowy-suity.md` §2b i pozycja
„Connections” w menu konsoli (projekt „DI Suite — wspólny design v3”, plansza „DI Admin Console: połączone narzędzia”).
Strona Applications (krok 1 AC2, [plan](plan-admin-console-ac2.md)) pokazuje aplikacje suity; Connections pokazuje
**narzędzia zewnętrzne**, z których te aplikacje czytają.

## Jak jest dziś

Każda aplikacja łączy się z narzędziem sama, swoim kontem i swoim tokenem:

| Narzędzie | Kto się łączy | Jak |
|---|---|---|
| GitHub | DI Release (ShipScope) | GitHub App, instalacja na przestrzeń, tokeny tylko do odczytu |
| GitHub | DI Decision (pdi) | token do uruchamiania faz tf w GitHub Actions (`PDI_GITHUB_TOKEN`) |
| GitHub | DI Agent Factory (tf) | w CI każdego repozytorium |
| Jira | DI Release | Atlassian OAuth 2.0 (3LO) na przestrzeń, token odświeżania zapieczętowany |
| Jira, Confluence | DI Definition | token API albo Atlassian OAuth na instalację (`CI_CONNECT_MODE`) |
| Figma | DI Definition | token na przestrzeń |
| OpenAPI (SwaggerHub) | DI Definition | pliki OpenAPI z repozytorium |
| Slack | DI Channels | aplikacja Slack, sekret podpisu w konfiguracji |
| Miro | — | żadna aplikacja jeszcze nie czyta |

Skutek: Atlassian jest połączony dwa razy (DI Release i DI Definition), z dwoma zgodami do odnowienia i dwoma
miejscami do odwołania; admin nie widzi w jednym miejscu, co i z czym jest połączone.

## Krok 1 (proponowany): przegląd, bez przechowywania tokenów

Jak Applications: strona tylko do odczytu, `GET /admin/o/:org/connections`, pozycja „Connections” w menu.

- Wiersz na narzędzie: które aplikacje z niego korzystają, zakres (np. 12 repozytoriów, 4 tablice), dostęp (odczyt;
  wyjątki wypisane), kto połączył, kiedy ostatnio coś pobrano, przycisk do miejsca w aplikacji, gdzie to się zmienia.
- Skąd dane: każda aplikacja odpowiada na podpisane żądanie konsoli (`GET /api/connections/summary`, podpis
  `X-DI-Signature` jak zdarzenia suity, adres aplikacji z `APP_URL_*`), zwracając tylko: narzędzie, stan, zakres
  jako liczby, kto połączył (nazwa), czas ostatniego pobrania. Nigdy tokenu ani adresu z tokenem.
- Bez odpowiedzi aplikacji wiersz mówi „stan nieznany” i dalej prowadzi do aplikacji.
- Kolejność wdrożenia: konsola (z danymi statycznymi z konfiguracji: które aplikacje czego używają), potem
  odpowiedź DI Release i DI Definition, potem reszta.

## Krok 2 (do decyzji): jedno połączenie na organizację

Admin łączy Atlassian albo GitHub raz w konsoli, a aplikacje dostają z niego dostęp. Dwie drogi:

- **A. di-identity przechowuje zgody i wydaje aplikacjom krótkie tokeny dostępu** (jak dziś worker ShipScope
  wydaje tokeny Jiry). Jedno miejsce odnowienia i odwołania; di-identity staje się celem o wysokiej wartości
  (wszystkie tokeny organizacji), więc potrzebuje pieczętowania jak ShipScope (`SECRETS_*`), rotacji i audytu.
- **B. Aplikacje dalej łączą się same, konsola tylko je koordynuje** (jeden przycisk „Połącz Atlassian” uruchamia
  zgodę po kolei w aplikacjach, które go potrzebują). Mniej zmian i bez nowego skarbca, ale dalej dwie zgody.

Rekomendacja: najpierw krok 1; o kroku 2 zdecydować po pierwszych miesiącach na serwerze (ile organizacji, ile
narzędzi, jak często zgody wygasają). Jeśli krok 2 — droga A tylko dla Atlassian (dwie aplikacje go dzielą),
GitHub zostaje przy GitHub App w DI Release.

## Pytania do właściciela

1. Krok 1 w tej postaci (przegląd z linkami, stan od aplikacji)? Rekomendacja: tak.
2. Krok 2: A, B czy odłożyć? Rekomendacja: odłożyć, potem A tylko dla Atlassian.
3. Miro: pokazywać jako „niedostępne” czy ukryć, dopóki żadna aplikacja go nie czyta? Rekomendacja: pokazywać —
   menu boczne aplikacji już je pokazuje.
