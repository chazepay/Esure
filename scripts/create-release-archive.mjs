import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const lockfilePaths = [
  "esure-backend/package-lock.json",
  "esure-cli/package-lock.json",
  "esure-frontend/package-lock.json",
];

function sha256(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function git(repoRoot, args, options = {}) {
  return execFileSync("git", args, { cwd: repoRoot, stdio: ["ignore", "pipe", "ignore"], ...options });
}

export function createReleaseArchive({
  repoRoot = process.cwd(),
  outputDir = resolve(repoRoot, "release-artifacts"),
  ref = "HEAD",
}) {
  const commit = git(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], {
    encoding: "utf8",
  }).trim();
  const tree = git(repoRoot, ["rev-parse", `${commit}^{tree}`], { encoding: "utf8" }).trim();
  const packageJson = JSON.parse(git(repoRoot, ["show", `${commit}:package.json`], { encoding: "utf8" }));
  const version = String(packageJson.version);
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error("Root package.json must contain a valid semantic version.");
  }

  const shortCommit = commit.slice(0, 12);
  const archiveName = `esure-${version}-${shortCommit}.tar.gz`;
  const archivePrefix = `Esure-${version}-${shortCommit}/`;
  const tar = git(repoRoot, ["archive", "--format=tar", `--prefix=${archivePrefix}`, commit], {
    maxBuffer: 512 * 1024 * 1024,
  });
  const archive = gzipSync(tar, { level: 9, mtime: 0 });
  const provenance = {
    schemaVersion: 1,
    artifact: {
      file: archiveName,
      sha256: sha256(archive),
    },
    source: { ref, commit, tree },
    package: { name: packageJson.name, version },
    inputs: {
      lockfiles: Object.fromEntries(
        lockfilePaths.map((filePath) => [
          filePath,
          sha256(git(repoRoot, ["show", `${commit}:${filePath}`])),
        ]),
      ),
    },
  };

  mkdirSync(outputDir, { recursive: true });
  const archivePath = resolve(outputDir, archiveName);
  const checksumPath = `${archivePath}.sha256`;
  const provenancePath = `${archivePath}.provenance.json`;
  writeFileSync(archivePath, archive);
  writeFileSync(checksumPath, `${provenance.artifact.sha256.slice(7)}  ${archiveName}\n`);
  writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`);

  return { archivePath, checksumPath, provenancePath };
}

function parseArgs(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (!["--ref", "--repo-root", "--output-dir"].includes(key) || !args[index + 1]) {
      throw new Error(`Unknown or incomplete option: ${key}`);
    }
    const optionName = key.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (options[optionName] !== undefined) throw new Error(`Duplicate option: ${key}`);
    options[optionName] = args[index + 1];
    index += 1;
  }
  if (options.repoRoot) options.repoRoot = resolve(options.repoRoot);
  if (options.outputDir) options.outputDir = resolve(options.outputDir);
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = createReleaseArchive(parseArgs(process.argv.slice(2)));
    for (const artifactPath of Object.values(result)) console.log(artifactPath);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}