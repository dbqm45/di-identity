# Admin Console w wyglądzie suity i strona startowa — plan

Stan: 2026-12-09, **decyzje 1–6 przyjęte przez właściciela 2026-12-09** (rekomendacje niżej bez zmian). Źródło zakresu: `dbqm45/pdi`
`docs/plan-budowy-suity.md` §8.1a, krok 2 (Admin Console: powłoka i jej strony, a w tym kroku także strona startowa
suity dla każdego członka organizacji). Wygląd: „DI Suite Design System” (zasady, tokeny, komponenty `dis-*`), ekrany
w kanwie „DI Suite — wspólny design v3”, tokeny w `dbqm45/di-contract` `design/` (od `dbqm45/di-contract#83`).

## Co jest dziś

- Konsola to strony HTML z serwera (`src/admin/pages.ts`, ok. 520 linii) **bez skryptu**: CSP
  `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'`. Każde działanie to formularz z tokenem sesji.
  Styl to jeden blok `STYLE` w `<style>`, własne kolory (niebieski akcent `#2846b5`), `system-ui`.
- Nawigacja to poziomy pasek z dziewięcioma pozycjami: People, Invitations, Sign-in, Agents, Applications,
  Connections, Operating model, Channels, Change log. Przełącznik organizacji to linki obok nazwy.
- Wejść może tylko osoba z rolą `di-admin:admin` w organizacji (`/admin/callback`); `/admin` przekierowuje na
  People pierwszej organizacji. Członek bez tej roli dostaje odmowę. Od `dbqm45/di-deploy#18` adres główny suity
  przekierowuje na `/admin`, więc dziś zwykły członek po zalogowaniu widzi odmowę.
- Stany połączeń (Connections) to słowo w kolorze (`state-ok/warn/bad/off`), bez ikony.
- Działania niszczące (Remove from …, Revoke, Remove this sign-in, Remove this rule, Disable all agents) to zwykłe
  przyciski bez potwierdzenia.

## Zasady (z design systemu i §8.1a)

- Jedna powłoka suity: menu boczne 248 px na `canvas` (przełącznik przestrzeni, nawigacja aplikacji, sekcja
  Connected, zalogowana osoba), pasek górny w białej karcie (ścieżka „aplikacja / strona”, przełącznik aplikacji).
- Tokeny z `di-contract` `design/tokens.css` jako zmienne CSS, klasy `dis-*` jak w `components/bundle.css`.
- Stan zawsze jako `StatusPill`: ikona i słowo, pięć stanów (gotowe, w toku, czeka, problem, neutralny).
- Jeden czarny przycisk na ekran; działanie niszczące potwierdza okno z czerwonym przyciskiem; fiolet tylko dla
  zaznaczenia i AI.
- Konsola zostaje **bez skryptu**: to jej zabezpieczenie (CSP `default-src 'none'`). Wszystko, co w design systemie
  robi React, tu robi HTML i CSS (`<details>` dla rozwijanych menu, osobna strona albo `:target` dla okna).
- Treść stron i reguły dostępu się nie zmieniają: zmienia się wygląd i dochodzi strona startowa.

## Decyzje właściciela (2026-12-09)

1. **Skąd tokeny.** `contract/` przypina się do tagu `contract-v*`, a `design/` leży poza kontraktem i nie ma
   własnych tagów. Propozycja: osobny pin `tools/design-pin.json` z commitem `main` di-contract
   (`dec27098…`, merge #83) i `npm run design:sync`/`design:check` (to samo narzędzie co `contract:sync`), kopia w
   `src/admin/design/tokens.css`, CI sprawdza zgodność. Inne wyjście: pierwszy tag kontraktu po #83 i jeden pin dla
   obu, ale wtedy wygląd zmienia się tylko z wersją kontraktu.
2. **Czcionka Inter.** Design system ładuje ją z Google Fonts. To wymaga zgody CSP na obcy host i wysyła adres IP
   każdej osoby do Google (w UE ryzyko RODO). Propozycja: Inter (licencja OFL) we własnych plikach `woff2`, podawany z
   `/admin/assets/`, `font-src 'self'`; bez pliku wraca `system-ui`.
3. **CSS jako plik.** Propozycja: jeden arkusz `/admin/assets/console.css` (tokeny + klasy `dis-*` potrzebne
   konsoli), z sumą w nazwie lub `ETag`; CSP `style-src 'self'` zamiast `'unsafe-inline'`, więc bezpieczniej niż dziś.
4. **Znaki aplikacji.** W design systemie są w `bundle.js` (React), a pliki SVG istnieją tylko w kanwie. Propozycja:
   SVG znaków (kolor i mono) dołożyć do `di-contract` `design/marks/` (osobny PR, bez wersji kontraktu) i
   przypiąć razem z tokenami; konsola wstawia je jako `<img>` z `/admin/assets/marks/`. Do tego czasu kafelek z
   inicjałami.
5. **Czego powłoka na razie nie ma.** Wyszukiwanie w całej suicie (⌘K) i powiadomienia nie mają jeszcze źródła
   danych (DI Assistant, wspólna skrzynka), a bez skryptu nie działa skrót klawiszowy. Propozycja: nie pokazywać
   martwych kontrolek; pasek górny ma ścieżkę i przełącznik aplikacji (`<details>`), a miejsce na wyszukiwanie i dzwonek
   dochodzi, gdy będzie źródło. Wstecz/dalej robi przeglądarka.
6. **Strona startowa.** Propozycja: `/admin` dla każdego członka organizacji, nie tylko administratora:
   - zalogowanie przez suitę jak dziś, ale sesja dostaje listę organizacji osoby i jej role w każdej;
   - „Your apps”: aplikacje, w których osoba ma rolę w tej organizacji, z linkiem pod adres aplikacji
     (`APP_URL_<CLIENT_ID>`, ten sam co dziś na stronie Applications); „More in the suite”: reszta włączonych
     aplikacji, znak czarno-biały, 50%, „No access”;
   - administrator widzi dodatkowo nawigację konsoli w menu bocznym; strony konsoli i każde działanie dalej wymagają
     `di-admin:admin` w tej organizacji (sprawdzane na serwerze jak dziś);
   - adres główny suity (`ROOT_DOMAIN`) dalej przekierowuje na `/admin`, więc zmiana w di-deploy nie jest potrzebna.
   Publiczna strona dla odwiedzających (cennik, demo) to osobna rzecz, projektowana przez właściciela (§8.1a).

## Kroki

Każdy krok to osobny PR w di-identity (wydanie przez workflow Release), potem wersja w `suite.yaml` i
`env.example/root.env` di-deploy oraz wdrożenie workflow Deploy.

0. **Ten plan** (`docs/plan-admin-console-wyglad.md`).
1. **Tokeny, czcionka, arkusz i powłoka:** pin `design/` (decyzja 1), `/admin/assets/` (arkusz, czcionka, znaki),
   CSP bez `'unsafe-inline'`; menu boczne (przełącznik organizacji, nawigacja w dwóch grupach: *Organization* —
   People, Invitations, Sign-in, Agents; *Suite* — Applications, Connections, Operating model, Channels; Change log na
   dole), pasek górny ze ścieżką i przełącznikiem aplikacji; wszystkie strony na klasach `dis-*` (`Frame`, `Table`,
   `Field`, `Button`, `Tag`), stany połączeń jako `StatusPill`. Testy: każda strona ma powłokę, jedną `dis-btn--primary`
   najwyżej, żadnego `style=` ani `<script>`, każdy stan z ikoną i słowem.
2. **Potwierdzenia działań niszczących:** przycisk `danger` prowadzi do strony z pytaniem („Remove Anna from di?”),
   opisem skutku i czerwonym przyciskiem; sam POST bez potwierdzenia dalej działa dla formularzy z tokenem.
3. **Strona startowa** (decyzja 6): sesja członka, „Your apps” i „More in the suite”, odmowa tylko dla osoby spoza
   organizacji.
4. **Sekcja Connected** w menu bocznym: narzędzia z Connections ze stanem z ostatniego odczytu (pamięć podręczna
   kilka minut, żeby każda strona nie pytała wszystkich aplikacji); niepołączone przygaszone, link „Connect” do
   Connections. Oficjalne logo narzędzi (simple-icons, licencja CC0) w `/admin/assets/`.
5. **Sprawdzenie w przeglądarce:** zrzuty każdej strony w Chromium (Playwright jako zależność tylko do testów) w
   osobnym zadaniu CI, sprawdzenie kontrastu WCAG 2.2 AA (axe-core) i braku przewijania strony w poziomie.

6. **Wspólny arkusz z di-contract** (krok 2 planu `docs/plan-redesign-suity.md` w `dbqm45/pdi`): pin `design/`
   obejmuje też `components.css` (wspólne klasy `dis-*`), `marks/`, `icons/` i `fonts/`. Powłoka, pigułki, kafle i
   okna są ze wspólnego arkusza; `console.css` trzyma tylko `@font-face`, klasy `ac-*` stron konsoli i zwykły
   znacznik formularzy i tabel. Kafle aplikacji pokazują znaki z `marks/` zamiast inicjałów (inicjały zostają, gdy
   aplikacja nie ma znaku); ikony stanów i powłoki są z `icons/`; czcionka jest z `fonts/`, a własna kopia w
   `src/admin/assets/fonts/` znika. Decyzje 2–4 wyżej (czcionka u siebie, jeden arkusz, znaki z di-contract)
   zostają; zmienia się tylko to, skąd są pliki.

Po kroku 1 w `dbqm45/pdi` `docs/plan-budowy-suity.md` §8.1a odnotować postęp; kolejne aplikacje (DI Decision, DI
Release…) biorą tę samą powłokę z tego kroku jako wzór w HTML bez skryptu.

## Przy okazji

- `src/admin/apps.ts` mówi o DI Decision, że konsola pdi działa tylko na komputerze każdej osoby. Od DA4 działa też
  jako usługa (`DECIDE_DOMAIN`); link do ustawień do poprawienia w kroku 1.
