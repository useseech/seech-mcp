import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";

import {
  spawnBridge,
  startMockSeech,
  startRawHttp,
  waitFor,
} from "./helpers.mjs";

const TOKEN = "seech_mcp_test_secret+token/7f3a9c==";

test("token mode proxies the full initialize/tools/resources surface to Streamable HTTP", async (t) => {
  const mock = await startMockSeech({ token: TOKEN, leakText: TOKEN });
  t.after(() => mock.close());
  const bridge = spawnBridge({
    env: {
      SEECH_MCP_TOKEN: TOKEN,
      SEECH_MCP_ENDPOINT: mock.endpoint,
      SEECH_MCP_TIMEOUT_MS: "5000",
    },
  });
  t.after(() => bridge.kill());

  const init = await bridge.initialize("proxy-audit");
  assert.deepEqual(init.result.capabilities, {
    logging: {},
    resources: { listChanged: true },
    tools: { listChanged: true },
  });
  assert.equal(init.result.instructions, "Mock upstream instructions for proxy tests.");
  assert.deepEqual(init.result.serverInfo, {
    name: "seech-mock-upstream",
    version: "9.9.9",
  });

  // The upstream initialize handshake happened before local discovery.
  const upstreamInitialize = mock.requests.find(
    (entry) => entry.body && entry.body.method === "initialize",
  );
  assert.ok(upstreamInitialize, "upstream initialize was not sent");
  assert.equal(upstreamInitialize.authorization, `Bearer ${TOKEN}`);
  assert.equal(upstreamInitialize.headers["content-type"], "application/json");
  assert.equal(upstreamInitialize.body.params.clientInfo.name, "seech-mcp");
  const upstreamInitialized = mock.requests.find(
    (entry) => entry.body && entry.body.method === "notifications/initialized",
  );
  assert.ok(upstreamInitialized, "upstream initialized notification was not sent");
  assert.equal(upstreamInitialized.authorization, `Bearer ${TOKEN}`);

  const tools = await bridge.request("tools/list", {});
  assert.deepEqual(tools.result, {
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
  });

  // Tool result passthrough: content, structuredContent, isError and _meta.
  const echo = await bridge.request("tools/call", {
    name: "mock_echo",
    arguments: { text: "hello" },
  });
  assert.deepEqual(echo.result, {
    content: [{ type: "text", text: "echo:hello" }],
    structuredContent: { echo: "hello", length: 5 },
    isError: false,
    _meta: { traceId: "trace-123" },
  });

  const toolError = await bridge.request("tools/call", {
    name: "mock_error",
    arguments: {},
  });
  assert.deepEqual(toolError.result, {
    content: [{ type: "text", text: "mock tool failure" }],
    isError: true,
  });

  const unknownTool = await bridge.request("tools/call", {
    name: "nope",
    arguments: {},
  });
  assert.deepEqual(unknownTool.error, {
    code: -32602,
    message: "Unknown tool: nope",
  });

  // A remote protocol error that reflects the token must come back scrubbed,
  // including structured JSON-RPC error data.
  const leak = await bridge.request("tools/call", {
    name: "mock_leak_error",
    arguments: {},
  });
  assert.equal(leak.error.code, -32603);
  assert.equal(leak.error.message, "upstream tool failure involving [REDACTED]");
  assert.deepEqual(leak.error.data, {
    detail: "[REDACTED]",
    nested: {
      encoded: "[REDACTED]",
      lowerEncoded: "[REDACTED]",
      slashEscaped: "[REDACTED]",
    },
    count: 2,
    items: ["[REDACTED]"],
    "[REDACTED]": "key",
  });
  assert.equal(JSON.stringify(leak).includes(TOKEN), false);
  assert.equal(JSON.stringify(leak).includes(encodeURIComponent(TOKEN)), false);
  assert.equal(
    JSON.stringify(leak).includes(encodeURIComponent(TOKEN).toLowerCase()),
    false,
  );

  const resources = await bridge.request("resources/list", {});
  assert.deepEqual(resources.result, {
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
  });

  const templates = await bridge.request("resources/templates/list", {});
  assert.deepEqual(templates.result, {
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
  });

  const indexRead = await bridge.request("resources/read", { uri: "mock://docs/index" });
  assert.deepEqual(indexRead.result, {
    ttlMs: 4321,
    cacheScope: "private",
    contents: [{ uri: "mock://docs/index", mimeType: "text/plain", text: "mock index contents" }],
  });

  const docRead = await bridge.request("resources/read", { uri: "mock://docs/42" });
  assert.deepEqual(docRead.result, {
    ttlMs: 4321,
    cacheScope: "private",
    contents: [{ uri: "mock://docs/42", mimeType: "text/markdown", text: "# Mock 42\n" }],
  });

  const missingRead = await bridge.request("resources/read", { uri: "mock://docs/missing/extra" });
  assert.deepEqual(missingRead.error, {
    code: -32002,
    message: "Resource not found: mock://docs/missing/extra",
  });

  const logging = await bridge.request("logging/setLevel", { level: "debug" });
  assert.deepEqual(logging.result, {});

  await waitFor(() =>
    mock.requests.some((entry) => entry.body && entry.body.method === "logging/setLevel"),
  );

  // Every upstream POST carried the same bearer token and protocol header after init.
  const posts = mock.requests.filter((entry) => entry.httpMethod === "POST");
  assert.ok(posts.length >= 11);
  for (const post of posts) {
    assert.equal(post.authorization, `Bearer ${TOKEN}`);
  }
  const toolPosts = posts.filter(
    (entry) => entry.body && entry.body.method !== "initialize",
  );
  for (const post of toolPosts) {
    assert.ok(post.headers["mcp-protocol-version"], "mcp-protocol-version header is missing");
  }
  const methods = posts.map((entry) => entry.body?.method);
  for (const expected of [
    "initialize",
    "notifications/initialized",
    "tools/list",
    "tools/call",
    "resources/list",
    "resources/templates/list",
    "resources/read",
    "logging/setLevel",
  ]) {
    assert.ok(methods.includes(expected), `upstream never received ${expected}`);
  }

  const exit = await bridge.closeInput();
  assert.deepEqual(exit, { code: 0, signal: null });
  assert.deepEqual(bridge.invalidStdout, []);
  assert.equal(bridge.stderr, "");
  assert.equal(bridge.stdout.join("\n").includes(TOKEN), false);
});

test("HTTP 401 from upstream fails startup clearly without leaking the token", async (t) => {
  const wrongToken = "seech_mcp_wrong_secret_123";
  const mock = await startMockSeech({ token: "expected_different_token" });
  t.after(() => mock.close());
  const bridge = spawnBridge({
    env: {
      SEECH_MCP_TOKEN: wrongToken,
      SEECH_MCP_ENDPOINT: mock.endpoint,
      SEECH_MCP_TIMEOUT_MS: "3000",
    },
  });
  t.after(() => bridge.kill());

  const exit = await bridge.exitPromise;
  assert.deepEqual(exit, { code: 1, signal: null });
  assert.deepEqual(bridge.stdout, []);
  assert.match(bridge.stderr, /startup failed: Seech rejected the MCP token \(HTTP 401\)\. Check SEECH_MCP_TOKEN\./);
  assert.equal(bridge.stderr.includes(wrongToken), false);
  assert.ok(mock.requests.length >= 1);
  assert.equal(mock.requests[0].authorization, `Bearer ${wrongToken}`);
});

test("reflected token in an HTTP 500 body is redacted in stderr", async (t) => {
  const secret = "seech_mcp_refl+ect/500=";
  const raw = await startRawHttp({
    status: 500,
    body: `upstream boom ${secret} and ${encodeURIComponent(secret)}\nsecond line \u001b[31mred`,
  });
  t.after(() => raw.close());
  const bridge = spawnBridge({
    env: {
      SEECH_MCP_TOKEN: secret,
      SEECH_MCP_ENDPOINT: raw.endpoint,
      SEECH_MCP_TIMEOUT_MS: "3000",
    },
  });
  t.after(() => bridge.kill());

  const exit = await bridge.exitPromise;
  assert.deepEqual(exit, { code: 1, signal: null });
  assert.deepEqual(bridge.stdout, []);
  assert.match(bridge.stderr, /HTTP 500/);
  assert.match(bridge.stderr, /\[REDACTED\]/);
  assert.match(bridge.stderr, /\\nsecond line \\u001b\[31mred/);
  assert.equal(bridge.stderr.includes(secret), false);
  assert.equal(bridge.stderr.includes(encodeURIComponent(secret)), false);
  assert.equal(bridge.stderr.includes("\u001b"), false);
  assert.equal(bridge.stderr.trimEnd().split("\n").length, 1);
  assert.equal(raw.requests.length, 1);
  assert.equal(raw.requests[0].authorization, `Bearer ${secret}`);
});

test("cross-origin redirects are not followed and do not forward the bearer token", async (t) => {
  const secret = "seech_mcp_redirect_secret_999";
  const target = await startRawHttp({ status: 200, body: "captured", contentType: "application/json" });
  t.after(() => target.close());
  const source = await startRawHttp({
    status: 307,
    body: "",
    headers: { Location: target.endpoint },
  });
  t.after(() => source.close());
  const bridge = spawnBridge({
    env: {
      SEECH_MCP_TOKEN: secret,
      SEECH_MCP_ENDPOINT: source.endpoint,
      SEECH_MCP_TIMEOUT_MS: "3000",
    },
  });
  t.after(() => bridge.kill());

  const exit = await bridge.exitPromise;
  assert.deepEqual(exit, { code: 1, signal: null });
  assert.deepEqual(bridge.stdout, []);
  assert.match(bridge.stderr, /Redirect to .* not followed/);
  assert.equal(bridge.stderr.includes(secret), false);
  assert.equal(source.requests.length, 1);
  assert.equal(source.requests[0].authorization, `Bearer ${secret}`);
  assert.equal(target.requests.length, 0, "token-bearing request reached the cross-origin target");
});

test("hanging upstream hits SEECH_MCP_TIMEOUT_MS and exits cleanly", async (t) => {
  const secret = "seech_mcp_timeout_secret";
  const raw = await startRawHttp({ hang: true });
  t.after(() => raw.close());
  const bridge = spawnBridge({
    env: {
      SEECH_MCP_TOKEN: secret,
      SEECH_MCP_ENDPOINT: raw.endpoint,
      SEECH_MCP_TIMEOUT_MS: "250",
    },
  });
  t.after(() => bridge.kill());

  const started = Date.now();
  const exit = await bridge.exitPromise;
  const elapsed = Date.now() - started;
  assert.deepEqual(exit, { code: 1, signal: null });
  assert.ok(elapsed >= 200 && elapsed < 3000, `timeout exit took ${elapsed} ms`);
  assert.deepEqual(bridge.stdout, []);
  assert.match(bridge.stderr, /startup failed: Seech MCP request timed out after 250 ms\./);
  assert.equal(bridge.stderr.includes(secret), false);
  assert.equal(raw.requests.length, 1);
});

test("malformed JSON from upstream fails startup instead of crashing silently", async (t) => {
  const mock = await startMockSeech({
    token: "seech_mcp_malformed_json_secret",
    mode: "malformed-json",
  });
  t.after(() => mock.close());
  const bridge = spawnBridge({
    env: {
      SEECH_MCP_TOKEN: "seech_mcp_malformed_json_secret",
      SEECH_MCP_ENDPOINT: mock.endpoint,
      SEECH_MCP_TIMEOUT_MS: "3000",
    },
  });
  t.after(() => bridge.kill());

  const exit = await bridge.exitPromise;
  assert.deepEqual(exit, { code: 1, signal: null });
  assert.deepEqual(bridge.stdout, []);
  assert.match(bridge.stderr, /startup failed: Seech MCP request to http:\/\/127\.0\.0\.1:\d+\/mcp failed:/);
  assert.equal(bridge.stderr.includes("seech_mcp_malformed_json_secret"), false);
});

test("a 0-byte JSON response from upstream fails startup with an explicit error", async (t) => {
  const secret = "seech_mcp_empty_body_secret";
  const raw = await startRawHttp({ status: 200, body: "", contentType: "application/json" });
  t.after(() => raw.close());
  const bridge = spawnBridge({
    env: {
      SEECH_MCP_TOKEN: secret,
      SEECH_MCP_ENDPOINT: raw.endpoint,
      SEECH_MCP_TIMEOUT_MS: "3000",
    },
  });
  t.after(() => bridge.kill());

  const exit = await bridge.exitPromise;
  assert.deepEqual(exit, { code: 1, signal: null });
  assert.deepEqual(bridge.stdout, []);
  assert.match(bridge.stderr, /startup failed: Seech MCP request to http:\/\/127\.0\.0\.1:\d+\/mcp failed:/);
  assert.match(bridge.stderr, /Unexpected end of JSON input|JSON/);
  assert.equal(bridge.stderr.includes(secret), false);
});

test("an unreachable upstream endpoint fails startup with an explicit network error", async (t) => {
  const secret = "seech_mcp_conn_refused_secret";
  const raw = await startRawHttp({ status: 200, body: "unused" });
  const endpoint = raw.endpoint;
  await raw.close();
  const bridge = spawnBridge({
    env: {
      SEECH_MCP_TOKEN: secret,
      SEECH_MCP_ENDPOINT: endpoint,
      SEECH_MCP_TIMEOUT_MS: "3000",
    },
  });
  t.after(() => bridge.kill());

  const exit = await bridge.exitPromise;
  assert.deepEqual(exit, { code: 1, signal: null });
  assert.deepEqual(bridge.stdout, []);
  assert.match(bridge.stderr, /startup failed: Seech MCP request to http:\/\/127\.0\.0\.1:\d+\/mcp failed:/);
  assert.equal(bridge.stderr.includes(secret), false);
});

test("an upstream tool call timeout becomes an explicit JSON-RPC error and the bridge stays usable", async (t) => {
  const secret = "seech_mcp_slow_tool_secret";
  const mock = await startMockSeech({ token: secret });
  t.after(() => mock.close());
  const bridge = spawnBridge({
    env: {
      SEECH_MCP_TOKEN: secret,
      SEECH_MCP_ENDPOINT: mock.endpoint,
      SEECH_MCP_TIMEOUT_MS: "500",
    },
  });
  t.after(() => bridge.kill());

  await bridge.initialize();
  const slow = await bridge.request("tools/call", {
    name: "mock_slow",
    arguments: {},
  });
  assert.equal(slow.error.code, -32001);
  assert.equal(slow.error.message, "Seech MCP request timed out after 500 ms.");
  assert.equal(JSON.stringify(slow).includes(secret), false);

  const tools = await bridge.request("tools/list", {});
  assert.equal(tools.result.tools.length, 2);

  const exit = await bridge.closeInput();
  assert.deepEqual(exit, { code: 0, signal: null });
  assert.deepEqual(bridge.invalidStdout, []);
  assert.equal(bridge.stderr, "");
  assert.equal(bridge.stdout.join("\n").includes(secret), false);
});

test("a runtime error does not echo a token that appears in the endpoint path", async (t) => {
  const secret = "seech_mcp_path_reflect+secret/==";
  const mock = await startMockSeech({ token: secret });
  let mockClosed = false;
  const closeMock = async () => {
    if (!mockClosed) {
      mockClosed = true;
      await mock.close();
    }
  };
  t.after(closeMock);

  const bridge = spawnBridge({
    env: {
      SEECH_MCP_TOKEN: secret,
      SEECH_MCP_ENDPOINT: mock.endpoint.replace(/\/mcp$/, `/${secret}/mcp`),
      SEECH_MCP_TIMEOUT_MS: "2000",
    },
  });
  t.after(() => bridge.kill());

  const init = await bridge.initialize();
  assert.equal(init.result.serverInfo.name, "seech-mock-upstream");

  await closeMock();
  const failed = await bridge.request("tools/call", {
    name: "mock_echo",
    arguments: { text: "after close" },
  });
  assert.equal("result" in failed, false);
  assert.equal(failed.error.code, -32603);
  assert.match(failed.error.message, /failed: /);
  assert.match(failed.error.message, /\[REDACTED\]/);
  assert.equal(JSON.stringify(failed).includes(secret), false);
  assert.equal(JSON.stringify(failed).includes(encodeURIComponent(secret)), false);

  const exit = await bridge.closeInput();
  assert.deepEqual(exit, { code: 0, signal: null });
  assert.deepEqual(bridge.invalidStdout, []);
});

test("startup failures after the upstream handshake close the remote connection promptly", async (t) => {
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body;
    try {
      body = rawBody === "" ? undefined : JSON.parse(rawBody);
    } catch {
      body = undefined;
    }
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      return;
    }
    if (body && body.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            serverInfo: { name: "partial-upstream", version: "1.0.0" },
          },
        }),
      );
      return;
    }
    res.writeHead(202);
    res.end();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    server.close();
    await Promise.race([
      once(server, "close"),
      new Promise((resolve) => setTimeout(resolve, 300)),
    ]);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("test server did not bind a TCP port");
  }

  const secret = "seech_mcp_partial_capability_secret";
  const bridge = spawnBridge({
    env: {
      SEECH_MCP_TOKEN: secret,
      SEECH_MCP_ENDPOINT: `http://127.0.0.1:${address.port}/mcp`,
      SEECH_MCP_TIMEOUT_MS: "400",
    },
  });
  t.after(() => bridge.kill());

  const started = Date.now();
  let timer;
  const exit = await Promise.race([
    bridge.exitPromise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("bridge stayed alive after a startup failure")),
        2500,
      );
    }),
  ]);
  clearTimeout(timer);
  const elapsed = Date.now() - started;
  assert.deepEqual(exit, { code: 1, signal: null });
  assert.ok(elapsed < 2000, `startup failure cleanup took ${elapsed} ms`);
  assert.deepEqual(bridge.stdout, []);
  assert.match(bridge.stderr, /startup failed: Server does not support tools/);
  assert.equal(bridge.stderr.includes(secret), false);
});

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("test server did not bind a TCP port");
  }
  return address.port;
}

test("upstream server notifications are relayed after local initialization", async (t) => {
  const secret = "seech_mcp_notify_secret";
  const sockets = new Set();
  const requests = [];
  let sse;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body;
    try {
      body = rawBody === "" ? undefined : JSON.parse(rawBody);
    } catch {
      body = undefined;
    }
    requests.push({ method: req.method, authorization: req.headers.authorization, body });
    if (req.headers.authorization !== `Bearer ${secret}`) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("bad token");
      return;
    }
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.flushHeaders();
      sse = res;
      return;
    }
    if (body?.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { logging: {}, resources: { listChanged: true }, tools: { listChanged: true } },
            serverInfo: { name: "notify-upstream", version: "1.0.0" },
          },
        }),
      );
      return;
    }
    res.writeHead(202);
    res.end();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const port = await listen(server);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    server.close();
    await Promise.race([once(server, "close"), new Promise((resolve) => setTimeout(resolve, 300))]);
  });

  const bridge = spawnBridge({
    env: {
      SEECH_MCP_TOKEN: secret,
      SEECH_MCP_ENDPOINT: `http://127.0.0.1:${port}/mcp`,
      SEECH_MCP_TIMEOUT_MS: "3000",
    },
  });
  t.after(() => bridge.kill());

  await waitFor(() => sse);
  assert.equal(requests.find((entry) => entry.method === "GET")?.authorization, `Bearer ${secret}`);

  sse.write(
    `event: message\ndata: ${JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/tools/list_changed",
    })}\n\n`,
  );
  sse.write(
    `event: message\ndata: ${JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/message",
      params: { level: "info", data: "hello from upstream" },
    })}\n\n`,
  );
  // Notifications that arrive before the local client initializes are queued
  // and delivered after notifications/initialized.
  await new Promise((resolve) => setTimeout(resolve, 100));
  await bridge.initialize();

  await waitFor(
    () =>
      bridge.rawResponses.some((message) => message.method === "notifications/tools/list_changed") &&
      bridge.rawResponses.some((message) => message.method === "notifications/message"),
  );
  const notifications = bridge.rawResponses.filter((message) => typeof message.method === "string");
  assert.deepEqual(
    notifications.map((message) => message.method),
    ["notifications/tools/list_changed", "notifications/message"],
  );
  assert.deepEqual(notifications[0], {
    jsonrpc: "2.0",
    method: "notifications/tools/list_changed",
  });
  assert.deepEqual(notifications[1], {
    jsonrpc: "2.0",
    method: "notifications/message",
    params: { level: "info", data: "hello from upstream" },
  });

  const exit = await bridge.closeInput();
  assert.deepEqual(exit, { code: 0, signal: null });
  assert.deepEqual(bridge.invalidStdout, []);
  assert.equal(bridge.stderr, "");
  assert.equal(bridge.stdout.join("\n").includes(secret), false);
});

test("local request cancellation is forwarded to the upstream server", async (t) => {
  const secret = "seech_mcp_cancel_secret";
  const sockets = new Set();
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body;
    try {
      body = rawBody === "" ? undefined : JSON.parse(rawBody);
    } catch {
      body = undefined;
    }
    requests.push({ method: req.method, authorization: req.headers.authorization, body });
    if (req.method === "GET") {
      res.writeHead(405);
      res.end();
      return;
    }
    if (body?.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { logging: {}, resources: {}, tools: {} },
            serverInfo: { name: "cancel-upstream", version: "1.0.0" },
          },
        }),
      );
      return;
    }
    if (body?.method === "tools/call") {
      return; // Hang until cancelled or torn down.
    }
    res.writeHead(202);
    res.end();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const port = await listen(server);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    server.close();
    await Promise.race([once(server, "close"), new Promise((resolve) => setTimeout(resolve, 300))]);
  });

  const bridge = spawnBridge({
    env: {
      SEECH_MCP_TOKEN: secret,
      SEECH_MCP_ENDPOINT: `http://127.0.0.1:${port}/mcp`,
      SEECH_MCP_TIMEOUT_MS: "4000",
    },
  });
  t.after(() => bridge.kill());

  await bridge.initialize();
  const pending = bridge
    .request("tools/call", { name: "slow", arguments: {} }, { id: 77, timeoutMs: 5000 })
    .catch((error) => ({ error: error.message }));
  await waitFor(() =>
    requests.some((entry) => entry.body?.method === "tools/call"),
  );

  bridge.notify("notifications/cancelled", { requestId: 77, reason: "user cancelled" });
  await waitFor(() =>
    requests.some((entry) => entry.body?.method === "notifications/cancelled"),
  );
  const cancelled = requests.find((entry) => entry.body?.method === "notifications/cancelled");
  assert.equal(cancelled.authorization, `Bearer ${secret}`);
  assert.equal(cancelled.body.params.requestId, 1);
  assert.equal(cancelled.body.params.reason, "user cancelled");
  assert.equal(
    bridge.rawResponses.some((message) => message.id === 77),
    false,
    "a cancelled request must not receive a response",
  );

  const exit = await bridge.closeInput();
  assert.deepEqual(exit, { code: 0, signal: null });
  await pending;
  assert.deepEqual(bridge.invalidStdout, []);
  assert.equal(bridge.stderr, "");
  assert.equal(bridge.stdout.join("\n").includes(secret), false);
});
