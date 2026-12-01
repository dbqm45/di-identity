# Admin Console: Connections — plan

Stan: 2026-12-01, projekt ekranu bez kodu. Źródło: AC2 w `dbqm45/pdi` `docs/plan-budowy-suity.md` §2b i pozycja
„Connections” w menu konsoli (projekt „DI Suite — wspólny design v3”, plansza „DI Admin Console: połączone narzędzia”).
Strona Applications (krok 1 AC2, [plan](plan-admin-console-ac2.md)) pokazuje aplikacje suity; Connections pokazuje
**narzędzia zewnętrzne**, z których te aplikacje czytają.

**Zasada (właściciel, 2026-12-01): każda aplikacja działa sama**, jak Photoshop poza Adobe Creative Cloud. Połączenie
z narzędziem należy więc do aplikacji: ma je, odnawia i odwołuje sama, także bez di-identity i bez konsoli. Konsola
niczego nie przechowuje za aplikację; gdy aplikacja jest w suicie, konsola pokazuje jej połączenia i prowadzi do nich,
a gdy jej w suicie nie ma, aplikacja nic nie traci.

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
- Bez odpowiedzi aplikacji wiersz mówi „stan nieznany” i dalej prowadzi do aplikacji. Odpowiedź jest dodatkiem w
  aplikacji: działa tylko z sekretem suity, a bez niego aplikacja nie ma tej trasy i niczego nie traci.
- Kolejność wdrożenia: konsola (z danymi statycznymi z konfiguracji: które aplikacje czego używają), potem
  odpowiedź DI Release i DI Definition, potem reszta.

## Krok 2: „połącz raz” bez odbierania aplikacjom połączeń

Admin klika w konsoli „Połącz Atlassian”, a konsola uruchamia po kolei zgodę w każdej aplikacji, która go potrzebuje
(przekierowanie do jej własnego przycisku „Connect”, powrót do konsoli). Każda aplikacja dostaje i trzyma swoją zgodę,
więc dalej działa sama; konsola tylko oszczędza adminowi szukania tych przycisków po aplikacjach. Odwołanie działa tak
samo: z konsoli po kolei, albo w każdej aplikacji osobno.

Odrzucone: di-identity jako skarbiec zgód, który wydaje aplikacjom tokeny dostępu. Jedno miejsce odnowienia, ale
aplikacja bez di-identity traciłaby dostęp do Jiry czy GitHuba — sprzeczne z zasadą wyżej (i di-identity stałoby się
celem z tokenami całej organizacji).

Cena zasady: Atlassian zostaje połączony dwa razy (DI Release i DI Definition), dwie zgody. Krok 1 pokazuje to
wprost, krok 2 sprowadza to do jednego kliknięcia admina.

## Pytania do właściciela

1. Krok 1 w tej postaci (przegląd z linkami, stan od aplikacji tylko wtedy, gdy aplikacja jest w suicie)?
   Rekomendacja: tak.
2. Krok 2 („połącz raz”, który uruchamia zgody w aplikacjach) teraz czy po pierwszych miesiącach na serwerze?
   Rekomendacja: później, gdy będzie wiadomo, ile organizacji i jak często zgody wygasają.
3. Miro: pokazywać jako „niedostępne” czy ukryć, dopóki żadna aplikacja go nie czyta? Rekomendacja: pokazywać —
   menu boczne aplikacji już je pokazuje.
