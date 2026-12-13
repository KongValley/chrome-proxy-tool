import sharp from 'sharp';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
const source = await readFile(new URL('../icons/proxypilot.png', import.meta.url));
for (const [size, file] of Object.entries(manifest.icons)) {
  const target = new URL(`../${file}`, import.meta.url);
  await sharp(source).resize(Number(size), Number(size)).png().toFile(fileURLToPath(target));
  console.log(`Generated ${file}`);
}
