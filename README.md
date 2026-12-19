# BookOrbit Taxonomy CLI

Lokalne narzędzie do inwentaryzacji BookOrbit i przygotowania planów porządkowania metadanych według taksonomii `bookorbit-taxonomy` v1.1. Agent klasyfikuje konkretne wydania na podstawie eksportu. CLI sprawdza słowniki, porównuje plan ze snapshotem i bieżącym stanem serwera oraz pokazuje proponowane zmiany.

`apply` domyślnie wykonuje dry-run. Z flagą `--execute` wykonuje zatwierdzone decyzje `normalize` dla istniejących książek i `import` dla pozycji z Library Dock. Po każdej operacji odczytuje wynik.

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

Klucz tylko do odczytu wystarcza do diagnostyki i dry-run normalizacji. Dry-run importu potrzebuje dostępu do ustawień oraz podglądu finalizacji Docka. Wykonanie wymaga klucza **Read and write**, dostępu do biblioteki docelowej i uprawnień do odpowiednich operacji Docka oraz edycji metadanych. Zakres bibliotek klucza określa widoczność danych. [Dokumentacja kluczy BookOrbit](https://github.com/bookorbit/bookorbit/blob/v3.13.0/docs/API_KEYS.md)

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

   Dry-run porównuje źródło ze snapshotem, sprawdza bieżące ID biblioteki i folderu oraz pokazuje różnice w metadanych. Dla importu sprawdza widoczne wpisy Docka i karty katalogowe, politykę zachowania formatów oraz podgląd finalizacji BookOrbit. Status `ready` oznacza, że te kontrole przeszły.

Klucze bibliotek to `fiction`, `nonfiction`, `studies`, `guides`, `it`, `rpg`, `comics` i `magazines`. Eksport wyszukuje bibliotekę po jednoznacznej nazwie. Dry-run importu wymaga także zgodności folderu z mapowaniem taksonomii. Rozbieżności są widoczne w `doctor`.

## Wykonanie i wznawianie normalizacji

Po sprawdzeniu dry-run uruchom zatwierdzony plan dla istniejących książek. Decyzje `review`, `skip` oraz pozycje wymagające przeglądu są pomijane.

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

## Import z Library Dock

Po zatwierdzeniu dry-run wykonaj pierwszy import na kopii testowej. Raport pokazuje stan `Keep originals`. Gdy opcja jest wyłączona, BookOrbit przenosi pliki do biblioteki. Własną kopię źródłową zachowaj poza importowaną jednostką.

```bash
node dist/cli.js apply --plan runs/001/plan.json --snapshot runs/001/dock.json \
  --execute --limit 1 --output runs/001/apply.json
node dist/cli.js apply --plan runs/001/plan.json --snapshot runs/001/dock.json \
  --execute --resume --limit 1 --output runs/001/resume.json
```

- CLI sprawdza aktualność źródła, auto-finalizację, dopuszczalne formaty, duplikaty oraz podgląd BookOrbit. Dla kilku plików wymaga biblioteki w trybie folder jako książka. POBI i sugestie scalenia trafiają do ręcznego przeglądu.
- CLI zapisuje cel i wybrane metadane w Docku, odczytuje wynik, sprawdza podgląd ponownie i wysyła finalizację dla jednego ID. Po potwierdzeniu ID nowej książki odczytuje jej pliki i uzupełnia pola własne oraz pozostałe zmiany z planu. Weryfikacja obejmuje role, formaty i dostępne rozmiary raportowane przez API.
- Wznowienie kontynuuje od potwierdzonego etapu. Gdy zabrakło odpowiedzi finalizacji, `--resume` porównuje katalog ze stanem zapisanym przed importem. Może przejść do zapisu pozostałych metadanych, gdy źródło zniknęło z Docka, a dokładnie jeden nowy rekord pasuje do ścieżki z podglądu, wydania i kompletu plików. Wynik `recoveredFinalization` oznacza, że identyfikator książki ustalono z tego porównania.
- Niejednoznaczny wynik oraz samo HTTP 202 pozostają `uncertain` i wymagają sprawdzenia w BookOrbit. Dzienniki utworzone przed dodaniem danych z podglądu pozwalają wznowić import z zapisanym ID książki. Żądanie finalizacji nie jest ponawiane.

## Weryfikacja przebiegu

`verify` porównuje plan i zapisane punkty kontrolne z aktualnym odczytem BookOrbit. Przy imporcie odczytuje książkę według ID zapisanego w dzienniku i sprawdza stan pozycji w Docku. Pokazuje wartości oczekiwane i odczytane, listy plików oraz pozycje oczekujące lub rozbieżne. Wywołuje wyłącznie żądania GET. Opcjonalne `--output` zapisuje osobny raport.

```bash
node dist/cli.js verify --run runs/001 --output runs/001/verify.json
```

Katalog przekazany w `--run` musi mieć jeden dziennik. Gdy zawiera kilka przebiegów, podaj konkretny plik, np. `--run runs/001/plan.json.journal.jsonl`. Przy niestandardowej nazwie snapshotu podaj też `--snapshot FILE`.

Wynikiem pozycji może być m.in. `verified`, `unchanged`, `pending`, `conflict`, `failed` lub `uncertain`. Pozycje `pending`, konflikty, błędy i niejednoznaczne wyniki dają kod wyjścia 1. Raport przy weryfikacji przerwanego przebiegu sygnalizuje niekompletną końcówkę dziennika.

## Dołączenie formatu z Docka do istniejącej książki

Zapisz `inventory` z oboma rekordami i wskaż ID pozycji w Docku oraz ID książki docelowej. Podgląd sprawdza aktualność obu rekordów, wspólne wydanie, dostępność nowego formatu, kolizje plików towarzyszących i dokładny cel podany przez BookOrbit. Gdy ISBN nie rozstrzyga wydania, dodaj `--edition-evidence TEXT`, np. wynik porównania stron tytułowych i metryk wydawniczych. Polecenie nie scala rekordów automatycznie.

```bash
node dist/cli.js attach --snapshot runs/001/inventory.json --dock 50 --book 100 --dry-run
node dist/cli.js attach --snapshot runs/001/inventory.json --dock 50 --book 100 --execute
```

Wykonanie korzysta z funkcji BookOrbit do dodania formatu do wskazanego rekordu. Przy `--execute --resume` CLI odczytuje Dock i docelową książkę, porównuje istniejące oraz nowe pliki i metadane. Dziennik wskazuje, czy finalizacja została wysłana. Po wysłaniu wznowienie nie wysyła jej ponownie.

## Przeniesienie książki

`move-preview` porównuje książkę ze snapshotem i prosi BookOrbit o podgląd przeniesienia do wskazanej biblioteki. Raport obejmuje docelową ścieżkę, konflikty, zmianę układu plików i ewentualne skutki dla dostępu. `move` domyślnie działa tak samo. Po zatwierdzeniu podglądu `--execute` przenosi pojedynczą książkę, gdy BookOrbit nie wskazuje kolizji ani ostrzeżeń. Przy kolizji wykrytej już po podglądzie serwer pomija ruch.

```bash
node dist/cli.js move-preview --snapshot runs/001/books.json --book 100 --to studies \
  --output runs/001/move-preview.json
node dist/cli.js move --snapshot runs/001/books.json --book 100 --to studies --execute \
  --output runs/001/move.json
```

Wznowienie przez `--execute --resume` odczytuje rekord, ścieżkę i pliki bez ponownego zlecania przeniesienia. CLI może potwierdzić dokładny efekt także po utracie strumienia. Wynik `uncertain` pozostaje do sprawdzenia w interfejsie BookOrbit, gdzie widać kolejkę zadań.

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
- Opcjonalne `"locks": { "genres": true, "tags": false }` na pozycji planu blokuje gatunki i odblokowuje tagi. Wystarczy podać pola, których blokady mają się zmienić. Przy imporcie CLI zapisuje je na utworzonej książce, a `verify --run` potwierdza ich stan.
- Niejasne przypadki semantyczne, w tym tożsamość dwóch wydań, treść tomu oraz rzeczywisty numer czasopisma, rozstrzyga osoba przygotowująca plan. Alias taga jest wskazówką w błędzie walidacji i wymaga poprawienia w planie.
- Schemat JSON opisuje strukturę. Reguły klasyfikacji, zależności między polami i kontrola aktualności działają w walidatorze.

[Przykładowy plan importu do dry-run](examples/plan.json) · [Syntetyczny snapshot Docka](examples/dock.json) · [Schemat JSON planu](docs/plan.schema.json) · [Kontrakt API](docs/bookorbit-api.md)

## Porównanie kopii plików

Użyj `manifest` dla dwóch jawnie wskazanych katalogów, gdy masz dostęp do plików źródłowych i docelowych. Mogą to być lokalne kopie przygotowane do audytu. Polecenie nie wymaga klucza ani połączenia z BookOrbit.

```bash
node dist/cli.js manifest --root /path/to/source --output runs/001/source-manifest.json
node dist/cli.js manifest --root /path/to/destination --compare runs/001/source-manifest.json \
  --output runs/001/destination-manifest.json
```

Raport porównuje zawartość według SHA-256 i rozmiaru. Uwzględnia zmianę ścieżek i liczbę identycznych kopii. Pominięte dowiązania i inne pliki specjalne oznaczają niepełny audyt. Zapisuj manifesty poza mierzonymi katalogami, żeby same raporty nie weszły do porównania.

## Porównanie metadanych OPF

`opf` odczytuje wskazane pliki metadanych Calibre lub EPUB. Pokazuje tytuły, autorów, wydawcę, daty, język, pola serii Calibre i identyfikatory wraz z oznaczeniami zapisanymi w pliku. Zestawienie pomaga ocenić, czy formaty należą do jednego wydania. Polecenie działa lokalnie i pozostawia rozstrzygnięcie osobie układającej plan.

```bash
node dist/cli.js opf --file 'wersja PDF.opf' --file 'wersja MOBI.opf' --output runs/001/opf.json
```

## Wyniki i testy

Polecenia zwracają JSON na standardowe wyjście albo do pliku po `--output`. Podsumowania trafiają na standardowe wyjście błędów. Eksport plikowy powstaje atomowo po zakończeniu odczytu. Zmiana liczby rekordów lub powtórzenie ID podczas stronicowania przerywa eksport. Snapshot jest zapisem odczytów wykonanych w pewnym przedziale czasu, bez blokowania zmian na serwerze.

Raporty wykonania i weryfikacji podają wyniki według bibliotek oraz zachowują powód decyzji, materiał źródłowy i poziom niepewności z planu. Pozycje `review` i `skip` bez biblioteki docelowej trafiają do podsumowania ogólnego.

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
