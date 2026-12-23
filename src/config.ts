export const CLI_VERSION = "1.0.0";

export const ENV_TOKEN = "SEECH_MCP_TOKEN";
export const ENV_ENDPOINT = "SEECH_MCP_ENDPOINT";
export const ENV_TIMEOUT_MS = "SEECH_MCP_TIMEOUT_MS";

export const DEFAULT_ENDPOINT = "https://useseech.com/mcp";
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 600_000;

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export class RequestTimeoutError extends Error {
  override readonly name = "RequestTimeoutError";
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Request timed out after ${timeoutMs} ms`);
    this.timeoutMs = timeoutMs;
  }
}

export interface ProxyConfig {
  /** Trimmed token, or undefined when discovery-only mode is active. */
  readonly token: string | undefined;
  readonly endpoint: URL;
  readonly timeoutMs: number;
}

/**
 * Reads SEECH_MCP_TOKEN. An unset, empty or whitespace-only value selects the
 * static discovery-only mode. The token must be a valid RFC 6750 Bearer token
 * (b64token characters), which keeps quotes, backslashes, control characters
 * and whitespace out of the Authorization header and redaction paths.
 */
export function parseToken(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const token = raw.trim();
  if (token === "") {
    return undefined;
  }
  if (token.length > 8192 || !/^[A-Za-z0-9\-._~+\/]+=*$/.test(token)) {
    throw new ConfigError(
      "SEECH_MCP_TOKEN must be a valid Bearer token (letters, digits, and - . _ ~ + / = only).",
    );
  }
  return token;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

/**
 * Reads SEECH_MCP_ENDPOINT. HTTPS is required; plain HTTP is accepted only for
 * loopback hosts so local development and tests work without weakening the
 * remote transport. Credentials in the URL are rejected and never echoed.
 */
export function parseEndpoint(raw: string | undefined): URL {
  const value = raw?.trim() ?? "";
  let endpoint: URL;
  try {
    endpoint = new URL(value === "" ? DEFAULT_ENDPOINT : value);
  } catch {
    throw new ConfigError("SEECH_MCP_ENDPOINT is not a valid URL.");
  }
  if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") {
    throw new ConfigError(
      "SEECH_MCP_ENDPOINT must use https (plain http is allowed only for localhost).",
    );
  }
  if (endpoint.protocol === "http:" && !isLoopbackHost(endpoint.hostname)) {
    throw new ConfigError(
      "SEECH_MCP_ENDPOINT must use https (plain http is allowed only for localhost).",
    );
  }
  if (endpoint.username !== "" || endpoint.password !== "") {
    throw new ConfigError("SEECH_MCP_ENDPOINT must not contain embedded credentials.");
  }
  if (endpoint.hash !== "") {
    throw new ConfigError("SEECH_MCP_ENDPOINT must not contain a URL fragment.");
  }
  return endpoint;
}

/** Returns SEECH_MCP_TIMEOUT_MS or the 30 second default. */
export function parseTimeoutMs(raw: string | undefined): number {
  const value = raw?.trim() ?? "";
  if (value === "") {
    return DEFAULT_TIMEOUT_MS;
  }
  if (!/^[1-9]\d*$/.test(value)) {
    throw new ConfigError(
      `SEECH_MCP_TIMEOUT_MS must be an integer between 1 and ${MAX_TIMEOUT_MS}.`,
    );
  }
  const timeoutMs = Number(value);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new ConfigError(
      `SEECH_MCP_TIMEOUT_MS must be an integer between 1 and ${MAX_TIMEOUT_MS}.`,
    );
  }
  return timeoutMs;
}

export function loadConfig(env: NodeJS.ProcessEnv): ProxyConfig {
  return {
    token: parseToken(env[ENV_TOKEN]),
    endpoint: parseEndpoint(env[ENV_ENDPOINT]),
    timeoutMs: parseTimeoutMs(env[ENV_TIMEOUT_MS]),
  };
}

/** A log-safe endpoint label: origin and path only, never query, userinfo or fragment. */
export function endpointLabel(endpoint: URL): string {
  return `${endpoint.origin}${endpoint.pathname}`;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

/**
 * Wraps fetch so the timeout covers both the response headers and the full
 * response body/SSE stream. Each HTTP request gets an independent deadline.
 */
export function createTimeoutFetch(
  timeoutMs: number,
  baseFetch: FetchLike = fetch,
): FetchLike {
  return async (input, init = {}) => {
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const armTimer = (): void => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new RequestTimeoutError(timeoutMs));
      }, timeoutMs);
    };
    armTimer();

    const upstreamSignal = init.signal;
    const onUpstreamAbort = (): void => {
      controller.abort(upstreamSignal?.reason);
    };
    if (upstreamSignal) {
      if (upstreamSignal.aborted) {
        onUpstreamAbort();
      } else {
        upstreamSignal.addEventListener("abort", onUpstreamAbort, { once: true });
      }
    }

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      upstreamSignal?.removeEventListener("abort", onUpstreamAbort);
    };

    let response: Response;
    try {
      response = await baseFetch(input, { ...init, signal: controller.signal });
    } catch (error) {
      cleanup();
      if (timedOut) {
        throw new RequestTimeoutError(timeoutMs);
      }
      throw error;
    }

    if (!response.body) {
      cleanup();
      return response;
    }

    const reader = response.body.getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(streamController) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            cleanup();
            streamController.close();
            return;
          }
          streamController.enqueue(value);
        } catch (error) {
          cleanup();
          streamController.error(timedOut ? new RequestTimeoutError(timeoutMs) : error);
        }
      },
      async cancel(reason) {
        cleanup();
        try {
          await reader.cancel(reason);
        } catch {
          // The stream is already being torn down; nothing useful to log here.
        }
      },
    });

    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
