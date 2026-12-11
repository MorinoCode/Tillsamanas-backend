#!/usr/bin/env node
/**
 * P2.1 fixture controls for summarize-run.
 *
 * Case 1: a clean ten-gate run is PASS and runner noise cannot change it.
 * Case 2: incomplete, duplicated, reordered or otherwise changed gate
 * evidence is FAIL, never a false PASS.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EXPECTED_GATES, ROOT, summarizeRun } from "./summarize-run.mjs";
import { computeTreeHash } from "../../../scripts/p02-evidence.mjs";

const work = mkdtempSync(path.join(tmpdir(), "tillsamanas-summary-test-"));
const logPath = path.join(work, "run.log");
const imageIds = path.join(work, "image-ids.txt");
let pass = 0;
let fail = 0;
let caseNo = 0;

function ok(name) {
  pass += 1;
  console.log(`PASS [${++caseNo}] ${name}`);
}
function no(name, error) {
  fail += 1;
  console.log(`FAIL [${++caseNo}] ${name}: ${error.message}`);
}
function test(name, fn) {
  try {
    fn();
    ok(name);
  } catch (error) {
    no(name, error);
  }
}
function writeLog(lines) {
  writeFileSync(logPath, `${lines.join("\n")}\n`, "utf8");
}
function summary(exitCode) {
  return summarizeRun({ logPath, exitCode, imageIdsPath: imageIds, root: ROOT });
}
function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}
function gateLines() {
  return EXPECTED_GATES.map((gate) => `[ci] verify: ${gate}`);
}
function cleanLines() {
  return ["[ci] preflight passed", ...gateLines(), "[ci] all checks passed"];
}

writeFileSync(
  imageIds,
  [
    "# generated 2026-12-06T01:02:03Z",
    "tillsamanas-ci-web sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "tillsamanas-ci-backend sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  ].join("\n") + "\n",
  "utf8",
);

test("clean ten-gate run is PASS and runner noise is invariant", () => {
  writeLog(cleanLines());
  const clean = summary(0);
  assert.equal(clean.result, "PASS");
  assert.deepEqual(clean.gates, EXPECTED_GATES);
  const runSh = readFileSync(path.join(ROOT, "backend/scripts/ci/run.sh"), "utf8");
  const defaultGates = /VERIFY_TESTS:-([^}]+)\}/.exec(runSh)?.[1].split(",") ?? [];
  assert.deepEqual(EXPECTED_GATES, defaultGates);
  assert.deepEqual(clean.skipped, []);
  assert.deepEqual(clean.images, ["tillsamanas-ci-backend", "tillsamanas-ci-web"]);
  assert.equal(clean.treeSha256, computeTreeHash(ROOT).sha256);

  // Unrelated runner lines are ignored; any line beginning with the gate
  // prefix that is not an exact gate is rejected. A noisy skip line is
  // normalized the same way as a clean one.
  writeLog(
    [
      "runner started at 2026-12-09T09:08:07+03:30 elapsed=12ms container=abcdef012345",
      "[ci] verify: test:two-replica",
      "[ci] verify: test:migrations",
      "[ci] verify: test:migrations:db",
      "[ci] verify: test:backup",
      "[ci] verify: test:retention",
      "[ci] verify: test:metrics",
      "[ci] verify: test:e2e:security",
      "[ci] verify: contract:check",
      "[ci] verify: test:mail",
      "[ci] verify: test:dr",
      "[ci] all checks passed",
      "runner finished with image=sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    ],
  );
  assert.equal(json(clean), json(summary(0)));

  const skip = "RESULT=SKIP reason=backup unavailable at 2026-12-06T01:02:03Z temp=/tmp/run-a";
  writeLog([...cleanLines(), skip]);
  const cleanSkip = summary(0);
  assert.equal(cleanSkip.result, "FAIL");
  assert.equal(cleanSkip.skipped.length, 1);

  writeLog([
    ...cleanLines(),
    "RESULT=SKIP reason=backup unavailable at 2026-12-07T09:08:07Z " +
      "temp=C:\\Users\\runner\\AppData\\Local\\Temp\\run-b duration_ms=4321 " +
      "container=0123456789ab DB_PASSWORD=temporary-pass " +
      "image=sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
  ]);
  const noisySkip = summary(0);
  assert.deepEqual(noisySkip.skipped, cleanSkip.skipped);
  assert.equal(noisySkip.result, "FAIL");
});

test("incomplete, duplicate, reordered or changed evidence is FAIL", () => {
  const clean = cleanLines();
  writeLog(clean);
  const baseline = summary(0);
  assert.equal(baseline.result, "PASS");

  writeLog(["[ci] all checks passed"]);
  assert.equal(summary(0).result, "FAIL");

  writeLog([...gateLines().slice(0, -1), gateLines().at(-1), gateLines().at(-1), "[ci] all checks passed"]);
  assert.equal(summary(0).result, "FAIL");

  writeLog([...gateLines()].reverse().concat("[ci] all checks passed"));
  assert.equal(summary(0).result, "FAIL");

  writeLog(["[ci] all checks passed", ...gateLines()]);
  assert.equal(summary(0).result, "FAIL");

  writeLog(clean.map((line) => (line === "[ci] verify: test:mail" ? "[ci] verify: test:mail-v2" : line)));
  assert.equal(summary(0).result, "FAIL");

  writeLog(clean.map((line) => (line === "[ci] verify: test:mail" ? "[ci] verify: test:mail FAILED" : line)));
  assert.equal(summary(0).result, "FAIL");

  writeLog([...clean, "[ci] verify: test:dr FAILED"]);
  assert.equal(summary(0).result, "FAIL");

  writeLog(["[ci] verify: test:dr FAILED", ...clean]);
  assert.equal(summary(0).result, "FAIL");

  writeLog(clean);
  assert.equal(summary(1).result, "FAIL");

  writeLog([...clean, "RESULT=SKIP reason=mail provider unavailable"]);
  assert.equal(summary(0).result, "FAIL");
});

rmSync(work, { recursive: true, force: true });
const result = fail === 0 ? "PASS" : "FAIL";
console.log(`SUMMARY cases=${caseNo} pass=${pass} fail=${fail} RESULT=${result}`);
process.exitCode = fail === 0 ? 0 : 1;
