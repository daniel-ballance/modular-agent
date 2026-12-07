#!/usr/bin/env node
// Read-only audit of local `ma` session histories (Rust JSON and TypeScript JSONL)
// and optional local Phoenix spans. Never reads auth.json or emits raw content.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

export function unionDurationMs(intervals) {
  const valid = intervals
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (!valid.length) return 0;
  let total = 0;
  let [curS, curE] = valid[0];
  for (let i = 1; i < valid.length; i++) {
    const [s, e] = valid[i];
    if (s <= curE) curE = Math.max(curE, e);
    else { total += curE - curS; curS = s; curE = e; }
  }
  return total + (curE - curS);
}

export function overlapDurationMs(aIntervals, bIntervals) {
  const merge = (list) => {
    const valid = list.filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s).sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const [s, e] of valid) {
      if (!out.length || s > out[out.length - 1][1]) out.push([s, e]);
      else out[out.length - 1][1] = Math.max(out[out.length - 1][1], e);
    }
    return out;
  };
  const a = merge(aIntervals);
  const b = merge(bIntervals);
  let i = 0, j = 0, overlap = 0;
  while (i < a.length && j < b.length) {
    const s = Math.max(a[i][0], b[j][0]);
    const e = Math.min(a[i][1], b[j][1]);
    if (e > s) overlap += e - s;
    if (a[i][1] < b[j][1]) i++;
    else j++;
  }
  return overlap;
}

export function parseJsonlSkippingPartial(text) {
  const lines = text.split(/\r?\n/);
  const entries = [];
  let skippedTrailingPartial = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    try {
      entries.push(JSON.parse(raw));
    } catch {
      if (i === lines.length - 1 || lines.slice(i + 1).every((l) => !l.trim())) {
        skippedTrailingPartial = true;
      }
    }
  }
  return { entries, skippedTrailingPartial };
}

function toMs(ts) {
  if (typeof ts === "number" && Number.isFinite(ts)) return ts > 1e12 ? ts : ts * 1000;
  if (typeof ts === "string") {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function numericUsage(u) {
  if (!u || typeof u !== "object") return undefined;
  const input = Number(u.input ?? u.inputTokens ?? 0);
  const cacheRead = Number(u.cacheRead ?? u.cacheReadTokens ?? 0);
  const cacheWrite = Number(u.cacheWrite ?? u.cacheWriteTokens ?? 0);
  const output = Number(u.output ?? u.outputTokens ?? 0);
  if ([input, cacheRead, cacheWrite, output].every((n) => n === 0) && u.input === undefined && u.output === undefined) return undefined;
  return { input, cacheRead, cacheWrite, output };
}

function emptyProviderStats() {
  return {
    sessions: 0, turns: 0, incompleteTurns: 0, steps: 0, auxiliaryAttempts: 0, compactions: 0,
    usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, meteredIdentities: 0, unreported: 0 },
    cacheHitRate: null,
    codemode: { scripts: 0, zeroCallScripts: 0, nestedCalls: 0, failed: 0, refused: 0, cancelled: 0 },
    truncationHits: 0,
    timingMs: { turnWall: 0, model: 0, tool: 0, modelToolOverlap: 0, checkWait: 0, slotWait: 0, estimatedFromHistory: false },
  };
}

function addUsage(dst, u) {
  dst.input += u.input;
  dst.cacheRead += u.cacheRead;
  dst.cacheWrite += u.cacheWrite;
  dst.output += u.output;
}

function computeCacheHitRate(u) {
  const denom = u.input + u.cacheRead + u.cacheWrite;
  return denom > 0 ? u.cacheRead / denom : null;
}

function isCheckCommand(str) {
  return typeof str === "string" && /\b(?:scripts\/check\.sh|scripts\/stress\.sh|cargo\s+test|npm\s+test|node\s+--test)\b/.test(str);
}

export function analyzeSession(session, spans = []) {
  const entries = Array.isArray(session.entries) ? session.entries : [];
  const turns = new Map();
  const seenMetered = new Set();
  const codemodeScripts = new Map();
  const nestedByParent = new Map();
  const providerCounts = new Map();
  let compactions = 0;
  let auxiliaryAttempts = 0;
  let truncationHits = 0;
  const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, meteredIdentities: 0, unreported: 0 };
  const usageByProvider = new Map();
  const checkIntervals = [];
  const slotWaitIntervals = [];
  const toolStartTimes = new Map();

  const bumpProvider = (p) => {
    const key = p || "unknown";
    providerCounts.set(key, (providerCounts.get(key) ?? 0) + 1);
    return key;
  };

  for (let idx = 0; idx < entries.length; idx++) {
    const e = entries[idx];
    if (!e || typeof e !== "object") continue;
    const type = String(e.type ?? e.kind ?? "");
    const data = e.data && typeof e.data === "object" ? e.data : e;
    const turnId = data.turnId ?? e.turnId;
    const stepId = data.stepId ?? e.stepId;
    const provider = data.provider ?? data.providerId ?? e.provider;
    const ts = toMs(e.timestamp ?? e.time ?? data.timestamp);

    if (turnId) {
      let t = turns.get(turnId);
      if (!t) { t = { steps: new Set(), ended: false, startMs: ts, endMs: ts, provider: undefined }; turns.set(turnId, t); }
      if (stepId) t.steps.add(stepId);
      if (provider) t.provider = provider;
      if (ts !== undefined) {
        t.startMs = t.startMs === undefined ? ts : Math.min(t.startMs, ts);
        t.endMs = t.endMs === undefined ? ts : Math.max(t.endMs, ts);
      }
      if (/turn(?:Ended|Completed|Finished|Settled|Result)/i.test(type) || data.outcome) t.ended = true;
    }

    if (/summary|compaction/i.test(type)) compactions++;
    const isAuxiliary = Boolean(data.auxiliary || /auxiliary/i.test(type));
    if (isAuxiliary) auxiliaryAttempts++;

    const isCopiedOrReplay = Boolean(e.copied || e.replay || data.copied || data.replay || /turnTotal/i.test(type));
    const meteredId = data.meteredId ?? data.attemptId ?? (stepId ? `${turnId ?? ""}:${stepId}` : isAuxiliary ? `aux:${e.id ?? idx}` : undefined);
    const u = numericUsage(data.usage ?? e.usage);
    if (!isCopiedOrReplay && meteredId) {
      if (u) {
        if (!seenMetered.has(meteredId)) {
          seenMetered.add(meteredId);
          addUsage(usage, u);
          usage.meteredIdentities++;
          const pKey = bumpProvider(provider ?? turns.get(turnId)?.provider);
          let pu = usageByProvider.get(pKey);
          if (!pu) { pu = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }; usageByProvider.set(pKey, pu); }
          addUsage(pu, u);
        }
      } else if (/model|assistant|auxiliary/i.test(type)) {
        usage.unreported++;
      }
    } else if (provider) {
      bumpProvider(provider);
    }

    const toolName = data.toolName ?? data.tool ?? data.name;
    const callId = data.toolCallId ?? data.callId ?? e.callId;
    const parentCallId = data.parentCallId ?? data.parentToolCallId;
    if (parentCallId && callId && /toolStart|toolCall/i.test(type)) {
      let children = nestedByParent.get(parentCallId);
      if (!children) { children = new Set(); nestedByParent.set(parentCallId, children); }
      children.add(callId);
    }
    if (toolName === "codemode" && callId) {
      let rec = codemodeScripts.get(callId);
      if (!rec) { rec = { status: "started" }; codemodeScripts.set(callId, rec); }
      if (/toolResult|toolSettled|toolEnd/i.test(type) || data.status) {
        rec.status = String(data.status ?? "ok").toLowerCase();
      }
    }
    if (callId && /toolStart|toolCall/i.test(type) && ts !== undefined) {
      toolStartTimes.set(callId, { ts, isCheck: isCheckCommand(data.command ?? data.cmd ?? data.input?.command) });
    }
    if (callId && (/toolResult|toolSettled|toolEnd/i.test(type) || data.truncated !== undefined)) {
      if (data.truncated === true) truncationHits++;
      if (typeof data.notice === "string" && /truncat|cut/i.test(data.notice)) truncationHits++;
      if (typeof data.outputCut === "boolean" && data.outputCut) truncationHits++;
      const started = toolStartTimes.get(callId);
      if (started?.isCheck && ts !== undefined && ts > started.ts) checkIntervals.push([started.ts, ts]);
    }
  }

  let codemodeZero = 0, codemodeNested = 0, codemodeFailed = 0, codemodeRefused = 0, codemodeCancelled = 0;
  for (const [callId, rec] of codemodeScripts) {
    const n = nestedByParent.get(callId)?.size ?? 0;
    codemodeNested += n;
    if (n === 0) codemodeZero++;
    if (rec.status === "refused") codemodeRefused++;
    else if (rec.status === "cancelled" || rec.status === "canceled") codemodeCancelled++;
    else if (rec.status === "failed" || rec.status === "error") codemodeFailed++;
  }

  const matchedSpans = spans.filter((sp) => (sp.attributes?.["gen_ai.conversation.id"] ?? sp["gen_ai.conversation.id"]) === session.id);
  const turnIntervalsByTurn = new Map();
  const modelIntervalsByTurn = new Map();
  const toolIntervalsByTurn = new Map();
  const spanMismatches = [];

  for (const sp of matchedSpans) {
    const attrs = sp.attributes ?? {};
    const name = String(sp.name ?? attrs["gen_ai.operation.name"] ?? "");
    const tId = String(attrs["modular_agent.turn.id"] ?? "_default");
    const sMs = toMs(sp.start_time ?? sp.startTime);
    const eMs = toMs(sp.end_time ?? sp.endTime);
    if (attrs["modular_agent.provider.id"]) bumpProvider(attrs["modular_agent.provider.id"]);
    if (sMs !== undefined && eMs !== undefined && eMs > sMs) {
      const bucket = /invoke_agent/i.test(name) ? turnIntervalsByTurn
        : /execute_tool/i.test(name) ? toolIntervalsByTurn
        : /chat|model/i.test(name) ? modelIntervalsByTurn : undefined;
      if (bucket) {
        let list = bucket.get(tId);
        if (!list) { list = []; bucket.set(tId, list); }
        list.push([sMs, eMs]);
      }
      if (attrs["modular_agent.check_slot_wait_ms"] > 0) {
        slotWaitIntervals.push([sMs, sMs + Number(attrs["modular_agent.check_slot_wait_ms"])]);
      }
    }
    const spanInput = attrs["gen_ai.usage.input_tokens"];
    if (typeof spanInput === "number" && attrs["modular_agent.usage.input"] !== undefined) {
      const expected = Number(attrs["modular_agent.usage.input"] ?? 0)
        + Number(attrs["modular_agent.usage.cache_read"] ?? 0)
        + Number(attrs["modular_agent.usage.cache_write"] ?? 0);
      if (spanInput !== expected) {
        spanMismatches.push({ spanId: sp.context?.span_id ?? sp.id ?? "unknown", spanInput, expected });
      }
    }
  }

  let turnWall = 0, model = 0, tool = 0, modelToolOverlap = 0;
  const hasSpans = matchedSpans.length > 0;
  if (hasSpans) {
    const allTurnKeys = new Set([...turnIntervalsByTurn.keys(), ...modelIntervalsByTurn.keys(), ...toolIntervalsByTurn.keys()]);
    for (const k of allTurnKeys) {
      const ti = turnIntervalsByTurn.get(k) ?? [];
      const mi = modelIntervalsByTurn.get(k) ?? [];
      const oi = toolIntervalsByTurn.get(k) ?? [];
      turnWall += unionDurationMs(ti);
      model += unionDurationMs(mi);
      tool += unionDurationMs(oi);
      modelToolOverlap += overlapDurationMs(mi, oi);
    }
  } else {
    for (const t of turns.values()) {
      if (t.startMs !== undefined && t.endMs !== undefined && t.endMs > t.startMs) turnWall += t.endMs - t.startMs;
    }
  }

  const totalSteps = [...turns.values()].reduce((acc, t) => acc + t.steps.size, 0);
  const incompleteTurns = [...turns.values()].filter((t) => !t.ended).length;
  const primaryProvider = [...providerCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "unknown";

  return {
    id: session.id,
    language: session.language,
    provider: primaryProvider,
    skippedTrailingPartial: Boolean(session.skippedTrailingPartial),
    traceCoverage: hasSpans ? "spans" : "missing",
    turns: turns.size,
    incompleteTurns,
    steps: totalSteps,
    stepsPerTurn: turns.size ? Number((totalSteps / turns.size).toFixed(2)) : 0,
    compactions,
    auxiliaryAttempts,
    usage: { ...usage, cacheHitRate: computeCacheHitRate(usage) },
    usageByProvider: Object.fromEntries(usageByProvider),
    spanUsageMismatches: spanMismatches,
    codemode: {
      scripts: codemodeScripts.size,
      zeroCallScripts: codemodeZero,
      nestedCalls: codemodeNested,
      failed: codemodeFailed,
      refused: codemodeRefused,
      cancelled: codemodeCancelled,
    },
    truncationHits,
    timingMs: {
      turnWall, model, tool, modelToolOverlap,
      checkWait: unionDurationMs(checkIntervals),
      slotWait: unionDurationMs(slotWaitIntervals),
      estimatedFromHistory: !hasSpans,
    },
  };
}

export function discoverSessions({ stateDir, rustDir, tsDir, sinceMs, untilMs }) {
  const base = stateDir ?? join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "modular-agent");
  const rDir = rustDir ?? join(base, "rust/sessions");
  const tDir = tsDir ?? join(base, "typescript/history");
  const sessions = [];

  const inWindow = (filePath) => {
    const mtime = statSync(filePath).mtimeMs;
    if (sinceMs !== undefined && mtime < sinceMs) return false;
    if (untilMs !== undefined && mtime > untilMs) return false;
    return true;
  };

  if (existsSync(rDir)) {
    for (const name of readdirSync(rDir)) {
      if (!name.endsWith(".json") || name === "auth.json") continue;
      const full = join(rDir, name);
      if (!statSync(full).isFile() || !inWindow(full)) continue;
      try {
        const doc = JSON.parse(readFileSync(full, "utf8"));
        const entries = Array.isArray(doc) ? doc : Array.isArray(doc?.entries) ? doc.entries : [];
        sessions.push({ id: doc?.id ?? basename(name, ".json"), language: "rust", entries });
      } catch {
        // Skip unreadable/partial file without modifying history
      }
    }
  }

  if (existsSync(tDir)) {
    for (const folder of readdirSync(tDir)) {
      const folderPath = join(tDir, folder);
      if (!statSync(folderPath).isDirectory()) continue;
      for (const name of readdirSync(folderPath)) {
        if (!name.endsWith(".jsonl") || name === "auth.json") continue;
        const full = join(folderPath, name);
        if (!statSync(full).isFile() || !inWindow(full)) continue;
        const { entries, skippedTrailingPartial } = parseJsonlSkippingPartial(readFileSync(full, "utf8"));
        sessions.push({ id: basename(name, ".jsonl"), language: "typescript", entries, skippedTrailingPartial });
      }
    }
  }
  return sessions;
}

export async function fetchPhoenixSpans(phoenixUrl, { sinceMs, untilMs } = {}) {
  const spans = [];
  let cursor = undefined;
  for (let page = 0; page < 100; page++) {
    const url = new URL("/v1/projects/default/spans", phoenixUrl);
    if (cursor) url.searchParams.set("cursor", cursor);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Phoenix HTTP ${res.status}`);
    const body = await res.json();
    const items = Array.isArray(body?.data) ? body.data : Array.isArray(body?.spans) ? body.spans : [];
    for (const sp of items) {
      const t = toMs(sp.start_time ?? sp.startTime);
      if (sinceMs !== undefined && t !== undefined && t < sinceMs) continue;
      if (untilMs !== undefined && t !== undefined && t > untilMs) continue;
      spans.push(sp);
    }
    cursor = body?.next_cursor ?? body?.nextCursor;
    if (!cursor || !items.length) break;
  }
  return spans;
}

export function summarizeSessions(analyzed) {
  const byProvider = new Map();
  let missingTraceCoverage = 0;
  for (const s of analyzed) {
    if (s.traceCoverage === "missing") missingTraceCoverage++;
    let agg = byProvider.get(s.provider);
    if (!agg) { agg = emptyProviderStats(); byProvider.set(s.provider, agg); }
    agg.sessions++;
    agg.turns += s.turns;
    agg.incompleteTurns += s.incompleteTurns;
    agg.steps += s.steps;
    agg.auxiliaryAttempts += s.auxiliaryAttempts;
    agg.compactions += s.compactions;
    addUsage(agg.usage, s.usage);
    agg.usage.meteredIdentities += s.usage.meteredIdentities;
    agg.usage.unreported += s.usage.unreported;
    agg.codemode.scripts += s.codemode.scripts;
    agg.codemode.zeroCallScripts += s.codemode.zeroCallScripts;
    agg.codemode.nestedCalls += s.codemode.nestedCalls;
    agg.codemode.failed += s.codemode.failed;
    agg.codemode.refused += s.codemode.refused;
    agg.codemode.cancelled += s.codemode.cancelled;
    agg.truncationHits += s.truncationHits;
    agg.timingMs.turnWall += s.timingMs.turnWall;
    agg.timingMs.model += s.timingMs.model;
    agg.timingMs.tool += s.timingMs.tool;
    agg.timingMs.modelToolOverlap += s.timingMs.modelToolOverlap;
    agg.timingMs.checkWait += s.timingMs.checkWait;
    agg.timingMs.slotWait += s.timingMs.slotWait;
    if (s.timingMs.estimatedFromHistory) agg.timingMs.estimatedFromHistory = true;
  }
  for (const agg of byProvider.values()) agg.cacheHitRate = computeCacheHitRate(agg.usage);
  return {
    sampleSize: analyzed.length,
    missingTraceCoverage,
    byProvider: Object.fromEntries(byProvider),
    sessions: analyzed,
  };
}

async function main() {
  const args = process.argv.slice(2);
  let stateDir, rustDir, tsDir, sinceMs, untilMs, phoenixUrl = "http://127.0.0.1:6006", usePhoenix = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") {
      console.log("Usage: node scripts/ma-meta-analysis.mjs [--state-dir DIR] [--rust-dir DIR] [--ts-dir DIR] [--since ISO] [--until ISO] [--phoenix-url URL | --no-phoenix]");
      return;
    } else if (a === "--state-dir") stateDir = args[++i];
    else if (a === "--rust-dir") rustDir = args[++i];
    else if (a === "--ts-dir") tsDir = args[++i];
    else if (a === "--since") sinceMs = toMs(args[++i]);
    else if (a === "--until") untilMs = toMs(args[++i]);
    else if (a === "--phoenix-url") phoenixUrl = args[++i];
    else if (a === "--no-phoenix") usePhoenix = false;
    else { console.error(`Unknown argument: ${a}`); process.exit(2); }
  }
  const sessions = discoverSessions({ stateDir, rustDir, tsDir, sinceMs, untilMs });
  let spans = [];
  let phoenixError = null;
  if (usePhoenix) {
    try { spans = await fetchPhoenixSpans(phoenixUrl, { sinceMs, untilMs }); }
    catch (err) { phoenixError = err.message; }
  }
  const report = summarizeSessions(sessions.map((s) => analyzeSession(s, spans)));
  if (phoenixError) report.phoenixWarning = phoenixError;
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
