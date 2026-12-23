import { spawnSync } from "node:child_process";

const image = process.argv[2] ?? "seech-mcp:test";

const requests = [
  {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "docker-smoke", version: "1.0.0" },
    },
  },
  { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
  { jsonrpc: "2.0", id: 3, method: "resources/list", params: {} },
  { jsonrpc: "2.0", id: 4, method: "resources/templates/list", params: {} },
];

function fail(message, run) {
  console.error(message);
  if (run) {
    console.error("status:", run.status, "signal:", run.signal);
    console.error("stderr:", run.stderr);
    console.error("stdout:", run.stdout);
  }
  process.exit(1);
}

// 1. Execute the real image entrypoint with no Seech environment variables.
const hostStarted = Date.now();
const run = spawnSync(
  "docker",
  ["run", "--rm", "-i", "--read-only", "--cap-drop", "ALL", image],
  {
    input: `${requests.map((request) => JSON.stringify(request)).join("\n")}\n`,
    encoding: "utf8",
    timeout: 20_000,
  },
);
const hostElapsedMs = Date.now() - hostStarted;

if (run.error) {
  fail(`docker smoke could not start: ${run.error.message}`);
}
if (run.status !== 0) {
  fail(`docker smoke failed with exit ${run.status}`, run);
}
if (run.stderr.trim() !== "") {
  fail(`docker smoke wrote unexpected stderr: ${run.stderr}`, run);
}

const lines = run.stdout.trim().split(/\r?\n/);
const messages = lines.map((line) => JSON.parse(line));
const byId = new Map(messages.map((message) => [message.id, message]));

const init = byId.get(1)?.result;
const tools = byId.get(2)?.result?.tools;
const resources = byId.get(3)?.result?.resources;
const templates = byId.get(4)?.result?.resourceTemplates;

if (init?.serverInfo?.name !== "seech" || init?.serverInfo?.version !== "0.1.0") {
  fail("unexpected initialize result:", JSON.stringify(init, null, 2));
}
if (!Array.isArray(tools) || tools.length !== 8) {
  fail(`expected 8 tools, got ${tools?.length}`);
}
for (const tool of tools) {
  const annotations = tool.annotations ?? {};
  const annotationsOk =
    typeof annotations.title === "string" &&
    annotations.title.length > 0 &&
    annotations.readOnlyHint === true &&
    annotations.idempotentHint === true &&
    annotations.destructiveHint === false &&
    annotations.openWorldHint === false;
  if (!annotationsOk) {
    fail(`missing or wrong annotations for ${tool.name}: ${JSON.stringify(annotations)}`);
  }
}
if (
  !Array.isArray(resources) ||
  resources.length !== 1 ||
  resources[0].uri !== "seech://decisions/index"
) {
  fail("unexpected resources/list:", JSON.stringify(resources));
}
if (
  !Array.isArray(templates) ||
  templates.length !== 1 ||
  templates[0].uriTemplate !== "seech://decisions/{code}"
) {
  fail("unexpected resources/templates/list:", JSON.stringify(templates));
}

// 2. Verify the expected non-root user.
const idRun = spawnSync("docker", ["run", "--rm", "--entrypoint", "id", image], {
  encoding: "utf8",
  timeout: 15_000,
});
if (idRun.status !== 0 || !/\buid=1000\(node\)/.test(idRun.stdout)) {
  fail("container is not running as the expected non-root user", idRun);
}

// 3. Measure initialize + tools/list inside the container, excluding Docker
// Desktop / daemon startup overhead on the host.
const benchmark = `
const { spawn } = require("node:child_process");
const input =
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "in-container-bench", version: "1.0.0" } } }) +
  "\\n" +
  JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) +
  "\\n";
const started = performance.now();
const child = spawn(process.execPath, ["dist/cli.js"], { stdio: ["pipe", "pipe", "pipe"] });
let out = "";
let err = "";
child.stdout.on("data", (chunk) => { out += chunk; });
child.stderr.on("data", (chunk) => { err += chunk; });
child.stdin.end(input);
child.on("close", (code) => {
  const elapsedMs = Math.round(performance.now() - started);
  let ok = code === 0 && err === "";
  try {
    const replies = out.trim().split(/\\r?\\n/).map((line) => JSON.parse(line));
    const tools = replies.find((reply) => reply.id === 2)?.result?.tools;
    ok = ok && Array.isArray(tools) && tools.length === 8;
  } catch {
    ok = false;
  }
  console.log(JSON.stringify({ ok, elapsedMs, code, stderr: err }));
  process.exit(ok ? 0 : 1);
});
`;
const benchRun = spawnSync(
  "docker",
  ["run", "--rm", "--entrypoint", "node", image, "-e", benchmark],
  { encoding: "utf8", timeout: 20_000 },
);
if (benchRun.error || benchRun.status !== 0) {
  fail("in-container initialize + tools/list benchmark failed", benchRun);
}
let bench;
try {
  bench = JSON.parse(benchRun.stdout.trim().split(/\r?\n/).at(-1));
} catch {
  fail("in-container benchmark did not return JSON", benchRun);
}
if (!bench.ok || bench.stderr !== "" || bench.elapsedMs >= 2000) {
  fail(`in-container benchmark failed or exceeded 2000 ms: ${JSON.stringify(bench)}`, benchRun);
}

console.log(
  `docker smoke ok: ${tools.length} tools, ${resources.length} resource + ${templates.length} template, uid=node, in-container ${bench.elapsedMs} ms (host docker run ${hostElapsedMs} ms)`,
);
console.log("initialize:", JSON.stringify(init));
console.log("stdout:", run.stdout.trim());
