# Activity events and Herdr

## Subscribe from a Pi extension

`pi-aft-bash-activity` publishes `aft-bash:background-activity` on Pi's event bus. Use it when you need to know whether this Pi session is tracking any AFT Bash tasks. It works in both regular and fullscreen terminal modes, even with the widget turned off. Keep [`emitEvents`](../README.md#configuration) enabled.

Register `pi.events.on("aft-bash:background-activity", handler)` when your extension loads. The payload type is `{ active: boolean }`:

| Payload | When it is sent |
| --- | --- |
| `{ active: true }` | The first task enters the tracked list. Adding more tasks sends nothing. |
| `{ active: false }` | The last task leaves the list, including when the extension clears a nonempty list at session shutdown. |

The tracker emits these transitions even if no one is listening. There is no initial `false`, periodic update, or replay for late subscribers. The event contains no IDs, commands, descriptions, or output. It comes from this extension, not from AFT.

`active` describes the tasks tracked in this Pi runtime. A new Bash handoff counts right away. On `/reload`, recovered tasks count only after AFT confirms them. A task can still be running while it awaits confirmation or after the tracker drops it as unresolved. This is not a process inventory or an exact stream of start and exit events.

Polling and request latency can delay `active: false` after a command exits. AFT can wake the agent before or after that event. Don't use it as a signal that a build succeeded or that all its processes stopped.

## Keep a Herdr pane marked as working

AFT can return control to Pi during a long build, an explicit background command, or an interactive terminal (PTY) task. If Pi finishes its turn and waits for AFT's completion reminder, Herdr can announce that the agent is done while the command is still running. The [example bridge](../examples/aft-bash-activity-herdr-bridge.ts) forwards each valid activity event as one `herdr:busy` event with the same `{ active }` payload. A compatible consumer can then hold the pane in `working`.

**Check the consumer before installing the bridge.** Your Herdr Pi integration must listen for `herdr:busy`. The [stock Herdr 0.9.3 integration (v9)](https://github.com/herdrdev/herdr/blob/v0.9.3/src/integration/assets/pi/herdr-agent-state.ts) does not. This package neither installs nor patches a consumer. The bridge alone will not change the pane state with that version.

For a user-level npm install in Pi 1.6.1, copy the shipped bridge into your Pi extensions directory. The first line below uses Pi's default directory. If you set `PI_CODING_AGENT_DIR`, use its expanded path instead: for `~/pi-alt`, write `agent_dir="$HOME/pi-alt"`.

```sh
agent_dir="$HOME/.pi/agent"
mkdir -p "$agent_dir/extensions"
cp "$agent_dir/npm/node_modules/pi-aft-bash-activity/examples/aft-bash-activity-herdr-bridge.ts" "$agent_dir/extensions/"
```

From a checkout or an unpacked package, the equivalent command for Pi's default user directory is:

```sh
cp examples/aft-bash-activity-herdr-bridge.ts ~/.pi/agent/extensions/
```

The package does not load the bridge automatically. Load only one copy. Keep the Herdr consumer as a user extension and the tracker as a Pi package: in Pi 1.6.1 this lets the consumer shut down before the tracker releases its hold.

Start a new Pi session in a Herdr pane or run `/reload` there after current work finishes. The bridge subscribes at extension load time, only in a Herdr pane. It does not poll AFT or talk to Herdr directly.
