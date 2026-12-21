import { mkdir, copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(scriptDir, '..');
const publicDir = path.join(frontendDir, 'public', 'tesseract');
await mkdir(publicDir, { recursive: true });

const assets = [
  [path.join(frontendDir, 'node_modules', 'tesseract.js', 'dist', 'worker.min.js'), 'worker.min.js'],
  [path.join(frontendDir, 'node_modules', 'tesseract.js-core', 'tesseract-core-lstm.wasm.js'), 'tesseract-core-lstm.wasm.js'],
];

for (const [source, filename] of assets) {
  await copyFile(source, path.join(publicDir, filename));
}
