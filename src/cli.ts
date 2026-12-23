#!/usr/bin/env node
import process from "node:process";

import { CLI_VERSION, ConfigError, ENV_TOKEN, loadConfig } from "./config.js";
import { CliError, HELP_TEXT, parseCliArgs } from "./cli-args.js";
import type { StartedProxy } from "./proxy.js";
import { errorName, safeErrorMessage, sanitizeText, toSingleLine } from "./redact.js";

let activeToken: string | undefined;

function writeStderr(line: string): void {
  process.stderr.write(`${toSingleLine(sanitizeText(line, activeToken))}\n`);
}

function failureLine(error: unknown, prefix: string): string {
  const message = safeErrorMessage(error, activeToken);
  return `${prefix}: ${message}`;
}

async function main(): Promise<void> {
  const env = process.env;
  // Keep a scrubbed copy available even if configuration validation fails.
  activeToken = env[ENV_TOKEN]?.trim() || undefined;

  let action;
  try {
    action = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof CliError) {
      writeStderr(`seech-mcp: ${error.message}`);
      process.exitCode = 2;
      return;
    }
    throw error;
  }

  if (action === "help") {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (action === "version") {
    process.stdout.write(`seech-mcp ${CLI_VERSION}\n`);
    return;
  }

  let config;
  try {
    config = loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      writeStderr(`seech-mcp: ${error.message}`);
      process.exitCode = 2;
      return;
    }
    throw error;
  }
  activeToken = config.token;

  let started: StartedProxy;
  try {
    // Load the MCP SDK only when actually serving. --help, --version and
    // configuration errors stay fast and never import the transport stack.
    const { startStdioProxy } = await import("./proxy.js");
    started = await startStdioProxy(config, {
      onProtocolError: (error) => {
        writeStderr(`seech-mcp: protocol error: ${errorName(error)}: ${error.message}`);
      },
    });
  } catch (error) {
    writeStderr(`seech-mcp: startup failed: ${safeErrorMessage(error, activeToken)}`);
    process.exitCode = 1;
    return;
  }

  let shuttingDown = false;
  const shutdown = (code: number): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    // If a transport leaves a handle behind, exit shortly after the graceful
    // close. The timer is unref'ed so it never keeps a finished process alive.
    const forceExit = setTimeout(() => process.exit(code), 500);
    forceExit.unref();

    void (async () => {
      try {
        await started.close();
      } catch {
        // Best-effort shutdown; the exit code is already decided.
      }
      process.exitCode = code;
    })();
  };

  started.server.onclose = () => {
    if (!shuttingDown) {
      writeStderr("seech-mcp: local MCP transport closed unexpectedly");
      shutdown(1);
    }
  };

  process.stdin.once("end", () => shutdown(0));
  process.stdin.once("close", () => shutdown(0));
  process.once("SIGINT", () => shutdown(0));
  process.once("SIGTERM", () => shutdown(0));

  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") {
      shutdown(0);
      return;
    }
    writeStderr(failureLine(error, "seech-mcp: stdout error"));
    shutdown(1);
  });

  process.once("uncaughtException", (error) => {
    writeStderr(failureLine(error, "seech-mcp: fatal error"));
    shutdown(1);
  });

  process.once("unhandledRejection", (reason) => {
    writeStderr(failureLine(reason, "seech-mcp: unhandled rejection"));
    shutdown(1);
  });
}

void main().catch((error: unknown) => {
  writeStderr(failureLine(error, "seech-mcp: fatal error"));
  process.exitCode = 1;
});
