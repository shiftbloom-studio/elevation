import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const {
  CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, DATASET_SCOPE, DATASET_RELEASE,
  GLOBAL_DATASET_RELEASE, GLOBAL_RELEASE, US_DATASET_RELEASE, US_RELEASE, DE_DATASET_RELEASE, DE_RELEASE,
  IS_DATASET_RELEASE, IS_RELEASE, MAPTERHORN_DATASET_RELEASE, MAPTERHORN_RELEASE,
  ELEVATION_ORIGIN, GITHUB_ENV, WRANGLER_OUTPUT_FILE_PATH,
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
const releaseBindings = {
  DATASET_RELEASE, GLOBAL_DATASET_RELEASE, US_DATASET_RELEASE, DE_DATASET_RELEASE, IS_DATASET_RELEASE, MAPTERHORN_DATASET_RELEASE,
};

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
    { binding: 'GLOBAL_DATASET_RELEASE', release: GLOBAL_RELEASE, activate: ['global', 'us', 'is', 'regional'].includes(operation) },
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
  const regional = operation === 'regional' ? MAPTERHORN_RELEASE : active.get('MAPTERHORN_DATASET_RELEASE');
  if (operation === 'regional' || regional !== undefined) {
    assert.match(regional ?? '', /^mapterhorn-regional-[a-z0-9][a-z0-9-]{0,42}$/, 'Invalid regional Mapterhorn release.');
    await appendFile(GITHUB_ENV, `MAPTERHORN_DATASET_RELEASE=${regional}\n`);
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
  const regional = MAPTERHORN_DATASET_RELEASE ? metadata.datasets.filter(({ release }) => release === MAPTERHORN_DATASET_RELEASE) : [];
  const existing = metadata.datasets.filter((dataset) => !regional.includes(dataset));
  assert.equal(existing.length, expected.length);
  assert.deepEqual(metadata.dataset, metadata.datasets.find(({ id }) => id === austrianDataset.dataset));
  for (const [index, { dataset: id, ...properties }] of expected.entries()) {
    verifyDataset(existing[index], { id, ...properties });
  }
  if (DE_DATASET_RELEASE) {
    for (const { dataset, resolution } of germanDatasets) {
      const { sources } = metadata.datasets.find(({ id }) => id === dataset);
      assert.equal(sources.length, resolution === 0.25 ? 1 : 16, `Unexpected German source count for ${dataset}.`);
    }
  }
  const regionalSources = new Map();
  if (MAPTERHORN_DATASET_RELEASE) {
    assert.ok(regional.length > 0, 'Regional Mapterhorn datasets are missing from the metadata.');
    for (const dataset of regional) {
      assert.equal(dataset.source, 'Mapterhorn');
      assert.ok(typeof dataset.resolution === 'number' && dataset.resolution > 0);
      assert.equal(dataset.scope, 'regional');
      assert.equal(dataset.id, `mapterhorn-${String(dataset.resolution).replace('.', '-')}m`);
      assert.ok(Array.isArray(dataset.sources) && dataset.sources.length > 0);
      for (const source of dataset.sources) {
        assert.match(source.id ?? '', /^[a-z0-9]+$/);
        assert.ok(source.producer && source.attribution && source.verticalDatum);
        const levels = regionalSources.get(source.id) ?? new Map();
        levels.set(dataset.resolution, dataset.id);
        regionalSources.set(source.id, levels);
      }
    }
    console.log(`Verified ${regionalSources.size} regional Mapterhorn sources in the API metadata.`);
  }
  return regionalSources;
}

function checkElevation(result, expected, tolerance) {
  assert.ok(Number.isFinite(result.elevation) && Math.abs(result.elevation - expected) <= tolerance,
    `Unexpected elevation at ${result.latitude}, ${result.longitude}. Got ${result.elevation}, expected ${expected} ± ${tolerance} m.`);
}

function verifyRegionalResult(result, location, regionalSources) {
  const dataset = regionalSources.get(result.sourceId)?.get(result.resolution);
  assert.ok(dataset, `Unlisted Mapterhorn source ${result.sourceId} at ${result.resolution} m.`);
  verifyDataset(result, { ...location, dataset, unit: 'm', release: MAPTERHORN_DATASET_RELEASE });
  assert.ok(Number.isFinite(result.elevation) && result.horizontalCrs && result.verticalDatum);
}

function verifyFinerRegional(result, location, previousResolution, regionalSources) {
  if (!MAPTERHORN_DATASET_RELEASE || result.release !== MAPTERHORN_DATASET_RELEASE) return false;
  verifyRegionalResult(result, location, regionalSources);
  assert.ok(result.resolution < previousResolution, 'The regional raster must improve this point’s resolution.');
  return true;
}

async function verifyRegionalLookups(request, regionalSources) {
  const referenceCells = JSON.parse(await readFile(new URL('./data/recovery-reference-cells.json', import.meta.url), 'utf8'));
  // Samples read at native cell centers from original Mapterhorn archive members.
  const checks = [
    { sourceId: "se", latitude: 55.4062667465, longitude: 12.8727687522, elevation: 5.32, resolution: 1.0, horizontalCrs: "EPSG:3006" },
    { sourceId: "nz", latitude: -42.6327359354, longitude: 173.2924243307, elevation: 163.35, resolution: 1.0, horizontalCrs: "EPSG:2193" },
    { sourceId: "us1dc", latitude: 45.9103626711, longitude: -118.3539648198, elevation: 441.82, resolution: 1, horizontalCrs: "EPSG:26911" },
    { sourceId: "us1ec", latitude: 43.1116935052, longitude: -109.0950404591, elevation: 1995.16, resolution: 1, horizontalCrs: "EPSG:26912" },
    { sourceId: "us1fa", latitude: 35.1967987884, longitude: -104.5057782307, elevation: 1421.71, resolution: 1, horizontalCrs: "EPSG:26913" },
    { sourceId: "us1fc", latitude: 47.6212488631, longitude: -106.2644446032, elevation: 677.1, resolution: 1, horizontalCrs: "EPSG:26913" },
    { sourceId: "us1kb", latitude: 40.7671725977, longitude: -72.9266412789, elevation: 10.67, resolution: 1, horizontalCrs: "EPSG:26918" },
    { sourceId: "us1gc", latitude: 43.8458509448, longitude: -98.3158809296, elevation: 412.76, resolution: 1, horizontalCrs: "EPSG:26914" },
    { sourceId: "us1hc", latitude: 46.6341818964, longitude: -92.0202789794, elevation: 209.77, resolution: 1, horizontalCrs: "EPSG:26915" },
    { sourceId: "us1cb", latitude: 42.5800906041, longitude: -121.7205919484, elevation: 1307.36, resolution: 1, horizontalCrs: "EPSG:26910" },
    { sourceId: "us1ea", latitude: 34.1894121305, longitude: -108.9924928535, elevation: 2298.85, resolution: 1, horizontalCrs: "EPSG:26912" },
    { sourceId: "es2a", latitude: 42.2071204777, longitude: 0.226381377, elevation: 448.65, resolution: 2, horizontalCrs: "EPSG:4326" },
    { sourceId: "fi", latitude: 61.7778431813, longitude: 27.9458659995, elevation: 116.83, resolution: 2.0, horizontalCrs: "EPSG:3067" },
    { sourceId: "swissalti3d", latitude: 46.4117936489, longitude: 6.4827051547, elevation: 372.12, resolution: 0.5, horizontalCrs: "EPSG:2056" },
    { sourceId: "us1da", latitude: 35.9341750023, longitude: -115.8093443343, elevation: 904.2, resolution: 1, horizontalCrs: "EPSG:26911" },
    { sourceId: "pl1", latitude: 52.4062479644, longitude: 15.6406317457, elevation: 62.97, resolution: 1.0, horizontalCrs: "EPSG:2180" },
    { sourceId: "esmdt50b", latitude: 38.0728840716, longitude: -6.3333728887, elevation: 744.71, resolution: 0.5, horizontalCrs: "EPSG:3041" },
    { sourceId: "us1ic", latitude: 45.2935910317, longitude: -84.7158408992, elevation: 321.81, resolution: 1, horizontalCrs: "EPSG:26916" },
    { sourceId: "us1lc", latitude: 45.7318460562, longitude: -70.2211174666, elevation: 497.25, resolution: 1, horizontalCrs: "EPSG:26919" },
    { sourceId: "us1cc", latitude: 44.184718673, longitude: -123.4692212758, elevation: 360.01, resolution: 1.0, horizontalCrs: "EPSG:26910" },
    { sourceId: "frrgealti1guiana", latitude: 4.6062274775, longitude: -53.1587458885, elevation: 97.0, resolution: 1.0, horizontalCrs: "EPSG:2972" },
    { sourceId: 'aalv', latitude: 56.8953318158, longitude: 24.619949775, elevation: 41.48, resolution: 20, horizontalCrs: 'EPSG:3059' },
    { sourceId: 'aatw', latitude: 23.5992281325, longitude: 121.0129343043, elevation: 1434.74, resolution: 20 },
    { sourceId: 'at10', latitude: 46.5110157204, longitude: 14.8201204402, elevation: 1081.93, resolution: 10, horizontalCrs: 'EPSG:31287' },
    { sourceId: 'atburgenland', latitude: 47.7965640204, longitude: 17.0748042328, elevation: 118.72, resolution: 5 },
    { sourceId: 'dkfaroe', latitude: 61.8508804677, longitude: -6.8642371525, elevation: 250.38, resolution: 10, horizontalCrs: 'EPSG:5316' },
    { sourceId: 'ptmadeira', latitude: 32.7533456963, longitude: -16.9598329256, elevation: 1099.90, resolution: 10, horizontalCrs: 'EPSG:3061' },
    { sourceId: 'rw', latitude: -1.9430526496, longitude: 29.8725734519, elevation: 1608, resolution: 10, horizontalCrs: 'EPSG:3857' },
    { sourceId: 'nlcaribischa', latitude: 17.6320099698, longitude: -63.2347894356, elevation: 577.93, resolution: 0.5, horizontalCrs: 'EPSG:32620' },
    { sourceId: 'nlcaribischc', latitude: 12.2984100758, longitude: -68.3722436192, elevation: 10.74, resolution: 0.5, horizontalCrs: 'EPSG:32618' },
    { sourceId: 'nlahn5lowresfilled', latitude: 53.4052333944, longitude: 5.3825848063, elevation: 3.38, resolution: 5, horizontalCrs: 'EPSG:28992' },
    { sourceId: 'frrgealti1mayotte', latitude: -12.8495491771, longitude: 45.096768522, elevation: -0.67, resolution: 1, horizontalCrs: 'EPSG:4471' },
    { sourceId: 'frrgealti1stpm', latitude: 47.1361425519, longitude: -56.3472423463, elevation: 118.38, resolution: 1, horizontalCrs: 'EPSG:4467' },
    { sourceId: 'au5a', latitude: -12.2008395749, longitude: 96.8603473756, elevation: 2.19, resolution: 5, horizontalCrs: 'EPSG:6737' },
    { sourceId: 'au5b', latitude: -10.4931195618, longitude: 105.6260036086, elevation: 198.99, resolution: 5, horizontalCrs: 'EPSG:28348' },
    { sourceId: 'au5d', latitude: -33.8383412715, longitude: 121.835572168, elevation: 1.25, resolution: 5, horizontalCrs: 'EPSG:28351' },
    { sourceId: 'au5e', latitude: -12.6047290545, longitude: 130.9366648414, elevation: -0.81, resolution: 5, horizontalCrs: 'EPSG:28352' },
    { sourceId: 'au5f', latitude: -12.2225258207, longitude: 132.3282823708, elevation: 2.88, resolution: 5, horizontalCrs: 'EPSG:28353' },
    { sourceId: 'cy', latitude: 34.9704334734, longitude: 32.4661095686, elevation: 213.15, resolution: 1, horizontalCrs: 'EPSG:4258' },
    { sourceId: 'cz', latitude: 50.0755085657, longitude: 14.4378066598, elevation: 247.58, resolution: 5, horizontalCrs: 'EPSG:3045' },
    { sourceId: 'dk', latitude: 56.7309702187, longitude: 8.6322683809, elevation: 14.79, resolution: 0.4, horizontalCrs: 'EPSG:25832' },
    { sourceId: 'es2b', latitude: 41.5552490378, longitude: -5.7671436571, elevation: 691.80, resolution: 2, horizontalCrs: 'EPSG:25830' },
    { sourceId: 'frhd2154e', latitude: 41.6345686166, longitude: 9.0330747955, elevation: 384.83, resolution: 0.5, horizontalCrs: 'EPSG:2154' },
    { sourceId: 'itsicily', latitude: 37.18509690630633, longitude: 13.957416769202194, elevation: 171.34, resolution: 2, horizontalCrs: 'EPSG:25833' },
    { sourceId: 'ro', latitude: 46.4277244561, longitude: 22.4695770745, elevation: 458.03, resolution: 1, horizontalCrs: 'EPSG:3844' },
    { sourceId: 'si', latitude: 46.2495481825, longitude: 13.4372204351, elevation: 439.96, resolution: 1, horizontalCrs: 'EPSG:3794' },
    { sourceId: 'es5d', latitude: 28.5169672195, longitude: -13.9749842484, elevation: 409.86, resolution: 5, horizontalCrs: 'EPSG:25828' },
    { sourceId: 'itsardegnaurban', latitude: 40.854015703, longitude: 8.9573776771, elevation: 128.48, resolution: 1, horizontalCrs: 'EPSG:32632' },
    { sourceId: 'pl5', latitude: 52.8106192229, longitude: 20.0857444447, elevation: 108.91, resolution: 5, horizontalCrs: 'EPSG:2180' },
    { sourceId: 'pt', latitude: 38.1318232949, longitude: -7.7624189192, elevation: 149.08, resolution: 0.5, horizontalCrs: 'EPSG:3763' },
    { sourceId: 'us1kc', latitude: 44.8382473089, longitude: -74.8102085146, elevation: 83.45, resolution: 1, horizontalCrs: 'EPSG:26918' },
    // Both 2013 and 2020 USGS rasters cover this point. The 2020 survey takes priority.
    { sourceId: 'us1fb', latitude: 39.7631695, longitude: -104.9835772, elevation: 1581.80, resolution: 1, horizontalCrs: 'EPSG:26913' },
    { sourceId: 'atkaernten', latitude: 46.9721017671, longitude: 12.9219635303, elevation: 1844.35, resolution: 0.5, horizontalCrs: 'EPSG:31255' },
    { sourceId: 'atoberoesterreich', latitude: 48.1026479296, longitude: 12.8038691306, elevation: 502.67, resolution: 0.5, horizontalCrs: 'EPSG:31255' },
    { sourceId: 'atsalzburg', latitude: 47.1938382981, longitude: 12.3924004868, elevation: 2455.42, resolution: 0.5, horizontalCrs: 'EPSG:31258' },
    { sourceId: 'autas', latitude: -43.5296325713, longitude: 146.0703245063, elevation: 320.4, resolution: 2, horizontalCrs: 'EPSG:28355' },
    { sourceId: 'bewallonie', latitude: 50.6540563904, longitude: 3.5675421213, elevation: 53.65, resolution: 0.5, horizontalCrs: 'EPSG:3812' },
    { sourceId: 'nosvalbard', latitude: 78.5324354291, longitude: 17.2066900621, elevation: 691.62, resolution: 5, horizontalCrs: 'EPSG:25833' },
    { sourceId: 'ukengland', latitude: 53.53039929111773, longitude: -2.736152390133053, elevation: 118.17, resolution: 1, horizontalCrs: 'EPSG:27700' },
    { sourceId: 'ukscotland', latitude: 59.849789897896, longitude: -1.317004046693, elevation: 37.38, resolution: 1, horizontalCrs: 'EPSG:27700' },
    { sourceId: 'ukwales', latitude: 51.666574789063, longitude: -4.788417317537, elevation: 106.92, resolution: 1, horizontalCrs: 'EPSG:27700' },
    { sourceId: 'dkgreenland', latitude: 76.3509579568, longitude: -40.7085253227, elevation: 2728.19, resolution: 2, horizontalCrs: 'EPSG:3184' },
    // USGS Humboldt 2021 D21 classic LZW originals, read at native cell centers.
    // These three members use G30D inside an otherwise native-LERC source.
    ...[
      [41.7575516897, -119.1050445679, 1683.65], // x32y463, row 5006, column 5006
      [41.1274458676, -119.0847703813, 1211.63], // x32y456, row 5006, column 5006
      [41.9950193704, -119.2335836372, 1809.36], // x31y466, row 8369, column 5006
    ].map(([latitude, longitude, elevation]) => ({
      sourceId: 'us1db', resolution: 1, horizontalCrs: 'EPSG:26911', verticalDatum: 'source-defined',
      latitude, longitude, elevation, exactCell: true,
    })),
    ...referenceCells,
  ].filter(({ sourceId }) => regionalSources.has(sourceId));
  const sampleBatchSize = 16;
  for (let start = 0; start < checks.length; start += sampleBatchSize) {
    const batch = checks.slice(start, start + sampleBatchSize);
    const response = await request('/api/elevation', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ locations: batch.map(({ latitude, longitude }) => ({ latitude, longitude })) }),
    });
    assert.equal(response.status, 200, 'Regional batch lookup failed.');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const { results } = await response.json();
    assert.equal(results.length, batch.length);
    for (const [index, { sourceId, latitude, longitude, elevation, resolution, horizontalCrs, verticalDatum, exactCell }] of batch.entries()) {
      const result = results[index];
      if (!exactCell && result.sourceId !== sourceId && verifyFinerRegional(result, { latitude, longitude }, resolution, regionalSources)) continue;
      verifyRegionalResult(result, { latitude, longitude }, regionalSources);
      verifyDataset(result, { sourceId, resolution });
      if (horizontalCrs) assert.equal(result.horizontalCrs, horizontalCrs);
      if (verticalDatum) assert.equal(result.verticalDatum, verticalDatum);
      checkElevation(result, elevation, exactCell ? 0 : 0.02);
      console.log(`Verified ${sourceId} at ${result.elevation} m (regional ${resolution} m grid, ${result.verticalDatum}).`);
    }
  }
  if (regionalSources.has('rw')) {
    // At this inland point, the Rwanda product borrows Copernicus cells.
    const location = { latitude: -1.5, longitude: 29.5 };
    const response = await request(`/api/elevation?lat=${location.latitude}&lon=${location.longitude}`);
    assert.equal(response.status, 200, 'Rwanda provenance fallback lookup failed.');
    const result = await response.json();
    verifyDataset(result, { ...globalDataset, ...location, unit: 'm' });
    assert.ok(Number.isFinite(result.elevation));
    console.log(`Verified GLO-30 fallback at the Rwanda provenance-mask gap at ${result.elevation} m.`);
  }
  if (regionalSources.has('nlahn5lowresfilled')) {
    // This Mapterhorn cell is outside the original AHN5 coverage.
    const location = { latitude: 53.4186905624, longitude: 5.3170829069 };
    const response = await request(`/api/elevation?lat=${location.latitude}&lon=${location.longitude}`);
    const result = await response.json();
    if (response.status === 404) {
      assert.equal(result.error?.code, 'NO_DATA');
      console.log('Verified NO_DATA at the masked AHN5 fill pixel.');
    } else {
      assert.equal(response.status, 200, 'AHN5 provenance fallback lookup failed.');
      verifyDataset(result, { ...globalDataset, ...location, unit: 'm' });
      assert.ok(Number.isFinite(result.elevation));
      console.log(`Verified GLO-30 fallback at the masked AHN5 fill pixel at ${result.elevation} m.`);
    }
  }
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

async function verifyLookups(request, regionalSources) {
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
    if (verifyFinerRegional(result, location, usDataset.resolution, regionalSources)) continue;
    verifyDataset(result, { ...usDataset, ...location, unit: 'm', verticalDatum });
    checkElevation(result, elevation, 0.02);
    console.log(`Verified ${name} at ${result.elevation} m (${result.dataset}, ${result.resolution} m grid, ${result.verticalDatum}).`);
  }
  for (const [index, { name, location, elevation }] of usFallbackChecks.entries()) {
    const result = results[firstUsFallback + index];
    if (verifyFinerRegional(result, location, globalDataset.resolution, regionalSources)) continue;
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
  await verifyRegionalLookups(request, regionalSources);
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
    for (const [index, location, elevation] of [[0, berlin, 38.72], [4, munich, 515.87]]) {
      if (verifyFinerRegional(results[index], location, globalDataset.resolution, regionalSources)) continue;
      verifyDataset(results[index], { ...globalDataset, ...location, unit: 'm' });
      checkElevation(results[index], elevation, 0.02);
    }
  }
}

async function readR2(operation, key, ...range) {
  try {
    const args = ['scripts/data/read_smoke_r2.py', operation, key, ...range.map(String)];
    const { stdout } = await command('python', args, { encoding: 'buffer', timeout: 45_000, maxBuffer: 1_300_000 });
    return stdout;
  } catch (error) {
    const detail = error.stderr?.toString().trim() || (error.killed ? 'Command timed out.' : 'Command failed.');
    console.error(`R2 smoke test ${operation} failed for ${key}: ${detail}`);
    throw error;
  }
}

async function verifyPrivateRaster() {
  const plan = JSON.parse(await readFile(new URL('./data/workers-regional-release.json', import.meta.url), 'utf8'));
  const checkWave = plan.requireStaged === true && plan.release === MAPTERHORN_DATASET_RELEASE;
  const { default: worker } = await import('../src/worker/index.ts');
  const sizes = new Map();
  const bucket = {
    async get(key, options) {
      assert.match(key, /^[a-z0-9][a-z0-9/_.-]+$/);
      const releaseObject = Object.values(releaseBindings).some((release) => release && key.startsWith(`${release}/`))
        || (checkWave && key.startsWith(`${plan.previousRelease}/`));
      const regionalObject = MAPTERHORN_DATASET_RELEASE && /^mh-[a-z0-9]+-[a-f0-9]{12}(?:-native)?\//.test(key);
      const etag = options?.onlyIf?.etagMatches;
      const nativeArchive = MAPTERHORN_DATASET_RELEASE &&
        /^sources\/[a-z0-9]{2,30}\/[a-f0-9]{32}\.tar$/.test(key);
      const ostn15Grid = MAPTERHORN_DATASET_RELEASE && key === 'mh-grid-ostn15/grid.gshift';
      assert.ok(releaseObject || regionalObject || ostn15Grid || nativeArchive);
      if (nativeArchive) assert.match(etag, /^[a-f0-9]{32}(?:-[1-9]\d*)?$/);
      else assert.equal(etag, undefined);
      if (!sizes.has(key)) {
        const size = Number((await readR2('stat', key)).toString().trim());
        assert.ok(Number.isSafeInteger(size) && size > 0, `Missing R2 object ${key}.`);
        sizes.set(key, size);
      }
      const size = sizes.get(key);
      const { offset, length } = options?.range ?? { offset: 0, length: size };
      const count = Math.min(length, size - offset);
      assert.ok(count > 0 && count <= (nativeArchive ? 1_200_000 : 1_000_000), `Invalid smoke test range for ${key}.`);
      const bytes = nativeArchive ? await readR2('range', key, offset, count, size, `"${etag}"`)
        : await readR2('range', key, offset, count, size);
      assert.equal(bytes.byteLength, count);
      return { size, etag, body: new Blob([bytes]).stream() };
    },
  };
  const environment = {
    ...releaseBindings, TERRAIN: bucket, API_RATE: { limit: async () => ({ success: true }) },
  };
  const request = (path, init) => worker.fetch(new Request(new URL(path, ELEVATION_ORIGIN), init), environment, { waitUntil() {} });
  const metadata = await request('/api');
  assert.equal(metadata.status, 200, 'Metadata lookup against R2 failed.');
  const regionalSources = verifyMetadata(await metadata.json());
  await verifyClientCache(request, '/api', metadata, 'private, no-cache');
  if (checkWave) {
    const references = JSON.parse(await readFile(new URL('./data/recovery-reference-cells.json', import.meta.url), 'utf8'));
    const additions = plan.indexes.split(',');
    const points = references.filter(({ sourceId }) => additions.includes(sourceId));
    assert.deepEqual(points.map(({ sourceId }) => sourceId).sort(), [...additions].sort());
    const previous = { ...environment, MAPTERHORN_DATASET_RELEASE: plan.previousRelease };
    const lookup = (env, point) => worker.fetch(new Request(new URL(
      `/api/elevation?lat=${point.latitude}&lon=${point.longitude}`, ELEVATION_ORIGIN)), env, { waitUntil() {} });
    // Group by release to preserve the same Worker-side caches as production.
    const before = [];
    for (const point of points) {
      const response = await lookup(previous, point);
      const baseline = await response.json();
      if (response.status === 404) {
        assert.equal(baseline.error?.code, 'NO_DATA');
        before.push(null);
      } else {
        assert.equal(response.status, 200);
        before.push(baseline);
      }
    }
    for (const [i, point] of points.entries()) {
      const response = await lookup(environment, point);
      assert.equal(response.status, 200);
      const value = await response.json();
      verifyDataset(value, { sourceId: point.sourceId, release: plan.release, resolution: point.resolution,
        horizontalCrs: point.horizontalCrs, verticalDatum: point.verticalDatum, unit: 'm' });
      checkElevation(value, point.elevation, 0.02);
      const baseline = before[i];
      assert.ok(baseline === null || (Number.isFinite(baseline.elevation) && baseline.resolution > value.resolution),
        `Expected a finer grid or newly covered measured cell for ${point.sourceId}.`);
      console.log(`Verified ${point.sourceId}, ${baseline?.resolution ?? 'uncovered'} → ${value.resolution} m: `
        + `${ELEVATION_ORIGIN}/api/elevation?lat=${point.latitude}&lon=${point.longitude}`);
    }
  }
  await verifyLookups(request, regionalSources);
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
          metadata.datasets?.find(({ id }) => id === 'is-dem')?.release === IS_DATASET_RELEASE &&
          (!MAPTERHORN_DATASET_RELEASE || metadata.datasets?.some(({ release }) => release === MAPTERHORN_DATASET_RELEASE))) {
        const regionalSources = verifyMetadata(metadata);
        await verifyClientCache(request, '/api', response, 'private, no-cache');
        await verifyLookups(request, regionalSources);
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
