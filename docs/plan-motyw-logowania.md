# Plan: motyw logowania Keycloak w wyglądzie suity

Krok 8 redesignu suity (dbqm45/pdi `docs/plan-redesign-suity.md`, decyzja W12: „własny motyw logowania w di-identity
jako osobny krok z własnym planem”). Kanwa: „Soft: logowanie” (`project/SoftLogowanie.dc.html` w kanwie suity). Ten sam
układ mają już strony logowania aplikacji: DI Release (`lib/auth-pages.js`), DI Release Control, DI Definition i
SprintDeck.

## Stan przed zmianą

Realm `suite` nie ustawiał `loginTheme`, więc człowiek widział domyślny motyw Keycloak (`keycloak.v2`, PatternFly 5):
nagłówek „Delivery Intelligence Suite”, „Sign in to your account”, pole „Username or email”, przycisk „Sign In” i
„Or sign in with Google”. Przepływ `suite browser` (DI1) zaczyna od adresu e-mail: adres z domeny organizacji
przekierowuje do jej dostawcy, każdy inny do Google. Hasła nie ma. Gdy żadna organizacja nie ma własnego dostawcy,
Keycloak od razu przekierowuje do Google i żadnej strony nie pokazuje.

Strony Keycloak, które człowiek może zobaczyć w suicie:

| Strona | Szablon | Kiedy |
|---|---|---|
| Adres e-mail | `login-username.ftl` | pierwsza strona logowania w każdej aplikacji suity |
| Błąd | `error.ftl` | zły adres powrotu, odmowa dostawcy, wygasła sesja logowania |
| Informacja | `info.ftl` | po wylogowaniu, po akcji wymaganej przez Keycloak |
| Wygasła strona | `login-page-expired.ftl` | powrót do starej karty logowania |
| Wylogowanie | `logout-confirm.ftl` | wylogowanie bez `id_token_hint` |
| Kod urządzenia | `login-oauth2-device-verify-user-code.ftl` | `qa login` (DI Quality), `tf login` (DI Agent Factory) |
| Zgoda | `login-oauth-grant.ftl` | klient z wymaganą zgodą (dziś żaden) |

## Decyzje

- **L1. Jak motyw trafia na serwer: własny obraz Keycloak z di-identity.** `keycloak/Dockerfile` to oficjalny
  `keycloak/keycloak:26.7` z katalogiem `keycloak/themes/suite` i przypiętą kopią wyglądu (`src/admin/design/`, ta sama,
  którą serwuje Admin Console). Wydanie publikuje go jako `ghcr.io/dbqm45/di-identity-keycloak` z tymi samymi tagami co
  usługa, a di-deploy uruchamia go z `DI_IDENTITY_TAG`. Kod zostaje w repo produktu, zgodnie z zasadą di-deploy.
  Odrzucone: wolumen z katalogiem motywu w di-deploy (pliki na serwerze spoza obrazu, druga kopia wyglądu).
- **L2. Co z kanwy rysujemy.** Kanwa ma przycisk „Continue with work account” i przyciski GitHub i Atlassian.
  Przepływ zaczyna od adresu, więc zamiast pierwszego przycisku jest pole „Work email” z czarnym „Continue”. Pod „or”
  są tylko dostawcy realmu (dziś Google). GitHub i Atlassian nie są rysowane (reguła 8: redesign nie dodaje funkcji).
  Linia pod tytułem mówi „Continue to <aplikacja>” z nazwy klienta, który prosi o logowanie; nazwy organizacji przed
  podaniem adresu nie znamy, więc jej nie ma. Pod kartą: rząd znaków aplikacji (ozdobny, `aria-hidden`), z wyróżnioną
  aplikacją, która prosi (dla `-cli` i `-mcp` ta, do której należą), i tekst „No access yet? Ask your organization
  admin.” bez linku, bo nie ma dokąd prowadzić.
- **L3. Zakres: tylko motyw logowania.** Konsola konta Keycloak zostaje domyślna (osoby nie mają haseł, konsola jest
  rzadko używana), motyw e-maili też (brak SMTP).
- **L4. Tylko angielski** (`lang="en"`, bez przełącznika języków), jak cała suita.

## Co powstało

- `keycloak/themes/suite/login/`: `theme.properties` (rodzic `base`, czyli szablony Keycloak bez ich stylów; klasy
  formularzy z `base` wskazują na `dis-*`), `template.ftl` (wspólny układ wszystkich stron: znak suity, tytuł,
  opcjonalna linia, biała karta, komunikat z ikoną stanu, stopka), `login-username.ftl` (strona z adresem według
  kanwy), `messages/messages_en.properties` (słowa suity) i `resources/css/login.css` (tylko tokeny, Inter z motywu).
  Pozostałe strony to szablony `base` w tym układzie.
- `keycloak/suite.json`: `"loginTheme": "suite"`; `configure` ustawia go przy każdym uruchomieniu (puste pole wraca
  do motywu Keycloak).
- `browser-test/login-theme.test.ts`: realm testowy na prawdziwym Keycloak z obrazu, każda strona z tabeli wyżej
  (poza zgodą i wygasłą stroną) w szerokości komputera i telefonu: układ suity, Inter, axe-core WCAG 2.2 A i AA, bez
  przewijania w poziomie i bez błędu w konsoli; zrzuty w artefakcie CI `sign-in-theme-screenshots`.
- CI buduje obraz Keycloak i na nim uruchamia `test/keycloak.test.ts` oraz test motywu; wydanie buduje go, sprawdza
  start i pliki motywu, potem publikuje.

## Wdrożenie

1. Wydanie di-identity z obrazem `di-identity-keycloak`.
2. `suite.yaml` w dbqm45/di-contract: nowa wersja di-identity.
3. dbqm45/di-deploy: usługa `keycloak` na `ghcr.io/dbqm45/di-identity-keycloak:${DI_IDENTITY_TAG}`, nowy
   `DI_IDENTITY_TAG`; workflow Deploy z akceptacją w środowisku `prod`.
4. Na serwerze: `docker compose --profile admin run --rm identity-admin configure` (ustawia `loginTheme`).

Kolejność jest bezpieczna w obie strony: Keycloak bez motywu, któremu realm wskazuje `suite`, pokazuje strony
wbudowane i zapisuje w logu `Failed to find LOGIN theme suite, using built-in themes` (sprawdzone na 26.7.5); obraz z
motywem bez `configure` wygląda jak dotąd.

## Ryzyka

- Nowa wersja Keycloak może zmienić szablony `base`. Wersja jest przypięta w `keycloak/Dockerfile`, a test w CI
  otwiera każdą stronę na zbudowanym obrazie; podbicie wersji idzie razem z tym testem.
- Nowy pakiet w GitHub Container Registry: przy pierwszym wydaniu trzeba sprawdzić, że serwer może go pobrać (te same
  uprawnienia co `di-identity`).
- Pierwszy start nowego obrazu trwa chwilę dłużej (Keycloak przebudowuje konfigurację); baza się nie zmienia.
