export const MAX_JUNIT_DIAGNOSTIC_BYTES = 4_096;

const STELLAR_SECRET = /\bS[A-Z2-7]{55}\b/g;
const LABELED_SECRET = /\b(seed|secret(?: key)?|passphrase|password|token|api[_ -]?key|authorization)\b\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;

export function escapeXml(value: string): string {
  return filterXml10(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Remove characters forbidden by XML 1.0 while preserving valid Unicode, including astral characters. */
export function filterXml10(value: string): string {
  return String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

/** Return bounded, redacted diagnostic text. Callers must opt in before using this in JUnit. */
export function sanitizeJunitDiagnostic(value: unknown, maxBytes = MAX_JUNIT_DIAGNOSTIC_BYTES): string {
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : MAX_JUNIT_DIAGNOSTIC_BYTES;
  const text = String(value ?? "")
    .replace(STELLAR_SECRET, "[REDACTED]")
    .replace(LABELED_SECRET, (_match, label: string, separator: string) => `${label}${separator}[REDACTED]`)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, " ");

  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength <= limit) return text;
  const suffix = "...[truncated]";
  const suffixBytes = encoder.encode(suffix).byteLength;
  if (limit <= suffixBytes) return new TextDecoder().decode(encoder.encode(suffix).slice(0, limit));

  const bytes = encoder.encode(text);
  const prefix = new TextDecoder().decode(bytes.slice(0, limit - suffixBytes));
  return `${prefix}${suffix}`;
}

export interface JunitCase {
  classname: string;
  name: string;
  type: string;
  status: "passed" | "failed";
  message: string;
  diagnostic?: string;
}

/** Diagnostics are included only when explicitly enabled, and are sourced only from supplied report messages. */
export function renderJunitCase(test: JunitCase, includeDiagnostics = false): string {
  const name = escapeXml(test.name);
  const classname = escapeXml(test.classname);
  if (test.status === "passed") return `  <testcase classname="${classname}" name="${name}" time="0"/>`;
  const message = escapeXml(test.message);
  const output = includeDiagnostics && test.diagnostic
    ? `\n    <system-out>${escapeXml(sanitizeJunitDiagnostic(test.diagnostic))}</system-out>`
    : "";
  return `  <testcase classname="${classname}" name="${name}" time="0">\n    <failure message="${message}" type="${escapeXml(test.type)}">${message}</failure>${output}\n  </testcase>`;
}
