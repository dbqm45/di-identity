# di-identity

DI Identity — usługa tożsamości Delivery Intelligence Suite (krok 14 planu budowy suity, ADR 17 w `dbqm45/pdi`
`docs/17-tozsamosc-suity.md`). Jeden wystawca tokenów dla wszystkich aplikacji suity: **Keycloak 26** z realmem
`suite`, organizacje klientów, osoby logujące się przez dostawcę klienta (na start Google, DI2), uprawnienia do
produktów jako role klientów i agenci jako osobne podmioty z właścicielem (DI4). Repo powstało z
`dbqm45/di-service-template` (TypeScript + Fastify + Postgres, DA4); hosting: Hetzner Cloud (DA4a).

## Co jest w repo

| Część | Pliki | Co robi |
|---|---|---|
| Stan realmu | `keycloak/suite.json` | aplikacje suity (klienci OIDC) z rolami, które dostają e-mail (DI3), czas życia tokenów osoby (5 min) i agenta (10 min), dostawcy tożsamości |
| Klienci publiczni | `keycloak/suite.json` (`publicClients`) | narzędzia logujące osobę na jej komputerze, bez sekretu, z PKCE: `di-decision-mcp` dla zdalnego serwera MCP pdi (Claude Code, port zwrotny 33418); token tylko z rolami i odbiorcą `di-decision`, bez e-maila; jedyny zakres opcjonalny to `offline_access` (klienci MCP o niego proszą), z sesją offline do 24 h bez użycia i najwyżej 14 dni; zamiast dynamicznej rejestracji klientów; `di-quality-cli` dla polecenia `qa login` DI Quality: kod urządzenia wpisywany w przeglądarce (RFC 8628, działa też przez SSH), bez przekierowania, token tylko z rolami i odbiorcą `di-quality`, bez e-maila i bez `offline_access` (logowanie trwa tyle, co sesja realmu); `di-agent-factory-cli` dla polecenia `tf login` DI Agent Factory: kod urządzenia jak wyżej, token tylko z rolami i odbiorcą `di-decision` (API do odczytu i MCP pdi) oraz dodatkowymi odbiorcami bez żadnej roli (`extraAudiences`): `di-identity` (AN16: macierz uprawnień agentów) i `di-definition` (AN12: przyjęte ustalenia historyjki dla intake tf), bez e-maila, z `offline_access` i sesją offline jak `di-decision-mcp` (24 h bez użycia, najwyżej 14 dni) |
| Klienci gatewaya modelu | `keycloak/suite.json` (`modelClients`) | token, który aplikacja pokazuje gatewayowi modelu organizacji (AN14, uwierzytelnienie „token suity”): `di-definition-model` dla DI Definition, `di-channels-model` dla DI Channels, `di-quality-model` dla `qa --assist` (token wydaje poleceniu `qa` DI Quality, bo `qa` nie ma sekretu), `di-decision-model` dla drugiego przeglądu DI Decision (token wydaje przebiegowi fazy fabryki agentów odbiornik pdi); konto usługowe bez żadnej roli (rolę dodaną ręcznie `configure` usuwa), bez pełnego zakresu, tylko zakres `basic` (bez adresu serwera z `service_account`), odbiorca `di-model-gateway`, a z zakresem `model-gateway-<alias>` także `di-model-gateway:<alias>` jednej organizacji (krok 8a [planu](docs/plan-model-wielu-firm.md); zakres zakłada `configure` dla każdej organizacji i `org create` dla nowej, prosić o niego mogą tylko klienci modelu), więc żadna usługa suity go nie przyjmie; sekret jak pozostałe w `npm run identity -- secrets` (`SUITE_CLIENT_SECRET_DI_DEFINITION_MODEL`, `SUITE_CLIENT_SECRET_DI_CHANNELS_MODEL`, `SUITE_CLIENT_SECRET_DI_QUALITY_MODEL`, `SUITE_CLIENT_SECRET_DI_DECISION_MODEL`) |
| Konfiguracja | `src/keycloak/configure.ts` | doprowadza Keycloak do stanu z `suite.json`; można uruchamiać wielokrotnie; nie usuwa organizacji, osób ani agentów |
| Agenci i organizacje | `src/keycloak/agents.ts` | organizacja z domeną; agent: klient `agent-<persona>-<organizacja>` z kontem usługowym, właścicielem, celem, datą przeglądu (90 dni), `private_key_jwt`, rolami (nigdy `admin`); wyłączenie agenta i wszystkich agentów organizacji (AN6) |
| Osoby | `src/keycloak/people.ts` | dodanie osoby do organizacji i nadanie albo odebranie roli w produkcie (po e-mailu, nazwie użytkownika albo `sub`); odmawia dla agentów |
| Polecenia | `src/cli.ts` | administracja do czasu Admin Console (AC1) |
| Usługa | `src/` z szablonu | `GET /health`, `GET /api/me`; tu dojdzie API Admin Console (krok 14b) |
| Motyw logowania | `keycloak/themes/suite/`, `keycloak/Dockerfile` | strony logowania Keycloak w wyglądzie suity („Soft: logowanie”, krok 8 redesignu, [plan](docs/plan-motyw-logowania.md)): strona z adresem e-mail, błąd, wylogowanie, kod urządzenia; obraz `ghcr.io/dbqm45/di-identity-keycloak` z tymi samymi tagami co usługa |
| Wdrożenie | `compose.yaml`, `Caddyfile`, `deploy/` | Keycloak, usługa, jeden Postgres z dwiema bazami, Caddy z TLS; konsola i API administracyjne Keycloak niedostępne z zewnątrz |

Aplikacje (klienci) w `keycloak/suite.json`: `di-decision`, `di-definition`, `di-release`, `di-release-control`,
`sprintdeck`, `di-channels`, `di-admin`, `di-identity`. **`sprintdeck`** (od 2026-11-26, pokój planowania z agendy
„Discuss with team”, plan: dbqm45/pdi `docs/plan-pokoj-sprintdeck.md`): rola `member`, bez e-maila. Sprintdeck sam
prowadzi logowanie (kod z PKCE, zakres `openid`) i przekazuje ID token do Supabase Auth (`grant_type=id_token`), bo
logowanie przekierowaniem w Supabase Auth zawsze prosi o zakres `email`, którego realm tej aplikacji nie da (DI3).
Adres przekierowania: `REDIRECT_SPRINTDECK=<adres sprintdecka>/auth/suite/callback`.

## Co niesie token (sprawdzone na Keycloak 26.4.7, 2026-11-23)

| Roszczenie | Osoba | Agent |
|---|---|---|
| `sub` | identyfikator osoby w suicie | identyfikator agenta (konto usługowe) |
| `azp` | klient aplikacji, której wydano token | `agent-<persona>-<organizacja>` |
| `organization` | tylko gdy żądanie tokenu prosi o `organization:*` (zakres wbudowany `organization`): obiekt po aliasie z rolami z grup organizacji, np. `{"acme": {"resource_access": {"di-release": {"roles": ["editor"]}}, "groups": […]}}` (Keycloak 26.7.5, [plan](docs/plan-role-per-organizacja.md)) | tak samo; agent prosi o `organization:*` w `client_credentials` |
| `resource_access.<aplikacja>.roles` | role w danej aplikacji; w tokenie dostępu i w ID tokenie (dla aplikacji, które czytają role z ID tokenu, np. DI Release Control) | role nadane agentowi |
| `kind`, `owner` | brak | `agent` i `sub` właściciela |
| `email` | tylko dla aplikacji z `email: true` (DI3) | nigdy (szablon go pomija) |
| `preferred_username` | nazwa użytkownika; osoba od dostawcy (Google) ma `<dostawca>.<sub>`, nigdy e-mail | `service-account-agent-…` |

Dlaczego tak (sprawdzone 2026-11-25 na Keycloak 26.4.7, dostawca OIDC bez `preferred_username`, jak Google): bez
ustawień Keycloak nadaje osobie od dostawcy nazwę użytkownika równą e-mailowi, a ta trafia do każdej aplikacji jako
`preferred_username` — także do tych bez e-maila (DI3). `configure` dodaje dostawcy mapper `username from subject`
(`${ALIAS}.${CLAIM.sub}`, synchronizacja przy każdym logowaniu, więc wcześniejsze nazwy-e-maile zmieniają się przy
następnym logowaniu) i odbiera osobie prawo zmiany nazwy użytkownika (profil użytkownika realmu: edycja tylko admin;
wcześniej formularz pierwszego logowania pozwalał wpisać tam e-mail).

Keycloak dopisuje do `aud` każdą aplikację, w której podmiot ma role. Dlatego szablon przyjmuje token osoby tylko
wtedy, gdy `azp` wskazuje tę aplikację (albo klienta z `OIDC_AUTHORIZED_PARTIES`).

## API dla innych aplikacji suity

`GET /api/people?email=<adres>` zwraca osobę z suity z tym zweryfikowanym adresem e-mail: `{ sub, name, organizations }`
(404, gdy nie ma dokładnie jednej takiej osoby; agentów nigdy).

`GET /api/people/<sub>` w drugą stronę: osoba po identyfikatorze, razem ze zweryfikowanym adresem e-mail:
`{ sub, name, email, organizations }`. Jest tylko dla aplikacji, które mogą znać e-mail, czyli klientów z `email: true`
w `keycloak/suite.json` (DI3, dziś DI Channels). Inna aplikacja, nawet z rolą `people-reader`, dostaje 403. Konto bez
zweryfikowanego adresu, wyłączone albo agent daje 404. Po co: pdi przy „Ask team” (DI Team T6) wysyła do DI Channels
tylko `sub` zapytanej osoby, a DI Channels sam szuka jej użytkownika w Slacku po e-mailu. E-mail nie przechodzi więc
przez pdi. Tylko dla tokenu konta usługowego aplikacji z listy
`OIDC_SERVICE_CLIENTS` z rolą `di-identity:people-reader` (na start DI Channels: osoba ze Slacka → osoba w suicie).
Usługa czyta użytkowników kontem usługowym klienta `di-identity`; role w `realm-management` nadaje `configure`
(`serviceRoles` i `identityServiceAccount` w `keycloak/suite.json`). Włącza je `DI_IDENTITY_CLIENT_SECRET`.

`GET /api/suite/applications?organization=<alias>&sub=<id osoby>` (kontrakt 0.38.0,
`contract/applications.schema.json`) zwraca aplikacje suity dla jednej osoby w organizacji: Admin Console na początku
(adres jej strony startowej z `ADMIN_PUBLIC_URL`, gdy konsola jest włączona), potem aplikacje z `keycloak/suite.json`
włączone w tej organizacji, każda z nazwą, adresem strony (jak w przełączniku konsoli, wyżej) i `access`: czy osoba ma
w niej jakąkolwiek rolę w tej organizacji (z grup ról organizacji; role z całego realmu się nie liczą). Z tej listy
inne aplikacje rysują przełącznik aplikacji jak w Admin Console (decyzja W5 planu redesignu w `dbqm45/pdi`). 404, gdy
osoba nie należy do organizacji; nigdy e-maila ani nazw ról. Tylko dla tokenu konta usługowego aplikacji z listy
`OIDC_SERVICE_CLIENTS` z rolą `di-identity:applications-reader`; `configure` nadaje ją kontom usługowym DI Decision,
DI Release, DI Definition, DI Release Control, Sprintdecka i DI Quality (`serviceRoles`), więc każda z nich musi też być na tej liście.

`GET /api/suite/model-connection?organization=<alias>` (kontrakt 0.40.0, `contract/model-connection.schema.json`,
AN14 krok 2, decyzja DS5) zwraca połączenie organizacji z jej modelem, ustawione na stronie AI model w Admin Console:
adres gatewaya albo API dostawcy, sposób uwierzytelnienia (`suite_token` albo `app_key`), wykryty protokół (`openai`
albo `anthropic`), model domyślny i opcjonalnie szybki, ostatni odczyt listy i ostatnie sprawdzenie każdego wybranego
modelu. Nigdy klucza (DS2). 404, gdy organizacja go nie ustawiła: aplikacja bierze wtedy własne zmienne środowiska.
Tylko dla tokenu konta usługowego z listy `OIDC_SERVICE_CLIENTS` z rolą `di-identity:model-connection-reader`;
`configure` nadaje ją kontom usługowym DI Definition (pierwsza aplikacja kroku 3), DI Channels (druga), DI Quality
(trzecia: przekazuje połączenie poleceniu `qa` dla `qa scenario draft --assist`) i DI Decision (czwarta: przekazuje
je drugiemu przeglądowi wymagań i architektury w przebiegu fazy fabryki agentów).

`GET /api/suite/agent-permissions?organization=<alias>` (kontrakt 0.45.0, `contract/agent-permissions.schema.json`,
AN16 krok 2, plan `docs/plan-an16-uprawnienia-agentow.md` w `dbqm45/pdi`) zwraca macierz uprawnień agentów organizacji:
agent → system → poziom (`none`, `read`, `propose`, `execute`), z wierszem `*` dla pozostałych agentów. 404, gdy
organizacja jej nie ma: agenci działają wtedy jak dotąd, według polityki repozytorium. Czytają ją osoba albo agent tej
organizacji (token wymienia organizację; inna organizacja albo alias, którego nie ma, to ta sama odmowa 403) oraz konto
usługowe z listy `OIDC_SERVICE_CLIENTS` z rolą `di-identity:agent-permissions-reader` (`configure` nadaje ją DI
Decision na krok 4). Osoba czyta ją tokenem `tf login` (klient `di-agent-factory-cli`, `tf update` w kroku 3): ta
trasa, i tylko ona, przyjmuje token tego klienta, który ma DI Identity jako drugiego odbiorcę bez ról. Zmienia ją tylko
administrator organizacji w Admin Console (Agents → Permissions, niżej); API nie ma zapisu.

Role tylko dla kont usługowych innych aplikacji (`serviceOnlyRoles` przy kliencie) `configure` tworzy razem z klientem,
ale konsola administratora ich nie pokazuje i nie nadaje ich osobom ani agentom. Dziś dwie:
`di-decision:decisions-reader` dla konta usługowego DI Definition. Służy do kopii indeksu decyzji suity z API pdi
(`GET /api/v1/decisions/changes`, DA4). `di-definition:items-reader` dla konta usługowego DI Quality: kryteria
akceptacji historyjki z DI Definition obok ostatnich wyników testów, które je nazywają (krok Q4 planu
`docs/plan-quality-service.pl.md` w `dbqm45/qa-platform`).

## Admin Console (AC1)

`/admin` — ekran administratora organizacji klienta ([plan](docs/plan-admin-console.md)): ludzie organizacji z rolami
w produktach (dodanie po e-mailu osoby, która raz się zalogowała i nie jest w innej organizacji — w pozostałych przypadkach
jedna odmowa, która nie mówi dlaczego, i link zaproszenia; usunięcie; nadanie i odebranie roli), agenci
organizacji (wyłączenie, włączenie, wyłącznik wszystkich — AN6; ich uprawnienia — AN16, niżej), aplikacje suity
(AC2, niżej), połączone narzędzia (Connections, niżej) i dziennik zmian (`admin_events`, kto i co zmienił).
Logowanie przez suitę klientem `di-admin` (kod z PKCE). Każda osoba z organizacji trafia na stronę startową suity
`/admin/o/<organizacja>` („Your apps”: aplikacje włączone w organizacji, w których ma rolę, z linkiem z
`APP_URL_<CLIENT_ID>`; „More in the suite”: reszta, bez dostępu). Administrator widzi nad nimi „First steps”
([plan](docs/plan-administrator-firmy.md), krok 5). To lista liczona przy każdym otwarciu ze stanu organizacji, bez
własnej tabeli: drugi administrator, zaproszenie zespołu (bez własnego logowania firmy z uwagą o Test users w Google,
D7), aplikacje i role, logowanie firmy (tylko z domeną), model AI (każda organizacja od kroku 8f, luka I3 zamknięta)
i Slack (tylko z włączonym i dostępnym DI Channels). Każdy punkt ma link i stan. Lista znika, gdy wszystko jest
zrobione. Strony konsoli i każda zmiana wymagają
`di-admin:admin` w danej organizacji (bez tej roli: 403 z linkiem do strony startowej); widać tylko organizacje ze
swojego tokenu; agent nie dostaje sesji; ostatni administrator organizacji nie odbierze sobie tej roli i nie usunie siebie.
Rola jest sprawdzana w Keycloaku także w trakcie sesji: przy każdej zmianie na nowo, a przy otwarciu strony z odczytu
nie starszego niż 60 s. Odebrana w konsoli kończy dostęp od razu, odebrana poleceniem najpóźniej po 60 s; osoba usunięta
z organizacji nie otworzy też strony startowej. Gdy Keycloak nie odpowiada, konsola odmawia (503). Nowa rola działa od
następnego logowania ([plan](docs/plan-administrator-firmy.md), krok 2).
Sesje w Postgresie (`admin_sessions`, tylko skrót ciasteczka, 12 h); każda zmiana wymaga tokenu formularza i nagłówka
Origin z tej konsoli. Działanie usuwające najpierw pyta na osobnej stronie (GET pod ten sam adres). Strony bez
JavaScriptu, w wyglądzie suity: `src/admin/design/` to przypięta kopia `design/` z `dbqm45/di-contract`
(`tools/design-pin.json`, `npm run design:sync`/`design:check`; nie edytuj jej tutaj) — tokeny, wspólne klasy `dis-*`
(`components.css`), znaki aplikacji, ikony i czcionka Inter. Konsola podaje z `/admin/assets/` jeden arkusz (tokeny,
wspólne klasy, potem własny `src/admin/assets/console.css` z klasami `ac-*`), czcionkę i znaki; ikony wstawia w HTML
([plan](docs/plan-admin-console-wyglad.md)). Na telefonie (poniżej 1024 px) menu boczne
zwija się pod przycisk Menu (pole wyboru z etykietą, bez skryptu); na szerszym ekranie jest zawsze otwarte.

Zmiany robi konto usługowe `di-identity`. Najmniejszy zestaw ról, który przechodzi test na Keycloak 26.4.7
(2026-11-25): `view-users`, `query-users`, `manage-users`, `view-clients`, `manage-clients` i **`manage-realm`** —
API organizacji odpowiada 403 bez `manage-realm`, nawet na odczyt. To szerokie uprawnienie (ustawienia całego realmu),
więc sekret klienta `di-identity` trzeba chronić jak hasło administratora Keycloak.

Włączenie: `ADMIN_CLIENT_SECRET` (albo `SUITE_CLIENT_SECRET_DI_ADMIN` z `secrets`), `KEYCLOAK_URL`, sekret
`di-identity`; w realmie adres `REDIRECT_DI_ADMIN=<ADMIN_PUBLIC_URL>/*` przed `configure`. Lokalnie:
`http://127.0.0.1:3200/admin`. Pierwszego administratora organizacji właściciel zaprasza poleceniem
`npm run identity -- org invite-admin <alias>` ([plan](docs/plan-administrator-firmy.md), krok 7). Polecenie wypisuje
jednorazowy link z rolą `di-admin:admin`, ważny 7 dni. Osoba loguje się nim raz przez suitę i od razu jest
administratorem tej organizacji. Nie trzeba jej wcześniej dodawać ani nadawać roli. Link jest zwykłym zaproszeniem
konsoli z autorem „Suite owner”, więc w bazie zostaje tylko jego skrót, a administrator organizacji widzi go na stronie
Invitations i może go odwołać. W odróżnieniu od zaproszeń osób nie zależy od tego, czy autor jest administratorem,
bo organizacja go jeszcze nie ma. Polecenie potrzebuje bazy usługi (`DATABASE_URL`, `DATABASE_SSL`) i adresu konsoli
(`ADMIN_PUBLIC_URL`). Dawna droga (`org add-member` po pierwszym logowaniu i
`role grant di-admin:admin <osoba> --org <alias>`) działa dalej.

### Zaproszenia linkiem (AC1b.1)

Strona **Invitations** ([plan](docs/plan-admin-console-ac1b.md)): admin wybiera role w produktach i dostaje link
`<ADMIN_PUBLIC_URL>/admin/join/<token>`. Konsola pokazuje go tylko raz, a admin wysyła go sam, bo poczty jeszcze nie ma.
Link działa raz i przez 7 dni, a otwarte zaproszenie można odwołać. W bazie (`admin_invitations`) jest tylko skrót
tokenu, bez e-maila zaproszonego (DI3). Osoba otwiera link i loguje się przez suitę: Google albo dostawcę
organizacji, nigdy hasłem (DI1). Wtedy trafia do organizacji i dostaje role z zaproszenia, których jeszcze nie miała.
Agent zaproszenia nie przyjmie. Link działa tylko dopóty, dopóki jego autor jest administratorem tej organizacji;
potem lista pokazuje przy nim „not valid”. W dzienniku są `invitation_created`, `invitation_revoked` i `invitation_accepted`
(z osobą, która przyjęła). Uwaga przy wdrożeniu: `Caddyfile` blokuje z zewnątrz całe `/admin`, które jest też
ścieżką konsoli Keycloak. Konsola i linki zaproszeń działają więc lokalnie albo przez tunel, dopóki hosting nie
dostanie dla nich osobnej domeny.

### Aplikacje suity (AC2, krok 1)

Strona **Applications** (`/admin/o/<organizacja>/apps`, [plan](docs/plan-admin-console-ac2.md)), tylko do odczytu, z
tym samym dostępem co pozostałe strony konsoli. Jedna karta na klienta produktu z `keycloak/suite.json` (bez
`di-identity`):
- nazwa i jednozdaniowy opis (pole `description` w `suite.json`, którego `configure` nie wysyła do Keycloak);
- role klienta, a przy każdej liczba osób i agentów tej organizacji, które ją mają. Konsola czyta to po roli, a nie po
  osobie (`roleHolders()` w `src/admin/directory.ts`), do 5000 posiadaczy roli w całym realmie;
- klienci publiczni tej aplikacji, np. `di-decision-mcp` przy DI Decision;
- połączenia przez DI Identity z `serviceRoles`, np. „DI Channels can read from DI Identity (role people-reader)”;
- link „Open settings” do ustawień aplikacji.

Adres linku pochodzi tylko z konfiguracji: `APP_URL_<CLIENT_ID>` (np. `APP_URL_DI_RELEASE`, nazwy jak przy
`REDIRECT_…`) plus stała ścieżka ustawień danej aplikacji. Linkiem zostaje tylko adres https, a http tylko na
localhost. Inny adres albo jego brak daje napis „Address not configured”. DI Decision nie ma linku „Open settings”, bo jego
`APP_URL_DI_DECISION` to odbiornik zdarzeń (tam konsola pyta o połączenia i model operacyjny), a konsola DI Decision ma
osobny adres. DI Channels też nie, bo ustawia się go w Slacku.

Przełącznik aplikacji (siatka w pasku górnym) i lista aplikacji dla innych aplikacji (niżej) biorą adres strony
z `PAGE_URL_<CLIENT_ID>`, a bez niej z `APP_URL_<CLIENT_ID>`, z tymi samymi warunkami (https, http tylko na
localhost). DI Decision i DI Channels mają stronę tylko z `PAGE_URL_…`: dla DI Decision to adres jego konsoli
(`PAGE_URL_DI_DECISION=https://<DECIDE_DOMAIN>`), nigdy odbiornik. Konsola nie trzyma sekretów ani stanu
połączeń innych aplikacji: sekrety podpisu, tokeny i stan połączeń zostają w każdej aplikacji, a strona do nich
odsyła. Oglądanie tej strony nie trafia do dziennika zmian.

**Pakiety** ([plan](docs/plan-admin-console-packages.md), zasady w `dbqm45/pdi` `docs/pakiety-suity.md`): na karcie
aplikacji „On”/„Off” i przycisk „Turn off”/„Turn on”, nad kartami pakiety (Release, Definition, Agentic delivery,
Quality gate) z tym, co organizacja ma włączone. „Włączona” znaczy tylko, że konsola oferuje role aplikacji ludziom
tej organizacji: aplikacja sama działa dalej (DS2). Organizacja bez wyboru ma włączone wszystko; baza pamięta tylko
wyłączone (`admin_applications_off`). DI Channels wymaga DI Definition lub DI Decision. Wyłączenie wymaga, by nikt z
organizacji nie miał roli w aplikacji (w grupach ról tej organizacji), a DI Admin Console jest zawsze włączona. Każda zmiana
idzie do dziennika (`app_turned_off`, `app_turned_on`).

**Aplikacje jednej organizacji** ([plan](docs/plan-administrator-firmy.md), krok 4, D2, D3): klient z
`singleOrganization: true` w `keycloak/suite.json` (pole nie trafia do Keycloak) obsługuje na razie tylko organizację
z `SUITE_ORGANIZATION` usługi. Inna organizacja widzi na jego karcie „Not available” z powodem, bez przycisku; nie da
się go włączyć, nadać w nim roli ani do niego zaprosić, a `GET /api/suite/applications` go pomija (kształt odpowiedzi
bez zmian). DI Channels jest niedostępny razem z nimi, gdy niedostępne są i DI Definition, i DI Decision. Rolę nadaną
wcześniej da się odebrać. Bez `SUITE_ORGANIZATION` i w tej organizacji wszystko działa jak dotąd. Gdy aplikacja
obsłuży wiele organizacji, pole znika w małym PR. Dziś pole ma tylko DI Decision, do czasu `PDI_REGISTRIES_PATH` na
serwerze; DI Definition obsługuje wiele organizacji od 0.5.0, więc DI Channels jest dostępny razem z nim.

### Połączone narzędzia (Connections, krok 1 i 1b)

Strona **Connections** (`/admin/o/<organizacja>/connections`, [plan](docs/plan-admin-console-connections.md)), w menu
zaraz po Applications, z tym samym dostępem i tylko do odczytu. Pokazuje narzędzia zewnętrzne, z których czytają
aplikacje suity: GitHub, Jira, Confluence, Figma, OpenAPI (SwaggerHub), Slack i Miro („Not available”, bo żadna
aplikacja go jeszcze nie czyta). Każda aplikacja ma swoje połączenie i działa sama, także poza suitą (DS2), więc
konsola nic za nią nie przechowuje. Katalog jest stały, w kodzie (`TOOLS` w `src/admin/connections.ts`).
- Wiersz na aplikację przy narzędziu: do czego go używa i jak się łączy, dostęp (odczyt; wyjątki z zapisem: DI Decision
  uruchamia przebiegi GitHub Actions, DI Channels pisze w Slacku), stan i miejsce zmiany.
- Link „Manage in <aplikacja>” powstaje tylko z `APP_URL_<CLIENT_ID>` i ścieżki ustawień ze strony Applications.
  DI Decision, DI Channels i DI Agent Factory (bez aplikacji webowej) dostają tekst, gdzie to zmienić.
- Karty podsumowania liczone z katalogu: narzędzie połączone przez kilka aplikacji osobno (Jira dwa razy, GitHub trzy),
  „Access: read-only, N exceptions” i narzędzia niedostępne.
- Stan (krok 1b, `src/admin/connection-states.ts`): konsola pyta aplikację tylko wtedy, gdy ma jej adres
  `APP_URL_<CLIENT_ID>` (https, http tylko na localhost) i wspólny sekret `CONNECTIONS_SECRET_<CLIENT_ID>` (co najmniej
  32 znaki; dziś `CONNECTIONS_SECRET_DI_RELEASE`, `CONNECTIONS_SECRET_DI_DEFINITION`, `CONNECTIONS_SECRET_DI_DECISION` i
  `CONNECTIONS_SECRET_DI_CHANNELS`; DI Decision i DI Channels mają adres `APP_URL_…` tylko do tego pytania, bez linku do ustawień). Żądanie
  `GET <adres>/api/suite/connections?organization=<alias>` z `X-DI-Timestamp` i
  `X-DI-Signature: v1=HMAC-SHA256(sekret, "<timestamp>.<ścieżka z zapytaniem>")` (kontrakt 0.29.0,
  `contract/connections-summary.schema.json`); równolegle do wszystkich, 3 s, bez przekierowań, odpowiedź do 256 KB.
  Ta sama wartość sekretu trafia do aplikacji: ShipScope `SUITE_CONNECTIONS_SECRET`, DI Definition
  `CI_SUITE_CONNECTIONS_SECRET`.
- Odpowiedź jest sprawdzana ze schematem i musi nazywać pytaną aplikację i organizację. Kolumna State pokazuje stan
  (Connected z zielonym znakiem, Error i Expired z tekstem błędu, Not connected na szaro), zakres („12 repositories”),
  kto połączył i ostatnie pobranie. Narzędzie, którego aplikacja nie zgłasza: „Not reported by the application”.
  Nieudane żądanie: „State unknown: <powód>” (brak odpowiedzi w czasie, 404 = aplikacja tego nie zgłasza, 401 = podpis
  odrzucony, odpowiedź niezgodna), nigdy treść odpowiedzi. Aplikacje bez adresu albo sekretu nie są pytane („State not
  reported yet”). Karta „N connections need attention” liczy błędy i wygasłe zgody.
- Odpowiedzi są trzymane w pamięci 60 s na organizację (także nieudane), więc odświeżanie strony nie obciąża aplikacji.
- **Sekcja Connected** w menu bocznym (tylko dla administratora organizacji, na każdej stronie konsoli i na stronie
  startowej): każde narzędzie, którego używa jakaś aplikacja, z logo i jednym stanem z ostatniego odczytu: Attention
  (któraś aplikacja zgłasza błąd albo wygasłą zgodę), Connected, Unknown, albo przygaszone „Connect”, gdy żadna nie jest
  połączona. Wiersz prowadzi do sekcji narzędzia na stronie Connections. Odczyt jest trzymany 5 minut na organizację:
  starszy pokazuje się od razu i odświeża w tle, strona Connections zawsze czyta na nowo i zostawia odczyt menu. Logo z
  [simple-icons](https://github.com/simple-icons/simple-icons) (CC0) w `src/admin/assets/logos/`; Slacka tam nie ma, więc
  ma kafelek z inicjałami.

### Operating model (AC3)

Strona `/admin/o/<org>/operating-model` (`docs/plan-admin-console-ac3.md`, `src/admin/operating-model.ts`): kto
decyduje przy każdym typie decyzji DI Decision i kto go zastępuje. Model trzyma pdi; konsola czyta go przy każdym
otwarciu strony i nie ma kopii.

- Wymaga `APP_URL_DI_DECISION` i `OPERATING_MODEL_SECRET_DI_DECISION` (co najmniej 32 znaki, inny niż
  `CONNECTIONS_SECRET_DI_DECISION`; ta sama wartość w pdi jako `PDI_SUITE_ADMIN_SECRET`). Bez nich strona mówi, że DI
  Decision nie jest połączone. Żądania `GET`/`PUT <adres>/api/suite/operating-model?organization=<alias>` z
  `X-DI-Signature: v1=HMAC-SHA256(sekret, "<timestamp>.<METODA>.<ścieżka z zapytaniem>.<treść>")` (kontrakt od 0.36.0,
  `contract/operating-model.schema.json`); 3 s, bez przekierowań, odpowiedź do 256 KB, sprawdzana ze schematem.
- Zmienia tylko osoba z `di-decision:admin` w tej organizacji (sprawdzane w katalogu przy każdej zmianie); reszta
  widzi stronę do odczytu. Do wyboru są osoby z `di-decision:editor` albo `di-decision:admin`.
- Jeden formularz na regułę: domyślna i reguły typów (dodanie, zmiana, usunięcie). Konsola składa cały nowy model,
  sprawdza go (zastępca nigdy nie jest decydentem tej samej reguły) i wysyła z `base` = `updated_at`, które widziała;
  równoległa zmiana to 409. pdi sprawdza model jeszcze raz i zapisuje autora; konsola wpisuje
  `operating_model_changed` do Change log.
- Model z `PDI_OPERATING_MODEL` albo zły plik: strona pokazuje go bez formularzy, z powodem od pdi.
  W logu tylko aplikacja, organizacja i powód; nigdy sekret ani podpis.

Nic z tej strony nie trafia do dziennika zmian.

### Channels (AC4)

Strona `/admin/o/<org>/channels` (`docs/plan-admin-console-ac4.md`, `src/admin/channels-settings.ts`): jak DI Channels
powiadamia ludzi w Slacku. Ustawienia trzyma DI Channels (plik w swoim katalogu stanu); konsola czyta je przy każdym
otwarciu strony i nie ma kopii.

- Wymaga `APP_URL_DI_CHANNELS` i `CHANNELS_ADMIN_SECRET_DI_CHANNELS` (co najmniej 32 znaki, inny niż
  `CONNECTIONS_SECRET_DI_CHANNELS`; ta sama wartość w DI Channels jako `SUITE_ADMIN_SECRET`). Żądania `GET`/`PUT
  <adres>/api/suite/channels-settings?organization=<alias>`, podpisane jak przy Operating model (kontrakt 0.37.0,
  `contract/channels-settings.schema.json`); te same limity (3 s, bez przekierowań, 256 KB, sprawdzenie schematem).
- Na górze stan instalacji w Slacku: przestrzeń, token odrzucony przez Slacka, uprawnienia z manifestu, których token
  nie ma, i skąd przestrzeń pochodzi (kontrakt 0.43.0, `slack.source`):
  - ze środowiska DI Channels (`SLACK_BOT_TOKEN`): link do ponownej instalacji w Slacku i przycisk „Move it to the
    console” (ta sama przestrzeń zainstalowana z konsoli, token trzyma wtedy DI Channels);
  - z konsoli: kto i kiedy ją podłączył, „Connect Slack again” przy wygasłym tokenie lub brakujących uprawnieniach
    oraz „Disconnect Slack” (strona potwierdzenia, potem `DELETE /api/suite/slack-install`, DI Channels unieważnia
    token);
  - organizacja, której DI Channels jeszcze nie obsługuje (404 na odczyt ustawień): „Connect Slack” bez zasad.
- „Connect Slack” (krok 4 planu wielodostępności DI Channels, `docs/plan-wielodostepnosc.md` w dbqm45/di-channels)
  wysyła podpisane `POST <adres>/api/suite/slack-install?organization=<alias>` z osobą (`by`: imię i id, bez e-maila).
  DI Channels oddaje adres autoryzacji w Slacku z jednorazowym `state` (10 minut); konsola sprawdza, że to adres
  `https://slack.com/oauth/v2/authorize?` dla tej organizacji, i pokazuje stronę z linkiem „Continue in Slack”, bo jej
  polityka treści (`form-action 'self'`) nie pozwala przekierować formularza poza konsolę. Slack wraca do DI Channels,
  a ten odsyła przeglądarkę na stronę *Channels* z kodem wyniku (`?slack=connected`, `cancelled`, `failed`,
  `other_organization` albo `taken`); strona pokazuje do znanego kodu własny, stały tekst (`SLACK_RESULTS`), inny
  kod pomija. Odmowę DI Channels (np. 409 bez `SLACK_CLIENT_ID`) konsola pokazuje z jego krótkim powodem.
- Podłącza i odłącza tylko osoba z `di-channels:admin` w organizacji, w której DI Channels jest włączony; konsola
  wpisuje `channels_slack_connect_started` i `channels_slack_disconnected` do Change log (bez tokenu i adresu).
- Pod nim zasady: godziny ciszy (od, do, weekendy, strefa), zatwierdzający zapasowy (do wyboru osoby z
  `di-decision:editor` albo `di-decision:admin`), obserwowane kanały i osobne przełączniki propozycji problemów i
  decyzji. Pole ustawione w środowisku DI Channels jest tylko do odczytu i konsola go nie wysyła.
- Zmienia tylko osoba z `di-channels:admin` w tej organizacji (sprawdzane w katalogu przy każdej zmianie). Konsola
  wysyła tylko wtedy, gdy coś się zmieniło, z `base` = `updated_at`, które widziała (równoległa zmiana to 409), i
  wpisuje `channels_settings_changed` z listą zmienionych pól do Change log. Bez katalogu stanu w DI Channels strona
  pokazuje zasady bez formularza, z powodem.

### AI model (AN14, krok 2)

Strona `/admin/o/<org>/model` (decyzja DS5, kontrakt 0.40.0, `src/admin/model-connection.ts`): model, którego
aplikacje suity używają w tej organizacji — własny gateway organizacji albo API dostawcy. Połączenie trzyma DI Identity
(tabela `model_connections`, migracja `006`), bez klucza.

- Administrator konsoli podaje adres (https; http tylko na localhost, gdy konsola sama działa lokalnie; bez `/v1`,
  bez użytkownika, hasła i zapytania) i sposób uwierzytelnienia: token suity (gateway sprawdza token konta usługowego
  aplikacji kluczami JWKS suity) albo klucz w każdej aplikacji. Token suity to token osobnego klienta aplikacji z
  `modelClients` (np. `di-definition-model`): bez ról, z odbiorcą `di-model-gateway:<alias>` organizacji, o który
  aplikacja prosi zakresem `model-gateway-<alias>` (bez zakresu token nie ma odbiorcy); gateway sprawdza podpis, `iss`,
  `aud` i `azp`. Własny token usługowy aplikacji (z rolami w innych usługach suity) nigdy nie trafia do gatewaya.
- „Read the model list” i „Check the model” robi aplikacja, nie DI Identity: konto usługowe `di-identity` ma role
  administracyjne realmu, więc jego token nigdy nie wychodzi poza suitę, a usługa tożsamości nie łączy się z żadnym
  adresem podanym przez organizację. Konsola pyta po kolei aplikacje z `APP_URL_<CLIENT_ID>` i
  `MODEL_SECRET_<CLIENT_ID>` (co najmniej 32 znaki, inny niż pozostałe sekrety tej aplikacji dla konsoli; ta sama
  wartość w aplikacji) podpisanym `GET`/`POST <adres>/api/suite/model-connection/models|check|status?organization=<alias>`
  (5 s, sprawdzenie 60 s, bez przekierowań, 256 KB, sprawdzenie schematem). Aplikacja bez klucza do gatewaya
  (`reason: no_key`) przepuszcza kolejną. Protokół wynika z odpowiedzi na `GET <adres>/v1/models`; modele wybiera się
  tylko z odczytanej listy, a strona ostrzega, gdy gateway już ich nie wymienia.
- Sprawdzenie to jedno krótkie zapytanie z odpowiedzią w stałym kształcie JSON; płaci organizacja. Treść zapytania i
  odpowiedzi nie jest nigdzie zapisywana. Zostaje ostatni wynik dla każdego wybranego modelu.
- Inny adres czyści protokół, listę i wybrane modele. Każda zmiana z `base` = `updated_at` (równoległa zmiana to 409);
  do Change log trafiają `model_connection_changed`, `model_listed`, `model_models_chosen`, `model_checked`,
  `model_connection_removed`. Usunięcie pyta najpierw; aplikacje wracają wtedy do własnych ustawień.
- Krok 3: trasy ma DI Definition (od 0.1.93); dopóki żadna aplikacja ich nie ma, strona zapisuje adres, a odczyt
  listy mówi, że nie ma połączonej aplikacji.
- Krok 4: jak gateway organizacji ma przyjmować token suity (wydawca, JWKS, odbiorca `di-model-gateway:<alias>`,
  `azp`, czas trzymania kluczy) i sprawdzony przykład dla Envoy:
  [`docs/gateway-modelu.md`](docs/gateway-modelu.md).

### Uprawnienia agentów (AN16, krok 2)

Sekcja Permissions na stronie `/admin/o/<org>/agents` (kontrakt 0.45.0, `src/admin/agent-permissions.ts`, decyzje
1–8 planu `docs/plan-an16-uprawnienia-agentow.md` w `dbqm45/pdi`): co każdy agent może robić w każdym systemie.
Macierz trzyma DI Identity (tabela `agent_permissions`, migracja `008`, jedna na organizację).

- Wiersz to nazwa agenta, jak ma ją dziennik agentów (`agent.name` w `agent-audit-event`), albo `*` dla pozostałych;
  kolumna to system ze słownika dziennika (`target.system`: `repo`, `github`, `jira`, `slack`, aplikacje suity) plus
  `prod`; lista jest otwarta, pole „other system” dodaje kolumnę. Komórka to poziom albo „—” (brak wpisu: decyduje
  wiersz `*`, a bez niego `read`; `levelFor()`). Poziomy powyżej `none` to rodzaje akcji dziennika, więc wpis
  dziennika porównuje się z poziomem wprost.
- Jeden formularz zapisuje całą macierz z `base` = `updated_at` (równoległa zmiana to 409); taki sam formularz bez
  zmian nic nie zapisuje. Wiersz zachowuje właściciela, którego miał; konsola go nie ustawia. Każda komórka `execute`
  (agent działa bez czyjejkolwiek zgody) jest wymieniona nad tabelą i w Change log (`agent_permissions_changed`).
  Usunięcie pyta najpierw (`agent_permissions_removed`); agenci wracają wtedy do polityki repozytorium.
- Macierz tylko zaostrza politykę repozytorium (decyzja 5); egzekwuje ją hak fabryki tf (krok 3), a DI Decision pokazuje
  wpisy dziennika powyżej poziomu (krok 4). Zmiana macierzy nie jest decyzją w pdi (decyzja 8).

### Strona logowania bez hasła (DI1)

Osoby nie mają haseł, więc realm `suite` nie pokazuje formularza hasła. `configure` ustawia przepływ przeglądarki
`suite browser`, kopię wbudowanego `browser`: zostaje sesja (ciasteczko), `kc_idp_hint` i strona „najpierw e-mail”
organizacji z przyciskiem Google; w miejscu formularza hasła i drugiego składnika jest przekierowanie do Google. Adres
e-mail wpisany na pierwszej stronie prowadzi więc dalej do Google, nie do hasła, którego nikt nie ma. Bez
skonfigurowanego Google (`GOOGLE_CLIENT_ID`/`_SECRET`) przepływ nie jest zakładany. Logowania agentów
(`private_key_jwt`) i testów (`password` grant) to nie dotyczy.

### Domeny organizacji (krok 6, D4)

Na stronie **Sign-in** administrator dodaje domenę firmy ([plan](docs/plan-administrator-firmy.md), krok 6). Domena
czeka w bazie usługi (`admin_pending_domains`, migracja `007`), a konsola pokazuje rekord TXT do wpisania w DNS:
nazwa `_di-suite.<domena>`, wartość `di-suite-domain=<token>`. Po „Check” konsola pyta DNS systemowym resolverem
(3 s, dwie próby). Dopiero dokładnie ta wartość przenosi domenę do Keycloak, z `verified: true`; potem rekord można
usunąć z DNS. Domena kieruje logowanie wszystkich osób z tym adresem do dostawcy organizacji, więc bez dowodu firma
mogłaby przejąć cudzą domenę, także `gmail.com`. Domenę, którą ma już inna organizacja, konsola odrzuca jedną
odmową, która nie mówi, czyja jest. Tak samo przy „Check”, gdy ktoś potwierdził ją w międzyczasie. Na rekord czeka
najwyżej 10 domen naraz. Usunąć można domenę oczekującą albo potwierdzoną, której nie używa logowanie organizacji.
Domeny z `org create` zostają bez zmian (`verified: false`). Dziennik: `domain_requested`, `domain_confirmed`,
`domain_removed`.

### Logowanie przez dostawcę organizacji (AC1b.2)

Strona **Sign-in** ([plan](docs/plan-admin-console-ac1b.md)): admin organizacji podaje swojego dostawcę OpenID Connect,
czyli wystawcę, identyfikator i sekret klienta, i wybiera jedną z domen organizacji. Konsola tworzy w Keycloaku
dostawcę `org-<alias>`, powiązanego z organizacją i tą domeną. Przy logowaniu najpierw po nazwie osoby z tej domeny
trafiają do niego (osoba z własnym hasłem w Keycloak — w suicie tylko konta testowe — idzie dalej do Google).
Dostawca jest ustawiony tak:
- `trustEmail: false`;
- pierwsze logowanie przepływem `first broker login - create only`, który tylko tworzy nowe konto i czyni je
  członkiem organizacji, a nigdy nie łączy z istniejącym. Przepływ zakłada `configure`;
- nazwa użytkownika z `sub` dostawcy (DI3);
- ukryty na stronie logowania, z PKCE.

Konto, które już istnieje, na przykład z Google, dalej loguje się po swojemu. Role nadaje nadal konsola, a nie
dostawca. Sekret zostaje tylko w Keycloaku: konsola go nie zapisuje, nie pokazuje i nie wpisuje do dziennika. Pusty
sekret przy zmianie zostawia zapisany. Adres wystawcy musi być https i wskazywać tylko adresy publiczne. Konsola na
localhost dopuszcza dostawcę na localhost po http, np. drugi realm. Metadane pobiera bez przekierowań, z limitem czasu
i rozmiaru (`src/admin/discovery.ts`). Konto usługowe potrzebuje do tego jeszcze `view-identity-providers` i
`manage-identity-providers`, bo samo `manage-realm` dostaje 403.

**SAML 2.0** ([plan](docs/plan-saml.md)): zamiast OIDC admin może podać adres metadanych SAML swojego dostawcy. Na
organizację przypada jeden dostawca, a zapisanie drugiego rodzaju zastępuje poprzedniego. Konsola pobiera metadane z
tymi samymi zabezpieczeniami, a Keycloak tylko je rozbiera (`import-config` z plikiem). Metadane bez certyfikatu
podpisu albo adresu logowania są odrzucane. Zasady są te same co przy OIDC. Do tego:
- wymagane podpisane asercje;
- trwały NameID jako identyfikator, nazwa użytkownika `org-<alias>.<NameID>`;
- odpowiedź przez HTTP-POST.

E-mail, imię i nazwisko konsola bierze z atrybutów X.500 (`urn:oid:…`) albo z roszczeń Microsoftu (Entra ID, AD FS),
tylko przy pierwszym logowaniu. Bez nich osoba raz uzupełnia formularz. U dostawcy rejestruje się suitę z metadanych
`<issuer>/broker/org-<alias>/endpoint/descriptor`; strona Sign-in pokazuje ten adres.

## Polecenia

Uruchamiane na maszynie z Keycloak, wobec adresu wewnętrznego (`KEYCLOAK_URL`); w compose przez usługę `admin`:

```sh
docker compose run --rm admin configure
docker compose run --rm admin org create acme "Acme" acme.com
docker compose run --rm admin org invite-admin acme                 # link dla pierwszego administratora
docker compose run --rm admin org add-member acme ola@acme.com      # po pierwszym logowaniu osoby
docker compose run --rm admin role grant di-release-control:admin ola@acme.com --org acme
docker compose run --rm admin role revoke di-release-control:admin ola@acme.com --org acme
docker compose run --rm admin agent create tomasz --org acme --owner <sub-osoby> \
  --purpose "architekt fabryki" --key agent-keys/tomasz-acme.jwk.json --role di-decision:viewer
docker compose run --rm admin agent list --org acme
docker compose run --rm admin agent disable agent-tomasz-acme
docker compose run --rm admin agent disable-all --org acme      # wyłącznik organizacji
```

Sekrety klientów aplikacji (Keycloak generuje je sam) bez kopiowania z konsoli: `secrets` zapisuje je do pliku env jako
`SUITE_CLIENT_SECRET_<KLIENT>` (np. `SUITE_CLIENT_SECRET_DI_CHANNELS`). Pozostałe linie pliku zostają, plik ma prawa
0600, a wartości nie trafiają na ekran ani do logu. Ta usługa czyta stamtąd swój sekret
(`SUITE_CLIENT_SECRET_DI_IDENTITY`), więc po tym poleceniu API wyszukiwania osób działa bez `DI_IDENTITY_CLIENT_SECRET`.

```sh
npm run identity -- configure
npm run identity -- secrets --env-file .env          # lokalnie; pdi: sdlc up robi to samo do ~/.sdlc/env
```

### Usuwanie organizacji

Tylko operator suity, tylko z wiersza poleceń (żadna trasa HTTP), w kolejności
[planu](https://github.com/dbqm45/pdi/blob/main/docs/plan-usuwanie-organizacji.md) (decyzja 2): najpierw zamrożenie
tutaj, potem usunięcie danych w każdej aplikacji, na końcu usunięcie tutaj. Skrypt w di-deploy (krok 9 planu) wywoła
wszystko po kolei; do tego czasu polecenia uruchamia się ręcznie:

```sh
docker compose run --rm admin org freeze acme --dry-run            # tylko liczby, nic się nie zmienia
docker compose run --rm admin org freeze acme --confirm acme --operator jan
#   … usunięcie danych acme w aplikacjach …
docker compose run --rm admin org delete acme --dry-run
docker compose run --rm admin org delete acme --confirm acme --operator jan [--counts '{"di-release":{"workspaces":1}}']
docker compose run --rm admin org unblock acme --confirm acme --operator jan   # tylko gdy firma wraca pod tym aliasem
```

- **`org freeze`**: alias trafia na listę zablokowanych (tabela `blocked_organizations`, migracja `009`), więc
  `org create` i `org invite-admin` go odmawiają. Organizacja jest wyłączona w Keycloak, każdy członek traci role w niej
  i członkostwo, jej agenci są wyłączeni (`agent enable` ich nie włączy), otwarte zaproszenia unieważnione, a sesje
  konsoli tracą tę organizację. Od tej chwili żaden nowy token nie niesie tej organizacji, więc żadna aplikacja jej
  nie założy ponownie. `org add-member`, `role grant` i `agent create` odmawiają wyłączonej organizacji. Identyfikatory
  usuniętych osób zostają w tabeli do `org delete`.
- **`org delete`** (tylko po zamrożeniu): organizacja w Keycloak z grupami ról i domenami, jej dostawca tożsamości
  (`org-<alias>`), zakres `model-gateway-<alias>`, klienci jej agentów (po atrybucie `organization` konta usługowego),
  konta osób, które nie należą do żadnej innej organizacji (decyzja 3; pozostałe tracą tylko członkostwo, już przy
  zamrożeniu), oraz wiersze tej usługi: dziennik, zaproszenia, wyłączone aplikacje, połączenie z modelem, domeny
  czekające na TXT, uprawnienia agentów, sesje usuniętych osób. Alias zostaje zablokowany, a lista identyfikatorów
  osób znika. `--counts` dopisuje do śladu liczby z aplikacji (obiekt aplikacji z liczbami całkowitymi, bez danych).
- **`org unblock`**: tylko dla organizacji usuniętej do końca, nigdy zamrożonej w trakcie. Potem `org create` zakłada
  organizację od zera: żadne dane, sesje, tokeny ani konta z poprzedniego okresu nie wracają, więc firmę zaprasza się
  od nowa (`org invite-admin`). Firma może też wrócić pod nowym aliasem bez odblokowania.

Każde polecenie ma `--dry-run` (tylko liczy) albo `--confirm <alias>` z tym samym aliasem, odmawia organizacji
domyślnej (`SUITE_ORGANIZATION`, które musi być ustawione) i daje się uruchomić ponownie po częściowym błędzie. Ślad
w tabeli `organization_removals`: data, alias, działanie, operator (`--operator`, inaczej `SUDO_USER`/`USER`) i same
liczby. Wszystkie cztery (`org create` też) potrzebują `DATABASE_URL`. Sprawdzone na Keycloak 26.7.5
(`test/organization-removal.test.ts`, własny realm, dwie organizacje i osoba w obu).

### Zmiana klucza podpisu realmu

Tokeny dostępu i tokeny ID podpisuje klucz `RS256` realmu. Zmienia się go w trzech krokach rozłożonych na dobę,
żeby żadna aplikacja ani gateway modelu nie odrzucił tokenu ([plan](docs/plan-zmiana-klucza.md), decyzja DO3):

```sh
docker compose run --rm admin keys status     # klucze, który podpisuje i następny krok z godziną
docker compose run --rm admin keys add        # nowy klucz w JWKS, jeszcze nie podpisuje
docker compose run --rm admin keys promote    # po co najmniej 60 min: nowy podpisuje, stary pasywny w JWKS
docker compose run --rm admin keys retire     # po co najmniej 24 h: klucze pasywne usunięte
```

Polecenie przed czasem odmawia i podaje, kiedy można je uruchomić. Czas jest w nazwie klucza
(`suite-rsa-<UTC>`, a po `promote` poprzedni dostaje `-passive-<UTC>`), bo Keycloak nie zapisuje w kluczu daty ani
własnych pól. Przy wycieku klucza: `keys add`, `keys promote --emergency` (aplikacje mogą odrzucać tokeny nowego
klucza do 5 minut, gatewaye na Envoy do 10), `keys retire --emergency` (tokeny podpisane starym kluczem przestają
działać od razu). Sesje zostają: tokeny odświeżania podpisuje klucz HMAC, którego te polecenia nie zmieniają, tak
jak klucza szyfrującego. `configure` kluczy nie zmienia (test w `test/signing-keys.test.ts`).

Klucz agenta: para RSA, do Keycloak trafia tylko publiczny JWK (polecenie odrzuca klucz z częścią prywatną).
Prywatny klucz zostaje u tego, kto uruchamia agenta, poza kontenerem fazy (DZ9).

## Uruchomienie lokalne

```sh
npm ci
docker build -t di-identity-keycloak -f keycloak/Dockerfile .     # Keycloak 26.7 z motywem logowania suity
docker run -d --name keycloak -p 8080:8080 -e KC_BOOTSTRAP_ADMIN_USERNAME=admin \
  -e KC_BOOTSTRAP_ADMIN_PASSWORD=admin di-identity-keycloak start-dev
KEYCLOAK_URL=http://localhost:8080 KEYCLOAK_ADMIN_USERNAME=admin KEYCLOAK_ADMIN_PASSWORD=admin npm run identity -- configure
KEYCLOAK_URL=http://localhost:8080 npm test        # z testem na prawdziwym Keycloak (test/keycloak.test.ts)
```

Strony konsoli w Chromium (`browser-test/`, własny `package.json` z Playwright i axe-core, poza obrazem): każda strona
w szerokości komputera i telefonu przechodzi reguły WCAG 2.2 A i AA (z kontrastem), nie przewija się w poziomie i nie
ma błędu w konsoli przeglądarki (także odmowy CSP). Zrzuty trafiają do `browser-test/screenshots/`; CI (zadanie
`browser`) zostawia je jako artefakt `admin-console-screenshots`.

```sh
cd browser-test && npm ci && npx playwright install chromium && npm test
```

Motyw logowania w Chromium (`browser-test/login-theme.test.ts`, [plan](docs/plan-motyw-logowania.md)): na Keycloak z
obrazu `keycloak/Dockerfile` zakłada własny realm `suite-theme-<przebieg>` (definicja z `suite.json`, Google z atrapą
klucza, jedna organizacja z własnym dostawcą, bez której Keycloak od razu przekierowuje do Google), otwiera stronę z
adresem e-mail, ten sam formularz bez adresu, stronę błędu, wylogowanie i kod urządzenia w szerokości komputera i
telefonu, z tymi samymi warunkami co strony konsoli, i usuwa realm. CI uruchamia go w zadaniu `test` z Google Chrome
runnera; zrzuty w artefakcie `sign-in-theme-screenshots`.

```sh
KEYCLOAK_URL=http://localhost:8080 npm run test:theme --prefix browser-test
```

Motyw bez budowania obrazu (szablony i arkusz od razu po zapisaniu, bo `start-dev` nie trzyma motywów w pamięci):
Keycloak z archiwum albo kontener z katalogiem `keycloak/themes/suite` w `/opt/keycloak/themes/suite` i dowiązaniem
`keycloak/themes/suite/login/resources/design` → `src/admin/design` (w `.gitignore`; obraz kopiuje ten katalog).

Usługa lokalnie, obok innych aplikacji suity (porty: Flags API 3000, di-channels 3100, DI Definition 4317; Keycloak
na 8180, bo 8080 bywa zajęty):

```sh
docker run -d --name di-identity-db -e POSTGRES_USER=identity -e POSTGRES_PASSWORD=identity \
  -e POSTGRES_DB=identity -p 127.0.0.1:5433:5432 postgres:17
# .env: PORT=3200, DATABASE_URL=postgres://identity:identity@localhost:5433/identity, DATABASE_SSL=false,
#       OIDC_ISSUER=http://localhost:8180/realms/suite, KEYCLOAK_URL=http://localhost:8180, DI_IDENTITY_CLIENT_SECRET
npm start                       # bez ostrzeżenia „people lookup is off”
curl http://127.0.0.1:3200/health
```

Adres `127.0.0.1` zamiast `localhost`: na macOS `localhost` trafia najpierw w IPv6 (`::1`), a usługa słucha tylko na
`127.0.0.1`. Inna aplikacja słuchająca na tym samym porcie pod `::1` odpowie wtedy zamiast niej.

Test na Keycloak pracuje na własnym realmie `suite-test-<przebieg>` z definicją z `keycloak/suite.json` i usuwa go na
koniec, więc lokalny realm `suite` (adresy przekierowań, organizacje, osoby) zostaje nietknięty. Tworzy w nim
organizację, osobę z hasłem i publicznego klienta testowego: tylko w teście, realm `suite` nie ma logowania hasłem.

## Wdrożenie (Hetzner Cloud)

1. Maszyna w UE z Dockerem (Keycloak potrzebuje ok. 1–2 GB RAM, całość ok. 4 GB); domena, np. `id.example.com`,
   wskazuje na jej adres.
2. Google Cloud: klient OAuth typu „Web application”, adres przekierowania
   `https://<domena>/realms/suite/broker/google/endpoint`, zakresy `openid email profile` (ADR 17 §2.3).
3. Na maszynie: klon repo, `.env` z `.env.example` (domena, hasła baz, administrator Keycloak, klient Google,
   adresy przekierowań aplikacji — przed `configure`, bo to on je zapisuje w realmie), potem:

   ```sh
   docker compose up -d --build
   docker compose run --rm admin configure
   # sekrety klientów do .env; obraz działa jako `node` bez zapisu w /app, więc plik przez wolumin i jako root
   docker compose run --rm -u root -v "$PWD:/out" admin secrets --env-file /out/.env
   docker compose up -d app          # usługa czyta nowy sekret przy starcie
   ```

4. Konsola Keycloak nie jest publiczna (`Caddyfile`: `/admin/*` idzie do usługi, `/realms/master` odpowiada 404).
   Dostęp przez tunel SSH na adres kontenera:

   ```sh
   ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$(docker compose ps -q keycloak)")
   ssh -L 8080:$ip:8080 <maszyna>    # na swoim komputerze; konsola: http://localhost:8080/admin/
   ```

   Keycloak podaje konsolę pod `KC_HOSTNAME_ADMIN` (domyślnie `http://localhost:8080`, `KEYCLOAK_ADMIN_URL` w `.env`
   przy innym porcie tunelu). Tam: stały administrator w realmie `master` zamiast tymczasowego, nowe hasło w `.env`.
5. Kopie zapasowe: `deploy/backup.sh` z crona (`pg_dump` obu baz do `backups/<data>/`, 14 dni, z `BACKUP_REMOTE`
   kopia przez rsync poza maszynę, np. Hetzner Storage Box). Po pierwszej kopii i potem co kwartał
   `deploy/restore-check.sh`: odtwarza kopię w osobnym kontenerze i sprawdza realm `suite` i tabele usługi.

   ```sh
   15 3 * * * cd /opt/di-identity && deploy/backup.sh >> backups/backup.log 2>&1
   ```

Próba generalna 2026-11-30 (cały `compose.yaml` z obrazem usługi i Caddy, domena `id.suite.test` z certyfikatem
lokalnym Caddy zamiast Let's Encrypt, bez prawdziwego Google): kroki 3–5 przeszły; token konta usługowego
`di-channels` wydany pod publiczną domeną i sprawdzony przez usługę; konsola i realm `master` z zewnątrz 404.
Usługa czyta wystawcę pod `https://SERVICE_DOMAIN`, a w sieci compose ta nazwa wskazuje na Caddy (alias), więc
żądanie nie wychodzi na publiczny adres maszyny.

## Niesprawdzone albo jeszcze nie zrobione

- Logowanie przez prawdziwe konto Google: wymaga klienta OAuth właściciela; sprawdzone tylko, że dostawca
  `google` jest skonfigurowany i strona logowania `di-release` pokazuje przycisk Google.
- Dołączanie osoby do organizacji po domenie `hd` z Google: razem z AC1.
- Certyfikat z Let's Encrypt i logowanie osoby przez przeglądarkę na maszynie z prawdziwą domeną: próba generalna
  (wyżej) szła z certyfikatem lokalnym i bez klienta Google.
