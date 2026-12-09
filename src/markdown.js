// Generazione dei file Markdown: funzioni pure.

export const OCR_ENGINE = 'tesseract.js 5.1.1 (LSTM)';

export function slug(s, max = 40) {
  const t = String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return t.slice(0, max).replace(/-+$/, '');
}

export function baseName(meta) {
  const author = slug(meta.author?.split(/[,;]/)[0]?.trim().split(/\s+/).pop() ?? '', 24) || 'Anon';
  const year = slug(meta.year, 4) || 'nd';
  const title = slug(meta.title, 48) || 'Senza-titolo';
  return `${author}_${year}_${title}`;
}

function pad(n, width) {
  return String(n).padStart(width, '0');
}

/**
 * Suddivide il libro in capitoli.
 * mode: 'outline' | 'blocks' | 'single'
 * outline: [{title, pageIndex}] con pageIndex 0-based
 * Ritorna [{index, title, from, to}] con from/to numeri di pagina PDF 1-based inclusi.
 */
export function splitChapters(numPages, outline, mode, blockSize = 25) {
  if (mode === 'single') return [{ index: 1, title: '', from: 1, to: numPages }];

  if (mode === 'outline' && outline?.length) {
    const starts = [];
    for (const o of outline) {
      const p = o.pageIndex + 1;
      if (p < 1 || p > numPages) continue;
      if (starts.length && starts[starts.length - 1].from === p) {
        // più voci sulla stessa pagina: le unisco nel titolo
        starts[starts.length - 1].title += ' / ' + o.title;
      } else if (!starts.length || p > starts[starts.length - 1].from) {
        starts.push({ title: o.title, from: p });
      }
    }
    if (starts.length >= 2) {
      const chapters = [];
      if (starts[0].from > 1) chapters.push({ title: 'Frontespizio e materiale iniziale', from: 1, to: starts[0].from - 1, front: true });
      starts.forEach((s, i) => {
        chapters.push({ title: s.title, from: s.from, to: i + 1 < starts.length ? starts[i + 1].from - 1 : numPages });
      });
      return chapters.map((c, i) => ({ ...c, index: i + 1 }));
    }
    // outline inutilizzabile: ripiego sui blocchi
  }

  const size = Math.max(1, blockSize | 0);
  const chapters = [];
  for (let from = 1; from <= numPages; from += size) {
    const to = Math.min(numPages, from + size - 1);
    chapters.push({ index: chapters.length + 1, title: `Pagine ${from}-${to}`, from, to });
  }
  return chapters;
}

const fold = (t) => String(t).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
function sameTitle(para, title) {
  const a = fold(para);
  const b = fold(title);
  if (!a || !b) return false;
  return a === b || (Math.min(a.length, b.length) >= 8 && (a.includes(b) || b.includes(a)));
}

const yamlStr = (v) => JSON.stringify(String(v ?? ''));

function frontMatter(meta, chapter, pagesInChapter, extra) {
  const printed = pagesInChapter.filter((p) => p.printed !== null).map((p) => p.printed);
  const lines = ['---'];
  lines.push(`title: ${yamlStr(meta.title)}`);
  lines.push(`author: ${yamlStr(meta.author)}`);
  lines.push(`year: ${yamlStr(meta.year)}`);
  lines.push(`language: ${yamlStr(meta.lang)}`);
  lines.push(`source_file: ${yamlStr(meta.fileName)}`);
  if (chapter) {
    lines.push(`chapter: ${chapter.index}`);
    if (chapter.title) lines.push(`chapter_title: ${yamlStr(chapter.title)}`);
  }
  lines.push(`pdf_pages: ${yamlStr(`${chapter.from}-${chapter.to}`)}`);
  if (printed.length) lines.push(`printed_pages: ${yamlStr(`${Math.min(...printed)}-${Math.max(...printed)}`)}`);
  lines.push(`ocr_engine: ${yamlStr(OCR_ENGINE)}`);
  lines.push(`transcribed: ${yamlStr(extra.date)}`);
  lines.push('---');
  return lines.join('\n');
}

export function pageMarker(p) {
  return `<!-- p. ${p.printed ?? '?'} (pdf ${p.n}) -->`;
}

/**
 * @param meta {title, author, year, lang, fileName}
 * @param chapter {index, title, from, to}
 * @param pages pagine pulite di buildBook (tutte)
 * @param opts {flagLowConf, lowThreshold, date, headingLevel, showTitle}
 */
export function renderChapter(meta, chapter, pages, opts = {}) {
  const { flagLowConf = true, lowThreshold = 0.15, date = new Date().toISOString().slice(0, 10), showTitle = true } = opts;
  let inRange = pages.filter((p) => p.n >= chapter.from && p.n <= chapter.to);
  // Se il primo paragrafo della prima pagina ripete il titolo già messo come intestazione, lo tolgo.
  if (showTitle && chapter.title && inRange.length && inRange[0].paras.length && sameTitle(inRange[0].paras[0], chapter.title)) {
    inRange = [{ ...inRange[0], paras: inRange[0].paras.slice(1) }, ...inRange.slice(1)];
  }
  const out = [frontMatter(meta, chapter, inRange, { date }), ''];
  if (showTitle && chapter.title) out.push(`# ${chapter.title}`, '');
  let missing = 0;
  const have = new Set(inRange.map((p) => p.n));
  for (let n = chapter.from; n <= chapter.to; n++) if (!have.has(n)) missing++;
  if (missing) out.push(`<!-- ATTENZIONE: ${missing} pagine di questo intervallo non sono state ancora elaborate -->`, '');
  for (const p of inRange) {
    out.push(pageMarker(p));
    if (flagLowConf && p.source === 'ocr' && p.lowRatio > lowThreshold) {
      out.push(`<!-- OCR dubbio: circa ${Math.round(p.lowRatio * 100)}% delle parole a bassa confidenza -->`);
    }
    if (!p.paras.length) out.push('<!-- pagina senza testo riconosciuto (bianca o solo immagini) -->');
    out.push('');
    for (const para of p.paras) out.push(para, '');
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

export function renderIndex(meta, chapters, files, pages) {
  const out = [`# ${meta.title || meta.fileName}`, ''];
  out.push(`- Autore: ${meta.author || 'n/d'}`, `- Anno: ${meta.year || 'n/d'}`, `- Lingua OCR: ${meta.lang}`, `- File sorgente: ${meta.fileName}`, '');
  out.push('| # | Capitolo | Pagine PDF | Pagine stampate | File |', '|---|---|---|---|---|');
  chapters.forEach((c, i) => {
    const ps = pages.filter((p) => p.n >= c.from && p.n <= c.to && p.printed !== null).map((p) => p.printed);
    const pr = ps.length ? `${Math.min(...ps)}-${Math.max(...ps)}` : '-';
    out.push(`| ${c.index} | ${(c.title || '').replace(/\|/g, '/')} | ${c.from}-${c.to} | ${pr} | ${files[i]} |`);
  });
  return out.join('\n') + '\n';
}

export function renderReport(meta, built, numPages, elapsedSec) {
  const done = built.pages;
  const ocr = done.filter((p) => p.source === 'ocr').length;
  const txt = done.filter((p) => p.source === 'text').length;
  const empty = done.filter((p) => !p.paras.length).map((p) => p.n);
  const dubious = done.filter((p) => p.source === 'ocr' && p.lowRatio > 0.15).sort((a, b) => b.lowRatio - a.lowRatio);
  const out = [`# Report di trascrizione - ${meta.title || meta.fileName}`, ''];
  out.push(`- Pagine totali nel PDF: ${numPages}`);
  out.push(`- Pagine elaborate: ${done.length} (OCR: ${ocr}, testo già presente nel PDF: ${txt})`);
  if (elapsedSec) out.push(`- Tempo di elaborazione registrato: ${Math.round(elapsedSec / 60)} min`);
  out.push(
    built.offset === null
      ? '- Numerazione stampata: non rilevata in modo affidabile (nei file compare "p. ?" con il numero di pagina PDF)'
      : `- Numerazione stampata: pagina stampata = pagina PDF ${built.offset >= 0 ? '+' : '-'} ${Math.abs(built.offset)} (rilevata su ${built.offsetInfo.count}/${built.offsetInfo.total} pagine con numero)`,
  );
  if (built.runningKeys.length) out.push(`- Testate/piè di pagina rimossi (esempi): ${built.runningKeys.slice(0, 6).map((k) => `"${k}"`).join(', ')}`);
  out.push('', '## Pagine da ricontrollare (OCR dubbio)', '');
  if (!dubious.length) out.push('Nessuna pagina sopra la soglia del 15% di parole incerte.');
  else for (const p of dubious.slice(0, 80)) out.push(`- pdf ${p.n}${p.printed ? ` (p. ${p.printed})` : ''}: ${Math.round(p.lowRatio * 100)}% parole incerte`);
  out.push('', '## Pagine senza testo', '');
  out.push(empty.length ? empty.map((n) => `pdf ${n}`).join(', ') : 'Nessuna.');
  return out.join('\n') + '\n';
}

/** Costruisce tutti i file di un libro. Ritorna [{path, content}] relativi alla cartella del libro. */
export function buildBookFiles(meta, built, numPages, outline, split, elapsedSec = 0) {
  const chapters = splitChapters(numPages, outline, split.mode, split.blockSize);
  const base = baseName(meta);
  const files = [];
  const width = String(chapters.length).length < 2 ? 2 : String(chapters.length).length;
  const names = chapters.map((c) => {
    if (chapters.length === 1) return `${base}.md`;
    const tail = c.title && split.mode === 'outline' ? `_${slug(c.title, 36)}` : '';
    return `${base}__cap${pad(c.index, width)}${tail}.md`;
  });
  chapters.forEach((c, i) => {
    files.push({ path: names[i], content: renderChapter(meta, c, built.pages, { showTitle: chapters.length > 1 || !!c.title }) });
  });
  files.push({ path: `_INDICE_${base}.md`, content: renderIndex(meta, chapters, names, built.pages) });
  files.push({ path: `_REPORT_${base}.md`, content: renderReport(meta, built, numPages, elapsedSec) });
  return files;
}
