# pdftomarkdown

Converte **PDF scansionati** (libri, articoli) in **file Markdown** con OCR, **interamente nel browser**.
Nessun server, nessun upload, nessun costo: i PDF restano sul tuo computer.

Pensato per costruire una knowledge base di fonti consultabili (per esempio da caricare in un progetto Claude).

## Cosa fa

- OCR con [Tesseract.js](https://github.com/naptha/tesseract.js) (inglese, italiano o entrambi), con `pdf.js` per leggere i PDF.
- Se il PDF ha già un livello di testo affidabile lo usa e salta l'OCR (modalità *Auto*).
- Pulizia del testo: rimuove testate, piè di pagina e numeri di pagina; ricompone le parole spezzate a fine riga
  (anche a cavallo di pagina); unisce i paragrafi spezzati a metà frase.
- **Numerazione stampata**: rileva la corrispondenza tra pagina PDF e pagina stampata nel libro, così le citazioni
  usano i numeri di pagina reali. Si può correggere a mano (campo *Offset pagine*).
- Suddivisione per **capitoli** (usa i segnalibri del PDF), a blocchi di N pagine, o un file unico.
- Per ogni libro: file `.md` con intestazione YAML (titolo, autore, anno, lingua, pagine), un `_INDICE_` e un
  `_REPORT_` con le pagine da ricontrollare (OCR dubbio).
- Ogni pagina è marcata nel testo: `<!-- p. 31 (pdf 45) -->` = pagina stampata 31, pagina PDF 45
  (`p. ?` se la numerazione non è stata rilevata).
- **Riprende da dove era rimasto**: i risultati OCR si salvano nel browser (IndexedDB). Se chiudi la scheda,
  basta riaggiungere gli stessi PDF e rilanciare.
- Tutto si scarica in ZIP. Le opzioni di pulizia e suddivisione si cambiano dopo l'OCR senza rifarlo.

## Come si usa

1. Apri la pagina, trascina i PDF.
2. Per ogni libro controlla titolo, autore, anno e **lingua**.
3. Premi **Prova su 6 pagine**: vedi il testo riconosciuto accanto all'immagine della pagina, per verificare la qualità.
4. Premi **Avvia OCR** (o **Avvia tutta la coda** per tutti i libri, uno dopo l'altro).
5. **Scarica ZIP** per libro, oppure **Scarica tutto (ZIP)**.

Tempi indicativi: circa 1-3 secondi a pagina con 2 motori in parallelo, quindi un libro da 500 pagine richiede
dai 15 ai 40 minuti. Tieni la scheda **aperta e visibile** (l'app chiede al browser di non spegnere lo schermo).

## Pubblicazione gratuita su GitHub Pages

Il sito è statico (nessuna build):

1. Carica tutti i file di questa cartella nella radice del repository (branch `main`).
2. `Settings` → `Pages` → *Build and deployment*: **Deploy from a branch**, branch `main`, cartella `/ (root)`.
3. Dopo un minuto l'app è online su `https://<utente>.github.io/pdftomarkdown/`.

Le librerie (pdf.js, Tesseract.js, fflate e i dati linguistici) vengono caricate da [jsDelivr](https://www.jsdelivr.com/),
gratuito. Serve quindi una connessione internet; i dati linguistici restano in cache nel browser dopo il primo uso.

## Limiti noti

- La qualità dipende dalla scansione. Tabelle, formule, note a margine e grafici non vengono ricostruiti: il testo
  è fedele, ma la struttura grafica no. Le pagine con molte parole incerte sono elencate nel report.
- Pagine doppie (due pagine del libro in una sola pagina PDF) funzionano, ma la numerazione stampata automatica
  non è affidabile: usa il campo *Offset pagine* o ignorala.
- Le parole con trattino a fine riga vengono ricomposte; i composti più comuni (`forty-seven`, `self-aware`)
  mantengono il trattino, ma qualche composto raro può perderlo.
- Serve un browser recente (Chrome, Edge, Firefox, Safari 16+). Con PDF molto pesanti (centinaia di MB)
  conviene elaborare un libro alla volta.

## Sviluppo e test

```bash
node --test tests/unit.test.mjs     # test dei moduli di pulizia e generazione Markdown
python3 -m http.server 8000         # poi apri http://localhost:8000
```

Struttura: `index.html` · `style.css` · `src/clean.js` (pulizia, pura) · `src/markdown.js` (output, pura) ·
`src/ocr.js` (pdf.js + Tesseract.js) · `src/store.js` (IndexedDB) · `src/app.js` (interfaccia).
