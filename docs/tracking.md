# Task tracking and troubleshooting

## Why is there no widget?

- Use the main interactive Pi session in fullscreen mode (`"tuiMode": "fullscreen"` in Pi settings). In regular mode an animated row above the visible screen can clear terminal scrollback, so the extension hides the widget. Activity events still work. The extension skips headless sessions and delegated runtimes marked with `MAGIC_CONTEXT_PI_SUBAGENT=1`.
- If you changed the [configuration file](#configuration-file), check that `showWidget` is `true`.
- Ask Pi to start a task with AFT's `bash` tool. Commands you type in another shell, commands run by Pi's built-in Bash, and commands that finish in the foreground do not appear. Explicit background tasks, interactive terminal (PTY) tasks and foreground commands that AFT moves into the background can all appear.
- If Pi reports `Background tracking unavailable`, check that background Bash is enabled in AFT. Both `bash` and `bash_status` must come from the same AFT Pi extension, and `bash_status` must be callable. If you restrict tools with an allowlist, include `pi_aft_bash_activity_internal`. The extension does not change your tool selection.

## Configuration file

To override the defaults, create `~/.pi/agent/extensions/pi-aft-bash-activity/config.json` and its parent directories. If you set `PI_CODING_AGENT_DIR`, use `extensions/pi-aft-bash-activity/config.json` under that directory instead. The extension does not create the file. A missing file is normal and produces no error.

```json
{
  "emitEvents": true,
  "showWidget": true,
  "debugLogging": false
}
```

Omitted options use the values above. With both `emitEvents` and `showWidget` set to `false`, the extension neither tracks tasks nor calls `bash_status`, even if debug logging is on. Start a new session or run `/reload` to apply changes.

The file must contain a JSON object. An unreadable file, invalid JSON, an unknown key, or a non-boolean value makes the whole file invalid. Pi reports the path and reason and uses all defaults, including leaving logging off, even if another option was valid.

## What do the spinner, time and `?` mean?

A task with a known command appears when AFT returns its background task ID to Pi. The clock starts at `0s` then. It excludes time spent in the foreground and does not measure process uptime. Each entry represents one AFT task, which can run more than one process. The widget shows the command the agent submitted, before any AFT rewrites, and shortens text to fit the terminal.

The spinner and clock update locally while Pi is busy or idle. They do not query AFT or prove that a process is still running. A `?` beside the elapsed time means AFT could not confirm the task's status. The clock freezes at the first inconclusive check. If a later check confirms the task is live, the clock catches up from the original handoff time.

## When does a row disappear?

Every four seconds the extension checks which tracked tasks are due for a status update, even while Pi is busy. It calls AFT's `bash_status` one request at a time. A task can remain on screen after it exits until AFT confirms its terminal status. The timer stops when there are no tracked tasks or recovery candidates it can check. AFT delivers its usual completion reminder independently of the widget.

A terminal status removes the task. `fate_unknown` is a terminal status too: AFT lost track of the task, so the extension removes it and reports that it may still be running.

If AFT cannot read the task's output (`artifact_refused`), the extension requests its status again without asking for an output page. AFT can still confirm a finished task even after clearing its output. If the status check fails, the task record is missing, or AFT returns an unrecognized status, the extension retries after 12 seconds, plus timer and request delays. The one-minute limit starts **when the first inconclusive reply returns**, not when the task starts. A live status clears the uncertainty. Otherwise, the next expiry check after that minute drops the task and reports an error. Dropping it does not prove the process exited.

Tracking errors appear inline as `Error: [pi-aft-bash-activity]` with a UTC timestamp, even with debugging off. They cover unavailable tools, unexpected Bash handoffs, failed or unrecognized status replies, unexpected polling failures, `fate_unknown`, and unresolved tasks that expire. Repeated identical status errors for a tracked task appear only once until the error changes or a check confirms the task is live. Reporting an error does not cancel the retry. Pi and AFT report ordinary command failures. The extension does not repeat them. To find out which IDs expired and what AFT returned, [enable the debug journal](diagnostics.md) before reopening the session.

## Which tasks return after `/reload`?

Before a reload, the extension keeps a one-use snapshot in memory for the same Pi session and working directory. It rechecks those task IDs with AFT. If the snapshot is missing, the branch changed or hasn't been checked, or a previous history scan was interrupted, the extension also reads up to **200 entries** from the tip of the current branch. Switching branches with `/tree` invalidates the previous scan. This fallback can find a task launched while the extension was disabled. A Pi restart loses the snapshot but can still use the reopened session's history.

The extension walks Pi's indexed entries in short slices and matches structured Bash results to their original calls. It starts checks for unconfirmed tasks only while Pi is idle. Those checks use the same `bash_status` call as normal polling and yield between requests. Each confirmed live task counts toward activity immediately and appears in the widget if its command is known. The extension does not wait for all checks to finish.

IDs still awaiting confirmation do not appear in the widget or count toward activity events. The same one-minute uncertainty limit applies, but an unconfirmed ID expires only at a check while Pi is idle. If `bash_status` is unavailable, recovery waits without polling.

The history search can miss older tasks, tasks on another branch, or results that Pi did not record with a task ID. If the result is in the search window but the original command is not, the task can count toward activity without a widget row. A task restored from history uses Pi's recorded result time for its clock. Recovery does not guarantee that AFT will send the session a completion reminder.

## Who can see the commands?

Commands and descriptions can contain sensitive text. Anyone who can see or capture the pane can read it. Pi can also copy fullscreen content into terminal scrollback when you suspend Pi, open an external editor, or encounter an uncaught error. Hiding the widget with `showWidget: false` leaves activity events available.

The widget adds no copy of commands or descriptions to Pi's session file, notifications, or activity events. Pi's own record of the original Bash call is separate. The extension does not persist a task list for recovery. The optional debug journal records task IDs and decisions, not commands or descriptions.
