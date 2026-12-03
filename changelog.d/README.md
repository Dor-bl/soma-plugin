# Unreleased changes

Each user-visible change adds one file here instead of editing `CHANGELOG.md`, so PRs that are open at the same time do not conflict. `scripts/release.mjs` collects the files into `CHANGELOG.md` when it cuts a version and deletes them.

- Name the file `<slug>.<group>.md`: a short slug you choose (the PR number is not known yet), then the group: `added`, `changed`, `deprecated`, `removed`, `fixed`, `security`, or `contributors` (listed under "For contributors"). Example: `env-header.added.md`.
- The file holds one entry, in the format from "Changelog entries" in `AGENTS.md`: a list item with a short bold lead and one or two sentences, at most 300 characters, ending with the PR or issue number, e.g. `- **Credential files are never read**, even when the tester names them. (#114)`.
- Within a group, entries are listed by that number.
- The release summary is written at release time (`release.mjs <version> --summary "…"`), not in feature PRs.

`node scripts/check-plugin.mjs` checks the names and entries.
