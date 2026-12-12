import assert from 'node:assert/strict';
assert.equal(process.env.WORKERS_CI, '1');
assert.equal(process.env.WORKERS_CI_BRANCH, 'codex/audit-regional-public-http');
const origin = 'https://elevation.shiftbloom.studio';
const cells = [
  { latitude: 37.3228751624, longitude: -4.0000012475, elevation: 885.87, unit: 'm', resolution: 2,
    dataset: 'mapterhorn-2m', sourceId: 'es2a', release: 'mapterhorn-regional-v30', verticalDatum: 'source-defined',
    horizontalCrs: 'EPSG:4326' },
  { latitude: -89.5, longitude: -177.5, elevation: 2895.53, unit: 'm', resolution: 30,
    dataset: 'glo30', release: 'glo30-mapterhorn-v1', verticalDatum: 'EPSG:3855' },
];
const results = await Promise.allSettled(cells.map(async (cell) => {
  const url = new URL('/api/elevation', origin);
  url.search = new URLSearchParams({lat: cell.latitude, lon: cell.longitude}).toString();
  const response = await fetch(url, {redirect: 'error', signal: AbortSignal.timeout(20000)});
  console.log('PUBLIC_CI_HTTP', url.href, response.status, response.headers.get('cf-mitigated') ?? 'none',
    response.headers.get('content-type'));
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Public API returned HTTP ' + response.status);
  }
  const value = await response.json();
  for (const [k,v] of Object.entries(cell)) {
    if (k === 'elevation') assert.ok(Math.abs(value.elevation - v) <= 0.02);
    else assert.equal(value[k], v);
  }
  console.log('PUBLIC_CI_VALUE', url.href, JSON.stringify(value));
}));
assert.ok(results.every(result => result.status === 'fulfilled'), 'Both ordinary public API requests must pass.');
