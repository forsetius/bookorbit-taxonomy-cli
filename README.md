# BookOrbit Taxonomy CLI

Lokalne narzędzie do inwentaryzacji BookOrbit i przygotowania planów porządkowania metadanych według taksonomii `bookorbit-taxonomy` v1.1. Agent klasyfikuje konkretne wydania na podstawie eksportu. CLI sprawdza słowniki, porównuje plan ze snapshotem i bieżącym stanem serwera oraz pokazuje proponowane zmiany.

`apply` domyślnie wykonuje dry-run. Z flagą `--execute` zapisuje metadane istniejących książek z decyzją `normalize` i weryfikuje je odczytem. Import z Docka pozostaje dostępny w dry-run.

## Instalacja

Wymagany jest Node.js 24 i npm.

```bash
npm ci
npm run build
node dist/cli.js --help
```

Skopiuj `.env.example` do lokalnego `.env` z uprawnieniami dla właściciela i wpisz w nim klucz BookOrbit.

```bash
test -e .env || install -m 600 .env.example .env
```

`BOOKORBIT_BASE_URL` przyjmuje adres serwera z portem oraz opcjonalnym sufiksem `/api/v1`. Zmienne środowiskowe mają pierwszeństwo przed `.env` z bieżącego katalogu. Klucz trafia jako `X-Api-Key` wyłącznie do API skonfigurowanego serwera. Zarówno `.env`, jak i katalog `runs/` są ignorowane przez Git. JSON zawiera metadane prywatnego katalogu, więc udostępniaj tylko potrzebny raport bądź snapshot.

Klucz tylko do odczytu wystarcza do diagnostyki i dry-run. Wykonanie wymaga dostępu **Read and write**, uprawnienia `library_edit_metadata` oraz dostępu do normalizowanej biblioteki. Zakres bibliotek i uprawnienia klucza określają widoczność danych. Szczegóły ustawień Docka i pełne definicje pól podlegają osobnym uprawnieniom, które sprawdza `doctor`. [Dokumentacja kluczy BookOrbit](https://github.com/bookorbit/bookorbit/blob/v3.13.0/docs/API_KEYS.md)

## Praca z agentem

1. Sprawdź połączenie, uprawnienia i mapowanie bibliotek oraz pól.

   ```bash
   node dist/cli.js doctor --output runs/001/doctor.json
   ```

   Jeśli środowisko agenta nie ma dostępu do sieci lokalnej, uruchom polecenia w swoim terminalu i przekaż agentowi plik raportu lub właściwy eksport.

2. Pobierz aktualny snapshot. `inventory` obejmuje wszystkie dane widoczne dla klucza. Eksporty częściowe są dostępne dla Docka oraz pojedynczej biblioteki lub całego katalogu książek.

   ```bash
   node dist/cli.js inventory --output runs/001/inventory.json
   node dist/cli.js export dock --output runs/001/dock.json
   node dist/cli.js export books --library fiction --output runs/001/books.json
   node dist/cli.js audit --output runs/001/audit.json
   ```

   `audit` raportuje odstępstwa od taksonomii, problemy mapowania, potencjalne duplikaty oraz stan plików widoczny w API. ISBN, identyfikatory źródłowe i zgodność tytułu z autorem to sygnały do oceny wydania. Eksport plików obejmuje nazwy, role, formaty i dostępne rozmiary. Pole `reportedHash` zawiera wartość z API, gdy serwer ją zwraca. CLI nie odczytuje zawartości książek z dysku ani plików pozostających poza Dockiem.

3. Przekaż agentowi snapshot i poproś o plan według skilla `bookorbit-taxonomy`. Zapisz JSON jako `runs/001/plan.json`.

   ```bash
   node dist/cli.js validate --plan runs/001/plan.json --snapshot runs/001/dock.json
   node dist/cli.js apply --plan runs/001/plan.json --snapshot runs/001/dock.json \
     --dry-run --output runs/001/dry-run.json
   ```

   `validate` działa offline. Opcjonalny snapshot pozwala sprawdzić identyfikatory i fingerprinty źródeł. Dry-run wymaga snapshotu i uwierzytelnionego połączenia. Bez `--snapshot` szuka pasującego `inventory.json`, `dock.json` lub `books.json` obok planu. `--limit N` ogranicza liczbę pozycji poddanych sprawdzeniu online. Pozostałe propozycje mają status `deferred`.

   Dry-run porównuje źródło ze snapshotem, sprawdza bieżące ID biblioteki i folderu oraz pokazuje różnice w metadanych. Dla importu sprawdza również widoczne wpisy Docka i karty katalogowe. Status `ready` oznacza zgodność w ramach tych odczytów. Uprawnienie do zapisu, zachowanie finalizacji i kompletność plików po przeniesieniu wymagają osobnego sprawdzenia.

Klucze bibliotek to `fiction`, `nonfiction`, `studies`, `guides`, `it`, `rpg`, `comics` i `magazines`. Eksport wyszukuje bibliotekę po jednoznacznej nazwie. Dry-run importu wymaga także zgodności folderu z mapowaniem taksonomii. Rozbieżności są widoczne w `doctor`.

## Wykonanie i wznawianie normalizacji

Po sprawdzeniu dry-run uruchom zatwierdzony plan dla istniejących książek. Decyzje `review`, `skip` oraz pozycje wymagające przeglądu są pomijane. Obecność pozycji `import` gotowej do wykonania blokuje cały zapis.

```bash
node dist/cli.js apply --plan runs/001/plan.json --snapshot runs/001/books.json \
  --execute --limit 3 --output runs/001/apply.json
node dist/cli.js apply --plan runs/001/plan.json --snapshot runs/001/books.json \
  --execute --resume --limit 3 --output runs/001/resume.json
```

- Przed zapisem CLI ponownie odczytuje książkę i sprawdza jej fingerprint, bibliotekę oraz pola niestandardowe. Wykonanie wymaga potwierdzenia, że biblioteka ma wyłączone automatyczny zapis metadanych do plików i zmianę nazw plików. Gdy plan zmienia zablokowane pole, CLI używa operacji ręcznej edycji BookOrbit i przekazuje aktualny zestaw blokad w tym samym żądaniu.
- Żądanie zawiera zmieniane pola. Puste listy gatunków i tagów je czyszczą. Pola niestandardowe są aktualizowane pojedynczo po `fieldId`. `null` jawnie usuwa wskazaną wartość. Jeśli zmiana roku miałaby wyczyścić pełną datę, plan musi określić jej docelową wartość albo `null`.
- Dziennik `plan.json.journal.jsonl` powstaje obok planu i jest powiązany z jego treścią, snapshotem i instancją BookOrbit. Przechowuje stan przed zmianą, payload oraz odpowiedź i wynik ponownego odczytu. Każdy punkt kontrolny trafia na dysk przed kolejnym etapem. Blokada wyklucza równoczesne wykonanie tego samego dziennika na jednym hoście. Plan, snapshot i dziennik zachowaj razem.
- `--limit` wybiera maksymalną liczbę nowych lub jednoznacznie odrzuconych pozycji w danym przebiegu. `--resume` ponownie sprawdza wcześniejsze wyniki i obejmuje kolejną porcję. Potwierdzony zapis kończy się bez dodatkowego PATCH. Po przerwaniu po wysłaniu żądania CLI uzgadnia wynik odczytem. Wynik `uncertain` wymaga sprawdzenia i nie powoduje ponowienia zapisu. Po jednoznacznym odrzuceniu i odczycie niezmienionego źródła jawne `--resume` może spróbować ponownie.
- Ctrl+C zatrzymuje wybieranie kolejnych pozycji i pozwala domknąć bieżący punkt kontrolny. Przywracanie danych po zmianie planuje się na podstawie stanu zapisanego w dzienniku.

## Weryfikacja przebiegu

`verify` porównuje plan i zapisane punkty kontrolne z aktualnym odczytem książek. Pokazuje wartości oczekiwane i odczytane, listy plików oraz pozycje oczekujące lub rozbieżne. Wywołuje wyłącznie żądania GET. Czyta dziennik bez przejmowania blokady wykonania i bez zmian w plikach przebiegu. Opcjonalne `--output` zapisuje osobny raport.

```bash
node dist/cli.js verify --run runs/001 --output runs/001/verify.json
```

Katalog przekazany w `--run` musi mieć jeden dziennik. Gdy zawiera kilka przebiegów, podaj konkretny plik, np. `--run runs/001/plan.json.journal.jsonl`. Przy niestandardowej nazwie snapshotu podaj też `--snapshot FILE`.

Wynikiem pozycji może być m.in. `verified`, `unchanged`, `pending`, `conflict`, `failed` lub `uncertain`. Pozycje `pending`, konflikty, błędy i niejednoznaczne wyniki dają kod wyjścia 1. Raport przy weryfikacji przerwanego przebiegu sygnalizuje niekompletną końcówkę dziennika.

## Format planu

Skopiuj `snapshotId` i cały obiekt `source` z eksportu. Każde źródło może wystąpić w planie raz. Fingerprint to SHA-256 z metadanych i listy plików raportowanych przez API.

| Decyzja | Znaczenie |
|---|---|
| `import` | Jeden wpis Docka, jedna biblioteka docelowa |
| `normalize` | Zmiana klasyfikacji istniejącej książki w jej aktualnej bibliotece |
| `review` | Pozycja oczekuje na rozstrzygnięcie |
| `skip` | Świadome pominięcie pozycji z podaniem powodu |

`reason` opisuje decyzję, `evidence` zawiera źródła lub pozostałe przesłanki. Ustaw `reviewRequired: true`, gdy decyzja wymaga potwierdzenia. Pozycje z `uncertainty: "high"` też trafiają do przeglądu.

- `genres` i `tags` są pełnymi zestawami docelowymi. Pusta tablica oznacza wyczyszczenie listy.
- Pominięty klucz w `customFields` lub `metadataPatch` oznacza zachowanie wartości. `null` jawnie czyści pole, które dopuszcza taką operację.
- `customFields: {}` pozostawia wszystkie wartości pól niestandardowych. Wpisy identyfikowane są po kluczach taksonomii. Dry-run weryfikuje ich bieżące definicje i ID.
- Niejasne przypadki semantyczne, w tym tożsamość dwóch wydań, treść tomu oraz rzeczywisty numer czasopisma, rozstrzyga osoba przygotowująca plan. Alias taga jest wskazówką w błędzie walidacji i wymaga poprawienia w planie.
- Schemat JSON opisuje strukturę. Reguły klasyfikacji, zależności między polami i kontrola aktualności działają w walidatorze.

[Przykładowy plan importu do dry-run](examples/plan.json) · [Syntetyczny snapshot Docka](examples/dock.json) · [Schemat JSON planu](docs/plan.schema.json) · [Kontrakt API](docs/bookorbit-api.md)

## Wyniki i testy

Polecenia zwracają JSON na standardowe wyjście albo do pliku po `--output`. Podsumowania trafiają na standardowe wyjście błędów. Eksport plikowy powstaje atomowo po zakończeniu odczytu. Zmiana liczby rekordów lub powtórzenie ID podczas stronicowania przerywa eksport. Snapshot jest zapisem odczytów wykonanych w pewnym przedziale czasu, bez blokowania zmian na serwerze.

- Kod `0` oznacza ukończone polecenie. W dry-run planowe `skip`, `review` i `deferred` są odrębnymi wynikami i same nie zmieniają kodu wyjścia.
- Kod `1` oznacza błąd techniczny, niepoprawny plan, konflikt lub zapis o niepotwierdzonym wyniku. `audit` zwraca `0`, gdy udało się zebrać wyniki, nawet jeśli raport zawiera problemy taksonomii.
- Kod `2` oznacza niepoprawne użycie polecenia, np. `--resume` bez `--execute`.
- Kod `130` oznacza przerwanie wykonywania. Stan rozpoczętych zapisów można sprawdzić przez `--execute --resume`.

```bash
npm run typecheck
npm test
npm run build
node dist/cli.js validate --plan examples/plan.json --snapshot examples/dock.json
```
