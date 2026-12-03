import { readdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

export async function loadSample(source) {
  const directory = resolve(source);
  const manifestBytes = await readFile(join(directory, 'manifest.json'));
  const manifest = JSON.parse(manifestBytes);
  if (manifest.schema !== 1 || manifest.dataset !== 'at1' || manifest.scope !== 'sample' ||
      typeof manifest.release !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(manifest.release) ||
      ![manifest.minTileX, manifest.minTileY, manifest.width, manifest.height].every(Number.isSafeInteger) ||
      manifest.minTileX < 0 || manifest.minTileY < 0 || manifest.width < 1 || manifest.height < 1 ||
      manifest.width * manifest.height > 100_000 || typeof manifest.coverage !== 'string') {
    throw new Error('Expected an Austria sample release from the terrain importer.');
  }

  const coverage = Buffer.from(manifest.coverage, 'base64');
  if (coverage.length !== Math.ceil(manifest.width * manifest.height / 8)) throw new Error('Invalid sample coverage.');
  const expected = new Set();
  for (let index = 0; index < manifest.width * manifest.height; index++) {
    if (!(coverage[index >> 3] & (1 << (index & 7)))) continue;
    const tileX = manifest.minTileX + index % manifest.width;
    const tileY = manifest.minTileY + Math.floor(index / manifest.width);
    expected.add(`${tileX}/${tileY}.f32.gz`);
  }
  const entries = await readdir(join(directory, 'tiles'), { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => {
    const tileX = Number(basename(entry.parentPath));
    const tileY = Number(entry.name.replace(/\.f32\.gz$/, ''));
    const relativeKey = `${tileX}/${entry.name}`;
    if (!expected.delete(relativeKey)) throw new Error(`Unexpected sample tile ${relativeKey}.`);
    return { tileX, tileY, path: join(entry.parentPath, entry.name), key: `${manifest.release}/tiles/${relativeKey}` };
  });
  if (!files.length || expected.size) throw new Error('Sample tiles are missing. Run the terrain importer again.');
  return { manifest, manifestBytes, files };
}

export async function seedSample(bucket, { manifest, manifestBytes, files }) {
  const manifestKey = `${manifest.release}/manifest.json`;
  const existing = await bucket.get(manifestKey);
  if (existing) {
    if (!manifestBytes.equals(Buffer.from(await existing.arrayBuffer()))) {
      throw new Error('That local release already has a different manifest. Use a new release ID.');
    }
    return;
  }
  for (const file of files) await bucket.put(file.key, await readFile(file.path));
  await bucket.put(manifestKey, manifestBytes, { httpMetadata: { contentType: 'application/json' } });
}
