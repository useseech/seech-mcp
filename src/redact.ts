import { RequestTimeoutError } from "./config.js";

/** Removes every literal occurrence of the token (and its URL-encoded form). */
export function sanitizeText(text: string, token: string | undefined): string {
  if (!token) {
    return text;
  }
  let safe = text.replaceAll(token, "[REDACTED]");
  const encoded = encodeURIComponent(token);
  if (encoded !== token) {
    safe = safe.replaceAll(encoded, "[REDACTED]");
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

export function safeErrorMessage(error: unknown, token: string | undefined): string {
  const safe = sanitizeText(rawErrorMessage(error), token);
  if (safe.length <= MAX_ERROR_LENGTH) {
    return safe;
  }
  return `${safe.slice(0, MAX_ERROR_LENGTH)}... [truncated]`;
}
