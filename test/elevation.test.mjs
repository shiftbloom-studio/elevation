import assert from 'node:assert/strict';
import test from 'node:test';
import { cellFor, TerrainDataset, TILE_BYTES } from '../src/core/terrain.ts';
import { handleApi } from '../src/worker/api.ts';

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
  const tile = new DataView(new ArrayBuffer(TILE_BYTES));
  for (let offset = 0; offset < TILE_BYTES; offset += 4) tile.setFloat32(offset, NaN, true);
  tile.setFloat32(94_884, 171.234, true);
  const reads = [];
  const charges = [];
  const dataset = new TerrainDataset(release);
  const services = {
    dataset: () => dataset,
    storage: {
      async readManifest(key) { assert.equal(key, release); return manifest; },
      async readTile(key) { reads.push(key); assert.equal(key, tileKey); return tile; },
    },
    allow: async (count) => { charges.push(count); return true; },
  };
  return { services, reads, charges };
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
