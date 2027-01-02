import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const TAG = 'reapi-cache-latest';
const FILES = [
  'reapi-cache-linux-x64.gz',
  'reapi-cache-linux-arm64.gz',
  'reapi-cache-darwin-arm64.gz',
];

main();

function main() {
  const [distArg] = process.argv.slice(2);
  if (!distArg) {
    throw new Error('Usage: publish.mjs <directory with reapi-cache-<platform>.gz>');
  }
  const repository = requireEnv('GITHUB_REPOSITORY');
  const sha = requireEnv('GITHUB_SHA');
  const distDir = resolve(distArg);
  const checksumPath = join(distDir, 'SHA256SUMS.txt');
  const checksums = FILES.map((file) => `${sha256Hex(join(distDir, file))}  ${file}\n`).join('');
  writeFileSync(checksumPath, checksums, 'utf8');
  const assets = [...FILES, 'SHA256SUMS.txt'];
  if (releaseExists(repository)) {
    runGh(distDir, ['release', 'upload', TAG, '--repo', repository, '--clobber', ...assets]);
    runGh(distDir, ['api', '--silent', '--method', 'PATCH', `repos/${repository}/git/refs/tags/${TAG}`, '-f', `sha=${sha}`, '-F', 'force=true']);
    runGh(distDir, ['release', 'edit', TAG, '--repo', repository, '--notes', `Built from ${sha}.`]);
    return;
  }
  runGh(distDir, [
    'release',
    'create',
    TAG,
    '--repo',
    repository,
    '--target',
    sha,
    '--title',
    'reapi-cache (latest)',
    '--notes',
    `Built from ${sha}.`,
    ...assets,
  ]);
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set`);
  }
  return value;
}

function sha256Hex(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function releaseExists(repository) {
  const result = spawnSync('gh', ['release', 'view', TAG, '--repo', repository], { stdio: 'ignore' });
  if (result.error) {
    throw result.error;
  }
  return result.status === 0;
}

function runGh(cwd, args) {
  const result = spawnSync('gh', args, { cwd, stdio: 'inherit' });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`gh ${args.join(' ')} exited with ${result.status}`);
  }
}
