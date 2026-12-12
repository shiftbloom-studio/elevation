import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const regionalBinding = 'MAPTERHORN_DATASET_RELEASE';
const retainedBindings = [
  'DATASET_RELEASE', 'GLOBAL_DATASET_RELEASE', 'US_DATASET_RELEASE',
  'DE_DATASET_RELEASE', 'IS_DATASET_RELEASE',
];

async function workerDetails(account, token, endpoint) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/elevation/${endpoint}`;
  let failure;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      // The next check can run minutes later, after the blocking R2 verification.
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', Connection: 'close' },
        redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 200) {
        const { success, result } = await response.json();
        assert.ok(success === true && result, `Cloudflare did not return elevation Worker ${endpoint}.`);
        return result;
      }
      await response.body?.cancel();
      failure = `HTTP ${response.status}`;
      if (response.status !== 408 && response.status !== 429 && response.status < 500) {
        throw new Error(`Could not read elevation Worker ${endpoint} (${failure}).`);
      }
    } catch (error) {
      if (!(error instanceof TypeError) && error.name !== 'TimeoutError') throw error;
      const code = error.cause?.code;
      failure = typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : error.name;
    }
    if (attempt < 3) {
      console.warn(`Retrying elevation Worker ${endpoint} after ${failure}.`);
      await sleep(attempt * 1_000);
    }
  }
  throw new Error(`Could not read elevation Worker ${endpoint} after 3 attempts (${failure}).`);
}

async function checkActiveBindings(account, token, desired, plan, exactVersion) {
  const [{ bindings }, { deployments }] = await Promise.all([
    workerDetails(account, token, 'settings'),
    workerDetails(account, token, 'deployments'),
  ]);
  assert.ok(Array.isArray(bindings), 'Missing active Worker bindings.');
  const versions = deployments?.[0]?.versions;
  assert.ok(versions?.length === 1 && versions[0].percentage === 100, 'The Worker must serve all traffic from one version.');
  const active = new Map(bindings.filter(({ type }) => type === 'plain_text').map(({ name, text }) => [name, text]));
  for (const binding of retainedBindings) {
    assert.ok(typeof desired[binding] === 'string' && active.get(binding) === desired[binding],
      `The configured ${binding} differs from production.`);
  }
  const regional = active.get(regionalBinding);
  assert.ok(regional === plan.previousRelease || regional === desired[regionalBinding],
    'The active regional release differs from the planned rollout baseline.');
  if (exactVersion) {
    assert.equal(regional, desired[regionalBinding], 'The planned regional release is not active.');
    assert.equal(versions[0].version_id, exactVersion, 'The planned Worker version is not active.');
  }
  if (regional === plan.previousRelease) {
    assert.equal(versions[0].version_id, plan.previousVersion, 'The active Worker version differs from the verified rollout baseline.');
  }
  console.log(`Verified ${regional} and ${desired.GLOBAL_DATASET_RELEASE} on Worker version ${versions[0].version_id} at 100% of traffic.`);
  return regional;
}


assert.equal(process.env.WORKERS_CI,'1');
assert.equal(process.env.WORKERS_CI_BRANCH,'codex/audit-regional-v31-log-status');
const config=JSON.parse(await readFile('wrangler.jsonc','utf8')), plan=JSON.parse(await readFile('scripts/data/workers-regional-release.json','utf8'));
const account=config.account_id, token=process.env.CLOUDFLARE_API_TOKEN;
const expectedVersion='77ea13cb-be58-4a57-a3d5-dd54caf44478';

const url=new URL('https://api.cloudflare.com/client/v4/accounts/'+account+'/builds/builds/a1140709-f2a7-4790-bcf1-0ec084f22eab/logs');
const messages=[];
for(let i=0;i<80;i++){
  const r=await fetch(url,{headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(20000)});
  assert.equal(r.status,200,'Project build credential lacks Workers Builds log read access.');
  const p=await r.json(); assert.ok(p.success && Array.isArray(p.result.lines));
  for (const line of p.result.lines) messages.push(line.map(String).join(' '));
  if(!p.result.truncated || !p.result.cursor) break;
  assert.notEqual(p.result.cursor,url.searchParams.get('cursor'));url.searchParams.set('cursor',p.result.cursor);
}
assert.ok(messages.length>0);
console.log('Past build log read via the project token.',{
  lines:messages.length,
  exactBefore:messages.some(s=>s.includes('77ea13cb-be58-4a57-a3d5-dd54caf44478 at 100%')),
  priorManifest:messages.some(s=>s.includes('Verified R2 mapterhorn-regional-v31')),
  canada:messages.some(s=>s.includes('Verified cahrdem2,')),
  norway:messages.some(s=>s.includes('Verified no,')),
  rangeTimeout:messages.some(s=>/Command timed out|ReadTimeoutError/.test(s)),
  bindingError:messages.some(s=>/differs from production|The planned .* is not active/.test(s)),
});

