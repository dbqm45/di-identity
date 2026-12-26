# Administrator firmy bez właściciela suity: przegląd i plan

Stan: 2026-12-24, przegląd kodu na `24c44c9` (0.1.51, kontrakt 0.43.0); plan do przyjęcia. Źródło: `dbqm45/pdi`
`docs/plan-pilot-uzytkownikow.md`, decyzja 5 i etap 1, punkt 7. Zależy od tego etap 2 (przyjęcie firmy).

Cel: administrator firmy sam prowadzi swoją organizację w Admin Console: zaproszenia, role, włączone aplikacje,
połączenie z modelem, Slack. Właściciel suity zakłada organizację i na tym kończy.

Przegląd powstał z czytania kodu, testów i konfiguracji `dbqm45/di-deploy`. Niczego nie sprawdzano na serwerze.
Zachowanie innych aplikacji jest oznaczone „do sprawdzenia”, gdy wynika tylko z dokumentów.

## Przegląd: od pierwszego logowania do zaproszenia zespołu

**Sam** = administrator robi to w konsoli bez pomocy. **Właściciel** = potrzebne polecenie na serwerze, plik env albo
panel właściciela. **Częściowo** = działa pod warunkiem z ostatniej kolumny.

| # | Zadanie | Kto | Plik albo ekran | Co stoi na przeszkodzie |
|---|---|---|---|---|
| 1 | Założenie organizacji | właściciel | `org create`, `src/cli.ts` | tak ma zostać (etap 2, krok 1 planu pilota) |
| 2 | Pierwsze logowanie przez Google | właściciel | Google Cloud, lista Test users (di-deploy `HETZNER.md` §7) | klient Google jest w trybie Testing: wchodzą tylko dopisane konta |
| 3 | Rola pierwszego administratora | właściciel | `org add-member`, `role grant`, `src/cli.ts` | osoba musi się raz zalogować i dostać odmowę, potem dwa polecenia i ponowne logowanie |
| 4 | Wejście do konsoli, przełączenie organizacji | sam | `/admin`, `src/admin/routes.ts`, menu w `src/admin/pages.ts` | — |
| 5 | Dowiedzenie się, od czego zacząć | brak | strona startowa, `homeBody` w `src/admin/pages.ts` | konsola nie ma listy pierwszych kroków |
| 6 | Zaproszenie osoby linkiem, odwołanie zaproszenia | częściowo | **Invitations** | link działa, ale osobę z Google właściciel musi najpierw dopisać do Test users (wiersz 2) |
| 7 | Dodanie osoby po e-mailu | sam | **People** | osoba musi się raz zalogować; luka izolacji I2 (niżej) |
| 8 | Role: nadanie, odebranie; usunięcie osoby | sam | **People** | — (ostatni administrator jest chroniony) |
| 9 | Drugi administrator firmy | sam | **Invitations** albo **People**, rola `di-admin:admin` | — |
| 10 | Włączenie i wyłączenie aplikacji | częściowo | **Applications**, `src/admin/packages.ts` | nowa organizacja ma włączone wszystko, także aplikacje obsługujące jedną organizację (niżej) |
| 11 | Domena firmy | właściciel | trzeci argument `org create` | konsola tylko czyta domeny; dla istniejącej organizacji nie ma nawet polecenia |
| 12 | Własne logowanie firmy (OIDC, SAML) | częściowo | **Sign-in**, `src/keycloak/org-provider.ts` | bez domeny (wiersz 11) lista domen jest pusta i formularza nie da się zapisać |
| 13 | Adres modelu, lista modeli, sprawdzenie | częściowo | **AI model**, `src/admin/model-connection.ts` | oba sposoby uwierzytelnienia mają ograniczenie przy wielu firmach (I3, niżej) |
| 14 | Klucz do gatewaya (`app_key`) | właściciel | env każdej aplikacji w di-deploy, np. `CI_AI_GATEWAY_KEY` | jeden klucz na aplikację w całej instalacji, nie na organizację |
| 15 | Podłączenie i odłączenie Slacka | częściowo | **Channels** (#63, #64) | administrator nadaje sobie `di-channels:admin`; właściciel raz włącza OAuth aplikacji Slack (di-deploy `README.md`); DI Channels wymaga DI Definition albo DI Decision (D3) |
| 16 | Godziny ciszy, zatwierdzający, obserwowane kanały | sam | **Channels** | zatwierdzający tylko z rolą w DI Decision |
| 17 | Operating model | częściowo | **Operating model** | DI Decision obsługuje jedną organizację (`PDI_SUITE_ORGANIZATION`) |
| 18 | Stan połączeń z narzędziami | sam (odczyt) | **Connections** | zmienia się go w aplikacjach; przestrzeń w DI Release zakłada właściciel (etap 2, krok 1) |
| 19 | Agenci: lista, wyłączenie, wyłącznik wszystkich | sam | **Agents** | — |
| 20 | Agenci: utworzenie, role, odnowienie przeglądu | właściciel | `agent create`, `src/keycloak/agents.ts` | klucz publiczny leży na serwerze, ról później nie da się zmienić (D5) |
| 21 | Dziennik zmian organizacji | sam (odczyt) | **Change log** | ostatnie 100 wpisów |

Wniosek: codzienne prowadzenie organizacji działa bez właściciela. Zatrzymuje się na starcie (wiersze 2, 3, 5), przy
domenie (11, 12), aplikacjach niegotowych na wiele firm (10, 15, 17) i kluczu modelu (13, 14).

### Aplikacje a wiele organizacji

Według planu pilota (2026-12-23) i `compose.yaml` w di-deploy:

| Aplikacja | Druga firma | Skąd wiadomo |
|---|---|---|
| Sprintdeck, DI Channels | gotowe | etap 1, punkty 1 i 2; akcje DI Channels do DI Definition i DI Decision nadal tylko w `SUITE_ORGANIZATION` |
| DI Release | gotowe | przestrzenie robocze, `tenants.suite_organization` |
| DI Release Control | gotowe | koordynator 2026-12-24: kroki 1–5 jej planu, na prod 0.7.18 |
| DI Quality | gotowe | koordynator 2026-12-24: od 0.1.8 (izolacja w CI, `qa login --organization`); kryteria z DI Definition dla drugiej organizacji dopiero po kroku 6 DI Definition |
| DI Definition | gotowe | od 0.5.0 (plan wielodostępności w `dbqm45/ci_for_sdlc`, kroki 1–10); `singleOrganization` zdjęte 2026-12-25, więc DI Channels jest dostępny razem z nim (D3) |
| DI Decision | jedna organizacja | `PDI_SUITE_ORGANIZATION`; kod gotowy, ale drugą organizację przyjmie dopiero po `PDI_REGISTRIES_PATH` na serwerze; w `keycloak/suite.json` z `singleOrganization: true` (krok 4) |

## Izolacja organizacji

Każda trasa `/admin/o/:org/…` sprawdza organizację w sesji, a osobę, zaproszenie i agenta szuka tylko w tej organizacji.
Testy obejmują dziś wybrane strony (AC-03b, AC-04, AC-08, AC-17, AC-30, AC-35, OM-02, AI-05), ale nie wszystkie trasy.
Przegląd znalazł trzy luki:

- **I1. Odebrane uprawnienie działa dalej.** Lista administrowanych organizacji jest zapisywana w sesji przy logowaniu
  i nie jest sprawdzana ponownie (`sessionOf`, `change` w `src/admin/routes.ts`). Usunięty administrator czyta i
  zmienia organizację do końca sesji, czyli do 12 godzin. Jego otwarte linki zaproszeń działają do 7 dni, także z rolą
  `di-admin:admin`, więc może nimi wrócić.
- **I2. Dodanie po e-mailu sięga poza organizację.** `directory.add` szuka osoby w całym realmie. Administrator firmy A
  może dodać osobę z firmy B bez jej zgody i zobaczyć jej nazwisko, a sama odpowiedź mówi, czy adres ma konto w suicie.
- **I3. Uwierzytelnienie u modelu nie rozróżnia organizacji.** Token suity dla gatewaya jest jeden na aplikację, bez
  organizacji: gateway firmy A mógłby przez 5 minut użyć go u firmy B (opisane w [`gateway-modelu.md`](gateway-modelu.md),
  „Ograniczenie”). Zalecany tam klucz w aplikacji też jest jeden na instalację. Jeśli aplikacja wysyła go pod adres
  dowolnej organizacji, firma podająca swój adres dostanie cudzy klucz. **Do sprawdzenia w DI Channels, DI Definition,
  DI Decision i DI Quality.** Zamknięta krokami 8a–8f [planu modelu](plan-model-wielu-firm.md): każda organizacja ma
  własnego odbiorcę, a wspólnego nie ma; klucz instalacji nadal tylko dla organizacji suity (M3).

## Decyzje do podjęcia

| # | Pytanie | Rekomendacja |
|---|---|---|
| D1 | Dodawanie po e-mailu przy wielu firmach (I2) | Zostaje dla osób, które nie są w żadnej innej organizacji. W pozostałych przypadkach jedna i ta sama odmowa, bez rozróżnienia „nie ma konta” i „jest w innej firmie”: „wyślij zaproszenie linkiem”. Przy jednej organizacji zmienia się tylko tekst odmowy |
| D2 | Skąd konsola wie, które aplikacje są gotowe na wiele firm | Pole `singleOrganization: true` przy kliencie w `keycloak/suite.json` (nie trafia do Keycloak) i zmienna `SUITE_ORGANIZATION` usługi. Oznaczoną aplikację może włączyć tylko ta organizacja. Gdy aplikacja skończy etap 1, pole znika w małym PR. Bez zmiennej wszystko działa jak dziś. Odrzucone: lista dla każdej firmy, bo to ręczna praca właściciela przy każdej firmie i aplikacji |
| D3 | DI Channels bez DI Definition i DI Decision | Zasada zostaje: Slack dochodzi firmie razem z pierwszą z tych aplikacji, bo dziś akcje ze Slacka i tak działają tylko w `SUITE_ORGANIZATION`. Skutek: **pierwsza firma nie podłączy Slacka, dopóki jedna z nich nie skończy etapu 1**. Druga możliwość: zdjąć wymaganie, gdy firmie nie są dostępne obie |
| D4 | Domena firmy z konsoli | Tak, ale dopiero po potwierdzeniu rekordem TXT w DNS. Domena kieruje logowanie wszystkich osób z tym adresem do dostawcy organizacji, więc bez dowodu firma mogłaby przejąć cudzą domenę albo `gmail.com` |
| D5 | Agenci z konsoli | Nie w pilocie: pierwsze firmy nie mają DI Decision, dla której agenci powstali. Zostają polecenia właściciela; osobny plan, gdy DI Decision obsłuży wiele firm |
| D6 | Token modelu z organizacją (I3) | Odbiorca osobny dla organizacji, `di-model-gateway:<alias>`. Nie zmienia roszczenia `organization` ani ról, ale wymaga zmian w czterech aplikacjach i w gatewayu, więc najpierw osobny plan (krok 8) |
| D7 | Test users w Google | Zostaje u właściciela (decyzja 2 planu pilota). Konsola mówi o tym przy zaproszeniu, a firma z własnym logowaniem (krok 6) tego nie potrzebuje |

Żaden krok nie zmienia kształtu `organization` ani `organization.<alias>.resource_access.<klient>.roles`. Gdyby okazało
się to potrzebne, praca staje do decyzji właściciela.

## Kroki

Każdy krok to osobny PR po sygnale właściciela: najpierw czerwone testy, potem kod.

1. **Test izolacji i test jednej organizacji.** Bez zmiany działania. Zrobione 2026-12-24
   (`test/admin-isolation.test.ts`, `test/organization-store-scenario.ts`, katalog konsoli w `test/keycloak.test.ts`).
   - Dwie organizacje, administrator tylko `acme`. Test bierze wszystkie zarejestrowane trasy `/admin/o/:org/…`, więc
     nowa trasa bez sprawdzenia organizacji nie przejdzie. Każda dla `globex`: 404, bez nazw, osób i ustawień `globex`
     w odpowiedzi i bez zmiany w danych.
   - Identyfikatory z `globex` pod adresem `acme` (osoba, zaproszenie, agent): 404 i brak zmiany.
   - Listy, dziennik, zaproszenia, wyłączone aplikacje i połączenie z modelem `acme` nie zawierają niczego z `globex`;
     także na Postgresie (`test/db.test.ts`).
   - Jedna organizacja: te same strony, włączone aplikacje i cała droga od logowania do przyjętego zaproszenia jak dziś.
2. **Odebrane uprawnienie kończy się od razu (I1).** Zrobione 2026-12-24 (`standing` w `src/admin/routes.ts`,
   `test/admin-standing.test.ts`). Każda zmiana czyta rolę `di-admin:admin` w tej organizacji na nowo,
   a otwarcie strony najwyżej 60 s po poprzednim odczycie. Sesja może tylko stracić uprawnienia, nigdy zyskać; gdy
   Keycloak nie odpowiada, konsola odmawia. Link zaproszenia przestaje działać, gdy jego autor nie jest już
   administratorem.
3. **Dodawanie po e-mailu w granicach organizacji (I2, D1).** Zrobione 2026-12-24 (`addableByEmail` w
   `src/keycloak/people.ts`, `test/directory-add.test.ts`). Test także na prawdziwym Keycloak.
4. **Aplikacje dostępne dla firmy (D2, D3).** Zrobione 2026-12-24 (`unavailableIn` w `src/admin/packages.ts`,
   `test/admin-availability.test.ts`). `singleOrganization` i `SUITE_ORGANIZATION`. Niedostępnej aplikacji nie da
   się włączyć, nadać w niej roli ani do niej zaprosić, a strona Applications mówi dlaczego. Znika też z listy
   `GET /api/suite/applications` (kształt odpowiedzi bez zmian).
   - 2026-12-25: pole zdjęte z DI Definition (wiele organizacji od 0.5.0); zostaje przy DI Decision do czasu
     `PDI_REGISTRIES_PATH`. Test AV-07 sprawdza, że inna organizacja włącza DI Definition i DI Channels.
   (Formularz po utworzeniu zaproszenia pokazywał też role wyłączonych aplikacji; poprawione w kroku 2.)
5. **Pierwsze kroki.** Zrobione 2026-12-24 (`firstSteps` w `src/admin/first-steps.ts`,
   `test/admin-first-steps.test.ts`). Na stronie startowej administratora lista liczona ze stanu organizacji, bez nowej tabeli: drugi
   administrator, zaproszenie zespołu, aplikacje, logowanie firmy, model, Slack; każdy z linkiem i stanem. Pokazuje tylko
   to, co firma może zrobić, a przy zaproszeniu uprzedza o Test users (D7). Znika, gdy wszystko jest gotowe.
6. **Domena firmy (D4).** Zrobione 2026-12-24 (`src/admin/domains.ts`, `src/keycloak/org-domains.ts`, migracja
   `007_pending_domains.sql`, `test/admin-domains.test.ts`). Na stronie **Sign-in**: dodanie domeny, rekord TXT do wpisania w DNS, „Check”, usunięcie
   nieużywanej domeny. Do Keycloak trafia dopiero potwierdzona. Nowa migracja na oczekujące domeny; odmowa dla domeny
   zajętej nie mówi, przez kogo. Domeny ustawione przez `org create` zostają bez zmian.
   - 2026-12-26: sprawdzone na serwerze z prawdziwym DNS (Cloudflare). Domena testowa
     `txt-check.deliveryintelligence.dev` w organizacji `di`: po dodaniu rekordu
     `_di-suite.txt-check.deliveryintelligence.dev` „Check” przeniósł ją do potwierdzonych; potem usunięta z
     konsoli. Kontener usługi odpytuje więc publiczny DNS systemowym resolverem bez zmian w konfiguracji.
7. **Zaproszenie pierwszego administratora.** Zrobione 2026-12-24 (`inviteFirstAdmin` w `src/admin/owner-invitation.ts`,
   `test/owner-invitation.test.ts`). Polecenie `org invite-admin <alias>` wypisuje jednorazowy link z rolą
   `di-admin:admin`. Osoba loguje się raz i od razu jest administratorem, a wiersz 3 przeglądu znika. Etap 2, krok 1.
8. **Model dla wielu firm (I3, D6).** Plan z wynikiem sprawdzenia aplikacji: [`plan-model-wielu-firm.md`](plan-model-wielu-firm.md)
   (2026-12-24); potem kroki w każdej z nich.
   Zmiana w realmie tylko przez `suite.json` i `configure`.

Kroki 1–4 są potrzebne przed pierwszą firmą. Krok 7 skraca jej przyjęcie, 5 i 6 mogą dojść później. Krok 8 jest
warunkiem włączenia AI drugiej organizacji.

Prośby o role i klientów dla DI Definition, DI Decision i DI Quality przychodzą przez właściciela i są osobnymi małymi
PR, poza tą numeracją.

## Potrzeby wobec innych repozytoriów

| Krok | Repozytorium | Co |
|---|---|---|
| 4 | `dbqm45/di-deploy` | `SUITE_ORGANIZATION: ${SUITE_ORGANIZATION:-}` w `environment` usługi `identity` |
| 4 | sesje DI Release Control, DI Definition, DI Decision, DI Quality | sygnał przez właściciela, gdy aplikacja obsługuje wiele organizacji; DI Quality: czy już obsługuje |
| 7 | `dbqm45/di-deploy` | `DATABASE_URL`, `DATABASE_SSL` i `ADMIN_PUBLIC_URL` w usłudze `identity-admin` (dziś ma tylko Keycloak); nowa kolejność w `HETZNER.md` §9 |
| 8 | DI Channels, DI Definition, DI Decision, DI Quality | odpowiedź: czy klucz gatewaya z env (`DI_CHANNELS_AI_GATEWAY_KEY`, `CI_AI_GATEWAY_KEY`, `PDI_AI_GATEWAY_KEY`, `QA_AI_GATEWAY_KEY`) może trafić pod adres innej organizacji niż `SUITE_ORGANIZATION` |

`dbqm45/di-contract`: nic w krokach 1–7.

## Czego nie robi

- Nie dodaje samodzielnej rejestracji, haseł ani zakładania organizacji przez firmę.
- Nie wysyła poczty: link zaproszenia administrator przekazuje sam.
- Nie zapisuje w konsoli kluczy do modeli (DS2) i nie usuwa organizacji (etap 2, krok 3).
