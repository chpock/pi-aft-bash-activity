# Development

## Run from a checkout

Use Node.js 22.19 or later. To load the checkout into Pi instead of the npm package:

```sh
pi install /absolute/path/to/pi-aft-bash-activity
```

Pi loads the TypeScript extension directly. No build step or private runtime dependencies are required. Load only one copy of the tracker per Pi runtime. Start a new interactive session or run `/reload` when current work finishes.

Run the checks from the repository root:

```sh
npm ci
npm run typecheck
npm test
npm pack --dry-run
```

The tests cover configuration, background handoffs, reload recovery, the widget, the activity event contract, Herdr bridge forwarding, and diagnostics. They use a small Pi API fixture and temporary configuration directories. They do not load your Pi settings or require AFT, Herdr, or a model. The pack preview lists the files npm would distribute, including the guides and the optional bridge.

## Nightly Pi and AFT compatibility

The **Nightly Pi and AFT compatibility** workflow runs daily at 03:23 UTC on Ubuntu and can also be started manually from the Actions tab.
It installs the latest npm releases of Pi and `@cortexkit/aft-pi` together without updating the repository lockfile used by normal CI.
It uses the companion libraries declared by that Pi release instead of selecting their latest versions independently.
This run checks the latest pair, not combinations of a newer AFT with older Pi releases.
It runs the type check and full test suite, then loads this extension and real AFT in Pi.
The compatibility test checks that the extension starts tracking a background command, recognizes it as running, and stops tracking after a confirmed exit.
The compatibility check needs no model or credentials. The run log lists the installed Pi and AFT versions.

On the GitHub notification settings page, enable Actions notifications for failed workflows.
GitHub sends scheduled-run notifications to the workflow creator, the last person to edit its schedule, or the person who re-enabled it.
GitHub disables scheduled workflows in public repositories after 60 days without repository activity; re-enable the schedule from the Actions tab if that happens.
Scheduled runs use the default branch. Neither trigger publishes packages or releases.

## Versioning

The repository keeps the package version in `package.json` at `0.0.0`. Loading from a checkout leaves that version unchanged, even when the checkout is at a release tag.

Add user-visible changes under `## [Unreleased]` in `CHANGELOG.md`. Before tagging a release, move its entries under `## [X.Y.Z]` and commit them. Use `###` for subsections: a line beginning with `## ` starts a new section in Pi's changelog reader.

The release workflow requires a nonempty section for the tag. After publishing to npm, it uses that section as the GitHub Release description. If npm publishing succeeds but GitHub Release creation fails, rerun only the failed job.

## How the tracker talks to AFT

[AFT issue #934](https://github.com/cortexkit/aft/issues/934) proposed publishing structured background Bash lifecycle events on Pi's extension bus. AFT closed it as **not planned**. The [maintainer's response](https://github.com/cortexkit/aft/issues/934#issuecomment-7253411504) explains the policy: a hook used only by one host's plugins would become a compatibility contract for that host. The response acknowledges that Herdr can still announce completion while an AFT command runs. Without that hook, this extension tracks activity locally and offers it to Herdr and other consumers.

Pi's `tool_result` handler passes successful AFT `bash` results to the [tracker](../extensions/activity-tracker.ts). A background task ID without final exit or duration fields starts tracking. AFT can also rewrite a command into an inline operation that returns no task ID. That is a normal result.

Pi 1.6.1 does not expose a way to invoke another tool from an idle event context. The [extension entry point](../extensions/index.ts) registers an internal tool so its `prepareLoadout` hook can obtain AFT's callable `bash_status`. It hides its own declaration from the model. The tracker verifies that both `bash` and `bash_status` come from the supported `@cortexkit/aft-pi/dist/index.js` entry point.

The tracker calls the status tool directly in the current Pi session, using AFT's existing standalone binary or `subc` transport.
It reads only the structured status.
Its usual request uses a raw offset at the end of the stream to avoid replaying a PTY on every poll.
AFT may retain a task's status longer than its output.
If that request fails with `artifact_refused`, the tracker asks for an ordinary snapshot without offsets on the next eligible check.
AFT may include a preview or PTY screen in that reply; the tracker ignores it.
A missing output file is not a terminal status.
Calling the tool directly bypasses Pi's normal tool-call hooks, makes no model request and adds no status call to the transcript.
It neither acknowledges nor replaces AFT's own reminders.
Pi 1.6.1 and `@cortexkit/aft-pi` 0.68.0 were the original integration baseline.
Changes to the AFT npm entry point, result fields, or Pi's tool loadout API can affect compatibility.

At session shutdown the extension cancels scheduled checks and history discovery, then clears the tracked list. A status request already sent to AFT can still return. The old runtime ignores that reply.

## Debug trace

Enable `debugLogging` in the normal extension configuration; no source edit is needed. See [Debug journal](diagnostics.md) for the session ID lookup, events, privacy policy and limits. The [journal writer](../extensions/debug-journal.ts) batches selected metadata from the existing tracker, widget and event publisher. Do not pass commands, descriptions, entire replies or exception text to it. [Tracking errors](tracking.md#when-does-a-row-disappear) remain visible with debugging off.
