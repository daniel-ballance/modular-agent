#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const limit = 1000;
const baselineFile = "scripts/maintainability-baseline.json";
const sources = ["*.rs", "*.ts", "*.tsx", "*.go", "*.py", "*.mjs", "*.js"];
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function sourceFiles() {
  const files = git("ls-files", "-z", "--", ...sources).split("\0").filter(Boolean);
  const out = new Map();
  for (const file of files) {
    if (file.startsWith("typescript/packages/ma/vendor/") || file.split("/").includes("node_modules")) continue;
    if (file.endsWith(".pb.go") || file.endsWith(".d.ts")) continue;
    try {
      const text = readFileSync(join(root, file), "utf8");
      const lines = (text.match(/\n/g)?.length ?? 0) + Number(text.length > 0 && !text.endsWith("\n"));
      out.set(file, { lines, text });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return out;
}

function sourceSizes(files = sourceFiles()) {
  const sizes = new Map();
  for (const [file, { lines }] of files) sizes.set(file, lines);
  return sizes;
}

const todoMarker = /\b(?:TODO|FIXME)\b/;

// Extract comment slices with their 1-based line numbers, skipping string literals.
function findTodoComments(file, text) {
  const hits = [];
  const python = file.endsWith(".py");
  let line = 1;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\n") { line++; i++; continue; }
    if (python && ch === "#") {
      const end = text.indexOf("\n", i);
      const slice = end === -1 ? text.slice(i) : text.slice(i, end);
      if (todoMarker.test(slice)) hits.push(line);
      i = end === -1 ? text.length : end;
      continue;
    }
    if (!python && ch === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      const slice = end === -1 ? text.slice(i) : text.slice(i, end);
      if (todoMarker.test(slice)) hits.push(line);
      i = end === -1 ? text.length : end;
      continue;
    }
    if (!python && ch === "/" && text[i + 1] === "*") {
      let j = i + 2;
      let commentLine = line;
      while (j < text.length && !(text[j] === "*" && text[j + 1] === "/")) {
        if (text[j] === "\n") commentLine++;
        j++;
      }
      const slice = text.slice(i, j + 2);
      const sliceLines = slice.split("\n");
      for (let k = 0; k < sliceLines.length; k++) {
        if (todoMarker.test(sliceLines[k])) hits.push(line + k);
      }
      line = commentLine;
      i = Math.min(j + 2, text.length);
      continue;
    }
    if (ch === '"' || ch === "'" || (!python && ch === "`")) {
      const quote = ch;
      if (python && text.slice(i, i + 3) === quote.repeat(3)) {
        i += 3;
        while (i < text.length && text.slice(i, i + 3) !== quote.repeat(3)) {
          if (text[i] === "\\") i += 2;
          else { if (text[i] === "\n") line++; i++; }
        }
        i = Math.min(i + 3, text.length);
        continue;
      }
      // Rust lifetimes / char literals like `'a` or `'static`: only treat `'` as string in Rust if closed on same line with escape or single char.
      if (quote === "'" && file.endsWith(".rs")) {
        if (text[i + 1] === "\\" && text[i + 3] === "'") { i += 4; continue; }
        if (text[i + 1] !== "'" && text[i + 2] === "'") { i += 3; continue; }
        i++;
        continue;
      }
      i++;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === "\\") { if (text[i + 1] === "\n") line++; i += 2; continue; }
        if (text[i] === "\n") {
          line++;
          if (quote !== "`") break;
        }
        i++;
      }
      if (i < text.length && text[i] === quote) i++;
      continue;
    }
    i++;
  }
  return hits;
}

function checkTodos(files) {
  let bad = 0;
  for (const [file, { text }] of files) {
    for (const line of findTodoComments(file, text)) {
      console.error(`${file}:${line}: TODO/FIXME comment in source code. File a GitHub issue instead of leaving a TODO comment.`);
      bad++;
    }
  }
  return bad;
}

function readBaseline() {
  try {
    const baseline = JSON.parse(readFileSync(join(root, baselineFile), "utf8"));
    if (baseline && typeof baseline === "object" && !Array.isArray(baseline)) {
      return new Map(Object.entries(baseline));
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== "ENOENT") throw error;
  }
  throw new Error(`Restore ${baselineFile} as a JSON object mapping paths to line counts.`);
}

function checkSizes(sizes, baseline) {
  let bad = 0;
  for (const [file, lines] of sizes) {
    if (lines <= limit) continue;
    const path = JSON.stringify(file);
    const allowed = baseline.get(file);
    if (!baseline.has(file)) {
      console.error(`${path}: ${lines} lines. Split the file by concern to meet the ${limit}-line limit.`);
      bad++;
    } else if (!Number.isSafeInteger(allowed) || allowed <= limit) {
      console.error(`${path}: invalid allowance. Use an integer above ${limit} in ${baselineFile}.`);
      bad++;
    } else if (lines > allowed) {
      console.error(`${path}: ${lines} lines. Split the file by concern to meet its ${allowed}-line baseline.`);
      bad++;
    } else if (lines < allowed) {
      console.error(`${path}: ${lines} lines, down from ${allowed}. Lower its entry in ${baselineFile} to ${lines}.`);
      bad++;
    }
  }
  for (const file of baseline.keys()) {
    if ((sizes.get(file) ?? 0) > limit) continue;
    const reason = sizes.has(file) ? `at or below ${limit} lines` : "not a tracked source file on disk";
    console.error(`${JSON.stringify(file)}: ${reason}. Remove its entry from ${baselineFile}.`);
    bad++;
  }
  return bad;
}

// GitHub's closing keywords, which also act in a squash merge's commit message.
const closingKeyword = new RegExp(
  String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?[ \t]+` +
    String.raw`(?:(?:[\w.-]+/[\w.-]+)?#\d+|https?://github\.com/[\w.-]+/[\w.-]+/issues/\d+)\b`,
  "i",
);

const singleLanguageIssue = /\bSingle-language:[ \t]+(?:(?:[\w.-]+\/[\w.-]+)?#\d+|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+)\b/i;

function mainRef() {
  const refs = git("for-each-ref", "--format=%(refname)", "refs/heads/main", "refs/remotes/origin/main").split("\n");
  const main = ["refs/remotes/origin/main", "refs/heads/main"].find((ref) => refs.includes(ref));
  if (!main) return null;
  try {
    git("merge-base", main, "HEAD");
  } catch {
    throw new Error(`Cannot find a merge base with ${main}. Fetch the shared history and retry.`);
  }
  return main;
}

function checkCommits(main) {
  if (!main) return 0;
  let bad = 0;
  // A commit message cannot hold a NUL byte, so NULs separate the fields exactly.
  const fields = git("log", "-z", "--format=%h%x00%s%x00%B", `${main}..HEAD`).split("\0");
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const [hash, subject, body] = fields.slice(i, i + 3);
    const commit = `${hash} ${subject}`;
    if (/^WIP\b/i.test(subject)) {
      console.error(`${commit}: Rewrite the commit subject before merging into main.`);
      bad++;
    }
    const keyword = body.match(closingKeyword);
    if (keyword) {
      console.error(`${commit}: "${keyword[0]}". Put Closes #N in the pull request body, not the commit message.`);
      bad++;
    }
  }
  return bad;
}

function checkLockstep(main) {
  if (!main) return 0;
  const mergeBase = git("merge-base", main, "HEAD").trim();
  const changed = git("diff", "--name-only", "-z", mergeBase).split("\0").filter(Boolean);
  const rustChanged = changed.some((f) => /^rust\/crates\/.+\.rs$/.test(f));
  const tsChanged = changed.some(
    (f) => /^typescript\/packages\/.+\.(?:ts|tsx|js|mjs)$/.test(f) && !f.startsWith("typescript/packages/ma/vendor/"),
  );
  if (rustChanged === tsChanged) return 0;
  const messages = git("log", "--format=%B", `${main}..HEAD`);
  if (singleLanguageIssue.test(messages)) return 0;
  const touched = rustChanged ? "rust/crates/" : "typescript/packages/";
  const missing = rustChanged ? "typescript/packages/" : "rust/crates/";
  console.error(
    `lockstep: Branch changes ${touched} without ${missing} (ADR 0037). Apply the change to both languages, or add "Single-language: #N" to a commit message tracking the other language.`,
  );
  return 1;
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--write-baseline") {
    const entries = [...sourceSizes()].filter(([, lines]) => lines > limit);
    writeFileSync(join(root, baselineFile), `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`);
    console.log(`Wrote ${entries.length} entries to ${baselineFile}`);
  } else if (args.length === 0) {
    const files = sourceFiles();
    const sizes = sourceSizes(files);
    const main = mainRef();
    const bad = checkSizes(sizes, readBaseline()) + checkTodos(files) + checkCommits(main) + checkLockstep(main);
    console.log(`${sizes.size} tracked source files checked. Failures: ${bad}.`);
    process.exitCode = bad ? 1 : 0;
  } else {
    throw new Error("Use node scripts/check-maintainability.mjs [--write-baseline].");
  }
} catch (error) {
  console.error(`maintainability: ${error.message.split("\n")[0]}`);
  process.exitCode = 1;
}
