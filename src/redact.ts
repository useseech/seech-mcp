import { RequestTimeoutError } from "./config.js";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Removes every literal occurrence of the token as well as common encoded
 * reflections: case changes, JSON-escaped slashes, URL/form percent-encoding
 * (upper or lower hex), and double percent-encoding.
 */
export function sanitizeText(text: string, token: string | undefined): string {
  if (!token) {
    return text;
  }
  const variants = new Set<string>([token]);
  let encodedOnce: string | undefined;
  try {
    encodedOnce = encodeURIComponent(token);
  } catch {
    // Malformed env values can reach the error path before config validation;
    // literal redaction still works without a URL-encoded variant.
  }
  if (encodedOnce !== undefined) {
    const encodedTwice = encodeURIComponent(encodedOnce);
    variants.add(encodedOnce);
    variants.add(encodedTwice);
    variants.add(encodedOnce.replaceAll("~", "%7E"));
    variants.add(encodedTwice.replaceAll("~", "%7E"));
  }
  if (token.includes("/")) {
    variants.add(token.replaceAll("/", "\\/"));
    variants.add(token.replaceAll("/", "\\\\/"));
  }
  let safe = text;
  for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
    if (variant === "") {
      continue;
    }
    safe = safe.replace(new RegExp(escapeRegExp(variant), "gi"), "[REDACTED]");
  }
  return safe;
}

export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "Error";
}

/** A compact, single-line error message with no request or environment dump. */
export function rawErrorMessage(error: unknown): string {
  if (error instanceof RequestTimeoutError) {
    return error.message;
  }
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    const causeCode =
      cause && typeof cause === "object" && "code" in cause
        ? String((cause as { code?: unknown }).code ?? "")
        : "";
    if (error.message !== "" && causeCode !== "") {
      return `${error.message} (${causeCode})`;
    }
    if (error.message !== "") {
      return error.message;
    }
    return error.name;
  }
  return String(error);
}

export const MAX_ERROR_LENGTH = 1000;
const TRUNCATION_SUFFIX = "... [truncated]";

export function safeErrorMessage(error: unknown, token: string | undefined): string {
  const safe = sanitizeText(rawErrorMessage(error), token);
  if (safe.length <= MAX_ERROR_LENGTH) {
    return safe;
  }
  const prefixLength = MAX_ERROR_LENGTH - TRUNCATION_SUFFIX.length;
  return `${safe.slice(0, prefixLength)}${TRUNCATION_SUFFIX}`;
}
