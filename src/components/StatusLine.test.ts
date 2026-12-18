/**
 * Tests for the subagent and orchestra rows of the status line (src/components/StatusLine.tsx): the plain rows of
 * Stage 15.11, and the orchestra rows of Stage 15.15 (main row plus running workers, final format).
 *
 * StatusLine has no hooks, so it is called as a function and its element tree is walked for the text it renders.
 */
import { describe, expect, test } from "bun:test";
import { StatusLine, type StatusLineProps } from "./StatusLine.tsx";
import type { OrchestraBadge } from "../orchestra-watch.ts";
import type { PlainSubagentRow } from "../subagent-rows.ts";
import { orchestraRowText } from "../utils/formatters.ts";

/** Every string in the element tree, in order. */
function renderedStrings(node: unknown): string[] {
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(renderedStrings);
  if (node !== null && typeof node === "object" && "props" in node) {
    return renderedStrings((node as { props: { children?: unknown } }).props.children);
  }
  return [];
}

const NOW = Date.now();

function props(overrides: Partial<StatusLineProps> = {}): StatusLineProps {
  return {
    modelLabel: "m",
    tokenUsage: null,
    projectName: "p",
    gitBranch: "",
    runningCost: 0,
    spinnerFrame: 0,
    ...overrides,
  };
}

const plain = (sessionID: string, agent: string): PlainSubagentRow => ({
  sessionID, agent, model: "p/m", description: "scan files", lastActivityAt: NOW,
});

describe("status line plain rows (Stage 15.11)", () => {
  test("plain rows are drawn without an orchestra badge, with the same row parts", () => {
    const text = renderedStrings(StatusLine(props({ plainSubagents: [plain("ses_a", "explore")] }))).join("");
    expect(text).toContain("explore");
    expect(text).toContain("[p/m]");
    expect(text).toContain(" scan files");
    expect(text).not.toContain("main");
  });

  test("no rows when there are no plain subagents and no badge", () => {
    const text = renderedStrings(StatusLine(props())).join("");
    expect(text).not.toContain("explore");
    expect(text).not.toContain("more");
  });

  test("plain rows past five show the overflow count", () => {
    const rows = Array.from({ length: 7 }, (_, i) => plain(`ses_${i}`, `agent${i}`));
    const text = renderedStrings(StatusLine(props({ plainSubagents: rows }))).join("");
    expect(text).toContain("agent4");
    expect(text).not.toContain("agent5");
    expect(text).toContain("+2 more");
  });

  test("with an orchestra badge, the plain rows are not drawn", () => {
    const text = renderedStrings(StatusLine(props({
      orchestraBadge: badge({ workers: [] }),
      plainSubagents: [plain("ses_a", "explore")],
    }))).join("|");
    expect(text).not.toContain("explore");
  });
});

// ─── Orchestra rows (Stage 15.15, B3) ───

/** A badge with the given rows. `startedAt` defaults to 9m 49s before the test's own clock. */
function badge(overrides: Partial<NonNullable<OrchestraBadge>> = {}): NonNullable<OrchestraBadge> {
  return {
    mode: "brain",
    title: "run",
    lastActivityAt: NOW,
    model: { providerID: "amazon-bedrock-eu", id: "claude-opus-5-5" },
    main: {},
    workers: [],
    ...overrides,
  };
}

function worker(sessionID: string, role: string, overrides: Partial<NonNullable<OrchestraBadge>["workers"][number]> = {}) {
  return {
    sessionID,
    role,
    model: { providerID: "amazon-bedrock-eu", id: "claude-sonnet-5-5" },
    activity: "Reading oc-db.py script",
    used: 88_000,
    limit: 1_000_000,
    startedAt: Date.now() - 589_500,
    tokens: 206_000,
    lastActivityAt: NOW,
    ...overrides,
  };
}

describe("status line orchestra rows (Stage 15.15, final format)", () => {
  test("a worker row renders exactly the operator's example, with spinner, padded role and detail", () => {
    const text = renderedStrings(StatusLine(props({ orchestraBadge: badge({ workers: [worker("ses_w", "planner")] }) }))).join("");
    const expected = "◐ planner          amazon-bedrock-eu/Sonnet 5.5 · Reading oc-db.py script · ctx 88K/1M (9%) · 9m 49s · 206.0k tok";
    expect(text).toContain(expected);
  });

  test("the plain-text row helper produces the same row as the status line", () => {
    const detail = "amazon-bedrock-eu/Sonnet 5.5 · Reading oc-db.py script · ctx 88K/1M (9%) · 9m 49s · 206.0k tok";
    expect(orchestraRowText("◐", "planner", detail)).toBe(
      "◐ planner          amazon-bedrock-eu/Sonnet 5.5 · Reading oc-db.py script · ctx 88K/1M (9%) · 9m 49s · 206.0k tok",
    );
  });

  test("the main row comes first, with role main, the harness model and its context from the token usage", () => {
    const text = renderedStrings(StatusLine(props({
      tokenUsage: { used: 130_700, contextWindow: 1_000_000 },
      orchestraBadge: badge({
        main: { activity: "Dispatching planner", startedAt: Date.now() - 600_000, tokens: 1_800_000 },
        workers: [worker("ses_w", "planner")],
      }),
    }))).join("");
    const mainAt = text.indexOf("main ");
    const workerAt = text.indexOf("planner ");
    expect(mainAt).toBeGreaterThan(-1);
    expect(workerAt).toBeGreaterThan(mainAt);
    expect(text).toContain("◐ main             amazon-bedrock-eu/Opus 5.5 · Dispatching planner · ctx 130.7K/1M (13%) · 10m 00s · 1.8m tok");
  });

  test("a missing part is left out with its separator, so no dangling separator appears", () => {
    const text = renderedStrings(StatusLine(props({
      orchestraBadge: badge({ model: undefined, main: {}, workers: [worker("ses_w", "explore", { model: null, activity: undefined, used: undefined, limit: undefined, startedAt: undefined, tokens: undefined })] }),
    }))).join("");
    expect(text).toContain("◐ explore          Working…");
    const rowStart = text.indexOf("◐ explore");
    const row = text.slice(rowStart);
    expect(row.startsWith("◐ explore          Working…")).toBe(true);
    expect(row).not.toMatch(/ · {2}|· $|· ·/);
  });

  test("the cost is never shown on an orchestra row", () => {
    const text = renderedStrings(StatusLine(props({
      runningCost: 8.19,
      orchestraBadge: badge({ workers: [worker("ses_w", "planner")] }),
    }))).join("");
    const rowStart = text.indexOf("◐ planner");
    expect(text.slice(rowStart)).not.toContain("$");
  });

  test("the rows are capped at five, the main row included, then +N more", () => {
    const workers = Array.from({ length: 6 }, (_, i) => worker(`ses_${i}`, `role${i}`));
    const text = renderedStrings(StatusLine(props({ orchestraBadge: badge({ workers }) }))).join("");
    expect(text).toContain("role3");
    expect(text).not.toContain("role4");
    expect(text).toContain("+2 more");
  });

  test("a badge with no workers shows the main row alone, with no overflow", () => {
    const text = renderedStrings(StatusLine(props({ orchestraBadge: badge() }))).join("");
    expect(text).toContain("main ");
    expect(text).not.toContain("more");
  });
});
