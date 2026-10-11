#!/usr/bin/env node
// review-gate.mjs · fail-closed gate for the headless Kiro review.
//
// The reviewer runs through kirodotdev-labs/kiro-action, read-only (--trust-tools=read,grep),
// so it cannot write files. It prints its result as ONE JSON block between a line
// `<<<KIRO_REVIEW_JSON` and a line `KIRO_REVIEW_JSON>>>`. The workflow saves the action's
// `kiro_output` (ANSI-stripped stdout, then stderr appended after it) to the input file;
// text after the closing marker is ignored. This script:
//   1. takes the LAST marker-delimited block from the cleaned output,
//   2. parses and validates it against the schema and the rule catalog
//      (rule IDs + severities are parsed from .kiro/steering/*.md table rows),
//   3. recomputes the verdict from the findings and checks it matches,
//   4. writes <out-dir>/review.json (receipts) and <out-dir>/comment.md (PR comment),
//   5. optionally sanitizes the AI walkthrough; it never affects validity or verdict.
// The PR comment is rendered ONLY from validated JSON, never from the model's prose.
//
// Exit codes:
//   0  valid review, verdict COMMENT or REQUEST_CHANGES
//      (REQUEST_CHANGES does NOT fail the check: MAJOR findings are shown as evidence,
//       branch protection and the human reviewer decide)
//   1  valid review, verdict BLOCK
//   2  no valid evidence (UNKNOWN): review step failed, missing input, missing block,
//      invalid JSON, schema violation, unknown rule ID, severity mismatch, inconsistent verdict
//   3  gate configuration error (bad CLI args, no/duplicate rule IDs in the catalog)
//
// Zero dependencies: Node 24 built-ins only.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

export const START_MARKER = "<<<KIRO_REVIEW_JSON";
export const END_MARKER = "KIRO_REVIEW_JSON>>>";
export const FOOTER = "_This is evidence, not an approval. A person makes the merge decision._";

const RULE_ROW = /^\|\s*(R-[A-Z]+-\d{2})\s*\|\s*(BLOCKER|MAJOR|MINOR)\s*\|/gm;
const RULE_ID = /^R-[A-Z]+-\d{2}$/;
const VERDICTS = ["BLOCK", "REQUEST_CHANGES", "COMMENT"];
const TIERS = ["LOW", "MEDIUM", "HIGH"];
const SEVERITIES = ["BLOCKER", "MAJOR", "MINOR"];
const SEVERITY_ORDER = { BLOCKER: 0, MAJOR: 1, MINOR: 2 };
const REQUIRED_KEYS = ["verdict", "risk_tier", "summary", "findings", "questions"];
const FINDING_KEYS = ["rule_id", "severity", "file", "line", "evidence", "fix", "needs_human_check"];
const MAX_FINDINGS = 50;
const MAX_MINOR = 3;
const MAX_QUESTIONS = 3;
const MAX_COMMENT = 60000;

// Optional walkthrough (context for the human, never evidence).
const OPTIONAL_KEYS = ["walkthrough"];
const WALKTHROUGH_KEYS = ["diagram", "files"];
const WALKTHROUGH_FILE_KEYS = ["file", "change"];
const MAX_DIAGRAM_CHARS = 2000;
const MAX_DIAGRAM_LINES = 40;
const MAX_DIAGRAM_NODES = 15;
const MAX_LABEL = 60;
const MAX_WALK_FILES = 20;
const MAX_CHANGE = 160;
const DIAGRAM_HEADER = /^(flowchart|graph)\s+(LR|RL|TD|TB|BT)$/;
// Allowlist: letters, digits and a few punctuation marks. Excludes < ` % @ # & ; \ * $ ~ ^ and control chars.
const DIAGRAM_LINE = /^[\p{L}\p{N} _\-.,:/()\[\]{}"'|>=+?!]+$/u;
const BARE_GT = /(^|[^-=])>/;
const DIAGRAM_WORDS = /\b(click|call|href|style|classDef|class|linkStyle|init|javascript|vbscript)\b/i;
const DIAGRAM_SUBSTRINGS = ["://", "http:", "https:", "data:", ":::"];
const DIAGRAM_LABEL = /\[[^\]]*\]|\([^)]*\)|\{[^}]*\}|"[^"]*"|\|[^|]*\|/g;
const DIAGRAM_KEYWORDS = new Set(["subgraph", "end", "direction", "LR", "RL", "TD", "TB", "BT"]);
const CONTROL = /[\x00-\x1F\x7F]/;

export class ConfigError extends Error {}

/** Removes ANSI escape sequences and carriage returns. */
export function stripAnsi(text) {
  return String(text).replace(/\x1B\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/\r/g, "");
}

/** Returns the inner text of the LAST marker-delimited block, or null. */
export function extractLastBlock(text) {
  const lines = String(text).split("\n");
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() === START_MARKER) { start = i; break; }
  }
  if (start === -1) return null;
  let end = -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === END_MARKER) { end = i; break; }
  }
  if (end === -1) return null;
  let inner = lines.slice(start + 1, end);
  // Tolerate a code fence around the JSON.
  while (inner.length && inner[0].trim() === "") inner.shift();
  while (inner.length && inner[inner.length - 1].trim() === "") inner.pop();
  if (inner.length >= 2 && /^```(json)?$/i.test(inner[0].trim()) && inner[inner.length - 1].trim() === "```") {
    inner = inner.slice(1, -1);
  }
  return inner.join("\n");
}

/** Parses rule IDs and severities from the table rows of every steering file. */
export function loadCatalog(steeringDir) {
  let files;
  try {
    files = fs.readdirSync(steeringDir).filter((f) => f.endsWith(".md")).sort();
  } catch (err) {
    throw new ConfigError(`cannot read steering dir ${steeringDir}: ${err.message}`);
  }
  const catalog = new Map();
  for (const f of files) {
    const text = fs.readFileSync(path.join(steeringDir, f), "utf8");
    for (const m of text.matchAll(RULE_ROW)) {
      if (catalog.has(m[1])) throw new ConfigError(`duplicate rule ID ${m[1]} (in ${f})`);
      catalog.set(m[1], m[2]);
    }
  }
  if (catalog.size === 0) throw new ConfigError(`no rule IDs found in ${steeringDir}`);
  return catalog;
}

/** Any BLOCKER → BLOCK; else any MAJOR → REQUEST_CHANGES; else COMMENT. */
export function computeVerdict(findings) {
  if (findings.some((f) => f.severity === "BLOCKER")) return "BLOCK";
  if (findings.some((f) => f.severity === "MAJOR")) return "REQUEST_CHANGES";
  return "COMMENT";
}

const show = (v) => JSON.stringify(String(v).slice(0, 40));
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const nonEmpty = (v) => typeof v === "string" && v.trim() !== "";
const isRepoPath = (f) => nonEmpty(f) && !f.startsWith("/") && !f.split(/[\\/]/).includes("..") && !/[\s`]/.test(f);

/** Validates the reviewer object. Returns { errors, warnings }. */
export function validateReview(obj, catalog, { computedRiskTier } = {}) {
  const errors = [];
  const warnings = [];
  if (!isPlainObject(obj)) return { errors: ["review JSON must be an object"], warnings };

  for (const k of REQUIRED_KEYS) if (!(k in obj)) errors.push(`missing key "${k}"`);
  for (const k of Object.keys(obj)) if (!REQUIRED_KEYS.includes(k) && !OPTIONAL_KEYS.includes(k)) warnings.push(`ignored extra key ${show(k)}`);

  if ("verdict" in obj) {
    if (typeof obj.verdict === "string" && obj.verdict.trim().toUpperCase() === "APPROVE") {
      errors.push("APPROVE is not allowed: a person makes the merge decision");
    } else if (!VERDICTS.includes(obj.verdict)) {
      errors.push(`verdict must be one of ${VERDICTS.join(", ")} (got ${show(obj.verdict)})`);
    }
  }
  if ("risk_tier" in obj && !TIERS.includes(obj.risk_tier)) {
    errors.push(`risk_tier must be one of ${TIERS.join(", ")} (got ${show(obj.risk_tier)})`);
  }
  if ("summary" in obj && (!nonEmpty(obj.summary) || obj.summary.length > 1000)) {
    errors.push("summary must be a non-empty string of at most 1000 chars");
  }

  let findingsOk = false;
  if ("findings" in obj) {
    if (!Array.isArray(obj.findings)) {
      errors.push("findings must be an array");
    } else if (obj.findings.length > MAX_FINDINGS) {
      errors.push(`too many findings (max ${MAX_FINDINGS})`);
    } else {
      findingsOk = true;
      obj.findings.forEach((f, i) => {
        const at = `findings[${i}]`;
        if (!isPlainObject(f)) { errors.push(`${at} must be an object`); findingsOk = false; return; }
        for (const k of FINDING_KEYS) if (!(k in f)) { errors.push(`${at} missing key "${k}"`); findingsOk = false; }
        for (const k of Object.keys(f)) if (!FINDING_KEYS.includes(k)) warnings.push(`${at} ignored extra key ${show(k)}`);
        if ("rule_id" in f) {
          if (typeof f.rule_id !== "string" || !RULE_ID.test(f.rule_id)) {
            errors.push(`${at}.rule_id has an invalid format (got ${show(f.rule_id)})`);
          } else if (!catalog.has(f.rule_id)) {
            errors.push(`${at}.rule_id ${f.rule_id} is not in the rule catalog`);
          } else if ("severity" in f && f.severity !== catalog.get(f.rule_id)) {
            errors.push(`${at}.severity ${show(f.severity)} does not match catalog severity ${catalog.get(f.rule_id)} for ${f.rule_id}`);
          }
        }
        if ("severity" in f && !SEVERITIES.includes(f.severity)) {
          errors.push(`${at}.severity must be one of ${SEVERITIES.join(", ")}`);
          findingsOk = false;
        }
        if ("file" in f && !isRepoPath(f.file)) {
          errors.push(`${at}.file must be a repo-relative path (no leading "/", no "..", no spaces or backticks)`);
        }
        if ("line" in f && (!Number.isInteger(f.line) || f.line < 1)) {
          errors.push(`${at}.line must be an integer >= 1`);
        }
        if ("evidence" in f && !nonEmpty(f.evidence)) errors.push(`${at}.evidence must be a non-empty string`);
        if ("fix" in f && !nonEmpty(f.fix)) errors.push(`${at}.fix must be a non-empty string`);
        if ("needs_human_check" in f && typeof f.needs_human_check !== "boolean") {
          errors.push(`${at}.needs_human_check must be a boolean`);
        }
      });
      const minors = obj.findings.filter((f) => isPlainObject(f) && f.severity === "MINOR").length;
      if (minors > MAX_MINOR) errors.push(`too many MINOR findings (${minors}, max ${MAX_MINOR})`);
    }
  }

  if ("questions" in obj) {
    if (!Array.isArray(obj.questions)) errors.push("questions must be an array");
    else {
      if (obj.questions.length > MAX_QUESTIONS) errors.push(`too many questions (max ${MAX_QUESTIONS})`);
      if (!obj.questions.every(nonEmpty)) errors.push("every question must be a non-empty string");
    }
  }

  if (findingsOk && VERDICTS.includes(obj.verdict)) {
    const expected = computeVerdict(obj.findings);
    if (expected !== obj.verdict) errors.push(`verdict ${obj.verdict} is inconsistent with findings (expected ${expected})`);
  }

  if (TIERS.includes(obj.risk_tier) && TIERS.includes(computedRiskTier) &&
      TIERS.indexOf(obj.risk_tier) < TIERS.indexOf(computedRiskTier)) {
    warnings.push(`reviewer risk_tier ${obj.risk_tier} is lower than the path-based tier ${computedRiskTier}`);
  }
  return { errors, warnings };
}

/**
 * Sanitizes a Mermaid diagram. Returns { diagram } or { reason } (a fixed, gate-authored string).
 * Allowlist approach: the header must be a flowchart/graph line, and every body line may only use
 * DIAGRAM_LINE characters. That excludes "<", backticks (so the ```mermaid fence cannot be closed),
 * "%" (so no %%{init}), "&", ";", "#" and control chars. ">" is allowed only right after "-" or "="
 * (arrows such as -->, -.->, ==>). A keyword/substring denylist (click, style, links, ...) is defense
 * in depth. The node count over-approximates (edge text counts as nodes), which fails safe.
 */
export function sanitizeDiagram(src) {
  if (typeof src !== "string") return { reason: "diagram must be a string" };
  const text = stripAnsi(src.replace(/\r\n?/g, "\n")).replace(/\t/g, "  ");
  if (text.length > MAX_DIAGRAM_CHARS) return { reason: `diagram longer than ${MAX_DIAGRAM_CHARS} chars` };
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  if (lines.length === 0) return { reason: "diagram is empty" };
  if (lines.length > MAX_DIAGRAM_LINES) return { reason: `diagram has more than ${MAX_DIAGRAM_LINES} lines` };
  if (!DIAGRAM_HEADER.test(lines[0])) return { reason: "diagram header must be flowchart/graph with LR, RL, TD, TB or BT" };
  const body = lines.slice(1);
  const nodes = new Set();
  for (const line of body) {
    if (!DIAGRAM_LINE.test(line)) return { reason: "diagram contains a character outside the allowlist" };
    if (BARE_GT.test(line)) return { reason: "diagram contains \">\" outside an arrow" };
    if (DIAGRAM_WORDS.test(line)) return { reason: "diagram contains a forbidden keyword" };
    const lower = line.toLowerCase();
    if (DIAGRAM_SUBSTRINGS.some((s) => lower.includes(s))) return { reason: "diagram contains a link or class shorthand" };
    for (const m of line.matchAll(DIAGRAM_LABEL)) {
      if (m[0].length - 2 > MAX_LABEL) return { reason: `diagram label longer than ${MAX_LABEL} chars` };
    }
    for (const id of line.replace(DIAGRAM_LABEL, " ").match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
      if (!DIAGRAM_KEYWORDS.has(id)) nodes.add(id);
    }
  }
  if (nodes.size > MAX_DIAGRAM_NODES) return { reason: `diagram has more than ${MAX_DIAGRAM_NODES} nodes` };
  return { diagram: lines.join("\n") };
}

/**
 * Sanitizes the optional walkthrough. Returns { walkthrough, dropped }: absent/null → both null;
 * any violation drops the whole walkthrough with a fixed reason. Never affects validity or verdict.
 */
export function sanitizeWalkthrough(raw) {
  const drop = (reason) => ({ walkthrough: null, dropped: reason });
  if (raw === undefined || raw === null) return { walkthrough: null, dropped: null };
  if (!isPlainObject(raw)) return drop("walkthrough must be an object");
  for (const k of Object.keys(raw)) if (!WALKTHROUGH_KEYS.includes(k)) return drop("walkthrough has unknown key");
  if (!("diagram" in raw) || !("files" in raw)) return drop("walkthrough needs diagram and files");
  const d = sanitizeDiagram(raw.diagram);
  if (d.reason) return drop(d.reason);
  if (!Array.isArray(raw.files)) return drop("walkthrough files must be an array");
  if (raw.files.length > MAX_WALK_FILES) return drop(`walkthrough has more than ${MAX_WALK_FILES} files`);
  const files = [];
  for (const e of raw.files) {
    if (!isPlainObject(e)) return drop("walkthrough file entry must be an object");
    for (const k of Object.keys(e)) if (!WALKTHROUGH_FILE_KEYS.includes(k)) return drop("walkthrough file entry has unknown key");
    if (!isRepoPath(e.file) || e.file.includes("|") || CONTROL.test(e.file) || e.file.length > 200) {
      return drop("walkthrough file must be a repo-relative path");
    }
    if (typeof e.change !== "string") return drop("walkthrough change must be a string");
    const change = stripAnsi(e.change).replace(/\s+/g, " ").trim();
    if (change === "" || change.length > MAX_CHANGE || CONTROL.test(change)) {
      return drop(`walkthrough change must be one non-empty sentence of at most ${MAX_CHANGE} chars`);
    }
    files.push({ file: e.file, change });
  }
  return { walkthrough: { diagram: d.diagram, files }, dropped: null };
}

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const rel = (p) => path.relative(process.cwd(), p).split(path.sep).join("/");

/** Hashes the steering files (the rules used) and the review prompt. */
export function hashRules(steeringDir, promptFile) {
  const rules_files = [];
  const all = crypto.createHash("sha256");
  let files = [];
  try { files = fs.readdirSync(steeringDir).filter((f) => f.endsWith(".md")).sort(); } catch { /* reported by loadCatalog */ }
  for (const f of files) {
    const full = path.join(steeringDir, f);
    const content = fs.readFileSync(full);
    rules_files.push({ path: rel(full), sha256: sha256(content) });
    all.update(rel(full)).update("\0").update(content).update("\0");
  }
  let prompt_sha256 = null;
  if (promptFile && fs.existsSync(promptFile)) prompt_sha256 = sha256(fs.readFileSync(promptFile));
  return { rules_sha256: files.length ? all.digest("hex") : null, rules_files, prompt_sha256 };
}

/** Makes a model-provided string safe for one markdown table cell. */
export function cell(value, max = 400) {
  let s = String(value ?? "").replace(/\s+/g, " ").trim();
  if (s.length > max) s = s.slice(0, max - 1) + "…";
  return s.replace(/\|/g, "\\|").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const BADGES = {
  BLOCK: "🔴 BLOCK",
  REQUEST_CHANGES: "🟠 REQUEST CHANGES",
  COMMENT: "🟢 COMMENT",
  UNKNOWN: "⚪ UNKNOWN · no valid evidence",
};

/** Renders the PR comment from validated data only. */
export function renderComment({ status, review, errors = [], warnings = [], meta = {}, walkthrough = null, walkthroughDropped = null }) {
  const out = ["<!-- kiro-review -->", `## 🤖 Kiro review · ${BADGES[status] ?? BADGES.UNKNOWN}`, ""];
  if (meta.reviewerConfigChanged) {
    out.push("> ⚠ This PR changes reviewer configuration. The review used the BASE branch rules. A CODEOWNER must review the config change (this check is red by design).", "");
  }
  const reviewerTier = review ? ` · reviewer assessment: \`${review.risk_tier}\`` : "";
  out.push(`**Risk tier:** \`${cell(meta.riskTier || "UNKNOWN", 20)}\` (by changed paths)${reviewerTier} · **Mode:** kiro-action, headless, read-only (\`read\`, \`grep\`)`, "");

  if (status === "UNKNOWN" || !review) {
    out.push("The AI review produced no valid evidence:", "");
    for (const e of errors) out.push(`- ${cell(e)}`);
    out.push("", "Treat this PR as not reviewed by AI. Check the run log.", "");
  } else {
    out.push("### Summary", cell(review.summary, 1000), "");
    if (walkthrough) {
      out.push("### Diagram Walkthrough",
        "_Context generated by the AI. It is not evidence and does not affect the verdict._", "",
        "```mermaid", walkthrough.diagram, "```", "");
      if (walkthrough.files.length) {
        out.push("<details><summary>File Walkthrough</summary>", "", "| File | Change |", "| --- | --- |");
        for (const f of walkthrough.files) out.push(`| \`${cell(f.file, 200)}\` | ${cell(f.change, MAX_CHANGE)} |`);
        out.push("", "</details>", "");
      }
    } else if (walkthroughDropped) {
      out.push("_Walkthrough omitted: failed safety checks._", "");
    }
    out.push("### Findings");
    if (review.findings.length === 0) out.push("No findings.");
    else {
      out.push("| # | Rule | Severity | Location | Evidence | Suggested fix | Human check |",
        "| --- | --- | --- | --- | --- | --- | --- |");
      const sorted = [...review.findings].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
      sorted.forEach((f, i) => {
        out.push(`| ${i + 1} | ${f.rule_id} | ${f.severity} | \`${cell(f.file, 200)}:${f.line}\` | ${cell(f.evidence)} | ${cell(f.fix)} | ${f.needs_human_check ? "⚠ needs human check" : ""} |`);
      });
    }
    out.push("");
    if (review.questions.length) {
      out.push("### Questions for the human reviewer");
      for (const q of review.questions) out.push(`- ${cell(q)}`);
      out.push("");
    }
  }

  const r = meta.receipts ?? {};
  out.push("<details><summary>Receipts</summary>", "",
    `- Kiro CLI version: \`${cell(r.kiro_cli_version ?? "unknown", 40)}\``,
    `- Rules sha256: \`${r.rules_sha256 ?? "n/a"}\``);
  for (const f of r.rules_files ?? []) out.push(`  - \`${cell(f.path, 200)}\`: \`${f.sha256}\``);
  out.push(`- Prompt sha256: \`${r.prompt_sha256 ?? "n/a"}\``,
    `- Base / head: \`${cell(r.base_sha ?? "n/a", 64)}\` / \`${cell(r.head_sha ?? "n/a", 64)}\``,
    `- Gate exit code: \`${meta.exitCode}\``);
  if (warnings.length) out.push(`- Gate warnings: ${warnings.length} (see review.json)`);
  out.push("", "</details>", "", "---");
  out.push(FOOTER + (meta.runUrl ? ` · [Run log](${encodeURI(meta.runUrl)})` : ""));

  let text = out.join("\n") + "\n";
  if (text.length > MAX_COMMENT) text = text.slice(0, MAX_COMMENT - 200) + "\n\n…(truncated)\n\n---\n" + FOOTER + "\n";
  return text;
}

/** Runs the gate and writes review.json + comment.md. */
export function runGate(opts) {
  const o = {
    input: ".kiro-review/review.md",
    outDir: ".kiro-review",
    steeringDir: ".kiro/steering",
    promptFile: ".github/kiro/review-prompt.md",
    riskTier: "UNKNOWN",
    kiroVersion: null,
    reviewOutcome: null,
    reviewerConfigChanged: false,
    runUrl: null,
    baseSha: null,
    headSha: null,
    ...opts,
  };
  const errors = [];
  let warnings = [];
  let review = null;
  let walkthrough = null;
  let walkthroughDropped = null;
  let exitCode = 0;
  let status = "UNKNOWN";

  let catalog = null;
  try { catalog = loadCatalog(o.steeringDir); } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    errors.push(`gate config error: ${err.message}`);
    exitCode = 3;
  }

  if (catalog) {
    exitCode = 2;
    let text = null;
    if (o.reviewOutcome && o.reviewOutcome !== "success") {
      errors.push(`the Kiro review step did not succeed (outcome: ${o.reviewOutcome})`);
    } else if (!fs.existsSync(o.input) || fs.statSync(o.input).size === 0) {
      errors.push(`review output ${rel(o.input)} is missing or empty`);
    } else {
      text = stripAnsi(fs.readFileSync(o.input, "utf8"));
    }
    if (text !== null) {
      const block = extractLastBlock(text);
      if (block === null) errors.push(`no ${START_MARKER} … ${END_MARKER} block found in the review output`);
      else {
        let obj;
        try { obj = JSON.parse(block); } catch (err) { errors.push(`invalid JSON in the review block: ${err.message}`); }
        if (obj !== undefined) {
          const v = validateReview(obj, catalog, { computedRiskTier: o.riskTier });
          errors.push(...v.errors);
          warnings = v.warnings;
          if (v.errors.length === 0) {
            review = { ...obj };
            delete review.walkthrough;
            status = obj.verdict;
            exitCode = status === "BLOCK" ? 1 : 0;
            // Runs only on a valid review and never touches errors, status or exitCode.
            ({ walkthrough, dropped: walkthroughDropped } = sanitizeWalkthrough(obj.walkthrough));
            if (walkthroughDropped) warnings.push(`walkthrough dropped: ${walkthroughDropped}`);
          }
        }
      }
    }
  }

  const receipts = {
    kiro_cli_version: o.kiroVersion,
    ...hashRules(o.steeringDir, o.promptFile),
    risk_tier: o.riskTier,
    reviewer_config_changed: Boolean(o.reviewerConfigChanged),
    review_outcome: o.reviewOutcome ?? "unknown",
    base_sha: o.baseSha,
    head_sha: o.headSha,
    run_url: o.runUrl,
    generated_at: new Date().toISOString(),
  };
  const report = {
    schema_version: 1,
    gate: { status, exit_code: exitCode, errors, warnings },
    review,
    walkthrough,
    walkthrough_dropped: walkthroughDropped,
    receipts,
  };
  const comment = renderComment({
    status, review, errors, warnings, walkthrough, walkthroughDropped,
    meta: { riskTier: o.riskTier, reviewerConfigChanged: o.reviewerConfigChanged, runUrl: o.runUrl, receipts, exitCode },
  });

  fs.mkdirSync(o.outDir, { recursive: true });
  fs.writeFileSync(path.join(o.outDir, "review.json"), JSON.stringify(report, null, 2) + "\n");
  fs.writeFileSync(path.join(o.outDir, "comment.md"), comment);
  return { exitCode, status, report, comment };
}

/** CLI wrapper. */
export function main(argv = process.argv.slice(2)) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      options: {
        input: { type: "string", default: ".kiro-review/review.md" },
        "out-dir": { type: "string", default: ".kiro-review" },
        "steering-dir": { type: "string", default: ".kiro/steering" },
        "prompt-file": { type: "string", default: ".github/kiro/review-prompt.md" },
        "risk-tier": { type: "string", default: "UNKNOWN" },
        "kiro-version": { type: "string" },
        "review-outcome": { type: "string" },
        "reviewer-config-changed": { type: "string", default: "false" },
        "run-url": { type: "string" },
        "base-sha": { type: "string" },
        "head-sha": { type: "string" },
      },
    }));
    if (!["true", "false"].includes(values["reviewer-config-changed"])) {
      throw new Error("--reviewer-config-changed must be true or false");
    }
  } catch (err) {
    console.error(`::error::review-gate: ${err.message}`);
    process.exitCode = 3;
    return { exitCode: 3 };
  }
  const result = runGate({
    input: path.resolve(values.input),
    outDir: path.resolve(values["out-dir"]),
    steeringDir: path.resolve(values["steering-dir"]),
    promptFile: path.resolve(values["prompt-file"]),
    riskTier: values["risk-tier"],
    kiroVersion: values["kiro-version"] ?? null,
    reviewOutcome: values["review-outcome"] || null,
    reviewerConfigChanged: values["reviewer-config-changed"] === "true",
    runUrl: values["run-url"] ?? null,
    baseSha: values["base-sha"] ?? null,
    headSha: values["head-sha"] ?? null,
  });
  console.log(`review-gate: status=${result.status} exit=${result.exitCode}`);
  for (const e of result.report.gate.errors) console.log(`::error::review-gate: ${e.replace(/[\r\n]/g, " ")}`);
  for (const w of result.report.gate.warnings) console.log(`::warning::review-gate: ${w.replace(/[\r\n]/g, " ")}`);
  process.exitCode = result.exitCode;
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
