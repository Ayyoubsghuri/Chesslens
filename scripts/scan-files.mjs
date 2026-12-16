// Puts Scan's model files (board picture -> position) next to the website build, in dist/scan/.
// The two models come from the APK release (chessimg2pos v2, MIT, weights stored as int8), checked by SHA-256;
// the runtime (ONNX Runtime Web, MIT) comes from node_modules. A failed download only warns: the rest of the
// site still builds, and Scan says it could not load.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';

const OUT = process.env.SCAN_OUT || 'dist/scan';
const REL = 'https://github.com/Ayyoubsghuri/Chesslens/releases/download/android-v1.48/';
const MODELS = {
  'scan-board.onnx': '8c6fad1732d3f0d9c0a84dcaa6f1f99026767eb755bf64f647e23631298d60f3',
  'scan-locator.onnx': 'bb686e0ee60543c637ccaae3ee3f0f4cc39835ae73c40f8b1ce65fd922cb95a9',
};

mkdirSync(OUT, { recursive: true });
copyFileSync('node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm', `${OUT}/scan-ort.wasm`);
copyFileSync('node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs', `${OUT}/scan-ort.mjs`);
for (const [name, sha] of Object.entries(MODELS)) {
  if (existsSync(`${OUT}/${name}`)) continue;
  try {
    let buf = null;
    for (let i = 0; i < 3 && !buf; i++) {
      const r = await fetch(REL + name);
      if (r.ok) buf = Buffer.from(await r.arrayBuffer());
      else console.warn(`scan: ${name} HTTP ${r.status}`);
    }
    if (!buf) throw new Error('download failed');
    const got = createHash('sha256').update(buf).digest('hex');
    if (got !== sha) throw new Error(`SHA-256 mismatch (${got})`);
    writeFileSync(`${OUT}/${name}`, buf);
    console.log(`scan: ${name} ${(buf.length / 1e6).toFixed(1)} MB`);
  } catch (e) {
    console.warn(`scan: WARNING, ${name} not added (${e.message}); Scan won't work on this build`);
  }
}
