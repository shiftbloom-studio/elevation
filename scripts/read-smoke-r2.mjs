import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const command = promisify(execFile);
const temporaryTransportFailure = 75; // os.EX_TEMPFAIL from the Python R2 reader

export async function readR2(operation, key, ...range) {
  const args = ['scripts/data/read_smoke_r2.py', operation, key, ...range.map(String)];
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { stdout } = await command('python', args, { encoding: 'buffer', timeout: 45_000, maxBuffer: 1_300_000 });
      return stdout;
    } catch (error) {
      const detail = error.stderr?.toString().trim() || (error.killed ? 'Command timed out.' : 'Command failed.');
      if (attempt === 1 && error.code === temporaryTransportFailure) {
        console.warn(`Retrying R2 smoke test ${operation} for ${key}: ${detail}`);
        await sleep(500);
        continue;
      }
      console.error(`R2 smoke test ${operation} failed for ${key}: ${detail}`);
      throw error;
    }
  }
}
