# Gateway modelu organizacji: jak przyjmować tokeny suity

AN14, krok 4 (decyzja DS5 w `dbqm45/pdi` `docs/decyzje.md`, kontrakt 0.40.1 `model-connection`). Dla osoby, która w
organizacji utrzymuje gateway modeli (własną usługę przed modelem albo API dostawcy za pośrednikiem) i na stronie
**AI model** w Admin Console wybrała uwierzytelnienie **token suity** (`suite_token`). Druga możliwość, **klucz w
aplikacji** (`app_key`), nie potrzebuje niczego z tej instrukcji: każda aplikacja dostaje wtedy klucz gatewaya w
swoim środowisku (w DI Definition `CI_AI_GATEWAY_KEY`).

Sprawdzone 2026-12-18 na Keycloak 26.7 z realmem z `configure` i na Envoy 1.36.13 z plikiem
[`examples/envoy-model-gateway.yaml`](examples/envoy-model-gateway.yaml) (wyniki w „Jak to sprawdzono”).

## Co przychodzi do gatewaya

Aplikacja woła gateway sama, pod adresem z Admin Console (bez `/v1`), tylko przez https:

| Żądanie | Kiedy |
|---|---|
| `GET <adres>/v1/models` | „Read the model list” w konsoli i sprawdzenie, czy wybrany model jest nadal na liście |
| `POST <adres>/v1/messages` | protokół `anthropic`: „Check the model” i analizy |
| `POST <adres>/v1/chat/completions` | protokół `openai`: to samo |

Każde z nagłówkiem `Authorization: Bearer <token>`. Przy tokenie suity aplikacja nie wysyła `x-api-key` ani klucza
dostawcy. Token to JWT wydany przez DI Identity klientowi modelu tej aplikacji (`keycloak/suite.json`,
`modelClients`) w przepływie `client_credentials`:

| Część | Wartość |
|---|---|
| nagłówek | `alg` = `RS256`, `typ` = `JWT`, `kid` = identyfikator klucza z JWKS |
| `iss` | `https://<adres DI Identity>/realms/suite`, na serwerze z di-deploy `https://${ID_DOMAIN}/realms/suite` |
| `aud` | lista: `di-model-gateway:<alias>` twojej organizacji (o token z tym odbiorcą aplikacja prosi zakresem `model-gateway-<alias>`, krok 8a [planu](plan-model-wielu-firm.md)) i wspólny `di-model-gateway`. Wspólny zostaje do kroku 8f. Token bez zakresu ma tylko `di-model-gateway`, jako napis |
| `azp` | klient modelu aplikacji: `di-definition-model` (DI Definition), `di-channels-model` (DI Channels), `di-quality-model` (`qa --assist`; token wydaje DI Quality, a do gatewaya wysyła go polecenie `qa` z komputera osoby albo z CI) albo `di-decision-model` (drugi przegląd DI Decision; token wydaje odbiornik pdi, a do gatewaya wysyła go przebieg fazy fabryki agentów) |
| `sub` | identyfikator konta usługowego tego klienta, stały w jednej instalacji suity |
| `typ` | `Bearer` |
| `iat`, `exp` | token ważny 300 s; aplikacja bierze nowy na 30 s przed końcem |
| `jti`, `scope` | identyfikator tokenu; `scope` pusty |

Nic więcej: żadnej roli, osoby, e-maila, roszczenia `organization` ani adresu serwera suity. Organizację mówi tylko
odbiorca `di-model-gateway:<alias>`. Ten sam token nie otworzy żadnej
usługi suity (każda wymaga swojego odbiorcy), a własny token usługowy aplikacji, który ma role w innych usługach,
nigdy nie trafia do gatewaya.

## Co ustawić w gatewayu

| Ustawienie | Wartość |
|---|---|
| wydawca (issuer) | `https://<adres DI Identity>/realms/suite` |
| klucze (JWKS) | `https://<adres DI Identity>/realms/suite/protocol/openid-connect/certs` (także w `jwks_uri` dokumentu `/.well-known/openid-configuration` tego wydawcy) |
| odbiorca (audience) | `di-model-gateway:<alias>` twojej organizacji, nigdy sam `di-model-gateway`. Wyjątek: gateway organizacji suity (`SUITE_ORGANIZATION`) przyjmuje go do kroku 8f, bo aplikacje proszą o zakres organizacji dopiero od kroków 8b–8e |
| dozwolone `azp` | aplikacje, które gateway ma obsługiwać: `di-definition-model`, `di-channels-model`, `di-quality-model`, `di-decision-model` |
| algorytm | tylko `RS256` |
| tolerancja zegara | najwyżej 60 s (przykład: 30 s) |
| czas trzymania kluczy | najwyżej 10 minut, odświeżanie w tle |

Kolejne aplikacje suity dostaną własne klienty modelu (`<aplikacja>-model`); gateway dopisuje je do listy `azp`
dopiero wtedy, gdy ma je obsługiwać. Z `azp` gateway może też liczyć koszt i limity osobno dla każdej aplikacji.

## Lista kontrolna dla każdego żądania

1. Jest nagłówek `Authorization: Bearer …`; inaczej 401.
2. Podpis sprawdzony kluczem z JWKS o tym samym `kid`, tylko klucze z `use` = `sig` (JWKS realmu zawiera też klucz
   szyfrujący `RSA-OAEP`, który do podpisów się nie nadaje). Algorytm z listy ustalonej w gatewayu (`RS256`), nigdy z
   nagłówka tokenu przyjęty na wiarę: nie `none`, nie `HS256`.
3. `iss` dokładnie równy wydawcy (bez końcowego `/`).
4. `aud` zawiera `di-model-gateway:<alias>` twojej organizacji. Token, który ma tylko `di-model-gateway` albo odbiorcę
   innej organizacji, jest dla innego gatewaya: 401 albo 403.
5. `azp` jest na liście dozwolonych. Sam odbiorca nie wystarcza: to `azp` mówi, która aplikacja woła.
6. `exp` w przyszłości (z tolerancją zegara), `nbf` jeśli jest.
7. Odmowa bez treści tokenu: 401 dla braku tokenu, złego podpisu, obcego wydawcy i wygasłego tokenu; 401 albo 403
   dla obcego odbiorcy albo `azp`. Konsola pokaże wtedy „the gateway refused the credentials (HTTP 401)” albo „the
   gateway does not allow this (HTTP 403)”.
8. Token nie idzie dalej, do modelu ani do dostawcy (w Envoy `forward: false`), i nie trafia do logów.

## Klucze i ich zmiana

- Gateway trzyma JWKS najwyżej 10 minut i odświeża go w tle. **Envoy 1.36 nie pobiera kluczy ponownie, gdy trafi na
  nieznany `kid`** (nie ma takiej opcji; sprawdzone): token podpisany nowym kluczem dostaje 401, dopóki klucze nie
  zostaną odświeżone. Inne gatewaye mogą pobierać klucze przy nieznanym `kid`; wtedy niech robią to najwyżej raz na
  kilka minut, żeby obce tokeny nie wywoływały zapytań do DI Identity.
- Suita dziś nie zmienia klucza podpisu: realm ma jeden klucz `RS256` od uruchomienia, a polecenia do jego zmiany
  jeszcze nie ma (stan realmu zmienia tylko `configure`, nie ręczne kliknięcia w konsoli Keycloak). Propozycja, jak
  to zrobić bez odrzuconych tokenów u gatewaya, który trzyma klucze najwyżej 10 minut: nowy klucz najpierw pojawia się
  w JWKS bez podpisywania (w Keycloak niższy priorytet niż aktywny), podpisuje dopiero po co najmniej godzinie, a stary
  zostaje w JWKS jako pasywny co najmniej tyle, ile żyje najdłuższy token. Oba zachowania Keycloak sprawdzono (niżej).

## Odbiorca dla każdej organizacji (krok 8a)

Token bez zakresu jest jeden na aplikację w całej instalacji, bez organizacji. Gateway jednej organizacji mógłby więc
przez 5 minut użyć otrzymanego tokenu u innej (luka I3, [plan](plan-model-wielu-firm.md)). Od kroku 8a każda
organizacja ma w realmie zakres `model-gateway-<alias>` z odbiorcą `di-model-gateway:<alias>`. Zakłada go `configure`
dla każdej organizacji i `org create` dla nowej, a prosić o niego mogą tylko klienci modelu. Aplikacja prosi o token z
`scope=model-gateway-<alias>` tej organizacji, do której gatewaya idzie. Zakres nieistniejącej organizacji daje
`invalid_scope`, czyli żadnego tokenu. Gateway, który przyjmuje tylko swojego odbiorcę, odrzuca token wydany dla
innej organizacji.

Aplikacje zaczną prosić o zakres w krokach 8b (DI Channels), 8c (DI Definition), 8d (DI Decision) i 8e (DI Quality).
Do tego czasu ich tokeny mają tylko wspólny `di-model-gateway`, więc gateway innej organizacji niż organizacja suity
nie powinien jeszcze przyjmować tokenów suity: wybiera klucz w aplikacji. Klucz instalacji DI Channels, DI Definition i
DI Decision jest jednak tylko dla organizacji suity (M3), więc działa wtedy jedynie `qa --assist` z kluczem osoby. W
kroku 8f gateway organizacji suity przechodzi na `di-model-gateway:<alias>`, a `configure` zdejmuje wspólnego
odbiorcę.

## Przykład: Envoy

[`examples/envoy-model-gateway.yaml`](examples/envoy-model-gateway.yaml): filtr `jwt_authn` sprawdza podpis kluczami
JWKS pobieranymi przez https (`suite_jwks`, z weryfikacją certyfikatu i nazwy), wydawcę, odbiorcę i czas, kładzie
treść tokenu w metadanych i nie przekazuje go dalej; filtr `rbac` przepuszcza tylko `azp` z listy (`sourced_metadata`;
starsze pole `metadata` Envoy 1.36 oznacza jako przestarzałe). Do zmiany: adres DI Identity (`id.example.com`),
usługa modelu (`model_backend`) i TLS przed samym gatewayem, bo DI Definition łączy się tylko przez https. Kolejną
aplikację dopisuje się jako następny element `principals`.

## Jak sprawdzić u siebie

1. Bez tokenu: `curl -s -o /dev/null -w '%{http_code}\n' https://<gateway>/v1/models` daje 401.
2. W Admin Console, strona AI model: **Read the model list** pokazuje listę modeli gatewaya. „the gateway refused the
   credentials (HTTP 401)” albo „the gateway does not allow this (HTTP 403)” znaczy, że gateway odrzucił token (wydawca,
   odbiorca, `azp` albo klucze); „no application holds a key for the gateway” — żadna aplikacja nie ma poświadczenia
   (w DI Definition przy tokenie suity brakuje `CI_SUITE_MODEL_CLIENT_SECRET`).
3. **Check the model** dla wybranego modelu: jedno krótkie zapytanie przez gateway, płaci organizacja.

## Jak to sprawdzono (2026-12-18)

Keycloak 26.7 (obraz z `keycloak/Dockerfile`) z realmem z `configure` i sekretami z `secrets`; Envoy 1.36.13 z plikiem
przykładu (tylko port JWKS zmieniony na port testowego Keycloak) i zaufanym urzędem testowym; zamiast modelu usługa,
która odpowiada, czy dostała nagłówek `Authorization`.

| Żądanie do gatewaya | Wynik |
|---|---|
| token `di-definition-model` | 200; usługa za gatewayem nie dostała nagłówka `Authorization` |
| bez tokenu | 401 `Jwt is missing` |
| token tylko w `x-api-key` | 401 `Jwt is missing` |
| token usługowy DI Definition (`aud` innych usług suity) | 403 `Audiences in Jwt are not allowed` |
| token usługowy DI Channels | 403 `Audiences in Jwt are not allowed` |
| token z podmienionym `azp` | 401 `Jwt verification fails` |
| token z innej instalacji (inny wydawca i klucze) | 401 `Jwt issuer is not configured` |
| token po 347 s od wydania | 401 `Jwt is expired` |
| gateway z listą `azp` bez `di-definition-model` | 403 `RBAC: access denied` |
| nowy klucz w realmie, JWKS w pamięci gatewaya | 401 `Jwks doesn't have key to match kid or alg from Jwt`; z pamięcią 15 s po 20 s 200 |
| ścieżka spoza `/v1/` | 404 |

Krok 8a (2026-12-24): ten sam obraz Envoy z plikiem przykładu, w którym odbiorca to `di-model-gateway:acme`, a w
`principals` jest `di-channels-model`. Klucze podano wprost (`local_jwks` z JWKS lokalnego Keycloak) zamiast
`remote_jwks`, a za gatewayem stała usługa z listą modeli. Realm z `configure` i organizacjami `acme` i `globex`:

| Token `di-channels-model` | Wynik |
|---|---|
| `scope=model-gateway-acme` | 200 |
| bez zakresu (tylko `di-model-gateway`) | 403 `Audiences in Jwt are not allowed` |
| `scope=model-gateway-globex` (odbiorca innej organizacji) | 403 `Audiences in Jwt are not allowed` |

W Keycloak: klucz `rsa-generated` o niższym priorytecie od aktywnego jest w JWKS, ale nie podpisuje; klucz ustawiony
jako pasywny zostaje w JWKS i przestaje podpisywać.
