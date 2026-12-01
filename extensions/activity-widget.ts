import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ActivityTask, TaskDisplay } from "./activity-tracker.ts";

const KEY = "pi-aft-bash-activity";
// Default frames and cadence of Pi 1.6.1's Working indicator. Its own timer stops in idle.
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const FRAME_MS = 80;

function oneLine(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // Strip control strings through their terminator and CSI through its actual final byte.
  const withoutEscapes = value
    .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/gu, "")
    .replace(/(?:\x1b[P_X^]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)/gu, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]/gu, "");
  return replaceControlCharacters(withoutEscapes)
    .replace(/[\u2028\u2029]+/gu, " ")
    .replace(/\p{Bidi_Control}/gu, "")
    .trim() || undefined;
}

export function taskDisplay(input: Record<string, unknown> | undefined, handedOffAt: number): TaskDisplay | undefined {
  const command = oneLine(input?.command);
  return command ? { command, description: oneLine(input?.description), handedOffAt } : undefined;
}

function formatElapsed(seconds: number): string {
  const sec = seconds % 60;
  const min = Math.floor(seconds / 60) % 60;
  const hours = Math.floor(seconds / 3_600);
  const twoDigits = (part: number) => String(part).padStart(2, "0");
  return hours ? `${hours}h ${twoDigits(min)}m ${twoDigits(sec)}s`
    : min ? `${min}m ${twoDigits(sec)}s` : `${sec}s`;
}

type VisibleTask = { display: TaskDisplay; unknownSince?: number };
type TreeLine = string | { before: string; after: string };

function prepareTree(tasks: readonly VisibleTask[], width: number, theme: Theme, now: number) {
  let nextElapsedChange = Infinity;
  const rows = tasks.map(({ display, unknownSince }) => {
    const seconds = Math.floor(((unknownSince ?? now) - display.handedOffAt) / 1_000);
    if (unknownSince === undefined) {
      nextElapsedChange = Math.min(nextElapsedChange, display.handedOffAt + (seconds + 1) * 1_000);
    }
    const label = theme.fg("muted", formatElapsed(seconds)) + (unknownSince === undefined ? "" : theme.fg("warning", "?"));
    return { ...display, label, labelWidth: visibleWidth(label) };
  });
  const timeWidth = Math.max(...rows.map(({ labelWidth }) => labelWidth));
  const title = theme.fg("toolTitle", theme.bold("● AFT Bash tasks"));
  const lines: TreeLine[] = [truncateToWidth(title, width, "…")];
  const glyph = SPINNER_FRAMES[0];
  const spinner = theme.fg("accent", glyph);
  const glyphOffset = spinner.indexOf(glyph);
  rows.forEach(({ command, description, label, labelWidth }, index) => {
    const last = index === rows.length - 1;
    const branch = `${theme.fg("dim", last ? "└─" : "├─")} `;
    const time = `${spinner} ${label}`;
    const prefix = `${branch}${time}${" ".repeat(timeWidth - labelWidth)}  `;
    let line: string;
    let offset = branch.length + glyphOffset;
    if (visibleWidth(`${branch}${time}`) > width) {
      line = truncateToWidth(time, width, "");
      offset = glyphOffset;
    } else if (visibleWidth(prefix) >= width) {
      line = `${branch}${time}`;
    } else {
      const text = theme.fg("text", description ?? "<no description>");
      line = truncateToWidth(`${prefix}${text}`, width, "…");
    }
    // The frames all occupy one cell. Replace only the spinner slot, never matching text in a command.
    lines.push(line[offset] === glyph ? { before: line.slice(0, offset), after: line.slice(offset + glyph.length) } : line);
    const childBranch = theme.fg("dim", last ? "   └─" : "│  └─");
    lines.push(truncateToWidth(`${childBranch} ${theme.fg("mdCode", command)}`, width, "…"));
  });
  return { width, lines, nextElapsedChange };
}

export function createActivityWidget(ui: ExtensionContext["ui"], tasks: ReadonlyMap<string, ActivityTask>, debug?: (line: string) => void): () => void {
  let refresh: (() => void) | undefined;
  let detached = false;
  let visible: VisibleTask[] = [];
  return () => {
    if (detached) return;
    const next: VisibleTask[] = [];
    for (const { display, unknownSince } of tasks.values()) {
      if (display) next.push({ display, unknownSince });
    }
    if (next.length === visible.length && next.every(({ display, unknownSince }, i) =>
      display === visible[i].display && unknownSince === visible[i].unknownSince)) return;
    if (visible.length !== next.length) debug?.(`widget.rows count=${next.length} tracked=${tasks.size}`);
    visible = next;
    if (!visible.length) {
      if (refresh) {
        refresh = undefined;
        ui.setWidget(KEY, undefined);
      }
    } else if (refresh) {
      refresh();
    } else {
      ui.setWidget(KEY, (tui, theme) => {
        let tree: ReturnType<typeof prepareTree> | undefined;
        let rendered: { frame: number; lines: string[] } | undefined;
        const invalidate = () => { tree = undefined; };
        const requestRefresh = () => {
          if (tui.mode === "fullscreen") tui.requestRender();
        };
        debug?.(`widget.attach mode=${tui.mode}`);
        let animation: { start: number; timer: ReturnType<typeof setInterval> } | undefined;
        const stopAnimation = () => {
          if (!animation) return;
          clearInterval(animation.timer);
          animation = undefined;
          debug?.("widget.animation state=stopped");
        };
        const updateTasks = () => {
          invalidate();
          requestRefresh();
        };
        refresh = updateTasks;
        return {
          render(width) {
            // Regular Pi clears scrollback if a changing widget row is above the screen.
            if (tui.mode !== "fullscreen") {
              stopAnimation();
              return [];
            }
            const now = performance.now();
            if (!animation) {
              animation = { start: now, timer: setInterval(requestRefresh, FRAME_MS).unref() };
              debug?.("widget.animation state=started mode=fullscreen");
            }
            if (!tree || tree.width !== width || now >= tree.nextElapsedChange) {
              tree = prepareTree(visible, width, theme, now);
              rendered = undefined;
            }
            const frame = Math.floor((now - animation.start) / FRAME_MS) % SPINNER_FRAMES.length;
            if (rendered?.frame !== frame) {
              const glyph = SPINNER_FRAMES[frame];
              rendered = { frame, lines: tree.lines.map((line) => typeof line === "string" ? line : line.before + glyph + line.after) };
            }
            return rendered.lines;
          },
          invalidate,
          dispose() {
            debug?.("widget.detach");
            stopAnimation();
            // Pi can clear widgets for reload before this runtime receives session_shutdown.
            if (refresh === updateTasks) {
              refresh = undefined;
              detached = true;
            }
          },
        };
      });
    }
  };
}
