/**
 * Suite file schema and loader (Issue #3).
 *
 * A suite file is a YAML or JSON document that lists scenario entries by
 * relative path (resolved against the suite file's own directory) or by
 * bundled scenario ID.  Every entry is validated before any network access.
 *
 * Schema (YAML example):
 *
 *   schemaVersion: 1
 *   name: My regression suite          # optional
 *   description: Optional description  # optional
 *   entries:
 *     - id: xlm-payment                     # bundled scenario ID
 *     - path: ./scenarios/my-scenario.yaml   # relative path to a scenario file
 *     - path: ../shared/other.json
 *
 * Rules:
 *   - Either `id` or `path` must be present on each entry (not both).
 *   - `path` values must be relative (not absolute) and must not be URLs.
 *   - Duplicate IDs / resolved paths are rejected before execution.
 *   - Maximum 50 entries per suite (matches MAX_SUITE_SIZE in cli.ts).
 *
 * No external schema-validation library is used — the CLI only depends on
 * `yaml` and `@esure/backend` (which carries ajv internally).
 */

import { readFile as readFileAsync } from "node:fs/promises";
import { resolve, dirname, isAbsolute, extname } from "node:path";
import { parse as parseYaml } from "yaml";

export const SUITE_SCHEMA_VERSION = 1;
export const SUITE_MAX_ENTRIES = 50;
export const SUITE_MAX_FILE_BYTES = 32_768; // 32 KB

// ─── Types ────────────────────────────────────────────────────────────────────

/** Fully-resolved entry after validation. */
export type ResolvedSuiteEntry =
  | { kind: "id"; id: string; continueOnFailure: boolean }
  | { kind: "path"; resolvedPath: string; continueOnFailure: boolean };

export interface ParsedSuite {
  name?: string;
  description?: string;
  entries: ResolvedSuiteEntry[];
}

export class SuiteValidationError extends Error {
  constructor(readonly issues: string[]) {
    super("Suite definition is invalid.");
    this.name = "SuiteValidationError";
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

// ─── Parser ───────────────────────────────────────────────────────────────────

/**
 * Parse and validate a suite file.
 *
 * `suiteFilePath` must be an absolute path and is used to resolve relative
 * `path` entries against the suite file's own directory.
 */
export function parseSuiteContent(
  raw: string,
  format: "json" | "yaml",
  suiteFilePath: string,
): ParsedSuite {
  if (Buffer.byteLength(raw, "utf8") > SUITE_MAX_FILE_BYTES) {
    throw new SuiteValidationError([`suite file exceeds ${SUITE_MAX_FILE_BYTES} bytes`]);
  }

  let parsed: unknown;
  try {
    parsed = format === "json"
      ? JSON.parse(raw)
      : parseYaml(raw, { maxAliasCount: 0, uniqueKeys: true });
  } catch {
    throw new SuiteValidationError([`suite file is not valid ${format.toUpperCase()}`]);
  }

  const issues: string[] = [];

  if (!isRecord(parsed)) {
    throw new SuiteValidationError(["suite file must be a JSON/YAML object"]);
  }

  // schemaVersion
  if (parsed["schemaVersion"] !== 1) {
    issues.push(`/schemaVersion must be 1 (got ${JSON.stringify(parsed["schemaVersion"])})`);
  }

  // optional name
  if (parsed["name"] !== undefined && typeof parsed["name"] !== "string") {
    issues.push("/name must be a string");
  }
  if (typeof parsed["name"] === "string" && (parsed["name"].length < 1 || parsed["name"].length > 120)) {
    issues.push("/name must be between 1 and 120 characters");
  }

  // optional description
  if (parsed["description"] !== undefined && typeof parsed["description"] !== "string") {
    issues.push("/description must be a string");
  }

  // entries
  if (!Array.isArray(parsed["entries"])) {
    issues.push("/entries must be an array");
    throw new SuiteValidationError(issues);
  }

  const rawEntries = parsed["entries"] as unknown[];

  if (rawEntries.length === 0) {
    issues.push("/entries must contain at least one entry");
  }
  if (rawEntries.length > SUITE_MAX_ENTRIES) {
    issues.push(`/entries exceeds the maximum of ${SUITE_MAX_ENTRIES} entries`);
  }

  if (issues.length > 0) throw new SuiteValidationError(issues);

  const suiteDir = dirname(suiteFilePath);
  const resolved: ResolvedSuiteEntry[] = [];
  const seenKeys = new Set<string>();

  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];
    const pos = `entry ${i + 1}`;

    if (!isRecord(entry)) {
      issues.push(`${pos}: must be an object`);
      continue;
    }

    const hasId = "id" in entry && entry["id"] !== undefined;
    const hasPath = "path" in entry && entry["path"] !== undefined;

    if (!hasId && !hasPath) {
      issues.push(`${pos}: must specify either 'id' or 'path'`);
      continue;
    }
    if (hasId && hasPath) {
      issues.push(`${pos}: must specify 'id' or 'path', not both`);
      continue;
    }

    // continueOnFailure default = true
    let continueOnFailure = true;
    if ("continueOnFailure" in entry && entry["continueOnFailure"] !== undefined) {
      if (typeof entry["continueOnFailure"] !== "boolean") {
        issues.push(`${pos}: continueOnFailure must be a boolean`);
        continue;
      }
      continueOnFailure = entry["continueOnFailure"] as boolean;
    }

    if (hasId) {
      const idValue = entry["id"];
      if (typeof idValue !== "string") {
        issues.push(`${pos}: 'id' must be a string`);
        continue;
      }
      if (!ID_PATTERN.test(idValue)) {
        issues.push(`${pos}: 'id' must match ^[a-z][a-z0-9-]{0,63}$ (got '${idValue}')`);
        continue;
      }
      const key = `id:${idValue}`;
      if (seenKeys.has(key)) {
        issues.push(`${pos}: duplicate bundled scenario id '${idValue}'`);
      } else {
        seenKeys.add(key);
        resolved.push({ kind: "id", id: idValue, continueOnFailure });
      }
    } else {
      const pathValue = entry["path"];
      if (typeof pathValue !== "string" || pathValue.trim().length === 0) {
        issues.push(`${pos}: 'path' must be a non-empty string`);
        continue;
      }
      if (isAbsolute(pathValue)) {
        issues.push(`${pos}: path must be relative, got '${pathValue}'`);
        continue;
      }
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pathValue)) {
        issues.push(`${pos}: path must be a file path, not a URL`);
        continue;
      }
      const abs = resolve(suiteDir, pathValue);
      const key = `path:${abs}`;
      if (seenKeys.has(key)) {
        issues.push(`${pos}: duplicate resolved path '${abs}'`);
      } else {
        seenKeys.add(key);
        resolved.push({ kind: "path", resolvedPath: abs, continueOnFailure });
      }
    }
  }

  if (issues.length > 0) throw new SuiteValidationError(issues);

  return {
    name: typeof parsed["name"] === "string" ? parsed["name"] : undefined,
    description: typeof parsed["description"] === "string" ? parsed["description"] : undefined,
    entries: resolved,
  };
}

/**
 * Load and parse a suite file from disk.
 *
 * Throws `SuiteValidationError` for schema problems and plain `Error` for
 * I/O failures.
 */
export async function loadSuiteFile(suiteFilePath: string): Promise<ParsedSuite> {
  const ext = extname(suiteFilePath).toLowerCase();
  let format: "json" | "yaml";
  if (ext === ".json") {
    format = "json";
  } else if (ext === ".yaml" || ext === ".yml") {
    format = "yaml";
  } else {
    throw new Error(`Suite file must be .json, .yaml, or .yml (got '${suiteFilePath}')`);
  }

  let raw: string;
  try {
    raw = await readFileAsync(suiteFilePath, "utf-8");
  } catch (err: unknown) {
    const code = (err as { code?: string }).code;
    throw new Error(
      code === "ENOENT"
        ? `Suite file not found: '${suiteFilePath}'`
        : `Cannot read suite file: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return parseSuiteContent(raw, format, resolve(suiteFilePath));
}
