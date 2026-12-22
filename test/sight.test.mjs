import assert from 'node:assert/strict';
import test from 'node:test';
import { distanceBetween, splitRuns } from '../src/web/route.ts';
import { checkSight, curveRise, sampleSight } from '../src/web/sight.ts';

const at = (latitude, longitude) => ({ latitude, longitude });
const ground = (elevations, spacing, verticalDatum = 'EPSG:9274') => elevations.map((elevation, index) => ({
  ...at(47, 11), distance: index * spacing, part: 0,
  height: elevation === null ? null : { elevation, verticalDatum: Array.isArray(verticalDatum) ? verticalDatum[index] : verticalDatum, dataset: 'grid', resolution: 1 },
}));
const check = (points, a, b) => checkSight(points, splitRuns(points), a, b);

test('bends the sight line by hand-calculated curvature and refraction', () => {
  // 5 km × 5 km × 0.87 ÷ (2 × 6,371.0088 km) = 1.707 m
  assert.ok(Math.abs(curveRise(5_000, 5_000) - 1.707) < .001);
  // 50 km × 50 km × 0.87 ÷ (2 × 6,371.0088 km) = 170.7 m
  assert.ok(Math.abs(curveRise(50_000, 50_000) - 170.7) < .05);
  // Over flat ground two people 1.7 m tall lose each other between 9.9 and 10 km.
  assert.equal(check(ground([0, 0, 0], 4_950), 1.7, 1.7).clear, true);
  assert.equal(check(ground([0, 0, 0], 5_000), 1.7, 1.7).clear, false);
});

test('names the blocking ground and gives the same answer from both ends', () => {
  const points = ground([400, 380, 620, 900, 610, 500, 700], 1_000);
  const forward = check(points, 2, 30);
  const back = check(points.toReversed().map((point, index) => ({ ...point, distance: index * 1_000 })), 30, 2);
  assert.equal(forward.clear, false);
  assert.equal(forward.tightest, 3);
  assert.equal(back.tightest, 3);
  assert.ok(Math.abs(forward.clearance - back.clearance) < 1e-6);
  assert.equal(check(points, 400, 400).clear, true);
});

test('gives no answer over a data gap or two height systems', () => {
  assert.equal(check(ground([100, null, 100], 1_000), 50, 50), undefined);
  assert.equal(check(ground([100, 900, 100], 1_000, ['EPSG:9274', 'EPSG:9274', 'EPSG:7837']), 2, 2), undefined);
});

test('reads the same points along the shortest way in both directions', () => {
  const a = at(47.8, -122.4);
  const b = at(46.85, -121.76);
  const forward = sampleSight(a, b);
  const back = sampleSight(b, a).reverse();
  assert.equal(forward.length, 256);
  assert.deepEqual(forward.map(({ latitude, longitude }) => [latitude, longitude]), back.map(({ latitude, longitude }) => [latitude, longitude]));
  assert.ok(Math.abs(forward[100].distance - distanceBetween(a, forward[100])) < .1);
  assert.throws(() => sampleSight(at(0, 0), at(0, 10)), /1,000 km/);
  assert.ok(sampleSight(at(-17, 179.5), at(-17, -179.5)).every(({ longitude }) => Math.abs(longitude) >= 179.5));
});
