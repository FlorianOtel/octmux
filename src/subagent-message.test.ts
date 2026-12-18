/**
 * Tests for the subagent result and location-switch lines (src/subagent-message.ts), Stage 15.11.
 */
import { describe, expect, test } from "bun:test";
import { firstContentLine, isSubagentSynthetic, locationSwitchedLine, subagentMessageLine } from "./subagent-message.ts";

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
