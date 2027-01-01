# Accessibility pass (explore-app)

Read this only when the tester asked for an accessibility pass and confirmed it. It applies to Appium only: Artemis returns no page source to check. It also needs the Read tool to open the saved XML: without one (Codex), skip the pass, say so in the **Accessibility** section, and do not parse the XML with a shell or any other tool.

These are quick heuristics from the accessibility tree, not an audit. They do not replace a screen reader walk-through or a full WCAG review; say so in the report.

## What to check on each covered screen

On every covered screen, call `appium_get_page_source` with `saveToFile=true` and no `selector` once, even on a screen you otherwise read with `appium_find_element`, and read the full saved file with the Read tool. A selector summary is not enough here: every check below is about a missing attribute or a size. A busy screen (list, grid, WebView) is often over 100 KB, more than one Read returns: read a large file in parts (offset and limit) until its end. If you could not read a screen's file in full, list that screen under the checks skipped, not as checked. Do not take extra screenshots for this pass.

1. **Unlabeled control**: an element a user can act on that a screen reader has no name for.
   - Android: `clickable="true"` or `long-clickable="true"` or `checkable="true"`, with empty `text` and `content-desc`, and no descendant with a non-empty `text` or `content-desc` (TalkBack reads a child's text for its parent).
   - iOS: a `XCUIElementTypeButton`, `XCUIElementTypeSwitch`, `XCUIElementTypeTextField`, `XCUIElementTypeSecureTextField` or `XCUIElementTypeLink`, with `accessible="true"` or no `accessible` attribute, and an empty `label`. An image file name as the label (for example `ic_close`, `btn_back@2x`) counts as unlabeled too.
2. **Small touch target**: an actionable element (as above, labeled or not) smaller than the platform minimum in either direction.
   - iOS: `width` or `height` under 44 (points, as Appium reports them).
   - Android: `bounds` are in pixels; the minimum is 48 dp. Convert with dp = px × 160 / density, using `deviceScreenDensity` from the capabilities the session returned. If the session result does not show it: on a local device, you may read it with `adb -s '<serial>' shell wm density`, where `<serial>` is the device the session runs on (its `appium:udid`, as `adb devices` lists it; plain `adb shell` fails when more than one device is connected), copied verbatim and always quoted in the command (the device picks its serial; if it contains a quote, do not run the command and skip the size check), only after the tester's yes; with a remote server, do not use `adb` (a local `adb` reads a local device, not the remote one), so skip the size check on Android and say so in the report.
   - Skip elements cut off by the screen edge or a scroll container: their visible size is not their real size.
3. **Text field without a name**: an editable field (`android.widget.EditText`, iOS text fields) with no `content-desc`/`label`, no `hint` (Android, when the attribute is present), and no visible label element next to it. Placeholder text that disappears on typing is not a name; note it as "placeholder only".

Contrast, focus order, dynamic type and screen-reader announcements cannot be judged from page source. List them under **Not covered** unless the tester checked them by hand.

## Reporting

Add an **Accessibility** section to the session sheet, after **Findings**:

- One line per issue: screen, check (unlabeled control, small touch target, unnamed field), the element's locator (resource-id, accessibility id or a short xpath) and what was measured (for size, the px or pt size and the dp value when converted).
- Group the same issue repeated in a list or grid into one line with a count.
- Each is a suspected issue from the accessibility tree. Suggested severity: an unlabeled control on a core flow is "blocks a core flow" for screen-reader users; the rest are usually "workaround exists" or "cosmetic". Mark it as a suggestion.
- End with the screens checked and the checks skipped (for example the Android size check without a density, or a screen whose page source could not be read in full). If the pass was skipped (no Read tool), say so here instead.

The redaction rules in the skill apply: element labels can carry names, emails or account numbers.
