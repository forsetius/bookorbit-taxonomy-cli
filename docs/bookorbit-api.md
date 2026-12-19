# Kontrakt API BookOrbit

Adapter opiera się na kodzie upstream oznaczonym tagiem **v3.13.0**. Polecenie `doctor` zwraca wersję opublikowaną przez OpenAPI, jeśli jest dostępna, oraz osobno wynik prób odczytu. Kod upstream stanowi punkt odniesienia także wtedy, gdy instalacja ma wyłączoną dokumentację API.

## Odczyty

| Metoda i ścieżka | Zastosowanie i kontrakt odniesienia |
|---|---|
| `GET /api/docs-json` | Wersja serwera z `info.version` i wykaz operacji, jeśli włączono Swagger. |
| `GET /api/v1/auth/me` | Metoda uwierzytelnienia i efektywne uprawnienia. Raport pomija dane profilu. |
| `GET /api/v1/libraries` | Widoczne biblioteki, zagnieżdżone foldery, tryb grupowania, formaty i dostępne ustawienia plików. ID są pobierane przy każdym przebiegu. |
| `GET /api/v1/app-info` | Wersja instalacji pokazywana przez `doctor`, również przy wyłączonym Swaggerze. |
| `GET /api/v1/book-dock/files` | Kolejka z metadanymi osadzonymi, pobranymi i wybranymi. Strona zaczyna się od 1. Rozmiar strony do 100. Wiersze grupowe mają `unitFiles`. Gdy serwer raportuje tylko główny wpis, eksport sygnalizuje `dock-entry`. |
| `GET /api/v1/book-dock/files/:id` | Ponowny odczyt konkretnego wpisu. Lista może dodatkowo zwrócić `alsoIn`, zmienną wskazówkę o duplikacie. |
| `GET /api/v1/book-dock/settings`, `GET /api/v1/book-dock/docks/admin` | Ustawienia wspólne i per biblioteka. Odmowa dostępu jest widoczna w wyniku `doctor`. |
| `POST /api/v1/libraries/:id/books` | Zapytanie **do odczytu**, oznaczone upstream jako `KeyReadSafe`. Strona zaczyna się od 0, rozmiar do 200, bez zwijania serii i wydań. Adapter nie wysyła innych żądań POST. Zapis metadanych istniejącej książki używa PATCH. |
| `GET /api/v1/books/:id` | Szczegóły metadanych i plików, istniejące wartości pól oraz blokady. Eksport pobiera szczegóły w grupach po maksymalnie cztery równoległe odczyty. |
| `GET /api/v1/custom-metadata/fields/active` | Zwięzła lista aktywnych pól. Zawiera ID i biblioteki, w których ich użyto, bez kluczy definicji. |
| `GET /api/v1/custom-metadata/fields` | Definicje z kluczem, ID, typem i włączeniem w bibliotekach. Upstream wymaga `ManageLibraries`. Dry-run nie dopasowuje pól po etykietach. |

Źródła kodu. [Library Controller](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/library/library.controller.ts) · [BookQueryPipe](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/book/pipes/book-query.pipe.ts) · [Book Controller](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/book/book.controller.ts) · [Library Dock Controller](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/book-dock/book-dock.controller.ts) · [Ustawienia Library Dock](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/book-dock/library-dock.controller.ts) · [Custom Metadata Controller](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/custom-metadata/custom-metadata.controller.ts) · [Swagger](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/swagger.ts)

Raport `doctor` określa udane próby jako `verified`. Operacja odczytu szczegółów może mieć status `not-probed`, jeśli widoczna kolejka lub katalog nie zawiera przykładu. Ustawienia i pola zwracające `401`, `403` lub `404` są wskazywane osobno, bez eskalowania dostępu. Sprawdzenie z 19 grudnia 2026 r. na docelowym serwerze bez klucza dało `404` dla obu tras Swaggera oraz `401` dla `auth/me` i `libraries`. Późniejszy odczyt uwierzytelniony potwierdził odczyt potrzebnych danych i wersję v3.13.0 przez `/api/v1/app-info`. Moduł Swagger nadal odpowiadał `404`.

`capabilities.importFormats` pokazuje odczytaną politykę zachowania formatów lub błąd dostępu do ustawienia.

## Kontrakt zapisu

| Operacja upstream v3.13.0 | Istotne zachowanie do sprawdzenia na instalacji |
|---|---|
| `PATCH /api/v1/book-dock/files/:id` | Przesłanie `selectedMetadata` zastępuje warstwę wybraną. Adapter zapisu musi zachować wcześniej wybrane pola i sprawdzić politykę ustawień Docka przed operacją. |
| `POST /api/v1/book-dock/finalize/preview` | Podgląd bez zapisu, używany w dry-run oraz bezpośrednio przed finalizacją. CLI zapisuje podaną przez serwer ścieżkę docelową pliku głównego, gdy wynik wskazuje osobny rekord bez sugestii scalenia. |
| `GET /api/v1/admin/book-request-automation` | `importFormats: all` jest wymagane przy imporcie kilku formatów treści w jednej pozycji Docka. |
| `POST /api/v1/book-dock/finalize` | Kod v3.13.0 zwraca wynik synchronicznie. CLI wymaga terminalnego sukcesu i nowego `bookId` albo jednoznacznego odczytu po przerwaniu. Po utracie odpowiedzi `--resume` może uzgodnić wynik na podstawie stanu Docka, katalogu, dokładnej ścieżki pliku głównego, metadanych i listy plików. Samo HTTP 202 pozostaje wynikiem niepewnym. |
| `PATCH /api/v1/books/:id/metadata` | `genres`, `tags`, seria oraz `customMetadata` z wartościami opartymi na `fieldId`. Szczególnie istotne jest odtworzenie semantyki `null`, pominięcia i pustych list oraz wpływu ustawień zapisu do pliku. |
| `PATCH /api/v1/books/:id/metadata-and-locks` | Atomowy zapis ręcznej edycji metadanych i docelowych blokad. CLI używa go, gdy zatwierdzony plan zmienia zablokowane pole, i przekazuje bieżący zestaw blokad. |
| `POST /api/v1/books/move/preview` | Odczytowy podgląd przeniesienia wskazanego rekordu. CLI sprawdza aktualność snapshotu i raportuje cel, konflikty i skutki. |
| `POST /api/v1/books/move` | BookOrbit kolejkuje przeniesienie i strumieniuje wynik oraz ID zadania. CLI przekazuje politykę pominięcia kolizji. Po przerwaniu strumienia `--resume` odczytuje rekord i oczekiwaną ścieżkę bez wysyłania drugiego zlecenia. Odczyt kolejki zadań w v3.13 wymaga interaktywnej sesji. |

Źródła kodu. [Obsługa edycji Docka](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/book-dock/book-dock.service.ts) · [Finalizacja i odpowiedź](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/book-dock/book-dock-finalize.service.ts) · [DTO edycji metadanych](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/book/dto/update-book-metadata.dto.ts) · [Book Move Controller](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/book-move/book-move.controller.ts)

Próba zapisu i przywrócenia podtytułu na docelowej instancji potwierdziła `PATCH /api/v1/books/:id/metadata`. Ten endpoint zwraca `409` przed zapisem, gdy zmieniane pole jest zablokowane. Normalizacja tagów trzech książek potwierdziła zapis przez `metadata-and-locks` z zachowaniem blokad. Przed zapisem CLI potwierdza wyłączenie automatycznego zapisu metadanych do plików i ich przemianowania. Po zapisie porównuje metadane, blokady i listę plików z ponownym odczytem. Źródło upstream potwierdza punktowy zapis pól niestandardowych i usunięcie konkretnej wartości przez `null`. Wznawianie korzysta z dziennika, ponieważ operacje zapisu nie przyjmują klucza idempotencji. [Obsługa zapisu metadanych](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/book/book.service.ts) · [Zapis wartości pól niestandardowych](https://github.com/bookorbit/bookorbit/blob/v3.13.0/server/src/modules/custom-metadata/custom-metadata.service.ts)

Pilot na żywej instancji potwierdził finalizację oraz obecność wszystkich czterech plików z oczekiwanymi rolami, formatami i rozmiarami w API. Porównanie sum kontrolnych źródła i plików docelowych wymaga osobnego sprawdzenia. POBI jest blokowane w preflight.
