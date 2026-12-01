# Admin Console: Connections — plan

Stan: 2026-12-01, decyzje właściciela przyjęte (niżej); krok 1 (strona po stronie konsoli) zrobiony, krok 1b po stronie
konsoli zrobiony (odpowiedzi DI Release, DI Definition, DI Decision i DI Channels w ich repozytoriach). Źródło: AC2 w `dbqm45/pdi` `docs/plan-budowy-suity.md` §2b i pozycja
„Connections” w menu konsoli (projekt „DI Suite — wspólny design v3”, plansza „DI Admin Console: połączone narzędzia”).
Strona Applications (krok 1 AC2, [plan](plan-admin-console-ac2.md)) pokazuje aplikacje suity; Connections pokazuje
**narzędzia zewnętrzne**, z których te aplikacje czytają.

**Zasada (właściciel, 2026-12-01, decyzja DS2 w `dbqm45/pdi` `docs/decyzje.md`): każda aplikacja działa sama**, jak Photoshop poza Adobe Creative Cloud. Połączenie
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
- Skąd dane: każda aplikacja odpowiada na podpisane żądanie konsoli (`GET /api/suite/connections`, podpis
  `X-DI-Signature` jak zdarzenia suity, adres aplikacji z `APP_URL_*`), zwracając tylko: narzędzie, stan, zakres
  jako liczby, kto połączył (nazwa), czas ostatniego pobrania. Nigdy tokenu ani adresu z tokenem.
- Bez odpowiedzi aplikacji wiersz mówi „stan nieznany” i dalej prowadzi do aplikacji. Odpowiedź jest dodatkiem w
  aplikacji: działa tylko z sekretem suity, a bez niego aplikacja nie ma tej trasy i niczego nie traci.
- Kolejność wdrożenia: konsola (z danymi statycznymi z konfiguracji: które aplikacje czego używają), potem
  odpowiedź DI Release i DI Definition, potem reszta.

### Krok 1 po stronie konsoli (zrobione)

`GET /admin/o/:org/connections`, pozycja „Connections” zaraz po „Applications”, dostęp jak na Applications (sesja
osoby z `di-admin:admin`, tylko organizacje z jej tokenu, inna: 404; agent nie dostaje sesji). Tylko odczyt: bez
formularzy poza wylogowaniem, bez wpisów w `admin_events`, bez żadnych żądań wychodzących (krok 1b dodaje tylko podpisane pytania o stan, niżej).

- Katalog stały w kodzie (`TOOLS` w `src/admin/connections.ts`), zgodny z tabelą „Jak jest dziś”. Sekcja na narzędzie,
  w niej tabela: Application, Used for (do czego i jak się łączy), Access (Read-only albo „Read and write” z tym, co
  zapisuje), State, Where to change it. Miro: „Not available”.
- „Manage in <aplikacja>” tylko z `APP_URL_<CLIENT_ID>` i ścieżki ustawień ze strony Applications (`settingsOf()` w
  `src/admin/apps.ts`): https albo http na localhost. DI Decision (tylko lokalnie, DA4), DI Channels (bez strony
  ustawień) i DI Agent Factory (bez aplikacji webowej, w CI repozytorium): tekst, gdzie to zmienić.
- Notka u góry: każda aplikacja ma swoje połączenia i działa sama; podłączenie Jiry w DI Release nie podłącza jej w DI
  Definition (przykład wybierany z katalogu); dostęp tylko do odczytu poza opisanymi wyjątkami.
- Karty liczone z katalogu, nie wpisane na sztywno: „Jira connected twice” (i „GitHub connected 3 times”: DI Release,
  DI Decision i DI Agent Factory łączą się osobno), „Access: read-only, 2 exceptions” (DI Decision na GitHubie, DI
  Channels w Slacku), „Not available: Miro”.
- Stan w każdym wierszu: „State not reported yet”. Szew na krok 1b: `ConnectionStateSource` (stany organizacji po
  kluczu `<aplikacja>:<narzędzie>`), wypełniony w kroku 1b.

### Krok 1b: stan od aplikacji

Kontrakt: `dbqm45/di-contract` 0.29.0, `contract/connections-summary.schema.json` (przypięty w `contract/`). Konsola pyta
`GET <APP_URL_<CLIENT_ID>>/api/suite/connections?organization=<alias>` z `X-DI-Timestamp` i
`X-DI-Signature: v1=HMAC-SHA256(sekret, "<timestamp>.<ścieżka z zapytaniem>")`, okno 5 minut. Sekret jest osobny dla
każdej pary aplikacja–konsola. Bez sekretu aplikacja tej trasy nie ma (404) i niczego nie traci.

**Po stronie konsoli (zrobione)**, `src/admin/connection-states.ts` (`applicationConnectionStates`, `reportingApps`,
`parseSummary`):

- Pytana jest tylko aplikacja z adresem `APP_URL_<CLIENT_ID>` (`safeBaseUrl`) i sekretem
  `CONNECTIONS_SECRET_<CLIENT_ID>` (co najmniej 32 znaki); za krótki sekret albo sekret bez adresu: ostrzeżenie przy
  starcie (nazwa zmiennej, nie wartość). Adres nigdy z żądania. Dziś `CONNECTIONS_SECRET_DI_RELEASE`,
  `CONNECTIONS_SECRET_DI_DEFINITION`, `CONNECTIONS_SECRET_DI_DECISION` i `CONNECTIONS_SECRET_DI_CHANNELS`.
- Równolegle do wszystkich aplikacji, 3 s, bez przekierowań, odpowiedź do 256 KB. Odpowiedź sprawdzana strukturalnie
  ze schematem (test trzyma wyliczenia w kodzie równe przypiętej kopii); `app` musi być pytaną aplikacją,
  `organization` pytanym aliasem.
- Wiersz: stan zgłoszony (connected, not_connected, error, expired) z zakresem, kto połączył i ostatnim pobraniem;
  narzędzie niezgłoszone: „Not reported by the application”; nieudane żądanie: „State unknown: <krótki powód>”
  (brak odpowiedzi w czasie, 404 = aplikacja tego nie zgłasza, 401 = podpis odrzucony, odpowiedź niezgodna), nigdy
  treść odpowiedzi; aplikacja niepytana: „State not reported yet”. Karta „N connections need attention” (error, expired).
- Pamięć podręczna 60 s na organizację, także dla porażek; strona renderuje się, gdy wszystkie aplikacje zawiodą.

**Po stronie aplikacji** (ich repozytoria), ta sama wartość co `CONNECTIONS_SECRET_<CLIENT_ID>` w konsoli:

- ShipScope (DI Release): `SUITE_CONNECTIONS_SECRET`; GitHub i Jira per przestrzeń.
- DI Definition: `CI_SUITE_CONNECTIONS_SECRET`; Jira, Confluence, Figma, OpenAPI.
- DI Decision: odbiornik pdi (`APP_URL_DI_DECISION` = jego adres), `PDI_SUITE_CONNECTIONS_SECRET` z
  `PDI_SUITE_ORGANIZATION`; GitHub z konfiguracji uruchamiania faz i ostatnich uruchomień (401/403 = expired).
- DI Channels: `SUITE_CONNECTIONS_SECRET` z `SUITE_ORGANIZATION`; Slack z wyników ostatnich wywołań API Slacka
  (odrzucony token = expired), liczba kanałów z `DI_CHANNELS_WORKSPACES`.

DI Decision i DI Channels obsługują jedną organizację suity na instalację: inna dostaje pustą listę. DI Agent Factory
nie ma usługi, którą konsola mogłaby zapytać (działa w CI repozytoriów), więc jego wiersz zostaje „State not reported
yet”.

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

## Decyzje właściciela (2026-12-01)

1. Krok 1 w tej postaci (przegląd z linkami, stan od aplikacji tylko wtedy, gdy aplikacja jest w suicie): **tak**.
2. Krok 2 („połącz raz”): **później**, gdy będzie wiadomo, ile organizacji i jak często zgody wygasają.
3. Miro: **pokazywać** jako „niedostępne”, dopóki żadna aplikacja go nie czyta.
