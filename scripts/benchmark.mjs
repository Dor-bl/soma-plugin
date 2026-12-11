// Live benchmark: what does the SOMA plugin change in token use, compared with plain Claude
// Code driving the same appium-mcp server? Not run in CI: it needs the `claude` CLI (logged
// in), Node 22+, `adb` and ONE running Android emulator, and it spends model calls.
//   node scripts/benchmark.mjs [--runs 3] [--tasks id,id] [--arms plain,soma] [--model <id>]
//                              [--timeout-min 15] [--out <folder>] [--keep-streams] [--dry-run]
//                              [--suite settings|androidworld] [--aw-python <path>]
// See benchmarks/README.md for the method and how to read the results. The androidworld suite
// takes its tasks and pass/fail checks from AndroidWorld (benchmarks/androidworld/), through a
// Python referee run with --aw-python (or ANDROID_WORLD_PYTHON).
//
// Both arms get the same appium-mcp launch (this repo's launcher, and --strict-mcp-config so
// nothing else is loaded), the same tools allowed and the same task text. They differ only in
// what SOMA ships besides the server: "soma" loads the plugin with --plugin-dir and sends the
// task through /soma:run-test; "plain" sends it as a bare prompt. Each run starts from a reset
// device state, and the outcome is checked with adb, not by trusting the reply.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanGoal, consolePort, deviceInfo, deviceLine, measure, parseEvents, promptFor, redactHome, refereeOutcome, streamFileName, summarise, toMarkdown } from './benchmark-stats.mjs';
import { TASKKILL } from './system-tools.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '');
const flag = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const value = process.argv[i + 1];
  if (value === undefined || value.startsWith('--')) fail(`--${name} needs a value`);
  return value;
};
const suite = flag('suite', 'settings');
if (!['settings', 'androidworld'].includes(suite)) fail(`unknown suite: ${suite}`);
const androidWorld = suite === 'androidworld';
// Both suites end up as tasks with { id, app, pkg }; Settings tasks also carry their steps,
// reset and adb check, AndroidWorld tasks get their goal from the referee at run time
const awDir = join(root, 'benchmarks', 'androidworld');
const suiteFile = JSON.parse(readFileSync(androidWorld ? join(awDir, 'tasks.json') : join(root, 'benchmarks', 'tasks.json'), 'utf8'));
const allTasks = androidWorld
  ? suiteFile.tasks.map((t) => ({ id: t.id, app: t.app, pkg: t.package }))
  : suiteFile.tasks.map((t) => ({ ...t, app: suiteFile.app.name, pkg: suiteFile.app.package }));
// Pre-approved in both arms: AndroidWorld's apps can open on a permission request or a
// first-run screen, and device-runner taps one only when the tester approved it up front
const AW_NOTE = 'If a permission request or a first-run screen of this app comes up, allow or dismiss it and go on.';
const awPython = flag('aw-python', process.env.ANDROID_WORLD_PYTHON ?? '');
const runs = Number(flag('runs', 3));
const arms = flag('arms', 'plain,soma').split(',');
const taskIds = flag('tasks', allTasks.map((t) => t.id).join(',')).split(',');
const model = flag('model', '');
const timeoutMs = Number(flag('timeout-min', 15)) * 60_000;
const outDir = flag('out', join(root, 'benchmarks', 'results'));
const dryRun = process.argv.includes('--dry-run');
// Saves each run's raw stream-json, so tool-result errors can be read after the run
let keepStreams = process.argv.includes('--keep-streams');

const tasks = taskIds.map((id) => allTasks.find((t) => t.id === id) ?? fail(`unknown task: ${id}`));
for (const arm of arms) if (!['plain', 'soma'].includes(arm)) fail(`unknown arm: ${arm}`);
if (!Number.isInteger(runs) || runs < 1) fail('--runs must be a positive integer');
// Node turns a NaN, negative or over-2^31 timer delay into 1 ms, which would kill every run at once
if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2 ** 31 - 1) fail('--timeout-min must be a positive number of minutes (at most 35791)');

// The plugin's own placeholders stay unsubstituted when it is loaded with --plugin-dir, and
// skills read that as local mode; the server comes from --mcp-config instead
const launcher = join(root, 'scripts', 'start-appium-mcp.mjs');
// Resolved here: each run's child starts in its own temporary folder, so a relative
// CLAUDE_PLUGIN_DATA (".runtime", as the README's warm-up uses) would install a fresh
// server per run instead of reusing the warmed one
const dataDir = process.env.CLAUDE_PLUGIN_DATA ? resolve(process.env.CLAUDE_PLUGIN_DATA) : join(root, '.runtime');
// Per run: screenshots and saved page sources go into the run's own workspace, which the
// session may read (the launcher's default folders under the data dir would be outside the
// permitted roots). NO_UI as in .mcp.json: without it every screenshot and session result
// carries an HTML viewer of 70 to 280 KB that overflows the tool-result limit and hides the
// saved file path.
// The server is named as Claude Code names the plugin's own server, so its tools are
// mcp__plugin_soma_appium-mcp__*: the names the device-runner agent lists. Under the plain
// name `appium-mcp` the agent got no tools, returned BLOCKED, and the SOMA arm measured the
// main session's fallback instead. --strict-mcp-config keeps the plugin's own .mcp.json from
// loading, so this is the only server; both arms get the same name.
const SERVER = 'plugin_soma_appium-mcp';
const mcpConfigFor = (cwd) => JSON.stringify({
  mcpServers: { [SERVER]: { command: 'node', args: [launcher], env: { SOMA_DATA_DIR: dataDir, NO_UI: '1', SCREENSHOTS_DIR: join(cwd, 'artifacts'), PAGE_SOURCES_DIR: join(cwd, 'artifacts') } } },
});
// The same for both arms. Bash is open because SOMA's skills may call adb or aapt; the plain
// arm gets the same freedom, and any use of it is counted in tool calls.
const ALLOWED = ['Read', 'Bash', 'Skill', `mcp__${SERVER}`];

// Large tool results (page source, screenshots) are saved under Claude's config folder, in a
// folder named after the run's working directory. Reading them back is outside the workspace,
// and `claude -p` cannot ask: a denied read blocked an arm in a trial. So each run may read
// its own folder, and nothing else extra.
// Resolved here: a relative CLAUDE_CONFIG_DIR would point somewhere else from each run's
// temporary working directory, and the child gets the resolved value too
const claudeConfigDir = resolve(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'));
const claudeProjects = join(claudeConfigDir, 'projects');
const savedResultsDir = (cwd) => join(claudeProjects, cwd.replace(/[^a-zA-Z0-9]/g, '-'));

// The prompt for one run; an AndroidWorld goal comes from the referee once the task is set up
const promptOf = (arm, task, goal) =>
  promptFor(arm, androidWorld ? { steps: goal, app: task.app, pkg: task.pkg, note: AW_NOTE } : task);

if (dryRun) {
  for (const task of tasks) for (const arm of arms) console.log(`[${arm}] ${task.id}: ${promptOf(arm, task, '<the AndroidWorld goal for this run\'s seed>')}`);
  console.log(`${tasks.length * arms.length * runs} runs planned (${runs} per task and arm)${keepStreams ? '; streams kept under <out>/<timestamp>/' : ''}`);
  process.exit(0);
}
if (androidWorld && !awPython) fail('the androidworld suite needs the AndroidWorld Python: pass --aw-python <path> or set ANDROID_WORLD_PYTHON (see benchmarks/README.md)');

// Discovery is unscoped; every later command is pinned to the validated serial with -s, so an
// emulator that drops out mid-run makes the command fail instead of adb picking another device
const adbAny = (args) => spawnSync('adb', args.split(' '), { encoding: 'utf8' });
const devices = (adbAny('devices').stdout ?? '').split('\n').slice(1).filter((l) => /\tdevice$/.test(l.trim()));
if (devices.length !== 1) fail(`need exactly one running device for adb, found ${devices.length}`);
// The runs change settings and force-stop apps, so a physical phone is refused even when it
// is the only device attached: emulator serials always look like emulator-5554
const serial = devices[0].trim().split('\t')[0];
if (!/^emulator-\d+$/.test(serial)) fail(`${serial} is not an emulator. The benchmark changes device settings, so it only runs on an emulator.`);
const adb = (args) => adbAny(`-s ${serial} ${args}`);
// For steps that must work for a run to mean anything: stop the whole benchmark otherwise
const adbOrFail = (args) => {
  const r = adb(args);
  if (r.error || r.status !== 0) fail(`adb ${args} failed: ${r.error?.message ?? (r.stderr || `exit ${r.status}`).trim()}`);
  return r;
};

// AndroidWorld needs its own emulator setup (apps, and the accessibility forwarder its checks
// read the screen through), and it sets the device clock to October 2023. Checking for the
// forwarder keeps the suite off an emulator that was not set up for it.
let adbPath = null;
if (androidWorld) {
  const listed = adb('shell pm list packages com.google.androidenv.accessibilityforwarder').stdout ?? '';
  if (!/accessibilityforwarder/.test(listed)) fail(`${serial} is not set up for AndroidWorld (no accessibility forwarder). Run benchmarks/androidworld/setup_device.py on an emulator kept for AndroidWorld first (see benchmarks/README.md).`);
  // The referee runs adb itself and needs its full path
  const found = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['adb'], { encoding: 'utf8' }).stdout?.split(/\r?\n/).filter(Boolean) ?? [];
  adbPath = found.find((p) => process.platform !== 'win32' || /\.exe$/i.test(p)) ?? fail('could not find the full path of adb');
}

// A locked or sleeping device makes every run fail the same way and say nothing about either
// arm: the reset step shortens the screen timeout, and a device with a PIN then locks.
// Keep the screen on, wake it, and stop the benchmark if a lock screen is still up.
function requireUnlockedDevice() {
  adbOrFail('shell svc power stayon true');
  adbOrFail('shell input keyevent KEYCODE_WAKEUP');
  adb('shell wm dismiss-keyguard');
  const state = adb('shell dumpsys window').stdout ?? '';
  if (/isKeyguardShowing=true/.test(state)) {
    fail('the device is showing a lock screen. Set Screen lock to None (Settings > Security) or use a fresh emulator, then rerun.');
  }
}

// Recorded once in the results, so a published table names the image and screen it ran on
const device = deviceInfo({
  props: adb('shell getprop').stdout,
  size: adb('shell wm size').stdout,
  density: adb('shell wm density').stdout,
});
console.log(deviceLine(device));

let running = null;
let workspace = null;
let referee = null;
// AndroidWorld: one parameters file per task and run, written by the first arm's referee and
// read by the next, so both arms get the same task even where a task's parameters use the clock
const paramsDir = androidWorld ? realpathSync(mkdtempSync(join(tmpdir(), 'soma-aw-params-'))) : null;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (running) killTree(running);
    if (referee) killTree(referee.child);
    if (paramsDir) cleanUp(paramsDir);
    if (workspace) cleanUp(workspace);
    console.error(`✘ stopped by ${signal}`);
    process.exit(130);
  });
}

mkdirSync(outDir, { recursive: true });
const results = [];
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const streamsDir = join(outDir, stamp);
// Streams are optional: a folder that cannot be made turns them off, not the benchmark
if (keepStreams) {
  try {
    mkdirSync(streamsDir, { recursive: true });
  } catch (error) {
    keepStreams = false;
    console.error(`⚠ could not create ${streamsDir}: ${error.code ?? error.message}; streams will not be saved`);
  }
}
// Written after every run, so an interrupted benchmark keeps the runs it already paid for
function writeReports() {
  const models = [...new Set(results.map((r) => r.model).filter(Boolean))];
  const table = toMarkdown(summarise(results));
  writeFileSync(join(outDir, `${stamp}.json`), JSON.stringify({ date: stamp, suite, ...(androidWorld ? { androidWorld: suiteFile.androidWorld } : {}), models, runsPerCell: runs, adbDevice: serial, device, appiumMcp: appiumMcpVersion(), results }, null, 2));
  writeFileSync(join(outDir, `${stamp}.md`), `Model: ${models.join(', ') || 'unknown'}; runs per task and arm: ${runs}\n\n${deviceLine(device)}\n\n${table}\n`);
  return table;
}
// Interleaved, so drift (a warming emulator, a busy machine) hits both arms alike
for (let n = 1; n <= runs; n++) {
  for (const task of tasks) {
    for (const arm of arms) {
      requireUnlockedDevice();
      let goal = null;
      if (androidWorld) {
        // The referee resets the task's app state and goes Home. Seed = run number: both arms
        // of a run get the same parameters, and each run gets new ones
        goal = await startReferee(task, n);
      } else {
        // A reset that did not take could leave the expected value from the last run in place
        for (const cmd of task.reset) adbOrFail(cmd);
        // Home only backgrounds Settings, and the next run would resume on the last screen;
        // force-stop ends the task but keeps the app's data (unlike pm clear)
        adbOrFail(`shell am force-stop ${task.pkg}`);
        adbOrFail('shell input keyevent KEYCODE_HOME');
      }
      // Resolved: the child sees the real path (macOS /var is /private/var) and saved results are keyed by it
      const cwd = (workspace = realpathSync(mkdtempSync(join(tmpdir(), 'soma-bench-'))));
      const saved = savedResultsDir(cwd);
      mkdirSync(saved, { recursive: true });
      const args = [
        '-p', promptOf(arm, task, goal?.goal),
        '--strict-mcp-config', '--mcp-config', mcpConfigFor(cwd),
        // Skip the caller's user settings, so a SOMA already enabled there cannot leak into the plain arm
        '--setting-sources', 'project,local',
        '--allowedTools', ...ALLOWED,
        '--add-dir', saved,
        '--output-format', 'stream-json', '--verbose',
        '--no-session-persistence',
        ...(arm === 'soma' ? ['--plugin-dir', root] : []),
        ...(model ? ['--model', model] : []),
      ];
      const started = Date.now();
      const run = await runClaude(args, { cwd, timeout: timeoutMs });
      // Time is the run's wall-clock time in both arms, taken before cleanup and the check:
      // device-runner works in the background, and its time is in neither result event's
      // duration_ms (kept as reportedDurationSec)
      const wallSec = (Date.now() - started) / 1000;
      cleanUp(cwd);
      cleanUp(saved);
      workspace = null;
      // Recorded relative to --out, so a committed results file carries no local path
      let stream = null;
      if (keepStreams) {
        const name = streamFileName(task.id, arm, n);
        const file = join(streamsDir, name);
        // A stream that cannot be written must not lose the run's numbers. 'wx' never opens an
        // existing file, so only a partial file this write created is removed (freeing the disk
        // space the reports need)
        let fd = null;
        try {
          fd = openSync(file, 'wx');
          writeFileSync(fd, run.stdout ?? '');
          closeSync(fd);
          fd = null;
          stream = `${stamp}/${name}`;
        } catch (error) {
          console.error(`⚠ could not save ${file}: ${error.code ?? error.message}`);
          if (fd !== null) {
            try { closeSync(fd); } catch { /* already reported the write failure */ }
            try {
              unlinkSync(file);
            } catch (cleanup) {
              console.error(`⚠ could not remove the partial ${file}: ${cleanup.code ?? cleanup.message}`);
            }
          }
        }
      }
      const m = measure(parseEvents(run.stdout ?? ''));
      // Scored even after a timeout: the check reads the device, whatever the run said
      const check = androidWorld ? refereeOutcome(await finishReferee()) : verify(task, m.reply);
      // With Bash allowed, an agent could change the setting through adb and skip the UI work
      // being measured, so a pass also needs at least one appium-mcp tool call that succeeded
      const outcomeOk = !run.error && !m.isError && check.ok;
      const invalid = outcomeOk && m.appiumOk === 0;
      const passed = outcomeOk && !invalid;
      // The reply and both errors are saved without the local home folder (an adb error can name
      // the adb path under it); the check above used the raw reply
      results.push({ task: task.id, arm, run: n, ...(goal ? { seed: goal.seed, complexity: goal.complexity, goal: goal.goal } : {}), passed, invalid, checkError: redactHome(check.error ?? null, homedir()), ...m, durationSec: wallSec, reportedDurationSec: m.durationSec, reply: redactHome(m.reply, homedir()), wallSec, error: redactHome(run.error?.message ?? null, homedir()), stream });
      writeReports();
      console.log(`${passed ? '✔' : '✘'}${check.error ? ` (${androidWorld ? '' : 'adb '}check failed: ${check.error})` : ''}${invalid ? ' (no successful appium-mcp call: not counted as a pass)' : ''} run ${n} ${task.id} [${arm}]: ${m.total == null ? 'no usage reported' : m.total.toLocaleString('en-US') + ' tokens'}, ${m.toolCalls} tool calls, ${wallSec.toFixed(0)} s${run.error ? ` (${run.error.message})` : ''}`);
    }
  }
}

const table = writeReports();
if (paramsDir) cleanUp(paramsDir);
console.log(`\n${table}\n\nSaved to ${join(outDir, stamp)}.{json,md}${keepStreams ? `, streams in ${streamsDir}` : ''}`);

// The outcome as the device and the reply show it, never the reply alone for state changes
// Returns { ok } or { ok: false, error } when adb itself failed, which says nothing about the task
function verify(task, reply) {
  const r = adb(task.verify.adb);
  if (r.error || r.status !== 0) return { ok: false, error: r.error?.message ?? (r.stderr || `exit ${r.status}`).trim() };
  const out = (r.stdout ?? '').trim();
  if (task.verify.expectInReply) {
    // The whole value: "14" must not match inside "114" or "14.1"
    const escaped = out.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return { ok: out !== '' && new RegExp(`(?<![\\d.])${escaped}(?!\\d|\\.\\d)`).test(reply) };
  }
  // Exact: "60000" must not match inside "600000"
  return { ok: out === task.verify.expect };
}

// Declarations, not consts: the run loop above calls them before this point is reached
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

// Starts the AndroidWorld referee for one run and waits until it has set up the task.
// Its folder is outside the run's workspace, so the agent under test cannot signal "done".
// A referee that cannot set up a task stops the benchmark: the device state is then unknown,
// as when an adb reset fails.
async function startReferee(task, n) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'soma-aw-')));
  // --commit: the referee refuses an AndroidWorld other than the one the task list was made for
  const args = [join(awDir, 'referee.py'), '--task', task.id, '--seed', String(n), '--dir', dir, '--adb', adbPath, '--console-port', String(consolePort(serial)), '--commit', suiteFile.androidWorld.commit,
    // The referee waits for done a little longer than the harness lets a run go, so it never
    // checks a run that is still working
    '--timeout', String(Math.ceil(timeoutMs / 1000) + 600), '--params', join(paramsDir, `${task.id}-${n}.pkl`)];
  const child = spawn(awPython, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
  // The handlers write to this run's own record: `referee` is cleared when the run ends
  const r = (referee = { child, dir, stderr: '', exited: false });
  child.stderr.setEncoding('utf8').on('data', (d) => (r.stderr = (r.stderr + d).slice(-4000)));
  child.on('close', () => (r.exited = true));
  child.on('error', (error) => { r.exited = true; r.stderr += String(error); });
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const goal = readJson(join(dir, 'goal.json'));
    if (goal) {
      try {
        goal.goal = cleanGoal(goal.goal);
      } catch (error) {
        stopReferee();
        cleanUp(paramsDir);
        fail(`${task.id}: ${error.message}`);
      }
      return goal;
    }
    if (r.exited) break;
    await sleep(1000);
  }
  const why = r.exited ? `it exited: ${r.stderr.trim().split('\n').slice(-5).join(' | ')}` : 'no goal after 10 minutes';
  stopReferee();
  cleanUp(paramsDir);
  fail(`the AndroidWorld referee could not set up ${task.id} (${why})`);
}

// Tells the referee the agent is done, and returns its result.json (null if it wrote none)
async function finishReferee() {
  const r = referee;
  writeFileSync(join(r.dir, 'done'), '');
  let result = null;
  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline && !(result = readJson(join(r.dir, 'result.json'))) && !r.exited) await sleep(1000);
  result ??= readJson(join(r.dir, 'result.json'));
  // Then let it tear the task down and disconnect, so the next run's referee starts clean
  const closeBy = Date.now() + 60_000;
  while (!r.exited && Date.now() < closeBy) await sleep(500);
  stopReferee();
  return result;
}

function stopReferee() {
  if (!referee) return;
  if (!referee.exited) killTree(referee.child);
  cleanUp(referee.dir);
  referee = null;
}

// On Windows a folder stays locked for a moment while a child of the finished run (the
// appium-mcp server) exits. A leftover temp folder must never lose the results.
function cleanUp(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch (error) {
    console.error(`⚠ could not remove ${dir}: ${error.code ?? error.message}`);
  }
}

function appiumMcpVersion() {
  return JSON.parse(readFileSync(join(root, 'runtime', 'package.json'), 'utf8')).dependencies['appium-mcp'];
}

function fail(message) {
  console.error(`✘ ${message}`);
  process.exit(1);
}

// Same approach as injection-check.mjs: claude.exe directly, claude.cmd through cmd.exe with
// quoted arguments, and the whole process tree stopped on timeout.
function runClaude(args, { cwd, timeout }) {
  const win = process.platform === 'win32';
  let file = 'claude';
  let argv = args;
  let extra = {};
  if (win) {
    const found = spawnSync('where', ['claude'], { encoding: 'utf8' }).stdout?.split(/\r?\n/).filter(Boolean) ?? [];
    const exe = found.find((p) => /\.exe$/i.test(p));
    if (exe) {
      file = exe;
    } else {
      const quote = (a) => `"${String(a).replace(/"/g, '""')}"`;
      file = quote(found.find((p) => /\.cmd$/i.test(p)) ?? 'claude.cmd');
      argv = args.map(quote);
      extra = { shell: true, windowsVerbatimArguments: true };
    }
  }
  return new Promise((resolve) => {
    const child = spawn(file, argv, { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: !win, windowsHide: true, env: { ...process.env, MCP_TIMEOUT: process.env.MCP_TIMEOUT ?? '120000', ...(process.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: claudeConfigDir } : {}) }, ...extra });
    running = child;
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeout);
    child.on('error', (error) => {
      clearTimeout(timer);
      running = null;
      resolve({ error, stdout, stderr });
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      running = null;
      const error = timedOut ? new Error(`timed out after ${timeout / 60_000} min`) : status ? new Error(`claude exited with ${status}: ${stderr.slice(-200)}`) : undefined;
      resolve({ status, stdout, stderr, error });
    });
  });
}

function killTree(child) {
  try {
    if (process.platform === 'win32') spawnSync(TASKKILL, ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    // already gone
  }
}
