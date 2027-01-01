// Free disk space where the launcher installs appium-mcp, checked by check-setup before
// the first start (about 370 MB, plus room for npm to unpack and the staging copy).
//
// Usage: node scripts/disk-space.mjs [data folder]
// The data folder is ${CLAUDE_PLUGIN_DATA}; empty or a literal placeholder means
// SOMA_DATA_DIR if that is set, else the plugin's own .runtime/ folder, as in
// start-appium-mcp.mjs. The folder may not exist yet,
// so the nearest existing parent is measured. Prints one line: OK, WARN or LOW. Exits 1
// only on LOW (not enough room and the pinned appium-mcp is not installed yet). If the
// launcher's screenshots/ and page-sources/ folders in the data folder hold files, a
// second SAVED line gives their count, size and oldest date (never their names): SOMA
// never deletes them, so they pile up and can show personal data from the device screen.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statfsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const NEEDED_BYTES = 1024 ** 3; // 1 GiB: 370 MB install, staging and npm's unpacking

const isSet = (value) => value && !value.includes('${');

export function installFolder(configured, envDir = process.env.SOMA_DATA_DIR) {
  if (isSet(configured)) return resolve(configured);
  if (isSet(envDir)) return resolve(envDir);
  return fileURLToPath(new URL('../.runtime/', import.meta.url));
}

// The nearest folder that exists, starting at `dir`
export function existingAncestor(dir, exists = existsSync) {
  let current = resolve(dir);
  while (!exists(current)) {
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return current;
}

const gib = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

// The folders the launcher points appium-mcp's SCREENSHOTS_DIR and PAGE_SOURCES_DIR at
// when the tester has not set them (start-appium-mcp.mjs)
export const SAVED_FOLDERS = ['screenshots', 'page-sources'];

// { files, bytes, oldestMs } for the regular files in those folders, subfolders included.
// Symbolic links are neither counted nor followed, and a folder that is missing or cannot
// be read counts as empty: this is a report, not a check that can fail. Each folder is
// read on its own, so one unreadable or vanished subfolder skips only itself, not the
// readable files beside it.
export function savedFiles(dataDir, { readdir = readdirSync, lstat = lstatSync } = {}) {
  const total = { files: 0, bytes: 0, oldestMs: null };
  for (const folder of SAVED_FOLDERS) {
    const root = join(dataDir, folder);
    try {
      if (!lstat(root).isDirectory()) continue;
    } catch {
      continue;
    }
    const pending = [root];
    while (pending.length) {
      const dir = pending.pop();
      let entries;
      try {
        entries = readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const path = join(dir, entry.name);
        // A Dirent for a symbolic link is neither a file nor a directory, so links are skipped
        if (entry.isDirectory()) {
          pending.push(path);
          continue;
        }
        if (!entry.isFile()) continue;
        let stats;
        try {
          stats = lstat(path);
        } catch {
          continue;
        }
        if (!stats.isFile()) continue;
        total.files += 1;
        total.bytes += stats.size;
        if (total.oldestMs === null || stats.mtimeMs < total.oldestMs) total.oldestMs = stats.mtimeMs;
      }
    }
  }
  return total;
}

const mib = (bytes) => (bytes >= 1024 ** 3 ? gib(bytes) : `${(bytes / 1024 ** 2).toFixed(1)} MB`);

// The SAVED line, or null when there is nothing saved
export function savedLine({ files, bytes, oldestMs }, dataDir) {
  if (!files) return null;
  const oldest = new Date(oldestMs).toISOString().slice(0, 10);
  const where = SAVED_FOLDERS.map((f) => join(dataDir, f)).join(' and ');
  return `SAVED: ${files} screenshot and page source file${files === 1 ? '' : 's'} (${mib(bytes)}, oldest from ${oldest}) in ${where}. SOMA never deletes them and they can show personal data from the device screen: delete those you no longer need.`;
}

// { level: 'OK' | 'WARN' | 'LOW', line }
export function verdict(freeBytes, installed, where, needed = NEEDED_BYTES) {
  if (freeBytes >= needed) return { level: 'OK', line: `OK: ${gib(freeBytes)} free on ${where}.` };
  if (installed) {
    return { level: 'WARN', line: `WARN: only ${gib(freeBytes)} free on ${where}. appium-mcp is installed, but the next SOMA update that changes its pin installs it again and needs about ${gib(needed)}.` };
  }
  return { level: 'LOW', line: `LOW: only ${gib(freeBytes)} free on ${where}; the first start installs appium-mcp there and needs about ${gib(needed)}. Free up space, or set SOMA's data folder on another disk, before the first start.` };
}

// Is the appium-mcp pinned by runtime/package-lock.json already installed in dataDir? The
// same check as the launcher: its entry point, from the lockfile's bin path, so an
// incomplete install that the launcher would install again does not count
export function isInstalled(dataDir, runtimeDir = fileURLToPath(new URL('../runtime/', import.meta.url))) {
  const lockfile = readFileSync(join(runtimeDir, 'package-lock.json'));
  const lockHash = createHash('sha256').update(lockfile).digest('hex').slice(0, 16);
  const binPath = JSON.parse(lockfile).packages['node_modules/appium-mcp'].bin['appium-mcp'];
  return existsSync(join(dataDir, `appium-mcp-${lockHash}`, 'node_modules', 'appium-mcp', binPath));
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const dataDir = installFolder(process.argv[2]);
  const where = existingAncestor(dataDir);
  let free;
  try {
    const stats = statfsSync(where);
    free = stats.bavail * stats.bsize;
  } catch (err) {
    console.log(`UNKNOWN: could not read free space on ${where} (${err.code ?? err.message}).`);
    process.exit(0);
  }
  const { level, line } = verdict(free, isInstalled(dataDir), where);
  console.log(line);
  const saved = savedLine(savedFiles(dataDir), dataDir);
  if (saved) console.log(saved);
  process.exit(level === 'LOW' ? 1 : 0);
}
