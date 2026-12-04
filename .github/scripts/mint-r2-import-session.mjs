import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';

const ttlSeconds = 24 * 60 * 60;
const expectedContext = {
  GITHUB_ACTIONS: 'true',
  GITHUB_REPOSITORY: 'shiftbloom-studio/elevation',
  GITHUB_REF: 'refs/heads/codex/elevation-national-r2-session',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_ACTOR: 'CuzImMartin',
  GITHUB_TRIGGERING_ACTOR: 'CuzImMartin',
  DATASET_SCOPE: 'national',
};

const verifyParent = `
import json
import os
import sys

sys.path.insert(0, 'scripts/data')
from r2_release import rclone_environment

config = rclone_environment()
sys.stdout.write(json.dumps({
    'accountId': os.environ['CF_ACCOUNT_ID'].lower(),
    'accessKeyId': config['RCLONE_CONFIG_ELEVATION_ACCESS_KEY_ID'],
    'secretAccessKey': config['RCLONE_CONFIG_ELEVATION_SECRET_ACCESS_KEY'],
    'endpoint': config['RCLONE_CONFIG_ELEVATION_ENDPOINT'],
}))
`;

function verifiedParentCredentials(environment) {
  const { PATH, CF_ACCOUNT_ID, R2_BUCKET_EDIT_API_KEY } = environment;
  return JSON.parse(execFileSync('python', ['-I', '-B', '-S', '-c', verifyParent], {
    env: { PATH, CF_ACCOUNT_ID, R2_BUCKET_EDIT_API_KEY },
    encoding: 'utf8',
    maxBuffer: 8_192,
    timeout: 45_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

function jwtSegment(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export function mintCredentials(parent, issuedAt = Math.floor(Date.now() / 1000)) {
  const { accountId, accessKeyId, secretAccessKey, endpoint } = parent;
  if (!/^[0-9a-f]{32}$/.test(accountId) || !/^[0-9a-f]{32}$/.test(accessKeyId) ||
      !/^[0-9a-f]{64}$/.test(secretAccessKey) || endpoint !== `https://${accountId}.r2.cloudflarestorage.com`) {
    throw new Error('Invalid verified R2 credentials.');
  }

  const expiresAt = issuedAt + ttlSeconds;
  const jwtHeader = jwtSegment({ alg: 'HS256', typ: 'JWT' });
  const jwtClaims = jwtSegment({
    sub: accountId,
    iss: accessKeyId,
    aud: new URL(endpoint).host,
    iat: issuedAt,
    exp: expiresAt,
    bucket: 'elevation-at',
    actions: [
      'HeadObject', 'GetObject', 'ListObjectsV2', 'PutObject',
      'CreateMultipartUpload', 'UploadPart', 'CompleteMultipartUpload', 'AbortMultipartUpload',
    ],
    paths: { prefixPaths: ['at1-2025-v1/', 'sources/at1/'], objectPaths: [] },
  });
  const signingInput = `${jwtHeader}.${jwtClaims}`;
  const signature = createHmac('sha256', secretAccessKey).update(signingInput).digest('base64url');
  const jwt = `${signingInput}.${signature}`;

  return {
    accountId,
    accessKeyId,
    secretAccessKey: createHash('sha256').update(jwt).digest('hex'),
    sessionToken: Buffer.from(`jwt/${jwt}`, 'ascii').toString('base64'),
    expiresAt,
  };
}

if (import.meta.main) {
  if (process.stdout.isTTY || !Object.entries(expectedContext).every(([name, value]) => process.env[name] === value)) {
    console.error('This script requires the authorized national import workflow and an encryption pipe.');
    process.exitCode = 1;
  } else {
    try {
      const session = mintCredentials(verifiedParentCredentials(process.env));
      process.stdout.write(JSON.stringify(session));
    } catch {
      console.error('Could not prepare the short-lived R2 import session.');
      process.exitCode = 1;
    }
  }
}
