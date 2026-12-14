/**
 * Deterministic whole-tree digest used by the CI run summarizer.
 *
 * This is the same algorithm and exclusion set that the retired pre-Git
 * `scripts/p02-evidence.mjs` used, so existing summaries keep the same
 * `treeSha256` values without depending on the removed workspace script.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const ATTESTATION_REL = "backend/docs/EXECUTION_LOG.md";
export const TREE_ALGORITHM =
  "sha256(concat(byteSortPosixPath, NUL, fileSha256, NUL))";
const TREE_EXCLUDED_DIRS = new Set([
  "node_modules",
  ".git",
  ".ci",
  "snapshots",
  "evidence",
  "dist",
  ".next",
  ".pgdata",
  "uploads",
  "backups",
  ".drill",
  ".e2e-mail",
  "test-results",
  "playwright-report",
]);

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");
const posix = (value) => value.split(path.sep).join("/");
const byteSort = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const fail = (message) => {
  throw new Error(message);
};

function isExcludedDir(rel) {
  const name = rel.split("/").pop();
  return TREE_EXCLUDED_DIRS.has(name) || rel === "evidence";
}

function isExcludedFile(rel) {
  const name = rel.split("/").pop();
  if (rel === ATTESTATION_REL || rel.startsWith("evidence/")) return true;
  if (/^security\/npm-audit-[^/]+\.json$/.test(rel)) return true;
  if (/^\.env(?:$|\.)/.test(name)) return true;
  if (/\.(?:log|key|pem)$/i.test(name)) return true;
  if (/^preview-.*\.png$/i.test(name)) return true;
  return false;
}

function walk(dir, prefix = "", files = []) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    byteSort(a.name, b.name),
  );
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(dir, entry.name);
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) fail(`symlink in tree: ${rel}`);
    if (entry.isDirectory()) {
      if (!isExcludedDir(rel)) walk(abs, rel, files);
      continue;
    }
    if (!entry.isFile() || isExcludedFile(rel)) continue;
    files.push({
      path: posix(rel),
      sha256: sha256(readFileSync(abs)),
      bytes: stat.size,
    });
  }
  return files;
}

function digestTree(files) {
  const records = files
    .map((entry) => `${entry.path}\0${entry.sha256}\0`)
    .sort(byteSort);
  return sha256(Buffer.concat(records.map((record) => Buffer.from(record, "utf8"))));
}

export function computeTreeHash(root = ROOT) {
  const files = walk(root).sort((a, b) => byteSort(a.path, b.path));
  return {
    algorithm: TREE_ALGORITHM,
    sha256: digestTree(files),
    fileCount: files.length,
    excludes: [
      ATTESTATION_REL,
      "evidence/",
      "security/npm-audit-*.json",
      "node_modules/",
      ".git/",
      ".ci/",
      "snapshots/",
      "backend/dist/",
      "website/.next/",
      "backend/.pgdata/",
      "backend/uploads/",
      "backend/backups/",
      "backend/.drill/",
      "backend/.e2e-mail/",
      ".env*",
      "*.log",
      "preview-*.png",
    ],
    files,
  };
}
