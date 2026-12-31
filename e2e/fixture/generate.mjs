import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const CHUNK_BYTES = 1024 * 1024;
const [mode, outPath, sizeArg] = process.argv.slice(2);

if (mode === 'file') {
  writeRandomFile(outPath, Number(sizeArg));
} else if (mode === 'dir') {
  mkdirSync(join(outPath, 'nested'), { recursive: true });
  writeRandomFile(join(outPath, 'top'), 16);
  writeRandomFile(join(outPath, 'nested', 'leaf'), 16);
} else {
  throw new Error(`unknown mode: ${mode}`);
}

/** Writes `totalBytes` of random bytes to `path` in bounded chunks. */
function writeRandomFile(path, totalBytes) {
  if (totalBytes <= CHUNK_BYTES) {
    writeFileSync(path, randomBytes(totalBytes));
    return;
  }
  const fd = openSync(path, 'w');
  try {
    for (let remaining = totalBytes; remaining > 0; ) {
      const chunk = randomBytes(Math.min(remaining, CHUNK_BYTES));
      for (let offset = 0; offset < chunk.length; ) {
        offset += writeSync(fd, chunk, offset, chunk.length - offset);
      }
      remaining -= chunk.length;
    }
  } finally {
    closeSync(fd);
  }
}
