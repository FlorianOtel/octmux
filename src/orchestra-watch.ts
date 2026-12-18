import { EventEmitter } from "events";
import * as path from "path";
import type { Backend, OrchestraState } from "./backend/types.ts";
import { getContextWindow } from "./utils/formatters.ts";

/**
 * One worker row of the orchestra badge (Stage 15.15, B2). Built from `metadata.orchestra.workers`
 * (oconona) on every poll. Only running workers are listed.
 */
export type OrchestraWorkerRow = {
  sessionID: string;
  /** The agent (role) name, e.g. "planner". */
  role: string;
  model: { providerID: string; id: string } | null;
  /** Current activity text, from oconona. Absent when oconona has none. */
  activity?: string;
  /** Context tokens in use (the worker's latest assistant input plus cache). */
  used?: number;
  /** The model's context window, from `getContextWindow`. */
  limit?: number;
  startedAt?: number;
  /** Cumulative tokens of the worker session. */
  tokens?: number;
  lastActivityAt: number;
};

/** The main row: the harness (orchestrator) session. Its context figures come from the status line's token usage. */
export type OrchestraMainRow = {
  /** Activity of the harness's newest tool step, synthesised as oconona does (`activityForTool`). */
  activity?: string;
  startedAt?: number;
  /** Cumulative tokens of the harness session. */
  tokens?: number;
};

export type OrchestraBadge = {
  mode: "brain" | "duo";
  title: string;
  parentModelRaw?: string;
  parentModelLabel?: string;
  /** The harness session's model, for the main row. */
  model?: { providerID: string; id: string };
  lastActivityAt: number;
  main: OrchestraMainRow;
  /** Running workers, in the order oconona lists them. */
  workers: OrchestraWorkerRow[];
  parserWarnings?: Array<{ code: string; message: string }>;
} | null;

/** Payload of the "run-ended" event: the final state of a finished run. */
export type OrchestraRunEnded = {
  mode: "brain" | "duo";
  outcome?: string;
  parserWarnings: Array<{ code: string; message: string }>;
};

// How often the orchestra state is re-read from the backend: every 2 s while a run is active, 5 s when idle.
const ORCHESTRA_ACTIVE_POLL_MS = 2000;
const ORCHESTRA_IDLE_POLL_MS = 5000;

// The longest shell command shown in an activity text (the "Running " prefix is not counted).
const SHELL_ACTIVITY_MAX = 40;

function firstString(...values: unknown[]): string {
  for (const v of values) {
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return "";
}

// Collapses whitespace to single spaces and keeps the first max characters (not UTF-16 units).
function oneLine(text: string, max: number): string {
  return Array.from(text.replace(/\s+/g, " ").trim()).slice(0, max).join("");
}

// "lsp_hover" -> "Lsp Hover"
function titleCase(name: string): string {
  return name.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()).trim();
}

/**
 * The command text a shell step shows as its activity. Leading `cd <path> &&` (or `;`) segments and env assignments
 * are dropped, then the first command line is taken with whitespace collapsed. At most SHELL_ACTIVITY_MAX characters:
 * longer text is cut at a word boundary (the first word is cut only if it alone is too long) and ends with "…".
 * A trailing `&&`, `||`, `;`, `|` or `&` is never left dangling. "" when nothing is left.
 */
export function shellActivityText(command: string): string {
  let text = command.trim();
  for (;;) {
    const next = text
      .replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/, "")
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "")
      .trimStart();
    if (next === text) break;
    text = next;
  }
  const line = (text.split(/\r?\n/)[0] ?? "").replace(/\s+/g, " ").trim();
  if (line === "") return "";
  const trimTail = (s: string): string => s.replace(/(?:\s*(?:&&|\|\||[;|&]))+\s*$/, "").trimEnd();
  if (Array.from(line).length <= SHELL_ACTIVITY_MAX) return trimTail(line);

  const budget = SHELL_ACTIVITY_MAX - 1;
  let out = "";
  for (const word of line.split(" ")) {
    const next = out === "" ? word : `${out} ${word}`;
    if (Array.from(next).length > budget) break;
    out = next;
  }
  if (out === "") out = Array.from(line).slice(0, budget).join("");
  return `${trimTail(out)}…`;
}

/**
 * Activity text for one tool step, from its name and input. The same rules as oconona's `activityFor`, so the main
 * row and the worker rows read alike. Only the input's path, command, pattern, agent, URL or skill name is read.
 */
export function activityForTool(name: string, input: Record<string, unknown>): string {
  const file = firstString(input.filePath, input.file_path, input.path, input.file);
  const base = file ? path.basename(file) : "";
  switch (name) {
    case "read":
      return base ? `Reading ${base}` : "Reading file";
    case "edit":
    case "write":
    case "multiedit":
    case "patch":
    case "apply_patch":
      return base ? `Editing ${base}` : "Editing file";
    case "shell":
    case "bash": {
      const cmd = shellActivityText(firstString(input.command, input.cmd));
      return cmd ? `Running ${cmd}` : "Running command";
    }
    case "grep": {
      const pattern = firstString(input.pattern);
      return pattern ? `Searching ${oneLine(pattern, 60)}` : "Searching";
    }
    case "glob": {
      const pattern = firstString(input.pattern);
      return pattern ? `Finding ${oneLine(pattern, 60)}` : "Finding files";
    }
    case "subagent":
    case "task":
      return `Dispatching ${firstString(input.agent, input.subagent_type) || "subagent"}`;
    case "todowrite":
      return "Updating plan";
    case "question":
      return "Asking";
    case "webfetch": {
      let host = "";
      try {
        host = new URL(firstString(input.url)).host;
      } catch {
        host = "";
      }
      return host ? `Fetching ${host}` : "Fetching page";
    }
    case "skill": {
      const skill = firstString(input.name);
      return skill ? `Using skill ${skill}` : "Using skill";
    }
    default:
      return titleCase(name) || "Working";
  }
}

/**
 * Tracks the active /brain or /duo run of the REPL's session and emits badge state changes.
 *
 * The run state comes from the backend (`Backend.getOrchestraState`): over the API on v2 (the session's
 * `metadata.orchestra`, including the worker list), from oconona's sidecar files on v1 (legacy, same-host only).
 * The badge's rows (the main row and the worker rows) are rebuilt from that state on every poll.
 */
export class OrchestraWatcher extends EventEmitter {
  private backend: Backend;
  private badge: OrchestraBadge = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private lastSessionIDInput: string | null = null;
  private modelFriendlyMap: Map<string, string> = new Map();    // "provider/modelId" → display name (parent row only)
  // Guards against overlapping refreshes (a slow read and the next poll tick).
  private refreshInFlight = false;
  // The session whose run was last seen active. An inactive state for that same session is the end
  // of the run, and emits one "run-ended" event.
  private activeRunSessionID: string | null = null;

  constructor(backend: Backend) {
    super();
    this.backend = backend;
  }

  /**
   * Start tracking: load the model display names once, read the state now, then keep polling (see `schedulePoll`).
   */
  start(): void {
    void this.loadModelFriendlyNames();
    void this.refresh();
    this.schedulePoll();
  }

  /**
   * One poll after the delay for the current state: 2 s while a run is shown (the badge is set), 5 s when idle.
   * Each poll schedules the next one once its refresh has finished, so the delay follows the latest state.
   */
  private schedulePoll(): void {
    if (this.disposed) return;
    const delay = this.badge !== null ? ORCHESTRA_ACTIVE_POLL_MS : ORCHESTRA_IDLE_POLL_MS;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.refresh().finally(() => this.schedulePoll());
    }, delay);
  }

  /**
   * Load model display names from the server's model catalog (`Backend.listProviders`), keyed
   * "providerID/modelID". Used only for the badge's parent label. Errors leave the map empty,
   * and the label then shows the raw model id.
   */
  private async loadModelFriendlyNames(): Promise<void> {
    try {
      const catalog = (await this.backend.listProviders()).data;
      for (const provider of catalog?.all ?? []) {
        for (const [modelKey, model] of Object.entries(provider.models)) {
          if (model.name) this.modelFriendlyMap.set(`${provider.id}/${modelKey}`, model.name);
        }
      }
      // A badge already shown gets its label re-derived on the next refresh.
      void this.refresh();
    } catch {
      // No names: the label falls back to the raw model id.
    }
  }

  /**
   * Format a raw "provider/model" string into the parent label "[provider/display name]".
   */
  private formatModelLabel(raw?: string): string {
    if (!raw) return "";
    const parts = raw.split("/");
    const providerPart = parts[0];
    const friendly = this.modelFriendlyMap.get(raw) ?? parts.slice(1).join("/") ?? raw;
    return `[${providerPart}/${friendly}]`;
  }

  /**
   * Set the REPL's session and re-read the state for it. Non-blocking.
   */
  setOcSessionID(sessionID: string): void {
    if (sessionID === this.lastSessionIDInput) return;
    this.lastSessionIDInput = sessionID;
    void this.refresh();
  }

  /**
   * Re-read the orchestra state from the backend and rebuild the badge (main row and worker rows).
   */
  async refresh(): Promise<void> {
    const sessionID = this.lastSessionIDInput;
    if (sessionID === null || this.refreshInFlight) return;
    this.refreshInFlight = true;
    try {
      let state: OrchestraState | null = null;
      try {
        state = await this.backend.getOrchestraState(sessionID);
      } catch {
        state = null;
      }
      // The operator may have switched sessions during the read; that result is dropped.
      if (sessionID !== this.lastSessionIDInput) return;
      this.trackRunEnd(sessionID, state);
      const badge = state?.active ? await this.toBadge(state) : null;
      if (sessionID !== this.lastSessionIDInput) return;
      this._updateBadge(badge);
    } finally {
      this.refreshInFlight = false;
    }
  }

  /**
   * Emits "run-ended" once when a run seen active in this session reports `active: false` (v2's final
   * write, with `outcome` and the parser warnings produced at cleanup). A run that disappears without a
   * final state, or that was never seen active, emits nothing.
   */
  private trackRunEnd(sessionID: string, state: OrchestraState | null): void {
    if (state?.active) {
      this.activeRunSessionID = sessionID;
      return;
    }
    if (state && this.activeRunSessionID === sessionID) {
      const ended: OrchestraRunEnded = { mode: state.mode, parserWarnings: state.parserWarnings };
      if (state.outcome !== undefined) ended.outcome = state.outcome;
      this.emit("run-ended", ended);
    }
    this.activeRunSessionID = null;
  }

  /**
   * Builds the badge from an active run's state (Stage 15.15, B2). The workers are the running entries of
   * `state.workers`. Each one's context window comes from `getContextWindow` (cached per model, never throws).
   */
  private async toBadge(state: OrchestraState): Promise<NonNullable<OrchestraBadge>> {
    const now = Date.now();
    const parentModelRaw = state.model ? `${state.model.providerID}/${state.model.id}` : undefined;
    const running = (state.workers ?? []).filter((w) => w.state === "running");
    const workers: OrchestraWorkerRow[] = await Promise.all(
      running.map(async (w) => ({
        sessionID: w.sessionID,
        role: w.agent,
        model: w.model,
        ...(w.activity !== undefined ? { activity: w.activity } : {}),
        ...(w.context !== undefined ? { used: w.context.used } : {}),
        ...(w.model ? { limit: await getContextWindow(this.backend, w.model.providerID, w.model.id) } : {}),
        startedAt: w.startedAt,
        tokens: w.tokens.total,
        lastActivityAt: now,
      })),
    );
    const latest = state.latestTool;
    const main: OrchestraMainRow = {
      ...(latest !== undefined ? { activity: activityForTool(latest.name, latest.input) } : {}),
      ...(state.startedAt !== undefined ? { startedAt: state.startedAt } : {}),
      ...(state.tokens !== undefined ? { tokens: state.tokens } : {}),
    };
    return {
      mode: state.mode,
      title: state.title,
      lastActivityAt: now,
      ...(state.model ? { model: state.model } : {}),
      parentModelRaw,
      parentModelLabel: this.formatModelLabel(parentModelRaw),
      main,
      workers,
      parserWarnings: state.parserWarnings,
    };
  }

  /**
   * Notify of a detected subagent dispatch. Inert since Stage 15.15: the badge's worker rows come from
   * `metadata.orchestra.workers` (see `toBadge`), not from these events. The method stays so that existing
   * callers keep compiling. The plain (non-orchestra) rows are fed by the events in app.tsx, not from here.
   */
  notifySubagentStarted(sessionID: string, agent: string, model: string, description?: string): void {
    void sessionID; void agent; void model; void description;
  }

  /** Inert since Stage 15.15 (see `notifySubagentStarted`). */
  notifySubagentEnded(sessionID: string): void {
    void sessionID;
  }

  /** Inert since Stage 15.15 (see `notifySubagentStarted`). */
  notifyAllSubagentsEnded(): void {
    // Worker rows are rebuilt from the run state on each poll; there is nothing to clear here.
  }

  /**
   * Get the current badge state.
   */
  getBadge(): OrchestraBadge {
    return this.badge;
  }

  /**
   * Emit a "changed" event if badge state changed.
   */
  on(event: "changed", callback: (badge: OrchestraBadge) => void): this;
  on(event: "run-ended", callback: (ended: OrchestraRunEnded) => void): this;
  on(event: string, callback: (...args: any[]) => void): this {
    return super.on(event, callback);
  }

  /**
   * Internal: compare two badges ignoring the `lastActivityAt` timestamps (top level and per worker).
   * Returns true if the content (excluding timestamps) is equal.
   */
  private _badgeContentEquals(a: OrchestraBadge, b: OrchestraBadge): boolean {
    if (a === null || b === null) return a === b;
    const strip = (badge: NonNullable<OrchestraBadge>): string =>
      JSON.stringify(badge, (key, value) => (key === "lastActivityAt" ? undefined : value));
    return strip(a) === strip(b);
  }

  /**
   * Internal: update badge and emit if changed.
   */
  private _updateBadge(newBadge: OrchestraBadge): void {
    const changed = !this._badgeContentEquals(this.badge, newBadge);
    if (changed) {
      this.badge = newBadge;
      this.emit("changed", newBadge);
    }
  }

  /**
   * Bump the parent (harness) row's activity timestamp. Direct mutation +
   * emit (bypasses JSON.stringify diff in _updateBadge).
   */
  notifyParentActivity(ts: number): void {
    if (this.badge) {
      this.badge.lastActivityAt = ts;
      this.badge = {...this.badge};
      this.emit("changed", this.badge);
    }
  }

  /** Inert since Stage 15.15 (see `notifySubagentStarted`). */
  notifySubagentActivity(sessionID: string, ts: number): void {
    void sessionID; void ts;
  }

  /**
   * Clean up: stop watching and polling.
   */
  dispose(): void {
    this.disposed = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
