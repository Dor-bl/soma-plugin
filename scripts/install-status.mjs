// Is appium-mcp still being installed? Skills run this when its tools are missing, so the
// tester hears that a first install is running instead of only "wait and try again".
//
// Usage: node scripts/install-status.mjs [data folder]
// The data folder is ${CLAUDE_PLUGIN_DATA}, resolved as in disk-space.mjs. Read-only.
// Prints one line to pass on to the tester: INSTALLING, INSTALLED, FAILED or NOT INSTALLED.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFolder, isInstalled } from './disk-space.mjs';

const RUNTIME = fileURLToPath(new URL('../runtime/', import.meta.url));

function isRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// { state, minutes?, log? }. The launcher installs into `appium-mcp-<hash>.tmp-<pid>`, where
// <pid> is the running installer, and writes its output to `appium-mcp-<hash>.install.log`
// (see start-appium-mcp.mjs).
export function installStatus(dataDir, { running = isRunning, now = Date.now(), runtimeDir = RUNTIME } = {}) {
  if (isInstalled(dataDir, runtimeDir)) return { state: 'INSTALLED' };
  const hash = createHash('sha256').update(readFileSync(join(runtimeDir, 'package-lock.json'))).digest('hex').slice(0, 16);
  const prefix = `appium-mcp-${hash}.tmp-`;
  const names = existsSync(dataDir) ? readdirSync(dataDir) : [];
  const staging = names.find((f) => f.startsWith(prefix) && running(Number(f.slice(prefix.length))));
  if (staging) {
    let minutes;
    try {
      // Copied in when the install starts and not written again
      minutes = Math.max(0, Math.floor((now - statSync(join(dataDir, staging, 'package-lock.json')).mtimeMs) / 60_000));
    } catch {
      // just starting, or just finished: leave the time out
    }
    return { state: 'INSTALLING', minutes };
  }
  const log = join(dataDir, `appium-mcp-${hash}.install.log`);
  return existsSync(log) ? { state: 'FAILED', log } : { state: 'NOT INSTALLED' };
}

const RECONNECT = 'reconnect with /mcp in Claude Code (with claude -p, run the command again; in Codex, start a new session)';

export function message({ state, minutes, log }) {
  switch (state) {
    case 'INSTALLING': {
      const since = minutes === undefined ? '' : minutes < 1 ? ', started less than a minute ago' : `, started ${minutes} min ago`;
      return `INSTALLING: SOMA is still installing appium-mcp, the server that drives the device (about 370 MB${since}). This happens on the first start and after an update that changes its version. It usually takes a few minutes, up to about 8 on a slow machine. Nothing is broken and nothing has run on the device yet. When it has finished, ${RECONNECT}.`;
    }
    case 'INSTALLED':
      return `INSTALLED: appium-mcp is installed, so no install is running. If its tools are still missing, ${RECONNECT}. If that does not help, run the check-setup skill.`;
    case 'FAILED':
      return `FAILED: the last install of appium-mcp stopped before it finished. Its output is in ${log}. To try again, ${RECONNECT}. If it fails again, run the check-setup skill.`;
    default:
      return 'NOT INSTALLED: appium-mcp is not installed in this data folder and no install is running there. Run the check-setup skill to find out why.';
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) console.log(message(installStatus(installFolder(process.argv[2]))));
