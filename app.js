'use strict';
{
const $ = id => document.getElementById(id);
const fmt = n => n.toLocaleString('en-US');
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const calm = matchMedia('(prefers-reduced-motion: reduce)');

/* What a visitor can choose. Each case is one build of the RTL (variant, see
   sim/variants.py), with or without the extra test (poke). */
const CASES = [
  {name: 'No bug, as designed', variant: 0, poke: 0,
   lesson: 'Every byte the accelerator writes matches the reference model. The 19 misread digits, outlined on the map, are the network’s own mistakes: the model misreads the same ones.'},
  {name: 'Drop the rounding step', variant: 1, poke: 0,
   lesson: 'The score is the same as the correct chip’s, so a demo would look fine. Yet every image has wrong bytes, nearly a third of them on average. Only a byte-for-byte compare sees it.'},
  {name: 'Pool with the smallest value', variant: 2, poke: 0,
   lesson: 'The easy kind of bug. Nearly half the digits come out wrong, so anyone would notice.'},
  {name: 'Count one clock cycle too few', variant: 3, poke: 0,
   lesson: 'Every output byte is right. Only the cycle counter is off by one, which would quietly skew each speed measurement. A check has to look past the answer.'},
  {name: 'Accept new settings mid-run', variant: 4, poke: 0,
   lesson: 'Nothing fails, and the bug is still in there. This page’s test never changes a setting while the chip is busy, so nothing can notice.'},
  {name: 'Accept new settings mid-run, with the missing test', variant: 4, poke: 1,
   lesson: 'Now the test changes a setting mid-run, as the project’s UVM suite does, and every image fails. The broken chip also reads 983 digits, two more than the correct one: a better score does not mean a correct chip.'},
];

/* ------------------------------------------------------------ colours */

const probe = document.createElement('i');
probe.hidden = true;
document.body.append(probe);
const css = name => { probe.style.color = `var(${name})`; return getComputedStyle(probe).color; };
let col = {};
const readColours = () => {
  for (const n of ['wafer', 'die', 'digit', 'ring', 'fail', 'on-fail', 'panel', 'trace', 'alarm', 'bench-ink', 'bench-dim', 'bench']) col[n] = css('--' + n);
};
const rgb = c => c.match(/[\d.]+/g).slice(0, 3).map(Number);

/* --------------------------------------------------------------- data */

const bytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const gunzip = async b => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
let labels, images, wasm, params, recorded;

/* ---------------------------------------------------------- simulator
   Runs in a worker made from this function's own text, so the page also
   works when it is opened from disk. */

function simWorker() {
  let x, mem, ready;
  const wasi = {
    proc_exit: code => { throw Error('exit ' + code); },
    fd_write: (fd, iov, count, out) => {
      const d = new DataView(mem.buffer);
      let total = 0;
      for (let i = 0; i < count; i++) total += d.getUint32(iov + 8 * i + 4, true);
      d.setUint32(out, total, true);
      return 0;
    },
    fd_close: () => 0,
    fd_seek: () => 0,
    environ_sizes_get: (a, b) => { const d = new DataView(mem.buffer); d.setUint32(a, 0, true); d.setUint32(b, 0, true); return 0; },
    environ_get: () => 0,
  };
  const start = async m => {
    const {instance} = await WebAssembly.instantiate(m.wasm, {wasi_snapshot_preview1: wasi});
    x = instance.exports;
    mem = x.memory;
    if (x._initialize) x._initialize();
    new Uint8Array(mem.buffer, x.sim_params(), m.params.length).set(m.params);
  };
  const run = m => {
    new Uint8Array(mem.buffer, x.sim_image(), 784).set(m.image);
    const t = performance.now();
    const error = x.sim_run(m.variant, m.poke);
    const ms = performance.now() - t;
    if (error) throw Error('simulator status ' + error);
    const r = new Int32Array(mem.buffer, x.sim_result(), 41);
    const [digit, gold, total, , poke] = r;
    const names = ['first', 'last', 'busy', 'reg', 'written', 'diff', 'irq', 'badCycle', 'badAddr', 'got', 'want', 'regCycle'];
    const layers = [0, 1, 2].map(n => Object.fromEntries(names.map((k, i) => [k, r[5 + 12 * n + i]])));
    const out = {id: m.id, ms, digit, gold, total, poke, layers};
    const move = [];
    if (m.full) {
      const ram = x.sim_ram();
      const have = new Uint8Array(1762), at = [[0x1c00, 1352], [0x2200, 400], [0x2400, 10]];
      let o = 0;
      for (const [a, n] of at) { have.set(new Uint8Array(mem.buffer, ram + a, n), o); o += n; }
      out.have = have;
      out.want = new Uint8Array(mem.buffer, x.sim_expected(), 1762).slice();
      out.trace = [0, 1, 2, 3].map(w => new Uint32Array(mem.buffer, x.sim_trace(w), total).slice());
      move.push(...out.trace.map(a => a.buffer));
    }
    postMessage(out, move);
  };
  onmessage = ({data: m}) => {
    if (m.wasm) { ready = start(m); ready.catch(e => postMessage({error: String(e)})); return; }
    ready.then(() => run(m)).catch(e => postMessage({id: m.id, error: String(e)}));
  };
}
let workerUrl;
function startSim(onresult) {
  workerUrl ||= URL.createObjectURL(new Blob([`(${simWorker})()`], {type: 'text/javascript'}));
  const w = new Worker(workerUrl);
  w.onmessage = e => onresult(e.data);
  w.onerror = e => onresult({error: e.message || 'worker failed'});
  w.postMessage({wasm, params});
  return w;
}

/* -------------------------------------------------------- wafer map
   36 columns. Exactly 1,000 full dies remain once the bottom row makes room
   for the scribe text and four sites are kept as test structures. Images
   follow the path of a wafer prober: along one row, back along the next. */

const COLS = 36, RADIUS = 18.6, SPAN = 2 * (RADIUS + .55);
const dies = [], sites = [], edge = [], at = new Map();
for (let j = -1; j <= COLS; j++) {
  for (let n = -1; n <= COLS; n++) {
    const i = j % 2 ? COLS - 1 - n : n, x = i - COLS / 2, y = j - COLS / 2;
    const far = Math.hypot(Math.max(-x, x + 1), Math.max(-y, y + 1));
    const near = Math.hypot(Math.max(x, -x - 1, 0), Math.max(y, -y - 1, 0));
    const scribe = j >= COLS - 1 && i > 12 && i < 23;
    if (far <= RADIUS && !scribe) {
      if ((i === 8 || i === 27) && (j === 8 || j === 27)) sites.push([i, j]);
      else { at.set(j * 64 + i, dies.length); dies.push([i, j]); }
    } else if (near < RADIUS && !scribe) edge.push([i, j]);
  }
}
const waferEl = $('wafer'), wctx = waferEl.getContext('2d');
const shown = {digit: new Uint8Array(1000), bad: new Uint8Array(1000), done: new Uint8Array(1000)};
let sel = 0, hover = -1, atlas = {}, sweep = 0;

const box = (i, j) => {
  const p = waferEl.width / SPAN, o = waferEl.width / 2, gap = Math.max(1, Math.round(p / 14));
  const x = Math.round(o + (i - COLS / 2) * p), y = Math.round(o + (j - COLS / 2) * p);
  return [x, y, Math.round(o + (i + 1 - COLS / 2) * p) - x - gap, Math.round(o + (j + 1 - COLS / 2) * p) - y - gap];
};
function makeAtlas(colour) {
  const c = document.createElement('canvas');
  c.width = 40 * 28; c.height = 25 * 28;
  const g = c.getContext('2d'), d = g.createImageData(c.width, c.height), [r, gr, b] = rgb(colour);
  for (let k = 0; k < 1000; k++) for (let q = 0; q < 784; q++) {
    const o = ((Math.floor(k / 40) * 28 + Math.floor(q / 28)) * c.width + (k % 40) * 28 + q % 28) * 4;
    d.data[o] = r; d.data[o + 1] = gr; d.data[o + 2] = b; d.data[o + 3] = images[k * 784 + q] * 2;
  }
  g.putImageData(d, 0, 0);
  return c;
}
function paintDie(k) {
  const [x, y, w, h] = box(...dies[k]), bad = shown.bad[k], g = wctx;
  g.fillStyle = bad ? col.fail : col.die;
  g.fillRect(x, y, w, h);
  g.globalAlpha = shown.done[k] ? 1 : .25;
  g.drawImage(bad ? atlas.bad : atlas.good, (k % 40) * 28, Math.floor(k / 40) * 28, 28, 28, x, y, w, h);
  g.globalAlpha = 1;
  const line = (c, t) => { g.strokeStyle = c; g.lineWidth = t; g.strokeRect(x + t / 2, y + t / 2, w - t, h - t); };
  if (shown.done[k] && shown.digit[k] !== labels[k]) line(bad ? col['on-fail'] : col.digit, Math.max(1, w / 16));
  if (k === sel || k === hover) line(bad ? col['on-fail'] : col.ring, Math.max(2, w / 8));
}
const DOTS = {N: [17, 17, 25, 21, 19, 17, 17], A: [14, 17, 17, 31, 17, 17, 17], B: [30, 17, 17, 30, 17, 17, 30], C: [14, 17, 16, 16, 16, 17, 14], D: [28, 18, 17, 17, 17, 18, 28], E: [31, 16, 16, 30, 16, 16, 31], F: [31, 16, 16, 30, 16, 16, 16],
  0: [14, 17, 19, 21, 25, 17, 14], 1: [4, 12, 4, 4, 4, 4, 14], 2: [14, 17, 1, 2, 4, 8, 31], 3: [31, 2, 4, 2, 1, 17, 14], 4: [2, 6, 10, 18, 31, 2, 2], 5: [31, 16, 30, 1, 1, 17, 14], 6: [6, 8, 16, 30, 17, 17, 14], 7: [31, 1, 2, 4, 8, 8, 8], 8: [14, 17, 17, 14, 17, 17, 14], 9: [14, 17, 17, 15, 1, 2, 12]};
function paintWafer() {
  const g = wctx, S = waferEl.width, p = S / SPAN;
  g.clearRect(0, 0, S, S);
  g.fillStyle = col.wafer;
  g.beginPath(); g.arc(S / 2, S / 2, S / 2, 0, 7); g.fill();
  g.save();
  g.beginPath(); g.arc(S / 2, S / 2, (RADIUS + .1) * p, 0, 7); g.clip();
  g.globalAlpha = .5; g.fillStyle = col.die;
  for (const [i, j] of edge) g.fillRect(...box(i, j));
  g.restore();
  for (const [i, j] of sites) {                    // alignment and test structures
    const [x, y, w, h] = box(i, j);
    g.fillStyle = col.die; g.fillRect(x, y, w, h);
    g.fillStyle = col.digit;
    for (let n = 1; n < 6; n++) { g.fillRect(x + w * .12, y + h * n / 6 - h / 40, w * .34, h / 20); g.fillRect(x + w * (.5 + n * .07), y + h * .14, w / 34, h * .72); }
  }
  g.fillStyle = col.digit;                         // scribe: which RTL this is
  const text = 'NNA ' + CHIP.commit.toUpperCase(), d = p * 9.4 / (text.length * 6);
  [...text].forEach((ch, n) => (DOTS[ch] || []).forEach((row, y) => {
    for (let b = 0; b < 5; b++) if (row >> (4 - b) & 1) { g.beginPath(); g.arc(S / 2 + (n * 6 + b - text.length * 3 + .5) * d, S / 2 + p * 17.12 + (y + .5) * d, d * .42, 0, 7); g.fill(); }
  }));
  g.globalCompositeOperation = 'destination-out';  // notch
  g.beginPath(); g.arc(S / 2, S, p * .42, 0, 7); g.fill();
  g.globalCompositeOperation = 'source-over';
  for (let k = 0; k < 1000; k++) paintDie(k);
}

/* The recorded result of a case, in the same shape as a live one. */
const readRun = r => {
  const wrong = r.wrong ? new Uint16Array(bytes(r.wrong).buffer) : new Uint16Array(1000);
  const digit = Uint8Array.from(r.digits, Number);
  return {digit, wrong, counter: r.counter, bad: Uint8Array.from(wrong, w => w > 0 || r.counter > 0)};
};
function showCounts(right, fail) {
  $('right').textContent = fmt(right);
  $('fail').textContent = fmt(fail);
  $('failscore').classList.toggle('bad', fail > 0);
}
function showRecorded(animate) {
  const r = recorded[state.case], ticket = ++sweep;
  let right = 0, fail = 0;
  for (let k = 0; k < 1000; k++) { right += r.digit[k] === labels[k]; fail += r.bad[k]; }
  const put = (a, b) => { for (let k = a; k < b; k++) { shown.digit[k] = r.digit[k]; shown.bad[k] = r.bad[k]; shown.done[k] = 1; paintDie(k); } };
  showCounts(right, fail);
  if (!animate || calm.matches) { put(0, 1000); return; }
  let from = 0; const t0 = performance.now();
  const step = now => {
    if (ticket !== sweep) return;
    const to = clamp(Math.floor((now - t0) / 750 * 1000), from, 1000);
    put(from, to); from = to;
    if (to < 1000) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
function describe(k) {
  const d = shown.digit[k], g = recorded[0].digit[k], y = labels[k], r = recorded[state.case];
  let s = `Image ${fmt(k + 1)}: ${y === 8 ? 'an' : 'a'} ${y}. `;
  if (!shown.done[k]) return s + 'Not simulated yet.';
  s += d === g ? (d === y ? `The chip reads ${d}.` : `The chip reads ${d}, and so does the model.`) : `The chip reads ${d}, the model ${g}.`;
  if (shown.bad[k]) s += r.wrong[k] ? ` ${fmt(r.wrong[k])} bytes are wrong.` : ' Its cycle counter is wrong.';
  return s;
}
function showLoupe(k, say = true) {
  const g = $('loupe').getContext('2d'), bad = shown.bad[k];
  g.fillStyle = bad ? col.fail : col.die; g.fillRect(0, 0, 28, 28);
  g.drawImage(bad ? atlas.bad : atlas.good, (k % 40) * 28, Math.floor(k / 40) * 28, 28, 28, 0, 0, 28, 28);
  if (say) $('picked').textContent = describe(k);
}
function setHover(k) {
  if (k === hover) return;
  const old = hover; hover = k;
  if (old >= 0) paintDie(old);
  if (k >= 0) paintDie(k);
  showLoupe(k >= 0 ? k : sel);
}
function select(k, run = true) {
  const old = sel; sel = k;
  paintDie(old); paintDie(k); showLoupe(k);
  if (run) { showTestImage(k); ask(); }
}
const dieAt = e => {
  const r = waferEl.getBoundingClientRect(), f = SPAN / r.width;
  const i = Math.floor((e.clientX - r.left) * f - SPAN / 2 + COLS / 2), j = Math.floor((e.clientY - r.top) * f - SPAN / 2 + COLS / 2);
  return at.get(j * 64 + i) ?? -1;
};
function bindWafer() {
  waferEl.addEventListener('pointermove', e => { if (e.pointerType === 'mouse') setHover(dieAt(e)); });
  waferEl.addEventListener('pointerleave', () => setHover(-1));
  waferEl.addEventListener('click', e => { const k = dieAt(e); if (k >= 0) select(k); });
  waferEl.addEventListener('keydown', e => {
    const d = {ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]}[e.key];
    if (d) {
      e.preventDefault();
      let [i, j] = dies[sel];
      for (let n = 0; n < 3; n++) { i += d[0]; j += d[1]; const k = at.get(j * 64 + i); if (k !== undefined) { select(k); break; } }
    } else if (e.key === 'Enter') { $('bench').scrollIntoView(); }
  });
}

/* ------------------------------------------------ all 1,000, live */

let pool = null;
function stopAll(message = '') {
  if (!pool) return;
  pool.forEach(w => w.terminate());
  pool = null;
  $('all').textContent = 'Run all 1,000 on this device';
  $('progress').textContent = message;
}
function runAll() {
  if (pool) { stopAll('Stopped. Showing the recorded run.'); showRecorded(false); return; }
  sweep++;
  const c = CASES[state.case], rec = recorded[state.case], t0 = performance.now();
  let next = 0, done = 0, right = 0, fail = 0, same = true;
  shown.done.fill(0); shown.bad.fill(0);
  paintWafer(); showCounts(0, 0);
  $('all').textContent = 'Stop';
  const feed = w => { if (next < 1000) { const k = next++; w.postMessage({id: k, variant: c.variant, poke: c.poke, image: images.subarray(k * 784, k * 784 + 784)}); } };
  const got = (w, m) => {
    if (!pool) return;
    if (m.error) { stopAll('The simulator did not start here. Showing the recorded run.'); showRecorded(false); return; }
    const k = m.id, wrong = m.layers.reduce((s, l) => s + l.diff, 0), counter = m.layers.some(l => l.busy !== l.reg);
    shown.digit[k] = m.digit; shown.bad[k] = wrong > 0 || counter; shown.done[k] = 1;
    same &&= m.digit === rec.digit[k] && wrong === rec.wrong[k] && counter === rec.counter > 0;
    right += m.digit === labels[k]; fail += shown.bad[k]; done++;
    paintDie(k);
    if (done % 5 === 0 || done === 1000) { showCounts(right, fail); $('progress').textContent = `${fmt(done)} simulated`; }
    if (done === 1000) stopAll(`Done in ${Math.round((performance.now() - t0) / 1000)} s. ${same ? 'Same result as the recorded run.' : 'This differs from the recorded run.'}`);
    else feed(w);
  };
  const n = clamp((navigator.hardwareConcurrency || 2) - 1, 1, 4);
  pool = [];
  for (let i = 0; i < n; i++) { const w = startSim(m => got(w, m)); pool.push(w); feed(w); }
}

/* -------------------------------------------------------------- pad */

const pad = $('pad'), pctx = pad.getContext('2d', {willReadFrequently: true});
let input = null, fromTest = true, pen = null;
function showTestImage(k) {
  input = images.slice(k * 784, k * 784 + 784);
  fromTest = true;
  pctx.clearRect(0, 0, 560, 560);
  pctx.imageSmoothingEnabled = true; pctx.imageSmoothingQuality = 'high';
  pctx.drawImage(atlas.pad, (k % 40) * 28, Math.floor(k / 40) * 28, 28, 28, 0, 0, 560, 560);
  $('padnote').textContent = `Test image ${fmt(k + 1)}. Draw your own over it.`;
}
/* MNIST digits are scaled to fit 20 x 20 pixels and then centred in 28 x 28
   by their centre of mass. A drawing gets the same treatment. */
function readPad() {
  const a = pctx.getImageData(0, 0, 560, 560).data, ink = (x, y) => a[(y * 560 + x) * 4 + 3];
  let x0 = 560, x1 = -1, y0 = 560, y1 = -1;
  for (let y = 0; y < 560; y += 2) for (let x = 0; x < 560; x += 2) if (ink(x, y) > 40) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  if (x1 < 0) return null;
  const f = 20 / Math.max(x1 - x0 + 1, y1 - y0 + 1), w = Math.max(1, Math.round((x1 - x0 + 1) * f)), h = Math.max(1, Math.round((y1 - y0 + 1) * f));
  const small = new Float32Array(w * h);
  let m = 0, mx = 0, my = 0;
  for (let v = 0; v < h; v++) for (let u = 0; u < w; u++) {
    const l = x0 + u / f, t = y0 + v / f;
    let s = 0;
    for (let q = 0; q < 36; q++) s += ink(clamp(Math.floor(l + (q % 6 + .5) / 6 / f), 0, 559), clamp(Math.floor(t + (Math.floor(q / 6) + .5) / 6 / f), 0, 559));
    s /= 36 * 255;
    small[v * w + u] = s; m += s; mx += s * (u + .5); my += s * (v + .5);
  }
  const ox = clamp(Math.round(14 - mx / m), 0, 28 - w), oy = clamp(Math.round(14 - my / m), 0, 28 - h), out = new Uint8Array(784);
  for (let v = 0; v < h; v++) for (let u = 0; u < w; u++) out[(v + oy) * 28 + u + ox] = Math.round(small[v * w + u] * 255) >> 1;
  return out;
}
function bindPad() {
  const pos = e => { const r = pad.getBoundingClientRect(); return [(e.clientX - r.left) * 560 / r.width, (e.clientY - r.top) * 560 / r.height]; };
  const stroke = to => { pctx.beginPath(); pctx.moveTo(...pen); pctx.lineTo(...to); pctx.stroke(); pen = to; };
  pad.addEventListener('pointerdown', e => {
    if (fromTest) { pctx.clearRect(0, 0, 560, 560); fromTest = false; }
    $('padnote').textContent = '';
    pctx.strokeStyle = col.trace; pctx.lineWidth = 54; pctx.lineCap = pctx.lineJoin = 'round';
    pad.setPointerCapture(e.pointerId);
    pen = pos(e); stroke([pen[0] + .1, pen[1]]);
  });
  pad.addEventListener('pointermove', e => { if (pen) for (const p of e.getCoalescedEvents?.() ?? [e]) stroke(pos(p)); });
  const up = () => { if (!pen) return; pen = null; const v = readPad(); if (v) { input = v; ask(); } };
  pad.addEventListener('pointerup', up);
  pad.addEventListener('pointercancel', up);
  $('clear').addEventListener('click', () => { pctx.clearRect(0, 0, 560, 560); fromTest = false; $('padnote').textContent = 'Draw a digit here'; });
  $('next').addEventListener('click', () => select((sel + 1) % 1000));
}

/* ------------------------------------------------------------ bench */

const state = {case: 0};
let sim = null, waiting = null, running = false, last = null;
function ask() {
  const c = CASES[state.case];
  const req = {id: 0, full: true, variant: c.variant, poke: c.poke, image: input};
  if (running) { waiting = req; return; }
  sim ||= startSim(m => {
    running = false;
    if (m.error) { $('reads').textContent = 'The simulator did not start in this browser.'; return; }
    if (waiting) { const w = waiting; waiting = null; running = true; sim.postMessage(w); return; }
    last = m; showBench();
  });
  running = true;
  sim.postMessage(req);
}
/* One pixel per byte. A byte that differs from the model is red. */
function drawMaps(id, off, size, maps, across) {
  const el = $(id), rows = maps / across;
  el.width = across * (size + 1) - 1; el.height = rows * (size + 1) - 1;
  const g = el.getContext('2d'), {have, want} = last, back = rgb(col.panel), hot = rgb(col.trace), red = rgb(col.alarm), gap = rgb(col.bench);
  const d = g.createImageData(el.width, el.height);
  let peak = 1;
  for (let i = 0; i < size * size * maps; i++) peak = Math.max(peak, have[off + i] << 24 >> 24);
  for (let i = 0; i < d.data.length; i += 4) { d.data.set(gap, i); d.data[i + 3] = 255; }
  for (let c = 0; c < maps; c++) for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = off + (y * size + x) * maps + c, v = Math.pow(clamp((have[i] << 24 >> 24) / peak, 0, 1), .7);
    const o = ((Math.floor(c / across) * (size + 1) + y) * d.width + (c % across) * (size + 1) + x) * 4;
    d.data.set(have[i] !== want[i] ? red : back.map((b, n) => b + (hot[n] - b) * v), o);
  }
  g.putImageData(d, 0, 0);
}
function showBench() {
  const m = last, L = m.layers, sum = k => L.reduce((s, l) => s + l[k], 0);
  const g = $('m0').getContext('2d'), d = g.createImageData(28, 28), back = rgb(col.panel), hot = rgb(col.trace);
  for (let i = 0; i < 784; i++) { d.data.set(back.map((b, n) => b + (hot[n] - b) * input[i] / 127), i * 4); d.data[i * 4 + 3] = 255; }
  g.putImageData(d, 0, 0);
  const small = innerWidth <= 640;
  drawMaps('m1', 0, 13, 8, small ? 4 : 8);
  drawMaps('m2', 1352, 5, 16, small ? 8 : 16);
  const s8 = v => v << 24 >> 24;
  $('scores').replaceChildren(...Array.from({length: 10}, (_, n) => {
    const v = s8(m.have[1752 + n]), w = s8(m.want[1752 + n]), li = document.createElement('li');
    li.classList.toggle('win', n === m.digit); li.classList.toggle('off', v !== w);
    const score = document.createElement('div'), bar = document.createElement('i'), name = document.createElement('b');
    bar.style.setProperty('--h', clamp((v + 128) / 2.55, 2, 100).toFixed(1));
    score.append(v, bar); name.textContent = n; li.append(score, name);
    return li;
  }));
  L.forEach((l, n) => {
    const p = $('c' + (n + 1));
    p.textContent = `${fmt(l.busy)} cycles`;
    const note = l.diff ? `${fmt(l.diff)} of ${fmt(l.written)} bytes wrong` : l.reg !== l.busy ? `reported as ${fmt(l.reg)}` : '';
    if (note) { const e = document.createElement('em'); e.textContent = note; p.append(', ', e); }
  });
  const put = (id, text, off) => { $(id).textContent = text; $(id).classList.toggle('off', !!off); };
  $('reads').textContent = `The chip reads ${m.digit}.`;
  put('v-model', m.gold === m.digit ? `also reads ${m.gold}` : `reads ${m.gold}`, m.gold !== m.digit);
  put('v-mem', `${fmt(sum('written'))} bytes written, ${sum('diff') ? fmt(sum('diff')) + ' of them wrong' : 'all correct'}`, sum('diff'));
  const off = L.filter(l => l.reg !== l.busy).length;
  put('v-cyc', off ? `wrong after ${off === 3 ? 'every layer' : off + ' of 3 layers'}` : 'right after every layer', off);
  put('v-time', `${fmt(m.total)} clock cycles in ${fmt(Math.round(m.ms))} ms`);
  loadWave();
}

/* --------------------------------------------------------- waveform */

const wave = $('wave'), vctx = wave.getContext('2d'), slider = $('cycle');
const STATE = ['IDLE', 'BIAS', 'MAC', 'SRC', 'WGT', 'POST', 'WRITE'];
const bit = n => c => last.trace[0][c] >> n & 1;
const [busy, irq, psel, penable, pwrite, valid, ready] = [0, 1, 2, 3, 4, 5, 6].map(bit);
const strobe = c => last.trace[0][c] >> 7 & 15, hex = n => v => v.toString(16).toUpperCase().padStart(n, '0');
const SIGNALS = [
  {name: 'clk'},
  {name: 'psel', bit: psel}, {name: 'penable', bit: penable}, {name: 'pwrite', bit: pwrite},
  {name: 'paddr', ok: psel, val: c => last.trace[1][c] >>> 16, text: hex(2)},
  {name: 'pwdata', ok: c => psel(c) && pwrite(c), val: c => last.trace[2][c], text: v => v.toString(16).toUpperCase()},
  {name: 'prdata', ok: c => psel(c) && !pwrite(c), val: c => last.trace[2][c], text: v => v.toString(16).toUpperCase()},
  {name: 'busy', bit: busy},
  {name: 'state', ok: () => 1, val: c => last.trace[0][c] >> 11 & 7, text: v => STATE[v] || '?'},
  {name: 'mem_valid', bit: valid}, {name: 'mem_ready', bit: ready},
  {name: 'mem_addr', ok: valid, val: c => last.trace[1][c] & 0xffff, text: hex(4)},
  {name: 'mem_wstrb', ok: valid, val: strobe, text: v => v.toString(2).padStart(4, '0')},
  {name: 'mem_wdata', ok: c => valid(c) && strobe(c), val: c => last.trace[3][c], text: hex(8)},
  {name: 'mem_rdata', ok: c => ready(c) && !strobe(c), val: c => last.trace[3][c], text: hex(8)},
  {name: 'irq', bit: irq},
];
const view = {from: 0, count: 30, px: 34, bad: null};
const firstBad = () => {
  const all = [];
  for (const l of last.layers) {
    if (l.badCycle >= 0) all.push({cycle: l.badCycle, kind: 'byte', ...l});
    if (l.reg !== l.busy) all.push({cycle: l.regCycle, kind: 'counter', ...l});
  }
  return all.sort((a, b) => a.cycle - b.cycle)[0] || null;
};
function loadWave() {
  view.bad = firstBad();
  const b = view.bad, s = $('strip'), L = last.layers, pct = n => `${n / last.total * 100}%`;
  s.replaceChildren(...L.map((l, n) => {
    const e = document.createElement('span'), a = n ? l.first : 0, z = n < 2 ? L[n + 1].first : last.total;
    e.style.width = pct(z - a);
    if (z - a > last.total / 10) e.textContent = `Layer ${n + 1}`;
    return e;
  }));
  if (b) { const e = document.createElement('b'); e.style.left = pct(b.cycle); s.append(e); }
  $('j-bad').hidden = !b;
  const note = $('wavenote');
  note.textContent = 'Drag the waveform or the bar to move through the run. Hatched stretches carry no meaning in that cycle.';
  if (b) {
    $('j-bad').textContent = b.kind === 'byte' ? 'First wrong byte' : 'First wrong count';
    const e = document.createElement('em');
    e.textContent = b.kind === 'byte'
      ? `Cycle ${fmt(b.cycle)}: the chip writes ${b.got} to address 0x${hex(4)(b.badAddr)}, the model says ${b.want}.`
      : `Cycle ${fmt(b.cycle)}: the counter reads ${hex(1)(b.reg)} in hexadecimal, one less than the ${hex(1)(b.busy)} cycles that passed.`;
    const extra = last.poke ? ` The extra test wrote a new shift amount at cycle ${fmt(last.poke)}, while busy was high.` : '';
    note.replaceChildren(e, extra + ' Hatched stretches carry no meaning in that cycle.');
  }
  goTo(b ? b.cycle - Math.floor(view.count * .55) : 2);
}
function goTo(c) {
  view.from = clamp(Math.round(c), 0, Math.max(0, last.total - view.count));
  slider.max = Math.max(1, last.total - view.count);
  slider.value = view.from;
  slider.setAttribute('aria-valuetext', `cycle ${fmt(view.from)} of ${fmt(last.total)}`);
  drawWave();
}
function drawWave() {
  if (!last?.trace) return;
  const W = wave.clientWidth, narrow = W < 560, row = narrow ? 24 : 26, top = 26, H = top + SIGNALS.length * row + 4, dpr = Math.min(3, devicePixelRatio || 1);
  const name = narrow ? 82 : 96, font = narrow ? 12 : 13;
  view.px = narrow ? 30 : 34;
  view.count = Math.max(4, Math.floor((W - name) / view.px));
  if (wave.width !== Math.round(W * dpr) || wave.height !== Math.round(H * dpr)) { wave.width = Math.round(W * dpr); wave.height = Math.round(H * dpr); wave.style.height = H + 'px'; }
  const g = vctx, {from, px, bad} = view, to = Math.min(last.total, from + Math.ceil((W - name) / px)), X = c => name + (c - from) * px;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  g.font = `${font}px ${getComputedStyle(probe).getPropertyValue('--mono')}`;
  g.textBaseline = 'middle';
  if (bad && bad.cycle >= from - 1 && bad.cycle < to) {
    g.globalAlpha = .3; g.fillStyle = col.alarm;
    const a = bad.kind === 'byte' ? bad.cycle : bad.cycle - 1;
    g.fillRect(Math.max(name, X(a)), top - 4, px * 2, H); g.globalAlpha = 1;
  }
  g.fillStyle = col['bench-dim'];
  for (let c = Math.ceil(from / 5) * 5; c < to; c += 5) { const s = fmt(c); if (X(c) + g.measureText(s).width < W) g.fillText(s, X(c) + 3, 11); g.globalAlpha = .3; g.fillRect(X(c), 4, 1, H - 4); g.globalAlpha = 1; }
  SIGNALS.forEach((s, n) => {
    const y = top + n * row, hi = y + 5, lo = y + row - 5, mid = (hi + lo) / 2;
    g.fillStyle = col['bench-ink']; g.textAlign = 'left'; g.fillText(s.name, 0, mid);
    g.save(); g.beginPath(); g.rect(name, y, W - name, row); g.clip();
    g.strokeStyle = col.trace; g.lineWidth = 1.6;
    if (!s.bit && !s.val) {
      g.beginPath();
      for (let c = from; c < to; c++) { g.moveTo(X(c), lo); g.lineTo(X(c), hi); g.lineTo(X(c) + px / 2, hi); g.lineTo(X(c) + px / 2, lo); g.lineTo(X(c + 1), lo); }
      g.stroke();
    } else if (s.bit) {
      g.beginPath();
      for (let c = from; c < to; c++) { const v = s.bit(c) ? hi : lo; c === from ? g.moveTo(X(c), v) : g.lineTo(X(c), v); g.lineTo(X(c + 1), v); }
      g.stroke();
    } else for (let c = from; c < to;) {
      const ok = s.ok(c), v = ok ? s.val(c) : 0;
      let e = c + 1;
      while (e < to && !!s.ok(e) === !!ok && (!ok || s.val(e) === v)) e++;
      const a = X(c), b = X(e);
      if (ok) {
        const wrong = bad && bad.kind === 'byte' && s.name === 'mem_wdata' && bad.cycle >= c && bad.cycle < e || bad && bad.kind === 'counter' && s.name === 'prdata' && bad.cycle >= c && bad.cycle < e;
        g.strokeStyle = wrong ? col.alarm : col.trace;
        g.beginPath(); g.moveTo(a, mid); g.lineTo(a + 4, hi); g.lineTo(b - 4, hi); g.lineTo(b, mid); g.lineTo(b - 4, lo); g.lineTo(a + 4, lo); g.closePath(); g.stroke();
        const t = s.text(v), l = Math.max(a, name), r = Math.min(b, W);
        const room = Math.floor((r - l - 5) / g.measureText('0').width);
        // Like other waveform viewers: a value that does not fit ends in "+".
        if (room >= Math.min(3, t.length)) { g.fillStyle = wrong ? col.alarm : col['bench-ink']; g.textAlign = 'center'; g.fillText(t.length <= room ? t : t.slice(0, room - 1) + '+', (l + r) / 2, mid + .5); }
      } else {
        g.globalAlpha = .32; g.strokeStyle = col['bench-dim']; g.lineWidth = 1; g.beginPath();
        for (let h = Math.floor(a / 7) * 7; h < b + 14; h += 7) { const p = Math.max(h, a), q = Math.min(h + lo - hi, b); if (q > p) { g.moveTo(p, lo - (p - h)); g.lineTo(q, lo - (q - h)); } }
        g.stroke(); g.globalAlpha = 1; g.lineWidth = 1.6;
      }
      c = e;
    }
    g.restore();
  });
  g.textAlign = 'left';
}
function bindWave() {
  let drag = null;
  wave.addEventListener('pointerdown', e => { if (last) { drag = {x: e.clientX, from: view.from}; wave.setPointerCapture(e.pointerId); } });
  wave.addEventListener('pointermove', e => { if (drag) goTo(drag.from - (e.clientX - drag.x) / view.px); });
  for (const t of ['pointerup', 'pointercancel']) wave.addEventListener(t, () => { drag = null; });
  slider.addEventListener('input', () => last && goTo(+slider.value));
  $('j-start').addEventListener('click', () => last && goTo(2));
  $('j-end').addEventListener('click', () => last && goTo(last.total));
  $('j-bad').addEventListener('click', () => view.bad && goTo(view.bad.cycle - Math.floor(view.count * .55)));
  const ro = new ResizeObserver(() => last && goTo(view.from));
  ro.observe(wave);
}

/* ------------------------------------------------------------- cases */

function setCase(n) {
  stopAll();
  state.case = n;
  $('bug-' + Math.min(n, 4)).checked = true;
  $('bug2').value = n;
  $('missing').hidden = n !== 4;
  $('lesson').textContent = CASES[n].lesson;
  $('progress').textContent = '';
  showRecorded(true);
  setTimeout(() => showLoupe(sel), calm.matches ? 0 : 800);
  if (input) ask();
}

/* ------------------------------------------------------------- start */

function sizeWafer() {
  const s = Math.round(waferEl.clientWidth * Math.min(3, devicePixelRatio || 1));
  if (s && s !== waferEl.width) { waferEl.width = waferEl.height = s; return true; }
}
function repaint() {
  readColours();
  atlas = {good: makeAtlas(col.digit), bad: makeAtlas(col['on-fail']), pad: makeAtlas(col.trace)};
  paintWafer(); showLoupe(sel, false);
  if (last) showBench();
}
async function start() {
  labels = Uint8Array.from(CHIP.labels, Number);
  recorded = CHIP.runs.map(readRun);
  params = bytes(CHIP.params);
  [images, wasm] = await Promise.all([gunzip(bytes(CHIP.images)), gunzip(bytes(CHIP.wasm))]);
  CASES.forEach((c, n) => $('bug2').add(new Option(c.name, n)));
  const chosen = +(document.querySelector('#bugs input:checked')?.value ?? 0);
  sizeWafer();
  readColours();
  atlas = {good: makeAtlas(col.digit), bad: makeAtlas(col['on-fail']), pad: makeAtlas(col.trace)};
  showRecorded(false);
  paintWafer(); showLoupe(sel);
  bindWafer(); bindPad(); bindWave();
  document.querySelectorAll('#bugs input').forEach(r => r.addEventListener('change', () => setCase(+r.value)));
  $('bug2').addEventListener('change', e => setCase(+e.target.value));
  $('missing').addEventListener('click', () => { setCase(5); $('bug-4').focus(); });
  $('all').addEventListener('click', runAll);
  const ro = new ResizeObserver(() => { if (sizeWafer()) paintWafer(); });
  ro.observe(waferEl);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', repaint);
  new MutationObserver(repaint).observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme']});
  showTestImage(0);
  if (chosen) setCase(chosen); else ask();
}
$('copy').addEventListener('click', async e => {
  try { await navigator.clipboard.writeText('quan@pino.id.vn'); e.target.textContent = 'Copied'; }
  catch { e.target.textContent = 'Select the address to copy it'; }
  setTimeout(() => { e.target.textContent = 'Copy'; }, 2500);
});
start().catch(e => { console.error(e); $('picked').textContent = 'The map needs a newer browser. Everything else on the page still works.'; $('open').hidden = true; });
}
