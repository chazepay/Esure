import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createReleaseArchive } from "./create-release-archive.mjs";

const lockfilePaths = [
  "esure-backend/package-lock.json",
  "esure-cli/package-lock.json",
  "esure-frontend/package-lock.json",
];

function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function git(repoRoot, ...args) {
  execFileSync("git", args, { cwd: repoRoot, stdio: "ignore" });
}

test("release artifacts are reproducible and record source and lockfile hashes", (context) => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "esure-release-archive-"));
  context.after(() => rmSync(tempRoot, { recursive: true, force: true }));
  const repoRoot = path.join(tempRoot, "repo");
  mkdirSync(repoRoot);
  writeFileSync(
    path.join(repoRoot, "package.json"),
    JSON.stringify({ name: "esure-monorepo", version: "0.1.0" }),
  );
  writeFileSync(path.join(repoRoot, "README.md"), "Tracked source fixture\n");
  for (const lockfilePath of lockfilePaths) {
    const absolutePath = path.join(repoRoot, lockfilePath);
    mkdirSync(path.dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, `fixture lockfile: ${lockfilePath}\n`);
  }
  git(repoRoot, "init", "-q");
  git(repoRoot, "config", "user.name", "Release archive test");
  git(repoRoot, "config", "user.email", "release-archive-test@example.invalid");
  git(repoRoot, "add", ".");
  git(repoRoot, "commit", "-q", "-m", "release archive fixture");

  const outputDirs = [path.join(tempRoot, "first"), path.join(tempRoot, "second")];
  for (const outputDir of outputDirs) createReleaseArchive({ repoRoot, outputDir, ref: "HEAD" });

  const firstFiles = readdirSync(outputDirs[0]).sort();
  assert.equal(firstFiles.length, 3);
  assert.deepEqual(readdirSync(outputDirs[1]).sort(), firstFiles);
  for (const fileName of firstFiles) {
    assert.deepEqual(
      readFileSync(path.join(outputDirs[0], fileName)),
      readFileSync(path.join(outputDirs[1], fileName)),
      `${fileName} should be byte-for-byte reproducible`,
    );
  }

  const archiveName = firstFiles.find((fileName) => fileName.endsWith(".tar.gz"));
  const archive = readFileSync(path.join(outputDirs[0], archiveName));
  assert.equal(archive.readUInt32LE(4), 0, "gzip timestamp should be normalized");
  const tarContents = gunzipSync(archive).toString("utf8");
  assert.match(tarContents, /Esure-0\.1\.0-[a-f0-9]{12}\/package\.json/);
  for (const lockfilePath of lockfilePaths) assert.ok(tarContents.includes(lockfilePath));
  const sidecar = readFileSync(path.join(outputDirs[0], `${archiveName}.sha256`), "utf8");
  const provenance = JSON.parse(
    readFileSync(path.join(outputDirs[0], `${archiveName}.provenance.json`), "utf8"),
  );
  assert.equal(sidecar, `${hash(archive)}  ${archiveName}\n`);
  assert.equal(provenance.artifact.sha256, `sha256:${hash(archive)}`);
  assert.equal(provenance.source.commit, execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim());
  for (const lockfilePath of lockfilePaths) {
    assert.equal(
      provenance.inputs.lockfiles[lockfilePath],
      `sha256:${hash(readFileSync(path.join(repoRoot, lockfilePath)))}`,
    );
  }
  assert.equal("generatedAt" in provenance, false);
});

test("invalid refs fail without creating release artifacts", (context) => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "esure-release-invalid-ref-"));
  context.after(() => rmSync(tempRoot, { recursive: true, force: true }));
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  assert.throws(() => createReleaseArchive({ repoRoot, outputDir: tempRoot, ref: "missing-release-ref" }));
  assert.deepEqual(readdirSync(tempRoot), []);
});