# Engine: droidsim (experimental, launch checks only)

droidsim is the `apksim` pack of Google's Android CLI (1.1 and later). It runs one APK as a native process on the tester's machine, with the real Android framework (API 37) and in-process fake system services: about 0.5 GB and 1 s to start, against about 4 GB and 10 s for an API 37 emulator. There is no official documentation; this file follows a public write-up of the 1.1 pack (<https://gist.github.com/tajchert/ccc05e87d94c3ab19b3e986afd504d0a>), so re-check after `android update`.

SOMA uses it for two things only: a quick launch check of an APK, and a screenshot of its first screen. **Do not create an Appium session on a droidsim device.** It is not known to work with UiAutomator2 (droidsim runs one app per process and its shell lacks `sh -c`); #164 tracks testing it. `run-manual-test`, `explore-app` and `generate-test` need an emulator or a phone.

## Where it runs
- macOS on Apple Silicon and Linux x86_64 only. Windows, Linux on ARM and Intel Macs are rejected: say so and use an emulator.
- Local only. With a remote server URL set, or in a cloud session, follow the same rules as `start-device` and `${CLAUDE_PLUGIN_ROOT}/backends/README.md`.
- Check: `ANDROID_CLI_APKSIM=1 android --no-metrics apksim -- version`. If `android` is missing, or the pack is not installed, say so. Installing it (`android update`, about 277 MB download, 590 MB on disk) changes the tester's machine: give the command and let the tester run it, or run it only after their explicit yes.

## Launch check
droidsim is not a sandbox. Unlike an emulator, it runs the app's code, native libraries included, directly on the tester's machine with their own account's access to their files (SSH keys, credentials, settings). Before the first run, say that plainly, list the APK path and the command, and get their yes. Suggest an emulator instead for an APK they did not build or do not trust, such as one attached to a ticket.

```bash
ANDROID_CLI_APKSIM=1 android --no-metrics apksim -- "<app.apk>" --headless --timeout 15 --instance soma --profile phone
```

| Exit code | Meaning | Report |
|-----------|---------|--------|
| 124 | Timeout, and the app was still running | PASS: it started and stayed up |
| 0 | App exited on its own | Check the log: some apps finish at once, most should not |
| 1 | App crashed | FAIL: quote the crash lines from the output |
| 2 | Could not start | Environment: quote the error, then try an emulator |
| 3 | ANR | FAIL: the app stopped responding |

Use the APK path exactly as the tester gave it, quoted. Add `--fresh` only when the tester wants a clean instance (it clears that instance's app data).

## Screenshot
Start the launch command with a longer `--timeout` (for example 120) as a background process, wait a few seconds, then run `ANDROID_CLI_APKSIM=1 android --no-metrics apksim -- screenshot <out.png>` to save the screen. View the saved PNG (the Read tool in Claude Code) and quote its path. `ctl soma dump-views` prints the view tree; quote only what the check needs.

## Sensitive data
Crash output, logs, view dumps and screenshots can hold secrets and personal data. Before quoting any of it, mask with `[REDACTED]` passwords, OTPs, tokens, API keys, header values, card numbers, emails, phone numbers and device identifiers; quote the shortest excerpt that shows the problem; warn the tester before showing a login, payment, OTP or profile screen; and say that values were redacted.

## Stopping
`ANDROID_CLI_APKSIM=1 android --no-metrics apksim -- ctl soma quit`. If a process stays, stop it by its PID, children first (`android` CLI, then `apksim`, then `apksim_engine`). Never `pkill -f` a pattern: it can miss droidsim and hit other processes.

## Recognizing a droidsim device
A test run may have used droidsim even though SOMA did not start it (teams use it for instrumented tests). Signs: `adb -s <serial> shell getprop ro.droidsim` prints `1`; a serial like `127.0.0.1:<port>`; the words `droidsim` or `apksim` in the log. Its default serial is `emulator-5554`, the same as a real emulator, so always use `adb -s` and check `ro.droidsim` before assuming which device it is.

## Known gaps (classify these as Environment, then rerun on an emulator)
- No Google Play Services: fused location, Google Maps SDK, Firebase features that need GMS. A bind to another package fails with `not the running app; droidsim runs one app per process`.
- Runtime permissions start granted; `pm revoke` is ignored and no permission dialog exists.
- No WebView under `am instrument` (it works in launched apps, and pages draw blank without `--enable-gpu-rasterization` in the instance's `webview-command-line`).
- Cross-package UI Automator sees only the instrumented process.
- `svc wifi` and `svc data` do nothing, so offline tests are not valid.
- Background and lifecycle checks, deep links, R8/minified release builds, camera, real GPS and performance timings.
- adbd mode has only the phone profile (411 dp): tablet and foldable checks need run mode or an emulator.
- Shell subset: `pm`, `am`, `settings`, `getprop`, `wm`, `input`, `ls`, `echo`. Others fail; `sh -c` exits 127 with `not supported by droidsim adbd`.
- `Unable to find instrumentation target package`: the app and its test APK were not started with the same `--instance`.
- `NoSuchMethodException: android.hardware.input.InputManager.getInstance`: the test library's input injection path does not work on droidsim.
- Missing native libraries: `libvulkan`, `libneuralnetworks`, `mremap`.

A failure outside this list can still be a droidsim gap: say it is unconfirmed until it reproduces on an emulator or phone.
