# Admin Console, etap AC4: kanały DI Channels — plan

Stan: 2026-12-08, decyzje 1–5 przyjęte przez właściciela (niżej). Źródło zakresu: `dbqm45/pdi`
`docs/plan-budowy-suity.md` §2b (AC4: kanały — instalacja Slacka albo Teams, polityka powiadomień; dane należą do
di-channels). Wzorzec: AC3 (`docs/plan-admin-console-ac3.md`), czyli ustawienie zmieniane przez podpisane API
aplikacji-właściciela, bez kopii w konsoli.

## Co jest dziś

- **DI Channels** obsługuje jedną przestrzeń Slacka na instalację. Token bota (`SLACK_BOT_TOKEN`, `xoxb-…`)
  przepisuje się ręcznie do środowiska po każdej (ponownej) instalacji aplikacji w Slacku (`slack-setup.md`);
  wymagane uprawnienia są w `slack/manifest.yaml`.
- **Zasady powiadomień** są w środowisku albo w kodzie i nie da się ich zmienić bez restartu:
  - godziny ciszy: 18:00–8:00 i weekendy na stałe w kodzie (`QUIET_FROM`/`QUIET_UNTIL`), strefa
    `DI_CHANNELS_TIMEZONE`;
  - zatwierdzający zapasowy (gdy pdi nie poda `to`): `DI_CHANNELS_APPROVER`, identyfikator Slacka `U…`;
  - obserwowane kanały propozycji: `DI_CHANNELS_WATCH`;
  - propozycje „Report it?” i „Save decision” są włączone razem, gdy jest `ANTHROPIC_API_KEY`.
- **Katalog na wolumenie** (`DI_CHANNELS_STATE_DIR`, w di-deploy `channels-data`) trzyma znaczniki dostarczonych
  wiadomości; wszystkie repliki go montują.
- **Admin Console** pyta DI Channels o stan połączenia ze Slackiem (strona Connections,
  `SUITE_CONNECTIONS_SECRET` ↔ `CONNECTIONS_SECRET_DI_CHANNELS`).
- Klient `di-channels` ma role `viewer` i `admin`.

## Zasady (z §2b planu suity)

- Ustawienie ma jednego właściciela: **DI Channels**. Konsola pokazuje je i zmienia przez API DI Channels; nie trzyma
  kopii.
- DI Channels działa także bez suity: zmienne środowiskowe dalej działają.
- Każda zmiana ma autora z sesji konsoli i trafia do dziennika: w DI Channels (historia w pliku ustawień) i w konsoli
  (`admin_events`).
- Token Slacka nigdy nie przechodzi przez konsolę.

## Decyzje właściciela (2026-12-08)

1. **Instalacja Slacka:** konsola pokazuje stan instalacji (przestrzeń, stan tokenu, brakujące uprawnienia względem
   manifestu) i link do ponownej instalacji; token zostaje w środowisku DI Channels. Odłożone: „Add to Slack” z OAuth,
   tokenem w DI Channels i wieloma przestrzeniami — przy drugiej organizacji (jak krok 2 Connections).
2. **Teams:** poza AC4 (osobny adapter i rejestracja bota w Azure, osobny etap).
3. **Co się ustawia:** godziny ciszy (od, do, czy weekendy są ciszą, strefa), zatwierdzający zapasowy (osoba suity z
   rolą DI Decision), obserwowane kanały, przełączniki propozycji „Report it?” i „Save decision” osobno. Poza
   zakresem: pora dziennego skrótu (pdi), kto decyduje (AC3), ustawienia osobiste.
4. **Zmienna środowiskowa wygrywa:** pole ustawione w środowisku konsola pokazuje tylko do odczytu („set in the
   environment”); bez zmiennej obowiązuje plik na wolumenie, a bez pliku dzisiejsze wartości domyślne. di-deploy
   przestaje ustawiać te zmienne dla nowych instalacji.
5. **Kto zmienia:** osoba z `di-admin:admin` i `di-channels:admin` w organizacji, sprawdzane w katalogu przy każdym
   zapisie; pozostali widzą stronę tylko do odczytu. DI Channels ufa podpisowi konsoli i autorowi z treści (jak AC3).

## Kroki

0. **Ten plan.**
1. **di-contract 0.37.0:** `contract/channels-settings.schema.json` z `$defs.settings` (`quiet_hours` {`from`,
   `until` 0–23, `weekends`, `time_zone`}, `approver` osoba albo `null`, `watch` do 20 identyfikatorów kanałów,
   `suggestions` {`problems`, `decisions`}, `updated_at`), `$defs.state` (`organization`, `settings` z wartościami w
   mocy, `managed` — pola ze środowiska, `editable`, `reason`, `slack` {`state`, `team`, `missing_scopes`},
   `history` do 20) i `$defs.update` (`settings` bez pól `managed`, `base`, `by`, `what`); przykład, sprawdzenie w
   `check_contract.py`. Podpis jak w AC3: `X-DI-Signature: v1=HMAC-SHA256(sekret,
   "<timestamp>.<METODA>.<ścieżka z zapytaniem>.<treść>")`, osobny sekret.
2. **DI Channels:** plik `settings.json` w `DI_CHANNELS_STATE_DIR` (zapis atomowy, `updated_at`, historia do 20
   wpisów; bez katalogu `editable: false`); `GET`/`PUT /api/suite/channels-settings?organization=<alias>` tylko z
   `SUITE_ADMIN_SECRET` (≥ 32 znaki, inny niż `SUITE_CONNECTIONS_SECRET`) i `SUITE_ORGANIZATION`; odmowy 409
   (`base`), 422 (`problems`), 403 (`editable` fałsz albo pole ze środowiska), inna organizacja 404. Godziny ciszy,
   zatwierdzający zapasowy (osoba suity → Slack przez di-identity), obserwowane kanały i przełączniki czytane z
   ustawień w mocy przy każdej wiadomości. Stan instalacji z `auth.test` i nagłówka `x-oauth-scopes` porównanego z
   manifestem. Kontrakt 0.37.0 przypięty.
3. **di-identity:** strona „Channels” w Admin Console: na górze stan instalacji Slacka z linkiem do ponownej
   instalacji, pod nim formularz zasad (pola `managed` tylko do odczytu); zatwierdzającego wybiera się spośród osób z
   `di-decision:editor`/`admin`; konfiguracja `APP_URL_DI_CHANNELS` i `CHANNELS_ADMIN_SECRET_DI_CHANNELS`; zapis z
   `base`, wpis `channels_settings_changed` w `admin_events`; 3 s, bez przekierowań, odpowiedź do 256 KB sprawdzana
   schematem. Kontrakt 0.37.0 przypięty.
4. **di-deploy i dokumentacja:** `scripts/init.sh` tworzy parę `CHANNELS_ADMIN_SECRET_DI_CHANNELS` ↔
   `SUITE_ADMIN_SECRET`; szablony bez `DI_CHANNELS_APPROVER`, `DI_CHANNELS_WATCH` i `DI_CHANNELS_TIMEZONE`;
   `suite.yaml` i §8 planu suity.
