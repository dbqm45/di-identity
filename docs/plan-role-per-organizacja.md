# Role per organizacja — plan

Stan: 2026-12-01, decyzje właściciela przyjęte (niżej); kroki do zrobienia. Źródło: ryzyko z AC1 ([plan](plan-admin-console.md),
„Ryzyka”) i ograniczenie z pakietów ([plan](plan-admin-console-packages.md)).

## Problem

Rola w aplikacji (np. `di-release:editor`) jest dziś rolą klienta przypisaną **osobie w całym realmie**. Osoba w dwóch
organizacjach ma te same role w obu. Skutki:

- Ktoś, kto jest adminem DI Release w `acme`, jest nim też w `globex`, choć `globex` mu tego nie dało.
- `di-admin:admin` w tokenie daje dostęp do konsoli **każdej** organizacji z tokenu: admin `acme`, który jest zwykłym
  członkiem `globex`, zarządza też ludźmi `globex`. To najpoważniejszy skutek.
- Konsola liczy posiadaczy ról jako członków organizacji z rolą w realmie. Wyłączenie aplikacji (pakiety) blokuje
  więc osoba, która ma rolę z powodu innej organizacji.

Dopóki każda osoba jest w jednej organizacji, nic z tego nie występuje. Przed drugą organizacją na serwerze trzeba to
zamknąć.

## Co sprawdziłem (Keycloak 26.7.5, lokalnie, 2026-12-01)

Keycloak od 26.7 ma **grupy organizacji z rolami** („Automatic role inheritance through organization groups” w notach
26.7.0). Sprawdzone na żywo:

1. Grupę organizacji tworzy, mapuje na nią rolę klienta i dodaje do niej członka **tylko API organizacji**
   (`POST /organizations/{id}/groups`, `POST /organizations/{id}/groups/{g}/role-mappings/clients/{client}`,
   `PUT /organizations/{id}/groups/{g}/members/{user}`). Ścieżki zwykłych grup odpowiadają 400 („Cannot manage
   organization related group via non Organization API”).
2. Z mapperem `oidc-organization-group-membership-mapper` (opcja „Add group role mappings”) token niesie role **per
   organizacja**:
   `organization: { acme: { resource_access: { "di-release": { roles: ["editor"] } }, groups: [...] }, globex: {...} }`.
3. Role z grup organizacji **nie trafiły** do zwykłego `resource_access` (26.7.5). Dokumentacja Keycloak mówi co
   innego („automatically included in realm_access and resource_access”), więc aplikacje nie mogą na tym polegać:
   czytają tylko zagnieżdżony claim, a test na prawdziwym Keycloaku pilnuje, że zwykły `resource_access` nie ma ról
   z grup.
4. Z tym mapperem claim `organization` zmienia kształt z listy aliasów na obiekt po aliasie (zmiana `claim.name`
   mappera nie zadziałała). Zwykły zakres `organization` daje pusty obiekt; trzeba prosić o `organization:<alias>`
   albo `organization:*`.
5. Agent (konto usługowe) może być członkiem grupy organizacji; jego token (`client_credentials`) ma role tak samo.
6. Usunięcie osoby z organizacji zabiera jej role tej organizacji; role w innych zostają.
7. Konsola może czytać posiadaczy roli per organizacja wprost: `GET /organizations/{id}/groups/{g}/members`.

Sprawdzone też na realmie z `configure` (26.7.5): konto usługowe konsoli (`manage-realm`, `manage-users`,
`manage-clients`) tworzy grupy organizacji, mapuje na nie role i dodaje członków bez nowych ról. Opcja mappera to
`addGroupRoleMappings`; mapper grup nie ma własnej nazwy claimu i dopisuje do claimu mappera członkostwa
(`organization`). Podgląd tokenu w konsoli Keycloak (`evaluate-scopes`) dawał niespójne wyniki dla zakresów
organizacji, więc kształt claimu w prawdziwym logowaniu (kod, `client_credentials`, token ID dla DI Release Control)
sprawdza krok 2 testem na prawdziwym Keycloaku, nie podglądem.

### Prawdziwe tokeny (hasło testowe, jak w `test/keycloak.test.ts`; 26.7.5, realm z `configure`)

Osoba w `acme` (grupa z `di-release:editor`) i w `globex` (grupa z `di-release:viewer`):

| Gdzie mapper grup | `openid` | `organization:*` | `organization:acme` |
|---|---|---|---|
| bez mappera (dziś) | brak `organization` | brak | `["acme"]` |
| zakres `suite-identity` (z mapperem członkostwa) | `{}` | `{ acme: { resource_access: … editor }, globex: { … viewer } }` | `{}` |
| wbudowany zakres `organization` | brak | `{}` | `{}` |

Wnioski:
- Dziś osoba w **dwóch** organizacjach nie dostaje `organization` bez prośby o konkretną organizację, więc aplikacje
  sprawdzające członkostwo już teraz by ją odrzuciły; aplikacje i tak muszą prosić o zakres organizacji.
- Działa wariant: mapper grup w `suite-identity`, aplikacja prosi o `organization:*` i czyta
  `organization[<swój alias>].resource_access.<klient>.roles`; tak samo w tokenie ID (DI Release Control).
- `organization:<alias>` z mapperem grup daje pusty obiekt (26.7.5), a wynik zależy od miejsca i kolejności mapperów,
  więc krok 2 przypina wybrany wariant testem na prawdziwym Keycloaku (osoba w dwóch organizacjach, agent, token ID),
  a przy każdej zmianie wersji Keycloak test to sprawdza.
- W realmie z `configure` (26.7) `organization:<alias>` daje poprawny claim: tylko tę organizację z jej rolami, także po
  dwóch odświeżeniach tokenu. Pilnuje tego test „qa login --organization” w `test/keycloak.test.ts` (logowanie
  urządzeniem `di-quality-cli`, osoba w dwóch organizacjach), bo DI Quality od 0.2.0 odrzuca token osoby z kilkoma
  organizacjami (`dbqm45/di-quality`, krok 6 planu wielodostępności).

### Przejście bez przerwy (czysty realm, 26.7.5)

Osoba w jednej organizacji (`one`) i w dwóch (`two`), zakres w żądaniu tokenu:

| | `openid` | `openid organization:*` | `openid organization:acme` |
|---|---|---|---|
| dziś, `one` | `["acme"]` | `["acme"]` | `["acme"]` |
| dziś, `two` | brak | `["globex","acme"]` | `["acme"]` |
| z mapperem grup, `one` | `{acme:{resource_access…}}` | to samo | to samo |
| z mapperem grup, `two` | `{}` | `{globex:{groups:[]}, acme:{resource_access…}}` | `{acme:{…}}` |

`organization:<alias>` razem z `organization:*` to `invalid_scope`. Zakres `organization:*` działa **przed i po**
zmianie, także dla osoby w dwóch organizacjach (członkostwo bez ról też jest w obiekcie). Aplikacje czytają dziś claim
tylko jako listę (ShipScope `suite-oidc.js` `strings(c.organization)`, DI Definition `suite-login.ts`, DI Release
Control `claimValues`, pdi `suite_login.py` i `mcp_auth.py`, Sprintdeck `oidc.ts`; szablon i di-identity już przyjmują
obiekt). Mapper włączony przed nimi odciąłby je od suity. Stąd kolejność kroków niżej: **najpierw aplikacje**, potem
`configure`.

## Propozycja: grupy organizacji z rolami (Keycloak ≥ 26.7)

W każdej organizacji grupa na rolę aplikacji, np. `/di-release/editor`. Rolę dostaje się przez członkostwo w grupie
tej organizacji, nigdy przez przypisanie w realmie. Aplikacja czyta role **tylko** ze swojej organizacji:
`organization.<alias>.resource_access.<client>.roles`.

Odrzucone:
- **Rozszerzenie Keycloak (SPI) z własnym claimem.** Kod w Javie w Keycloak, wbrew zasadzie „Keycloak tylko przez jego
  REST API”.
- **Realm na organizację.** Osoba w dwóch organizacjach miałaby dwa konta, a suita ma jedno logowanie.
- **Token na organizację (`organization:<alias>`) z dzisiejszymi rolami.** Zawęża członkostwo, nie role.
- **Zostać przy jednej organizacji na osobę.** Tanie, ale wymusza osobne konta i nie naprawia konsoli, gdy ktoś
  jednak wejdzie do drugiej organizacji.

## Kroki

1. **Keycloak 26.4 → 26.7** w di-identity (`compose.yaml`, CI) i di-deploy — **zrobione**: testy na prawdziwym
   Keycloak 26.7.5 przechodzą; na suicie z próby generalnej baza Keycloak zaktualizowała się przy starcie, `configure`
   przeszedł, `smoke.sh` 15/15, strona logowania realmu dla klientów `di-release` i `di-admin`.
2. **Aplikacje gotowe na oba kształty** (przed jakąkolwiek zmianą w realmie): proszą o `openid organization:*`, przyjmują
   `organization` jako listę albo obiekt, a role biorą z `organization[<swój alias>].resource_access.<klient>.roles`,
   gdy są, inaczej — tylko w okresie przejściowym — ze zwykłego `resource_access`. Każda zna swoją organizację
   (`PDI_SUITE_ORGANIZATION`, `CI_SUITE_ORGANIZATION`, `OIDC_ORGANIZATION`, `tenants.suite_organization` w ShipScope,
   Sprintdeck). Kolejno: szablon `di-service-template` (`requireRole` per organizacja), di-identity, DI Definition,
   DI Release Control, ShipScope (`suiteRole()` per powiązana przestrzeń), pdi (konsola i MCP), Sprintdeck, DI Channels.
   Każda działa po tym kroku z dzisiejszym realmem bez zmian.
   Zrobione: szablon (`organizationRoles`, `rolesIn()`, `requireRoleIn()`), di-identity (to samo; konsola prosi o
   `organization:*` i otwiera tylko organizacje, w których osoba jest adminem konsoli).
3. **`configure`** — **zrobione**: mapper grup organizacji z rolami (`addGroupRoleMappings`) we **wbudowanym** zakresie
   `organization`, a nasz mapper członkostwa usunięty z `suite-identity`. Zmierzone na Keycloak 26.7.5 na świeżych
   realmach: dwa mappery członkostwa (nasz w `suite-identity` i wbudowany, dołączany przez `organization:*`) dają
   pusty claim w części realmów (mappery bez stałej kolejności; nasz + wbudowany z mapperem grup: 3/10, nasz z mapperem
   grup: 5/8), sam wbudowany z mapperem grup: 10/10 dla osoby i agenta. Skutek: token bez `organization:*` nie ma
   claimu `organization` — aplikacje proszą o niego od kroku 2, agent prosi o `scope=organization:*` w
   `client_credentials`. Test na prawdziwym Keycloak: osoba w dwóch organizacjach (role każdej tylko w jej wpisie, nie w
   zwykłym `resource_access`, także w tokenie ID), opuszczenie organizacji, agent, brak claimu bez zakresu; trzy
   przebiegi z rzędu bez błędu.
4. **Konsola** — **zrobione** (`src/keycloak/org-roles.ts`): rola to grupa organizacji o nazwie roli
   (`di-release:editor`) z tą rolą klienta, robiona przy pierwszym użyciu; konsola, `role grant/revoke … --org` i
   `agent create` nadają przez nią; strona People pokazuje role tej organizacji i osobno dawne role z całego realmu
   („suite-wide”, bez przycisku odebrania); posiadacze ról i ostatni admin liczą oba źródła do kroku 6. Znalezione na
   26.7.5: rola z grupy organizacji nie dopisuje aplikacji do `aud`, więc klient agenta dostaje mapper `aud` każdej
   aplikacji, w której agent ma rolę (tokeny osób mają `aud` z mappera klienta aplikacji).
   Pierwotny opis: nadanie i odebranie roli to członkostwo w grupie organizacji (`grant`/`revoke` w `directory.ts`);
   grupy tworzone przy pierwszym użyciu; posiadacze ról per organizacja (`roleHolders()` czyta członków grup — znika
   ograniczenie pakietów); dostęp do konsoli organizacji tylko z `di-admin:admin` **tej** organizacji. Polecenia
   (`npm run identity -- grant …`, agenci) przechodzą na to samo.
5. **Przeniesienie ról** — **zrobione**: `npm run identity -- roles migrate` (na sucho) i `roles migrate apply`
   (`src/keycloak/migrate-roles.ts`). Bierze tylko role nadane wprost w realmie (posiadaczy przez grupy pomija), daje je
   w grupach każdej organizacji posiadacza, agentowi dopisuje mapper `aud`, potem zdejmuje rolę z realmu. Osoba bez
   organizacji zostaje bez zmian („kept realm-wide”), osoby w kilku organizacjach są wypisane do przeglądu; drugie
   uruchomienie nie ma nic do zrobienia (test na prawdziwym Keycloak 26.7.5).
   Pierwotny opis — przeniesienie ról (polecenie, najpierw na sucho): każda rola osoby w realmie → grupa tej roli w **każdej**
   organizacji, do której należy (nikt nie traci dostępu), potem usunięcie przypisania w realmie. Idempotentne; wypisuje
   osoby z więcej niż jedną organizacją do przejrzenia przez admina.
6. **Wyłączenie starego** — **zrobione** (2026-12-01): szablon i di-identity (`rolesIn()` bez roli z całego realmu;
   konsola liczy posiadaczy i ostatniego admina tylko z grup organizacji, dawne role pokazuje jako „suite-wide, not in
   effect”), DI Definition, DI Release Control (bez `OIDC_ORGANIZATION` — zwykły dostawca — jak dotąd), ShipScope,
   pdi (konsola i MCP), Sprintdeck. Role z całego realmu zostają tylko dla kont usługowych aplikacji (`serviceRoles`).
   Na serwerze: wdrożyć wszystko, `roles migrate apply`, dopiero wtedy ten krok.
   Pierwotny opis — wyłączenie starego: aplikacje przestają czytać zwykły `resource_access`; test na prawdziwym Keycloak, że rola z
   innej organizacji nie daje dostępu (osoba admin w `acme`, viewer w `globex` → w `globex` tylko viewer, także w
   konsoli). Kontrakt (`dbqm45/di-contract`) dostaje opis claimu ról, jeśli inne usługi mają go czytać.

Wdrożenie na serwerze: 1 → 2 (wszystkie aplikacje) → 3 → 4 i 5 razem → 6. Przed uruchomieniem serwera wszystko naraz
jest bezpieczne, bo nie ma jeszcze ludzi do przeniesienia.

## Decyzje właściciela (2026-12-01)

1. **Kierunek**: grupy organizacji z rolami na Keycloak 26.7 — **tak**.
2. **Osoby z kilkoma organizacjami**: role do każdej ich organizacji, admin przegląda listę — **tak**.
3. **Kiedy**: przed uruchomieniem na serwerze — **tak**.
