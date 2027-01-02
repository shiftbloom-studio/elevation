import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { daylight, readSun, sunPosition } from '../src/web/sun.ts';
import { distanceBetween } from '../src/web/route.ts';

const HOUR = 3_600_000;
const place = { latitude: 46.92, longitude: 9.17 };
/** Looks up made-up ground from its distance and its direction in degrees, both seen from the place. */
const ground = (height) => async (points) => points.map((point) => {
  const east = (point.longitude - place.longitude) * Math.cos(place.latitude * Math.PI / 180);
  const azimuth = (Math.atan2(east, point.latitude - place.latitude) * 180 / Math.PI + 360) % 360;
  const elevation = height(distanceBetween(place, point), azimuth);
  return { ...point, height: elevation === null ? null : { elevation, verticalDatum: 'EPSG:9274', dataset: 'grid', resolution: 1 } };
});

test('puts the sun where JPL Horizons has it', () => {
  // Airless azimuth and altitude from https://ssd.jpl.nasa.gov/api/horizons.api, target 10.
  for (const [time, latitude, longitude, azimuth, altitude] of [
    ['2026-12-21T09:00:00Z', 46.92, 9.17, 147.0428, 12.7506],
    ['2026-06-21T23:00:00Z', 69.65, 18.96, 3.1983, 3.1180],
    ['2030-10-03T05:10:00Z', 38.1, 13.36, 95.3421, 0.3569],
    ['2024-02-29T12:00:00Z', 59.88, 8.58, 185.8731, 22.3041],
  ]) {
    const sun = sunPosition(Date.parse(time), { latitude, longitude });
    assert.ok(Math.abs(sun.azimuth - azimuth) < .02, `${time} azimuth ${sun.azimuth}`);
    assert.ok(Math.abs(sun.altitude - altitude) < .01, `${time} altitude ${sun.altitude}`);
  }
});

test('finds the moments the sun clears a ridge and goes behind it', async () => {
  // A ridge 1,000 m high stands 5 km away all around: atan((1,000 − 1.7 − 1.7) ÷ 5,000) = 11.26°.
  const day = await readSun(place, '2026-12-21', ground((distance) => 500 + Math.max(0, 1_000 - Math.abs(distance - 5_000) * .7)));
  assert.deepEqual(day.spans.map(({ state }) => state), ['shade', 'sun', 'shade']);
  for (const time of [day.spans[1].from, day.spans[1].to]) {
    const { altitude, radius } = sunPosition(time, place);
    assert.ok(Math.abs(altitude + radius + .075 - 11.26) < .1, `${altitude}`);
  }
  assert.ok(day.points.length <= 1_025);
});

test('matches the open horizon on flat land and knows the polar night and day', async () => {
  const flat = await readSun(place, '2026-12-21', ground(() => 0));
  const hours = daylight('2026-12-21', place, 0);
  assert.deepEqual(flat.spans.map(({ state }) => state), ['sun']);
  assert.ok(Math.abs(flat.spans[0].from - hours.from) < 2 * 60_000);
  assert.equal(daylight('2026-12-21', { latitude: 75, longitude: 20 }, 0), undefined);
  const north = daylight('2026-06-21', { latitude: 75, longitude: 20 }, 0);
  assert.equal(north.to - north.from, 24 * HOUR);
});

test('gives no answer while the sun stands over a data gap, unless nearer ground hides it', async () => {
  const gap = (near) => ground((distance, azimuth) => azimuth < 180 && distance > 3_000 ? null : near && azimuth < 180 && distance > 1_000 && distance < 1_400 ? 2_000 : 0);
  const open = await readSun(place, '2026-12-21', gap(false));
  assert.deepEqual(open.spans.map(({ state }) => state), ['unknown', 'sun']);
  const hidden = await readSun(place, '2026-12-21', gap(true));
  assert.deepEqual(hidden.spans.map(({ state }) => state), ['shade', 'sun']);
  assert.equal(await readSun(place, '2026-12-21', ground(() => null)), undefined);
});

test('answers two days in a row within the public rate limit', async () => {
  const config = await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const limits = [...config.matchAll(/"limit": (\d+), "period": 10 /g)].map(([, limit]) => Number(limit));
  assert.equal(limits.length, 2);
  const rough = (distance, azimuth) => 1_500 + 900 * Math.sin(distance / 900) * Math.cos(azimuth / 7) + 300 * Math.sin(distance / 130 + azimuth);
  for (const height of [() => 0, rough, (distance, azimuth) => azimuth < 120 && distance > 3_000 ? null : rough(distance, azimuth)]) {
    for (const day of ['2026-12-21', '2027-03-21', '2027-06-21']) {
      let units = 0;
      await readSun(place, day, (points) => {
        // A request takes up to 32 points and costs two units more than it has points.
        units += points.length + 2 * Math.ceil(points.length / 32);
        return ground(height)(points);
      });
      assert.ok(units > 500 && 2 * units <= Math.min(...limits), `${units} units on ${day}`);
    }
  }
});
