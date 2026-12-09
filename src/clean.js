// Pulizia del testo OCR: funzioni pure, nessuna dipendenza dal browser.
//
// Formato di una pagina in ingresso:
// { n: 12,                    // numero di pagina PDF (1-based)
//   width, height,            // dimensioni nello stesso sistema di coordinate dei bbox
//   source: 'ocr' | 'text',
//   lowRatio: 0.04,           // quota di parole a bassa confidenza (solo OCR)
//   paras: [ { lines: [ { t: 'testo', y0, y1, c } ] } ] }

const LIGATURES = { 'ﬀ': 'ff', 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'ft', 'ﬆ': 'st' };

export function normalizeText(s) {
  return String(s ?? '')
    .normalize('NFC')
    .replace(/[ﬀ-ﬆ]/g, (c) => LIGATURES[c] ?? c)
    .replace(/[​‌‍﻿]/g, '')
    .replace(/[   ]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

export const NUM_LINE = /^[\s\-–—•·|.[\]()]*(\d{1,4})[\s\-–—•·|.[\]()]*$/;
const ROMAN_LINE = /^[\s\-–—•·|.[\]()]*[ivxlc]{1,7}[\s\-–—•·|.[\]()]*$/;
const TOP_ZONE = 0.1;
const BOTTOM_ZONE = 0.9;

export function lineKey(t) {
  return t.toLowerCase().replace(/\d+/g, '#').replace(/[^\p{L}#]+/gu, ' ').trim();
}

function zoneOf(line, height) {
  if (!height) return null;
  const c = (line.y0 + line.y1) / 2 / height;
  if (c < TOP_ZONE) return 'top';
  if (c > BOTTOM_ZONE) return 'bottom';
  return null;
}

// Trova le chiavi (testata/piè di pagina) che si ripetono su pagine vicine.
function findRunningKeys(pages) {
  const occ = new Map(); // "zona|chiave" -> Set(n pagina)
  for (const pg of pages) {
    for (const para of pg.paras) {
      for (const ln of para.lines) {
        const z = zoneOf(ln, pg.height);
        if (!z) continue;
        const k = lineKey(normalizeText(ln.t));
        if (!k || k === '#' || k.length < 3) continue;
        const id = `${z}|${k}`;
        if (!occ.has(id)) occ.set(id, new Set());
        occ.get(id).add(pg.n);
      }
    }
  }
  const running = new Set();
  const total = pages.length;
  for (const [id, set] of occ) {
    if (set.size < 3) continue;
    const ns = [...set];
    const near = ns.filter((n) => set.has(n - 1) || set.has(n + 1) || set.has(n - 2) || set.has(n + 2)).length;
    // Testata che corre su pagine vicine, oppure ripetuta su una buona parte del libro.
    if (near / ns.length >= 0.6 || set.size >= Math.max(4, total * 0.2)) running.add(id);
  }
  return running;
}

function mode(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best = null;
  let bestCount = 0;
  for (const [v, c] of counts) {
    if (c > bestCount) {
      best = v;
      bestCount = c;
    }
  }
  return { value: best, count: bestCount };
}

const HYPHEN_END = /[\p{L}]-$/u;
// Composti che di norma conservano il trattino anche a fine riga (inglese): non lo tolgo.
const KEEP_HYPHEN = /(?:^|[\s(“"'])(?:self|well|ill|half|ex|all|non|anti|semi|quasi|cross|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)-$/iu;

// prev finisce con "lettera-" e next inizia in minuscolo: li ricompone in una sola parola.
function glueHyphen(prev, next) {
  return KEEP_HYPHEN.test(prev) ? prev + next : prev.slice(0, -1) + next;
}
const SENTENCE_END = /[.!?…:;"”’)»\]]$/u;

// Unisce i paragrafi che l'OCR ha spezzato a metà frase (il precedente non finisce con punteggiatura
// e il successivo inizia in minuscolo).
function mergeBroken(paras, dehyphenate) {
  const out = [];
  for (const p of paras) {
    const prev = out[out.length - 1];
    if (prev !== undefined && !SENTENCE_END.test(prev) && /^\p{Ll}/u.test(p)) {
      out[out.length - 1] = dehyphenate && HYPHEN_END.test(prev) ? glueHyphen(prev, p) : `${prev} ${p}`;
    } else out.push(p);
  }
  return out;
}
const SOFT_HYPHEN_END = /­$/;

function joinLines(lines, dehyphenate) {
  let out = '';
  for (const raw of lines) {
    const t = raw;
    if (!t) continue;
    if (!out) {
      out = t;
      continue;
    }
    if (dehyphenate && SOFT_HYPHEN_END.test(out)) {
      out = out.slice(0, -1) + t;
    } else if (dehyphenate && HYPHEN_END.test(out) && /^\p{Ll}/u.test(t)) {
      out = glueHyphen(out, t);
    } else {
      out += ' ' + t;
    }
  }
  return out.replace(/­/g, '');
}

/**
 * @param {Array} pages pagine grezze (vedi sopra), anche non contigue
 * @param {{removeHeaders?:boolean, dehyphenate?:boolean, offset?:('auto'|number|null)}} opts
 */
export function buildBook(pages, opts = {}) {
  const { removeHeaders = true, dehyphenate = true, mergeBroken: doMerge = true, offset = 'auto' } = opts;
  const sorted = [...pages].sort((a, b) => a.n - b.n);
  const running = removeHeaders && sorted.length >= 3 ? findRunningKeys(sorted) : new Set();

  const detected = []; // [{n, num}]
  const cleaned = sorted.map((pg) => {
    let printedNum = null;
    const paras = [];
    for (const para of pg.paras) {
      const kept = [];
      for (const ln of para.lines) {
        const t = normalizeText(ln.t);
        if (!t) continue;
        const z = zoneOf(ln, pg.height);
        if (removeHeaders && z) {
          const m = t.match(NUM_LINE);
          if (m) {
            if (printedNum === null) printedNum = parseInt(m[1], 10);
            continue;
          }
          if (ROMAN_LINE.test(t)) continue;
          if (running.has(`${z}|${lineKey(t)}`)) {
            if (printedNum === null) {
              const mm = t.match(/^(\d{1,4})\s+\S/) || t.match(/\S\s+(\d{1,4})$/);
              if (mm) printedNum = parseInt(mm[1], 10);
            }
            continue;
          }
        }
        kept.push(t);
      }
      const text = joinLines(kept, dehyphenate);
      if (text) paras.push(text);
    }
    if (printedNum !== null) detected.push({ n: pg.n, num: printedNum });
    return { n: pg.n, source: pg.source, lowRatio: pg.lowRatio ?? 0, paras: doMerge ? mergeBroken(paras, dehyphenate) : paras };
  });

  // Offset tra numero di pagina PDF e numero stampato.
  let autoOffset = null;
  let offsetInfo = { count: 0, total: detected.length };
  if (detected.length >= 3) {
    const m = mode(detected.map((d) => d.num - d.n));
    if (m.count >= 3 && m.count >= detected.length * 0.5) {
      autoOffset = m.value;
      offsetInfo = { count: m.count, total: detected.length };
    }
  }
  const finalOffset = offset === 'auto' ? autoOffset : offset;

  // Sillabazione a cavallo di pagina: "…para-" + "grafo …" sulla pagina dopo.
  if (dehyphenate) {
    for (let i = 0; i < cleaned.length - 1; i++) {
      const cur = cleaned[i];
      const next = cleaned[i + 1];
      if (next.n !== cur.n + 1 || !cur.paras.length || !next.paras.length) continue;
      const last = cur.paras[cur.paras.length - 1];
      const first = next.paras[0];
      if (HYPHEN_END.test(last) && /^\p{Ll}/u.test(first)) {
        const m = first.match(/^(\S+)\s*(.*)$/su);
        cur.paras[cur.paras.length - 1] = glueHyphen(last, m[1]);
        if (m[2]) next.paras[0] = m[2];
        else next.paras.shift();
      }
    }
  }

  const outPages = cleaned.map((p) => {
    const printed = finalOffset === null || finalOffset === undefined ? null : p.n + finalOffset;
    return { ...p, printed: printed !== null && printed >= 1 ? printed : null };
  });

  return {
    pages: outPages,
    offset: finalOffset ?? null,
    autoOffset,
    offsetInfo,
    runningKeys: [...running].map((k) => k.split('|')[1]),
  };
}
