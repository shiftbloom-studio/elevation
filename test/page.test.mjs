import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../src/worker/index.ts';

const origin = 'https://elevation.example';
const policy = "default-src 'none'; script-src 'self'; connect-src 'self' https://tiles.openfreemap.org";
const noncePattern = / 'nonce-([A-Za-z0-9+/]{22}==)'/;

test('adds a fresh Precursor nonce to each HTML response and bypasses stale cache validators', async () => {
  const html = '<!doctype html><title>Elevation</title>';
  const env = {
    ASSETS: {
      async fetch(request) {
        assert.equal(request.headers.get('If-None-Match'), null);
        assert.equal(request.headers.get('Range'), null);
        assert.equal(request.headers.get('If-Modified-Since'), null);
        assert.equal(request.headers.get('If-Range'), null);
        assert.equal(request.headers.get('Accept-Language'), 'de-AT');
        return new Response(html, {
          headers: {
            'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': policy,
            'Cache-Control': 'public, max-age=0, must-revalidate', 'X-Frame-Options': 'DENY',
            ETag: '"old"', 'Last-Modified': 'Tue, 03 Dec 2024 12:00:00 GMT',
          },
        });
      },
    },
  };
  const first = await worker.fetch(new Request(origin, { headers: { 'Accept-Language': 'de-AT' } }), env);
  const second = await worker.fetch(new Request(origin, { headers: {
    'Accept-Language': 'de-AT', 'If-None-Match': '"old"', Range: 'bytes=0-8',
    'If-Modified-Since': 'Tue, 03 Dec 2024 12:00:00 GMT', 'If-Range': '"old"',
  } }), env);

  const nonces = [];
  for (const response of [first, second]) {
    const csp = response.headers.get('Content-Security-Policy');
    const nonce = csp.match(noncePattern)?.[1];
    assert.ok(nonce);
    nonces.push(nonce);
    assert.equal(csp.replace(noncePattern, ''), policy);
    assert.match(csp, /script-src 'self' 'nonce-/);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('X-Frame-Options'), 'DENY');
    assert.equal(response.headers.get('ETag'), null);
    assert.equal(response.headers.get('Last-Modified'), null);
    assert.equal(await response.text(), html);
  }
  assert.notEqual(nonces[0], nonces[1]);
});

test('preserves the static index redirect and its query string', async () => {
  const redirect = new Response(null, { status: 307, headers: { Location: '/?ref=map' } });
  const env = {
    ASSETS: {
      async fetch(request) {
        assert.equal(request.url, origin + '/index.html?ref=map');
        assert.equal(request.redirect, 'manual');
        return redirect;
      },
    },
  };
  assert.equal(await worker.fetch(new Request(origin + '/index.html?ref=map'), env), redirect);
});
