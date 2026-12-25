import { isHarmlessText, readCodeValue } from "./code-values.js";

const knownAuthenticationSecretPatterns = [
  /-----BEGIN (?:ENCRYPTED |RSA |DSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  /\bsk-(?:(?:proj|svcacct)-[A-Za-z0-9_-]{16,}|[A-Za-z0-9]{20,})\b/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  // Anchored on the dot so a long base64url run is scanned once, not once per "eyJ".
  /\.(?<=\beyJ[A-Za-z0-9_-]{10,}\.)[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9]{16,})\b/,
  /\b(?:Authorization|Proxy-Authorization)\s*:\s*(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.-]{8,}/i,
  /(?:https?|ssh):\/\/[^/\s:@]+:(?!\$\{)[^/\s@]{8,}@/i,
] as const;

// Labels are matched in three linear steps instead of one regex. A single
// pattern with an unbounded name prefix backtracks quadratically, and this scan
// runs on untrusted text inside the relay's only process.
const assignedNamePattern =
  /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]*[A-Za-z0-9_])\s*[=:]\s*/g;
const credentialLabelPattern =
  /api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?access[_-]?key|password|passwd|private[_-]?key|mfa[_-]?(?:code|token)|otp/i;
// "rootPath" and "FOOTPRINT" contain the letters "otp" but name no password.
const embeddedOtpPattern =
  /(?<=[a-z])otP(?!ass|w|hrase|in(?![a-z]))(?=[a-z])|(?<=[a-z])otp(?=ath|atch|lug|oint|ourri|refix|rint|roduct)|(?<=[A-Z])OTP(?=ATH|ATCH|LUG|OINT|REFIX|RINT|RODUCT)/g;
const assignedValuePattern = /"([^"]{8,})"|'([^']{8,})'|([^"'\s,;]{8,})/y;

const placeholderFragments = [
  "example",
  "placeholder",
  "redacted",
  "dummy",
  "changeme",
  "change-me",
  "not-a-secret",
  "not_secret",
  "your-key",
  "your_key",
  "replace-me",
  "replace_me",
  "test-only",
  "test_only",
  "fixture",
  "sample",
  "access-token",
  "refresh-token",
] as const;

const exactPlaceholderCredentials = new Set([
  "access",
  "token",
  "secret",
  "password",
  "passwd",
]);

export const RESTRICTED_DATA_ERROR_CODE = "restricted_data_blocked";
export const RESTRICTED_DATA_ERROR_MESSAGE =
  "Glossa blocked content that appears to contain access credentials or authentication secrets.";

function placeholderCredential(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized.length < 8 || exactPlaceholderCredentials.has(normalized)) {
    return true;
  }
  if (
    (normalized.startsWith("<") && normalized.endsWith(">")) ||
    normalized.includes("${") ||
    normalized.includes("process.env")
  ) {
    return true;
  }
  if (placeholderFragments.some((fragment) => normalized.includes(fragment))) {
    return true;
  }
  if (
    /^(?:[A-Za-z_$][A-Za-z0-9_$]*)(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*|\[[^\]]+\])*$/.test(
      value.trim(),
    )
  ) {
    return true;
  }
  return /^[x*._-]+$/i.test(normalized);
}

export function stringContainsRestrictedAuthenticationData(
  value: string,
): boolean {
  if (knownAuthenticationSecretPatterns.some((pattern) => pattern.test(value))) {
    return true;
  }

  assignedNamePattern.lastIndex = 0;
  for (
    let name = assignedNamePattern.exec(value);
    name;
    name = assignedNamePattern.exec(value)
  ) {
    if (!credentialLabelPattern.test(name[1]!.replace(embeddedOtpPattern, "_"))) {
      continue;
    }
    const start = assignedNamePattern.lastIndex;
    const code = readCodeValue(value, start, name[0], placeholderCredential);
    if (code) {
      if (code.hasCredential) return true;
      assignedNamePattern.lastIndex = code.end;
      continue;
    }
    assignedValuePattern.lastIndex = start;
    const match = assignedValuePattern.exec(value);
    if (!match) continue;
    const quoted = match[1] ?? match[2];
    if (
      !placeholderCredential(quoted ?? match[3] ?? "") &&
      !(quoted !== undefined && isHarmlessText(quoted))
    ) {
      return true;
    }
    assignedNamePattern.lastIndex = assignedValuePattern.lastIndex;
  }
  return false;
}

export function containsRestrictedAuthenticationData(value: unknown): boolean {
  const visited = new Set<object>();

  const inspect = (candidate: unknown, depth: number): boolean => {
    if (depth > 12) return false;
    if (typeof candidate === "string") {
      return stringContainsRestrictedAuthenticationData(candidate);
    }
    if (typeof candidate !== "object" || candidate === null) return false;
    if (visited.has(candidate)) return false;
    visited.add(candidate);
    if (Array.isArray(candidate)) {
      return candidate.some((entry) => inspect(entry, depth + 1));
    }
    return Object.values(candidate).some((entry) => inspect(entry, depth + 1));
  };

  return inspect(value, 0);
}
