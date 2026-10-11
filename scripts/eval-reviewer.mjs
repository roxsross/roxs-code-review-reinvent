#!/usr/bin/env node
// eval-reviewer.mjs · "Who reviews the reviewer?" with a number.
//
// Scores one AI reviewer output against a hand-labeled golden set (eval/golden/<case>/expected.json)
// and reports must-find recall, blocker recall, precision, severity agreement and verdict match.
//
// Input: a Kiro output file (review.md, the JSON block between `<<<KIRO_REVIEW_JSON` and
// `KIRO_REVIEW_JSON>>>`), a gate report (review.json written by review-gate.mjs), or a directory
// holding one of them (the downloaded `kiro-review-pr-N` artifact). Parsing and validation reuse
// scripts/review-gate.mjs, so the scorer accepts exactly what the production gate accepts.
//
// Matching: a reported finding matches an expected one when rule_id is equal AND file is equal
// AND line is inside the expected line_range. Matching is one-to-one (maximum bipartite matching):
// duplicates count once, every extra non-MINOR finding lowers precision. Same rule + file with the
// line outside the range is a near miss: listed for the human, never scored as a match.
// MINOR findings are style notes: excluded from precision, listed as unscored.
//
// Exit codes:
//   0  all thresholds pass
//   1  scored, a threshold failed (blocker recall, must-find recall, precision) or verdict mismatch
//   2  no valid evidence: missing/empty input, no block, invalid JSON, gate report without review,
//      or the review fails validateReview (scored best-effort, still 2)
//   3  config error: bad CLI args, unreadable catalog, invalid golden set
//
// Offline and deterministic: never calls Kiro or any model. Zero dependencies: Node 24 built-ins only.

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import {
  START_MARKER, END_MARKER, ConfigError, stripAnsi, extractLastBlock,
  loadCatalog, computeVerdict, validateReview, cell,
} from "./review-gate.mjs";

const VERDICTS = ["BLOCK", "REQUEST_CHANGES", "COMMENT"];
const TIERS = ["LOW", "MEDIUM", "HIGH"];
const SYNTHETIC = /^SYNTHETIC SAMPLE\b/m;
const FOOTER_TEXT = "Evidence, not an approval.";

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const nonEmpty = (v) => typeof v === "string" && v.trim() !== "";
const rel = (p) => path.relative(process.cwd(), p).split(path.sep).join("/") || ".";
const normFile = (f) => (typeof f === "string" ? f.replace(/^\.\//, "") : f);
const isRepoPath = (f) => nonEmpty(f) && !f.startsWith("/") && !f.split(/[\\/]/).includes("..") && !/[\s`]/.test(f);
const ratio = (matched, total) => ({ matched, total, ratio: total === 0 ? null : matched / total });

/** Loads and validates a golden set against the rule catalog. Throws ConfigError. */
export function loadGolden(file, catalog) {
  let g;
  try {
    g = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new ConfigError(`cannot read golden set ${rel(file)}: ${err.message}`);
  }
  const bad = (msg) => { throw new ConfigError(`invalid golden set ${rel(file)}: ${msg}`); };
  if (!isPlainObject(g)) bad("must be a JSON object");
  if (g.schema_version !== 1) bad("schema_version must be 1");
  if (!nonEmpty(g.case)) bad("case must be a non-empty string");
  if (!VERDICTS.includes(g.expected_verdict)) bad(`expected_verdict must be one of ${VERDICTS.join(", ")}`);
  if ("expected_risk_tier" in g && !TIERS.includes(g.expected_risk_tier)) bad(`expected_risk_tier must be one of ${TIERS.join(", ")}`);
  if (!Array.isArray(g.findings)) bad("findings must be an array");
  const ids = new Set();
  g.findings.forEach((f, i) => {
    const at = `findings[${i}]`;
    if (!isPlainObject(f)) bad(`${at} must be an object`);
    if (!nonEmpty(f.id)) bad(`${at}.id must be a non-empty string`);
    if (ids.has(f.id)) bad(`duplicate id ${f.id}`);
    ids.add(f.id);
    if (!catalog.has(f.rule_id)) bad(`${f.id}: rule_id ${f.rule_id} is not in the rule catalog`);
    if (f.severity !== catalog.get(f.rule_id)) {
      bad(`${f.id}: severity ${f.severity} does not match catalog severity ${catalog.get(f.rule_id)} for ${f.rule_id}`);
    }
    if (!isRepoPath(f.file)) bad(`${f.id}: file must be a repo-relative path`);
    const r = f.line_range;
    if (!Number.isInteger(f.line) || !Array.isArray(r) || r.length !== 2 || !r.every(Number.isInteger) ||
        !(1 <= r[0] && r[0] <= f.line && f.line <= r[1])) {
      bad(`${f.id}: needs integers 1 <= line_range[0] <= line <= line_range[1]`);
    }
    if (typeof f.must_find !== "boolean") bad(`${f.id}: must_find must be a boolean`);
    if (!nonEmpty(f.description)) bad(`${f.id}: description must be a non-empty string`);
    if ("anchor" in f && typeof f.anchor !== "string") bad(`${f.id}: anchor must be a string`);
  });
  const v = computeVerdict(g.findings);
  if (v !== g.expected_verdict) bad(`expected_verdict ${g.expected_verdict} is inconsistent with findings (expected ${v})`);
  return g;
}

/** Reads review.md, a gate report (review.json) or an artifact directory. Never throws for bad input. */
export function readReviewInput(input) {
  const out = { review: null, raw: "", source: null, synthetic: false, receipts: {}, errors: [], warnings: [] };
  let file = input;
  if (fs.existsSync(input) && fs.statSync(input).isDirectory()) {
    const md = path.join(input, "review.md");
    const json = path.join(input, "review.json");
    if (fs.existsSync(md) && fs.statSync(md).size > 0) file = md;
    else if (fs.existsSync(json)) file = json;
    else { out.errors.push(`no review.md or review.json in ${rel(input)}`); return out; }
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile() || fs.statSync(file).size === 0) {
    out.errors.push(`review input ${rel(file)} is missing or empty`);
    return out;
  }
  out.raw = fs.readFileSync(file, "utf8");
  if (out.raw.trim().startsWith("{")) {
    out.source = "review.json";
    let obj;
    try { obj = JSON.parse(out.raw); } catch (err) {
      out.errors.push(`invalid JSON in ${rel(file)}: ${err.message}`);
      return out;
    }
    if (isPlainObject(obj) && "gate" in obj && "schema_version" in obj) {
      const r = obj.receipts ?? {};
      out.receipts = { kiro_cli_version: r.kiro_cli_version ?? null, rules_sha256: r.rules_sha256 ?? null };
      if (obj.review == null) {
        out.errors.push(`gate report has no validated review (gate status ${obj.gate?.status ?? "unknown"})`);
        for (const e of obj.gate?.errors ?? []) out.errors.push(`gate: ${e}`);
      } else {
        out.review = obj.review;
      }
    } else {
      out.review = obj;
    }
  } else {
    out.source = "review.md";
    const block = extractLastBlock(stripAnsi(out.raw));
    if (block === null) out.errors.push(`no ${START_MARKER} … ${END_MARKER} block found`);
    else {
      try { out.review = JSON.parse(block); } catch (err) {
        out.errors.push(`invalid JSON in the review block: ${err.message}`);
      }
    }
  }
  out.synthetic = SYNTHETIC.test(out.raw) ||
    (isPlainObject(out.review) && typeof out.review.summary === "string" && SYNTHETIC.test(out.review.summary));
  return out;
}

const eligible = (e, r) => isPlainObject(r) && r.rule_id === e.rule_id && normFile(r.file) === e.file &&
  Number.isInteger(r.line) && e.line_range[0] <= r.line && r.line <= e.line_range[1];

/**
 * One-to-one maximum bipartite matching (Kuhn's augmenting paths).
 * Expected in golden order; candidates nearest to the golden line first, then report order → deterministic.
 */
export function matchFindings(expected, reported, catalog = null) {
  const edges = expected.map((e) => reported.map((r, j) => (eligible(e, r) ? j : -1)).filter((j) => j >= 0)
    .sort((a, b) => Math.abs(reported[a].line - e.line) - Math.abs(reported[b].line - e.line) || a - b));
  const owner = new Array(reported.length).fill(-1); // reported index → expected index
  const augment = (i, seen) => {
    for (const j of edges[i]) {
      if (seen.has(j)) continue;
      seen.add(j);
      if (owner[j] === -1 || augment(owner[j], seen)) { owner[j] = i; return true; }
    }
    return false;
  };
  expected.forEach((_, i) => augment(i, new Set()));

  const pairs = [];
  owner.forEach((i, j) => { if (i !== -1) pairs.push({ expectedIndex: i, reportedIndex: j }); });
  pairs.sort((a, b) => a.expectedIndex - b.expectedIndex);

  const unmatchedReported = [];
  const nearMisses = [];
  reported.forEach((r, j) => {
    if (owner[j] !== -1) return;
    let reason = "no_match";
    if (!isPlainObject(r)) reason = "no_match";
    else if (catalog && !catalog.has(r.rule_id)) reason = "unknown_rule";
    else if (edges.some((list) => list.includes(j))) reason = "duplicate";
    else {
      const near = expected.findIndex((e) => e.rule_id === r.rule_id && e.file === normFile(r.file));
      if (near !== -1) { reason = "near_miss"; nearMisses.push({ expectedIndex: near, reportedIndex: j }); }
    }
    unmatchedReported.push({ index: j, reason });
  });
  return { pairs, unmatchedReported, nearMisses };
}

/** Scores a reviewer object against a golden set. */
export function scoreReview(review, golden, { catalog, valid = true } = {}) {
  const reported = isPlainObject(review) && Array.isArray(review.findings) ? review.findings : [];
  const expected = golden.findings;
  const { pairs, unmatchedReported, nearMisses } = matchFindings(expected, reported, catalog);
  const isMinor = (r) => isPlainObject(r) && r.severity === "MINOR" && (!catalog || catalog.get(r.rule_id) === "MINOR");
  const matchedExp = new Set(pairs.map((p) => p.expectedIndex));
  const count = (pred) => expected.filter((e, i) => pred(e) && matchedExp.has(i)).length;
  const total = (pred) => expected.filter(pred).length;
  const mf = (e) => e.must_find;
  const mfb = (e) => e.must_find && e.severity === "BLOCKER";

  const scored = reported.filter((r) => !isMinor(r)).length;
  const scoredMatched = pairs.filter((p) => !isMinor(reported[p.reportedIndex])).length;
  const sevAgree = pairs.filter((p) => reported[p.reportedIndex].severity === expected[p.expectedIndex].severity).length;

  const loc = (r) => ({
    rule_id: isPlainObject(r) ? r.rule_id ?? null : null,
    severity: isPlainObject(r) ? r.severity ?? null : null,
    file: isPlainObject(r) ? r.file ?? null : null,
    line: isPlainObject(r) ? r.line ?? null : null,
  });
  const unexpected = [];
  const unscoredMinor = [];
  for (const u of unmatchedReported) {
    const r = reported[u.index];
    if (isMinor(r)) unscoredMinor.push(loc(r));
    else unexpected.push({ ...loc(r), reason: u.reason });
  }
  const falseAlarms = unexpected.filter((u) => u.severity === "BLOCKER" || u.severity === "MAJOR").length;
  const missedEntry = (e) => ({ id: e.id, rule_id: e.rule_id, severity: e.severity, file: e.file, line: e.line, description: e.description });
  const reportedVerdict = isPlainObject(review) && typeof review.verdict === "string" ? review.verdict : "UNKNOWN";

  return {
    case: golden.case,
    valid,
    metrics: {
      blocker_recall: ratio(count(mfb), total(mfb)),
      must_find_recall: ratio(count(mf), total(mf)),
      overall_recall: ratio(matchedExp.size, expected.length),
      precision: ratio(scoredMatched, scored),
      severity_agreement: ratio(sevAgree, pairs.length),
      false_alarms: falseAlarms,
    },
    verdict: { reported: reportedVerdict, expected: golden.expected_verdict, match: reportedVerdict === golden.expected_verdict },
    risk_tier: { reported: isPlainObject(review) ? review.risk_tier ?? null : null, expected: golden.expected_risk_tier ?? null },
    matched: pairs.map((p) => ({
      id: expected[p.expectedIndex].id,
      rule_id: expected[p.expectedIndex].rule_id,
      file: expected[p.expectedIndex].file,
      expected_line: expected[p.expectedIndex].line,
      reported_line: reported[p.reportedIndex].line,
    })),
    missed: expected.filter((e, i) => e.must_find && !matchedExp.has(i)).map(missedEntry),
    missed_optional: expected.filter((e, i) => !e.must_find && !matchedExp.has(i)).map(missedEntry),
    unexpected,
    near_misses: nearMisses.map((n) => ({
      id: expected[n.expectedIndex].id,
      rule_id: expected[n.expectedIndex].rule_id,
      file: expected[n.expectedIndex].file,
      expected_range: expected[n.expectedIndex].line_range,
      reported_line: reported[n.reportedIndex].line ?? null,
    })),
    unscored_minor: unscoredMinor,
  };
}

const checkThreshold = (name, value) => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new ConfigError(`${name} must be a number between 0 and 1 (got ${JSON.stringify(value)})`);
  }
  return value;
};
const pct = (m) => (m.ratio === null ? "n/a" : `${Math.round(m.ratio * 100)}%`);

/** Loads catalog + golden, reads and validates the input, scores, applies thresholds. */
export function evaluate(opts) {
  const o = { steeringDir: ".kiro/steering", minBlockerRecall: 1, minRecall: 0, minPrecision: 0.5, ...opts };
  let catalog;
  let golden;
  const thresholds = {};
  try {
    if (!o.input) throw new ConfigError("--input is required");
    if (!o.golden) throw new ConfigError("--golden is required");
    thresholds.min_blocker_recall = checkThreshold("--min-blocker-recall", o.minBlockerRecall);
    thresholds.min_recall = checkThreshold("--min-recall", o.minRecall);
    thresholds.min_precision = checkThreshold("--min-precision", o.minPrecision);
    catalog = loadCatalog(o.steeringDir);
    golden = loadGolden(o.golden, catalog);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    return { exitCode: 3, report: { schema_version: 1, errors: [`config error: ${err.message}`], failures: [], exit_code: 3 } };
  }

  const input = readReviewInput(o.input);
  const errors = [...input.errors];
  const warnings = [...input.warnings];
  if (input.review !== null && input.review !== undefined) {
    const v = validateReview(input.review, catalog);
    errors.push(...v.errors);
    warnings.push(...v.warnings);
  }
  const valid = errors.length === 0;
  const score = scoreReview(input.review, golden, { catalog, valid });

  const failures = [];
  const m = score.metrics;
  const below = (metric, min) => metric.ratio !== null && metric.ratio < min;
  if (below(m.blocker_recall, thresholds.min_blocker_recall)) {
    failures.push(`blocker recall ${m.blocker_recall.matched}/${m.blocker_recall.total} is below ${thresholds.min_blocker_recall}`);
  }
  if (below(m.must_find_recall, thresholds.min_recall)) {
    failures.push(`must-find recall ${m.must_find_recall.matched}/${m.must_find_recall.total} is below ${thresholds.min_recall}`);
  }
  if (below(m.precision, thresholds.min_precision)) {
    failures.push(`precision ${m.precision.matched}/${m.precision.total} is below ${thresholds.min_precision}`);
  }
  if (!score.verdict.match) failures.push(`verdict ${score.verdict.reported} does not match expected ${score.verdict.expected}`);

  const exitCode = !valid ? 2 : failures.length ? 1 : 0;
  const report = {
    schema_version: 1,
    case: score.case,
    input: rel(o.input),
    source: input.source,
    synthetic: input.synthetic,
    valid,
    errors,
    warnings,
    receipts: input.receipts,
    metrics: score.metrics,
    verdict: score.verdict,
    risk_tier: score.risk_tier,
    matched: score.matched,
    missed: score.missed,
    missed_optional: score.missed_optional,
    unexpected: score.unexpected,
    near_misses: score.near_misses,
    unscored_minor: score.unscored_minor,
    thresholds,
    failures,
    exit_code: exitCode,
  };
  return { exitCode, report, golden };
}

/** Per-expected-finding rows for the table and the markdown summary. */
function rows(report, golden) {
  const found = new Map(report.matched.map((x) => [x.id, x.reported_line]));
  return golden.findings.map((e) => ({
    id: e.id,
    rule: e.rule_id,
    sev: e.severity,
    loc: `${e.file}:${e.line} [${e.line_range[0]}-${e.line_range[1]}]`,
    found: found.has(e.id) ? `✔ line ${found.get(e.id)}` : e.must_find ? "✘ missed" : "– not found (optional)",
  }));
}

const listLine = (items, fmt) => (items.length ? items.map(fmt).join("; ") : "none");
const fmtUnexpected = (u) => `${u.rule_id ?? "?"} ${u.file ?? "?"}:${u.line ?? "?"} (${u.reason})`;
const fmtNear = (n) => `${n.id} reported at line ${n.reported_line}, expected ${n.expected_range[0]}-${n.expected_range[1]}`;

/** Plain-text table for stdout. */
export function renderTable(report, golden) {
  if (report.exit_code === 3) return `Who reviews the reviewer? · config error\n${report.errors.join("\n")}\n`;
  const m = report.metrics;
  const n = (x) => `${x.matched}/${x.total}`.padEnd(6) + pct(x);
  const out = [`Who reviews the reviewer? · case ${report.case} · input ${report.input} (${report.source ?? "none"})`];
  if (report.synthetic) out.push("⚠ SYNTHETIC input: hand-written sample, not a real model result.");
  if (!report.valid) out.push(`⚠ INVALID reviewer output (no valid evidence): ${report.errors.join("; ")}`);
  out.push("",
    `Must-find recall   ${n(m.must_find_recall)}`,
    `Blocker recall     ${n(m.blocker_recall)}`,
    `Overall recall     ${n(m.overall_recall)}`,
    `Precision          ${n(m.precision)}`,
    `Severity agreement ${n(m.severity_agreement)}`,
    `False alarms       ${m.false_alarms}`,
    `Verdict            ${report.verdict.reported} (expected ${report.verdict.expected}) ${report.verdict.match ? "✔" : "✘"}`,
    "");
  const table = rows(report, golden);
  const w = (k, min) => Math.max(min, ...table.map((r) => r[k].length));
  const W = { id: w("id", 2), rule: w("rule", 4), sev: w("sev", 3), loc: w("loc", 8) };
  const line = (r) => `${r.id.padEnd(W.id)}  ${r.rule.padEnd(W.rule)}  ${r.sev.padEnd(W.sev)}  ${r.loc.padEnd(W.loc)}  ${r.found}`;
  if (table.length) {
    out.push(line({ id: "ID", rule: "Rule", sev: "Sev", loc: "Location", found: "Found" }));
    for (const r of table) out.push(line(r));
  } else {
    out.push("Golden set has no expected findings: every BLOCKER/MAJOR finding is a false alarm.");
  }
  out.push("",
    `Unexpected: ${listLine(report.unexpected, fmtUnexpected)}`,
    `Near misses: ${listLine(report.near_misses, fmtNear)}`,
    `Unscored MINOR: ${report.unscored_minor.length}`,
    "",
    report.exit_code === 0 ? "Result: PASS (exit 0)"
      : report.exit_code === 2 ? "Result: NO VALID EVIDENCE (exit 2)"
        : `Result: FAIL (exit 1): ${report.failures.join("; ")}`);
  return out.join("\n") + "\n";
}

/** Slide-ready markdown summary. Model-provided text goes through cell(). */
export function renderMarkdown(report, golden) {
  const m = report.metrics;
  const f = (x) => `${x.matched}/${x.total} (${pct(x)})`;
  const out = ["## Who reviews the reviewer?", "",
    `**Must-find recall:** ${f(m.must_find_recall)} · **Blocker recall:** ${f(m.blocker_recall)} · ` +
    `**Precision:** ${f(m.precision)} · **Verdict:** ${cell(report.verdict.reported, 20)} (expected ${report.verdict.expected}) ${report.verdict.match ? "✔" : "✘"}`,
    ""];
  if (report.synthetic) out.push("> ⚠ **SYNTHETIC sample:** hand-written, not a real model result.", "");
  if (!report.valid) out.push(`> ⚠ **No valid evidence** (exit 2): ${report.errors.map((e) => cell(e, 200)).join("; ")}`, "");
  out.push(`Case \`${cell(report.case, 60)}\` · input \`${cell(report.input, 200)}\` · result **${report.exit_code === 0 ? "PASS" : "FAIL"}** (exit ${report.exit_code})`, "");
  const table = rows(report, golden);
  if (table.length) {
    out.push("| ID | Rule | Severity | Location | Found |", "| --- | --- | --- | --- | --- |");
    for (const r of table) out.push(`| ${r.id} | ${r.rule} | ${r.sev} | \`${cell(r.loc, 200)}\` | ${r.found} |`);
    out.push("");
  }
  out.push("**Missed (must find):**");
  if (report.missed.length) for (const x of report.missed) out.push(`- ${x.id} · ${x.rule_id} · \`${x.file}:${x.line}\` · ${cell(x.description, 200)}`);
  else out.push("- none");
  out.push("", "**Unexpected (lowers precision):**");
  if (report.unexpected.length) for (const u of report.unexpected) out.push(`- ${cell(fmtUnexpected(u), 200)}`);
  else out.push("- none");
  if (report.failures.length) out.push("", `**Failures:** ${report.failures.map((x) => cell(x, 200)).join("; ")}`);
  const r = report.receipts ?? {};
  if (r.kiro_cli_version || r.rules_sha256) {
    out.push("", `Receipts: Kiro CLI \`${cell(r.kiro_cli_version ?? "unknown", 40)}\` · rules sha256 \`${cell(r.rules_sha256 ?? "n/a", 64)}\``);
  }
  out.push("", `_Golden set: eval/golden/${cell(report.case, 60)}/expected.json · scored by scripts/eval-reviewer.mjs. ${FOOTER_TEXT}_`);
  return out.join("\n") + "\n";
}

/** CLI wrapper. */
export function main(argv = process.argv.slice(2)) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      options: {
        input: { type: "string" },
        golden: { type: "string" },
        "steering-dir": { type: "string", default: ".kiro/steering" },
        "min-blocker-recall": { type: "string", default: "1" },
        "min-recall": { type: "string", default: "0" },
        "min-precision": { type: "string", default: "0.5" },
        json: { type: "string" },
        md: { type: "string" },
      },
    }));
  } catch (err) {
    console.log(`::error::eval-reviewer: ${err.message.replace(/[\r\n]/g, " ")}`);
    process.exitCode = 3;
    return { exitCode: 3 };
  }
  const num = (s) => (/^\s*$/.test(s) ? NaN : Number(s));
  const { exitCode, report, golden } = evaluate({
    input: values.input && path.resolve(values.input),
    golden: values.golden && path.resolve(values.golden),
    steeringDir: path.resolve(values["steering-dir"]),
    minBlockerRecall: num(values["min-blocker-recall"]),
    minRecall: num(values["min-recall"]),
    minPrecision: num(values["min-precision"]),
  });

  if (values.json === "-") console.log(JSON.stringify(report, null, 2));
  else {
    if (exitCode !== 3) process.stdout.write(renderTable(report, golden));
    if (values.json) fs.writeFileSync(path.resolve(values.json), JSON.stringify(report, null, 2) + "\n");
  }
  if (values.md && exitCode !== 3) fs.writeFileSync(path.resolve(values.md), renderMarkdown(report, golden));

  // With `--json -` stdout carries only the JSON; status lines go to stderr.
  const log = values.json === "-" ? console.error : console.log;
  log(`eval-reviewer: case=${report.case ?? "unknown"} exit=${exitCode}`);
  for (const e of [...report.errors, ...report.failures]) log(`::error::eval-reviewer: ${e.replace(/[\r\n]/g, " ")}`);
  process.exitCode = exitCode;
  return { exitCode, report };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
