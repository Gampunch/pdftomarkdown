import { zipSync, strToU8 } from 'fflate';
import { openPdf, probeTextLayer, runPages, sampleIndexes, ocrConfig } from './ocr.js';
import { buildBook } from './clean.js';
import { buildBookFiles, baseName } from './markdown.js';
import { bookId, saveBookMeta, loadBookMeta, savePage, loadPages, clearBook } from './store.js';

const $ = (sel) => document.querySelector(sel);
const books = []; // elenco dei libri in coda
let queueRunning = false;
let wakeLock = null;

// ---------- utilità ----------

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function log(msg) {
  $('#logPanel').hidden = false;
  const el = $('#log');
  el.textContent += `[${new Date().toLocaleTimeString()}] ${msg}\n`;
  el.scrollTop = el.scrollHeight;
}

function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) return '–';
  const m = Math.round(sec / 60);
  if (m < 1) return '< 1 min';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

function download(name, data, type) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// Metadati PDF spesso inutili (generati da software di scansione): li scarto.
const junkMeta = (v) => !v || /^(untitled|anonymous|unknown|unknown author|scan|scanned)$/i.test(v.trim()) || /\.(pdf|docx?|indd|qxd|tif+)$/i.test(v.trim()) || /^microsoft /i.test(v.trim());

function guessMeta(fileName, rawInfo) {
  const pdfInfo = { title: junkMeta(rawInfo.title) ? '' : rawInfo.title, author: junkMeta(rawInfo.author) ? '' : rawInfo.author };
  const stem = fileName.replace(/\.pdf$/i, '').replace(/[_]+/g, ' ').trim();
  const yearMatch = stem.match(/\b(1[4-9]\d\d|20\d\d)\b/);
  let author = pdfInfo.author || '';
  let title = pdfInfo.title || '';
  if (!title) {
    const parts = stem.split(/\s+-\s+/);
    if (parts.length >= 2) {
      author ||= parts[0].trim();
      title = parts.slice(1).join(' - ').replace(/\(?\b(1[4-9]\d\d|20\d\d)\b\)?/, '').trim();
    } else {
      title = stem.replace(/\(?\b(1[4-9]\d\d|20\d\d)\b\)?/, '').trim();
    }
  }
  return { title, author, year: yearMatch ? yearMatch[1] : '', lang: 'eng' };
}

// ---------- impostazioni ----------

function readSettings() {
  return {
    mode: $('#mode').value,
    quality: $('#quality').value,
    psm: Number($('#psm').value),
    threads: Number($('#threads').value),
    split: { mode: $('#split').value, blockSize: Number($('#blockSize').value) || 25 },
    clean: { removeHeaders: $('#optHeaders').checked, dehyphenate: $('#optHyphen').checked, mergeBroken: $('#optMerge').checked },
    flagLowConf: $('#optFlag').checked,
  };
}

function initThreads() {
  const sel = $('#threads');
  const def = Math.min(4, Math.max(1, Math.floor((navigator.hardwareConcurrency || 4) / 2)));
  for (let i = 1; i <= 8; i++) {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = i === def ? `${i} (consigliato)` : String(i);
    if (i === def) o.selected = true;
    sel.append(o);
  }
}

// ---------- libri ----------

function isDone(book, n, s) {
  const p = book.pages.get(n);
  if (!p) return false;
  if (p.source === 'text') return s.mode === 'auto';
  return p.cfg === ocrConfig({ lang: book.meta.lang, quality: s.quality, psm: s.psm });
}

function doneCount(book) {
  return book.pages.size;
}

function cardHtml(book) {
  return `
    <h3>${esc(book.file.name)}</h3>
    <div class="sub">${book.numPages} pagine · ${(book.file.size / 1048576).toFixed(1)} MB<span data-role="probe"></span></div>
    <div class="meta">
      <label>Titolo<input type="text" data-meta="title" value="${esc(book.meta.title)}"></label>
      <label>Autore (Cognome, Nome)<input type="text" data-meta="author" value="${esc(book.meta.author)}"></label>
      <label>Anno<input type="text" data-meta="year" value="${esc(book.meta.year)}" maxlength="4"></label>
      <label>Lingua del libro
        <select data-meta="lang">
          <option value="eng">Inglese</option>
          <option value="ita">Italiano</option>
          <option value="eng+ita">Inglese + italiano</option>
        </select>
      </label>
      <label>Offset pagine<input type="number" data-role="offset" placeholder="auto" title="Pagina stampata = pagina PDF + offset. Vuoto = rilevamento automatico."></label>
    </div>
    <div class="progress"><div data-role="bar"></div></div>
    <div class="status" data-role="status"></div>
    <div class="actions">
      <button type="button" data-act="sample">Prova su 6 pagine</button>
      <button type="button" data-act="run" class="primary">Avvia OCR</button>
      <button type="button" data-act="stop" disabled>Ferma</button>
      <button type="button" data-act="zip">Scarica ZIP</button>
      <button type="button" data-act="single">Scarica un unico .md</button>
      <button type="button" data-act="clear">Rimuovi e cancella dati salvati</button>
    </div>
    <div class="preview" data-role="preview"></div>`;
}

function card(book) {
  return book.el;
}

function setStatus(book, text, kind = '') {
  const el = card(book).querySelector('[data-role=status]');
  el.textContent = text;
  el.className = `status ${kind}`;
}

function updateProgress(book, extra = '') {
  const done = doneCount(book);
  const pct = book.numPages ? (done / book.numPages) * 100 : 0;
  card(book).querySelector('[data-role=bar]').style.width = `${pct}%`;
  const el = card(book);
  const running = book.running;
  el.querySelector('[data-act=run]').disabled = running;
  el.querySelector('[data-act=sample]').disabled = running;
  el.querySelector('[data-act=stop]').disabled = !running;
  el.querySelector('[data-act=clear]').disabled = running;
  const hasPages = done > 0;
  el.querySelector('[data-act=zip]').disabled = !hasPages;
  el.querySelector('[data-act=single]').disabled = !hasPages;
  if (!running) {
    const prefix = hasPages ? `${done}/${book.numPages} pagine elaborate` : 'Non ancora elaborato';
    setStatus(book, extra ? `${prefix} · ${extra}` : prefix, done === book.numPages ? '' : '');
  }
  updateAutoOffset(book);
}

function updateAutoOffset(book) {
  if (!book.pages.size) return;
  const built = buildBook([...book.pages.values()], { ...readSettings().clean, offset: 'auto' });
  const input = card(book).querySelector('[data-role=offset]');
  input.placeholder = built.autoOffset === null ? 'non rilevato' : `auto: ${built.autoOffset}`;
}

async function addFile(file) {
  const id = bookId(file);
  if (books.some((b) => b.id === id)) return log(`${file.name}: già in elenco.`);
  const section = document.createElement('article');
  section.className = 'book';
  section.innerHTML = `<h3>${esc(file.name)}</h3><div class="sub">Lettura del PDF…</div>`;
  $('#books').append(section);
  let opened;
  try {
    opened = await openPdf(file);
  } catch (e) {
    section.innerHTML = `<h3>${esc(file.name)}</h3><div class="status err">Impossibile aprire il PDF: ${esc(e?.message ?? e)}</div>`;
    return log(`${file.name}: errore di apertura (${e?.message ?? e}).`);
  }
  const saved = await loadBookMeta(id);
  const book = {
    id,
    file,
    el: section,
    pdf: opened.pdf,
    numPages: opened.numPages,
    outline: opened.outline,
    meta: saved?.meta ?? guessMeta(file.name, opened.pdfInfo),
    elapsed: saved?.elapsed ?? 0,
    offsetOverride: saved?.offsetOverride ?? 'auto',
    pages: new Map(),
    thumbs: new Map(),
    running: false,
    stop: false,
  };
  for (const p of await loadPages(id)) book.pages.set(p.n, p);
  section.innerHTML = cardHtml(book);
  section.querySelector('select[data-meta=lang]').value = book.meta.lang;
  if (book.offsetOverride !== 'auto') section.querySelector('[data-role=offset]').value = book.offsetOverride ?? '';
  books.push(book);
  $('#bulk').hidden = false;
  wireCard(book);
  updateProgress(book, book.pages.size ? 'ripreso da un lavoro precedente' : '');
  const outlineNote = book.outline.length ? ` · ${book.outline.length} segnalibri` : ' · nessun segnalibro';
  section.querySelector('[data-role=probe]').textContent = outlineNote;
  probeTextLayer(opened.pdf, opened.numPages)
    .then((pr) => {
      const txt = pr.valid ? ` · testo già presente in ${pr.valid}/${pr.sampled} pagine campione` : ' · nessun testo utilizzabile (serve l\'OCR)';
      section.querySelector('[data-role=probe]').textContent = outlineNote + txt;
    })
    .catch(() => {});
}

function wireCard(book) {
  const el = card(book);
  el.addEventListener('input', (e) => {
    const t = e.target;
    if (t.dataset.meta) {
      book.meta[t.dataset.meta] = t.value;
      persistMeta(book);
    } else if (t.dataset.role === 'offset') {
      book.offsetOverride = t.value === '' ? 'auto' : parseInt(t.value, 10);
      persistMeta(book);
    }
  });
  el.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'run') await runBook(book, { sample: false });
    else if (act === 'sample') await runBook(book, { sample: true });
    else if (act === 'stop') {
      book.stop = true;
      setStatus(book, 'Interruzione in corso…');
    } else if (act === 'zip') downloadBook(book, false);
    else if (act === 'single') downloadBook(book, true);
    else if (act === 'clear') {
      if (!confirm('Rimuovere il libro dall\'elenco e cancellare i risultati OCR salvati nel browser?')) return;
      await clearBook(book.id);
      books.splice(books.indexOf(book), 1);
      el.remove();
      $('#bulk').hidden = books.length === 0;
    }
  });
}

function persistMeta(book) {
  saveBookMeta(book.id, { meta: book.meta, elapsed: book.elapsed, offsetOverride: book.offsetOverride });
}

// ---------- esecuzione ----------

async function acquireWakeLock() {
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    }
  } catch {
    /* non critico */
  }
}

function releaseWakeLock() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && books.some((b) => b.running)) acquireWakeLock();
});

window.addEventListener('beforeunload', (e) => {
  if (books.some((b) => b.running)) {
    e.preventDefault();
    e.returnValue = '';
  }
});

async function runBook(book, { sample }) {
  if (book.running) return;
  const s = readSettings();
  const wanted = sample ? sampleIndexes(book.numPages, 6) : Array.from({ length: book.numPages }, (_, i) => i + 1);
  const todo = wanted.filter((n) => !isDone(book, n, s));
  if (!todo.length) {
    updateProgress(book, 'nulla da fare con queste impostazioni');
    if (sample) renderPreview(book, wanted);
    return;
  }
  book.running = true;
  book.stop = false;
  updateProgress(book);
  await acquireWakeLock();
  const cfg = ocrConfig({ lang: book.meta.lang, quality: s.quality, psm: s.psm });
  const t0 = Date.now();
  let processed = 0;
  log(`${book.file.name}: ${sample ? 'prova su' : 'elaboro'} ${todo.length} pagine (${book.meta.lang}, ${s.quality}, ${s.threads} motori).`);
  let failures = [];
  try {
    failures = await runPages({
      pdf: book.pdf,
      pages: todo,
      lang: book.meta.lang,
      quality: s.quality,
      psm: s.psm,
      threads: s.threads,
      useText: s.mode === 'auto',
      thumbs: sample,
      shouldStop: () => book.stop,
      onStatus: (t) => setStatus(book, t),
      onPage: async (pd, thumb) => {
        pd.cfg = pd.source === 'text' ? 'text' : cfg;
        book.pages.set(pd.n, pd);
        if (thumb) book.thumbs.set(pd.n, thumb);
        await savePage(book.id, pd.n, pd);
        processed++;
        const rate = (Date.now() - t0) / 1000 / processed;
        const eta = rate * (todo.length - processed);
        card(book).querySelector('[data-role=bar]').style.width = `${(doneCount(book) / book.numPages) * 100}%`;
        setStatus(book, `Elaborate ${doneCount(book)}/${book.numPages} pagine · circa ${fmtTime(eta)} al termine`);
      },
    });
  } catch (e) {
    log(`${book.file.name}: errore ${e?.message ?? e}`);
    setStatus(book, `Errore: ${e?.message ?? e}`, 'err');
  } finally {
    book.elapsed += (Date.now() - t0) / 1000;
    book.running = false;
    persistMeta(book);
    if (!books.some((b) => b.running)) releaseWakeLock();
  }
  const stopped = book.stop;
  updateProgress(book, stopped ? 'interrotto (i progressi sono salvati)' : '');
  if (failures.length) {
    log(`${book.file.name}: ${failures.length} pagine non riuscite: ${failures.slice(0, 10).map((f) => `${f.n} (${f.error})`).join('; ')}`);
    setStatus(book, `${doneCount(book)}/${book.numPages} pagine · ${failures.length} non riuscite, rilancia per riprovarle`, 'warn');
  }
  if (sample) renderPreview(book, wanted);
  log(`${book.file.name}: ${stopped ? 'fermato' : 'concluso'} (${processed} pagine in ${fmtTime((Date.now() - t0) / 1000)}).`);
}

async function runQueue() {
  if (queueRunning) return;
  queueRunning = true;
  $('#runAll').disabled = true;
  try {
    for (const b of books) {
      if (queueStop) break;
      await runBook(b, { sample: false });
    }
  } finally {
    queueRunning = false;
    queueStop = false;
    $('#runAll').disabled = false;
  }
}
let queueStop = false;

// ---------- anteprima ----------

function renderPreview(book, pageNumbers) {
  const box = card(book).querySelector('[data-role=preview]');
  const rows = pageNumbers.filter((n) => book.pages.has(n)).map((n) => {
    const p = book.pages.get(n);
    const text = p.paras.map((pa) => pa.lines.map((l) => l.t).join('\n')).join('\n\n');
    const th = book.thumbs.get(n);
    const q = p.source === 'ocr' ? `OCR · ${Math.round(p.lowRatio * 100)}% parole incerte` : 'testo già presente nel PDF';
    return `<div class="row"><div>${th ? `<img alt="Pagina ${n}" src="${th}">` : ''}</div><div><div class="cap">pdf ${n} · ${q}</div><pre>${esc(text) || '(nessun testo)'}</pre></div></div>`;
  });
  box.innerHTML = rows.length ? `<strong>Anteprima grezza (prima della pulizia): confronta il testo con l'immagine</strong>${rows.join('')}` : '';
}

// ---------- download ----------

function filesForBook(book, forceSingle) {
  const s = readSettings();
  const pagesArr = [...book.pages.values()];
  const built = buildBook(pagesArr, { ...s.clean, offset: book.offsetOverride });
  const meta = { ...book.meta, fileName: book.file.name };
  const split = forceSingle ? { mode: 'single', blockSize: s.split.blockSize } : s.split;
  const files = buildBookFiles(meta, built, book.numPages, book.outline, split, book.elapsed);
  if (!s.flagLowConf) for (const f of files) f.content = f.content.replace(/<!-- OCR dubbio:[^>]*-->\n/g, '');
  return { files, base: baseName(meta), missing: book.numPages - pagesArr.length };
}

function downloadBook(book, single) {
  const { files, base, missing } = filesForBook(book, single);
  if (single) {
    const main = files.find((f) => !f.path.startsWith('_'));
    download(main.path, main.content, 'text/markdown;charset=utf-8');
  } else {
    const zip = {};
    for (const f of files) zip[f.path] = strToU8(f.content);
    download(`${base}.zip`, zipSync(zip, { level: 6 }), 'application/zip');
  }
  if (missing) log(`${book.file.name}: scaricato con ${missing} pagine non ancora elaborate.`);
}

function downloadAll() {
  const zip = {};
  let n = 0;
  for (const b of books) {
    if (!b.pages.size) continue;
    const { files, base } = filesForBook(b, false);
    for (const f of files) zip[`${base}/${f.path}`] = strToU8(f.content);
    n++;
  }
  if (!n) return log('Nessun libro con pagine elaborate da scaricare.');
  download('libri-markdown.zip', zipSync(zip, { level: 6 }), 'application/zip');
}

// ---------- avvio ----------

function setup() {
  initThreads();
  const drop = $('#drop');
  const input = $('#files');
  $('#pick').addEventListener('click', () => input.click());
  input.addEventListener('change', async () => {
    for (const f of input.files) await addFile(f);
    input.value = '';
  });
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => (e.preventDefault(), drop.classList.add('over'))));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => (e.preventDefault(), drop.classList.remove('over'))));
  drop.addEventListener('drop', async (e) => {
    for (const f of e.dataTransfer.files) if (/\.pdf$/i.test(f.name) || f.type === 'application/pdf') await addFile(f);
  });
  $('#runAll').addEventListener('click', runQueue);
  $('#stopAll').addEventListener('click', () => {
    queueStop = true;
    books.forEach((b) => (b.stop = true));
  });
  $('#zipAll').addEventListener('click', downloadAll);
  // le opzioni di pulizia cambiano il suggerimento sull'offset automatico
  for (const id of ['#optHeaders', '#optHyphen']) $(id).addEventListener('change', () => books.forEach((b) => updateAutoOffset(b)));
}

setup();
