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

Always write the prefix: without one, AppiumLibrary guesses the strategy from the text.

## Keywords
- Act: `Click Element`, `Input Text` (or `Input Password` for a secret, which keeps it out of the log), `Clear Text`.
- Wait before acting on or checking anything that appears after an action: `Wait Until Element Is Visible` or `Wait Until Page Contains Element` with an explicit `timeout=`. Never `Sleep`.
- Check: `Element Text Should Be`, `Element Should Contain Text`, `Element Should Be Visible`, `Page Should Contain Element`, or `Element Attribute Should Match` for a state such as `checked`.
- Off-screen Android rows: use the scroll the repo already has; otherwise an `android=new UiScrollable(new UiSelector().scrollable(true)).scrollIntoView(<UiSelector>)` locator verified in this session. If neither works, report the step as not automated rather than swiping a fixed distance.
- Close the app in the suite or test teardown (`Close Application`), so a failed step does not leave the session open.

## Capabilities
If the repo has no setup to reuse, open the app with the capabilities used in the verified session, written as named arguments with the `appium:` prefix: `Open Application    ${REMOTE_URL}    platformName=Android    appium:automationName=UiAutomator2    appium:appPackage=<package>    appium:autoGrantPermissions=${False}    appium:noReset=${True}    appium:uiautomator2ServerLaunchTimeout=${120000}`. Write booleans and numbers as `${True}`, `${False}` and `${120000}`: a bare `true` or `120000` is sent as a string. Keep the auto-grant choice the tester confirmed. Put the server URL in a `${REMOTE_URL}` variable with a local default (`http://127.0.0.1:4723`), never the remote server configured for this plugin or any credentials in it.

## Escaping device text (security)
Robot Framework parses its data: `${...}`, `@{...}`, `&{...}` and `%{...}` are variables, `${{ ... }}` runs a Python expression, `#` starts a comment, `name=value` can become a named argument, and two spaces end a cell. So text copied from the device, a test case or the repo goes in only as an escaped literal:
- Write `\` as `\\`, and put a backslash before every `$`, `@`, `&`, `%`, `#` and `=` in the text (`\$`, `\@`, `\&`, `\%`, `\#`, `\=`), and before `|` in a pipe-separated file. Leave the strategy prefix's own `=` (`id=`) unescaped.
- Write runs of spaces as `${SPACE}` repeated (`${SPACE * 2}` is also fine), a leading or trailing space as `${SPACE}`, an empty value as `${EMPTY}`, and a newline as `\n`.
- Write look-alike Unicode as an escape with a short comment, e.g. `Wi‑Fi` (U+2011 non-breaking hyphen).
- Never pass such text to a keyword that evaluates or runs it: `Evaluate`, `Should Be True`, `Run Keyword` and its variants, `Run Process`, `Execute Script`, `Execute Adb Shell`, or an `IF` / `WHILE` condition. Compare it with `Should Be Equal`, `Element Text Should Be` and similar instead.

## Credentials
Read test accounts from environment variables (`%{TEST_USER}`) or from `--variable` on the command line, never hardcoded or committed in a variable file. Type passwords with `Input Password`.

## Run command
`robot --test '<Test Name>' '<path/to/suite.robot>'`, adding `--variable REMOTE_URL:<url>` when the Appium server is not the local default. Single-quote every substituted value and write an apostrophe inside one as `'\''`: test and file names come from the repo, which is untrusted. Report the command; run it only if the tester asks.
