# Device engines

SOMA's skills describe *what* to do on a device. The files here describe *how* each engine does it.

| Engine | File | Platforms | Bundled |
|--------|------|-----------|---------|
| Appium (default) | [appium.md](appium.md) | Android, iOS | Yes, via `.mcp.json` |
| Google Artemis | [artemis.md](artemis.md) | Android | No, install separately |

## Choosing the engine
1. Use Appium unless the tester asks for another engine, or the skill says otherwise.
2. Use Artemis only if its `mobile_*` tools are available. If the tester asks for it and they are not, say so and point to `check-setup`.
3. If a remote Appium server URL is configured, the tester's devices are behind that server: use Appium. Artemis only reaches devices on the local `adb`, so use it only if the tester explicitly asks for a local device.
4. Use one engine per run. Never drive the same device with two engines at once.
5. Name the engine used in every report.

## Cloud sessions
`adb`, the emulator, `xcrun` and local Appium sessions reach only devices on the machine where Claude runs. In a cloud session (Claude Code on the web, the Claude mobile app, or any session in a cloud container) that is a cloud machine, not the tester's computer, so the tester's emulators, simulators and USB devices are out of reach.
- Detect it: `node -e "console.log(process.env.CLAUDE_CODE_REMOTE==='true'?'CLOUD':'LOCAL')"` prints `CLOUD` in a Claude Code cloud session. Treat it as a cloud session too when `adb` or `xcrun` is not found and the tester says their device is running, or `select_device` finds no device they can see on their screen.
- Do not report this as a broken setup or a plugin fault, and do not just say "I can't run adb". Say plainly that local devices only work when Claude runs on the machine that has them, and give the ways to get there:
  - Open Claude Code on that machine (terminal or desktop app) in the project folder and ask again there.
  - Or start Remote Control on that machine (`claude remote-control`, or `/remote-control` inside a running session) and continue from the browser or phone: the session then runs on that machine, so `adb` and its devices work (<https://code.claude.com/docs/en/remote-control>).
  - Or set the plugin's remote server URL to a device cloud or a public Appium server; a cloud session can reach that.
- Meanwhile give the exact command the tester can run on their machine for the step that needed it, and ask them to paste its output. Never run local device commands in the cloud machine as if they reached the tester's device.

## Adding an engine
Add a `<engine>.md` with the same sections (Operations, Session setup or usage notes, platforms) and a row in the table above. Skills should not need edits beyond any engine-specific restriction.
