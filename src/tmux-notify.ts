import { execFile } from "node:child_process";

// Runs one tmux command and resolves with its stdout. Rejects on a non-zero exit, a signal,
// or a timeout. Injected so tests never start a real tmux.
export type TmuxExec = (
  file: string,
  args: string[],
  opts: { timeoutMs: number },
) => Promise<string>;

// tmux time limit. A hung tmux server must not hold up the REPL; the notice is then skipped.
const TMUX_TIMEOUT_MS = 1000;
// How long the notice stays on the attached client's status line.
const NOTICE_DISPLAY_MS = 4000;
// At most one notice per this many milliseconds.
const NOTICE_MIN_GAP_MS = 2000;

const defaultExec: TmuxExec = (file, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: opts.timeoutMs, encoding: "utf8" }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });

export interface TmuxNotifierOptions {
  // False when the tmux guard is off (--no-tmux-guard): the notifier then does nothing.
  enabled: boolean;
  // The environment the REPL runs in. The notifier is a no-op unless TMUX and TMUX_PANE are set.
  env: NodeJS.ProcessEnv;
  exec?: TmuxExec;
  now?: () => number;
}

/**
 * Shows a short tmux notice when a subagent's result wakes an idle session in a window that is not focused.
 *
 * Every call is fire-and-forget: it never throws and never blocks the REPL. Failures (tmux missing, a timeout, a
 * pane that has gone) are ignored. Outside tmux, or with the tmux guard off, nothing runs at all.
 */
export class TmuxNotifier {
  private readonly enabled: boolean;
  private readonly pane: string | undefined;
  private readonly exec: TmuxExec;
  private readonly now: () => number;
  private lastNoticeAt: number | null = null;
  // True while a check or a notice is in flight, so two calls that arrive together give one notice at most.
  private busy = false;

  constructor(options: TmuxNotifierOptions) {
    const inTmux = Boolean(options.env.TMUX) && Boolean(options.env.TMUX_PANE);
    this.enabled = options.enabled && inTmux;
    this.pane = options.env.TMUX_PANE;
    this.exec = options.exec ?? defaultExec;
    this.now = options.now ?? Date.now;
  }

  /**
   * Shows `octmux: subagent <agent> <state>` when the window of this REPL's pane is not the active window.
   * Empty parts are left out of the notice.
   */
  notifySubagent(agent: string | undefined, state: string | undefined): void {
    if (!this.enabled || !this.pane) return;
    const now = this.now();
    if (this.busy) return;
    if (this.lastNoticeAt !== null && now - this.lastNoticeAt < NOTICE_MIN_GAP_MS) return;
    const text = ["octmux: subagent", agent, state]
      .filter((part): part is string => part !== undefined && part !== "")
      .join(" ");
    const pane = this.pane;
    this.busy = true;
    void this.send(pane, text, now).finally(() => {
      this.busy = false;
    });
  }

  private async send(pane: string, text: string, now: number): Promise<void> {
    try {
      const focus = await this.exec("tmux", ["display-message", "-p", "-t", pane, "#{window_active}"], {
        timeoutMs: TMUX_TIMEOUT_MS,
      });
      if (focus.trim() !== "0") return;
      // tmux expands formats in the message, so a literal "#" is doubled.
      const escaped = text.replace(/#/g, "##");
      await this.exec("tmux", ["display-message", "-d", String(NOTICE_DISPLAY_MS), "-t", pane, escaped], {
        timeoutMs: TMUX_TIMEOUT_MS,
      });
      this.lastNoticeAt = now;
    } catch {
      // tmux failures are ignored: the notice is a convenience, not part of the transcript.
    }
  }
}
