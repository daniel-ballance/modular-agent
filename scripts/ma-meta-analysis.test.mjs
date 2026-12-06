import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  analyzeSession,
  discoverSessions,
  overlapDurationMs,
  parseJsonlSkippingPartial,
  summarizeSessions,
  unionDurationMs,
} from "./ma-meta-analysis.mjs";

test("interval union and overlap avoid double-counting nested or parallel calls", () => {
  assert.equal(unionDurationMs([[100, 300], [150, 250], [280, 400], [500, 600]]), 400);
  assert.equal(overlapDurationMs([[0, 100], [200, 300]], [[50, 250]]), 100);
});

test("JSONL parser skips a partial trailing line without failing", () => {
  const { entries, skippedTrailingPartial } = parseJsonlSkippingPartial('{"id":1}\n{"id":2}\n{"id":3, "cut');
  assert.equal(entries.length, 2);
  assert.equal(skippedTrailingPartial, true);
});

test("analyzeSession computes disjoint usage, cache hit rate, codemode descendants, and span unions", () => {
  const session = {
    id: "sess-1",
    language: "typescript",
    entries: [
      { type: "modelResponse", turnId: "t1", stepId: "s1", provider: "anthropic", data: { usage: { input: 100, cacheRead: 300, cacheWrite: 100, output: 50 } } },
      // Duplicate replay of same metered identity must not be double-counted
      { type: "modelResponse", turnId: "t1", stepId: "s1", provider: "anthropic", data: { usage: { input: 100, cacheRead: 300, cacheWrite: 100, output: 50 } } },
      { type: "summary", turnId: "t1" },
      { type: "auxiliaryAttempt", id: "aux1", provider: "anthropic", data: { auxiliary: true, usage: { input: 20, cacheRead: 0, cacheWrite: 0, output: 10 } } },
      { type: "toolStart", turnId: "t1", data: { toolName: "codemode", toolCallId: "cm-1" } },
      { type: "toolStart", turnId: "t1", data: { toolName: "read", toolCallId: "c-1", parentCallId: "cm-1" } },
      { type: "toolResult", turnId: "t1", data: { toolName: "codemode", toolCallId: "cm-1", status: "ok", truncated: true } },
      { type: "toolStart", turnId: "t1", data: { toolName: "codemode", toolCallId: "cm-2" } },
      { type: "toolResult", turnId: "t1", data: { toolName: "codemode", toolCallId: "cm-2", status: "refused" } },
      { type: "turnEnded", turnId: "t1", data: { outcome: "completed" } },
    ],
  };
  const spans = [
    { name: "invoke_agent", start_time: "2026-12-01T00:00:00.000Z", end_time: "2026-12-01T00:00:05.000Z", attributes: { "gen_ai.conversation.id": "sess-1", "modular_agent.turn.id": "t1", "modular_agent.provider.id": "anthropic" } },
    { name: "chat", start_time: "2026-12-01T00:00:00.000Z", end_time: "2026-12-01T00:00:02.000Z", attributes: { "gen_ai.conversation.id": "sess-1", "modular_agent.turn.id": "t1", "gen_ai.usage.input_tokens": 500, "modular_agent.usage.input": 100, "modular_agent.usage.cache_read": 300, "modular_agent.usage.cache_write": 100 } },
    { name: "execute_tool", start_time: "2026-12-01T00:00:01.500Z", end_time: "2026-12-01T00:00:04.000Z", attributes: { "gen_ai.conversation.id": "sess-1", "modular_agent.turn.id": "t1" } },
  ];

  const result = analyzeSession(session, spans);
  assert.equal(result.turns, 1);
  assert.equal(result.incompleteTurns, 0);
  assert.equal(result.compactions, 1);
  assert.equal(result.auxiliaryAttempts, 1);
  assert.equal(result.usage.input, 120);
  assert.equal(result.usage.cacheRead, 300);
  assert.equal(result.usage.cacheWrite, 100);
  assert.equal(result.usage.output, 60);
  assert.ok(Math.abs(result.usage.cacheHitRate - 300 / 520) < 1e-9);
  assert.equal(result.codemode.scripts, 2);
  assert.equal(result.codemode.zeroCallScripts, 1);
  assert.equal(result.codemode.nestedCalls, 1);
  assert.equal(result.codemode.refused, 1);
  assert.equal(result.truncationHits, 1);
  assert.equal(result.timingMs.turnWall, 5000);
  assert.equal(result.timingMs.model, 2000);
  assert.equal(result.timingMs.tool, 2500);
  assert.equal(result.timingMs.modelToolOverlap, 500);
  assert.equal(result.spanUsageMismatches.length, 0);
});

test("discoverSessions ignores auth.json and aggregates Rust and TypeScript histories read-only", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ma-meta-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "rust/sessions"), { recursive: true });
  mkdirSync(join(dir, "typescript/history/proj-a"), { recursive: true });
  writeFileSync(join(dir, "rust/sessions/auth.json"), '{"secret":"never-read"}');
  writeFileSync(join(dir, "rust/sessions/r1.json"), JSON.stringify({ id: "r1", entries: [{ type: "turnEnded", turnId: "t1", provider: "openai" }] }));
  writeFileSync(join(dir, "typescript/history/proj-a/t1.jsonl"), '{"type":"turnEnded","turnId":"t2","provider":"anthropic"}\n{"partial');

  const sessions = discoverSessions({ stateDir: dir });
  assert.equal(sessions.length, 2);
  const summary = summarizeSessions(sessions.map((s) => analyzeSession(s, [])));
  assert.equal(summary.sampleSize, 2);
  assert.equal(summary.missingTraceCoverage, 2);
  assert.equal(summary.byProvider.openai.turns, 1);
  assert.equal(summary.byProvider.anthropic.turns, 1);
});
