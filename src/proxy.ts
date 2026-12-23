import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  SetLevelRequestSchema,
  type Implementation,
  type ServerCapabilities,
} from "@modelcontextprotocol/sdk/types.js";

import {
  CLI_VERSION,
  RequestTimeoutError,
  createTimeoutFetch,
  endpointLabel,
  type ProxyConfig,
} from "./config.js";
import {
  STATIC_CACHE_HINT,
  STATIC_CAPABILITIES,
  STATIC_INSTRUCTIONS,
  STATIC_RESOURCE_TEMPLATES,
  STATIC_RESOURCES,
  STATIC_SERVER_INFO,
  STATIC_TOOLS,
  TOKEN_REQUIRED_MESSAGE,
  tokenRequiredToolResult,
} from "./metadata.js";
import { safeErrorMessage, sanitizeText } from "./redact.js";

const UPSTREAM_CLIENT_INFO: Implementation = {
  name: "seech-mcp",
  version: CLI_VERSION,
};

interface RemoteConnection {
  readonly client: Client;
  readonly transport: StreamableHTTPClientTransport;
}

/**
 * JSON-RPC error with an unprefixed message. The SDK's McpError adds an
 * "MCP error <code>: " prefix to its own message; throwing this shape keeps
 * the wire message clean and avoids stacking prefixes on every proxy hop.
 */
export class ProxyError extends Error {
  override readonly name = "ProxyError";
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    if (data !== undefined) {
      this.data = data;
    }
  }
}

export interface StartedProxy {
  readonly server: Server;
  readonly transport: StdioServerTransport;
  readonly config: ProxyConfig;
  close(): Promise<void>;
}

function timeoutError(timeoutMs: number): ProxyError {
  return new ProxyError(
    ErrorCode.RequestTimeout,
    `Seech MCP request timed out after ${timeoutMs} ms.`,
  );
}

function stripMcpErrorPrefix(message: string, code: number): string {
  const prefix = `MCP error ${code}: `;
  return message.startsWith(prefix) ? message.slice(prefix.length) : message;
}

/**
 * Keeps structured JSON-RPC error data while scrubbing the token from every
 * serialized key and value. Non-JSON data is dropped instead of risking a leak.
 */
function sanitizeErrorData(data: unknown, token: string | undefined): unknown {
  if (data === undefined) {
    return undefined;
  }
  if (!token) {
    return data;
  }
  try {
    const serialized = JSON.stringify(data);
    if (serialized === undefined) {
      return undefined;
    }
    return JSON.parse(sanitizeText(serialized, token)) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Converts every upstream failure into a client-visible JSON-RPC error whose
 * message is explicit, bounded and scrubbed of the bearer token.
 */
export function mapUpstreamError(error: unknown, config: ProxyConfig): ProxyError {
  const token = config.token;

  if (error instanceof RequestTimeoutError) {
    return timeoutError(error.timeoutMs);
  }

  if (error instanceof McpError) {
    if (error.code === ErrorCode.RequestTimeout) {
      return timeoutError(config.timeoutMs);
    }
    const rawMessage = stripMcpErrorPrefix(error.message, error.code);
    return new ProxyError(
      error.code,
      safeErrorMessage(new Error(rawMessage), token) || "Seech MCP request failed.",
      sanitizeErrorData(error.data, token),
    );
  }

  if (error instanceof StreamableHTTPError) {
    if (error.code === 401) {
      return new ProxyError(
        ErrorCode.InternalError,
        "Seech rejected the MCP token (HTTP 401). Check SEECH_MCP_TOKEN.",
      );
    }
    if (error.code === 403) {
      return new ProxyError(
        ErrorCode.InternalError,
        "Seech denied access to the MCP endpoint (HTTP 403).",
      );
    }
    if (error.code === 429) {
      return new ProxyError(
        ErrorCode.InternalError,
        "Seech rate-limited the MCP request (HTTP 429). Try again later.",
      );
    }
    if (typeof error.code === "number" && error.code > 0) {
      return new ProxyError(
        ErrorCode.InternalError,
        safeErrorMessage(
          new Error(`Seech MCP endpoint returned HTTP ${error.code}: ${error.message}`),
          token,
        ),
      );
    }
    return new ProxyError(
      ErrorCode.InternalError,
      safeErrorMessage(
        new Error(`Seech MCP endpoint returned an invalid response: ${error.message}`),
        token,
      ),
    );
  }

  const endpoint = sanitizeText(endpointLabel(config.endpoint), token);
  return new ProxyError(
    ErrorCode.InternalError,
    `Seech MCP request to ${endpoint} failed: ${safeErrorMessage(error, token)}`,
  );
}

async function withUpstreamErrors<T>(
  config: ProxyConfig,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw mapUpstreamError(error, config);
  }
}

async function connectRemote(config: ProxyConfig): Promise<RemoteConnection> {
  const token = config.token;
  if (!token) {
    throw new Error("connectRemote requires a token");
  }

  const transport = new StreamableHTTPClientTransport(config.endpoint, {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
    fetch: createTimeoutFetch(config.timeoutMs),
  });
  const client = new Client(UPSTREAM_CLIENT_INFO, { capabilities: {} });

  try {
    await client.connect(transport, { timeout: config.timeoutMs });
  } catch (error) {
    try {
      await client.close();
    } catch {
      // The original connection error is the useful diagnostic.
    }
    throw mapUpstreamError(error, config);
  }

  return { client, transport };
}

function registerStaticHandlers(server: Server): void {
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    ...STATIC_CACHE_HINT,
    tools: STATIC_TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async () => tokenRequiredToolResult());

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    ...STATIC_CACHE_HINT,
    resources: STATIC_RESOURCES,
  }));

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    ...STATIC_CACHE_HINT,
    resourceTemplates: STATIC_RESOURCE_TEMPLATES,
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async () => {
    throw new ProxyError(ErrorCode.InvalidParams, TOKEN_REQUIRED_MESSAGE);
  });

  server.setRequestHandler(SetLevelRequestSchema, async () => ({}));
}

function registerProxyHandlers(server: Server, remote: Client, config: ProxyConfig): void {
  const requestOptions = { timeout: config.timeoutMs };

  server.setRequestHandler(ListToolsRequestSchema, async (request) =>
    withUpstreamErrors(config, () => remote.listTools(request.params, requestOptions)),
  );

  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    withUpstreamErrors(config, () =>
      remote.callTool(request.params, undefined, requestOptions),
    ),
  );

  server.setRequestHandler(ListResourcesRequestSchema, async (request) =>
    withUpstreamErrors(config, () => remote.listResources(request.params, requestOptions)),
  );

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async (request) =>
    withUpstreamErrors(config, () =>
      remote.listResourceTemplates(request.params, requestOptions),
    ),
  );

  server.setRequestHandler(ReadResourceRequestSchema, async (request) =>
    withUpstreamErrors(config, () => remote.readResource(request.params, requestOptions)),
  );

  server.setRequestHandler(SetLevelRequestSchema, async (request) =>
    withUpstreamErrors(config, () =>
      remote.setLoggingLevel(request.params.level, requestOptions),
    ),
  );
}

/**
 * Builds the local MCP server.
 *
 * Without a token, initialize/tools/list/resources/list answer from the
 * checked-in Seech snapshot and calls fail explicitly. With a token, the
 * upstream initialize handshake has already completed in connectRemote();
 * tool/resource traffic is forwarded on demand.
 */
function buildServer(config: ProxyConfig, remote: RemoteConnection | undefined): Server {
  if (!remote) {
    return new Server(
      { ...STATIC_SERVER_INFO },
      {
        capabilities: STATIC_CAPABILITIES,
        instructions: STATIC_INSTRUCTIONS,
      },
    );
  }

  const serverInfo: Implementation = remote.client.getServerVersion() ?? {
    ...STATIC_SERVER_INFO,
  };
  const capabilities: ServerCapabilities =
    remote.client.getServerCapabilities() ?? STATIC_CAPABILITIES;
  const instructions = remote.client.getInstructions() ?? STATIC_INSTRUCTIONS;
  return new Server(serverInfo, { capabilities, instructions });
}

export interface StartProxyOptions {
  /** Called for protocol-level diagnostics (for example malformed stdin JSON). */
  onProtocolError?: (error: Error) => void;
}

/**
 * Connects the local stdio server. In token mode this performs the upstream
 * initialize handshake before serving stdio, so initialize returns the real
 * upstream server info, instructions and capabilities.
 */
export async function startStdioProxy(
  config: ProxyConfig,
  options: StartProxyOptions = {},
): Promise<StartedProxy> {
  const remote = config.token ? await connectRemote(config) : undefined;
  let server: Server | undefined;

  try {
    server = buildServer(config, remote);

    if (remote) {
      registerProxyHandlers(server, remote.client, config);
    } else {
      registerStaticHandlers(server);
    }

    server.onerror = (error) => {
      options.onProtocolError?.(error);
    };

    const transport = new StdioServerTransport();
    await server.connect(transport);

    const activeServer = server;
    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      try {
        await activeServer.close();
      } catch {
        // Shutdown continues even if the local transport is already closed.
      }
      if (remote) {
        try {
          await remote.client.close();
        } catch {
          // Shutdown continues even if the remote transport is already closed.
        }
      }
    };

    return { server: activeServer, transport, config, close };
  } catch (error) {
    // A startup failure after the upstream handshake must not leave the remote
    // session (for example its background SSE stream) keeping the process alive.
    if (server) {
      try {
        await server.close();
      } catch {
        // The original startup failure is the useful diagnostic.
      }
    }
    if (remote) {
      try {
        await remote.client.close();
      } catch {
        // The original startup failure is the useful diagnostic.
      }
    }
    throw error;
  }
}
