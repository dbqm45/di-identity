# Admin Console: pakiety aplikacji — plan

Stan: 2026-12-01, krok 1 zrobiony (ten PR). Źródło: decyzja DS2 i [`docs/pakiety-suity.md`](https://github.com/dbqm45/pdi/blob/main/docs/pakiety-suity.md)
w `dbqm45/pdi` (zasada: „Admin Console nie pozwoli włączyć DI Channels, DI Team i DI Assistant bez aplikacji, których
wymagają”).

## Co znaczy „aplikacja włączona w organizacji”

Każda aplikacja działa sama (DS2), więc konsola niczego aplikacji nie wyłącza i aplikacja niczego od konsoli nie
pyta. „Włączona” znaczy tylko: **konsola oferuje jej role ludziom tej organizacji**. Wyłączona aplikacja:

- nie ma swoich ról na liście w People ani w nowym zaproszeniu; nadanie roli i zaproszenie z jej rolą: 409 z
  wyjaśnieniem;
- zaproszenie zrobione wcześniej, przyjęte po wyłączeniu, nie daje jej ról (pozostałe tak);
- odebranie roli działa dalej.

Organizacja bez żadnego wyboru ma włączone wszystko — tak jak przed tą zmianą. Baza pamięta tylko wyłączone
(`admin_applications_off`, migracja `004`).

## Reguły (`src/admin/packages.ts`, czyste)

- **Zależności** (`REQUIREMENTS`): DI Channels wymaga DI Definition **lub** DI Decision. Nie da się włączyć DI Channels
  bez żadnej z nich ani wyłączyć ostatniej z nich, gdy DI Channels jest włączony. DI Team i DI Assistant dojdą tu,
  gdy staną się klientami w `keycloak/suite.json`.
- **Wyłączenie wymaga, by nikt z organizacji nie miał roli w aplikacji** (osoby i agenci, `roleHolders()`). Role są
  dziś realmowe (ryzyko z AC1): bez tego warunku osoba z rolą dalej logowałaby się do „wyłączonej” aplikacji. Skutek
  uboczny: osoba w dwóch organizacjach z rolą w aplikacji blokuje jej wyłączenie w obu — do czasu ról per
  organizacja.
- **DI Admin Console jest zawsze włączona** (`ALWAYS_ON`), inaczej nie byłoby czym włączyć niczego z powrotem.

## Strona Applications

- Na karcie aplikacji: „On”/„Off” i przycisk „Turn off”/„Turn on” (formularz z tokenem sesji, wpis
  `app_turned_off`/`app_turned_on` w Change log), a przy DI Channels „Needs DI Definition or DI Decision on”.
- Nad kartami sekcja **Packages**: Release, Definition, Agentic delivery, Quality gate, każdy z członkami „on”/„off”
  i stanem „complete” albo „N off”. Członkowie, którzy nie są klientami DI Identity, z dopiskiem: DI Agent Factory
  („runs in each repository's CI”), DI Quality („signs in on its own”), DI Team („planned”). Pakiet „Cała suita” nie
  ma karty: to po prostu wszystko włączone.

## Czego krok 1 nie robi

- Licencji i cen: osobna decyzja, gdy będzie model sprzedaży. Pakiet nie jest dziś niczym, co się kupuje; konsola
  pokazuje, czy organizacja go ma w całości.
- Nie mówi aplikacjom, że są wyłączone. Gdyby kiedyś aplikacja miała odmawiać logowania organizacji, która jej nie
  ma, potrzebny byłby claim w tokenie (np. lista aplikacji organizacji) — dopiero razem z rolami per organizacja.
