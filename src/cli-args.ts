import { CLI_VERSION } from "./config.js";

export class CliError extends Error {
  override readonly name = "CliError";
}

export type CliAction = "serve" | "help" | "version";

export const HELP_TEXT = `seech-mcp ${CLI_VERSION} - stdio bridge for the Seech MCP server

Usage:
  seech-mcp
  seech-mcp --help
  seech-mcp --version

Environment:
  SEECH_MCP_TOKEN       Read-only Seech MCP token. When omitted, the bridge serves
                        Seech tool and resource metadata only and rejects tool
                        calls and resource reads with an explicit error.
  SEECH_MCP_ENDPOINT    Upstream Streamable HTTP endpoint
                        (default: https://useseech.com/mcp).
                        Must be https; http is accepted only for localhost.
  SEECH_MCP_TIMEOUT_MS  Upstream request timeout in milliseconds (default: 30000).

The token is read only from SEECH_MCP_TOKEN, never from command-line arguments.
stdout is reserved for JSON-RPC messages; diagnostics go to stderr.
`;

/**
 * Accepts no positional arguments and no token flag. In particular --token is
 * rejected outright because process listings can expose command-line values.
 */
export function parseCliArgs(argv: readonly string[]): CliAction {
  if (argv.some((arg) => arg === "--token" || arg.startsWith("--token="))) {
    throw new CliError(
      "--token is not supported because command-line arguments can leak into process listings. Set SEECH_MCP_TOKEN in the environment instead.",
    );
  }
  if (argv.length === 0) {
    return "serve";
  }
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    return "help";
  }
  if (argv.length === 1 && argv[0] === "--version") {
    return "version";
  }
  throw new CliError("Unsupported argument. Run seech-mcp --help for usage.");
}
