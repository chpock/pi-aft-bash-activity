# Debug journal

Set `"debugLogging": true` in the [extension configuration](tracking.md#configuration-file) **before** reproducing the problem. For a problem on startup, quit Pi and reopen the saved session. `/reload` uses a different recovery path. Turn recording off with `"debugLogging": false` and reload or restart. Recording is off by default. When it is off, the extension neither writes nor cleans up journal files.

## Find a run by session ID

In Pi, `/session` shows **ID**. On the same machine and under the same OS account, this ID is enough to locate the journal. There is no name lookup. The directory is:

```text
<OS temp>/pi-aft-bash-activity/<uid>/<full-session-id>/
```

On Linux with the usual `/tmp`, for example:

```sh
session_id='paste-the-full-ID-here'
ls -lt -- "/tmp/pi-aft-bash-activity/$(id -u)/$session_id/"
```

If Pi uses a different temporary directory, use its `node:os` `tmpdir()` instead. On Windows the account component is `user` under the user's temporary directory. Each open or reload creates its own timestamped file, even if two Pi processes open the same session. During recording it ends in `.open.log`; after a normal close it ends in `.log`. Read `.log.1` before the matching `.log` to include the previous part. A crash can leave `.open` in the name.

## What to look for

- **No tracking or no rows:** `session.start` shows the effective switches and versions. `tracking.disabled`, tool availability, handoff decisions and `widget.rows` distinguish disabled tracking, a command that never went into the background, and a tracked task with no display information. Widget attachment, fullscreen animation start/stop and `activity.emit` describe separate decisions; a task need not have a visible row to count as active.
- **Recovery warning:** `recovery.source` and `recovery.candidate` say whether an ID came from session history or a reload snapshot. Follow that ID through `status.request`, `status.result`, `status.retry` and `status.expired`. For example, `outcome=exception error=BridgeError code=task_not_found` means the call threw that error; `outcome=terminal status=completed` means AFT actually confirmed completion. After `code=artifact_refused` on a `query=eof` request, look for `query=snapshot`: the tracker asks for the status without requesting a page of output. Only the returned status confirms the task's state. Expiry by itself proves neither that a task is running nor that it exited.
- **Stale task:** every recovery attempt is recorded. For ordinary tracked tasks, the first reply, status changes, errors and recovery from uncertainty are recorded. `unchanged=N` counts intervening identical live replies without writing a line for each poll. A still-pending call shows `status.waiting` once when a polling check observes the delay. If that call returns the same live status, `status.returned` closes the wait and the reply still counts toward `unchanged`. The journal does not make extra AFT requests or record animation frames.

Records contain UTC time, IDs, counts, settings and selected status/error identifiers. They do not copy session names, prompts, commands, descriptions, output, tool bodies, exception messages or stacks. `none` means no error identifier was supplied; `other` is an identifier the journal does not recognize. No file can explain a run made with recording off. Tracking errors still appear in Pi with either setting.

## Storage and failure behavior

Each part is at most **1 MiB**, including the repeated start header. Rotation keeps one predecessor, so one run uses at most **2 MiB** of journal data. At the start and end of recording, cleanup keeps the newest **16 inactive runs per user** and removes runs last written more than **7 days** ago. Active runs are extra. Cleanup leaves a run marked open alone while its PID exists; after a failed close or PID reuse this can keep an abandoned run longer. There is no cleanup timer; the OS may remove temporary files earlier.

Writes are asynchronous and batched. If the buffer fills, the journal reports how many records it omitted. A crash or a slow filesystem can lose recent records; this is a diagnostic log, not an audit log. A file error stops that writer, not tracking, and warns once if its Pi session is still active.

POSIX user/session directories are private (`0700`) and files use `0600`. The extension rejects symlinked journal directories. If several OS accounts share the same temporary directory, an administrator must provision the common `pi-aft-bash-activity` directory as root-owned and sticky (`1777`) for all of them to record there. Otherwise, the automatically created common directory serves only the account that created it; a directory owned by another unprivileged account is not trusted. Windows uses the permissions of the user's temporary directory.
