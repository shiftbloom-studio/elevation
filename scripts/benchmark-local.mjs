import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import proj4 from 'proj4';
import { createTestHarness } from 'wrangler';
import { loadSample, seedSample } from './sample-storage.mjs';

const args = process.argv.slice(2);
const warm = args.includes('--warm');
const sample = await loadSample('.data/at1-vienna-sample-v1');
const config = JSON.parse(await readFile('wrangler.jsonc'));
delete config.routes;
delete config.assets;
config.observability = { enabled: false };
config.vars.DATASET_RELEASE = sample.manifest.release;
config.ratelimits[0].simple.limit = 100_000;

const projection = proj4('EPSG:4326', '+proj=laea +lat_0=52 +lon_0=10 +x_0=4321000 +y_0=3210000 +ellps=GRS80 +towgs84=0,0,0 +units=m +no_defs');
const locations = sample.files.map(({ tileX, tileY }) => {
  const [longitude, latitude] = projection.inverse([tileX * 256 + 128, tileY * 256 + 128]);
  return { latitude, longitude };
});
const pointFile = '.wrangler/benchmark-vienna-points.json';
await mkdir('.wrangler', { recursive: true });
await writeFile(pointFile, JSON.stringify(locations));

const server = createTestHarness({ workers: [{ config }] });
try {
  const { url } = await server.listen();
  const { TERRAIN } = await server.getWorker().getEnv();
  await seedSample(TERRAIN, sample);
  if (warm) {
    for (let index = 0; index < locations.length; index += 32) {
      const response = await server.fetch('/api/elevation', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ locations: locations.slice(index, index + 32) }),
      });
      if (!response.ok || !(await response.json()).results.every((point) => Number.isFinite(point.elevation))) {
        throw new Error('Could not warm the benchmark tiles.');
      }
    }
  }
  console.log(`Local workerd with ${locations.length} real terrain blocks (${warm ? 'prewarmed' : 'cold at start'}).`);
  const benchmark = spawn(process.execPath, [
    'scripts/load.mjs', '--mode', 'mixed', ...args.filter((arg) => arg !== '--warm'), '--url', url.href, '--points', pointFile,
  ], { stdio: 'inherit' });
  const [exitCode] = await once(benchmark, 'exit');
  process.exitCode = exitCode ?? 1;
} finally {
  await server.close();
}
