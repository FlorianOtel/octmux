import { EventEmitter } from "events";
import { execFile } from "node:child_process";

// Badge rows shown under the status line: one entry per line the renderer printed.
// null means no badge (feature off, session not in a notebook, or any renderer failure).
export type RagnartBadge = { lines: string[] } | null;

// Runs one process and resolves with its stdout. Rejects on a non-zero exit, a signal,
// or a timeout. Injected so tests never start a real renderer.
export type RagnartExec = (
  file: string,
  args: string[],
  opts: { timeoutMs: number },
) => Promise<string>;

// How often the renderer is re-run for the current session.
const RAGNART_POLL_MS = 5000;
// Renderer time limit. A slow or hung renderer shows no badge rather than blocking octmux.
const RAGNART_TIMEOUT_MS = 2000;
// Stdout cap. The renderer prints a few short lines, so anything larger is treated as an error.
const RAGNART_MAX_BUFFER = 64 * 1024;

const defaultExec: RagnartExec = (file, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: opts.timeoutMs, maxBuffer: RAGNART_MAX_BUFFER, encoding: "utf8" },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout);
      },
    );
  });

/**
 * Parses the renderer's `--format json` stdout into badge lines.
 * Returns null for empty output, bad JSON, a wrong shape, or an empty `lines` array.
 * Never throws.
 */
export function parseRagnartOutput(stdout: string): RagnartBadge {
  if (typeof stdout !== "string" || stdout.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const lines = (parsed as { lines?: unknown }).lines;
  if (!Array.isArray(lines) || lines.length === 0) return null;
  if (!lines.every((line) => typeof line === "string")) return null;
  return { lines: lines as string[] };
}

function sameLines(a: string[] | null, b: string[] | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.length !== b.length) return false;
  return a.every((line, i) => line === b[i]);
}

/**
 * Shows the RAGNART notebook badge for the REPL's session.
 *
 * Every poll tick runs the shared renderer (`ragnart-statusline.sh`) with the local working
 * directory and the current OpenCode session id, then emits "changed" with the new lines when
 * they differ from the previous ones. With no renderer path the watcher does nothing at all.
 * Setting a new session id refreshes at once.
 */
export class RagnartWatcher extends EventEmitter {
  private rendererPath: string | undefined;
  private baseCwd: string;
  private cwd: string;
  private exec: RagnartExec;
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private sessionID: string | null = null;
  private lines: string[] | null = null;
  // refresh() is never run twice at once. A request that arrives during a run sets this flag,
  // and the running loop runs once more, so a session change is not lost.
  private refreshInFlight = false;
  private rerunRequested = false;

  constructor(options: { rendererPath: string | undefined; cwd?: string; exec?: RagnartExec }) {
    super();
    this.rendererPath = options.rendererPath;
    this.baseCwd = options.cwd ?? process.cwd();
    this.cwd = this.baseCwd;
    this.exec = options.exec ?? defaultExec;
  }

  /** Starts the 5 s poll. Does nothing when no renderer path is configured. */
  start(): void {
    if (this.rendererPath === undefined || this.pollInterval !== null) return;
    void this.refresh();
    this.pollInterval = setInterval(() => {
      void this.refresh();
    }, RAGNART_POLL_MS);
  }

  /** Records the OpenCode session id and refreshes at once when it changed. */
  setOcSessionID(sessionID: string | null): void {
    const next = sessionID === "" ? null : sessionID;
    if (next === this.sessionID) return;
    this.sessionID = next;
    void this.refresh();
  }

  /**
   * Sets the local directory the renderer reads; undefined restores the construction cwd.
   * A change refreshes at once, like a session change.
   */
  setCwd(dir: string | undefined): void {
    const next = dir ?? this.baseCwd;
    if (next === this.cwd) return;
    this.cwd = next;
    void this.refresh();
  }

  /** Runs the renderer once and emits "changed" if the lines differ. Never throws. */
  async refresh(): Promise<void> {
    if (this.refreshInFlight) {
      this.rerunRequested = true;
      return;
    }
    this.refreshInFlight = true;
    try {
      do {
        this.rerunRequested = false;
        await this.readOnce();
      } while (this.rerunRequested);
    } finally {
      this.refreshInFlight = false;
    }
  }

  private async readOnce(): Promise<void> {
    const sessionID = this.sessionID;
    let next: string[] | null = null;
    if (this.rendererPath !== undefined && sessionID !== null) {
      try {
        const stdout = await this.exec(
          this.rendererPath,
          ["--cwd", this.cwd, "--session", sessionID, "--format", "json"],
          { timeoutMs: RAGNART_TIMEOUT_MS },
        );
        next = parseRagnartOutput(stdout)?.lines ?? null;
      } catch {
        next = null;
      }
    }
    // The session changed while the renderer ran: its answer is for another session, so drop it.
    if (sessionID !== this.sessionID) return;
    this.setLines(next);
  }

  private setLines(next: string[] | null): void {
    if (sameLines(this.lines, next)) return;
    this.lines = next;
    this.emit("changed", next === null ? null : ({ lines: next } as RagnartBadge));
  }

  /** Stops the poll. */
  dispose(): void {
    if (this.pollInterval !== null) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
  }
}
