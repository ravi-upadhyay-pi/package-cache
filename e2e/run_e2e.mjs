import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixture');
const TARGETS = ['//:file', '//:directory', '//:large'];
const DEFAULT_NODE_DIRS = ['/usr/local/bin', '/usr/bin', '/bin'];
const DEFAULT_NODE_PATH = DEFAULT_NODE_DIRS.join(':');
const READY_TIMEOUT_MS = 30_000;

await main();

async function main() {
  const [mode, binaryArg, keyPrefix, manifestArg] = process.argv.slice(2);
  if (!mode || !binaryArg) {
    throw new Error('Usage: run_e2e.mjs <local|gha-save|gha-restore> <package-cache-binary> [key-prefix] [manifest-file]');
  }
  const binary = resolve(binaryArg);
  if (mode === 'local') {
    await runLocal(binary);
    process.stdout.write('PASS\n');
    return;
  }
  if (!keyPrefix || !manifestArg) {
    throw new Error(`mode ${mode} requires <key-prefix> and <manifest-file>`);
  }
  const manifestPath = resolve(manifestArg);
  if (mode === 'gha-save') {
    await runGhaSave(binary, keyPrefix, manifestPath);
  } else if (mode === 'gha-restore') {
    await runGhaRestore(binary, keyPrefix, manifestPath);
  } else {
    throw new Error(`unknown mode: ${mode}`);
  }
  process.stdout.write('PASS\n');
}

/** Runs a cold build, cleans `weld-out/`, rebuilds from the local cache, and checks the flush summary. */
async function runLocal(binary) {
  await withWorkspace(binary, [], async (context) => {
    const coldChecksums = buildAndChecksum(context.projectDir, 'cold');
    runWeldText(context.projectDir, ['clean']);
    const warmChecksums = buildAndChecksum(context.projectDir, 'warm');
    assertEqual(warmChecksums, coldChecksums, 'warm build outputs differ from cold build');
    const summary = await flushAndWait(context);
    assertMatches(summary, /action results: 3 hits/, 'flush summary');
  });
}

/** Builds cold against GitHub Actions cache, writes the output manifest, and checks uploads on flush. */
async function runGhaSave(binary, keyPrefix, manifestPath) {
  const args = ['--store=gha', '--key-prefix', keyPrefix, '--version-salt', 'e2e', '--writable'];
  await withWorkspace(binary, args, async (context) => {
    const checksums = buildAndChecksum(context.projectDir, 'cold');
    writeFileSync(manifestPath, checksums, 'utf8');
    const summary = await flushAndWait(context);
    assertMatches(summary, /in use, [1-9][0-9]* uploaded/, 'flush summary');
  });
}

/** Restores the build from GitHub Actions cache on a fresh workspace and verifies checksums and stats. */
async function runGhaRestore(binary, keyPrefix, manifestPath) {
  const expected = readFileSync(manifestPath, 'utf8');
  for (const mode of ['eager', 'lazy']) {
    const args = ['--store=gha', '--key-prefix', keyPrefix, '--version-salt', 'e2e', `--pack-validation=${mode}`];
    await withWorkspace(binary, args, async (context) => {
      const actual = buildAndChecksum(context.projectDir, 'warm');
      assertEqual(actual, expected, `${mode} restored outputs differ from saved manifest`);
      const summary = await flushAndWait(context);
      assertMatches(summary, /action results: 3 hits, 0 misses/, `${mode} flush summary`);
      assertMatches(summary, /[1-9][0-9]* range/, `${mode} flush summary`);
      if (mode === 'lazy') {
        assertMatches(summary, /validation: 0 ms cumulative/, 'lazy flush summary');
      }
    });
  }
}

async function withWorkspace(binary, serverArgs, action) {
  const tempDir = mkdtempSync(join(tmpdir(), 'package-cache-e2e-'));
  const projectDir = join(tempDir, 'project');
  const workDir = join(tempDir, 'work');
  const port = await allocateFreePort();
  let server = null;
  try {
    cpSync(FIXTURE_DIR, projectDir, { recursive: true });
    renameSync(join(projectDir, 'BUILD.fixture'), join(projectDir, 'BUILD'));
    writeFileSync(join(projectDir, '.weld.local'), renderLocalConfig(port), 'utf8');
    server = await startServer(binary, port, workDir, serverArgs);
    await action({ binary, port, projectDir, server });
  } finally {
    stopIfRunning(server?.child);
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function renderLocalConfig(port) {
  const lines = [`cache(address: "grpc://127.0.0.1:${port}", upload: true, tls: false)`];
  const nodePath = resolveNodePath();
  if (nodePath !== DEFAULT_NODE_PATH) {
    lines.push(`config({e2e: {node_path: "${escapeWeldString(nodePath)}"}})`);
  }
  return `${lines.join('\n')}\n`;
}

function resolveNodePath() {
  const hasDefaultNode = DEFAULT_NODE_DIRS.some((dir) => existsSync(join(dir, 'node')));
  return hasDefaultNode ? DEFAULT_NODE_PATH : dirname(process.execPath);
}

function escapeWeldString(value) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function allocateFreePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (!address || typeof address === 'string') {
        probe.close(() => reject(new Error('failed to allocate loopback port')));
        return;
      }
      probe.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolvePort(address.port);
      });
    });
  });
}

function startServer(binary, port, workDir, extraArgs) {
  const args = ['serve', '--port', String(port), '--work-dir', workDir, ...extraArgs];
  const child = spawn(binary, args, { stdio: ['ignore', 'inherit', 'pipe'] });
  const state = { child, stderr: '', exited: null };
  const exitPromise = new Promise((resolveExit) => {
    child.on('exit', (code, signal) => {
      state.exited = { code, signal };
      resolveExit(state.exited);
    });
  });
  return new Promise((resolveReady, reject) => {
    const timer = setTimeout(() => {
      stopIfRunning(child);
      reject(new Error(`server did not start within ${READY_TIMEOUT_MS} ms:\n${state.stderr}`));
    }, READY_TIMEOUT_MS);
    const finish = (fn, value) => {
      clearTimeout(timer);
      fn(value);
    };
    child.on('error', (error) => finish(reject, error));
    child.on('exit', (code, signal) => {
      finish(reject, new Error(`server exited before listening (code=${code}, signal=${signal}):\n${state.stderr}`));
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      state.stderr += text;
      if (state.stderr.includes('listening on')) {
        finish(resolveReady, { child, exitPromise, state });
      }
    });
  });
}

function buildAndChecksum(projectDir, expectMode) {
  const output = runWeld(projectDir, ['--json', 'build', ...TARGETS]);
  if (!output.ok) {
    throw new Error(`weld build failed: ${output.error ?? 'unknown error'}`);
  }
  const { cache_lookups: lookups, cache_local_hits: localHits, cache_remote_hits: remoteHits } = output.stats;
  const hits = localHits + remoteHits;
  if (expectMode === 'cold' && hits !== 0) {
    throw new Error(`expected 0 cache hits on cold build, got ${hits}/${lookups}`);
  }
  if (expectMode === 'warm' && (lookups === 0 || hits !== lookups)) {
    throw new Error(`expected 100% cache hits on warm build, got ${hits}/${lookups}`);
  }
  const lines = [];
  for (let i = 0; i < output.outputs.length; i++) {
    const fullPath = resolve(projectDir, output.outputs[i]);
    const label = TARGETS[i] ?? output.outputs[i];
    collectChecksums(label, fullPath, fullPath, lines);
  }
  if (lines.length === 0) {
    throw new Error('weld build produced no materialized files');
  }
  lines.sort();
  return `${lines.join('\n')}\n`;
}

function collectChecksums(label, rootPath, currentPath, lines) {
  const stats = statSync(currentPath);
  if (stats.isDirectory()) {
    for (const entry of readdirSync(currentPath)) {
      collectChecksums(label, rootPath, join(currentPath, entry), lines);
    }
    return;
  }
  const digest = createHash('sha256').update(readFileSync(currentPath)).digest('hex');
  const relPath = currentPath === rootPath ? '.' : relative(rootPath, currentPath).replace(/\\/g, '/');
  const mode = (stats.mode & 0o111) !== 0 ? 'x' : '-';
  lines.push(`${label} ${relPath} ${digest} ${mode}`);
}

function runWeld(projectDir, args) {
  return JSON.parse(runWeldText(projectDir, args));
}

function runWeldText(projectDir, args) {
  const result = spawnSync('weld', ['--no-daemon', ...args], { cwd: projectDir, encoding: 'utf8' });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`weld ${args.join(' ')} exited with ${result.status}:\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

async function flushAndWait(context) {
  const result = spawnSync(context.binary, ['flush', '--port', String(context.port)], { encoding: 'utf8' });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`package-cache flush exited with ${result.status}:\n${result.stderr}\n${context.server.state.stderr}`);
  }
  const summary = result.stdout;
  process.stdout.write(summary);
  const exit = await context.server.exitPromise;
  if (exit.code !== 0) {
    throw new Error(`server exited with code=${exit.code}, signal=${exit.signal}:\n${context.server.state.stderr}`);
  }
  return summary;
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}\nexpected:\n${expected}\nactual:\n${actual}`);
  }
}

function assertMatches(text, pattern, label) {
  if (!pattern.test(text)) {
    throw new Error(`${label} did not match ${pattern}:\n${text}`);
  }
}

function stopIfRunning(child) {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
  }
}
