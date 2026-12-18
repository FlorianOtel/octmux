import { describe, expect, test } from "bun:test";
import { parseSendCommand, resolveSendTarget, SEND_USAGE } from "./send-command.ts";

describe("parseSendCommand (Stage 15.13)", () => {
  test("not a /send command", () => {
    expect(parseSendCommand("hello")).toEqual({ handled: false });
    expect(parseSendCommand("/sessions")).toEqual({ handled: false });
  });
  test("id target and text", () => {
    expect(parseSendCommand("/send ses_abc123 Reply with OK")).toEqual({ handled: true, target: "ses_abc123", text: "Reply with OK", queue: false });
  });
  test("--queue flag", () => {
    expect(parseSendCommand("/send --queue d75a do it later")).toEqual({ handled: true, target: "d75a", text: "do it later", queue: true });
  });
  test("quoted title with spaces", () => {
    expect(parseSendCommand('/send "relay target" hi there')).toEqual({ handled: true, target: "relay target", text: "hi there", queue: false });
  });
  test("missing text or target gives the usage", () => {
    expect(parseSendCommand("/send")).toEqual({ handled: true, error: SEND_USAGE });
    expect(parseSendCommand("/send ses_abc")).toEqual({ handled: true, error: SEND_USAGE });
    expect(parseSendCommand('/send "unterminated hi')).toEqual({ handled: true, error: SEND_USAGE });
  });
  test("multi-line text is kept", () => {
    const r = parseSendCommand("/send ses_x1234567 line one\nline two");
    expect(r).toEqual({ handled: true, target: "ses_x1234567", text: "line one\nline two", queue: false });
  });
});

describe("resolveSendTarget (Stage 15.13)", () => {
  const S = [
    { id: "ses_aaaa1111x", title: "build" },
    { id: "ses_aaaa2222y", title: "Relay target" },
    { id: "ses_bbbb3333z", title: "relay target" },
    { id: "ses_cccc4444w", title: "me" },
  ];
  const ME = "ses_cccc4444w";
  test("exact id", () => {
    expect(resolveSendTarget("ses_aaaa1111x", S, ME)).toEqual({ ok: true, session: S[0]! });
  });
  test("unique id prefix, with or without ses_", () => {
    expect(resolveSendTarget("bbbb", S, ME)).toEqual({ ok: true, session: S[2]! });
    expect(resolveSendTarget("ses_bbbb", S, ME)).toEqual({ ok: true, session: S[2]! });
  });
  test("ambiguous prefix", () => {
    const r = resolveSendTarget("aaaa", S, ME);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain("ambiguous session");
  });
  test("title match is case-insensitive and must be unique", () => {
    expect(resolveSendTarget("BUILD", S, ME)).toEqual({ ok: true, session: S[0]! });
    const r = resolveSendTarget("relay target", S, ME);
    expect(!r.ok && r.error).toContain("ambiguous title");
  });
  test("the current session is never a target", () => {
    expect(resolveSendTarget(ME, S, ME)).toEqual({ ok: false, error: "cannot /send to the current session" });
    expect(resolveSendTarget("me", S, ME).ok).toBe(false);
  });
  test("short prefixes do not match ids", () => {
    expect(resolveSendTarget("bbb", S, ME).ok).toBe(false);
  });
});
