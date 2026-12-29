# Zmiana klucza podpisu realmu suity: plan (DO3)

Stan: zrobiony 2026-12-29 (przyjęty 2026-12-27, decyzje K1–K6; kroki 1–4 niżej). Decyzja DO3 w dbqm45/pdi
`docs/decyzje.md`: polecenie w `configure` DI Identity zmienia klucz podpisu realmu bez odrzuconych tokenów, zanim
organizacja podłączy pierwszy prawdziwy gateway modelu. Od qa 0.3.3 `qa scenario draft` pyta gateway organizacji
domyślnie, więc ten moment jest blisko.

## Problem

Realm `suite` ma jeden klucz `RS256` od uruchomienia i nie ma polecenia, które go zmienia. Stan realmu zmienia tylko
`configure`; ręczna zmiana w konsoli Keycloak jest zakazana. Każdy, kto sprawdza tokeny suity, trzyma JWKS w pamięci:
aplikacje suity, gatewaye modeli organizacji, a pośrednio też sam Keycloak przy `id_token_hint` w wylogowaniu. Klucz
zmieniony naraz daje odrzucone tokeny wszędzie, dopóki pamięć nie wygaśnie. Wyciek klucza nie ma dziś żadnej procedury.

## Fakty (z kodu, 2026-12-27, i z wcześniejszej próby na Keycloak)

- Keycloak: klucz `rsa-generated` o niższym priorytecie od aktywnego jest w JWKS, ale nie podpisuje; klucz ustawiony
  jako pasywny (`active: false`) zostaje w JWKS i nie podpisuje (sprawdzone, [`gateway-modelu.md`](gateway-modelu.md)).
- Tokeny z podpisem `RS256`: tokeny dostępu osób i kont usługowych (`configure` ustawia realmowi
  `accessTokenLifespan` = `personTokenSeconds` = 300 s; agenci mają `agentTokenSeconds` = 600 s) i tokeny ID.
  Tokeny odświeżania i offline Keycloak podpisuje kluczem HMAC (`hmac-generated-hs512`), więc zmiana klucza RSA
  ich nie dotyczy (potwierdzone w kroku 2 na Keycloak 26.7: sesja sprzed zmiany odświeża się po `retire`).
- Pamięć JWKS w suicie: DI Identity i szablon usługi (`src/auth/oidc.ts`) trzymają klucze godzinę i pobierają je
  ponownie przy nieznanym `kid`, najwyżej co 5 minut. Gateway na Envoy 1.36 trzyma je najwyżej 10 minut i przy
  nieznanym `kid` ich nie pobiera (opis w `gateway-modelu.md`). Pozostałe aplikacje sprawdzi krok 1.
- Keycloak nie podaje daty utworzenia klucza; polecenie musi ją zapisać samo.

## Decyzje (przyjęte 2026-12-27)

- **K1. Cztery polecenia zamiast jednego.** Zmiana trwa co najmniej dobę, więc jedno polecenie jej nie przeprowadzi:
  - `keys status`: klucze RSA realmu (nazwa, `kid`, priorytet, aktywny czy pasywny, wiek) i który podpisuje;
  - `keys add`: nowy klucz `rsa-generated` o priorytecie niższym od aktywnego; jest w JWKS, nie podpisuje;
  - `keys promote`: nowy klucz dostaje najwyższy priorytet i podpisuje, poprzedni staje się pasywny;
  - `keys retire`: usuwa klucze pasywne dłużej niż okno z K3.
  Każde polecenie mówi, co zrobi i kiedy można uruchomić następne. `configure` kluczy nie zmienia i nie usuwa (test).
- **K2. Czas w nazwie klucza.** Nazwa komponentu `suite-rsa-<UTC utworzenia>`, a przy `promote` poprzedni klucz
  dostaje dopisek `-passive-<UTC>`. Krok 2 sprawdził, że Keycloak 26.7 nie zachowuje własnego pola w konfiguracji
  komponentu, więc czas zostaje w nazwie; zmiana nazwy nie zmienia `kid`.
- **K3. Okna czasu.** `promote` dopiero po co najmniej 60 minutach od `add`: najdłuższa pamięć JWKS w suicie to
  godzina, a Envoy trzyma 10 minut. `retire` dopiero po co najmniej 24 godzinach pasywności: token dostępu żyje
  najwyżej 600 s, ale token ID służy jako `id_token_hint` przy wylogowaniu przez całą sesję SSO, której domyślny
  maksymalny czas w Keycloak to 10 godzin. Polecenie odmawia przed czasem i podaje, ile zostało.
- **K4. Wyciek klucza.** `keys promote --emergency` pomija okno 60 minut i przed wykonaniem pisze, co się stanie:
  aplikacje odrzucą tokeny nowego klucza najwyżej przez 5 minut, a gatewaye na Envoy najwyżej przez 10. Stary klucz
  przy wycieku usuwa `keys retire --emergency`: tokeny dostępu i tokeny ID, które podpisał, przestają działać od
  razu, a sesje zostają, bo tokeny odświeżania podpisuje klucz HMAC (poprawione w kroku 2; wcześniej plan mówił, że
  sesje się kończą).
- **K5. Poza zakresem.** Klucz HMAC (`hmac-generated-hs512`, tokeny odświeżania; jego zmiana kończy wszystkie
  sesje) i klucz szyfrujący `rsa-enc-generated`.
- **K6. Rytm.** Pierwsza zmiana zaraz po wdrożeniu, jako próba na prod, potem raz w roku (przypomnienie w kalendarzu
  właściciela) i zawsze po podejrzeniu wycieku.

## Kroki (każdy osobnym PR)

1. **Przegląd odbiorców JWKS.** Dla każdej aplikacji, która sprawdza tokeny suity (DI Identity, DI Definition, DI
   Decision, DI Release, DI Release Control, DI Channels, DI Quality, Sprintdeck): czy wybiera klucz po `kid`, czy
   trzyma JWKS najwyżej godzinę i czy pobiera go ponownie przy nieznanym `kid`. Tabela trafia do tego planu; aplikacja,
   która tego nie spełnia, dostaje poprawkę w swoim repozytorium przed krokiem 4. Zrobione 2026-12-28: tabela
   w sekcji „Odbiorcy JWKS”, jedna poprawka (dbqm45/pdi#380).
2. **DI Identity: polecenia `keys`** (`src/keycloak/signing-keys.ts`, `src/cli.ts`). Reguły czasu jako czysta funkcja
   z testami tabelarycznymi; test z Keycloak w CI przechodzi cały cykl z podanym zegarem: po `add` JWKS ma dwa klucze,
   a tokeny podpisuje stary `kid`; `promote` przed 60 minutami odmawia, potem tokeny podpisuje nowy `kid`, a stary
   zostaje w JWKS; `retire` przed 24 godzinami odmawia, potem JWKS ma jeden klucz; `configure` po każdym kroku niczego
   nie zmienia. Bez nowej funkcji wszystko działa jak dziś. Dokumentacja: README i `gateway-modelu.md`. Zrobione
   2026-12-28 (`test/signing-keys.test.ts`; cykl sprawdza też, że sesja sprzed zmiany odświeża się po `retire`).
3. **Wdrożenie**: nowa wersja DI Identity przez di-deploy (`IDENTITY_TAG`) i wpis w `suite.yaml`.
4. **Pierwsza zmiana na prod** (⚠️ właściciel, na serwerze obok Keycloak): `keys status`, `keys add`, po godzinie
   `keys promote`, po dobie `keys retire`. Wcześniej próba na lokalnym Dockerze z realmem z `configure`. Wynik i daty
   trafiają do tego planu. Zrobione: próba lokalna 2026-12-28 (`promote` przed czasem odmówił); na prod `keys add`
   2026-12-28 15:01 UTC (`suite-rsa-20261228T1501Z`), `keys promote` 17:03 UTC (poprzedni klucz pasywny jako
   `rsa-generated-passive-20261228T1703Z`). Po `promote` nowe logowanie w oknie prywatnym przeszło w Admin Console,
   DI Decision, DI Release, DI Definition, DI Release Control, DI Quality i Sprintdecku, a logi usług z 30 minut nie
   miały odrzuconego tokenu. `keys retire` 2026-12-29 (po 17:03 UTC) usunął `rsa-generated-passive-20261228T1703Z`;
   realm ma jeden klucz `RS256`, `suite-rsa-20261228T1501Z`. Następna zmiana według K6 za rok, w grudniu 2027.

## Odbiorcy JWKS (krok 1, 2026-12-28)

Sprawdzone w kodzie głównych gałęzi. „Pamięć” to najdłuższy czas, przez który aplikacja ufa kluczowi, którego suita
już nie publikuje („brak”: JWKS czytany przy każdym logowaniu); „nieznany `kid`” to najczęstsze ponowne pobranie
JWKS, gdy token wskazuje nowy klucz.

| Aplikacja | Gdzie | Tokeny | Pamięć | Nieznany `kid` | Wynik |
| --- | --- | --- | --- | --- | --- |
| DI Identity | `src/auth/oidc.ts` | dostępu | 1 h | co 5 min | spełnia |
| DI Quality | `src/auth/oidc.ts` (z szablonu) | dostępu | 1 h | co 5 min | spełnia |
| DI Definition | `suite-criteria.ts` | dostępu kont usługowych | 1 h | co 5 min | spełnia |
| DI Definition | `suite-login.ts` | ID przy logowaniu | brak | nie dotyczy | spełnia |
| DI Decision | `mcp_auth.py` (serwer MCP) | dostępu | bez końca; po poprawce 1 h | co 5 min | pdi#380 |
| DI Decision | `suite_login.py` | ID przy logowaniu | brak | nie dotyczy | spełnia |
| DI Release | `server/lib/suite-oidc.js` | ID przy logowaniu | brak | nie dotyczy | spełnia |
| DI Release Control | `src/auth/oidc.ts` (openid-client 6) | ID z punktu tokenów | bez JWKS | — | nie dotyczy |
| DI Channels | — | nie sprawdza tokenów suity | — | — | nie dotyczy |
| Sprintdeck | Supabase Auth (Supabase Cloud) | ID przy logowaniu | poza naszym kodem | — | spełnia (krok 4, logowanie po `promote`) |
| Gateway modelu | Envoy, [`gateway-modelu.md`](gateway-modelu.md) | dostępu | 10 min | nie pobiera | okno 60 min (K3) |

- DI Decision przed poprawką czytał JWKS ponownie tylko przy nieznanym `kid`. Klucz usunięty z JWKS (`keys retire`
  albo klucz, który wyciekł, K4) działał więc w serwerze MCP aż do restartu. Po poprawce klucze żyją godzinę jak
  w DI Identity, a przy niedostępnym Keycloak zostają poprzednie z kolejną próbą po 5 minutach.
- DI Release Control: openid-client 6 nie sprawdza podpisu tokenu ID, który przychodzi wprost z punktu tokenów
  Keycloak przez TLS (bez `enableNonRepudiationChecks`), więc zmiana klucza go nie dotyczy. Wylogowanie podaje
  `id_token_hint`, które sprawdza Keycloak (24 godziny w K3).
- Sprintdeck oddaje token ID do Supabase Auth (`grant_type=id_token`, dostawca `keycloak`), które samo czyta JWKS
  Keycloak. Supabase CLI uruchamia ten sam serwer logowania, więc próba na lokalnym Dockerze w kroku 4 obejmuje też
  logowanie do Sprintdecka przed `promote` i po nim.
- Klienci, którzy tylko pobierają tokeny i ich nie sprawdzają (qa `login`, tf `second_review.py`, menu aplikacji
  w DI Release i DI Release Control), nie potrzebują zmian.

## Czego nie robi

- Nie zmienia sposobu podpisu (`RS256`) ani wydawcy.
- Nie automatyzuje zmiany w czasie (bez zadania cyklicznego): każdy krok uruchamia człowiek.
- Nie dotyka kluczy agentów (`agent create`), które są ich własnymi kluczami publicznymi.
