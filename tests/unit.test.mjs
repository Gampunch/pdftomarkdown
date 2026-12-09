// Esegui con: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBook, normalizeText } from '../src/clean.js';
import { splitChapters, buildBookFiles, baseName, slug } from '../src/markdown.js';

const H = 1000;
const line = (t, y) => ({ t, y0: y, y1: y + 20, c: 90 });
const para = (...ls) => ({ lines: ls });

function makePages(count, { offset = -2, withHeader = true } = {}) {
  const pages = [];
  for (let n = 1; n <= count; n++) {
    const paras = [];
    if (withHeader) paras.push(para(line(n % 2 ? 'THE ART OF WAR' : 'Sun Tzu', 20)));
    paras.push(para(line(`Primo paragrafo della pagina ${n} con un termine spez-`, 200), line('zato e poi continua il discorso.', 230)));
    paras.push(para(line('Secondo paragrafo breve.', 400)));
    if (withHeader && n + offset >= 1) paras.push(para(line(String(n + offset), 960)));
    pages.push({ n, width: 700, height: H, source: 'ocr', lowRatio: 0.02, paras });
  }
  return pages;
}

test('normalizeText: legature, spazi, caratteri invisibili', () => {
  assert.equal(normalizeText('ﬁnal  test​'), 'final test');
});

test('rimuove testate e numeri di pagina, dehyphenation, offset', () => {
  const b = buildBook(makePages(12));
  assert.equal(b.offset, -2);
  const p5 = b.pages.find((p) => p.n === 5);
  assert.equal(p5.printed, 3);
  assert.deepEqual(p5.paras, ['Primo paragrafo della pagina 5 con un termine spezzato e poi continua il discorso.', 'Secondo paragrafo breve.']);
  assert.ok(b.runningKeys.some((k) => k.includes('art of war')));
  // le prime due pagine precedono la numerazione stampata
  assert.equal(b.pages[0].printed, null);
  assert.equal(b.pages[1].printed, null);
});

test('senza rimozione testate il testo resta', () => {
  const b = buildBook(makePages(6), { removeHeaders: false });
  assert.ok(b.pages[2].paras.some((p) => p.includes('THE ART OF WAR')));
});

test('offset manuale ha priorità su quello automatico', () => {
  const b = buildBook(makePages(8), { offset: 10 });
  assert.equal(b.pages.find((p) => p.n === 1).printed, 11);
});

test('titolo di capitolo isolato in alto non viene scambiato per testata', () => {
  const pages = makePages(30, { withHeader: false });
  for (const n of [1, 10, 20]) pages[n - 1].paras.unshift(para(line(`Chapter ${n}`, 30)));
  const b = buildBook(pages);
  assert.ok(b.pages[9].paras[0].startsWith('Chapter 10'));
});

test('sillabazione a cavallo di pagina', () => {
  const pages = [
    { n: 1, width: 700, height: H, source: 'ocr', paras: [para(line('Fine della prima pagina con una paro-', 500))] },
    { n: 2, width: 700, height: H, source: 'ocr', paras: [para(line('la spezzata. Resto del testo.', 100))] },
    { n: 3, width: 700, height: H, source: 'ocr', paras: [para(line('Altro.', 100))] },
  ];
  const b = buildBook(pages);
  assert.equal(b.pages[0].paras[0], 'Fine della prima pagina con una parola');
  assert.equal(b.pages[1].paras[0], 'spezzata. Resto del testo.');
});

test('splitChapters: outline, unione stesso numero di pagina, frontespizio', () => {
  const ch = splitChapters(100, [{ title: 'A', pageIndex: 4 }, { title: 'B', pageIndex: 4 }, { title: 'C', pageIndex: 50 }], 'outline');
  assert.deepEqual(ch.map((c) => [c.from, c.to]), [[1, 4], [5, 50], [51, 100]]);
  assert.equal(ch[1].title, 'A / B');
});

test('splitChapters: outline inutilizzabile -> blocchi; single', () => {
  assert.equal(splitChapters(60, [{ title: 'Solo', pageIndex: 0 }], 'outline', 25).length, 3);
  assert.equal(splitChapters(60, [], 'single').length, 1);
});

test('buildBookFiles: nomi, front matter, marcatori, indice, report', () => {
  const built = buildBook(makePages(12));
  const meta = { title: "The Art of War", author: 'Sun Tzu', year: '1910', lang: 'eng', fileName: 'art.pdf' };
  const files = buildBookFiles(meta, built, 12, [{ title: 'Laying Plans', pageIndex: 2 }, { title: 'Waging War', pageIndex: 7 }], { mode: 'outline', blockSize: 25 });
  const names = files.map((f) => f.path);
  assert.ok(names.includes('Tzu_1910_The-Art-of-War__cap02_Laying-Plans.md'), names.join());
  const cap = files.find((f) => f.path.includes('cap02')).content;
  assert.match(cap, /^---\ntitle: "The Art of War"/);
  assert.match(cap, /pdf_pages: "3-7"/);
  assert.match(cap, /printed_pages: "1-5"/);
  assert.match(cap, /<!-- p\. 1 \(pdf 3\) -->/);
  assert.ok(names.some((n) => n.startsWith('_INDICE_')) && names.some((n) => n.startsWith('_REPORT_')));
});

test('nomi file sicuri', () => {
  assert.equal(slug('Città & Società: «prova»!'), 'Citta-Societa-prova');
  assert.equal(baseName({ author: 'Smith, John', year: '2001', title: 'A/B' }), 'Smith_2001_A-B');
});

test('paragrafi spezzati a metà frase vengono uniti, quelli completi no', () => {
  const pages = [1, 2, 3].map((n) => ({
    n, width: 700, height: H, source: 'ocr',
    paras: [para(line('Una frase che si interrompe qui', 300)), para(line('e poi continua dopo la rottura.', 400)), para(line('Nuovo paragrafo completo.', 500))],
  }));
  const b = buildBook(pages);
  assert.deepEqual(b.pages[0].paras, ['Una frase che si interrompe qui e poi continua dopo la rottura.', 'Nuovo paragrafo completo.']);
  const raw = buildBook(pages, { mergeBroken: false });
  assert.equal(raw.pages[0].paras.length, 3);
});

test('il titolo ripetuto nella prima pagina del capitolo non viene duplicato', () => {
  const pages = [3, 4, 5].map((n) => ({ n, width: 700, height: H, source: 'ocr', paras: [para(line(n === 3 ? 'Chapter One: The Departure' : 'Testo normale della pagina.', 300))] }));
  const built = buildBook(pages, { removeHeaders: false });
  const meta = { title: 'T', author: 'A', year: '1900', lang: 'eng', fileName: 'x.pdf' };
  const files = buildBookFiles(meta, built, 5, [{ title: 'Chapter One: The Departure', pageIndex: 2 }, { title: 'Due', pageIndex: 4 }], { mode: 'outline', blockSize: 25 });
  const cap = files.find((f) => f.path.includes('cap02')).content;
  assert.equal(cap.split('Chapter One: The Departure').length - 1, 2); // chiave YAML + intestazione, non anche il paragrafo
});

test('sillabazione: parola spezzata tra paragrafi si ricompone; i composti tengono il trattino', () => {
  const mk = (a, b) => [1, 2, 3].map((n) => ({ n, width: 700, height: H, source: 'ocr', paras: [para(line(a, 300)), para(line(b, 400))] }));
  assert.equal(buildBook(mk('He explained that the experim-', 'ent required patience.')).pages[0].paras[0], 'He explained that the experiment required patience.');
  assert.equal(buildBook(mk('There were forty-', 'seven barrels in the hold.')).pages[0].paras[0], 'There were forty-seven barrels in the hold.');
  assert.equal(buildBook(mk('She was a self-', 'taught pianist.')).pages[0].paras[0], 'She was a self-taught pianist.');
});
