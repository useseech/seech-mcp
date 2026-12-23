import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  SetLevelRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CLI_PATH = path.join(ROOT, "dist", "cli.js");
export const FIXTURE = JSON.parse(
  await import("node:fs").then((fs) =>
    fs.readFileSync(path.join(ROOT, "test", "fixtures", "seech-wire.json"), "utf8"),
  ),
);

export const BRIDGE_ENV_KEYS = [
  "SEECH_MCP_TOKEN",
  "SEECH_MCP_ENDPOINT",
  "SEECH_MCP_TIMEOUT_MS",
];

function cleanEnv() {
  const env = { ...process.env };
  for (const key of BRIDGE_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

/**
 * Spawns the real compiled CLI and speaks raw newline-delimited JSON-RPC over
 * its stdio pipes. Nothing here mocks the local MCP transport.
 */
export function spawnBridge({ env = {}, args = [], timeoutMs = 5000 } = {}) {
  const child = spawn(process.execPath, [CLI_PATH, ...args], {
    cwd: ROOT,
    env: { ...cleanEnv(), ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stdout = [];
  const stderr = [];
  const responses = new Map();
  const rawResponses = [];
  let nextId = 1;
  let stdoutBuffer = "";
  let stderrText = "";
  let invalidStdout = [];
  let spawnError;

  // "close" fires after the stdio streams have drained, so stdout/stderr are
  // complete before tests assert on them.
  const exitPromise = new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
    child.once("error", (error) => {
      spawnError = error;
      resolve({ code: null, signal: null, error });
    });
  });

  function rejectAll(error) {
    for (const { reject, timer } of responses.values()) {
      clearTimeout(timer);
      reject(error);
    }
    responses.clear();
  }

  function processLine(line) {
    if (line === "") {
      return;
    }
    stdout.push(line);
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      invalidStdout.push(line);
      return;
    }
    rawResponses.push(parsed);
    if (parsed && Object.hasOwn(parsed, "id") && responses.has(parsed.id)) {
      const pending = responses.get(parsed.id);
      responses.delete(parsed.id);
      clearTimeout(pending.timer);
      pending.resolve(parsed);
    }
  }

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk;
    let index;
    while ((index = stdoutBuffer.indexOf("\n")) !== -1) {
      const line = stdoutBuffer.slice(0, index).replace(/\r$/, "");
      stdoutBuffer = stdoutBuffer.slice(index + 1);
      processLine(line);
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrText += chunk;
    stderr.push(chunk);
  });

  child.stdin.on("error", () => {
    // EPIPE after an intentional early exit is asserted through exit code.
  });

  void exitPromise.then((result) => {
    if (stdoutBuffer !== "") {
      processLine(stdoutBuffer.replace(/\r$/, ""));
      stdoutBuffer = "";
    }
    rejectAll(
      spawnError ??
        new Error(
          `bridge exited before replying (code=${result.code}, signal=${result.signal}, stderr=${stderrText})`,
        ),
    );
  });

  function send(message) {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  function request(method, params, options = {}) {
    const id = options.id ?? nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        responses.delete(id);
        reject(
          new Error(
            `timed out waiting for ${method} id=${id}; stderr=${stderrText}`,
          ),
        );
      }, options.timeoutMs ?? timeoutMs);
      responses.set(id, { resolve, reject, timer });
      send({
        jsonrpc: "2.0",
        id,
        method,
        ...(params === undefined ? {} : { params }),
      });
    });
  }

  function notify(method, params) {
    send({
      jsonrpc: "2.0",
      method,
      ...(params === undefined ? {} : { params }),
    });
  }

  async function initialize(clientName = "test-client") {
    const reply = await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: clientName, version: "1.0.0" },
    });
    notify("notifications/initialized");
    return reply;
  }

  async function closeInput() {
    if (!child.stdin.destroyed) {
      child.stdin.end();
    }
    return exitPromise;
  }

  async function kill() {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
    await exitPromise;
  }

  return {
    child,
    exitPromise,
    initialize,
    request,
    notify,
    send,
    sendRaw(line) {
      child.stdin.write(line);
    },
    closeInput,
    kill,
    get stdout() {
      return stdout;
    },
    get rawResponses() {
      return rawResponses;
    },
    get invalidStdout() {
      return invalidStdout;
    },
    get stderr() {
      return stderrText;
    },
  };
}

export async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error("condition was not met before timeout");
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/**
 * A real Streamable HTTP MCP server (official SDK server transport) that
 * checks Authorization on every request and records the raw wire traffic.
 */
export async function startMockSeech({ token, mode = "ok", leakText } = {}) {
  const requests = [];
  const activeSockets = new Set();

  const server = new Server(
    { name: "seech-mock-upstream", version: "9.9.9" },
    {
      capabilities: {
        logging: {},
        resources: { listChanged: true },
        tools: { listChanged: true },
      },
      instructions: "Mock upstream instructions for proxy tests.",
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    ttlMs: 4321,
    cacheScope: "private",
    tools: [
      {
        name: "mock_echo",
        title: "Mock Echo",
        description: "Echo text through the upstream.",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string", description: "text to echo" } },
          required: ["text"],
          additionalProperties: false,
        },
        annotations: {
          title: "Mock Echo",
          readOnlyHint: true,
          idempotentHint: true,
          destructiveHint: false,
          openWorldHint: false,
        },
      },
      {
        name: "mock_error",
        title: "Mock Tool Error",
        description: "Returns a tool-level isError result.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        annotations: {
          title: "Mock Tool Error",
          readOnlyHint: true,
          idempotentHint: true,
          destructiveHint: false,
          openWorldHint: false,
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;
    if (name === "mock_echo") {
      const text = String(args.text ?? "");
      return {
        content: [{ type: "text", text: `echo:${text}` }],
        structuredContent: { echo: text, length: text.length },
        isError: false,
        _meta: { traceId: "trace-123" },
      };
    }
    if (name === "mock_error") {
      return {
        content: [{ type: "text", text: "mock tool failure" }],
        isError: true,
      };
    }
    if (name === "mock_leak_error") {
      const text = leakText ?? "unknown";
      const encoded = encodeURIComponent(text);
      const error = new Error(`upstream tool failure involving ${text}`);
      error.code = -32603;
      error.data = {
        detail: text,
        nested: {
          encoded,
          lowerEncoded: encoded.toLowerCase(),
          slashEscaped: text.replaceAll("/", "\\/"),
        },
        count: 2,
        items: [text],
        [text]: "key",
      };
      throw error;
    }
    if (name === "mock_slow") {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 900);
        timer.unref();
      });
      return { content: [{ type: "text", text: "late reply" }] };
    }
    const error = new Error(`Unknown tool: ${name}`);
    error.code = -32602;
    throw error;
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    ttlMs: 4321,
    cacheScope: "private",
    resources: [
      {
        uri: "mock://docs/index",
        name: "Mock index",
        description: "Mock document index.",
        mimeType: "text/plain",
      },
    ],
  }));

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    ttlMs: 4321,
    cacheScope: "private",
    resourceTemplates: [
      {
        uriTemplate: "mock://docs/{id}",
        name: "Mock document",
        description: "One mock document by id.",
        mimeType: "text/markdown",
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;
    if (uri === "mock://docs/index") {
      return {
        ttlMs: 4321,
        cacheScope: "private",
        contents: [{ uri, mimeType: "text/plain", text: "mock index contents" }],
      };
    }
    const match = /^mock:\/\/docs\/([^/]+)$/.exec(uri);
    if (match) {
      const id = match[1];
      return {
        ttlMs: 4321,
        cacheScope: "private",
        contents: [{ uri, mimeType: "text/markdown", text: `# Mock ${id}\n` }],
      };
    }
    const error = new Error(`Resource not found: ${uri}`);
    error.code = -32002;
    throw error;
  });

  server.setRequestHandler(SetLevelRequestSchema, async () => ({}));

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    enableJsonResponse: true,
  });
  await server.connect(transport);

  const httpServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let parsedBody;
    try {
      parsedBody = rawBody === "" ? undefined : JSON.parse(rawBody);
    } catch {
      parsedBody = undefined;
    }

    requests.push({
      httpMethod: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      headers: req.headers,
      rawBody,
      body: parsedBody,
    });

    if (mode === "hang") {
      return;
    }
    if (mode === "malformed-json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("this is not json");
      return;
    }
    if (mode === "reflect-error") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`upstream exploded with ${leakText ?? ""}`);
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "text/plain", allow: "POST" });
      res.end("method not allowed");
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("invalid or expired MCP token");
      return;
    }
    try {
      await transport.handleRequest(req, res, parsedBody);
    } catch {
      if (!res.headersSent) {
        res.writeHead(400, { "content-type": "text/plain" });
      }
      res.end("bad request");
    }
  });

  httpServer.on("connection", (socket) => {
    activeSockets.add(socket);
    socket.on("close", () => activeSockets.delete(socket));
  });

  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("mock server did not bind a TCP port");
  }
  const endpoint = `http://127.0.0.1:${address.port}/mcp`;

  return {
    endpoint,
    requests,
    async close() {
      for (const socket of activeSockets) {
        socket.destroy();
      }
      httpServer.close();
      await Promise.race([
        once(httpServer, "close"),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
      await transport.close().catch(() => {});
      await server.close().catch(() => {});
    },
  };
}

/** A tiny non-MCP HTTP server for raw HTTP failure modes. */
export async function startRawHttp({
  status = 500,
  body = "failure",
  hang = false,
  contentType = "text/plain",
  headers = {},
} = {}) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      method: req.method,
      authorization: req.headers.authorization,
      body: Buffer.concat(chunks).toString("utf8"),
    });
    if (hang) {
      return;
    }
    res.writeHead(status, { "content-type": contentType, ...headers });
    res.end(body);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  return {
    endpoint: `http://127.0.0.1:${address.port}/mcp`,
    requests,
    async close() {
      for (const socket of sockets) socket.destroy();
      server.close();
      await Promise.race([
        once(server, "close"),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
    },
  };
}
