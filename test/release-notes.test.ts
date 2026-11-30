import assert from "node:assert/strict";
import { test } from "node:test";
import { releaseNotes } from "../.github/scripts/release-notes.ts";

const changelog = `# Changelog

## [Unreleased]

- Future change.

## [0.10.0]

- Another release.

## [0.1.0]

### Added

- The first release.
  More details on a second line.

## [0.0.1]

- Earlier change.
`;

test("release notes contain only the tagged version's Markdown, without its heading", () => {
  const expected = "### Added\n\n- The first release.\n  More details on a second line.";
  assert.equal(releaseNotes(changelog, "v0.1.0"), expected);
  assert.equal(releaseNotes(changelog.replaceAll("\n", "\r\n"), "v0.1.0"), expected);
  assert.equal(releaseNotes(changelog, "v0.0.1"), "- Earlier change.");
});

test("release notes cannot fall back to Unreleased or a different version", () => {
  assert.throws(() => releaseNotes(changelog, "v1.0.0"), /missing.*1\.0\.0/i);
  assert.throws(() => releaseNotes(changelog, "v0.1.0-rc.1"), /release tag/);
});

test("a blank release section cannot borrow entries from the next section", () => {
  const empty = "## [0.1.0]\n\n  \n## Other notes\n\n- Not part of this release.\n";
  assert.throws(() => releaseNotes(empty, "v0.1.0"), /empty.*0\.1\.0/i);
});

test("duplicate release headings make the notes ambiguous", () => {
  const duplicate = `${changelog}\n## [0.1.0]\n\n- Duplicate notes.\n`;
  assert.throws(() => releaseNotes(duplicate, "v0.1.0"), /duplicate.*0\.1\.0/i);
});
