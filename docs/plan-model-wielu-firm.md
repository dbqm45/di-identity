# Model AI dla wielu firm na jednej instalacji: przegląd i plan (krok 8)

Stan: 2026-12-24, plan do przyjęcia, bez kodu. Krok 8 planu [`plan-administrator-firmy.md`](plan-administrator-firmy.md),
luka I3 i decyzja D6. Do czasu wykonania tego planu druga organizacja nie ustawia połączenia z modelem: konsola nie
proponuje jej tego w pierwszych krokach (krok 5), ale strony **AI model** jeszcze nie blokuje (krok 8a niżej).

Przegląd powstał z czytania kodu w `main` czterech aplikacji 2026-12-24, bez uruchamiania ich i bez serwera:
`dbqm45/di-channels` (`10941c9`), `dbqm45/ci_for_sdlc` (DI Definition, `f34c6f6`), `dbqm45/pdi` (DI Decision,
`7dcbbd5`), `dbqm45/qa-platform` (polecenie `qa` DI Quality, `56a8d75`) i `dbqm45/di-quality` (serwer DI Quality,
`d7e7001`). Zachowanie Keycloak sprawdzono na lokalnym
Keycloak 26 z realmem z `configure` (niżej, „Sprawdzone na Keycloak”).

## Problem

Połączenie z modelem należy do organizacji (`model_connections`, kontrakt `model-connection` 0.40.x): adres gatewaya
podaje jej administrator. Aplikacja uwierzytelnia się u gatewaya jednym z dwóch sposobów i oba są dziś wspólne dla
całej instalacji:

- **`suite_token`**: token klienta modelu aplikacji (`<aplikacja>-model`, `aud` = `di-model-gateway`, bez organizacji).
  Gateway firmy A, który dostał taki token, może przez 5 minut użyć go u gatewaya firmy B
  ([`gateway-modelu.md`](gateway-modelu.md), „Ograniczenie”).
- **`app_key`**: klucz w środowisku aplikacji (`DI_CHANNELS_AI_GATEWAY_KEY`, `CI_AI_GATEWAY_KEY`, `PDI_AI_GATEWAY_KEY`,
  `QA_AI_GATEWAY_KEY`), jeden na instalację. Jeśli aplikacja wysyła go pod adres dowolnej organizacji, firma, która poda
  adres własnego serwera, dostanie klucz cudzego gatewaya.

## Wynik sprawdzenia aplikacji

| Aplikacja | Ile organizacji ma model dziś | `app_key`: czy klucz trafia pod adres innej organizacji niż `SUITE_ORGANIZATION` | `suite_token` |
|---|---|---|---|
| DI Channels | **wiele**: `SuiteModels` tworzy osobny `SuiteModel` dla każdej obsługiwanej organizacji (domyślnej i każdej z podłączonym Slackiem, `servedOrganizations` w `src/organizations.ts`) | **tak**: `src/suite-model.ts`, komentarz `SuiteModels`: „The installation's credentials (the model client, DI_CHANNELS_AI_GATEWAY_KEY) are the same for all of them”; `credential()` daje ten sam klucz dla każdego `conn.base_url` | ten sam token `di-channels-model` dla wszystkich organizacji |
| DI Definition | jedna: model z suity tylko dla pierwszej przestrzeni (`access.isFirst(w)` w `packages/server/src/app.ts`), reszta korzysta z własnych ustawień instalacji | nie dziś. Plan wielodostępności DI Definition (`docs/plan-wielodostepnosc.md`, krok 5) przewiduje osobny `SuiteModel` na organizację i `CI_AI_GATEWAY_KEY` „tylko dla domyślnej” | jeden token `di-definition-model`; po kroku 5 tamtego planu ten sam dla wielu organizacji |
| DI Decision | jedna: `PDI_SUITE_ORGANIZATION`, a odpowiedź o innej organizacji jest odrzucana (`connection_view` w `src/pdi/suite_model.py`) | nie dziś. Klucz `PDI_AI_GATEWAY_KEY` jest w środowisku kroku fazy fabryki (`dispatch_local.py`) | jeden token `di-decision-model`, wydaje go odbiornik pdi |
| DI Quality (serwer i `qa`) | **wiele**: `GET /api/v1/model` serwera (`src/quality/model-api.ts`) wybiera organizację z tokenu przesyłania projektu albo z ról osoby (edytor lub administrator DI Quality; przy kilku z nagłówka `X-Quality-Organization`) i czyta jej połączenie | serwer nie ma klucza: przy `app_key` odpowiada samym połączeniem, a klucz `QA_AI_GATEWAY_KEY` jest ze środowiska osoby albo CI (`packages/qa_execution/model_gateway.py` w qa-platform). Osoba w dwóch organizacjach z kluczem organizacji A wyśle go do gatewaya B, jeśli B ma `app_key` | **ten sam token dla każdej organizacji**: `source.gatewayToken()` bez organizacji (`src/quality/model-gateway.ts`), klient `di-quality-model` |

Wniosek:
- DI Channels ma lukę już dziś, jeśli druga organizacja z podłączonym Slackiem ustawi połączenie z modelem: przy
  `app_key` dostanie klucz instalacji, a przy `suite_token` token, którego jej gateway może użyć u innej organizacji.
- DI Definition i DI Decision są bezpieczne, dopóki obsługują jedną organizację (`singleOrganization` w
  `keycloak/suite.json`, krok 4). Problem wróci w kroku, w którym obsłużą wiele organizacji. DI Definition ma od
  kroku 8c osobny token na organizację i od 2026-12-25 nie ma już `singleOrganization`.
- DI Quality obsługuje wiele organizacji i ma tę samą lukę przy `suite_token`: wydaje każdej organizacji ten sam
  token. Jej własny plan (`docs/plan-wielodostepnosc.md` w `dbqm45/di-quality`) zaleca na ten czas `app_key`. Przy
  `app_key` wysyła klucz osoby, a nie instalacji: ryzyko jest mniejsze, ale to samo (M4).

## Decyzje do podjęcia

| # | Pytanie | Rekomendacja |
|---|---|---|
| M1 | Odbiorca tokenu dla organizacji (D6) | `aud` = `di-model-gateway:<alias>`: zakres klienta (client scope) `model-gateway-<alias>` z mapperem odbiorcy, opcjonalny dla każdego klienta modelu. Aplikacja prosi o token z `scope=model-gateway-<alias>` organizacji, do której gatewaya idzie. Gateway przyjmuje tylko swój odbiorcę. Roszczenie `organization` i role zostają bez zmian (token klienta modelu i tak ich nie ma) |
| M2 | Co z dzisiejszym odbiorcą `di-model-gateway` | Na czas przejścia zostaje w tokenie obok nowego (lista `aud`). Gateway organizacji suity (dziś `di`) przechodzi na `di-model-gateway:di`, a potem `configure` zdejmuje wspólnego odbiorcę z klientów modelu. Do tego czasu gateway drugiej organizacji nie może przyjmować `di-model-gateway`, bo to właśnie ten token da się powtórzyć |
| M3 | `app_key` dla innej organizacji niż `SUITE_ORGANIZATION` | Klucz instalacji (`DI_CHANNELS_AI_GATEWAY_KEY`, `CI_AI_GATEWAY_KEY`, `PDI_AI_GATEWAY_KEY`) idzie tylko pod adres `SUITE_ORGANIZATION`. Przy `app_key` innej organizacji aplikacja zgłasza `no_key`, zamiast wysyłać klucz. Konsola nadal zapisuje `app_key` każdej organizacji, bo `qa` wysyła klucz osoby, a nie instalacji (M4). Strona **AI model** mówi przy tym wyborze, które aplikacje nie dadzą wtedy AI tej organizacji. Klucze dla każdej organizacji w środowisku aplikacji (np. `…_AI_GATEWAY_KEY_<ALIAS>`) to praca właściciela przy każdej firmie: odrzucone na pilot |
| M4 | `QA_AI_GATEWAY_KEY` osoby w kilku organizacjach | `qa` wysyła klucz tylko wtedy, gdy organizacja logowania jest jedyną organizacją osoby albo gdy klucz ma przypisaną organizację (`QA_AI_GATEWAY_KEY_ORGANIZATION=<alias>`). Przyjęte w kroku 8e tak, jak zapisano; token, z którego nie da się odczytać organizacji, liczy się jak kilka (dbqm45/qa-platform#23) |
| M5 | Zakresy dla organizacji: kto je zakłada | `org create` (nowa organizacja) i `configure` (każda istniejąca, wielokrotnie, nigdy nie usuwa organizacji). Zakres organizacji usuniętej ręcznie zostaje do sprzątnięcia poleceniem; usuwanie organizacji to etap 2, krok 3 |

## Kroki

Każdy krok to osobny PR w swoim repozytorium po sygnale właściciela: najpierw czerwone testy, potem kod.

- **8a. DI Identity: odbiorca dla organizacji i reguła `app_key`.** Zrobione 2026-12-24 (`src/keycloak/model-scopes.ts`,
  `test/admin-model-app-key.test.ts`, test w `test/keycloak.test.ts`).
  - `configure` i `org create` zakładają `model-gateway-<alias>`: mapper odbiorcy `di-model-gateway:<alias>`,
    `include.in.token.scope: false`, opcjonalny dla każdego klienta z `modelClients`.
  - Test na prawdziwym Keycloak:
    - token bez zakresu ma tylko `di-model-gateway`;
    - z zakresem organizacji ma też jej odbiorcę;
    - zakres nieznanej organizacji daje `invalid_scope`;
    - klient produktu nie dostaje żadnego z tych zakresów.
  - Konsola: dla organizacji innej niż `SUITE_ORGANIZATION` strona **AI model** przy `auth: app_key` mówi, że klucz
    instalacji jej nie obsłuży (M3), a działa tylko klucz osoby w `qa`. Z `SUITE_ORGANIZATION` i bez zmiennej wszystko
    jak dziś. Pierwsze kroki pokazują punkt modelu także drugiej organizacji dopiero po kroku 8f.
  - `gateway-modelu.md`: nowy odbiorca, lista kontrolna, przykład Envoy z `di-model-gateway:<alias>`. Sprawdzenie z
    Envoy jak 2026-12-18.
- **8b. DI Channels:** token z `scope=model-gateway-<organizacja>` w `SuiteModel` każdej organizacji, osobno dla każdej
  w pamięci. `DI_CHANNELS_AI_GATEWAY_KEY` tylko dla `SUITE_ORGANIZATION`, a dla innej `no_key`. Test: dwie
  organizacje, każda dostaje token tylko ze swoim odbiorcą, a klucz nie wychodzi pod adres drugiej. Ten krok jest
  pilny: DI Channels obsługuje wiele organizacji już dziś. Zrobione 2026-12-24 (dbqm45/di-channels#42, DI Channels
  0.1.24 na produkcji).
- **8c. DI Definition:** to samo w kroku 5 jej planu wielodostępności (osobny `SuiteModel` na organizację). Zrobione
  2026-12-24 (dbqm45/ci_for_sdlc#200, DI Definition 0.5.3 na produkcji).
- **8d. DI Decision:** to samo, gdy DI Decision obsłuży wiele organizacji. Token wydaje odbiornik pdi dla organizacji
  przebiegu. Zrobione 2026-12-25 (dbqm45/pdi#377, obraz `sha-2ad7522` na produkcji): organizacja bez zakresu dostaje
  503 `no_gateway_scope`.
- **8e. DI Quality:** serwer wydaje `gateway_token` z `scope=model-gateway-<organizacja>` tej organizacji, którą
  `GET /api/v1/model` już wybrał (`gatewayToken(organization)` w `src/quality/model-gateway.ts`, osobno w pamięci dla
  każdej). `qa` według M4. Test w `model-api.test.ts`: dwie organizacje dostają tokeny z różnymi odbiorcami.
  Zrobione 2026-12-25 (dbqm45/di-quality#12, DI Quality 0.1.9 na produkcji; M4 w dbqm45/qa-platform#23, `qa` 0.2.12).
- **8f. Przejście i włączenie:** `configure` zdejmuje wspólny `di-model-gateway` z klientów modelu (M2). Konsola
  zaczyna proponować model drugiej organizacji. Kroki 8b–8e muszą być wtedy na produkcji, bo aplikacja bez zakresu
  dostanie token, którego żaden gateway już nie przyjmie (bez wycieku, ale AI tej aplikacji przestaje działać).
  Organizacja suity nie ma dziś połączenia z modelem (konsola 2026-12-24: „Model from: nowhere”), więc żaden gateway
  nie musi przechodzić na nowego odbiorcę. Zrobione 2026-12-25 (dbqm45/di-identity#78, DI Identity 0.1.59 na
  produkcji, `configure` uruchomione na serwerze): `configure` usuwa wszystkie mappery
  klientów modelu, więc token bez zakresu nie ma odbiorcy, a z zakresem ma tylko `di-model-gateway:<alias>`; punkt
  „Connect your AI model” w pierwszych krokach dostaje każda organizacja (bez `modelAllowed`).
- **8g. Gateway organizacji `di`** (decyzja właściciela 2026-12-24: do tego czasu AI w `di` zostaje wyłączone). Gateway
  tylko organizacji suity, nie gateway suity: inna firma podłącza swój (DS5). Od początku przyjmuje wyłącznie odbiorcę
  `di-model-gateway:di`, nigdy wspólnego.
  - Punkt wyjścia: przykład Envoy z [`gateway-modelu.md`](gateway-modelu.md) (JWKS suity, `azp` z listy klientów
    modelu, odbiorca organizacji), sprawdzony 2026-12-18.
  - Klucz dostawcy tylko w środowisku gatewaya, nigdy w aplikacjach ani w DI Identity; przez Caddy tylko `/v1/models`
    i wywołania modelu.
  - Na koniec: **AI model** → *Connect a model* z `auth: suite_token`, „Check the model” w każdej aplikacji.
  - Decyzje właściciela 2026-12-25: usługa `model-gateway` w `dbqm45/di-deploy` na serwerze suity (Envoy za Caddy),
    dostawca Anthropic, model domyślny `claude-opus-5-5`, adres `ai.deliveryintelligence.dev`, limit wydatków osobnego
    workspace w Anthropic Console (50 USD miesięcznie) i limit zapytań na minutę w Envoy.
  - Zrobione 2026-12-25 (dbqm45/di-deploy#124 i #125, na produkcji): gateway przyjmuje tylko `di-model-gateway:di`
    od czterech klientów modelu i przepuszcza tylko `GET /v1/models` i `POST /v1/messages`; klucz Anthropic tylko w
    `env/model-gateway.env`. #125 usunął adres gatewaya z aliasów Caddy w sieci suity: aplikacje słusznie odrzucają
    gateway pod adresem prywatnym (`MODEL_ALLOW_PRIVATE`), więc idą przez adres publiczny. Konsola: połączenie z
    `auth: suite_token`, protokół Anthropic, model domyślny `claude-opus-5-5`; DI Definition i DI Channels biorą model
    z tej strony, „Check the model” przeszło (DI Definition, 1441 ms). DI Quality (`qa --assist`) i DI Decision (drugi
    przegląd w tf) nie mają tras modelu dla konsoli: biorą adres i token przy uruchomieniu, więc potwierdzi je
    pierwsze takie uruchomienie w `di`.

Kolejność: 8a, 8b, potem 8c–8e razem z planami wielodostępności tych aplikacji, potem 8f, na końcu 8g. Do 8f druga
organizacja nie ustawiała połączenia z modelem; od 8f może (z tokenem suity).

## Potrzeby wobec innych repozytoriów

| Krok | Repozytorium | Co |
|---|---|---|
| 8a | `dbqm45/di-contract` | opis `auth: suite_token` w `model-connection.schema.json`: odbiorca `di-model-gateway:<alias>` (dziś „audience `di-model-gateway`”); kształt bez zmian, wersja poprawkowa |
| 8b | `dbqm45/di-channels` | krok 8b |
| 8c | `dbqm45/ci_for_sdlc` | krok 8c w kroku 5 planu wielodostępności (zrobione, #200) |
| 8d | `dbqm45/pdi` | krok 8d (zrobione, #377) |
| 8e | `dbqm45/di-quality`, `dbqm45/qa-platform` | krok 8e (zrobione, #12 i #23); w planie wielodostępności DI Quality zalecenie „`app_key` do czasu odbiorcy organizacji” zostaje do kroku 8f |
| 8f | — | tylko `configure`: organizacja suity nie ma gatewaya, nic nie przechodzi (zrobione, #78) |
| 8g | `dbqm45/di-deploy` | gateway organizacji `di` na `di-model-gateway:di` (zrobione, #124 i #125) |

`dbqm45/di-deploy`: nic, poza wydaniami.

## Sprawdzone na Keycloak (2026-12-24)

Lokalny Keycloak z obrazu `keycloak/Dockerfile`, realm `suite` z `configure`, klient `di-definition-model`. Dodano
ręcznie zakres `model-gateway-acme` z mapperem odbiorcy `di-model-gateway:acme`, jako opcjonalny dla tego klienta, tylko
na potrzeby próby; w kroku 8a robi to `configure`.

| Żądanie `client_credentials` | `aud` w tokenie |
|---|---|
| bez `scope` | `di-model-gateway` |
| `scope=model-gateway-acme` | `["di-model-gateway:acme", "di-model-gateway"]` |
| `scope=model-gateway-globex` (zakres nie istnieje) | brak tokenu: `invalid_scope` |

Wspólny odbiorca zostaje, dopóki klient ma swój mapper `audience` (M2). `scope` w tokenie jest pusty.

## Czego nie robi

- Nie zmienia kształtu `organization` ani `organization.<alias>.resource_access.<klient>.roles`.
- Nie zapisuje kluczy modeli w konsoli ani w bazie DI Identity (DS2).
- Nie buduje gatewaya suity: gateway należy do organizacji (DS5). Krok 8g to gateway jednej organizacji, `di`.
