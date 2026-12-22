import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_SAMPLES, continuousLongitudes, distanceBetween, profileCsv, sampleRoute, splitRuns, summarize } from '../src/web/route.ts';

const at = (latitude, longitude) => ({ latitude, longitude });

test('samples a route within the limit and keeps its corners', () => {
  const corners = [at(47, 11), at(47.02, 11.5), at(47.4, 11.51), at(47.41, 11.52)];
  const samples = sampleRoute([corners]);
  assert.ok(samples.length <= MAX_SAMPLES && samples.length > 200);
  for (const corner of corners) {
    assert.ok(samples.some(({ latitude, longitude }) => latitude === corner.latitude && longitude === corner.longitude));
  }

  // A dense recording is measured along the recording, not across the sampled points.
  const zigzag = Array.from({ length: 5_000 }, (_, index) => at(47 + index * 1e-5, 11 + (index % 2) * 1e-4));
  const walked = zigzag.slice(1).reduce((sum, point, index) => sum + distanceBetween(zigzag[index], point), 0);
  const dense = sampleRoute([zigzag]);
  assert.ok(dense.length <= MAX_SAMPLES);
  assert.ok(Math.abs(dense.at(-1).distance - walked) < 1);

  const many = Array.from({ length: 60 }, (_, index) => [at(40 + index * .1, 5), at(40.01 + index * .1, 5)]);
  assert.ok(sampleRoute(many).length <= MAX_SAMPLES);
  assert.throws(() => sampleRoute([[at(47, 11), at(47, 11)]]), /two different points/);

  const jumps = Array.from({ length: 60_000 }, (_, index) => at(index % 2 ? 60 : -60, index % 360 - 180));
  assert.throws(() => sampleRoute([jumps]), /longer than 100,000 km/);

  const pacific = sampleRoute([[at(0, 179), at(0, -179)]]);
  assert.ok(pacific.at(-1).distance < 230_000);
  assert.ok(pacific.every(({ longitude }) => Math.abs(longitude) >= 179 && Math.abs(longitude) <= 180));
  assert.equal(continuousLongitudes(pacific).at(-1), 181);
});

test('never joins two height systems, a data gap or two track parts', () => {
  const height = (elevation, verticalDatum, sourceId) => ({ elevation, verticalDatum, sourceId, dataset: 'grid', resolution: 1 });
  const heights = [
    height(100, 'EPSG:9274'), height(110, 'EPSG:9274'), height(105, 'EPSG:9274'),
    height(500, 'source-defined', 'a'), height(501, 'source-defined', 'a'),
    height(900, 'source-defined', 'b'),
    null, null,
    height(200, 'source-defined', 'b'), height(190, 'source-defined', 'b'),
    height(700, 'source-defined', 'b'),
  ];
  const points = heights.map((value, index) => ({ ...at(47, 11), distance: index * 10, part: index === 10 ? 1 : 0, height: value }));
  const runs = splitRuns(points);
  assert.deepEqual(runs.map(({ from, to }) => [from, to]), [[0, 2], [3, 4], [5, 5], [6, 7], [8, 9], [10, 10]]);
  assert.deepEqual(summarize(points, runs), { distance: 100, climb: 11, descent: 15, lowest: 100, highest: 900 });
  assert.equal(profileCsv(points).split('\r\n')[7], '60.0,47,11,,,,,,1');
});
