import { build } from 'esbuild';
import { mkdir, copyFile, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

// Reproducible offline assets: Tesseract 6 LSTM core and tessdata_fast integer models.
const browser = 'src-bex/assets/ocr';
const desktop = 'vendor/ocr-desktop';
const licenseResponse = await fetch('https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/LICENSE');
if (!licenseResponse.ok) throw new Error('Cannot obtain tessdata_fast license');
const modelLicense = await licenseResponse.text();
for (const dir of [browser, desktop]) {
  await mkdir(dir, { recursive: true });
  await writeFile(`${dir}/MODELS-LICENSE`, modelLicense);
  for (const language of ['ita', 'eng']) {
    const response = await fetch(`https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/${language}.traineddata`);
    if (!response.ok) throw new Error(`Cannot obtain ${language} model: ${response.status}`);
    await writeFile(`${dir}/${language}.traineddata.gz`, gzipSync(new Uint8Array(await response.arrayBuffer()), { level: 9 }));
  }
  await copyFile('node_modules/tesseract.js-core/tesseract-core-lstm.wasm', `${dir}/tesseract-core-lstm.wasm`);
  await copyFile('node_modules/tesseract.js-core/LICENSE', `${dir}/CORE-LICENSE`);
  await copyFile('node_modules/tesseract.js/LICENSE.md', `${dir}/TESSERACT-LICENSE`);
}
// Use the external-WASM wrapper, not the base64-embedded variant (no duplicate WASM bytes).
await copyFile('node_modules/tesseract.js-core/tesseract-core-lstm.js', `${browser}/tesseract-core-lstm.wasm.js`);
await copyFile('node_modules/tesseract.js/dist/worker.min.js', `${browser}/worker.min.js`);
await copyFile('node_modules/tesseract.js/dist/worker.min.js.LICENSE.txt', `${browser}/worker.min.js.LICENSE.txt`);
await copyFile('node_modules/tesseract.js-core/tesseract-core-lstm.js', `${desktop}/tesseract-core-lstm.cjs`);
await build({
  entryPoints: ['src-electron/ocr/tesseract-node-entry.cjs'],
  outfile: `${desktop}/tesseract-worker.cjs`, bundle: true, platform: 'node', format: 'cjs', minify: true,
  external: ['./tesseract-core-lstm.cjs'],
});
await build({
  entryPoints: ['src-electron/ocr/recognition-worker.cjs'],
  outfile: `${desktop}/recognition-worker.cjs`, bundle: true, platform: 'node', format: 'cjs', minify: true,
});
