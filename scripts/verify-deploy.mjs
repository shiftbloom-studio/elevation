import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const {
  CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, DATASET_SCOPE, DATASET_RELEASE,
  GLOBAL_DATASET_RELEASE, GLOBAL_RELEASE, US_DATASET_RELEASE, US_RELEASE, ELEVATION_ORIGIN, GITHUB_ENV, WRANGLER_OUTPUT_FILE_PATH,
} = process.env;
const command = promisify(execFile);
const austrianDataset = { dataset: 'at1', release: DATASET_RELEASE, resolution: 1, verticalDatum: 'EPSG:9274' };
const usDataset = { dataset: 'usgs3dep13', release: US_DATASET_RELEASE, resolution: 10 };
const globalDataset = { dataset: 'glo30', release: GLOBAL_DATASET_RELEASE, resolution: 30, verticalDatum: 'EPSG:3855' };
const releaseBindings = { DATASET_RELEASE, GLOBAL_DATASET_RELEASE, US_DATASET_RELEASE };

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
  const global = operation === 'global' || operation === 'us' ? GLOBAL_RELEASE : active.get('GLOBAL_DATASET_RELEASE');
  const us = operation === 'us' ? US_RELEASE : active.get('US_DATASET_RELEASE');
  if (global !== undefined) {
    assert.equal(global, GLOBAL_RELEASE, 'Unexpected global release. Verify it before deploying.');
    await appendFile(GITHUB_ENV, `GLOBAL_DATASET_RELEASE=${global}\n`);
  }
  if (us !== undefined) {
    assert.equal(us, US_RELEASE, 'Unexpected US release. Verify it before deploying.');
    await appendFile(GITHUB_ENV, `US_DATASET_RELEASE=${us}\n`);
  }
}

function verifyDataset(actual, expected) {
  for (const [field, value] of Object.entries(expected)) assert.equal(actual[field], value, `Unexpected ${field}.`);
}

function verifyMetadata(metadata) {
  const expected = [{ ...austrianDataset, scope: DATASET_SCOPE }];
  if (US_DATASET_RELEASE) expected.push({ ...usDataset, scope: 'national' });
  if (GLOBAL_DATASET_RELEASE) expected.push({ ...globalDataset, scope: 'global' });
  assert.equal(metadata.datasets.length, expected.length);
  assert.deepEqual(metadata.dataset, metadata.datasets[0]);
  for (const [index, { dataset: id, ...properties }] of expected.entries()) {
    verifyDataset(metadata.datasets[index], { id, ...properties });
  }
}

function checkElevation(result, expected, tolerance) {
  assert.ok(Number.isFinite(result.elevation) && Math.abs(result.elevation - expected) <= tolerance,
    `Unexpected elevation at ${result.latitude}, ${result.longitude}. Got ${result.elevation}, expected ${expected} ± ${tolerance} m.`);
}

async function verifyLookups(request) {
  const vienna = { latitude: 48.2082, longitude: 16.3738 };
  const berlin = { latitude: 52.52, longitude: 13.405 };
  const munich = { latitude: 48.1351, longitude: 11.582 };
  const antarctica = { latitude: -89.5, longitude: -177.5 };
  const ocean = { latitude: 0.1, longitude: -140.1 };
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
  const pointResponse = await request(`/api/elevation?lat=${vienna.latitude}&lon=${vienna.longitude}`);
  assert.equal(pointResponse.status, 200, 'Vienna lookup failed.');
  const point = await pointResponse.json();
  verifyDataset(point, { ...austrianDataset, ...vienna, unit: 'm', elevation: 171.7 });

  const batchLocations = GLOBAL_DATASET_RELEASE ? [berlin, vienna, ocean, antarctica, munich] : [berlin, vienna];
  const firstUs = batchLocations.length;
  batchLocations.push(...usChecks.map(({ location }) => location));
  const firstUsFallback = batchLocations.length;
  batchLocations.push(...usFallbackChecks.map(({ location }) => location));
  const batchResponse = await request('/api/elevation', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ locations: batchLocations }),
  });
  assert.equal(batchResponse.status, 200, 'Batch lookup failed.');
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
  if (!GLOBAL_DATASET_RELEASE) {
    assert.equal(results[0].error?.code, 'NO_DATA');
    return;
  }
  verifyDataset(results[0], { ...globalDataset, ...berlin, unit: 'm' });
  checkElevation(results[0], 38.72, 0.02);
  assert.equal(results[2].error?.code, 'NO_DATA');
  verifyDataset(results[3], { ...globalDataset, ...antarctica, unit: 'm' });
  checkElevation(results[3], 2895.53, 0.02);
  verifyDataset(results[4], { ...globalDataset, ...munich, unit: 'm' });
  checkElevation(results[4], 515.87, 0.02);
}

async function rclone(...args) {
  const { stdout } = await command('rclone', args, { encoding: 'buffer', timeout: 45_000, maxBuffer: 1_100_000 });
  return stdout;
}

async function verifyPrivateRaster() {
  const { default: worker } = await import('../src/worker/index.ts');
  const sizes = new Map();
  const bucket = {
    async get(key, options) {
      assert.match(key, /^[a-z0-9][a-z0-9/_.-]+$/);
      assert.ok(Object.values(releaseBindings).some((release) => release && key.startsWith(`${release}/`)));
      const path = `elevation:elevation-at/${key}`;
      if (!sizes.has(key)) {
        const stat = JSON.parse(await rclone('lsjson', '--stat', path));
        assert.ok(!stat.IsDir && Number.isSafeInteger(stat.Size) && stat.Size > 0, `Missing R2 object ${key}.`);
        sizes.set(key, stat.Size);
      }
      const size = sizes.get(key);
      const { offset, length } = options?.range ?? { offset: 0, length: size };
      const count = Math.min(length, size - offset);
      assert.ok(count > 0 && count <= 1_000_000, `Invalid smoke test range for ${key}.`);
      const bytes = await rclone('cat', '--offset', String(offset), '--count', String(count), path);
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
  await verifyLookups(request);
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
          metadata.datasets?.find(({ id }) => id === 'usgs3dep13')?.release === US_DATASET_RELEASE) {
        verifyMetadata(metadata);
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
