/**
 * Tests for the subagent result and location-switch lines (src/subagent-message.ts), Stage 15.11.
 */
import { describe, expect, test } from "bun:test";
import { firstContentLine, isSubagentSynthetic, locationSwitchedLine, parseBackgroundResult, subagentMessageLine } from "./subagent-message.ts";

describe("subagent result line (Stage 15.11)", () => {
  test("isSubagentSynthetic reads metadata.source only", () => {
    expect(isSubagentSynthetic({ source: "subagent" })).toBe(true);
    expect(isSubagentSynthetic({ source: "shell" })).toBe(false);
    expect(isSubagentSynthetic(undefined)).toBe(false);
  });

  test("firstContentLine skips the <subagent> wrapper and blank lines, and cuts at 120 characters", () => {
    expect(firstContentLine("<subagent sessionID=\"ses_1\" state=\"completed\">\n\n  pong  \n</subagent>")).toBe("pong");
    expect(firstContentLine("")).toBe("");
    const long = "x".repeat(200);
    expect(firstContentLine(long)).toBe("x".repeat(120) + "…");
  });

  test("subagentMessageLine: agent, short child id, state and the first line", () => {
    const line = subagentMessageLine(
      { source: "subagent", agent: "actor", sessionID: "ses_child_013ffeRU5SRXXCTakYE0", state: "completed" },
      "<subagent>\nreport done\n</subagent>",
    );
    expect(line).toBe("▷ subagent actor ses_child_01… completed: report done");
  });

  test("subagentMessageLine leaves out the parts the metadata does not carry", () => {
    expect(subagentMessageLine({ source: "subagent", status: "failed" }, "")).toBe("▷ subagent failed");
    expect(subagentMessageLine({ source: "subagent" }, "hi")).toBe("▷ subagent: hi");
  });
});

describe("location switch line (Stage 15.11)", () => {
  test("names the new directory, and the previous one when known", () => {
    expect(locationSwitchedLine("/a")).toBe("▷ location switched to /a");
    expect(locationSwitchedLine("/b", "/a")).toBe("▷ location switched: /a → /b");
    expect(locationSwitchedLine(undefined)).toBe("▷ location switched to (unknown)");
  });
});

describe("background result line (Stage 15.12)", () => {
  const META = { source: "subagent", agent: "General", state: "completed" };
  const wrap = (body: string, attrs = "kind=\"subagent\" sessionID=\"ses_child\" state=\"completed\" description=\"Reply CAP-OK\"") =>
    `<background-result ${attrs}>\n${body}\n</background-result>`;

  test("parseBackgroundResult reads the description, the state and the body between the tags", () => {
    expect(parseBackgroundResult(wrap("CAP-OK"))).toEqual({
      description: "Reply CAP-OK",
      state: "completed",
      body: "\nCAP-OK\n",
    });
    expect(parseBackgroundResult("plain text")).toBeUndefined();
  });

  test("the line names the agent, the state, the description and the first content line", () => {
    expect(subagentMessageLine(META, wrap("\n  CAP-OK\nsecond line"))).toBe("▷ subagent General completed — Reply CAP-OK: CAP-OK");
  });

  test("the description and the first line are left out when empty or absent", () => {
    expect(subagentMessageLine(META, wrap("", "state=\"completed\""))).toBe("▷ subagent General completed");
    expect(subagentMessageLine(META, wrap("done", "state=\"completed\""))).toBe("▷ subagent General completed: done");
  });

  test("the state falls back to the wrapper when the metadata has none", () => {
    expect(subagentMessageLine({ source: "subagent", agent: "General" }, wrap("ok"))).toBe(
      "▷ subagent General completed — Reply CAP-OK: ok",
    );
  });

  test("a long line is cut at 120 characters, with an ellipsis", () => {
    const line = subagentMessageLine(META, wrap("x".repeat(200), "state=\"completed\" description=\"Reply\""));
    expect(line.endsWith("…")).toBe(true);
    expect(line.length).toBe(121);
  });
});
