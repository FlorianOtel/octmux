/**
 * Tests for the subagent rows of the status line (src/components/StatusLine.tsx), Stage 15.11.
 *
 * StatusLine has no hooks, so it is called as a function and its element tree is walked for the text it renders.
 */
import { describe, expect, test } from "bun:test";
import { StatusLine, type StatusLineProps } from "./StatusLine.tsx";
import type { OrchestraBadge } from "../orchestra-watch.ts";
import type { PlainSubagentRow } from "../subagent-rows.ts";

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

const badge: OrchestraBadge = {
  mode: "brain",
  title: "run",
  lastActivityAt: NOW,
  parentModelLabel: "[p/m]",
  subagents: [{ sessionID: "ses_b1", agent: "actor", model: "p/m", description: "build", lastActivityAt: NOW }],
};

describe("status line subagent rows (Stage 15.11)", () => {
  test("plain rows are drawn without an orchestra badge, with the same row parts", () => {
    const text = renderedStrings(StatusLine(props({ plainSubagents: [plain("ses_a", "explore")] }))).join("");
    expect(text).toContain("explore");
    expect(text).toContain("[p/m]");
    expect(text).toContain(" scan files");
    expect(text).not.toContain("brain");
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

  test("with an orchestra badge, the badge rows are drawn and the plain rows are not", () => {
    const text = renderedStrings(StatusLine(props({
      orchestraBadge: badge,
      plainSubagents: [plain("ses_a", "explore")],
    }))).join("|");
    expect(text).toContain("brain");
    expect(text).toContain("actor");
    expect(text).toContain(" build");
    expect(text).not.toContain("explore");
  });

  test("the orchestra badge rows are unchanged when no plain rows are passed", () => {
    const withoutPlain = renderedStrings(StatusLine(props({ orchestraBadge: badge }))).join("");
    const withEmptyPlain = renderedStrings(StatusLine(props({ orchestraBadge: badge, plainSubagents: [] }))).join("");
    expect(withoutPlain).toBe(withEmptyPlain);
    expect(withoutPlain).toContain("actor");
  });
});
