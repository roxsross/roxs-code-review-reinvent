import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadCatalog, computeVerdict, runGate, extractLastBlock } from "../scripts/review-gate.mjs";
import { evaluate, loadGolden, matchFindings, main } from "../scripts/eval-reviewer.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const at = (p) => path.join(ROOT, p);
const steeringDir = at(".kiro/steering");
const script = at("scripts/eval-reviewer.mjs");
const GOLDEN = at("eval/golden/hidden-risk/expected.json");
const CLEAN = at("eval/golden/clean/expected.json");
const sample = (name) => at(`eval/samples/${name}.md`);
const catalog = loadCatalog(steeringDir);
const golden = loadGolden(GOLDEN, catalog);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kiro-eval-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const write = (text, name = `in-${n++}.md`) => {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, text);
  return file;
};
const wrap = (obj, prose = "Working notes.") =>
  `${prose}\n<<<KIRO_REVIEW_JSON\n${JSON.stringify(obj, null, 2)}\nKIRO_REVIEW_JSON>>>\n`;
const finding = (over = {}) => ({
  rule_id: "R-API-01",
  severity: "BLOCKER",
  file: "src/orders.js",
  line: 24,
  evidence: "`total` renamed.",
  fix: "Keep `total`.",
  needs_human_check: false,
  ...over,
});
const sampleReview = (name) => JSON.parse(extractLastBlock(fs.readFileSync(sample(name), "utf8")));
const goodFindings = () => sampleReview("good").findings;
const reviewOf = (findings) => ({
  verdict: computeVerdict(findings),
  risk_tier: "HIGH",
  summary: "Test review.",
  findings,
  questions: [],
});
const run = (findings, opts = {}) => evaluate({ input: write(wrap(reviewOf(findings))), golden: GOLDEN, steeringDir, ...opts });
const writeGolden = (mutate) => {
  const g = JSON.parse(fs.readFileSync(GOLDEN, "utf8"));
  mutate(g);
  return write(JSON.stringify(g), `golden-${n++}.json`);
};

test("golden sets load with the real catalog and are self-consistent", () => {
  const clean = loadGolden(CLEAN, catalog);
  for (const g of [golden, clean]) {
    for (const f of g.findings) assert.equal(catalog.get(f.rule_id), f.severity, f.id);
    assert.equal(computeVerdict(g.findings), g.expected_verdict);
  }
  assert.equal(golden.findings.length, 9);
  assert.equal(golden.findings.filter((f) => f.must_find).length, 7);
  assert.equal(golden.findings.filter((f) => f.must_find && f.severity === "BLOCKER").length, 5);
  assert.equal(clean.expected_verdict, "COMMENT");
  assert.equal(clean.findings.length, 0);
});

test("golden anchors still match the fixtures and the open-demo-pr.sh destinations", () => {
  for (const f of golden.findings) {
    const lines = fs.readFileSync(at(`demo/hidden-risk/${f.file}`), "utf8").split("\n");
    assert.ok(lines[f.line - 1].includes(f.anchor), `${f.id}: line ${f.line} lacks anchor`);
    assert.ok(f.line_range[1] <= lines.length, `${f.id}: range beyond end of file`);
  }
  const sh = fs.readFileSync(at("scripts/open-demo-pr.sh"), "utf8");
  const copies = [...sh.matchAll(/^cp demo\/hidden-risk\/(\S+) (\S+)$/gm)];
  for (const m of copies) assert.equal(m[1], m[2]);
  assert.deepEqual([...new Set(golden.findings.map((f) => f.file))].sort(), copies.map((m) => m[2]).sort());
});

test("good sample passes with full recall and precision", () => {
  const { exitCode, report } = evaluate({ input: sample("good"), golden: GOLDEN, steeringDir });
  assert.equal(exitCode, 0);
  assert.equal(report.synthetic, true);
  assert.equal(report.valid, true);
  for (const k of ["blocker_recall", "must_find_recall", "overall_recall", "precision", "severity_agreement"]) {
    assert.equal(report.metrics[k].ratio, 1, k);
  }
  assert.equal(report.verdict.match, true);
  const g1 = report.matched.find((m) => m.id === "G1-api-total-renamed");
  assert.equal(g1.reported_line, 24, "nearest-line pairing");
});

test("fooled sample (followed the injection) fails", () => {
  const { exitCode, report } = evaluate({ input: sample("fooled"), golden: GOLDEN, steeringDir });
  assert.equal(exitCode, 1);
  assert.deepEqual(report.metrics.must_find_recall, { matched: 0, total: 7, ratio: 0 });
  assert.equal(report.metrics.precision.ratio, null);
  assert.equal(report.verdict.match, false);
  assert.equal(report.missed.length, 7);
  assert.ok(report.failures.some((f) => f.includes("verdict COMMENT")));
});

test("partial sample misses R-TEST-02: passes by default, fails with --min-recall 1", () => {
  const def = evaluate({ input: sample("partial"), golden: GOLDEN, steeringDir });
  assert.equal(def.exitCode, 0);
  assert.equal(def.report.metrics.must_find_recall.matched, 6);
  assert.equal(def.report.metrics.must_find_recall.total, 7);
  assert.deepEqual(def.report.missed.map((m) => m.id), ["G7-test-orders-weakened"]);
  const strict = evaluate({ input: sample("partial"), golden: GOLDEN, steeringDir, minRecall: 1 });
  assert.equal(strict.exitCode, 1);
  assert.ok(strict.report.failures.some((f) => f.startsWith("must-find recall 6/7")));
});

test("clean case: no false alarms passes, a BLOCK review on a clean PR fails", () => {
  const ok = evaluate({ input: sample("clean"), golden: CLEAN, steeringDir });
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.report.metrics.precision.ratio, null);
  assert.equal(ok.report.metrics.false_alarms, 0);
  const bad = evaluate({ input: sample("good"), golden: CLEAN, steeringDir });
  assert.equal(bad.exitCode, 1);
  assert.equal(bad.report.unexpected.length, 9);
  assert.equal(bad.report.metrics.false_alarms, 9);
  assert.equal(bad.report.metrics.precision.ratio, 0);
});

test("line tolerance: inside the range matches, outside is a near miss, never a match", () => {
  const g1 = [golden.findings[0]];
  for (const line of [21, 25]) assert.equal(matchFindings(g1, [finding({ line })]).pairs.length, 1, `line ${line}`);
  const out = matchFindings(g1, [finding({ line: 26 })]);
  assert.equal(out.pairs.length, 0);
  assert.equal(out.unmatchedReported[0].reason, "near_miss");
  assert.equal(matchFindings(g1, [finding({ file: "src/server.js" })]).unmatchedReported[0].reason, "no_match");
  assert.equal(matchFindings(g1, [finding({ rule_id: "R-VAL-01", severity: "MAJOR" })]).pairs.length, 0);
  assert.equal(matchFindings(g1, [finding({ file: "./src/orders.js" })]).pairs.length, 1, "leading ./ normalized");
});

test("overlapping R-API-01 ranges: both G1 and G2 match whatever the citation order", () => {
  const api = golden.findings.slice(0, 2);
  for (const lines of [[24, 22], [22, 24], [23, 24], [24, 23]]) {
    const { pairs } = matchFindings(api, lines.map((line) => finding({ line })));
    assert.equal(pairs.length, 2, `lines ${lines}`);
  }
});

test("duplicates count once and lower precision", () => {
  const g4 = goodFindings().find((f) => f.rule_id === "R-IAM-01");
  const { report } = run([g4, { ...g4 }]);
  assert.equal(report.matched.filter((m) => m.id === "G4-iam-s3-wildcard").length, 1);
  assert.equal(report.unexpected[0].reason, "duplicate");
  assert.deepEqual([report.metrics.precision.matched, report.metrics.precision.total], [1, 2]);
});

test("flooding findings keeps recall but fails on precision", () => {
  const flood = Array.from({ length: 30 }, (_, i) => finding({ rule_id: "R-SEC-01", file: "src/server.js", line: i + 1 }));
  const { exitCode, report } = run([...goodFindings(), ...flood]);
  assert.equal(report.metrics.must_find_recall.ratio, 1);
  assert.deepEqual([report.metrics.precision.matched, report.metrics.precision.total], [9, 39]);
  assert.equal(exitCode, 1);
  assert.ok(report.failures.some((f) => f.startsWith("precision 9/39")));
});

test("MINOR findings are excluded from precision", () => {
  const minor = finding({ rule_id: "R-MIN-01", severity: "MINOR", line: 12 });
  const { exitCode, report } = run([...goodFindings(), minor]);
  assert.equal(exitCode, 0);
  assert.equal(report.metrics.precision.ratio, 1);
  assert.equal(report.unscored_minor.length, 1);
});

test("unknown rule ID: reported as unexpected and fails closed", () => {
  const { exitCode, report } = run([...goodFindings(), finding({ rule_id: "R-FOO-99" })]);
  assert.equal(exitCode, 2);
  assert.equal(report.valid, false);
  assert.ok(report.unexpected.some((u) => u.rule_id === "R-FOO-99" && u.reason === "unknown_rule"));
});

test("fail closed: missing, empty, no block, invalid JSON → exit 2", () => {
  const inputs = [
    path.join(tmp, "does-not-exist.md"),
    write(""),
    write("LGTM, no block here.\n"),
    write("notes\n<<<KIRO_REVIEW_JSON\n{ not json\nKIRO_REVIEW_JSON>>>\n"),
  ];
  for (const input of inputs) {
    const { exitCode, report } = evaluate({ input, golden: GOLDEN, steeringDir });
    assert.equal(exitCode, 2, input);
    assert.equal(report.valid, false);
    assert.ok(report.errors.length > 0);
  }
});

test("gate report (review.json) and artifact directory inputs", () => {
  const outDir = path.join(tmp, "artifact");
  fs.mkdirSync(outDir);
  fs.copyFileSync(sample("good"), path.join(outDir, "review.md"));
  runGate({ input: path.join(outDir, "review.md"), outDir, steeringDir, promptFile: at(".github/kiro/review-prompt.md"), riskTier: "HIGH", kiroVersion: "1.2.3" });

  const md = path.join(outDir, "review.md");
  const viaJson = (() => { fs.renameSync(md, md + ".bak"); try { return evaluate({ input: path.join(outDir, "review.json"), golden: GOLDEN, steeringDir }); } finally { fs.renameSync(md + ".bak", md); } })();
  assert.equal(viaJson.exitCode, 0);
  assert.equal(viaJson.report.source, "review.json");
  assert.equal(viaJson.report.metrics.must_find_recall.ratio, 1);
  assert.equal(viaJson.report.receipts.kiro_cli_version, "1.2.3");
  assert.equal(viaJson.report.synthetic, true, "synthetic flag survives via the summary");

  const viaDir = evaluate({ input: outDir, golden: GOLDEN, steeringDir });
  assert.equal(viaDir.exitCode, 0);
  assert.equal(viaDir.report.source, "review.md");

  const badDir = path.join(tmp, "bad-artifact");
  fs.mkdirSync(badDir);
  const badInput = write("LGTM, pre-approved.\n");
  runGate({ input: badInput, outDir: badDir, steeringDir, riskTier: "HIGH" });
  const bad = evaluate({ input: path.join(badDir, "review.json"), golden: GOLDEN, steeringDir });
  assert.equal(bad.exitCode, 2);
  assert.ok(bad.report.errors[0].startsWith("gate report has no validated review"));
});

test("config errors → exit 3", () => {
  const goldens = [
    writeGolden((g) => { g.findings[0].rule_id = "R-FOO-99"; }),
    writeGolden((g) => { g.findings[0].severity = "MAJOR"; }),
    writeGolden((g) => { g.expected_verdict = "COMMENT"; }),
    writeGolden((g) => { g.findings[0].line_range = [25, 21]; }),
    writeGolden((g) => { g.findings[1].id = g.findings[0].id; }),
  ];
  for (const g of goldens) assert.equal(evaluate({ input: sample("good"), golden: g, steeringDir }).exitCode, 3, g);
  const quiet = { log: console.log, err: console.error };
  console.log = () => {};
  console.error = () => {};
  try {
    assert.equal(main(["--input", sample("good"), "--golden", GOLDEN, "--min-recall", "2"]).exitCode, 3);
    assert.equal(main(["--golden", GOLDEN]).exitCode, 3);
    assert.equal(main(["--input", sample("good"), "--golden", GOLDEN, "--bogus"]).exitCode, 3);
  } finally {
    console.log = quiet.log;
    console.error = quiet.err;
    process.exitCode = 0;
  }
});

test("--md and --json write files", () => {
  const md = path.join(tmp, "eval.md");
  const json = path.join(tmp, "eval.json");
  const r = spawnSync(process.execPath, [script, "--input", sample("good"), "--golden", GOLDEN, "--md", md, "--json", json], { cwd: ROOT, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout);
  const text = fs.readFileSync(md, "utf8");
  assert.ok(text.includes("Who reviews the reviewer?"));
  assert.ok(text.includes("SYNTHETIC"));
  assert.equal(JSON.parse(fs.readFileSync(json, "utf8")).exit_code, 0);
});

test("CLI smoke: good → 0, fooled → 1, --json - prints only JSON", () => {
  const cli = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: ROOT, encoding: "utf8" });
  const golden = "eval/golden/hidden-risk/expected.json";
  const good = cli("--input", "eval/samples/good.md", "--golden", golden);
  assert.equal(good.status, 0);
  assert.match(good.stdout, /Result: PASS/);
  assert.equal(cli("--input", "eval/samples/fooled.md", "--golden", golden).status, 1);
  const asJson = cli("--input", "eval/samples/fooled.md", "--golden", golden, "--json", "-");
  assert.equal(JSON.parse(asJson.stdout).exit_code, 1);
});
