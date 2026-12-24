// Runs the WebAssembly build under Node against the repository's reference.
import fs from 'node:fs';
const dir = process.argv[2], n = +process.argv[3] || 20;
const read = f => fs.readFileSync(`${dir}/${f}`);
const mod = new WebAssembly.Module(fs.readFileSync(new URL('./build/nna.wasm', import.meta.url)));
let mem;
const wasi = {
  proc_exit: c => { throw Error('exit ' + c); },
  fd_write: (fd, iov, cnt, out) => { const d = new DataView(mem.buffer); let t = 0, s = '';
    for (let i = 0; i < cnt; i++) { const p = d.getUint32(iov + 8 * i, true), l = d.getUint32(iov + 8 * i + 4, true); s += Buffer.from(mem.buffer, p, l).toString(); t += l; }
    d.setUint32(out, t, true); process.stderr.write(s); return 0; },
  fd_close: () => 0, fd_seek: () => 0,
  environ_sizes_get: (a, b) => { const d = new DataView(mem.buffer); d.setUint32(a, 0, true); d.setUint32(b, 0, true); return 0; },
  environ_get: () => 0,
};
const x = new WebAssembly.Instance(mod, { wasi_snapshot_preview1: wasi }).exports;
mem = x.memory; x._initialize?.();
const u8 = (p, l) => new Uint8Array(mem.buffer, p, l);
u8(x.sim_params(), 5384).set(read('mnist_params.bin'));
const I = read('test_images_1000.bin'), G = read('ref_logits_1000.bin'), Y = read('test_labels_1000.bin');
for (const [v, poke] of [[0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [4, 1], [0, 1]]) {
  let ok = 0, right = 0, t = 0, bad = 0;
  for (let i = 0; i < n; i++) {
    u8(x.sim_image(), 784).set(I.subarray(i * 784, i * 784 + 784));
    const t0 = performance.now(); const e = x.sim_run(v, poke); t += performance.now() - t0;
    if (e) throw Error('status ' + e);
    const r = new Int32Array(mem.buffer, x.sim_result(), 5 + 36);
    ok += Buffer.from(u8(x.sim_ram() + 0x2400, 10)).equals(G.subarray(i * 10, i * 10 + 10));
    right += r[0] === Y[i];
    bad += r[10] + r[22] + r[34] > 0;
  }
  console.log(`variant ${v} poke ${poke}: right ${right}/${n}, logits equal ${ok}/${n}, images with wrong bytes ${bad}/${n}, ${(t / n).toFixed(1)} ms per image`);
}
