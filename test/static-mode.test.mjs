import assert from "node:assert/strict";
import test from "node:test";

import { FIXTURE, spawnBridge, waitFor } from "./helpers.mjs";

const TOKEN_REQUIRED =
  "SEECH_MCP_TOKEN is required. Generate a read-only token via /mcp connect in your Seech workspace (https://useseech.com/).";

test("no-token mode serves the exact Seech discovery surface and rejects calls/reads", async (t) => {
  const bridge = spawnBridge();
  t.after(() => bridge.kill());

  const init = await bridge.initialize("static-audit");
  assert.equal(init.jsonrpc, "2.0");
  assert.deepEqual(init.result, FIXTURE.initialize);

  const tools = await bridge.request("tools/list", {});
  assert.deepEqual(tools.result, FIXTURE.toolsList);
  assert.equal(tools.result.tools.length, 8);
  for (const tool of tools.result.tools) {
    assert.deepEqual(
      Object.keys(tool.annotations).sort(),
      ["destructiveHint", "idempotentHint", "openWorldHint", "readOnlyHint", "title"],
      `${tool.name} must carry all five annotations`,
    );
    assert.equal(tool.annotations.title, tool.title);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.idempotentHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.annotations.openWorldHint, false);
  }

  const resources = await bridge.request("resources/list", {});
  assert.deepEqual(resources.result, FIXTURE.resourcesList);
  assert.equal(resources.result.resources.length, 1);
  assert.equal(resources.result.resources[0].uri, "seech://decisions/index");

  const templates = await bridge.request("resources/templates/list", {});
  assert.deepEqual(templates.result, FIXTURE.resourceTemplatesList);
  assert.equal(templates.result.resourceTemplates.length, 1);
  assert.equal(templates.result.resourceTemplates[0].uriTemplate, "seech://decisions/{code}");

  // Real calls fail explicitly instead of touching upstream or pretending to work.
  const call = await bridge.request("tools/call", {
    name: "search_knowledge",
    arguments: { query: "release" },
  });
  assert.deepEqual(call.result, {
    content: [{ type: "text", text: TOKEN_REQUIRED }],
    isError: true,
  });
  assert.equal("error" in call, false);

  const unknownToolCall = await bridge.request("tools/call", {
    name: "does_not_exist",
    arguments: {},
  });
  assert.equal(unknownToolCall.result.isError, true);
  assert.equal(unknownToolCall.result.content[0].text, TOKEN_REQUIRED);

  const indexRead = await bridge.request("resources/read", {
    uri: "seech://decisions/index",
  });
  assert.equal("result" in indexRead, false);
  assert.deepEqual(indexRead.error, { code: -32602, message: TOKEN_REQUIRED });

  const decisionRead = await bridge.request("resources/read", {
    uri: "seech://decisions/DEC-0042",
  });
  assert.deepEqual(decisionRead.error, { code: -32602, message: TOKEN_REQUIRED });

  const ping = await bridge.request("ping", {});
  assert.deepEqual(ping.result, {});

  const unsupported = await bridge.request("prompts/list", {});
  assert.equal(unsupported.error.code, -32601);

  const exit = await bridge.closeInput();
  assert.deepEqual(exit, { code: 0, signal: null });
  assert.deepEqual(bridge.invalidStdout, []);
  assert.equal(bridge.stderr, "");
  for (const message of bridge.rawResponses) {
    assert.equal(message.jsonrpc, "2.0");
  }
});

test("whitespace-only SEECH_MCP_TOKEN keeps discovery mode", async (t) => {
  const bridge = spawnBridge({ env: { SEECH_MCP_TOKEN: "   \t  " } });
  t.after(() => bridge.kill());

  const init = await bridge.initialize();
  assert.equal(init.result.serverInfo.name, "seech");
  const tools = await bridge.request("tools/list", {});
  assert.equal(tools.result.tools.length, 8);
  const exit = await bridge.closeInput();
  assert.equal(exit.code, 0);
  assert.equal(bridge.stderr, "");
});

test("malformed stdin JSON is reported to stderr and does not poison later requests", async (t) => {
  const bridge = spawnBridge();
  t.after(() => bridge.kill());

  bridge.sendRaw("{this is not json\n");
  bridge.sendRaw("\n");
  bridge.sendRaw('{"jsonrpc":"2.0","id":99,"method":123}\n');

  await waitFor(() => (bridge.stderr.match(/protocol error/g) ?? []).length >= 3);
  const init = await bridge.initialize("after-malformed-input");
  assert.equal(init.result.serverInfo.name, "seech");

  const tools = await bridge.request("tools/list", {});
  assert.equal(tools.result.tools.length, 8);

  const exit = await bridge.closeInput();
  assert.deepEqual(exit, { code: 0, signal: null });
  assert.equal(bridge.stderr.split("protocol error").length - 1, 3);
  assert.match(bridge.stderr, /SyntaxError/);
  assert.deepEqual(bridge.invalidStdout, []);
  assert.equal(bridge.rawResponses.length, 2);
});

test("empty stdin exits cleanly without output", async (t) => {
  const bridge = spawnBridge();
  t.after(() => bridge.kill());

  const started = Date.now();
  const exit = await bridge.closeInput();
  const elapsed = Date.now() - started;
  assert.deepEqual(exit, { code: 0, signal: null });
  assert.ok(elapsed < 2000, `empty-input exit took ${elapsed} ms`);
  assert.deepEqual(bridge.stdout, []);
  assert.equal(bridge.stderr, "");
});
