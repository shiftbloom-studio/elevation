import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import proj4 from 'proj4';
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
    cacheGeneration: release,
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
  assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /If-None-Match/i);
  services.allow = async () => false;
  const limited = await handleApi(batch([vienna]), services);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('Retry-After'), '10');
  assert.deepEqual(reads, []);
});

test('conditionally revalidates private GETs and leaves unsuccessful responses and batches uncached', async () => {
  const { services, charges } = fixture();
  const metadata = await handleApi(get('/api', { headers: { Origin: 'https://example.com' } }), services);
  const first = await handleApi(get(single), services);
  const tag = first.headers.get('ETag');
  const generation = metadata.headers.get('X-Elevation-Generation');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('Cache-Control'), 'private, max-age=60, must-revalidate');
  assert.equal(first.headers.get('X-Elevation-Generation'), generation);
  assert.match(tag, /^W\/"[a-f0-9]{64}"$/);
  assert.match(generation, /^[a-f0-9]{64}$/);
  assert.equal(metadata.headers.get('Cache-Control'), 'private, no-cache');
  assert.match(metadata.headers.get('Access-Control-Expose-Headers'), /ETag, X-Elevation-Generation/i);

  const noneMatch = (value) => ({ headers: { 'If-None-Match': value } });
  const cachedPoint = await handleApi(get(single, noneMatch(`"tag,with,commas", ${tag.slice(2)}`)), services);
  const cachedMetadata = await handleApi(get('/api', noneMatch(metadata.headers.get('ETag'))), services);
  for (const [response, original] of [[cachedPoint, first], [cachedMetadata, metadata]]) {
    assert.equal(response.status, 304);
    assert.equal(response.body, null);
    for (const header of ['Cache-Control', 'ETag', 'X-Elevation-Generation', 'Access-Control-Allow-Origin']) {
      assert.equal(response.headers.get(header), original.headers.get(header));
    }
  }
  assert.deepEqual(charges, [1, 1, 1, 1]);

  const absent = get('/api/elevation?lat=52.52&lon=13.405', noneMatch('*'));
  const invalid = get('/api/elevation?lat=91&lon=16', noneMatch('*'));
  const limited = await handleApi(get(single, noneMatch(tag)), { ...services, allow: async () => false });
  const unavailable = fixture().services;
  unavailable.storage.readTile = async () => { throw new Error('test missing tile'); };
  for (const [response, status] of [
    [await handleApi(absent, services), 404], [await handleApi(invalid, services), 400], [limited, 429],
    [await handleApi(get(single, noneMatch(tag)), unavailable), 503], [await handleApi(batch([vienna]), services), 200],
  ]) {
    assert.equal(response.status, status);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('ETag'), null);
  }
});

function packDegree(west, south, samples, {
  intervals = 300, inclusive = true, area = false, verticalDatum = 0,
  step = 1 / intervals, westShift = 0, northShift = 0,
} = {}) {
  const dimension = intervals + Number(!area && inclusive);
  const originOffset = area ? 0 : step / 2;
  return packRaster({
    width: dimension, height: dimension, west: west - originOffset + westShift,
    north: south + 1 + originOffset + northShift, step, reference: verticalDatum,
  }, samples);
}

function packRaster({ width, height, west, north, step, yStep = step, reference, magic = 'G30A' }, samples) {
  const blockColumns = Math.ceil(width / 256);
  const blockCount = blockColumns * Math.ceil(height / 256);
  const header = Buffer.alloc(48 + (blockCount + 1) * 4);
  const blocks = new Map();
  for (const [x, y, elevation] of samples) {
    const index = Math.floor(y / 256) * blockColumns + Math.floor(x / 256);
    const block = blocks.get(index) ?? emptyTile();
    block.setFloat32(((y % 256) * 256 + x % 256) * 4, elevation, true);
    blocks.set(index, block);
  }

  header.write(magic);
  header.writeUInt16LE(width, 4);
  header.writeUInt16LE(height, 6);
  header.writeDoubleLE(west, 8);
  header.writeDoubleLE(north, 16);
  header.writeDoubleLE(step, 24);
  header.writeDoubleLE(yStep, 32);
  header.writeUInt32LE(header.length, 40);
  header.writeUInt32LE(reference, 44);
  const chunks = [header];
  let offset = header.length;
  for (let index = 0; index < blockCount; index++) {
    header.writeUInt32LE(offset, 48 + index * 4);
    const block = blocks.get(index);
    if (!block) continue;
    const bytes = Buffer.from(block.buffer);
    const payload = magic === 'G30D'
      ? Buffer.from(Uint8Array.from(bytes, (_, i) => bytes[(i % 65_536) * 4 + Math.floor(i / 65_536)]))
      : bytes;
    const compressed = gzipSync(payload);
    chunks.push(compressed);
    offset += compressed.length;
  }
  header.writeUInt32LE(offset, header.length - 4);
  return Buffer.concat(chunks);
}

function workerFixture(globalRelease, degrees, us, germany, iceland, regional) {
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
  function addProjected({ release, bins, rasters, layers, inline }, dataset, width, height) {
    const coverage = Buffer.alloc(Math.ceil(width * height / 8));
    for (const [y, x, indexRasters] of bins) {
      const index = y * width + x;
      coverage[index >> 3] |= 1 << (index & 7);
      if (indexRasters) objects.set(`${release}/index/${y}/${x}.json`, Buffer.from(JSON.stringify({ rasters: indexRasters })));
    }
    for (const [layer, member, payload] of rasters) {
      objects.set(`${release}/rasters/${layer}/${member}.g30`, payload);
    }
    objects.set(`${release}/manifest.json`, Buffer.from(JSON.stringify({
      schema: 1, dataset, release, coverage: coverage.toString('base64'), layers, rasters: inline,
    })));
  }
  if (germany) addProjected(germany, 'de-dgm', 110, 90);
  if (iceland) addProjected(iceland, 'is-dem', 150, 60);
  if (regional) {
    for (const [key, object] of regional.objects) objects.set(key, object);
    for (const [key, json] of regional.indexes) {
      objects.set(`${regional.release}/index/${key}.json`, Buffer.from(JSON.stringify(json)));
    }
    objects.set(`${regional.release}/manifest.json`, Buffer.from(JSON.stringify({
      schema: 1, dataset: 'mapterhorn-regional', scope: 'regional', release: regional.release,
      layers: regional.layers, coverage: regional.coverage, projections: regional.projections,
    })));
  }
  const reads = [];
  const env = {
    DATASET_RELEASE: release,
    GLOBAL_DATASET_RELEASE: globalRelease,
    US_DATASET_RELEASE: us?.release,
    DE_DATASET_RELEASE: germany?.release,
    IS_DATASET_RELEASE: iceland?.release,
    MAPTERHORN_DATASET_RELEASE: regional?.release,
    API_RATE: { async limit() { return { success: true }; } },
    TERRAIN: {
      async get(key, options) {
        const range = options?.range;
        const onlyIf = options?.onlyIf;
        reads.push(onlyIf ? { key, range, onlyIf } : { key, range });
        const data = objects.get(key);
        if (!data) return null;
        const etag = regional?.archiveEtags?.get(key);
        if (onlyIf && onlyIf.etagMatches !== etag) return { size: data.length, etag };
        const bytes = range ? data.subarray(range.offset, range.offset + range.length) : data;
        return { body: new Blob([bytes]).stream(), size: data.length, etag };
      },
    },
  };
  return { request: (request) => worker.fetch(request, env, {}), reads };
}

function nativeLercFixture() {
  const regionalRelease = 'mapterhorn-regional-native-fixture';
  const globalRelease = 'glo30-native-fixture';
  const source = 'nativefixture';
  const md5 = '10'.repeat(16);
  const rasterRelease = `mh-${source}-${md5.slice(0, 12)}-native`;
  const archiveKey = `sources/${source}/${md5}.tar`;
  const etag = 'ef'.repeat(16) + '-2';
  // GDAL lossless LERC, one synthetic 512×512 tile containing the Float32 value 123.456.
  const block = Buffer.from('TGVyYzIgBAAAAH91FEcAAgAAAAIAAAEAAAAAAAQACAAAAEYAAAAGAAAAAAAAAAAAAAAAAAAgL91eQAAAACAv3V5AAAAAAA==', 'base64');
  const memberOffset = 2 ** 32 + 1024;
  const blockOffset = memberOffset + 16;
  const archive = {
    length: memberOffset + 1024,
    subarray(start, end) {
      assert.deepEqual([start, end], [blockOffset, blockOffset + block.length]);
      return block;
    },
  };
  const header = Buffer.alloc(72 + 2 * 12);
  header.write('G30L');
  header.writeUInt16LE(1024, 4);
  header.writeUInt16LE(512, 6);
  header.writeDoubleLE(1, 16);
  header.writeDoubleLE(1 / 1024, 24);
  header.writeDoubleLE(1 / 1024, 32);
  header.writeUInt32LE(header.length, 40);
  header.writeUInt32LE(4326, 44);
  header.writeBigUInt64LE(BigInt(memberOffset), 48);
  header.writeBigUInt64LE(512n, 56);
  header.writeDoubleLE(-9999, 64);
  header.writeBigUInt64LE(16n, 72);
  header.writeUInt32LE(block.length, 80);

  const coverage = Buffer.alloc(8100);
  const degree = 90 * 360 + 180;
  coverage[degree >> 3] |= 1 << (degree & 7);
  const regional = {
    release: regionalRelease,
    layers: [{
      id: source, rasterRelease, resolution: 1, producer: 'Fixture',
      verticalDatum: 'source-defined', attribution: 'https://mapterhorn.com/attribution/',
      nativeArchive: { key: archiveKey, etag: `"${etag}"`, size: archive.length },
    }],
    coverage: { 1: coverage.toString('base64') },
    projections: { 4326: { definition: '+proj=longlat +datum=WGS84 +no_defs', geographic: true } },
    indexes: [['0/0', { rasters: [[source, 0, 0, 0.5, 1, 1, 1024, 512, null, 0.3048, 0]] }]],
    objects: [[`${rasterRelease}/rasters/${source}/0.g30l`, header], [archiveKey, archive]],
    archiveEtags: new Map([[archiveKey, etag]]),
  };
  const degrees = [[0, 0, packDegree(0, 0, [[225, 75, 4.5]])]];
  const valid = { latitude: 0.75, longitude: 0.25 };
  const sparse = { latitude: 0.75, longitude: 0.75 };
  return { regional, globalRelease, degrees, valid, sparse, source, archiveKey, blockOffset, block, etag };
}

test('samples an ETag-pinned native LERC block and uses GLO-30 over a sparse block', async () => {
  const { regional, globalRelease, degrees, valid, sparse, source, archiveKey, blockOffset, block, etag } = nativeLercFixture();
  const { request, reads } = workerFixture(globalRelease, degrees, undefined, undefined, undefined, regional);
  const response = await request(batch([valid, sparse, valid]));
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.equal(results[0].sourceId, source);
  assert.equal(results[0].elevation, 37.63);
  assert.equal(results[0].resolution, 1);
  assert.equal(results[1].dataset, 'glo30');
  assert.equal(results[1].elevation, 4.5);
  assert.deepEqual(results[2], results[0]);
  assert.deepEqual(reads.filter(({ key }) => key === archiveKey), [{
    key: archiveKey, range: { offset: blockOffset, length: block.length }, onlyIf: { etagMatches: etag },
  }]);

  const changed = { ...regional, release: `${regional.release}-changed`, archiveEtags: new Map([[archiveKey, 'other']]) };
  const changedFixture = workerFixture(globalRelease, degrees, undefined, undefined, undefined, changed);
  assert.equal((await changedFixture.request(batch([valid]))).status, 503);
});

test('routes native and losslessly packed members of the same regional layer independently', async () => {
  const { regional, globalRelease, valid, source, archiveKey, etag } = nativeLercFixture();
  const member = 65536;
  const layer = { ...regional.layers[0], packedMembers: [member] };
  const packedKey = `${layer.rasterRelease}/rasters/${source}/${member}.g30`;
  const packed = packRaster({
    width: 16, height: 8, west: 0.25, north: 0.375, step: 1 / 64, reference: 4326, magic: 'G30D',
  }, [[0, 0, -21.125]]);
  const point = { latitude: 0.37, longitude: 0.26 };
  const hole = { latitude: 0.36, longitude: 0.28 };
  const degrees = [[0, 0, packDegree(0, 0, [[84, 192, 17.75]])]];
  const mixed = {
    ...regional, release: `${regional.release}-mixed`, layers: [layer],
    indexes: [['0/0', { rasters: [
      ...regional.indexes[0][1].rasters, [source, member, 0.25, 0.25, 0.5, 0.375, 16, 8, 'EPSG:5703'],
    ] }]],
    objects: [...regional.objects, [packedKey, packed]],
  };
  const { request, reads } = workerFixture(globalRelease, degrees, undefined, undefined, undefined, mixed);
  const response = await request(batch([point, valid, hole]));
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.deepEqual(results.map(({ sourceId, elevation }) => [sourceId, elevation]),
    [[source, -21.12], [source, 37.63], [undefined, 17.75]]);
  assert.equal(results[0].verticalDatum, 'EPSG:5703');
  assert.equal(results[0].horizontalCrs, 'EPSG:4326');
  assert.equal(results[0].resolution, 1);
  assert.equal(results[2].dataset, 'glo30');
  assert.ok(reads.some(({ key }) => key === packedKey));
  assert.deepEqual(reads.filter(({ key }) => key === archiveKey).map(({ onlyIf }) => onlyIf), [{ etagMatches: etag }]);
  const missing = { ...mixed, release: `${mixed.release}-missing`, objects: regional.objects };
  const missingFixture = workerFixture(globalRelease, degrees, undefined, undefined, undefined, missing);
  assert.equal((await missingFixture.request(batch([point]))).status, 503);
});

test('rejects malformed or ambiguous regional packed member declarations', async () => {
  const { regional, globalRelease, valid } = nativeLercFixture();
  const declarations = [null, [], [1, 0], [1, 1], [-1], [1.5], [2 ** 53], ['0']].map(packedMembers => ({ packedMembers }));
  declarations.push({ packedMembers: [0], nativeArchive: undefined });
  for (const [i, declaration] of declarations.entries()) {
    const changed = { ...regional, release: `${regional.release}-invalid-${i}`, layers: [{ ...regional.layers[0], ...declaration }] };
    const { request } = workerFixture(globalRelease, [], undefined, undefined, undefined, changed);
    assert.equal((await request(batch([valid]))).status, 503, JSON.stringify(declaration));
  }
});

test('invalidates API validators when an active raster changes even if the point still uses the same source', async () => {
  const before = workerFixture('previous-global-release', []);
  const after = workerFixture('new-global-release', []);
  const old = await before.request(get(single));
  const updated = await after.request(get(single, { headers: { 'If-None-Match': old.headers.get('ETag') } }));
  assert.equal(updated.status, 200);
  assert.notEqual(updated.headers.get('ETag'), old.headers.get('ETag'));
  assert.notEqual(updated.headers.get('X-Elevation-Generation'), old.headers.get('X-Elevation-Generation'));
  assert.deepEqual(await updated.json(), await old.json());
});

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

function germanLayer(id, resolution, verticalDatum = 'EPSG:7837') {
  return { id, resolution, verticalDatum, producer: `${id} producer`, attribution: 'https://mapterhorn.com/attribution/' };
}

test('samples native German UTM tiles by resolution, geographic footprint and declared source priority', async () => {
  const deRelease = 'de-mapterhorn-fixture';
  const globalRelease = 'glo30-with-germany-fixture';
  const stuttgart = { latitude: 48.7758, longitude: 9.1829 };
  const fineHole = { ...stuttgart, longitude: 9.18292 };
  const germanHole = { ...stuttgart, longitude: 9.183 };
  // The actual UTM coordinates come from GDAL/PROJ with GRS 80.
  const stuttgartBounds = [9.18, 48.77, 9.19, 48.78];
  const berlinBounds = [13.4, 52.51, 13.41, 52.53];
  const grid = { width: 16, height: 8, magic: 'G30D' };
  const berlinGrid = { ...grid, west: 391_776.5, north: 5_820_075.5, step: 1, reference: 25833 };
  const { request, reads } = workerFixture(globalRelease, [
    [9, 48, packDegree(9, 48, [[55, 67, 240]])],
  ], undefined, {
    release: deRelease,
    layers: [germanLayer('deberlin', 1), germanLayer('debrandenburg', 1), germanLayer('debw', 1), germanLayer('debw025', 0.25)],
    bins: [
      [17, 41, [['debw025', 0, ...stuttgartBounds, 16, 8], ['debw', 0, ...stuttgartBounds, 16, 8]]],
      [55, 84, [
        ['debrandenburg', 0, ...berlinBounds, 16, 8],
        ['deberlin', 0, ...berlinBounds, 16, 8],
        ['deberlin', 1, ...berlinBounds, 16, 8],
      ]],
    ],
    rasters: [
      ['deberlin', 0, packRaster({ ...berlinGrid, west: 390_000 }, [[2, 3, 99]])],
      ['deberlin', 1, packRaster(berlinGrid, [[2, 3, 37.13]])],
      ['debrandenburg', 0, packRaster(berlinGrid, [[2, 3, 88]])],
      ['debw', 0, packRaster({ ...grid, west: 513_435.5, north: 5_402_550.5, step: 1, reference: 25832 }, [[3, 1, 230]])],
      ['debw025', 0, packRaster({ ...grid, west: 513_437, north: 5_402_550, step: 0.25, reference: 25832 }, [[2, 3, 245.67]])],
    ],
  });

  const response = await request(batch([stuttgart, fineHole, berlin, germanHole, vienna, stuttgart]));
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.deepEqual(results.map(({ dataset, elevation }) => [dataset, elevation]), [
    ['de-dgm025', 245.67], ['de-dgm1', 230], ['de-dgm1', 37.13], ['glo30', 240], ['at1', 171.23], ['de-dgm025', 245.67],
  ]);
  assert.deepEqual(results[0], {
    ...stuttgart, elevation: 245.67, unit: 'm', resolution: 0.25, dataset: 'de-dgm025', release: deRelease,
    verticalDatum: 'EPSG:7837', sourceId: 'debw025', horizontalCrs: 'EPSG:25832',
  });
  assert.equal(results[2].sourceId, 'deberlin');
  assert.equal(results[2].horizontalCrs, 'EPSG:25833');
  assert.deepEqual(results[0], results[5]);
  assert.equal(reads.filter(({ key }) => key === `${deRelease}/index/17/41.json`).length, 1);
  assert.equal(reads.filter(({ key }) => key === `${deRelease}/rasters/debw025/0.g30`).length, 2);
  assert.equal(reads.filter(({ key }) => key === `${deRelease}/rasters/deberlin/0.g30`).length, 1);
  assert.ok(!reads.some(({ key }) => key.includes('/rasters/debrandenburg/')));

  const metadata = await (await request(get('/api'))).json();
  assert.deepEqual(metadata.datasets.map(({ id }) => id), ['de-dgm025', 'at1', 'de-dgm1', 'glo30']);
  assert.deepEqual(metadata.dataset, metadata.datasets[1]);
  assert.deepEqual(metadata.datasets[2].sources.map(({ id }) => id), ['deberlin', 'debrandenburg', 'debw']);
});

test('omits unsupported Germany resolutions and rejects a corrupt declared projected raster', async () => {
  const deRelease = 'de-one-metre-fixture';
  const { request } = workerFixture('glo30-with-de-one-metre-fixture', [[13, 52, packDegree(13, 52, [])]], undefined, {
    release: deRelease,
    layers: [germanLayer('deberlin', 1)],
    bins: [[55, 84, [['deberlin', 0, 13.4, 52.51, 13.41, 52.53, 8, 8]]]],
    rasters: [['deberlin', 0, packRaster({
      width: 8, height: 8, west: 391_776, north: 5_820_075, step: 1, reference: 3857, magic: 'G30D',
    }, [[3, 2, 99]])]],
  });
  const metadata = await (await request(get('/api'))).json();
  assert.deepEqual(metadata.datasets.map(({ id }) => id), ['at1', 'de-dgm1', 'glo30']);
  const bad = await request(get('/api/elevation?lat=52.52&lon=13.405'));
  assert.equal(bad.status, 503);
  const fallback = await request(get(single));
  assert.equal(fallback.status, 200);
  assert.equal((await fallback.json()).dataset, 'at1');
});

test('reads the native Icelandic inline raster and falls back at its coastal NoData cell', async () => {
  const isRelease = 'is-mapterhorn-fixture';
  const globalRelease = 'glo30-with-iceland-fixture';
  const reykjavik = { latitude: 64.1466, longitude: -21.9426 };
  const askja = { latitude: 65.04918, longitude: -16.72426 };
  const coast = { latitude: 64.2, longitude: -21.95 };
  const grid = { width: 52_000, height: 37_000, west: 2_440_000, north: 480_000, step: 10, reference: 8088, magic: 'G30D' };
  const attribution = 'https://mapterhorn.com/attribution/';
  const layer = { id: 'is', resolution: 10, producer: 'Landmælingar Íslands', verticalDatum: 'EPSG:8089', attribution };
  const { request, reads } = workerFixture(globalRelease, [[-22, 64, packDegree(-22, 64, [[15, 240, 0]])]], {
    release: 'usgs-iceland-priority-fixture', degrees: [[-74, 40, packDegree(-74, 40, [])]],
  }, undefined, {
    release: isRelease,
    layers: [layer],
    bins: [[21, 50], [30, 102], [22, 50]],
    inline: [['is', 0, -24.85, 63.20, -13.15, 66.62, grid.width, grid.height]],
    // Both pixel indices were independently obtained with GDAL/PROJ against the original affine.
    rasters: [['is', 0, packRaster(grid, [[11_681, 27_180, 3.45], [36_712, 17_258, 1100.08]])]],
  });

  const response = await request(batch([reykjavik, askja, coast, vienna, reykjavik]));
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.deepEqual(results.map(({ dataset, elevation }) => [dataset, elevation]), [
    ['is-dem', 3.45], ['is-dem', 1100.08], ['glo30', 0], ['at1', 171.23], ['is-dem', 3.45],
  ]);
  assert.deepEqual(results[0], {
    ...reykjavik, elevation: 3.45, unit: 'm', resolution: 10, dataset: 'is-dem', release: isRelease,
    verticalDatum: 'EPSG:8089', sourceId: 'is', horizontalCrs: 'EPSG:8088',
  });
  assert.deepEqual(results[4], results[0]);
  assert.ok(!reads.some(({ key }) => key.startsWith(`${isRelease}/index/`)));
  const rasterReads = reads.filter(({ key }) => key.startsWith(`${isRelease}/rasters/`));
  assert.equal(rasterReads.length, 3);
  assert.deepEqual(rasterReads[0].range, { offset: 0, length: 118_372 });

  const metadata = await (await request(get('/api'))).json();
  assert.deepEqual(metadata.datasets.map(({ id }) => id), ['at1', 'usgs3dep13', 'is-dem', 'glo30']);
  assert.deepEqual(metadata.dataset, metadata.datasets[0]);
  const { id, producer, verticalDatum, scope } = metadata.datasets[2];
  assert.deepEqual({ id, producer, verticalDatum, scope }, {
    id: 'is-dem', producer: 'Landmælingar Íslands', verticalDatum: 'EPSG:8089', scope: 'national',
  });
});

test('samples actual regional bands with native affines, source priorities and dateline coverage', async () => {
  const regionalRelease = 'mapterhorn-regional-fixture';
  const island = { latitude: -18.775, longitude: -179.75 };
  const islandHole = { ...island, longitude: -179.65 };
  const islandMissingChild = { ...island, longitude: -179.55 };
  const rotated = { latitude: 35.1, longitude: 33.25 };
  const projection = '+proj=utm +zone=36 +datum=WGS84 +units=m +no_defs';
  const [easting, northing] = proj4('EPSG:4326', projection, [rotated.longitude, rotated.latitude]);
  function layer(id, resolution, extra) {
    return {
      id, resolution, name: `${id} terrain`, rasterRelease: `mh-${id}-abc123`,
      producer: 'Surveying authority', verticalDatum: 'source-defined', attribution: 'https://mapterhorn.com/attribution/',
      ...extra,
    };
  }
  function bitmap(bits, count = 360 * 180) {
    const coverage = Buffer.alloc(Math.ceil(count / 8));
    for (const bit of bits) coverage[bit >> 3] |= 1 << (bit & 7);
    return coverage.toString('base64');
  }
  function degreeCoverage(south, west) {
    return bitmap([(south + 90) * 360 + west + 180]);
  }

  const dimensions = { width: 16, height: 8, magic: 'G30D' };
  const geographicGrid = { ...dimensions, west: 179.5, north: -18.5, step: 0.1, yStep: 0.11, reference: 4326 };
  const geoBounds = [179.5, -19.38, -178.9, -18.5, 16, 8];
  const fine = ['islandfine', 0, ...geoBounds, 'EPSG:5703', 0.3048006096, 0, 0, 0, 0.5];
  const duplicate = ['islandduplicate', 0, ...geoBounds];
  const coarse = ['islandcoarse', 0, ...geoBounds];
  const packedWest = easting - (2.8 + 0.2 * 3.2);
  const packedNorth = northing - (0.15 * 2.8 - 3.2);
  const mainGrid = {
    ...dimensions, west: packedWest, north: packedNorth, step: 1, reference: 90_000_001,
  };
  const { request, reads } = workerFixture(
    'glo30-regional-fixture', [[-180, -19, packDegree(-180, -19, [[135, 233, 36]])]],
    undefined, undefined, undefined,
    {
      release: regionalRelease,
      layers: [
        layer('islandduplicate', 0.5, { priority: 8 }),
        layer('islandfine', 1, { resolutions: [0.5], priority: 0 }),
        layer('islandcoarse', 20),
        layer('rotated', 1.5, { license: 'CC BY 4.0' }),
        layer('atlocal', 1),
      ],
      coverage: {
        0.5: degreeCoverage(-19, -180), 20: degreeCoverage(-19, -180),
        1: degreeCoverage(48, 16), 1.5: degreeCoverage(35, 33),
      },
      projections: {
        4326: { definition: '+proj=longlat +datum=WGS84 +no_defs', geographic: true },
        90_000_001: { definition: projection, geographic: false, crs: 'LOCAL:36' },
      },
      indexes: [
        ['-19/-180', { children: bitmap([22, 23], 100) }],
        ['-19/-180/2/2', { rasters: [duplicate, coarse, fine] }],
        ['-19/-180/2/3', { rasters: [coarse, fine] }],
        ['35/33', { rasters: [['rotated', 0, 33.2, 35, 33.3, 35.15, 16, 8, null, 2, 0.25, 0.2, 0.15]] }],
      ],
      objects: [
        ['mh-islandfine-abc123/rasters/islandfine/0.g30', packRaster(geographicGrid, [[7, 2, 1.234]])],
        ['mh-islandduplicate-abc123/rasters/islandduplicate/0.g30', packRaster(geographicGrid, [[7, 2, 12]])],
        ['mh-islandcoarse-abc123/rasters/islandcoarse/0.g30', packRaster(geographicGrid, [[8, 2, 24.5]])],
        ['mh-rotated-abc123/rasters/rotated/0.g30', packRaster(mainGrid, [[2, 3, 19.25]])],
      ],
    },
  );

  const metadataResponse = await request(get('/api'));
  assert.equal(metadataResponse.status, 200);
  const metadata = await metadataResponse.json();
  assert.deepEqual(metadata.datasets.map(({ id }) => id), [
    'mapterhorn-0-5m', 'at1', 'mapterhorn-1m', 'mapterhorn-1-5m', 'mapterhorn-20m', 'glo30',
  ]);
  assert.equal(metadata.datasets[0].scope, 'regional');
  assert.deepEqual(metadata.datasets[0].sources.map(({ id, name }) => [id, name]), [
    ['islandduplicate', 'islandduplicate terrain'], ['islandfine', 'islandfine terrain'],
  ]);
  assert.equal(metadata.datasets[3].sources[0].license, 'CC BY 4.0');
  assert.equal(reads.filter(({ key }) => key === `${regionalRelease}/manifest.json`).length, 1);

  const response = await request(batch([island, islandHole, islandMissingChild, rotated, vienna, island]));
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.deepEqual(results.map(({ dataset, elevation }) => [dataset, elevation]), [
    ['mapterhorn-0-5m', 0.38], ['mapterhorn-20m', 24.5], ['glo30', 36],
    ['mapterhorn-1-5m', 38.75], ['at1', 171.23], ['mapterhorn-0-5m', 0.38],
  ]);
  assert.deepEqual(results[0], {
    ...island, elevation: 0.38, unit: 'm', resolution: 0.5, dataset: 'mapterhorn-0-5m', release: regionalRelease,
    verticalDatum: 'EPSG:5703', sourceId: 'islandfine', horizontalCrs: 'EPSG:4326',
  });
  assert.equal(results[3].horizontalCrs, 'LOCAL:36');
  assert.deepEqual(results[5], results[0]);
  const touched = reads.map(({ key }) => key);
  assert.equal(touched.filter((key) => key === `${regionalRelease}/index/-19/-180.json`).length, 1);
  assert.equal(touched.filter((key) => key === `${regionalRelease}/index/-19/-180/2/3.json`).length, 1);
  assert.ok(!touched.includes(`${regionalRelease}/index/-19/-180/2/4.json`));
  assert.ok(!touched.includes(`${regionalRelease}/index/48/16.json`));
  assert.ok(!touched.some((key) => key.includes('/rasters/islandduplicate/')));
});

test('reads OSTN15 in bounded ranges and resolves an exact British cell at a strip boundary', async () => {
  const width = 661;
  const height = 1441;
  const bandBytes = width * height * 4;
  const gridKey = 'mh-grid-ostn15/grid.gshift';
  const grid = Buffer.alloc(48 + 2 * bandBytes);
  grid.write('OSTN15v1');
  grid.writeDoubleLE(-9, 8);
  grid.writeDoubleLE(61, 16);
  grid.writeDoubleLE(1 / 60, 24);
  grid.writeDoubleLE(1 / 120, 32);
  grid.writeUInt32LE(width, 40);
  grid.writeUInt32LE(height, 44);
  // Official shift posts for columns 532–533 and rows 1135–1137.
  const shifts = [
    [[1.8306219578, 1.8317660093], [1.8333050013, 1.8345140219], [1.8360470533, 1.8371599913]],
    [[-5.6930918694, -5.6990637779], [-5.6923170090, -5.6983499527], [-5.6916041374, -5.6976499557]],
  ];
  for (const [band, rows] of shifts.entries()) {
    for (const [row, values] of rows.entries()) {
      for (const [column, value] of values.entries()) {
        grid.writeFloatLE(value, 48 + band * bandBytes + ((1135 + row) * width + 532 + column) * 4);
      }
    }
  }
  const location = { latitude: 51.53333334, longitude: -0.1278 };
  const neighbor = { latitude: 51.53333341, longitude: -0.127799 };
  const rasterRelease = 'mh-ukengland-fixture';
  const coverage = Buffer.alloc(8100);
  const bit = (51 + 90) * 360 + 179;
  coverage[bit >> 3] |= 1 << (bit & 7);
  const config = {
    release: 'mapterhorn-regional-ostn15-fixture',
    layers: [{
      id: 'ukengland', rasterRelease, resolution: 1, verticalDatum: 'EPSG:5701',
      producer: 'Environment Agency', attribution: 'Ordnance Survey',
    }],
    coverage: { 1: coverage.toString('base64') },
    projections: { 27700: { definition: '+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 +ellps=airy +units=m +towgs84=446.448,-125.157,542.06,0.15,0.247,0.842,-20.489', geographic: false } },
    indexes: [['51/-1', { rasters: [['ukengland', 0, -0.128, 51.533, -0.127, 51.534, 8, 8]] }]],
    objects: [[`${rasterRelease}/rasters/ukengland/0.g30`, packRaster({
      width: 8, height: 8, west: 529950, north: 183267, step: 1, reference: 27700, magic: 'G30D',
    }, [[3, 3, 41.25], [4, 3, 99], [5, 3, 100]])]],
  };
  const missing = workerFixture('glo30-missing-ostn15-fixture', [], undefined, undefined, undefined, config);
  assert.equal((await missing.request(batch([location]))).status, 503);

  const { request, reads } = workerFixture('glo30-ostn15-fixture', [], undefined, undefined, undefined, {
    ...config, objects: [...config.objects, [gridKey, grid]],
  });
  const response = await request(batch([location, neighbor]));
  assert.equal(response.status, 200);
  const { results } = await response.json();
  assert.deepEqual(results.map(({ sourceId, horizontalCrs, elevation }) => [sourceId, horizontalCrs, elevation]), [
    ['ukengland', 'EPSG:27700', 41.25], ['ukengland', 'EPSG:27700', 41.25],
  ]);
  const stripOffset = 48 + 1119 * width * 4;
  assert.deepEqual(reads.filter(({ key }) => key === gridKey).map(({ range }) => range), [
    { offset: 0, length: 48 },
    { offset: stripOffset, length: 19 * width * 4 },
    { offset: stripOffset + bandBytes, length: 19 * width * 4 },
  ]);
  assert.equal((await request(batch([neighbor]))).status, 200);
  assert.equal(reads.filter(({ key }) => key === gridKey).length, 3);
});

test('prefers the newest US 1 m survey at a point and falls back on NoData', async () => {
  const before = { latitude: 42.357, longitude: -71.061 };
  const newerHole = { ...before, longitude: -71.055 };
  const layers = ['us1old', 'us1new', 'us1undated'].map((id, priority) => ({
    id, priority, resolution: 1, rasterRelease: `mh-${id}-fixture`, verticalDatum: 'EPSG:5703',
    producer: 'USGS', attribution: 'Mapterhorn',
  }));
  const coverage = Buffer.alloc(8100);
  const bit = (42 + 90) * 360 + 108;
  coverage[bit >> 3] |= 1 << (bit & 7);
  const samples = [[[1, 2, 31], [2, 2, 35]], [[1, 2, 46]], [[1, 2, 51], [2, 2, 55]]];
  const config = {
    release: 'mapterhorn-us1-survey-year-fixture',
    layers,
    coverage: { 1: coverage.toString('base64') },
    projections: { 4326: { definition: '+proj=longlat +datum=WGS84 +no_defs', geographic: true } },
    indexes: [['42/-72', { rasters: layers.map(({ id }, index) => [
      id, 0, -71.08, 42.30, -71.00, 42.38, 8, 8, null, null, null, null, null, null, [2014, 2022, null][index],
    ]) }]],
    objects: layers.map(({ id, rasterRelease }, index) => [`${rasterRelease}/rasters/${id}/0.g30`, packRaster({
      width: 8, height: 8, west: -71.08, north: 42.38, step: 0.01, reference: 4326, magic: 'G30D',
    }, samples[index])]),
  };
  const { request, reads } = workerFixture('glo30-survey-year-fixture', [], undefined, undefined, undefined, config);
  const winner = await request(get(`/api/elevation?lat=${before.latitude}&lon=${before.longitude}`));
  assert.equal(winner.status, 200);
  assert.equal((await winner.json()).sourceId, 'us1new');
  assert.ok(!reads.some(({ key }) => key.includes('/rasters/us1old/')));
  const response = await request(batch([before, newerHole]));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).results.map(({ sourceId, elevation }) => [sourceId, elevation]), [
    ['us1new', 46], ['us1old', 35],
  ]);
  assert.ok(!reads.some(({ key }) => key.includes('/rasters/us1undated/')));
});
