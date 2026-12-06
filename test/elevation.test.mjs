import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { cellFor, TerrainCatalog, TerrainDataset, TILE_BYTES } from '../src/core/terrain.ts';
import { handleApi } from '../src/worker/api.ts';
import worker from '../src/worker/index.ts';

const vienna = { latitude: 48.2082, longitude: 16.3738 };
const berlin = { latitude: 52.52, longitude: 13.405 };
const release = 'test-fixture';
const origin = 'http://localhost';
const tileKey = `${release}/tiles/18727/10971.f32.gz`;
const manifest = {
  schema: 1, dataset: 'at1', release, verticalDatum: 'EPSG:9274', scope: 'sample',
  minTileX: 18727, minTileY: 10971, width: 1, height: 1, coverage: 'AQ==',
};

function fixture() {
  const tile = emptyTile();
  tile.setFloat32(94_884, 171.234, true);
  const reads = [];
  const charges = [];
  const catalog = new TerrainCatalog([new TerrainDataset(release)]);
  const services = {
    catalog: () => catalog,
    storage: {
      async readManifest(key) { assert.equal(key, release); return manifest; },
      async readTile(key) { reads.push(key); assert.equal(key, tileKey); return tile; },
    },
    allow: async (count) => { charges.push(count); return true; },
  };
  return { services, reads, charges };
}

function emptyTile() {
  const tile = new DataView(new ArrayBuffer(TILE_BYTES));
  for (let offset = 0; offset < TILE_BYTES; offset += 4) tile.setFloat32(offset, NaN, true);
  return tile;
}

const single = `/api/elevation?lat=${vienna.latitude}&lon=${vienna.longitude}`;

function get(path, options) {
  return new Request(origin + path, options);
}

function batch(locations) {
  return get('/api/elevation', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ locations }),
  });
}

test('samples the native GDAL cell and preserves the result order and negative cases', async () => {
  // Independent GDAL/PROJ reference is x=4794280.597, y=2808739.416 for this location.
  assert.deepEqual(cellFor(vienna), { tileX: 18727, tileY: 10971, byteOffset: 94_884 });
  const { services, reads, charges } = fixture();
  const response = await handleApi(batch([berlin, vienna, { ...vienna, longitude: 16.374 }, vienna]), services);
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].error.code, 'NO_DATA');
  assert.equal(results[1].elevation, 171.23);
  assert.equal(results[1].verticalDatum, 'EPSG:9274');
  assert.equal(results[2].error.code, 'NO_DATA');
  assert.deepEqual(results[1], results[3]);
  assert.deepEqual(reads, [tileKey]);
  assert.deepEqual(charges, [4]);
  assert.equal((await handleApi(get(single), services)).status, 200);
  assert.equal((await handleApi(get(single.replace('&lon=', '&long=')), services)).status, 200);
  assert.equal(reads.length, 1);
  assert.equal((await handleApi(get('/api/elevation?lat=52.52&lon=13.405'), services)).status, 404);
});

test('distinguishes no data from an unready or partially uploaded release', async () => {
  const { services } = fixture();
  services.storage.readTile = async () => { throw new Error('test missing tile'); };
  const response = await handleApi(get(single), services);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: { code: 'DATA_UNAVAILABLE', message: 'The elevation dataset is temporarily unavailable.' } });
  const unready = fixture().services;
  unready.storage.readManifest = async () => null;
  assert.equal((await handleApi(get('/api'), unready)).status, 503);
  assert.equal((await handleApi(get('/api'), fixture().services)).status, 200);
});

test('rejects invalid coordinates, malformed batches, and oversized payloads before storage', async () => {
  const { services, reads } = fixture();
  const requests = [
    [get('/api/elevation?lat=NaN&lon=16'), 400],
    [get('/api/elevation?lat=48&lon=16&lng=16'), 400],
    [get('/api/elevation?lat=91&lon=16'), 400],
    [batch(Array(33).fill(vienna)), 400],
    [batch([{ latitude: '48', longitude: 16 }]), 400],
    [get('/api/elevation', { method: 'POST', body: '{}' }), 415],
    [get('/api/elevation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ' '.repeat(8193) }), 413],
    [get('/api/elevation', { method: 'PATCH' }), 405],
  ];
  for (const [request, status] of requests) assert.equal((await handleApi(request, services)).status, status);
  assert.deepEqual(reads, []);
  const preflight = await handleApi(get('/api/elevation', { method: 'OPTIONS' }), services);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), '*');
  services.allow = async () => false;
  const limited = await handleApi(batch([vienna]), services);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '10');
  assert.deepEqual(reads, []);
});

function packDegree(west, south, samples, {
  intervals = 300, inclusive = true, area = false, verticalDatum = 0,
  step = 1 / intervals, westShift = 0, northShift = 0,
} = {}) {
  const dimension = intervals + Number(!area && inclusive);
  const blockColumns = Math.ceil(dimension / 256);
  const blockCount = blockColumns * blockColumns;
  const header = Buffer.alloc(48 + (blockCount + 1) * 4);
  const blocks = new Map();
  for (const [x, y, elevation] of samples) {
    const index = Math.floor(y / 256) * blockColumns + Math.floor(x / 256);
    const block = blocks.get(index) ?? emptyTile();
    block.setFloat32(((y % 256) * 256 + x % 256) * 4, elevation, true);
    blocks.set(index, block);
  }

  header.write('G30A');
  header.writeUInt16LE(dimension, 4);
  header.writeUInt16LE(dimension, 6);
  const originOffset = area ? 0 : step / 2;
  header.writeDoubleLE(west - originOffset + westShift, 8);
  header.writeDoubleLE(south + 1 + originOffset + northShift, 16);
  header.writeDoubleLE(step, 24);
  header.writeDoubleLE(step, 32);
  header.writeUInt32LE(header.length, 40);
  header.writeUInt32LE(verticalDatum, 44);
  const chunks = [header];
  let offset = header.length;
  for (let index = 0; index < blockCount; index++) {
    header.writeUInt32LE(offset, 48 + index * 4);
    const block = blocks.get(index);
    if (!block) continue;
    const compressed = gzipSync(Buffer.from(block.buffer));
    chunks.push(compressed);
    offset += compressed.length;
  }
  header.writeUInt32LE(offset, header.length - 4);
  return Buffer.concat(chunks);
}

function workerFixture(globalRelease, degrees, us) {
  const tile = emptyTile();
  tile.setFloat32(94_884, 171.234, true);
  const objects = new Map([
    [`${release}/manifest.json`, Buffer.from(JSON.stringify(manifest))],
    [tileKey, gzipSync(Buffer.from(tile.buffer))],
  ]);
  function addRaster(release, degrees, identity) {
    const coverage = Buffer.alloc(8100);
    for (const [west, south, packed] of degrees) {
      const index = (south + 90) * 360 + west + 180;
      coverage[index >> 3] |= 1 << (index & 7);
      objects.set(`${release}/degrees/${south}/${west}.g30`, packed);
    }
    objects.set(`${release}/manifest.json`, Buffer.from(JSON.stringify({
      schema: 1, release, ...identity, coverage: coverage.toString('base64'),
    })));
  }
  addRaster(globalRelease, degrees, { dataset: 'glo30', scope: 'global', verticalDatum: 'EPSG:3855' });
  if (us) addRaster(us.release, us.degrees, { dataset: 'usgs3dep13', scope: 'national', verticalDatum: 'source-defined' });
  const reads = [];
  const env = {
    DATASET_RELEASE: release,
    GLOBAL_DATASET_RELEASE: globalRelease,
    US_DATASET_RELEASE: us?.release,
    API_RATE: { async limit() { return { success: true }; } },
    TERRAIN: {
      async get(key, options) {
        const range = options?.range;
        reads.push({ key, range });
        const data = objects.get(key);
        if (!data) return null;
        const bytes = range ? data.subarray(range.offset, range.offset + range.length) : data;
        return { body: new Blob([bytes]).stream(), size: data.length };
      },
    },
  };
  return { request: (request) => worker.fetch(request, env, {}), reads };
}

test('serves the finest valid cell and looks up only unresolved points in the global fallback', async () => {
  const globalRelease = 'glo30-priority-fixture';
  const berlinPoint = { ...berlin, latitude: 52.5214 };
  const viennaHole = { ...vienna, longitude: 16.374 };
  const ocean = { latitude: -30.5, longitude: -120.5 };
  const { request, reads } = workerFixture(globalRelease, [
    [16, 48, packDegree(16, 48, [[112, 238, 168.25]])],
    [13, 52, packDegree(13, 52, [[122, 144, 0]])],
  ]);

  const fine = await request(get(single));
  assert.equal(fine.status, 200);
  const fineResult = await fine.json();
  assert.deepEqual(fineResult, {
    ...vienna, elevation: 171.23, unit: 'm', resolution: 1,
    dataset: 'at1', release, verticalDatum: 'EPSG:9274',
  });
  assert.deepEqual(reads.map(({ key }) => key), [`${release}/manifest.json`, tileKey]);

  const response = await request(batch([berlinPoint, vienna, viennaHole, ocean, berlinPoint]));
  assert.equal(response.status, 200);
  const { results } = await response.json();
  const globalResult = { unit: 'm', resolution: 30, dataset: 'glo30', release: globalRelease, verticalDatum: 'EPSG:3855' };
  assert.deepEqual(results[0], { ...berlinPoint, ...globalResult, elevation: 0 });
  assert.deepEqual(results[1], fineResult);
  assert.deepEqual(results[2], { ...viennaHole, ...globalResult, elevation: 168.25 });
  assert.equal(results[3].error.code, 'NO_DATA');
  assert.deepEqual(results[4], results[0]);
  const berlinReads = reads.filter(({ key }) => key === `${globalRelease}/degrees/52/13.g30`);
  assert.equal(berlinReads.length, 2);
  assert.deepEqual(berlinReads[0].range, { offset: 0, length: 4096 });
  assert.equal(berlinReads[1].range.offset, 68);
  assert.ok(berlinReads[1].range.length < TILE_BYTES);

  const metadata = await (await request(get('/api'))).json();
  assert.deepEqual(metadata.datasets.map(({ id, resolution, scope }) => ({ id, resolution, scope })), [
    { id: 'at1', resolution: 1, scope: 'sample' }, { id: 'glo30', resolution: 30, scope: 'global' },
  ]);
  assert.deepEqual(metadata.dataset, metadata.datasets[0]);
});

test('samples a shared antimeridian cell, skips empty blocks and detects packed object corruption', async () => {
  const packed = packDegree(15, 10, [[299, 299, 12.5]]);
  packed.writeUInt32LE(packed.length + 1, 64);
  const globalRelease = 'glo30-edge-fixture';
  const { request, reads } = workerFixture(globalRelease, [
    [179, -90, packDegree(179, -90, [[300, 300, -51.75]])],
    [-180, -90, packDegree(-180, -90, [[300, 300, 7]])],
    [15, 10, packed],
  ]);
  for (const longitude of [-180, 180]) {
    const response = await request(get(`/api/elevation?lat=-90&lon=${longitude}`));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).elevation, -51.75);
  }
  assert.deepEqual(reads.filter(({ key }) => key === `${globalRelease}/degrees/-90/-180.g30`), [
    { key: `${globalRelease}/degrees/-90/-180.g30`, range: { offset: 0, length: 4096 } },
  ]);
  assert.equal((await request(get('/api/elevation?lat=10.003&lon=15.997'))).status, 503);
});

test('samples the nearest latitude post across half-open degree tiles', async () => {
  const options = { intervals: 3600, inclusive: false };
  const { request } = workerFixture('glo30-latitude-edge-fixture', [
    [15, 9, packDegree(15, 9, [[1800, 0, 90]], options)],
    [15, 10, packDegree(15, 10, [[1800, 3599, 120]], options)],
  ]);
  const response = await request(batch([
    { latitude: 10, longitude: 15.5 },
    { latitude: 10.0001, longitude: 15.5 },
    { latitude: 10.0002, longitude: 15.5 },
  ]));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).results.map(({ elevation }) => elevation), [90, 90, 120]);
});

test('samples the nearest longitude post across half-open degree tiles', async () => {
  const options = { intervals: 3600, inclusive: false };
  const { request } = workerFixture('glo30-longitude-edge-fixture', [
    [-106, 39, packDegree(-106, 39, [[3599, 1800, 120]], options)],
    [-105, 39, packDegree(-105, 39, [[0, 1800, 90]], options)],
  ]);
  const response = await request(batch([
    { latitude: 39.5, longitude: -105 },
    { latitude: 39.5, longitude: -105.0001 },
    { latitude: 39.5, longitude: -105.0002 },
  ]));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).results.map(({ elevation }) => elevation), [90, 90, 120]);
});

test('uses the 10 m 3DEP terrain for covered cells and reports their vertical datum', async () => {
  const globalRelease = 'glo30-us-priority-fixture';
  const usRelease = 'usgs3dep13-fixture';
  const nyc = { latitude: 40.7484, longitude: -73.9857 };
  const nycHole = { ...nyc, longitude: -73.9847 };
  const territorialPoint = { latitude: 18.5, longitude: -64.5 };
  const berlinPoint = { ...berlin, latitude: 52.5214 };
  const ocean = { latitude: -30.5, longitude: -120.5 };
  const area = { intervals: 10800, area: true };
  const { request, reads } = workerFixture(globalRelease, [
    [-74, 40, packDegree(-74, 40, [[4, 75, 120], [5, 75, 122]])],
    [13, 52, packDegree(13, 52, [[122, 144, 38.72]])],
  ], {
    release: usRelease,
    degrees: [
      [-74, 40, packDegree(-74, 40, [[154, 2717, 17.45]], { ...area, verticalDatum: 5703 })],
      [-65, 18, packDegree(-65, 18, [[5400, 5400, 3.25]], area)],
    ],
  });

  const singleResponse = await request(get(`/api/elevation?lat=${nyc.latitude}&lon=${nyc.longitude}`));
  assert.equal(singleResponse.status, 200);
  const usResult = { unit: 'm', resolution: 10, dataset: 'usgs3dep13', release: usRelease };
  const nycResult = { ...nyc, ...usResult, elevation: 17.45, verticalDatum: 'EPSG:5703' };
  assert.deepEqual(await singleResponse.json(), nycResult);
  assert.ok(!reads.some(({ key }) => key.startsWith(`${globalRelease}/`)));
  assert.deepEqual(reads.find(({ key }) => key === `${usRelease}/degrees/40/-74.g30`).range, { offset: 0, length: 8192 });

  const response = await request(batch([nyc, vienna, nycHole, territorialPoint, berlinPoint, ocean]));
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.deepEqual(results[0], nycResult);
  assert.equal(results[1].dataset, 'at1');
  assert.deepEqual(results[2], {
    ...nycHole, unit: 'm', resolution: 30, dataset: 'glo30', release: globalRelease, verticalDatum: 'EPSG:3855', elevation: 122,
  });
  assert.deepEqual(results[3], { ...territorialPoint, ...usResult, elevation: 3.25, verticalDatum: 'source-defined' });
  assert.equal(results[4].elevation, 38.72);
  assert.equal(results[4].dataset, 'glo30');
  assert.equal(results[5].error.code, 'NO_DATA');

  const metadata = await (await request(get('/api'))).json();
  assert.deepEqual(metadata.datasets.map(({ id, resolution, scope, verticalDatum }) => ({ id, resolution, scope, verticalDatum })), [
    { id: 'at1', resolution: 1, scope: 'sample', verticalDatum: 'EPSG:9274' },
    { id: 'usgs3dep13', resolution: 10, scope: 'national', verticalDatum: 'source-defined' },
    { id: 'glo30', resolution: 30, scope: 'global', verticalDatum: 'EPSG:3855' },
  ]);
  assert.deepEqual(metadata.dataset, metadata.datasets[0]);
});

test('prefers the 3DEP east and south degree and checks touching degrees at missing boundary cells', async () => {
  const area = { intervals: 10800, area: true };
  const { request } = workerFixture('glo30-us-edge-fixture', [
    [13, 52, packDegree(13, 52, [])],
  ], {
    release: 'usgs3dep13-edge-fixture',
    degrees: [
      [-74, 39, packDegree(-74, 39, [[0, 0, 60]], area)],
      [-75, 39, packDegree(-75, 39, [[10799, 0, 50], [10799, 5400, 70]], area)],
      [-74, 40, packDegree(-74, 40, [[0, 10799, 10], [5400, 10799, 20]], area)],
      [179, 50, packDegree(179, 50, [[10799, 5400, 30]], area)],
    ],
  });
  const response = await request(batch([
    { latitude: 40, longitude: -74 },
    { latitude: 39.5, longitude: -74 },
    { latitude: 40, longitude: -73.5 },
    { latitude: 50.5, longitude: -180 },
    { latitude: 50.5, longitude: 180 },
  ]));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).results.map(({ elevation }) => elevation), [60, 70, 20, 30, 30]);
});

test('preserves the rounded native affine transform of USGS degree n49w115', async () => {
  const usRelease = 'usgs3dep13-native-grid-fixture';
  const { request } = workerFixture('glo30-native-grid-fixture', [], {
    release: usRelease,
    degrees: [[-115, 48, packDegree(-115, 48, [[5400, 5400, 934.25]], {
      intervals: 10800, area: true, verticalDatum: 5703,
      step: 0.0000925926, westShift: -0.000000226978, northShift: 0.000000052669,
    })]],
  });
  const response = await request(get('/api/elevation?lat=48.5&lon=-114.5'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    latitude: 48.5, longitude: -114.5, elevation: 934.25, unit: 'm',
    resolution: 10, dataset: 'usgs3dep13', release: usRelease, verticalDatum: 'EPSG:5703',
  });
});
