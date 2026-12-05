import { randomBytes } from 'node:crypto';
import { accessSync, constants, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { SECRET_PATTERN } from '@violentmonkey/mcp-protocol';

/** Version of the pair file format, bumped only for incompatible changes. */
export const PAIR_FILE_VERSION = 1;

/**
 * Pair file contents. New optional fields may be added without bumping `version`; readers
 * ignore fields they do not know.
 */
export interface PairFile {
  version: typeof PAIR_FILE_VERSION;
  /** The pairing key K. */
  key: string;
}

/**
 * Creates the pair file's directory (mode 0700) if it is missing and checks that it is
 * writable, so a pair file that cannot be saved fails at startup rather than at pairing time.
 */
export function preparePairFile(path: string) {
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    accessSync(dir, constants.W_OK);
  } catch (e) {
    throw new Error(`Cannot write pair file ${path}: ${(e as Error).message}`);
  }
}

/**
 * Reads the pairing key from `path`. Returns `undefined` only if the file does not exist;
 * an unreadable file or one that does not hold a valid key throws, so a misconfigured
 * `--pair-file` fails loudly at startup instead of silently forgetting the pairing.
 */
export function loadPairingKey(path: string): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`Cannot read pair file ${path}: ${(e as Error).message}`);
  }
  let data: Partial<PairFile> | null;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid pair file ${path}: not JSON`);
  }
  if (!data || typeof data !== 'object') {
    throw new Error(`Invalid pair file ${path}: expected a JSON object`);
  }
  if (data.version !== PAIR_FILE_VERSION) {
    throw new Error(
      `Unsupported pair file ${path}: version ${JSON.stringify(data.version)}, expected ${PAIR_FILE_VERSION}`,
    );
  }
  if (typeof data.key !== 'string' || !SECRET_PATTERN.test(data.key)) {
    throw new Error(`Invalid pair file ${path}: "key" must be a 43-character base64url pairing key`);
  }
  return data.key;
}

/** Atomically replaces `path` with the pairing key, readable by the owner only. */
export function savePairingKey(path: string, key: string) {
  const data: PairFile = { version: PAIR_FILE_VERSION, key };
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
