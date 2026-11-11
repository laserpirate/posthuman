// End-to-end tests for ?sonar=1 (Playwright, Chromium). A second page on the same origin plays sonar's part:
// it posts sonar-bus messages on BroadcastChannel "sonar-bus", in the format of sonar's docs/js/bus.js.
//   node serve.mjs --port 8091 &   then   node tools/e2e-sonar.mjs [base url]
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const BASE = process.argv.slice(2).find(a => a.startsWith('http')) || 'http://localhost:8091/';
const HEADED = process.argv.includes('--headed');
const LOCAL = /localhost|127\.0\.0\.1/.test(BASE);
const browser = await chromium.launch({ headless: !HEADED, args: ['--use-angle=d3d11', '--enable-gpu', '--ignore-gpu-blocklist'] });
const results = [];
const consoleProblems = [];
const offsite = [];
const requested = [];

async function ctx(opts = {}) {
  const c = await browser.newContext({ viewport: { width: 1366, height: 768 }, ...opts });
  // every BroadcastChannel a page opens, by name
  await c.addInitScript(() => {
    const B = window.BroadcastChannel;
    window.__bc = [];
    if (B) window.BroadcastChannel = class extends B { constructor(n) { super(n); window.__bc.push(String(n)); } };
  });
  await c.route('**/*', r => {
    const u = r.request().url();
    requested.push(u);
    if (!LOCAL || u.startsWith(BASE) || u.startsWith('blob:') || u.startsWith('data:')) return r.continue();
    offsite.push(u);
    return r.abort();
  });
  return c;
}
function watch(p) {
  p.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') consoleProblems.push(m.type() + ': ' + m.text()); });
  p.on('pageerror', e => consoleProblems.push('pageerror: ' + e.message));
  return p;
}
async function open(c, query = '') {
  const p = watch(await c.newPage());
  await p.goto(BASE + query);
  await p.waitForFunction(() => window.PHVJ && PHVJ.state.cur !== undefined);
  return p;
}
// sonar's side: a plain page on the same origin with its own channel; level repeats about 30 a second
async function sender(c) {
  const s = watch(await c.newPage());
  await s.goto(BASE + 'robots.txt');
  await s.evaluate(() => {
    window.bus = new BroadcastChannel('sonar-bus');
    window.sent = { level: 0, beat: 0, note: 0 };
    window.lv = null;
    window.msg = m => { window.bus.postMessage({ ...m, src: 'sonar', at: performance.timeOrigin + performance.now() }); if (m.t in window.sent) window.sent[m.t]++; };
    setInterval(() => { if (window.lv) window.msg({ t: 'level', ...window.lv }); }, 33);
  });
  return s;
}
const setLevel = (s, lv) => s.evaluate(lv => { window.lv = lv; }, lv);
const send = (s, m) => s.evaluate(m => window.msg(m), m);
const st = p => p.evaluate(() => PHVJ.state);
const wait = ms => new Promise(r => setTimeout(r, ms));
const near = (a, b, tol = 0.02) => Math.abs(a - b) <= tol;
function assert(cond, msg) { if (!cond) throw new Error(msg); }
async function test(name, fn) {
  const t0 = Date.now();
  try { await fn(); results.push({ name, ok: true, ms: Date.now() - t0 }); console.log('PASS', name); }
  catch (e) { results.push({ name, ok: false, ms: Date.now() - t0, err: e.message }); console.log('FAIL', name, '::', e.message); }
}
const LV = { rms: 0.8, peak: 0.9, bands: [0.6, 0.4, 0.2] };
const sonarIn = u => /vendor\/sonar-in\//.test(u);

await test('flag off: no sonar global, no sonar-bus channel, no receiver loaded, no source row, bus messages change nothing', async () => {
  const c = await ctx(); const p = await open(c, '?i=snoff');
  await p.evaluate(() => localStorage.setItem('phvj:snoff:sonarsrc', '"sonar"')); // a choice saved with the flag is ignored without it
  await p.reload(); await p.waitForFunction(() => window.PHVJ && PHVJ.state.cur !== undefined);
  const s = await sender(c);
  await setLevel(s, LV);
  await send(s, { t: 'beat', beat: 3, bar: 1, bpm: 120 });
  await send(s, { t: 'note', voice: 0, plant: 1, note: 64, freq: 329.63, vel: 0.8, lead: 1 });
  await wait(800);
  const r = await p.evaluate(() => ({
    has: 'sonar' in window, bc: window.__bc.slice(), src: !!document.getElementById('au-source'),
    res: performance.getEntriesByType('resource').map(e => e.name), A: { ...PHVJ.state.A },
    tf: getComputedStyle(document.getElementById('decks')).transform,
  }));
  assert(!r.has, 'window.sonar exists');
  assert(!r.bc.includes('sonar-bus'), 'channels opened: ' + r.bc.join(','));
  assert(!r.src, 'source row present');
  assert(!r.res.some(sonarIn) && !requested.some(sonarIn), 'sonar-in.js requested');
  assert(Object.values(r.A).every(v => v === 0), 'A moved: ' + JSON.stringify(r.A));
  assert(r.tf === 'none', 'decks transform ' + r.tf);
  await c.close();
});

await test('flag on: sonar.level, low, mid, high, beat, note follow the bus, smoothed, and rest when it stops; counts equal on both ends', async () => {
  requested.length = 0;
  const c = await ctx(); const p = await open(c, '?i=snon&sonar=1');
  await p.waitForFunction(() => window.sonar && performance.getEntriesByType('resource').some(e => /vendor\/sonar-in\/sonar-in\.js/.test(e.name)));
  await wait(200);
  let r = await p.evaluate(() => ({ ...sonar }));
  assert(r.level === 0 && r.low === 0 && r.beat === 0 && r.note === 0 && r.live === false, 'at rest before sonar: ' + JSON.stringify(r));
  assert(await p.evaluate(() => window.__bc.includes('sonar-bus')), 'receiver channel open');
  assert(await p.evaluate(() => Object.isFrozen(sonar) && typeof sonar.level === 'number'), 'numbers, read only');
  const s = await sender(c);
  await setLevel(s, LV);
  await wait(1200);
  r = await p.evaluate(() => ({ ...sonar }));
  assert(r.live, 'live');
  assert(near(r.level, 0.8) && near(r.peak, 0.9) && near(r.low, 0.6) && near(r.mid, 0.4) && near(r.high, 0.2), 'levels ' + JSON.stringify(r));
  // smoothed: a drop to 0 releases slowly (0.08 per 33 ms), it does not jump
  await setLevel(s, { rms: 0, peak: 0, bands: [0, 0, 0] });
  await wait(150);
  const mid = await p.evaluate(() => sonar.level);
  assert(mid > 0.2 && mid < 0.78, 'release after 150 ms ' + mid);
  await send(s, { t: 'beat', beat: 7, bar: 2, bpm: 128 });
  await send(s, { t: 'note', voice: 1, plant: 2, note: 67, freq: 392, vel: 0.7, lead: 1 });
  await wait(60);
  r = await p.evaluate(() => ({ ...sonar }));
  assert(r.beat === 7 && r.bar === 2 && r.bpm === 128 && r.pulse > 0.4, 'beat ' + JSON.stringify(r));
  assert(r.note === 67 && near(r.freq, 392, 1e-9), 'note ' + r.note);
  // a message without src "sonar" is not sonar
  await s.evaluate(() => window.bus.postMessage({ t: 'note', voice: 0, plant: 0, note: 12, freq: 16, vel: 1, lead: 1 }));
  await wait(60);
  assert(await p.evaluate(() => sonar.note) === 67, 'foreign message ignored');
  await setLevel(s, null);
  await wait(300);
  const sent = await s.evaluate(() => ({ ...window.sent })), got = await p.evaluate(() => sonar.counts);
  assert(sent.level > 30 && got.level === sent.level && got.beat === sent.beat && got.note === sent.note, 'sent ' + JSON.stringify(sent) + ' got ' + JSON.stringify(got));
  console.log('   counts sent', JSON.stringify(sent), 'received', JSON.stringify({ level: got.level, beat: got.beat, note: got.note }));
  // sonar stops: live false after 2 s, everything back to 0
  await p.waitForFunction(() => !sonar.live && sonar.level === 0 && sonar.low === 0 && sonar.high === 0 && sonar.pulse === 0, null, { timeout: 9000 });
  await c.close();
});

await test('flag on: sketch code reads sonar, osc(10).modulate(noise(3), () => sonar.level) runs and is called every frame', async () => {
  const c = await ctx(); const p = await open(c, '?i=snsk&sonar=1');
  const s = await sender(c);
  await setLevel(s, LV);
  await p.evaluate(() => {
    window.__sn = [];
    PHVJ.addTestSketch('t_sonar', 'osc(10).modulate(noise(3), () => { const v = sonar.level; window.__sn.push(v); return v; }).out()');
    PHVJ.show('t_sonar', { cut: true });
  });
  await p.waitForFunction(() => PHVJ.state.cur === 't_sonar' && window.__sn.length > 20, null, { timeout: 8000 });
  await wait(800);
  const r = await p.evaluate(() => ({ n: window.__sn.length, last: window.__sn[window.__sn.length - 1], s: PHVJ.state }));
  assert(!r.s.failed.includes('t_sonar') && r.s.errors === 0, 'sketch failed or errors ' + r.s.errors);
  assert(near(r.last, 0.8), 'value seen by hydra ' + r.last);
  // the brief's line as written
  await p.evaluate(() => { PHVJ.addTestSketch('t_sonar2', 'osc(10).modulate(noise(3), () => sonar.level).out()'); PHVJ.show('t_sonar2', { cut: true }); });
  await p.waitForFunction(() => PHVJ.state.cur === 't_sonar2', null, { timeout: 5000 });
  await wait(1500);
  const r2 = await st(p);
  assert(r2.cur === 't_sonar2' && !r2.failed.includes('t_sonar2') && r2.errors === 0, 'as written: failed ' + r2.failed + ' errors ' + r2.errors);
  await c.close();
});

await test('flag on: audio source "sonar bus" drives A, zoom and flash; kept on reload; back to Input clears it', async () => {
  const c = await ctx(); const p = await open(c, '?i=snsrc&sonar=1');
  await p.click('[data-tab=live]');
  assert(await p.isVisible('#au-source'), 'source select visible');
  assert(await p.evaluate(() => [...document.querySelectorAll('#au-source option')].map(o => o.value).join()) === 'input,sonar', 'options');
  assert(await p.inputValue('#au-source') === 'input', 'default Input');
  const s = await sender(c);
  await setLevel(s, LV);
  await wait(600);
  let a = (await st(p)).A;
  assert(Object.values(a).every(v => v === 0), 'Input source with audio off keeps A at 0 ' + JSON.stringify(a));
  await p.selectOption('#au-source', 'sonar');
  await wait(600);
  a = (await st(p)).A;
  assert(near(a.full, 0.8) && near(a.low, 0.6) && near(a.mid, 0.4) && near(a.high, 0.2), 'A from sonar ' + JSON.stringify(a));
  const fx = await p.evaluate(() => ({ t: document.getElementById('decks').style.transform, f: document.getElementById('decks').style.filter, z: PHVJ.state.settings.au }));
  // defaults: zoom from low x 0.08, flash from high x 0.5
  const num = t => Number((/\(([\d.]+)\)/.exec(t) || [])[1]);
  assert(fx.z.zoomSrc === 'low' && near(num(fx.t), 1 + a.low * fx.z.zoom, 0.002), 'zoom ' + fx.t);
  assert(fx.z.flashSrc === 'high' && near(num(fx.f), 1 + a.high * fx.z.flash, 0.002), 'flash ' + fx.f);
  await send(s, { t: 'beat', beat: 1, bar: 1, bpm: 120 });
  await wait(50);
  assert((await st(p)).A.custom > 0.3, 'custom = pulse after a beat');
  assert(/sonar: live/.test(await p.textContent('#au-sonar')) || (await wait(600), /sonar: live/.test(await p.textContent('#au-sonar'))), 'status live');
  await p.reload(); await p.waitForFunction(() => window.PHVJ && PHVJ.state.cur !== undefined);
  assert(await p.inputValue('#au-source') === 'sonar', 'source kept on reload');
  await wait(600);
  assert(near((await st(p)).A.low, 0.6), 'A from sonar after reload');
  await p.selectOption('#au-source', 'input');
  await wait(200);
  a = (await st(p)).A;
  assert(Object.values(a).every(v => v === 0), 'back to Input clears A ' + JSON.stringify(a));
  assert(await p.evaluate(() => getComputedStyle(document.getElementById('decks')).transform) === 'none', 'no zoom after Input');
  await c.close();
});

await test('output window: opened with sonar=1 only when the controller has it, follows sonar levels', async () => {
  const c = await ctx(); const ctl = await open(c, '?i=snout&sonar=1');
  await ctl.click('[data-tab=live]');
  await ctl.selectOption('#au-source', 'sonar');
  const s = await sender(c);
  await setLevel(s, LV);
  const [out] = await Promise.all([c.waitForEvent('page'), ctl.click('#out-open')]);
  watch(out);
  await out.waitForFunction(() => window.PHVJ && PHVJ.state.cur !== undefined);
  assert(/[?&]sonar=1(&|$)/.test(out.url()), 'url ' + out.url());
  await ctl.waitForFunction(() => PHVJ.state.outLive, null, { timeout: 5000 });
  await out.waitForFunction(() => Math.abs(PHVJ.state.A.low - 0.6) < 0.02, null, { timeout: 5000 });
  assert(await out.evaluate(() => 'sonar' in window && !document.getElementById('au-source')), 'output has sonar, no source row');
  await out.close();
  await c.close();
  const c2 = await ctx(); const ctl2 = await open(c2, '?i=snout2');
  await ctl2.click('[data-tab=live]');
  const [out2] = await Promise.all([c2.waitForEvent('page'), ctl2.click('#out-open')]);
  watch(out2);
  await out2.waitForFunction(() => window.PHVJ && PHVJ.state.cur !== undefined);
  assert(!/sonar/.test(out2.url()) && !(await out2.evaluate(() => 'sonar' in window)), 'flag off output ' + out2.url());
  await c2.close();
});

if (LOCAL) await test('offline: nothing requested off this server', async () => {
  assert(offsite.length === 0, 'offsite: ' + offsite.join(', '));
});
await test('zero console errors or warnings', async () => {
  assert(consoleProblems.length === 0, consoleProblems.slice(0, 5).join(' | '));
});

await browser.close();
const pass = results.filter(r => r.ok).length;
console.log(`\n${pass}/${results.length} passed against ${BASE}`);
fs.mkdirSync('test-results', { recursive: true });
fs.writeFileSync(path.join('test-results', 'e2e-sonar-' + (LOCAL ? 'local' : 'live') + '.json'), JSON.stringify({ base: BASE, date: new Date().toISOString(), results }, null, 1));
process.exit(pass === results.length ? 0 : 1);
