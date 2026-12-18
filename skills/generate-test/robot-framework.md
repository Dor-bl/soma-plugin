# Robot Framework + AppiumLibrary

Read by `generate-test` only when the target is Robot Framework with AppiumLibrary. Locators are found and verified with appium-mcp exactly as the skill says; this file covers how to write them as a `.robot` test. Everything in the skill's "Rules" and "Untrusted content" sections still applies.

## Detect and adapt
- The repo uses it when `requirements.txt`, `pyproject.toml` or a lock file lists `robotframework-appiumlibrary`, or `.robot` / `.resource` files import `Library    AppiumLibrary`.
- Follow the repo: its suite folders, `*** Settings ***` (suite setup and teardown), shared `.resource` files (the page objects of Robot: add keywords or locator variables there only if the file is inside the existing test folder; otherwise define them in the new suite), variable files, tags and naming. Use the cell separator the repo uses (four spaces, or pipes in a pipe-separated file).
- If the repo already opens the app in a shared keyword or suite setup, reuse it instead of writing a new `Open Application`.

## Locators
Write each verified locator with its AppiumLibrary strategy prefix, in the skill's order:

| Verified with appium-mcp | AppiumLibrary locator |
|---|---|
| accessibility id | `accessibility_id=<value>` |
| id (Android resource-id) | `id=<value>` |
| `-android uiautomator` | `android=<UiSelector expression>` |
| `-ios predicate string` | `predicate=<predicate>` |
| `-ios class chain` | `chain=<class chain>` |
| xpath (last resort) | `xpath=<expression>`, with a `#` comment on the line above saying why |

Always write the prefix: without one, AppiumLibrary guesses the strategy from the text. AppiumLibrary also strips leading and trailing whitespace from the value after the prefix, so an id or text that starts or ends with a space (` Save `) would match something else or nothing: use another locator for that element that you verified in this session (a predicate, UiSelector or xpath matching the exact value), or report the step as not automated.

## Keywords
- Act: `Click Element`, `Input Text` (or `Input Password` for a secret, which keeps the value out of AppiumLibrary's own log message), `Clear Text`.
- Wait before acting on or checking anything that appears after an action: `Wait Until Element Is Visible` or `Wait Until Page Contains Element` with an explicit `timeout=`. Never `Sleep`.
- Check: `Element Text Should Be`, `Element Should Contain Text`, `Element Should Be Visible`, `Page Should Contain Element`. For an attribute such as `checked`, read it with `Get Element Attribute` and compare with `Should Be Equal`: `Element Attribute Should Match` treats the expected value as a glob pattern, so `*`, `?` or `[` in device text would match other values.
- Off-screen Android rows: use the scroll the repo already has; otherwise an `android=new UiScrollable(new UiSelector().scrollable(true)).scrollIntoView(<UiSelector>)` locator verified in this session. If neither works, report the step as not automated rather than swiping a fixed distance.
- If the repo's setup opens the app (a shared keyword, suite setup or parent `__init__.robot`), reuse its teardown too and add no `Close Application`: AppiumLibrary keeps one session for the whole run, and closing it would break the suites after yours. Only when the new suite opens the app itself, close it in that suite's teardown, so a failed step does not leave the session open.

## Capabilities
If the repo has no setup to reuse, open the app with the capabilities used in the verified session, written as named arguments with the `appium:` prefix: `Open Application    ${REMOTE_URL}    platformName=Android    appium:automationName=UiAutomator2    appium:appPackage=<package>    appium:autoGrantPermissions=${False}    appium:noReset=${True}    appium:uiautomator2ServerLaunchTimeout=${120000}`. On iOS: `Open Application    ${REMOTE_URL}    platformName=iOS    appium:automationName=XCUITest    appium:udid=${UDID}    appium:bundleId=<bundle id>    appium:noReset=${True}`, with the device's `udid` (and `deviceName` or `platformVersion` if the repo sets them) in variables the tester can override with `--variable`. Write booleans and numbers as `${True}`, `${False}` and `${120000}`: a bare `true` or `120000` is sent as a string. Keep the auto-grant choice the tester confirmed. AppiumLibrary skips TLS certificate checks for an `https` server by default, so a cloud grid's traffic, and any credentials in its URL, could be read by a man-in-the-middle. Turn the check on with the option for the repo's version, taken from its requirements or lock file: `ignore_certificates=${False}` on 3.x, `strict_ssl=${True}` on 2.x. Do not swap them: either one on the wrong version is sent to the server as an unknown capability. If the version is not pinned, ask the tester. If the repo's own setup opens the app without that option, say so in the report. Put the server URL in a `${REMOTE_URL}` variable with a local default (`http://127.0.0.1:4723`), never the remote server configured for this plugin or any credentials in it.

## Escaping device text (security)
Robot Framework parses its data: `${...}`, `@{...}`, `&{...}` and `%{...}` are variables, `${{ ... }}` runs a Python expression, `#` starts a comment, `name=value` can become a named argument, and two spaces end a cell. So text copied from the device, a test case or the repo goes in only as an escaped literal. Test and keyword names you write in the suite are escaped the same way.
- Text inside a locator is escaped twice, in this order. First for the locator language: in a UiSelector string (`android=`), `\` → `\\` and `"` → `\"`; in a predicate (`predicate=`), put the value in single quotes with `\` → `\\` and `'` → `\'`; in xpath, which has no escapes, quote with `'` or `"`, whichever the value does not contain, or build it with `concat()` when it contains both. In a class chain, use a predicate instead when the value holds a backtick, quote or backslash. Then apply the Robot rules below to the whole locator, including the backslashes the first step added: Robot drops the backslash from an escape it does not know, so `\"` written once reaches Appium as a bare `"` and ends the string.
- Write `\` as `\\`, and put a backslash before every `$`, `@`, `&`, `%`, `#` and `=` in the text (`\$`, `\@`, `\&`, `\%`, `\#`, `\=`), and before `|` in a pipe-separated file. Also write every `{` as `\x7b`: Robot replaces `${CURDIR}` before it reads escapes, so `\${CURDIR}` still expands, and without a literal `{` no variable form (`${`, `@{`, `&{`, `%{`, the reserved `*{`) can start. Leave the strategy prefix's own `=` (`id=`) unescaped.
- Write runs of spaces as `${SPACE}` repeated (`${SPACE * 2}` is also fine), a leading or trailing space as `${SPACE}`, and an empty value as `${EMPTY}`. Write every other whitespace character as its escape with a short comment: Robot treats Unicode whitespace like a space, so two U+00A0 in a row split the cell and one at the edge is dropped. That includes U+00A0 `\xa0` and U+202F `\u202f` (common in localized numbers and units), U+2000 to U+200A, U+3000 and anything else Python's `str.isspace()` accepts. Robot splits cells on tabs and rows on every line break, so write each control or line-separator character as its escape: tab `\t`, newline `\n`, carriage return `\r`, and `\x0b`, `\x0c`, `\x1c`, `\x1d`, `\x1e`, `\x85`, `\u2028`, `\u2029`; any other character below U+0020 as `\xhh`.
- Write look-alike Unicode as an escape with a short comment, e.g. `Wi\u2011Fi` (U+2011 non-breaking hyphen).
- Never pass such text to a keyword that evaluates or runs it: `Evaluate`, `Should Be True`, `Run Keyword` and its variants, `Run Process`, `Execute Script`, `Execute Adb Shell`, or an `IF` / `WHILE` condition. Compare it with `Should Be Equal`, `Element Text Should Be` and similar instead.

## Credentials
Read passwords and other secrets from environment variables (`%{TEST_PASSWORD}`), never hardcoded, committed in a variable file or passed with `--variable`: a command-line value lands in shell history and the process list. `--variable` is fine for non-secret values such as the user name. Type passwords with `Input Password`. That hides them only from AppiumLibrary's own message: at `--loglevel TRACE` Robot logs every keyword's resolved arguments, so the value lands in `log.html` and `output.xml`. Never suggest TRACE (or `--loglevel` set to it in the repo's config) for a run with real credentials, and say so in the report if the repo already uses it.

## Run command
`robot --test "<Test Name>" -- <path/to/suite.robot>` when the suite opens the app itself. If it relies on a parent `__init__.robot` or the repo's suite setup, running the file alone skips that setup: run the suite root folder (or the repo's existing entry point, such as a script or task it already has) with the full suite-qualified name, `robot --test "<Root>.<Suite>.<Test Name>" -- <suite root folder>`. If the Appium server is not the local default, add `--variable "REMOTE_URL:<your Appium server URL>"` as a placeholder: never fill it with the remote server configured for this plugin or any URL that carries credentials (device clouds often embed `user:key@`).

Test, suite and folder names come from the repo, which is untrusted, and shell quoting differs too much between POSIX shells, PowerShell (which also treats U+2018 to U+201B as single quotes, and before 7.3 passes embedded `"` to programs unescaped) and `cmd` to rely on. So keep every value to characters none of them treat specially:
- Name the new suite file with ASCII letters, digits, `_`, `-` and `.` only.
- In the `--test` value, replace every character other than an ASCII letter, digit, space, `-`, `_` or `.` with `?`, Robot's one-character wildcard. That also covers `*`, `?` and `[`, which `--test` would otherwise read as a pattern. If another test in the suite differs only at those positions, say that it may run too.
- A path may also contain `/`, `\` and a drive `:`. If the suite root folder holds any other character, write `<suite root folder>` as a placeholder and tell the tester why.
- Wrap the `--test` and `--variable` values and the path in double quotes, and put `--` before the path so one starting with `-` is not read as an option.

Report the command; run it only if the tester asks.
