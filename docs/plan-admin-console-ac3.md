# Admin Console, etap AC3: model operacyjny DI Decision — plan

Stan: 2026-12-08, decyzje 1–3 przyjęte przez właściciela (niżej); kroki 1–4 czekają. Źródło zakresu: `dbqm45/pdi`
`docs/plan-budowy-suity.md` §2b (AC3: zatwierdzający i zastępca per typ decyzji, terminy, godziny ciszy) i
`docs/16-operating-model.md` §12 („Gdzie się to ustawia”). Etap czekał na konsolę pdi jako usługę (DA4), zrobioną
2026-12-07 (`dbqm45/pdi` `docs/plan-da4-konsola-uslugi.md`).

## Co jest dziś

- **W pdi** model operacyjny to plik `operating-model.yaml` w rejestrze (`src/pdi/operating_model.py`): decydent i
  zastępca domyślni, `deputy_after_deadline` i `types` (wyjątki per typ decyzji: decydent, zastępca, `business_days`,
  `service_owner: inform|may`, `deputy_protected`). Osoby wskazuje `id`, czyli `sub` z DI Identity.
- **Edycja w konsoli pdi** (strona „Operating model”, od 2026-12-07) przez `operating_model.save()`: model sprawdzony
  jak `pdi-records operating-model check` (zły nie trafia do pliku), odmowa przy nieaktualnym `updated_at` (409),
  wpis w `operating-model-history.jsonl` (kto, kiedy, co, plik przed i po). Plik spod `PDI_OPERATING_MODEL` i zły plik
  konsola tylko pokazuje (`editable()`). Osoby do wyboru: decydujący, którzy logowali się do konsoli pdi, i już
  wpisani w model.
- **Admin Console** (ten repo) pyta aplikacje o stan połączeń podpisanym żądaniem
  (`src/admin/connection-states.ts`): adres z `APP_URL_<CLIENT_ID>`, sekret `CONNECTIONS_SECRET_<CLIENT_ID>`, podpis
  `X-DI-Signature: v1=HMAC-SHA256(sekret, "<timestamp>.<ścieżka z zapytaniem>")`. Odbiornik pdi odpowiada na to
  (`src/pdi/suite_connections.py`, `PDI_SUITE_CONNECTIONS_SECRET`). Katalog osób organizacji z ich rolami w produktach
  (`src/admin/directory.ts`, `Person.roles` jako `<client>:<role>`) i dziennik zmian `admin_events` już są.
- **Kontrakt** nie ma schematu modelu operacyjnego; kształt zna tylko pdi.

## Zasady (z §2b planu suity)

- Ustawienie ma jednego właściciela: **pdi**. Konsola pokazuje je i zmienia przez API pdi; nie trzyma kopii.
- Konsola pdi zachowuje swoją stronę edycji: pdi działa także bez suity (DS2).
- Każda zmiana ma autora z sesji konsoli i trafia do dziennika: w pdi (`operating-model-history.jsonl`) i w konsoli
  (`admin_events`).
- Nieobecności zostają w konsoli pdi (zapisuje je sama osoba albo admin pdi); godziny ciszy należą do DI Channels
  (AC4).

## Decyzje właściciela (2026-12-08)

1. **Kto zmienia model w konsoli:** osoba z `di-admin:admin` (wejście do konsoli) **i** z rolą `di-decision:admin`
   w tej organizacji. Inni administratorzy konsoli widzą stronę tylko do odczytu. Odrzucone: samo `di-admin:admin`
   (admin suity nie jest z tego tytułu adminem DI Decision).
2. **Zaufanie konsola → pdi:** pdi ufa podpisowi konsoli i autorowi z podpisanej treści, jak przy Connections; rolę
   autora sprawdza konsola w katalogu organizacji przed wysłaniem. Odrzucone na teraz: token osoby przekazany do pdi
   (wymiana tokenów w Keycloak, dodatkowa konfiguracja realmu).
3. **Kształt modelu w kontrakcie:** tak, `operating-model.schema.json` w `dbqm45/di-contract`, bo dane płyną między
   dwiema aplikacjami. Odrzucone: kopia walidacji z pdi w konsoli bez kontraktu.

## Kroki (każdy to jeden PR)

### 1. Kontrakt 0.36.0 (`dbqm45/di-contract`)

- `contract/operating-model.schema.json`: kształt, który pdi dziś sprawdza (`_PERSON`, reguła domyślna, `types`), z
  przykładem w `contract/examples/`. Bez nowych zdarzeń.
- W `contract/README.md`: odczyt i zapis przez konsolę suity (niżej), jak przy `connections-summary`.
- Wersja MINOR (nowy schemat, nic istniejącego się nie zmienia). pdi przypina ją w kroku 2, di-identity w kroku 3.

### 2. API w pdi (odbiornik pod `PDI_DOMAIN`)

Tylko z nowym sekretem `PDI_SUITE_ADMIN_SECRET` (co najmniej 32 znaki, inny niż `PDI_SUITE_CONNECTIONS_SECRET`) i
`PDI_SUITE_ORGANIZATION`; bez nich tras nie ma (404) i pdi niczego nie traci.

- `GET /api/suite/operating-model?organization=<alias>` → `{ organization, model, updated_at, editable, reason,
  types, history }`: model (albo `null` bez pliku), czy da się go zmienić (`reason` przy pliku spod
  `PDI_OPERATING_MODEL` i przy złym pliku: krótki powód napisany przez pdi, bez treści pliku), znane typy decyzji
  (`known_types()`) i ostatnie 20 zmian (`at`, nazwa autora, `what`; bez plików przed i po).
- `PUT /api/suite/operating-model?organization=<alias>` z treścią `{ model, base, by: { id, name }, what }` →
  `operating_model.save()` z autorem `by` i dopiskiem „via Admin Console” w `what`; odpowiedź jak przy `GET`.
  Odmowy: 409 (`base` nieaktualny), 422 (model zły: lista problemów z `problems()`), 403 (`editable` fałsz).
- Podpis: `X-DI-Timestamp` (okno 5 min) i `X-DI-Signature: v1=HMAC-SHA256(sekret, "<timestamp>.<METODA>.<ścieżka z
  zapytaniem>.<treść>")`, porównanie w stałym czasie, sprawdzane przed czymkolwiek innym (401). Alias inny niż
  `PDI_SUITE_ORGANIZATION`: 404. Powtórzenie podpisanego `PUT` w oknie odpada na `base` (409), bo zapis zmienia
  `updated_at`.
- Limit treści 64 KB, ten sam co w innych trasach odbiornika.

### 3. Strona „Operating model” w konsoli (ten repo)

`GET /admin/o/:org/operating-model`, pozycja w menu przy DI Decision; dostęp jak na innych stronach (sesja osoby z
`di-admin:admin`, organizacja z jej tokenu, inna: 404).

- Adres `APP_URL_DI_DECISION` (już używany przez Connections) i sekret `OPERATING_MODEL_SECRET_DI_DECISION` (ta sama
  wartość co `PDI_SUITE_ADMIN_SECRET`); bez nich strona mówi „DI Decision is not connected to the console” i prowadzi
  do konsoli pdi.
- Tabela: reguła domyślna i reguły typów (decydent, zastępca, zastępca po terminie, termin w dniach roboczych,
  właściciel usługi, ochrona typów chronionych); pod nią ostatnie zmiany z pdi.
- Edycja (formularz reguły, usunięcie reguły typu) tylko dla osoby z `di-decision:admin` w tej organizacji
  (sprawdzane w katalogu przy każdym zapisie, nie z sesji); inni widzą stronę bez formularzy i z jednym zdaniem
  dlaczego. Osoby do wyboru: członkowie organizacji z `di-decision:editor` albo `di-decision:admin` (katalog), nie
  tylko ci, którzy logowali się do konsoli pdi.
- Zapis: konsola składa nowy model z obecnego i formularza, sprawdza go ze schematem kontraktu, wysyła `PUT` z
  `base` = `updated_at` z odczytu, a po sukcesie zapisuje wpis `operating_model_changed` w `admin_events`. Odmowy
  pdi pokazuje krótko (409: „someone changed the model, reload”; 422: problemy z pdi; inne: „DI Decision refused the
  change”).
- Żądania jak w Connections: adres tylko z konfiguracji, 3 s, bez przekierowań, odpowiedź do 256 KB, sprawdzana
  strukturalnie.

### 4. di-deploy, manifest i plan suity

- `scripts/init.sh` tworzy jeden nowy wspólny sekret (jak `CONNECTIONS_SECRET_DI_DECISION`) i wpisuje go w
  `env/pdi.env` (`PDI_SUITE_ADMIN_SECRET`) i `env/identity.env` (`OPERATING_MODEL_SECRET_DI_DECISION`); szablony w
  `env.example/` z pustą wartością; testy.
- `suite.yaml` w `dbqm45/di-contract` (nowe wersje i przypięcia) i §8 planu suity w `dbqm45/pdi`.

## Poza tym etapem

- Nieobecności w konsoli suity (dziś w konsoli pdi).
- Godziny ciszy i polityka powiadomień: AC4 (DI Channels).
- Token osoby przekazany do pdi zamiast zaufania podpisowi konsoli: gdy pdi obsłuży kilka organizacji albo gdy
  konsola przejdzie do osobnego repo `di-admin`.
