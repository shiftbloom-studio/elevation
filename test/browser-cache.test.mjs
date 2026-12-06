import assert from 'node:assert/strict';
import test from 'node:test';

const firstGeneration = 'a'.repeat(64);
const secondGeneration = 'b'.repeat(64);
const reading = { elevation: 3.45, unit: 'm', resolution: 10, dataset: 'is-dem', verticalDatum: 'EPSG:8089' };

test('keeps bounded, exact-point elevations across reloads and expires old generations', async (context) => {
  const saved = new Map();
  context.mock.method(Date, 'now', () => 1_000);
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key) => saved.get(key), setItem: (key, value) => saved.set(key, value) },
  });
  context.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });

  const lookup = await import('../src/web/elevation-cache.ts?initial');
  assert.equal(lookup.elevationGeneration(new Headers({ 'X-Elevation-Generation': firstGeneration })), firstGeneration);
  assert.equal(lookup.elevationGeneration(new Headers({ 'X-Elevation-Generation': 'invalid' })), null);
  assert.equal(lookup.isElevation({ ...reading, elevation: Infinity }), false);

  const keys = Array.from({ length: 65 }, (_, index) => `lat=64.1466&lon=-21.${9426000 + index}`);
  for (const key of keys) lookup.saveElevation(key, firstGeneration, reading);
  assert.equal(lookup.getSavedElevation(keys[0]), undefined);
  assert.equal(lookup.getSavedElevation('lat=64.1466001&lon=-21.9426064'), undefined);

  const reloaded = await import('../src/web/elevation-cache.ts?reload');
  assert.deepEqual(reloaded.getSavedElevation(keys[64]), { generation: firstGeneration, value: reading });
  reloaded.saveElevation(keys[64], secondGeneration, reading);
  assert.equal(reloaded.getSavedElevation(keys[63]), undefined);
  assert.equal(reloaded.getSavedElevation(keys[64]).generation, secondGeneration);

  Date.now.mock.mockImplementation(() => 1_000 + 24 * 60 * 60 * 1_000);
  assert.equal(reloaded.getSavedElevation(keys[64]), undefined);
});

test('continues to cache in memory when the browser blocks storage', async (context) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() { throw new DOMException('Denied', 'SecurityError'); },
  });
  context.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });

  const lookup = await import('../src/web/elevation-cache.ts?blocked');
  const query = 'lat=64.1466&lon=-21.9426';
  assert.equal(lookup.getSavedElevation(query), undefined);
  lookup.saveElevation(query, firstGeneration, reading);
  assert.deepEqual(lookup.getSavedElevation(query), { generation: firstGeneration, value: reading });
});
