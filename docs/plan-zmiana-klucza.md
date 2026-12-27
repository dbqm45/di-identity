# Zmiana klucza podpisu realmu suity: plan (DO3)

Stan: przyjęty 2026-12-27 (decyzje K1–K6). Decyzja DO3 w dbqm45/pdi `docs/decyzje.md`: polecenie w `configure` DI
Identity zmienia klucz podpisu realmu bez odrzuconych tokenów, zanim organizacja podłączy pierwszy prawdziwy gateway
modelu. Od qa 0.3.3 `qa scenario draft` pyta gateway organizacji domyślnie, więc ten moment jest blisko.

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
  ich nie dotyczy (krok 2 potwierdzi to na naszej wersji Keycloak).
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
  dostaje dopisek `-passive-<UTC>`. Jeśli krok 2 pokaże, że Keycloak zachowuje własne pole w konfiguracji komponentu,
  czas idzie tam, a nazwa zostaje krótka.
- **K3. Okna czasu.** `promote` dopiero po co najmniej 60 minutach od `add`: najdłuższa pamięć JWKS w suicie to
  godzina, a Envoy trzyma 10 minut. `retire` dopiero po co najmniej 24 godzinach pasywności: token dostępu żyje
  najwyżej 600 s, ale token ID służy jako `id_token_hint` przy wylogowaniu przez całą sesję SSO, której domyślny
  maksymalny czas w Keycloak to 10 godzin. Polecenie odmawia przed czasem i podaje, ile zostało.
- **K4. Wyciek klucza.** `keys promote --emergency` pomija okno 60 minut i przed wykonaniem pisze, co się stanie:
  aplikacje odrzucą tokeny nowego klucza najwyżej przez 5 minut, a gatewaye na Envoy najwyżej przez 10. Stary klucz
  przy wycieku usuwa `keys retire --emergency`, a aktywne sesje kończą się wtedy razem z nim.
- **K5. Poza zakresem.** Klucz HMAC (`hmac-generated-hs512`, tokeny odświeżania; jego zmiana kończy wszystkie
  sesje) i klucz szyfrujący `rsa-enc-generated`.
- **K6. Rytm.** Pierwsza zmiana zaraz po wdrożeniu, jako próba na prod, potem raz w roku (przypomnienie w kalendarzu
  właściciela) i zawsze po podejrzeniu wycieku.

## Kroki (każdy osobnym PR)

1. **Przegląd odbiorców JWKS.** Dla każdej aplikacji, która sprawdza tokeny suity (DI Identity, DI Definition, DI
   Decision, DI Release, DI Release Control, DI Channels, DI Quality, Sprintdeck): czy wybiera klucz po `kid`, czy
   trzyma JWKS najwyżej godzinę i czy pobiera go ponownie przy nieznanym `kid`. Tabela trafia do tego planu; aplikacja,
   która tego nie spełnia, dostaje poprawkę w swoim repozytorium przed krokiem 4.
2. **DI Identity: polecenia `keys`** (`src/keycloak/signing-keys.ts`, `src/cli.ts`). Reguły czasu jako czysta funkcja
   z testami tabelarycznymi; test z Keycloak w CI przechodzi cały cykl z podanym zegarem: po `add` JWKS ma dwa klucze,
   a tokeny podpisuje stary `kid`; `promote` przed 60 minutami odmawia, potem tokeny podpisuje nowy `kid`, a stary
   zostaje w JWKS; `retire` przed 24 godzinami odmawia, potem JWKS ma jeden klucz; `configure` po każdym kroku niczego
   nie zmienia. Bez nowej funkcji wszystko działa jak dziś. Dokumentacja: README i `gateway-modelu.md`.
3. **Wdrożenie**: nowa wersja DI Identity przez di-deploy (`IDENTITY_TAG`) i wpis w `suite.yaml`.
4. **Pierwsza zmiana na prod** (⚠️ właściciel, na serwerze obok Keycloak): `keys status`, `keys add`, po godzinie
   `keys promote`, po dobie `keys retire`. Wcześniej próba na lokalnym Dockerze z realmem z `configure`. Wynik i daty
   trafiają do tego planu.

## Czego nie robi

- Nie zmienia sposobu podpisu (`RS256`) ani wydawcy.
- Nie automatyzuje zmiany w czasie (bez zadania cyklicznego): każdy krok uruchamia człowiek.
- Nie dotyka kluczy agentów (`agent create`), które są ich własnymi kluczami publicznymi.
