#!/usr/bin/env node
/**
 * Deterministic summary of one `run.sh all` log.
 *
 * The summary intentionally keeps only evidence that can change the verdict:
 *   - `[ci] verify: <name>` gate lines, in execution order,
 *   - whether `[ci] all checks passed` was printed,
 *   - every `RESULT=SKIP` line,
 *   - image repository names from `.ci/image-ids.txt`,
 *   - the live source-tree digest from `scripts/p02-evidence.mjs`.
 *
 * A PASS requires the exact expected gates, each once and in order, exactly
 * one completion marker after the last gate, exit code 0, and no skip line.
 * Timestamps, durations, temp paths, container IDs, temporary passwords and
 * image digests are normalized away.
 *
 * Usage:
 *   node backend/scripts/ci/summarize-run.mjs \
 *     --log .ci/logs/run-repeat-1.log --exit-code 0 \
 *     --out .ci/logs/run-repeat-1.summary.json
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeTreeHash } from "../../../scripts/p02-evidence.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, "../../..");
export const SCHEMA = "tillsamanas-ci-run-summary/v1";
export const EXPECTED_GATES = [
  "test:two-replica",
  "test:migrations",
  "test:migrations:db",
  "test:backup",
  "test:retention",
  "test:metrics",
  "test:e2e:security",
  "contract:check",
  "test:mail",
  "test:dr",
];
const GATE_RE = /^\[ci\] verify: (\S+)$/;
const COMPLETE_RE = /^\[ci\] all checks passed$/;
const SKIP_RE = /^RESULT=SKIP(?:\s|$)/;

function fail(message) {
  throw new Error(message);
}

function readText(file, label) {
  if (!existsSync(file)) fail(`missing ${label}: ${file}`);
  return readFileSync(file, "utf8").replace(/\r\n/g, "\n");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeEvidence(line, root) {
  const rootPosix = root.split(path.sep).join("/");
  const temp = tmpdir();
  const tempPosix = temp.split(path.sep).join("/");
  let out = String(line).replace(/\r$/, "").trimEnd();

  // Absolute workspace/temp paths are runner-specific.
  for (const value of [root, rootPosix, temp, tempPosix]) {
    if (value) out = out.replace(new RegExp(escapeRegExp(value), "g"), value === temp || value === tempPosix ? "<tmp>" : "<repo>");
  }
  out = out.replace(/[A-Za-z]:[\\/][^\s"']*?[\\/](?:Temp|tmp)[\\/][^\s"']*/g, "<tmp>");
  out = out.replace(/\/tmp\/[^\s"']+/g, "<tmp>");

  // A skip reason may carry this noise; gate lines normally do not. Remove
  // the whole field, not just its value, so an added noisy field cannot make
  // two otherwise identical runs look different.
  out = out.replace(
    /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g,
    "",
  );
  out = out.replace(/\b(?:duration_ms|duration|elapsed)\s*[=:]\s*\d+(?:\.\d+)?\s*(?:ms|s)?\b/gi, "");
  out = out.replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g, "");
  out = out.replace(/\b(?:image|container(?:[_\s-]?id)?)\s*[=:]\s*(?:sha256:)?[0-9a-f]{12,64}\b/gi, "");
  out = out.replace(/\bsha256:[0-9a-f]{64}\b/gi, "");
  out = out.replace(/\b[0-9a-f]{12,64}\b/g, "");
  out = out.replace(
    /\b[A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN)\s*[=:]\s*\S+/gi,
    "",
  );
  return out.replace(/[ \t]{2,}/g, " ").trimEnd();
}

export function summarizeRun({
  logPath,
  exitCode,
  imageIdsPath = path.join(ROOT, ".ci/image-ids.txt"),
  root = ROOT,
  expectedGates = EXPECTED_GATES,
}) {
  if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) {
    fail(`exit code must be an integer from 0 to 255, got ${exitCode}`);
  }
  if (!Array.isArray(expectedGates) || expectedGates.length === 0) {
    fail("expected gates must be a non-empty array");
  }
  if (new Set(expectedGates).size !== expectedGates.length) {
    fail("expected gates must be unique");
  }

  const raw = readText(logPath, "run log");
  const events = [];
  let malformedGates = 0;
  for (const line of raw.split("\n")) {
    if (line.startsWith("[ci] verify:")) {
      const gate = GATE_RE.exec(line);
      if (!gate) {
        malformedGates += 1;
        continue;
      }
      events.push({ kind: "gate", name: gate[1] });
      continue;
    }
    if (COMPLETE_RE.test(line)) {
      events.push({ kind: "complete" });
      continue;
    }
    if (SKIP_RE.test(line)) {
      events.push({ kind: "skip", line: normalizeEvidence(line, root) });
    }
  }

  const gates = events.filter((event) => event.kind === "gate").map((event) => event.name);
  const skipped = events.filter((event) => event.kind === "skip").map((event) => event.line);
  const completions = events.filter((event) => event.kind === "complete").length;
  const exactGates =
    gates.length === expectedGates.length &&
    gates.every((gate, index) => gate === expectedGates[index]);
  const uniqueGates = new Set(gates).size === gates.length;
  const completionAfterGates =
    completions === 1 && events.length > 0 && events[events.length - 1].kind === "complete";
  const result =
    exitCode === 0 &&
    exactGates &&
    uniqueGates &&
    completionAfterGates &&
    malformedGates === 0 &&
    skipped.length === 0
      ? "PASS"
      : "FAIL";

  const imageText = readText(imageIdsPath, "image ID file");
  const images = new Set();
  for (const line of imageText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const fields = trimmed.split(/\s+/);
    if (fields.length !== 2) fail(`malformed image ID line: ${trimmed}`);
    images.add(fields[0]);
  }
  if (images.size === 0) fail("image ID file contains no images");

  const tree = computeTreeHash(root);
  return {
    schema: SCHEMA,
    result,
    exitCode,
    gates,
    skipped,
    images: [...images].sort(),
    treeSha256: tree.sha256,
    treeFiles: tree.fileCount,
  };
}

function parseArgs(argv) {
  const options = { log: null, exitCode: null, out: null };
  const names = { "--log": "log", "--exit-code": "exitCode", "--out": "out" };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    const [flag, inline] = raw.split(/=(.*)/s, 2);
    const key = names[flag];
    if (!key) fail(`unknown argument: ${raw}`);
    if (options[key] !== null) fail(`duplicate argument: ${flag}`);
    const value = inline === undefined ? argv[++index] : inline;
    if (value === undefined || value === "") fail(`missing value for ${flag}`);
    options[key] = value;
  }
  if (options.log === null || options.exitCode === null || options.out === null) {
    fail("usage: summarize-run.mjs --log <file> --exit-code <0-255> --out <file>");
  }
  const exitCode = Number(options.exitCode);
  if (!/^\d+$/.test(options.exitCode) || !Number.isInteger(exitCode) || exitCode > 255) {
    fail(`--exit-code must be an integer from 0 to 255, got ${options.exitCode}`);
  }
  return { ...options, exitCode };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const summary = summarizeRun({
    logPath: path.resolve(options.log),
    exitCode: options.exitCode,
    imageIdsPath: path.join(ROOT, ".ci/image-ids.txt"),
    root: ROOT,
  });
  const out = path.resolve(options.out);
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  console.log(
    `SUMMARY result=${summary.result} exit=${summary.exitCode} gates=${summary.gates.length} ` +
      `skipped=${summary.skipped.length} images=${summary.images.length} ` +
      `tree=${summary.treeSha256} files=${summary.treeFiles}`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`SUMMARY FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
