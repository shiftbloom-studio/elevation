import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const {
  CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, DATASET_SCOPE, DATASET_RELEASE,
  GLOBAL_DATASET_RELEASE, GLOBAL_RELEASE, US_DATASET_RELEASE, US_RELEASE, DE_DATASET_RELEASE, DE_RELEASE,
  IS_DATASET_RELEASE, IS_RELEASE, ELEVATION_ORIGIN, GITHUB_ENV, WRANGLER_OUTPUT_FILE_PATH,
} = process.env;
const command = promisify(execFile);
const austrianDataset = { dataset: 'at1', release: DATASET_RELEASE, resolution: 1, verticalDatum: 'EPSG:9274' };
const usDataset = { dataset: 'usgs3dep13', release: US_DATASET_RELEASE, resolution: 10 };
const globalDataset = { dataset: 'glo30', release: GLOBAL_DATASET_RELEASE, resolution: 30, verticalDatum: 'EPSG:3855' };
const germanDatasets = [
  { dataset: 'de-dgm025', release: DE_DATASET_RELEASE, resolution: 0.25 },
  { dataset: 'de-dgm1', release: DE_DATASET_RELEASE, resolution: 1 },
];
const icelandDataset = { dataset: 'is-dem', release: IS_DATASET_RELEASE, resolution: 10, verticalDatum: 'EPSG:8089' };
const releaseBindings = { DATASET_RELEASE, GLOBAL_DATASET_RELEASE, US_DATASET_RELEASE, DE_DATASET_RELEASE, IS_DATASET_RELEASE };

async function cloudflare(path) {
  assert.match(CLOUDFLARE_ACCOUNT_ID ?? '', /^[\da-f]{32}$/, 'Missing Cloudflare account credentials.');
  assert.ok(CLOUDFLARE_API_TOKEN, 'Missing scoped Worker token.');
  const worker = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/scripts/elevation`;
  const response = await fetch(worker + path, {
    headers: { Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`, Accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200, `Could not read Worker ${path} (HTTP ${response.status}).`);
  const payload = await response.json();
  assert.equal(payload.success, true);
  return payload.result;
}

async function activeReleases() {
  const settings = await cloudflare('/settings');
  assert.ok(Array.isArray(settings?.bindings), 'Worker settings did not contain a binding list.');
  return new Map(settings.bindings.filter(({ type }) => type === 'plain_text').map(({ name, text }) => [name, text]));
}

async function selectReleases(operation) {
  if (operation === 'sample') return;
  const active = await activeReleases();
  const overlays = [
    { binding: 'GLOBAL_DATASET_RELEASE', release: GLOBAL_RELEASE, activate: ['global', 'us', 'is'].includes(operation) },
    { binding: 'US_DATASET_RELEASE', release: US_RELEASE, activate: operation === 'us' },
    { binding: 'DE_DATASET_RELEASE', release: DE_RELEASE, activate: operation === 'de' },
    { binding: 'IS_DATASET_RELEASE', release: IS_RELEASE, activate: operation === 'is' },
  ];
  for (const { binding, release, activate } of overlays) {
    if (activate) assert.ok(release, `Missing release for ${binding}.`);
    const selected = activate ? release : active.get(binding);
    if (selected === undefined) continue;
    assert.equal(selected, release, `Unexpected ${binding}. Verify its release before deploying.`);
    await appendFile(GITHUB_ENV, `${binding}=${selected}\n`);
  }
}

function verifyDataset(actual, expected) {
  for (const [field, value] of Object.entries(expected)) assert.equal(actual[field], value, `Unexpected ${field}.`);
}

function verifyMetadata(metadata) {
  const austria = { ...austrianDataset, scope: DATASET_SCOPE };
  const expected = [austria];
  if (DE_DATASET_RELEASE) {
    const [fine, national] = germanDatasets.map((dataset) => ({
      ...dataset, scope: 'national', verticalDatum: 'source-defined',
    }));
    expected.unshift(fine);
    expected.push(national);
  }
  if (US_DATASET_RELEASE) expected.push({ ...usDataset, scope: 'national' });
  if (IS_DATASET_RELEASE) expected.push({ ...icelandDataset, scope: 'national' });
  if (GLOBAL_DATASET_RELEASE) expected.push({ ...globalDataset, scope: 'global' });
  assert.equal(metadata.datasets.length, expected.length);
  assert.deepEqual(metadata.dataset, metadata.datasets.find(({ id }) => id === austrianDataset.dataset));
  for (const [index, { dataset: id, ...properties }] of expected.entries()) {
    verifyDataset(metadata.datasets[index], { id, ...properties });
  }
  if (DE_DATASET_RELEASE) {
    for (const { dataset, resolution } of germanDatasets) {
      const { sources } = metadata.datasets.find(({ id }) => id === dataset);
      assert.equal(sources.length, resolution === 0.25 ? 1 : 16, `Unexpected German source count for ${dataset}.`);
    }
  }
}

function checkElevation(result, expected, tolerance) {
  assert.ok(Number.isFinite(result.elevation) && Math.abs(result.elevation - expected) <= tolerance,
    `Unexpected elevation at ${result.latitude}, ${result.longitude}. Got ${result.elevation}, expected ${expected} ± ${tolerance} m.`);
}

async function verifyClientCache(request, path, original, policy) {
  const etag = original.headers.get('ETag');
  const generation = original.headers.get('X-Elevation-Generation');
  assert.equal(original.headers.get('Cache-Control'), policy);
  assert.match(etag ?? '', /^W\/"[a-f0-9]{64}"$/);
  assert.match(generation ?? '', /^[a-f0-9]{64}$/);
  const cached = await request(path, { headers: { 'If-None-Match': etag } });
  assert.equal(cached.status, 304, `Conditional GET failed for ${path}.`);
  assert.equal(await cached.text(), '');
  assert.equal(cached.headers.get('ETag'), etag);
  assert.equal(cached.headers.get('Cache-Control'), policy);
  assert.equal(cached.headers.get('X-Elevation-Generation'), generation);
}

function verifyGermanLookup(result, {
  name, location, sourceId, horizontalCrs, elevation, tolerance = 0.02, resolution = 1, verticalDatum = 'EPSG:7837',
}) {
  const dataset = germanDatasets.find((candidate) => candidate.resolution === resolution);
  verifyDataset(result, { ...dataset, ...location, unit: 'm', sourceId, horizontalCrs, verticalDatum });
  checkElevation(result, elevation, tolerance);
  console.log(`Verified ${name} at ${result.elevation} m (${result.sourceId}, ${result.resolution} m grid, ${result.verticalDatum}).`);
}

async function verifyLookups(request) {
  const vienna = { latitude: 48.2082, longitude: 16.3738 };
  const berlin = { latitude: 52.52, longitude: 13.405 };
  const munich = { latitude: 48.1351, longitude: 11.582 };
  const antarctica = { latitude: -89.5, longitude: -177.5 };
  const ocean = { latitude: 0.1, longitude: -140.1 };
  const icelandCoast = { latitude: 64.2, longitude: -21.95 };
  const icelandChecks = IS_DATASET_RELEASE ? [
    // Samples read from the native Mapterhorn TIFF.
    { name: 'Reykjavík', location: { latitude: 64.1466, longitude: -21.9426 }, elevation: 3.45 },
    { name: 'Askja', location: { latitude: 65.04918, longitude: -16.72426 }, elevation: 1100.08 },
    { name: 'Gullfoss', location: { latitude: 64.3276, longitude: -20.1218 }, elevation: 209.91 },
    { name: 'Akureyri', location: { latitude: 65.6885, longitude: -18.1262 }, elevation: 53.77 },
  ] : [];
  const germanChecks = DE_DATASET_RELEASE ? [
    // Sample centres from exact byte ranges of the original Mapterhorn TIFFs.
    { name: 'Berlin DGM1 archive sample', location: { latitude: 52.4541981388, longitude: 13.2487422553 }, sourceId: 'deberlin', horizontalCrs: 'EPSG:25833', elevation: 45.67 },
    { name: 'Hamburg DGM1 archive sample', location: { latitude: 53.6304061027, longitude: 10.1341799345 }, sourceId: 'dehamburg', horizontalCrs: 'EPSG:25832', elevation: 34.65 },
    { name: 'Baden-Württemberg DGM025 archive sample', location: { latitude: 48.6129677864, longitude: 9.3730980622 }, sourceId: 'debw025', horizontalCrs: 'EPSG:25832', elevation: 298.56, resolution: 0.25 },
    { name: 'Baden-Württemberg DGM1 beyond DGM025 coverage', location: { latitude: 48.046594936, longitude: 9.207974716 }, sourceId: 'debw', horizontalCrs: 'EPSG:25832', elevation: 632.88, tolerance: 0.2 },
    { name: 'Schleswig-Holstein DGM1 archive sample', location: { latitude: 54.815395055, longitude: 8.260838103 }, sourceId: 'desh', horizontalCrs: 'EPSG:25832', elevation: -0.25, verticalDatum: 'EPSG:5783' },
  ] : [];
  const usFallbackChecks = US_DATASET_RELEASE && GLOBAL_DATASET_RELEASE ? [
    // The 3DEP sheet has a NoData cell here. The Copernicus sheet records sea level.
    { name: 'waters off St. Lawrence Island', location: { latitude: 63.84, longitude: -171.99 }, elevation: 0 },
    { name: 'Calgary', location: { latitude: 51.045, longitude: -114.057 }, elevation: 1050.22 },
  ] : [];
  const usChecks = US_DATASET_RELEASE ? [
    { name: 'New Orleans', location: { latitude: 29.9511, longitude: -90.0715 }, elevation: 0.36, verticalDatum: 'EPSG:5703' },
    { name: 'Empire State Building', location: { latitude: 40.7484, longitude: -73.9857 }, elevation: 14.57, verticalDatum: 'EPSG:5703' },
    { name: 'Willis Tower', location: { latitude: 41.8789, longitude: -87.6359 }, elevation: 180.93, verticalDatum: 'EPSG:5703' },
    { name: 'Waikiki', location: { latitude: 21.2766, longitude: -157.8253 }, elevation: 3.05, verticalDatum: 'source-defined' },
    { name: 'Denali', location: { latitude: 63.0695, longitude: -151.0074 }, elevation: 6146.76, verticalDatum: 'source-defined' },
    { name: 'Fort Yukon', location: { latitude: 66.565, longitude: -145.273 }, elevation: 134.67, verticalDatum: 'source-defined' },
  ] : [];
  const pointPath = `/api/elevation?lat=${vienna.latitude}&lon=${vienna.longitude}`;
  const pointResponse = await request(pointPath);
  assert.equal(pointResponse.status, 200, 'Vienna lookup failed.');
  const point = await pointResponse.json();
  verifyDataset(point, { ...austrianDataset, ...vienna, unit: 'm', elevation: 171.7 });
  await verifyClientCache(request, pointPath, pointResponse, 'private, max-age=60, must-revalidate');

  const batchLocations = GLOBAL_DATASET_RELEASE ? [berlin, vienna, ocean, antarctica, munich] : [berlin, vienna];
  const firstUs = batchLocations.length;
  batchLocations.push(...usChecks.map(({ location }) => location));
  const firstUsFallback = batchLocations.length;
  batchLocations.push(...usFallbackChecks.map(({ location }) => location));
  const firstGermany = batchLocations.length;
  batchLocations.push(...germanChecks.map(({ location }) => location));
  const firstIceland = batchLocations.length;
  batchLocations.push(...icelandChecks.map(({ location }) => location));
  if (IS_DATASET_RELEASE) batchLocations.push(icelandCoast);
  const batchResponse = await request('/api/elevation', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ locations: batchLocations }),
  });
  assert.equal(batchResponse.status, 200, 'Batch lookup failed.');
  assert.equal(batchResponse.headers.get('Cache-Control'), 'no-store');
  const { results } = await batchResponse.json();
  assert.equal(results.length, batchLocations.length);
  assert.deepEqual(results[1], point);
  for (const [index, { name, location, elevation, verticalDatum }] of usChecks.entries()) {
    const result = results[firstUs + index];
    verifyDataset(result, { ...usDataset, ...location, unit: 'm', verticalDatum });
    checkElevation(result, elevation, 0.02);
    console.log(`Verified ${name} at ${result.elevation} m (${result.dataset}, ${result.resolution} m grid, ${result.verticalDatum}).`);
  }
  for (const [index, { name, location, elevation }] of usFallbackChecks.entries()) {
    const result = results[firstUsFallback + index];
    verifyDataset(result, { ...globalDataset, ...location, unit: 'm' });
    checkElevation(result, elevation, 0.02);
    console.log(`Verified global fallback for ${name} at ${result.elevation} m.`);
  }
  for (const [index, check] of germanChecks.entries()) verifyGermanLookup(results[firstGermany + index], check);
  for (const [index, { name, location, elevation }] of icelandChecks.entries()) {
    const result = results[firstIceland + index];
    verifyDataset(result, { ...icelandDataset, ...location, unit: 'm', sourceId: 'is', horizontalCrs: 'EPSG:8088' });
    checkElevation(result, elevation, 0.02);
    console.log(`Verified ${name} at ${result.elevation} m (Iceland 10 m grid, ${result.verticalDatum}).`);
  }
  if (IS_DATASET_RELEASE) {
    // The local Icelandic model has NoData at this coastal point.
    const fallback = results[firstIceland + icelandChecks.length];
    if (GLOBAL_DATASET_RELEASE) {
      verifyDataset(fallback, { ...globalDataset, ...icelandCoast, unit: 'm' });
      checkElevation(fallback, 0, 0.02);
      console.log(`Verified global fallback at the Icelandic coast at ${fallback.elevation} m.`);
    } else {
      assert.equal(fallback.error?.code, 'NO_DATA');
    }
  }
  if (DE_DATASET_RELEASE) {
    verifyGermanLookup(results[0], {
      name: 'Berlin centre', location: berlin, sourceId: 'deberlin', horizontalCrs: 'EPSG:25833', elevation: 35.55, tolerance: 1,
    });
  }
  if (!GLOBAL_DATASET_RELEASE) {
    if (!DE_DATASET_RELEASE) assert.equal(results[0].error?.code, 'NO_DATA');
    return;
  }
  assert.equal(results[2].error?.code, 'NO_DATA');
  verifyDataset(results[3], { ...globalDataset, ...antarctica, unit: 'm' });
  checkElevation(results[3], 2895.53, 0.02);
  if (DE_DATASET_RELEASE) {
    verifyGermanLookup(results[4], {
      name: 'Munich centre', location: munich, sourceId: 'debayern', horizontalCrs: 'EPSG:25832', elevation: 513.52, tolerance: 1,
    });
  } else {
    verifyDataset(results[0], { ...globalDataset, ...berlin, unit: 'm' });
    checkElevation(results[0], 38.72, 0.02);
    verifyDataset(results[4], { ...globalDataset, ...munich, unit: 'm' });
    checkElevation(results[4], 515.87, 0.02);
  }
}

async function readR2(operation, key, ...range) {
  try {
    const args = ['scripts/data/read_smoke_r2.py', operation, key, ...range.map(String)];
    const { stdout } = await command('python', args, { encoding: 'buffer', timeout: 45_000, maxBuffer: 1_100_000 });
    return stdout;
  } catch (error) {
    const detail = error.stderr?.toString().trim() || (error.killed ? 'Command timed out.' : 'Command failed.');
    console.error(`R2 smoke test ${operation} failed for ${key}: ${detail}`);
    throw error;
  }
}

async function verifyPrivateRaster() {
  const { default: worker } = await import('../src/worker/index.ts');
  const sizes = new Map();
  const bucket = {
    async get(key, options) {
      assert.match(key, /^[a-z0-9][a-z0-9/_.-]+$/);
      assert.ok(Object.values(releaseBindings).some((release) => release && key.startsWith(`${release}/`)));
      if (!sizes.has(key)) {
        const size = Number((await readR2('stat', key)).toString().trim());
        assert.ok(Number.isSafeInteger(size) && size > 0, `Missing R2 object ${key}.`);
        sizes.set(key, size);
      }
      const size = sizes.get(key);
      const { offset, length } = options?.range ?? { offset: 0, length: size };
      const count = Math.min(length, size - offset);
      assert.ok(count > 0 && count <= 1_000_000, `Invalid smoke test range for ${key}.`);
      const bytes = await readR2('range', key, offset, count, size);
      assert.equal(bytes.byteLength, count);
      return { size, body: new Blob([bytes]).stream() };
    },
  };
  const environment = {
    ...releaseBindings, TERRAIN: bucket, API_RATE: { limit: async () => ({ success: true }) },
  };
  const request = (path, init) => worker.fetch(new Request(new URL(path, ELEVATION_ORIGIN), init), environment, { waitUntil() {} });
  const metadata = await request('/api');
  assert.equal(metadata.status, 200, 'Metadata lookup against R2 failed.');
  verifyMetadata(await metadata.json());
  await verifyClientCache(request, '/api', metadata, 'private, no-cache');
  await verifyLookups(request);
  console.log('Verified private client cache headers and 304 responses for metadata and elevation.');
  console.log('Verified the Worker API against the private R2 release data.');
}

async function verifyDeployment() {
  const output = (await readFile(WRANGLER_OUTPUT_FILE_PATH, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const version = output.findLast(({ type, worker_name }) => type === 'deploy' && worker_name === 'elevation')?.version_id;
  assert.match(version ?? '', /^[\da-f-]{36}$/, 'No version ID in the Wrangler deployment output.');
  const { deployments } = await cloudflare('/deployments');
  assert.deepEqual(deployments?.[0]?.versions, [{ version_id: version, percentage: 100 }], 'Unexpected active Worker version.');
  const releases = await activeReleases();
  for (const [binding, expected] of Object.entries(releaseBindings)) assert.equal(releases.get(binding), expected);
  console.log(`Verified Cloudflare Worker deployment ${version} at 100% of traffic.`);

  const request = (path, init) => fetch(new URL(path, ELEVATION_ORIGIN), {
    ...init, headers: { Accept: 'application/json', ...init?.headers },
    redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  let lastStatus;
  for (let attempt = 0; attempt < 12; attempt++) {
    const response = await request('/api');
    if (response.status === 403 && response.headers.get('cf-mitigated') === 'challenge') {
      await response.body?.cancel();
      console.log('::warning::Cloudflare challenged the public API check. The active Worker and private R2 API checks passed.');
      return;
    }
    lastStatus = response.status;
    if (response.ok) {
      const metadata = await response.json();
      if (metadata.dataset?.release === DATASET_RELEASE &&
          metadata.datasets?.find(({ id }) => id === 'glo30')?.release === GLOBAL_DATASET_RELEASE &&
          metadata.datasets?.find(({ id }) => id === 'usgs3dep13')?.release === US_DATASET_RELEASE &&
          metadata.datasets?.find(({ id }) => id === 'de-dgm1')?.release === DE_DATASET_RELEASE &&
          metadata.datasets?.find(({ id }) => id === 'is-dem')?.release === IS_DATASET_RELEASE) {
        verifyMetadata(metadata);
        await verifyClientCache(request, '/api', response, 'private, no-cache');
        await verifyLookups(request);
        console.log(`Verified the public API on ${ELEVATION_ORIGIN}.`);
        return;
      }
    } else await response.body?.cancel();
    await sleep(5000);
  }
  assert.fail(`Public release verification failed (last HTTP status ${lastStatus}).`);
}

const [step, operation] = process.argv.slice(2);
if (step === 'select') await selectReleases(operation);
else if (step === 'raster') await verifyPrivateRaster();
else if (step === 'deployed') await verifyDeployment();
else throw new Error('Expected select, raster, or deployed.');
