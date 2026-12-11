import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { annotation, buildPanel, businessDaysBefore, checkEmi, checkEmiAgainstCer, classifyTicker, emiCerRange, computeDates, marketClosedToday, parseBcra, pickPrice, updateData } from '../scripts/lib.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// Los tests de updateData usan una foto fija de data.json (test/fixtures/data.json, del 09/10/2026): con el data.json vivo
// se rompían solos cuando el script retiraba un instrumento vencido (S16O6, S30O6). El data.json vivo se controla
// aparte (forma en data.test.mjs, regla de emi más abajo).
const FIXTURE = join(ROOT, 'test/fixtures/data.json');
const prev = JSON.parse(readFileSync(FIXTURE, 'utf8'));
const live = JSON.parse(readFileSync(join(ROOT, 'data.json'), 'utf8'));
const hol = JSON.parse(readFileSync(join(ROOT, 'config/holidays.json'), 'utf8'));
const holSet = new Set(hol.dates);

const CER = [
  { fecha: '2026-10-16', valor: 855 },
  { fecha: '2026-10-15', valor: 854.45861540882 },
];
const BADLAR = [{ fecha: '2026-10-01', valor: 23.1875 }];

// Filas con la forma real de data912 para cada instrumento, más relleno para pasar el chequeo de tamaño.
function rows(data, f = (ins, old) => ({ c: old.p * 1.001, pct_change: 0.1 })) {
  const out = [];
  for (const ins of data.instruments) {
    out.push({ symbol: ins.t, px_bid: 0, px_ask: 0, ...f(ins, data.prices[ins.t]) });
  }
  for (let i = 0; i < 120; i++) out.push({ symbol: `ZZ${i}`, c: 100, px_bid: 99, px_ask: 101, pct_change: 0 });
  return out;
}
const panelOf = (r) => buildPanel(r, []);
const FRI_CLOSE = new Date('2026-10-02T21:30:00Z'); // viernes 18:30 en Buenos Aires

test('fechas: viernes después del cierre', () => {
  assert.deepEqual(computeDates(FRI_CLOSE, holSet), { generated: '2026-10-02', asOf: '2026-10-02', settle: '2026-10-05' });
});
test('fechas: lunes antes del cierre usa el viernes', () => {
  const d = computeDates(new Date('2026-10-05T17:00:00Z'), holSet);
  assert.equal(d.asOf, '2026-10-02');
  assert.equal(d.settle, '2026-10-05');
});
test('fechas: el feriado del 12/10 se saltea en settle', () => {
  const d = computeDates(new Date('2026-10-09T21:30:00Z'), holSet);
  assert.equal(d.asOf, '2026-10-09');
  assert.equal(d.settle, '2026-10-13');
});
test('fechas: corrida en feriado no cuenta como cierre', () => {
  const d = computeDates(new Date('2026-10-12T21:30:00Z'), holSet);
  assert.equal(d.asOf, '2026-10-09');
  assert.equal(d.settle, '2026-10-13');
});

test('fechas: corrida demorada pasada la medianoche cuenta como el cierre del día anterior', () => {
  const now = new Date('2026-11-10T03:27:00Z'); // martes 00:27 en Buenos Aires (cierre del lunes 09/11)
  assert.equal(marketClosedToday(now, holSet), true);
  assert.deepEqual(computeDates(now, holSet), { generated: '2026-11-10', asOf: '2026-11-09', settle: '2026-11-10' });
});
test('fechas: corrida demorada hasta media mañana (06:26) sigue siendo el cierre de ayer', () => {
  const now = new Date('2026-12-10T09:26:00Z'); // jueves 06:26 en Buenos Aires (cierre del miércoles 09/12)
  assert.equal(marketClosedToday(now, holSet), true);
  assert.equal(computeDates(now, holSet).asOf, '2026-12-09');
  assert.equal(marketClosedToday(new Date('2026-12-10T13:00:00Z'), holSet), false); // 10:00, ya abre el mercado
});
test('fechas: de madrugada tras un día no hábil no hay cierre', () => {
  assert.equal(marketClosedToday(new Date('2026-10-11T03:30:00Z'), holSet), false); // domingo 00:30
  assert.equal(marketClosedToday(new Date('2026-10-13T03:30:00Z'), holSet), false); // martes 00:30, lunes 12/10 feriado
  assert.equal(marketClosedToday(new Date('2026-10-05T10:00:00Z'), holSet), false); // lunes 07:00, ya es otro día
});

test('pickPrice', () => {
  assert.equal(pickPrice({ c: 5.5, px_bid: 1, px_ask: 2 }), 5.5);
  assert.equal(pickPrice({ c: 0, px_bid: 100, px_ask: 102 }), 101);
  assert.equal(pickPrice({ c: 0, px_bid: 100, px_ask: 0 }), 100);
  assert.equal(pickPrice({ c: 0, px_bid: 0, px_ask: 0 }), null);
  assert.equal(pickPrice(undefined), null);
});

test('classifyTicker: patrones del alcance y exclusiones', () => {
  const k = (s) => classifyTicker(s)?.kind ?? null;
  assert.equal(k('S29E7'), 'LECAP');
  assert.equal(k('T30J7'), 'BONCAP');
  assert.equal(k('X29E7'), 'LECER');
  assert.equal(k('TZXS7'), 'CER cero cupón');
  assert.equal(k('TZX27'), 'CER cero cupón');
  assert.equal(k('TMF27'), 'TAMAR');
  assert.equal(k('TTD26'), 'Dual');
  for (const s of ['AE38', 'AL30D', 'S29E7D', 'TXMJ8', 'TMVE8', 'GD30C']) assert.equal(k(s), null, s);
});

test('buildPanel rechaza paneles chicos o que no son arrays', () => {
  assert.throws(() => buildPanel([{ symbol: 'A' }], []), /chico/);
  assert.throws(() => buildPanel({}, []), /array/);
});

test('parseBcra ordena y valida', () => {
  const r = parseBcra({ results: [{ detalle: [{ fecha: '2026-10-13', valor: 1 }, { fecha: '2026-10-15', valor: 3 }] }] });
  assert.equal(r[0].fecha, '2026-10-15');
  assert.throws(() => parseBcra({ results: [] }), /sin detalle/);
  assert.throws(() => parseBcra({ results: [{ detalle: [{ fecha: 'x', valor: 1 }] }] }), /inválidos/);
});

test('updateData: actualización normal', () => {
  const { next, changed, report } = updateData(prev, { panel: panelOf(rows(prev)), cer: CER, badlar: BADLAR }, FRI_CLOSE, hol);
  assert.equal(changed, true);
  assert.equal(report.priceUpdates, prev.instruments.length);
  assert.equal(next.asOf, '2026-10-02');
  assert.equal(next.settle, '2026-10-05');
  assert.equal(next.cer.refDate, '2026-10-16');
  assert.equal(next.cer.dailyRate, Math.round((855 / 854.45861540882 - 1) * 1e8) / 1e8);
  assert.deepEqual(next.feriados, hol.dates.filter((d) => d >= '2026-09-02'), 'publica los feriados desde 30 días antes de asOf');
  assert.equal(next.badlar.tna, 23.1875);
  assert.equal(next.assumptions.reinvTna, 23.1875);
  assert.deepEqual(Object.keys(next), Object.keys(prev), 'conserva el orden de claves');
  assert.equal(next.prices.S30O6.p, prev.prices.S30O6.p * 1.001);
  assert.deepEqual(prev, JSON.parse(readFileSync(FIXTURE, 'utf8')), 'no muta la entrada');
});

test('updateData: retira vencidos (vto <= settle)', () => {
  const now = new Date('2026-10-16T21:30:00Z'); // settle 2026-10-19
  const { next, report } = updateData(prev, { panel: panelOf(rows(prev)), cer: CER, badlar: BADLAR }, now, hol);
  assert.ok(report.retired.includes('S16O6'));
  assert.ok(!next.instruments.some((i) => i.t === 'S16O6'));
  assert.equal(next.prices.S16O6, undefined);
});

test('updateData: salto mayor a 15% conserva el precio anterior', () => {
  const r = rows(prev, (ins, old) => (ins.t === 'S30O6' ? { c: old.p * 1.5, pct_change: 50 } : { c: old.p * 1.001, pct_change: 0.1 }));
  const { next, report } = updateData(prev, { panel: panelOf(r), cer: CER, badlar: BADLAR }, FRI_CLOSE, hol);
  assert.equal(next.prices.S30O6.p, prev.prices.S30O6.p);
  assert.ok(report.warnings.some((w) => w.startsWith('S30O6')));
  assert.ok(report.review.some((w) => w.startsWith('S30O6')), 'un precio conservado queda para revisión');
});

test('updateData: precios iguales a los publicados no generan cambios', () => {
  const r = rows(prev, (ins, old) => ({ c: old.p, pct_change: old.chg }));
  const { next, changed } = updateData(prev, { panel: panelOf(r), cer: CER, badlar: BADLAR }, FRI_CLOSE, hol);
  assert.equal(changed, false);
  assert.deepEqual(next, prev);
});

test('updateData: detecta tickers nuevos y los deja para revisión', () => {
  const r = rows(prev);
  r.push({ symbol: 'S27F7', c: 101, px_bid: 100, px_ask: 102, pct_change: 0.2 });
  r.push({ symbol: 'S27F7D', c: 0.9, px_bid: 0, px_ask: 0, pct_change: 0 });
  const { next, report } = updateData(prev, { panel: panelOf(r), cer: CER, badlar: BADLAR }, FRI_CLOSE, hol);
  assert.deepEqual(report.newTickers.map((n) => n.t), ['S27F7']);
  assert.ok(report.review.some((m) => m.includes('S27F7')));
  assert.ok(!next.instruments.some((i) => i.t === 'S27F7'), 'no lo agrega solo');
});

test('updateData: panel incompleto aborta', () => {
  const half = rows(prev).filter((r, i) => i % 2 === 0 || r.symbol.startsWith('ZZ'));
  assert.throws(() => updateData(prev, { panel: panelOf(half), cer: CER, badlar: BADLAR }, FRI_CLOSE, hol), /panel incompleto/);
});

test('updateData: BCRA caído conserva CER y BADLAR y avisa', () => {
  const { next, report } = updateData(prev, { panel: panelOf(rows(prev)), cer: null, badlar: null }, FRI_CLOSE, hol);
  assert.deepEqual(next.cer, prev.cer);
  assert.deepEqual(next.badlar, prev.badlar);
  assert.ok(report.warnings.some((w) => w.includes('CER')));
});

test('script de punta a punta con fixtures (dry-run)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'curva-'));
  const liveBefore = readFileSync(join(ROOT, 'data.json'), 'utf8');
  const bcra = (id, detalle) => ({ status: 200, metadata: { resultset: { count: 1, offset: 0, limit: 3 } }, results: [{ idVariable: id, detalle }] });
  writeFileSync(join(dir, 'notes.json'), JSON.stringify(rows(prev)));
  writeFileSync(join(dir, 'bonds.json'), JSON.stringify([]));
  writeFileSync(join(dir, 'cer.json'), JSON.stringify(bcra(30, CER)));
  writeFileSync(join(dir, 'badlar.json'), JSON.stringify(bcra(7, BADLAR)));
  const run = (extra, now) => spawnSync('node', [join(ROOT, 'scripts/update.mjs'), ...extra], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, FIXTURE_DIR: dir, NOW: now },
  });
  const ok = run(['--dry-run'], FRI_CLOSE.toISOString());
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /datos actualizados/);
  const early = run(['--dry-run'], '2026-10-05T17:00:00Z');
  assert.equal(early.status, 0, early.stderr);
  assert.match(early.stdout, /Fuera de ventana/);
  assert.equal(readFileSync(join(ROOT, 'data.json'), 'utf8'), liveBefore, 'dry-run no escribe');
});

test('businessDaysBefore: salta fines de semana y feriados', () => {
  assert.equal(businessDaysBefore('2025-12-15', 10, holSet), '2025-11-28'); // feriado 08/12
  assert.equal(businessDaysBefore('2025-11-28', 10, holSet), '2025-11-12'); // feriados 21/11 y 24/11
  assert.equal(businessDaysBefore('2026-03-31', 10, holSet), '2026-03-13'); // feriados 23/03 y 24/03
  assert.equal(businessDaysBefore('2026-06-30', 10, holSet), '2026-06-16');
  assert.equal(businessDaysBefore('2026-08-14', 10, holSet), '2026-07-31');
});

test('checkEmi: acepta fechas correctas y detecta las que no siguen la regla', () => {
  const ok = [
    { t: 'A', fam: 'cer', emi: 659.67889566652, emiIssue: '2025-12-15', emiCerDate: '2025-11-28' },
    { t: 'B', fam: 'cer', emi: 659.67889566652, emiIssue: '2025-12-15', emiCerDate: '2025-11-28' },
  ];
  assert.deepEqual(checkEmi(ok, holSet), { review: [], warnings: [] });
  const viejo = [{ t: 'C', fam: 'cer', emi: 661.18, emiIssue: '2025-12-15', emiCerDate: '2025-12-01' }]; // 14 días corridos
  assert.match(checkEmi(viejo, holSet).review[0], /^C: emiCerDate 2025-12-01 no coincide.*esperado 2025-11-28/);
  const distinto = [ok[0], { ...ok[1], t: 'D', emi: 700 }];
  assert.match(checkEmi(distinto, holSet).review[0], /D y A usan el CER del 2025-11-28 con valores distintos/);
  const sinFechas = [{ t: 'E', fam: 'cer', emi: 480.1526 }, { t: 'F', fam: 'cer', emi: null }, { t: 'G', fam: 'fixed' }];
  const r = checkEmi(sinFechas, holSet);
  assert.equal(r.review.length, 0);
  assert.equal(r.warnings.length, 1);
});

test('data.json: los CER de emisión cargados siguen la regla de 10 días hábiles', () => {
  const r = checkEmi(live.instruments, holSet);
  assert.deepEqual(r.review, []);
});

test('config/holidays.json: ordenado, sin duplicados y con los días no laborables conocidos', () => {
  const d = hol.dates;
  assert.deepEqual(d, [...new Set(d)].sort());
  for (const f of ['2026-10-12', '2026-12-07', '2026-12-08', '2027-03-25']) assert.ok(holSet.has(f), f);
});

test('checkEmiAgainstCer: compara cada emi con el CER oficial de su fecha', () => {
  const ins = [
    { t: 'A', fam: 'cer', emi: 659.67889566652, emiCerDate: '2025-11-28' },
    { t: 'B', fam: 'cer', emi: 723.06, emiCerDate: '2026-03-13' }, // redondeado: dentro de la tolerancia
    { t: 'C', fam: 'cer', emi: 700, emiCerDate: '2026-03-17' }, // no coincide
    { t: 'D', fam: 'cer', emi: 500, emiCerDate: '2026-06-16' }, // sin dato del BCRA
    { t: 'E', fam: 'cer', emi: 480.1526 }, // sin fecha: no se verifica
    { t: 'F', fam: 'fixed' },
  ];
  const serie = [
    { fecha: '2025-11-28', valor: 659.67889566652 },
    { fecha: '2026-03-13', valor: 723.05998062192 },
    { fecha: '2026-03-17', valor: 725.875485635 },
  ];
  const r = checkEmiAgainstCer(ins, serie);
  assert.equal(r.length, 2);
  assert.match(r[0], /^C: emi 700 no coincide.*2026-03-17.*725\.875485635/);
  assert.match(r[1], /^D: el BCRA no devolvió CER para 2026-06-16/);
});

test('emiCerRange y annotation', () => {
  assert.deepEqual(emiCerRange([{ fam: 'cer', emi: 1, emiCerDate: '2026-03-13' }, { fam: 'cer', emi: 2, emiCerDate: '2025-11-28' }, { fam: 'cer', emi: null, emiCerDate: '2020-01-01' }]), { desde: '2025-11-28', hasta: '2026-03-13' });
  assert.equal(emiCerRange([{ fam: 'fixed' }]), null);
  assert.equal(annotation('warning', 'Aviso: x, y', 'a\nb 100%'), '::warning title=Aviso%3A x%2C y::a%0Ab 100%25');
});
