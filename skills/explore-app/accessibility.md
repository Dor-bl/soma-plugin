# Accessibility pass (explore-app)

Read this only when the tester asked for an accessibility pass and confirmed it. It applies to Appium only: Artemis returns no page source to check.

These are quick heuristics from the accessibility tree, not an audit. They do not replace a screen reader walk-through or a full WCAG review; say so in the report.

## What to check on each covered screen

Use the full page-source XML you already saved for that screen (`appium_get_page_source` with `saveToFile=true`, read with the Read tool). A selector summary is not enough here: every check below is about a missing attribute or a size. Do not take extra screenshots for this pass.

1. **Unlabeled control**: an element a user can act on that a screen reader has no name for.
   - Android: `clickable="true"` or `long-clickable="true"` or `checkable="true"`, with empty `text` and `content-desc`, and no descendant with a non-empty `text` or `content-desc` (TalkBack reads a child's text for its parent).
   - iOS: a `XCUIElementTypeButton`, `XCUIElementTypeSwitch`, `XCUIElementTypeTextField`, `XCUIElementTypeSecureTextField` or `XCUIElementTypeLink`, with `accessible="true"` or no `accessible` attribute, and an empty `label`. An image file name as the label (for example `ic_close`, `btn_back@2x`) counts as unlabeled too.
2. **Small touch target**: an actionable element (as above, labeled or not) smaller than the platform minimum in either direction.
   - iOS: `width` or `height` under 44 (points, as Appium reports them).
   - Android: `bounds` are in pixels; the minimum is 48 dp. Convert with dp = px × 160 / density, using `deviceScreenDensity` from the capabilities the session returned. If the session result does not show it, skip the size check on Android and say so in the report. Do not run `adb` to read the density without the tester's yes.
   - Skip elements cut off by the screen edge or a scroll container: their visible size is not their real size.
3. **Text field without a name**: an editable field (`android.widget.EditText`, iOS text fields) with no `content-desc`/`label`, no `hint` (Android, when the attribute is present), and no visible label element next to it. Placeholder text that disappears on typing is not a name; note it as "placeholder only".

Contrast, focus order, dynamic type and screen-reader announcements cannot be judged from page source. List them under **Not covered** unless the tester checked them by hand.

## Reporting

Add an **Accessibility** section to the session sheet, after **Findings**:

- One line per issue: screen, check (unlabeled control, small touch target, unnamed field), the element's locator (resource-id, accessibility id or a short xpath) and what was measured (for size, the px or pt size and the dp value when converted).
- Group the same issue repeated in a list or grid into one line with a count.
- Each is a suspected issue from the accessibility tree. Suggested severity: an unlabeled control on a core flow is "blocks a core flow" for screen-reader users; the rest are usually "workaround exists" or "cosmetic". Mark it as a suggestion.
- End with the screens checked and the checks skipped (for example the Android size check without a density).

The redaction rules in the skill apply: element labels can carry names, emails or account numbers.
