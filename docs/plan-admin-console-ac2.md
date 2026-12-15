# Admin Console, etap AC2 — aplikacje suity — plan

Stan: 2026-12-04, krok 1 zrobiony (`#19`); stan połączeń, pakiety i role per organizacja zrobione osobnymi
planami (niżej). Ciąg dalszy [AC1](plan-admin-console.md) (decyzja 4: powiązania
organizacji zostają w aplikacjach, konsola do nich odsyła) i [AC1b](plan-admin-console-ac1b.md). Źródło zakresu:
`dbqm45/pdi` `docs/plan-budowy-suity.md` §2b (AC2) i ADR 17 §2.4–2.5.

## Zakres uzgodniony z właścicielem: najprostsza forma najpierw

Konsola **nie trzyma** sekretów innych aplikacji ani stanu ich połączeń. Sekret podpisu zdarzeń, tokeny usług,
połączenia z GitHubem, Jirą, Slackiem i pdi zostają w aplikacjach. Konsola pokazuje to, co wie DI Identity, i odsyła do
ustawień każdej aplikacji.

## Krok 1 (zrobione)

Strona **Applications**, `GET /admin/o/:org/apps`, w menu między Agents a Change log. Dostęp jak na pozostałych
stronach: sesja osoby z `di-admin:admin`, tylko organizacje z jej tokenu (inna: 404), agent nie dostaje sesji. Strona
tylko czyta: bez formularzy poza wylogowaniem i bez wpisów w `admin_events`.

- **Karta na klienta produktu** z `keycloak/suite.json`, bez `di-identity`. Karta ma nazwę (`name`) i jednozdaniowy
  opis. Opis to nowe pole `description` w `suite.json`: `configure` buduje ciało klienta sam, więc pola nie wysyła.
- **Role i ich posiadacze w tej organizacji**: przy każdej roli liczba osób i agentów, pod tabelą liczba różnych osób
  i agentów z jakąkolwiek rolą w aplikacji. `roleHolders()` (`src/admin/directory.ts`) czyta członków organizacji raz,
  potem użytkowników każdej roli (`/clients/{id}/roles/{rola}/users`, strony po 500, do 5000) i bierze część wspólną.
  Liczba zapytań zależy więc od liczby ról, a nie osób. Sprawdzone na Keycloak 26.4 (`test/keycloak.test.ts`): lista
  użytkowników roli obejmuje konta usługowe agentów, a posiadacz spoza organizacji nie jest liczony. Gdy rola ma
  więcej posiadaczy, strona ostrzega, że liczby mogą być zaniżone.
- **Klienci publiczni** pod produktem, dla którego wydają tokeny (`audience`): `di-decision-mcp` przy DI Decision, a
  nie jako osobna karta.
- **Połączenia przez DI Identity** z `serviceRoles`, zwykłymi słowami: „DI Channels can read from DI Identity (role
  people-reader): …” z uzasadnieniem z pola `why`. Połączenie między dwoma produktami pokazuje się na obu kartach.
- **„Open settings”**: adres bazowy z `APP_URL_<CLIENT_ID>` (`src/admin/apps.ts`, czytany raz przy starcie, nigdy z
  żądania) plus stała ścieżka ustawień: DI Release `/` (ustawienia ShipScope należą do przestrzeni roboczej, więc
  karta dopisuje, gdzie ich szukać), DI Release Control `/settings`, DI Definition `/#/settings`, Sprintdeck `/`.
  Linkiem zostaje tylko https albo http na localhost, bez użytkownika, hasła, zapytania i fragmentu. Inaczej karta
  pokazuje „Address not configured (APP_URL_…)”. DI Decision nie ma linku, bo konsola pdi działa tylko na komputerze
  osoby (DA4). DI Channels też nie, bo ustawia się go w Slacku i we własnej konfiguracji. DI Admin Console: „This
  console”.

## Zrobione po kroku 1 (osobnymi planami)

- Stan połączeń na żywo z każdej aplikacji: strona Connections, [plan](plan-admin-console-connections.md) (`#21`,
  `#22`, `#24`). Konsola pyta DI Release, DI Definition, DI Decision i DI Channels podpisanym
  `GET /api/suite/connections` (kontrakt 0.29.0) i niczego za nie nie przechowuje (DS2).
- Włączanie i wyłączanie aplikacji organizacji według pakietów: [plan](plan-admin-console-packages.md) (`#23`).
- Role per organizacja: [plan](plan-role-per-organizacja.md) (`#25`–`#30`). Rola jest w grupie organizacji, więc
  liczby na stronie Applications liczą tylko role nadane w tej organizacji.
- Adresy aplikacji w `di-deploy`: `APP_URL_*` i wspólne sekrety `CONNECTIONS_SECRET_*` (`dbqm45/di-deploy#3`, `#5`,
  `#6`); zostaje wpisać prawdziwe domeny przy uruchomieniu na serwerze.

## Co zostaje

- Nadawanie ról agentom z konsoli: dziś tylko przy tworzeniu agenta poleceniem (`agent create … --role`);
  strona Agents umie tylko wyłączyć i włączyć agenta.
- Tokeny i sekrety (wydawanie, rotacja, sekret podpisu `X-DI-Signature`) zostają w aplikacjach albo w konfiguracji
  wdrożenia (`di-deploy`), zgodnie z DS2; konsola najwyżej do nich odsyła. Nie jest to krok do zrobienia, chyba że
  właściciel zmieni tę decyzję.
