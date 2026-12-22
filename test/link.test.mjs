import assert from 'node:assert/strict';
import test from 'node:test';
import { isLink, readLink, writeLink } from '../src/web/link.ts';

const a = { latitude: 46.918586, longitude: 9.172021 };
const b = { latitude: -17.5, longitude: -179.9 };

test('reads back every link it writes', () => {
  for (const link of [
    { tool: 'route', points: [a, b, a] },
    { tool: 'sight', points: [a, b], heights: [1.7, 30] },
    { tool: 'sun', points: [a], day: '2027-03-13' },
  ]) assert.deepEqual(readLink(writeLink(link)), link);
});

test('refuses broken links and leaves other anchors alone', () => {
  for (const hash of [
    '#route=46,9', '#route=46,9;', '#route=46,9;91,9', '#route=46,9;<b>,9', `#route=${Array(151).fill('46,9').join(';')}`,
    '#sight=46,9;47,9', '#sight=46,9;47,9&heights=1,2000', '#sun=46,9', '#sun=46,9&day=2027-02-30', '#sun=46,9&day=1800-01-01',
  ]) {
    assert.equal(isLink(hash), true);
    assert.equal(readLink(hash), undefined, hash);
  }
  assert.equal(isLink('#api-guide'), false);
});
