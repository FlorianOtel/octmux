/**
 * Tests for the subagent and orchestra rows of the status line (src/components/StatusLine.tsx): the plain rows of
 * Stage 15.11, and the orchestra rows of Stage 15.15 (running subagent workers only, final format).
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

  test("workers render and no main row appears", () => {
    const text = renderedStrings(StatusLine(props({
      orchestraBadge: badge({ workers: [worker("ses_w", "planner"), worker("ses_x", "explore")] }),
    }))).join("|");
    expect(text).toContain("planner ");
    expect(text).toContain("explore ");
    expect(text).not.toContain("main ");
  });

  test("a missing part is left out with its separator, so no dangling separator appears", () => {
    const text = renderedStrings(StatusLine(props({
      orchestraBadge: badge({ workers: [worker("ses_w", "explore", { model: null, activity: undefined, used: undefined, limit: undefined, startedAt: undefined, tokens: undefined })] }),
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

  test("the cap applies to workers only: five are shown, the sixth is hidden, then +1 more", () => {
    const workers = Array.from({ length: 6 }, (_, i) => worker(`ses_${i}`, `role${i}`));
    const text = renderedStrings(StatusLine(props({ orchestraBadge: badge({ workers }) }))).join("");
    for (let i = 0; i <= 4; i++) expect(text).toContain(`role${i} `);
    expect(text).not.toContain("role5");
    expect(text).toContain("+1 more");
  });

});

// ─── Tool calls in flight (Stage 15.15.1) ───
// A running tool emits no frames, so a row with a tool in flight stays active past the 120 s silence window. The spinner
// glyphs are `◐` (frame 0, frozen) and `◓` (frame 1, turning).

describe("status line rows with a tool call in flight (Stage 15.15.1)", () => {
  test("a plain row silent for over 120 s keeps spinning while its tool runs, and shows the elapsed time", () => {
    const stale = plain("ses_a", "explore");
    const text = renderedStrings(StatusLine(props({
      plainSubagents: [{ ...stale, lastActivityAt: Date.now() - 200_000 }],
      toolStartedAt: { ses_a: Date.now() - 192_000 },
      spinnerFrame: 1,
    }))).join("");
    expect(text).toContain("◓ explore");
    expect(text).toContain("· tool 3m 12s");
  });

  test("a plain row silent for over 120 s with no tool running stays frozen, with no elapsed text", () => {
    const stale = plain("ses_a", "explore");
    const text = renderedStrings(StatusLine(props({
      plainSubagents: [{ ...stale, lastActivityAt: Date.now() - 200_000 }],
      toolStartedAt: {},
      spinnerFrame: 1,
    }))).join("");
    expect(text).toContain("◐ explore");
    expect(text).not.toContain("◓");
    expect(text).not.toContain("· tool");
  });

  test("an orchestra worker silent for over 120 s keeps spinning while its tool runs, with its row text unchanged", () => {
    const stale = worker("ses_w", "planner", { lastActivityAt: Date.now() - 200_000 });
    const text = renderedStrings(StatusLine(props({
      orchestraBadge: badge({ workers: [stale] }),
      toolStartedAt: { ses_w: Date.now() - 192_000 },
      spinnerFrame: 1,
    }))).join("");
    expect(text).toContain("◓ planner");
    expect(text).toContain("9m 49s");
    // Orchestra rows never get the plain-row elapsed suffix.
    expect(text).not.toContain("· tool");
  });

  test("an orchestra worker silent for over 120 s with no tool running stays frozen", () => {
    const stale = worker("ses_w", "planner", { lastActivityAt: Date.now() - 200_000 });
    const text = renderedStrings(StatusLine(props({
      orchestraBadge: badge({ workers: [stale] }),
      toolStartedAt: {},
      spinnerFrame: 1,
    }))).join("");
    expect(text).toContain("◐ planner");
    expect(text).not.toContain("◓");
  });

  test("a tool in flight on another child does not wake a stale row", () => {
    const stale = plain("ses_a", "explore");
    const text = renderedStrings(StatusLine(props({
      plainSubagents: [{ ...stale, lastActivityAt: Date.now() - 200_000 }],
      toolStartedAt: { ses_other: Date.now() - 1_000 },
      spinnerFrame: 1,
    }))).join("");
    expect(text).toContain("◐ explore");
    expect(text).not.toContain("· tool");
  });
});
