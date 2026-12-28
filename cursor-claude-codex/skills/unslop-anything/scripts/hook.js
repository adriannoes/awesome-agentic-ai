#!/usr/bin/env node
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

function finish(output) {
  if (output) process.stdout.write(JSON.stringify(output));
  process.exit(0);
}

function projectRootFor(file) {
  let dir = path.dirname(path.resolve(file));
  for (;;) {
    for (const name of [".unslop-anything", ".unslopovich"]) {
      try {
        if (fs.statSync(path.join(dir, name)).isDirectory()) return dir;
      } catch {}
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

// Same files `detect` leaves out when it walks the project (issue #1367).
function isSkipped(file, root, { SKIP_DIRS, SKIP_FILE, TEST_FILE, TEST_FILE_NATIVE, TEST_DIR }) {
  const name = path.basename(file);
  if (SKIP_FILE.test(name) || TEST_FILE.test(name) || TEST_FILE_NATIVE.test(name)) {
    return true;
  }

  const rel = path.relative(path.resolve(root), path.dirname(path.resolve(file)));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return false;
  }

  return rel.split(path.sep).some((dir) => SKIP_DIRS.has(dir) || dir.startsWith(".") || TEST_DIR.test(dir));
}

// Why the config that applies to file cannot be used, or null if it can. A
// broken config makes every scan throw, so the hook says so instead of going
// quiet (issue #1357).
function configProblem(file, detect) {
  try {
    detect.loadConfig(path.dirname(path.resolve(file)));
    return null;
  } catch (err) {
    // A JSON parse error quotes the file, line breaks included.
    return err.message.replace(/\s+/g, " ").replace(/\.$/, "");
  }
}

function findingKeys(file, findings) {
  let lines = [];
  try {
    lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  } catch {}
  const seen = new Map();
  return findings.map((f) => {
    const base = `${f.rule}\0${(lines[f.line - 1] || "").trim()}\0${f.message}`;
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    return `${base}\0${n}`;
  });
}

function sessionState(sessionId) {
  if (typeof sessionId !== "string" || !sessionId) return null;
  const dir = path.join(os.tmpdir(), "unslop-anything-hook");
  const statePath = path.join(dir, crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 32) + ".json");
  let files = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (parsed && typeof parsed.files === "object" && !Array.isArray(parsed.files)) files = parsed.files;
  } catch {}
  return {
    before: (file) => new Set(Array.isArray(files[file]) ? files[file] : []),
    save: (file, keys) => {
      files[file] = keys;
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(statePath, JSON.stringify({ files }));
      } catch {}
    },
  };
}

function run() {
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    return finish();
  }
  const file = payload && payload.tool_input && payload.tool_input.file_path;
  if (typeof file !== "string" || !file) return finish();
  const detect = require("./detect.js");
  if (!detect.stackForFile(file) || !fs.existsSync(file)) return finish();
  const always = process.argv.includes("--always");
  const projectRoot = projectRootFor(file);
  if (!always && !projectRoot) return finish();
  if (isSkipped(file, projectRoot || process.cwd(), detect)) return finish();
  const name = path.basename(file);
  let findings;
  try {
    findings = detect.scan([file]).findings;
  } catch {
    const problem = configProblem(file, detect);
    if (!problem) return finish();
    const context = `unslop-anything could not check ${name}: ${problem}. Fix the file to turn the check back on.`;
    return finish({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context } });
  }
  const state = sessionState(payload.session_id);
  const absolute = path.resolve(file);
  const keys = findingKeys(file, findings);
  const before = state ? state.before(absolute) : new Set();
  if (state) state.save(absolute, keys);
  if (!findings.length) return finish();
  const fresh = findings.filter((f, i) => !before.has(keys[i]));
  const repeated = findings.length - fresh.length;
  const total = `${findings.length} finding${findings.length === 1 ? "" : "s"}`;
  if (!fresh.length) {
    const context = `unslop-anything checked ${name} after the edit: ${total}, all reported earlier in this session.`;
    return finish({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context } });
  }
  const shown = fresh.slice(0, 10).map((f) => `- line ${f.line}, ${f.rule} (${f.severity}): ${f.message} Fix: ${f.fix}`);
  const more = fresh.length > 10 ? `\n(${fresh.length - 10} more: run the detector on the file to see them.)` : "";
  const left = repeated ? `\n(${repeated} reported earlier in this session ${repeated === 1 ? "is" : "are"} left out.)` : "";
  const context = `unslop-anything checked ${name} after the edit: ${total}${repeated ? `, ${fresh.length} new` : ""}.\n${shown.join("\n")}${more}${left}\nEach is a lead, not a verdict: confirm it in context, fix it now, or silence a false positive with an unslop-anything-ignore comment naming the rule.`;
  return finish({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context } });
}

try {
  run();
} catch {
  finish();
}
