// Lettura PDF (pdf.js) e riconoscimento (Tesseract.js). Tutto locale al browser.
import * as pdfjs from 'pdfjs-dist';
import Tesseract from 'tesseract.js';
import { NUM_LINE } from './clean.js';

const PDFJS_WORKER = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs';
const TESSDATA_BEST = 'https://cdn.jsdelivr.net/gh/tesseract-ocr/tessdata_best@4.1.0';

pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;

const LOW_CONF = 60;

// ---------- Apertura PDF ----------

export async function openPdf(file) {
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
  let info = {};
  try {
    info = (await pdf.getMetadata()).info ?? {};
  } catch {
    /* metadati assenti */
  }
  const outline = await resolveOutline(pdf).catch(() => []);
  return { pdf, numPages: pdf.numPages, outline, pdfInfo: { title: info.Title ?? '', author: info.Author ?? '' } };
}

async function destToPageIndex(pdf, dest) {
  let d = dest;
  if (typeof d === 'string') d = await pdf.getDestination(d);
  if (!Array.isArray(d) || !d.length) return null;
  const ref = d[0];
  if (typeof ref === 'object' && ref !== null) return pdf.getPageIndex(ref);
  if (Number.isInteger(ref)) return ref;
  return null;
}

// Sceglie il livello di segnalibri più utile (primo livello con almeno 3 pagine distinte).
async function resolveOutline(pdf) {
  const raw = await pdf.getOutline();
  if (!raw?.length) return [];
  const level = async (items) => {
    const out = [];
    for (const it of items) {
      try {
        const pageIndex = await destToPageIndex(pdf, it.dest);
        if (pageIndex !== null) out.push({ title: String(it.title ?? '').trim(), pageIndex });
      } catch {
        /* voce non risolvibile */
      }
    }
    return out;
  };
  const l1 = await level(raw);
  if (new Set(l1.map((o) => o.pageIndex)).size >= 3) return l1;
  const children = raw.flatMap((it) => it.items ?? []);
  if (children.length) {
    const l2 = await level(children);
    if (new Set(l2.map((o) => o.pageIndex)).size >= 3) return l2;
  }
  return l1;
}

// ---------- Livello di testo già presente nel PDF ----------

function textLayerToPage(content, viewport, n) {
  const items = content.items.filter((i) => i.str && i.str.trim());
  if (!items.length) return null;
  const H = viewport.height;
  const rows = items
    .map((i) => ({ s: i.str, x: i.transform[4], y: H - i.transform[5], h: Math.abs(i.height) || Math.abs(i.transform[3]) || 10, w: i.width }))
    .sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  for (const r of rows) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - r.y) <= Math.max(2, last.h * 0.5)) {
      const gap = r.x - last.xEnd;
      last.t += (gap > last.h * 0.15 && !last.t.endsWith(' ') && !r.s.startsWith(' ') ? ' ' : '') + r.s;
      last.xEnd = Math.max(last.xEnd, r.x + r.w);
      last.h = Math.max(last.h, r.h);
    } else {
      lines.push({ t: r.s, y: r.y, h: r.h, xEnd: r.x + r.w });
    }
  }
  const hs = lines.map((l) => l.h).sort((a, b) => a - b);
  const medH = hs[Math.floor(hs.length / 2)] || 10;
  const paras = [];
  let cur = null;
  let prev = null;
  for (const l of lines) {
    const ln = { t: l.t.trim(), y0: l.y - l.h, y1: l.y, c: 100 };
    if (!cur || (prev && l.y - prev.y > medH * 1.9)) {
      cur = { lines: [] };
      paras.push(cur);
    }
    cur.lines.push(ln);
    prev = l;
  }
  return { n, width: viewport.width, height: H, source: 'text', lowRatio: 0, paras };
}

function textLooksValid(page) {
  const text = page.paras.flatMap((p) => p.lines.map((l) => l.t)).join(' ');
  if (text.length < 150) return false;
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  const bad = (text.match(/[�\u0000-\u0008]/g) ?? []).length;
  if (letters / text.length < 0.7 || bad / text.length > 0.01) return false;
  const tokens = text.split(/\s+/).filter((t) => /\p{L}/u.test(t));
  if (!tokens.length) return false;
  const ok = tokens.filter((t) => t.length <= 25 && /[aeiouyàèéìòùáíóúäöü]/i.test(t)).length;
  return ok / tokens.length > 0.8;
}

export async function extractTextPage(pdf, n) {
  const page = await pdf.getPage(n);
  try {
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const p = textLayerToPage(content, viewport, n);
    return p && textLooksValid(p) ? p : null;
  } finally {
    page.cleanup();
  }
}

/** Campiona alcune pagine per capire se il PDF ha già un livello di testo affidabile. */
export async function probeTextLayer(pdf, numPages, samples = 8) {
  const idx = new Set();
  for (let i = 0; i < Math.min(samples, numPages); i++) idx.add(Math.max(1, Math.round(((i + 0.5) / Math.min(samples, numPages)) * numPages)));
  let valid = 0;
  for (const n of idx) if (await extractTextPage(pdf, n).catch(() => null)) valid++;
  return { valid, sampled: idx.size };
}

// ---------- OCR ----------

export function sampleIndexes(numPages, count = 6) {
  if (numPages <= count) return Array.from({ length: numPages }, (_, i) => i + 1);
  const s = new Set();
  for (let i = 0; i < count; i++) s.add(Math.max(1, Math.min(numPages, Math.round(((i + 0.6) / count) * numPages))));
  return [...s].sort((a, b) => a - b);
}

function renderScale(viewport1) {
  const target = 2400; // px sul lato corto: circa 300 DPI per una pagina di libro
  const side = Math.min(viewport1.width, viewport1.height);
  let s = target / side;
  s = Math.min(Math.max(s, 1), 5);
  const longSide = Math.max(viewport1.width, viewport1.height) * s;
  if (longSide > 4200) s *= 4200 / longSide;
  return s;
}

const toBlob = (c) => new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('toBlob fallito'))), 'image/png'));

// Ritaglia una fascia orizzontale della pagina (frazioni dell'altezza).
async function cropStrip(canvas, from, to) {
  const sy = Math.floor(canvas.height * from);
  const sh = Math.max(1, Math.ceil(canvas.height * (to - from)));
  const c = document.createElement('canvas');
  c.width = canvas.width;
  c.height = sh;
  c.getContext('2d').drawImage(canvas, 0, sy, canvas.width, sh, 0, 0, canvas.width, sh);
  return { blob: await toBlob(c), offsetY: sy };
}

async function renderToBlob(pdf, n, canvas, thumbWidth) {
  const page = await pdf.getPage(n);
  try {
    const v1 = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: renderScale(v1) });
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: false });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    const blob = await toBlob(canvas);
    const strips = [await cropStrip(canvas, 0.88, 1), await cropStrip(canvas, 0, 0.12)];
    let thumb = null;
    if (thumbWidth) {
      const t = document.createElement('canvas');
      t.width = thumbWidth;
      t.height = Math.round((canvas.height / canvas.width) * thumbWidth);
      t.getContext('2d').drawImage(canvas, 0, 0, t.width, t.height);
      thumb = t.toDataURL('image/jpeg', 0.6);
    }
    return { blob, strips, width: canvas.width, height: canvas.height, thumb };
  } finally {
    page.cleanup();
  }
}

function blocksToPage(n, data, width, height) {
  const paras = [];
  let words = 0;
  let low = 0;
  for (const block of data.blocks ?? []) {
    for (const para of block.paragraphs ?? []) {
      const lines = [];
      for (const l of para.lines ?? []) {
        const t = (l.text ?? '').replace(/\s+/g, ' ').trim();
        if (!t) continue;
        for (const w of l.words ?? []) {
          if (!/\p{L}/u.test(w.text ?? '')) continue;
          words++;
          if (w.confidence < LOW_CONF) low++;
        }
        lines.push({ t, y0: l.bbox.y0, y1: l.bbox.y1, c: Math.round(l.confidence) });
      }
      if (lines.length) paras.push({ lines });
    }
  }
  return { n, width, height, source: 'ocr', lowRatio: words ? low / words : 0, words, paras };
}

export function ocrConfig({ lang, quality, psm }) {
  return `${lang}|${quality}|${psm}`;
}

function workerOptions(quality) {
  const o = {};
  if (quality === 'best') {
    o.langPath = TESSDATA_BEST;
    o.gzip = false;
  }
  return o;
}

/**
 * Esegue l'OCR sulle pagine indicate. Chiama onPage(pageData, thumb) per ogni pagina conclusa.
 * Se useText è true prova prima il livello di testo del PDF.
 */
export async function runPages({ pdf, pages, lang, quality, psm, threads, useText, thumbs, onPage, onStatus, shouldStop }) {
  const langs = lang.split('+');
  const canvas = document.createElement('canvas');
  let scheduler = null;
  let numScheduler = null; // motore dedicato ai numeri di pagina isolati (layout 'blocco singolo')
  let workers = 0;
  const failures = [];

  const ensureScheduler = async () => {
    if (scheduler) return;
    scheduler = Tesseract.createScheduler();
    for (let i = 0; i < threads; i++) {
      onStatus?.(`Avvio motore OCR ${i + 1}/${threads} (la prima volta scarica i dati linguistici)…`);
      const w = await Tesseract.createWorker(langs, 1, workerOptions(quality));
      await w.setParameters({ tessedit_pageseg_mode: String(psm), preserve_interword_spaces: '1', user_defined_dpi: '300' });
      scheduler.addWorker(w);
      workers++;
    }
    numScheduler = Tesseract.createScheduler();
    const nw = await Tesseract.createWorker(langs[0], 1, workerOptions(quality));
    await nw.setParameters({ tessedit_pageseg_mode: '6', user_defined_dpi: '300' });
    numScheduler.addWorker(nw);
  };

  // L'analisi automatica del layout scarta spesso i numeri di pagina isolati: li cerco nelle fasce
  // di testata e piè di pagina con un passaggio dedicato, solo se la pagina non ne ha già uno.
  const findPageNumbers = async (pd, strips) => {
    const H = pd.height;
    const hasNum = pd.paras.some((p) =>
      p.lines.some((l) => {
        const c = (l.y0 + l.y1) / 2 / H;
        return (c < 0.1 || c > 0.9) && NUM_LINE.test(l.t);
      }),
    );
    if (hasNum) return;
    for (const st of strips) {
      try {
        const res = await numScheduler.addJob('recognize', st.blob, {}, { blocks: true });
        for (const block of res.data.blocks ?? []) {
          for (const para of block.paragraphs ?? []) {
            for (const l of para.lines ?? []) {
              const t = (l.text ?? '').replace(/\s+/g, ' ').trim();
              if (!NUM_LINE.test(t) || l.confidence < 50) continue;
              pd.paras.push({ lines: [{ t, y0: l.bbox.y0 + st.offsetY, y1: l.bbox.y1 + st.offsetY, c: Math.round(l.confidence) }] });
              return;
            }
          }
        }
      } catch {
        /* i numeri di pagina sono un di più: se falliscono si prosegue */
      }
    }
  };

  const inflight = new Set();
  try {
    for (const n of pages) {
      if (shouldStop?.()) break;
      if (useText) {
        const tp = await extractTextPage(pdf, n).catch(() => null);
        if (tp) {
          await onPage(tp, null);
          continue;
        }
      }
      await ensureScheduler();
      while (inflight.size >= threads + 1) await Promise.race(inflight);
      if (shouldStop?.()) break;
      let r;
      try {
        r = await renderToBlob(pdf, n, canvas, thumbs ? 520 : 0);
      } catch (e) {
        failures.push({ n, error: String(e?.message ?? e) });
        continue;
      }
      const job = (async () => {
        try {
          const res = await scheduler.addJob('recognize', r.blob, {}, { blocks: true });
          const pd = blocksToPage(n, res.data, r.width, r.height);
          await findPageNumbers(pd, r.strips);
          await onPage(pd, r.thumb);
        } catch (e) {
          failures.push({ n, error: String(e?.message ?? e) });
        }
      })();
      inflight.add(job);
      job.finally(() => inflight.delete(job));
    }
    await Promise.all(inflight);
  } finally {
    if (scheduler) await scheduler.terminate().catch(() => {});
    if (numScheduler) await numScheduler.terminate().catch(() => {});
  }
  return failures;
}
