// Checks the capabilities file the launcher hands to appium-mcp (CAPABILITIES_CONFIG).
// appium-mcp ignores a missing or invalid file without a word, so the tester only sees a
// device-cloud authentication error much later. The launcher logs this check's result
// instead. The file can hold device-cloud keys: the result never carries its path, its
// contents or an error message (JSON.parse messages quote the text around the error).
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve, win32 } from 'node:path';

// The setting is used as saved, and neither Node nor appium-mcp expands `~`, so a path such as
// `~/soma/capabilities.json` was looked up as a folder literally named `~` and reported as not
// found. A leading `~` (alone, or before `/`, or `\` on Windows) becomes the home folder; `~user`
// is left as it is. A path that is still relative is resolved by appium-mcp against the folder
// the client was started in, which changes from one session to the next, so it is flagged.
// Returns { path, problems }: the path to hand to appium-mcp and fixed sentences (never the path).
export function capabilitiesPath(value, { home = homedir(), platform = process.platform } = {}) {
  const paths = platform === 'win32' ? win32 : posix;
  const tilde = platform === 'win32' ? /^~(?:[\\/]|$)/ : /^~(?:\/|$)/;
  // Only the `~` is replaced: path.join would also drop `..` segments, and `~/link/../x` must stay
  // as written so the OS resolves it (through a symlinked `link`) the same way appium-mcp will.
  const path = !tilde.test(value) ? value : value === '~' ? home : home.replace(/[\\/]+$/, '') + value.slice(1);
  const problems = paths.isAbsolute(path)
    ? []
    : ['capabilities file path is relative, so appium-mcp looks for it in whatever folder Claude Code was started from; set a full path (one starting with ~/ works too)'];
  return { path, problems };
}

// True when a folder at or above the file's folder holds a `.git` entry (a folder, or a
// file in a worktree or submodule). Only the file system is read: running git here would
// load that repository's config, which can name commands to run. Both the path as written
// and the file's real location are checked, so a symlinked folder cannot hide a repository.
export function insideGitRepository(path, { exists = existsSync, realpath = realpathSync } = {}) {
  if (gitAbove(dirname(resolve(path)), exists)) return true;
  let real;
  try {
    real = realpath(path);
  } catch {
    return false;
  }
  return typeof real === 'string' && gitAbove(dirname(resolve(real)), exists);
}

function gitAbove(dir, exists) {
  for (;;) {
    try {
      if (exists(join(dir, '.git'))) return true;
    } catch {
      return false;
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

// appium-mcp reads only these top-level sections and merges one of them into the session's
// capabilities: `android` or `ios` for that platform, `general` for other remote drivers.
export const SECTIONS = ['android', 'ios', 'general'];

// Problems with the file's layout, for a parsed JSON object. A flat file such as
// {"bstack:options": {...}} is valid JSON, but appium-mcp ignores every key in it, so the
// device-cloud keys never reach the server. Only the fixed section names are ever quoted.
export function layoutProblems(parsed) {
  const problems = [];
  if (Object.keys(parsed).some((key) => !SECTIONS.includes(key))) {
    problems.push('capabilities file has keys outside its "android", "ios" and "general" sections; appium-mcp ignores them, so put each capability inside the section for its platform');
  }
  for (const key of SECTIONS) {
    if (Object.hasOwn(parsed, key) && !isObject(parsed[key])) {
      problems.push(`capabilities file's "${key}" section is not a JSON object; appium-mcp cannot use it`);
    }
  }
  return problems;
}

// appium-mcp reads the file as UTF-8 and hands it to JSON.parse, which rejects a byte order
// mark and the NUL bytes of UTF-16 text, so it starts without the file. Windows editors and
// PowerShell write both (`Set-Content -Encoding UTF8` in Windows PowerShell adds a BOM, and
// its `>` writes UTF-16), and the generic "not valid JSON" message would send the tester
// looking for a syntax error that is not there. Returns a fixed sentence, or null.
export function encodingProblem(text) {
  if (text.includes('\u0000')) {
    return 'capabilities file looks like UTF-16 text; appium-mcp reads it as UTF-8 and will start without it, so save it as UTF-8';
  }
  if (text.startsWith('\uFEFF')) {
    return 'capabilities file starts with a byte order mark (BOM); appium-mcp cannot parse it and will start without it, so save it as UTF-8 without BOM';
  }
  return null;
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Returns a list of problems, each a fixed sentence; empty when the file looks usable.
export function capabilitiesFileProblems(path, { platform = process.platform, stat = statSync, read = readFileSync, exists = existsSync, realpath = realpathSync } = {}) {
  let info;
  try {
    info = stat(path);
  } catch (err) {
    return [err && err.code === 'ENOENT' ? 'capabilities file not found; appium-mcp will start without it' : 'capabilities file cannot be checked; appium-mcp may not be able to read it'];
  }
  if (!info.isFile()) return ['capabilities file setting does not point to a file; appium-mcp will start without it'];
  const problems = [];
  let text;
  try {
    text = read(path, 'utf8');
  } catch {
    problems.push('capabilities file cannot be read; appium-mcp will start without it');
  }
  const encoding = text === undefined ? null : encodingProblem(text);
  if (encoding) {
    problems.push(encoding);
  } else if (text !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (!isObject(parsed)) {
      problems.push('capabilities file is not a valid JSON object; appium-mcp will start without it');
    } else {
      problems.push(...layoutProblems(parsed));
    }
  }
  // Windows ACLs are not visible in the mode bits, so only POSIX permissions are checked.
  if (platform !== 'win32' && (info.mode & 0o077) !== 0) {
    problems.push('capabilities file can be accessed by other users of this machine; restrict it to your account (chmod 600) because it can hold device-cloud keys');
  }
  // Ignored or not, a file in a repository is one `git add -f` or one changed .gitignore away
  // from being committed, and it sits where project tools look.
  if (insideGitRepository(path, { exists, realpath })) {
    problems.push('capabilities file is inside a git repository; move it out of every repository folder (for example to your home folder) so its device-cloud keys cannot be committed');
  }
  return problems;
}
