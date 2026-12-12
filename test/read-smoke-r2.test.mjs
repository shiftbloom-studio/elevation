import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { readR2 } from '../scripts/read-smoke-r2.mjs';

test('private R2 probes retry only an explicitly transient failure and retain every range argument', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'elevation-smoke-'));
  const originalPath = process.env.PATH;
  const executable = join(dir, 'python');
  const log = join(dir, 'calls');
  const args = ['range', 'sources/us1db/test.tar', 100, 8, 200, '"cafebabecafebabecafebabecafebabe"'];
  try {
    process.env.PATH = dir + delimiter + originalPath;
    async function configure(codes) {
      await writeFile(log, '');
      await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const filename = ${JSON.stringify(log)};
const index = fs.readFileSync(filename, 'utf8').trim().split('\\n').filter(Boolean).length;
fs.appendFileSync(filename, JSON.stringify(process.argv.slice(2)) + '\\n');
const code = ${JSON.stringify(codes)}[index];
if (code === undefined) process.exit(123);
if (!code) process.stdout.write('verified');
process.exitCode = code;
`);
      await chmod(executable, 0o700);
    }
    async function calls() {
      return (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    }
    const expected = ['scripts/data/read_smoke_r2.py', ...args.map(String)];
    await configure([75, 0]);
    assert.equal((await readR2(...args)).toString(), 'verified');
    assert.deepEqual(await calls(), [expected, expected]);

    await configure([75, 75]);
    await assert.rejects(readR2(...args), { code: 75 });
    assert.deepEqual(await calls(), [expected, expected]);

    await configure([1]);
    await assert.rejects(readR2(...args), { code: 1 });
    assert.deepEqual(await calls(), [expected]);
  } finally {
    process.env.PATH = originalPath;
    await rm(dir, { recursive: true, force: true });
  }
});
