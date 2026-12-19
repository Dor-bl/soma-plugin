# Device engines

SOMA's skills describe *what* to do on a device. The files here describe *how* each engine does it.

| Engine | File | Platforms | Bundled |
|--------|------|-----------|---------|
| Appium (default) | [appium.md](appium.md) | Android, iOS | Yes, via `.mcp.json` |
| Google Artemis | [artemis.md](artemis.md) | Android | No, install separately |
| droidsim (experimental) | [droidsim.md](droidsim.md) | Android, launch checks only | No, Android CLI `apksim` pack |

Reference files: [app-map.md](app-map.md) (saved locators per app) and [appium-errors.md](appium-errors.md) (common Appium failure signatures and the category each one usually points to, for `triage-failure`).

## Choosing the engine
1. Use Appium unless the tester asks for another engine, or the skill says otherwise.
2. Use Artemis only if its `mobile_*` tools are available. If the tester asks for it and they are not, say so and point to `check-setup`.
3. If a remote Appium server URL is configured, the tester's devices are behind that server: use Appium. Artemis only reaches devices on the local `adb`, so use it only if the tester explicitly asks for a local device.
4. Use one engine per run. Never drive the same device with two engines at once.
5. Name the engine used in every report.
6. droidsim is not an Appium device: use it only for the launch checks in its file, and never create an Appium session on a device where `getprop ro.droidsim` prints `1`.

## Cloud sessions
`adb`, the emulator, `xcrun` and local Appium sessions reach only devices on the machine where Claude runs. In a Claude Code cloud session (Claude Code on the web or the Claude mobile app, without Remote Control) that is a cloud machine, not the tester's computer, so the tester's emulators, simulators and USB devices are out of reach.
- Check: `node -e "console.log(process.env.CLAUDE_CODE_REMOTE==='true'?'CLOUD':'LOCAL')"`. Claude Code sets `CLAUDE_CODE_REMOTE=true` only in cloud sessions; a session on the tester's computer prints `LOCAL`, and so should one driven through Remote Control, which runs there. The check covers Claude Code only: Codex never sets the variable, so a Codex cloud task also prints `LOCAL`; there, go by what the tester says about where Codex runs.
- `LOCAL`: Claude runs on the tester's machine. Keep the skill's normal flow: a missing `adb` or `xcrun` is a setup issue (`check-setup`), no device means offering `start-device`. Do not give the advice below. Mention a cloud session only as one possible cause, and only if the tester says they use Claude from somewhere other than their computer.
- `CLOUD`: do not report a broken setup or a plugin fault, and do not just say "I can't run adb". Say plainly that local devices only work when Claude runs on the machine that has them, and give the ways to get there:
  - Open Claude Code on that machine (terminal or desktop app) in the project folder and ask again there.
  - Or start Remote Control on that machine (`claude remote-control`, or `/remote-control` inside a running session) and continue from the browser or phone: the session then runs on that machine, so `adb` and its devices work (<https://code.claude.com/docs/en/remote-control>).
- Meanwhile give the exact command the tester can run on their machine for the step that needed it, and ask them to paste its output. Never run local device commands in the cloud machine as if they reached the tester's device.

## Adding an engine
Add a `<engine>.md` with the same sections (Operations, Session setup or usage notes, platforms) and a row in the table above. Skills should not need edits beyond any engine-specific restriction.
