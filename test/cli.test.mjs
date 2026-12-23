import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { CLI_PATH, ROOT, spawnBridge } from "./helpers.mjs";

const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));

test("CLI surface is wired as a Node executable package", () => {
  assert.equal(pkg.name, "seech-mcp");
  assert.equal(pkg.license, "Apache-2.0");
  assert.deepEqual(pkg.bin, { "seech-mcp": "dist/cli.js" });
  const firstLine = readFileSync(CLI_PATH, "utf8").split(/\r?\n/, 1)[0];
  assert.equal(firstLine, "#!/usr/bin/env node");
});

test("--help and --version exit 0 without touching stdio protocol", async (t) => {
  const help = spawnBridge({ args: ["--help"] });
  t.after(() => help.kill());
  const helpExit = await help.exitPromise;
  assert.deepEqual(helpExit, { code: 0, signal: null });
  const helpText = help.stdout.join("\n");
  assert.match(helpText, /Usage:/);
  assert.match(helpText, /SEECH_MCP_TOKEN/);
  assert.match(helpText, /SEECH_MCP_ENDPOINT/);
  assert.match(helpText, /SEECH_MCP_TIMEOUT_MS/);
  assert.match(helpText, /never from command-line arguments/);
  assert.equal(help.stderr, "");

  const version = spawnBridge({ args: ["--version"] });
  t.after(() => version.kill());
  const versionExit = await version.exitPromise;
  assert.deepEqual(versionExit, { code: 0, signal: null });
  assert.deepEqual(version.stdout, [`seech-mcp ${pkg.version}`]);
  assert.equal(version.stderr, "");
});

test("--token variants and unknown positional arguments are rejected without echo", async (t) => {
  const cases = [
    { args: ["--token", "super_secret_argv_1"] },
    { args: ["--token=super_secret_argv_2"] },
    { args: ["--other", "super_secret_argv_3"] },
    { args: ["super_secret_argv_4"] },
  ];
  for (const entry of cases) {
    const bridge = spawnBridge({ args: entry.args });
    t.after(() => bridge.kill());
    const exit = await bridge.exitPromise;
    assert.deepEqual(exit, { code: 2, signal: null }, `args: ${entry.args.join(" ")}`);
    assert.deepEqual(bridge.stdout, []);
    assert.match(bridge.stderr, /^seech-mcp: /);
    assert.equal(bridge.stderr.includes("super_secret_argv"), false);
    if (entry.args[0].startsWith("--token")) {
      assert.match(bridge.stderr, /Set SEECH_MCP_TOKEN in the environment instead/);
    }
  }
});

test("invalid environment configuration fails fast with exit 2 and no secrets echoed", async (t) => {
  const cases = [
    {
      env: { SEECH_MCP_TIMEOUT_MS: "soon" },
      pattern: /SEECH_MCP_TIMEOUT_MS must be an integer/,
    },
    {
      env: { SEECH_MCP_TIMEOUT_MS: "0" },
      pattern: /SEECH_MCP_TIMEOUT_MS must be an integer/,
    },
    {
      env: { SEECH_MCP_ENDPOINT: "http://example.com/mcp" },
      pattern: /must use https/,
    },
    {
      env: { SEECH_MCP_ENDPOINT: "ftp://example.com/mcp" },
      pattern: /must use https/,
    },
    {
      env: { SEECH_MCP_ENDPOINT: "not a url" },
      pattern: /not a valid URL/,
    },
    {
      env: { SEECH_MCP_ENDPOINT: "https://user:endpoint_secret@example.com/mcp" },
      pattern: /must not contain embedded credentials/,
      forbidden: "endpoint_secret",
    },
    {
      env: { SEECH_MCP_TOKEN: "line1\nline2_secret" },
      pattern: /SEECH_MCP_TOKEN must be a valid Bearer token/,
      forbidden: "line2_secret",
    },
    {
      env: { SEECH_MCP_TOKEN: 'seech_mcp_bad"quote_secret' },
      pattern: /SEECH_MCP_TOKEN must be a valid Bearer token/,
      forbidden: "quote_secret",
    },
    {
      env: { SEECH_MCP_TOKEN: "seech_mcp_bad\\slash_secret" },
      pattern: /SEECH_MCP_TOKEN must be a valid Bearer token/,
      forbidden: "slash_secret",
    },
  ];

  for (const entry of cases) {
    const bridge = spawnBridge({ env: entry.env });
    t.after(() => bridge.kill());
    const exit = await bridge.exitPromise;
    assert.deepEqual(exit, { code: 2, signal: null });
    assert.deepEqual(bridge.stdout, []);
    assert.match(bridge.stderr, entry.pattern);
    if (entry.forbidden) {
      assert.equal(bridge.stderr.includes(entry.forbidden), false);
    }
  }
});

test(
  "SIGTERM shuts the bridge down with exit 0 and no stdout noise",
  { skip: process.platform === "win32" ? "Windows cannot deliver SIGTERM to a child process" : false },
  async (t) => {
    const bridge = spawnBridge({ env: { SEECH_MCP_TOKEN: "   " } });
    t.after(() => bridge.kill());
    await bridge.initialize();
    bridge.child.kill("SIGTERM");
    const exit = await bridge.exitPromise;
    assert.deepEqual(exit, { code: 0, signal: null });
    assert.deepEqual(bridge.invalidStdout, []);
    assert.equal(bridge.stderr, "");
  },
);

test("token redaction covers encoded reflections and error text is capped at MAX_ERROR_LENGTH", async () => {
  const { MAX_ERROR_LENGTH, safeErrorMessage, sanitizeText } = await import(
    "../dist/redact.js"
  );
  const token = "Aa+bb/cc~==";
  const encoded = encodeURIComponent(token);
  const slashEscaped = token.replaceAll("/", "\\/");
  const variants = [
    ...new Set([
      token,
      token.toLowerCase(),
      encoded,
      encoded.toLowerCase(),
      slashEscaped,
      token.replaceAll("/", "\\\\/"),
      encoded.replaceAll("~", "%7E"),
      encodeURIComponent(encoded),
      encodeURIComponent(encoded.replaceAll("~", "%7E")),
    ]),
  ];
  const text = variants.map((variant) => `[${variant}]`).join(" | ");
  const safe = sanitizeText(text, token);
  for (const variant of variants) {
    assert.equal(
      safe.toLowerCase().includes(variant.toLowerCase()),
      false,
      `unredacted variant: ${variant}`,
    );
  }
  assert.equal(safe.split("[REDACTED]").length - 1, variants.length);

  const bounded = safeErrorMessage(new Error("x".repeat(MAX_ERROR_LENGTH + 500)), token);
  assert.equal(bounded.length, MAX_ERROR_LENGTH);
  assert.match(bounded, /\.\.\. \[truncated\]$/);

  const singleLine = safeErrorMessage(new Error("line1\nline2\u001b[31mred"), token);
  assert.equal(singleLine.includes("\n"), false);
  assert.equal(singleLine.includes("\u001b"), false);
  assert.match(singleLine, /^line1\\nline2\\u001b\[31mred$/);

  // An invalid token can still reach stderr redaction before config validation.
  assert.equal(sanitizeText("bad \uD800 token", "\uD800"), "bad [REDACTED] token");
});

test("structured error data stays valid JSON when the token matches JSON literals", async () => {
  const { mapUpstreamError } = await import("../dist/proxy.js");
  const { McpError } = await import("@modelcontextprotocol/sdk/types.js");
  const config = {
    token: "2",
    endpoint: new URL("https://useseech.com/mcp"),
    timeoutMs: 1000,
  };
  const mapped = mapUpstreamError(
    new McpError(-32000, "failed 2", { count: 2, ok: true, nested: { two: "2" } }),
    config,
  );
  assert.equal(mapped.code, -32000);
  assert.equal(mapped.message, "failed [REDACTED]");
  assert.deepEqual(mapped.data, {
    count: "[REDACTED]",
    ok: true,
    nested: { two: "[REDACTED]" },
  });
  assert.equal(
    JSON.stringify({ message: mapped.message, data: mapped.data }).includes("2"),
    false,
  );

  for (const [token, value] of [
    ["true", true],
    ["null", null],
    ["1", 1],
  ]) {
    const result = mapUpstreamError(
      new McpError(-32000, "boom", value),
      { ...config, token },
    );
    assert.equal(result.code, -32000);
    assert.equal(result.data, "[REDACTED]");
  }
});
