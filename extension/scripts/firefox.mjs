// Сборка для Firefox (AMO): копия ext/ в firefox/ с background.scripts без service_worker.
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
const out = new URL('../firefox/', import.meta.url);
await rm(out, { recursive: true, force: true });
await cp(new URL('../ext/', import.meta.url), out, { recursive: true, filter: (src) => !src.includes('_metadata') });
const manifestUrl = new URL('manifest.json', out);
const manifest = JSON.parse(await readFile(manifestUrl, 'utf8'));
manifest.background = { scripts: ['background.js'] };
await writeFile(manifestUrl, `${JSON.stringify(manifest, null, 2)}\n`);
console.log('firefox/ ready');
