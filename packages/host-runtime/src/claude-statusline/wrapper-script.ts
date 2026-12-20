import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { shellSingleQuote } from "../release/shim-launcher-render.ts";

export const ORCA_STATUSLINE_SHELL_ENV = "ORCA_STATUSLINE_SHELL";
export const ORCA_CLAUDE_STATUSLINE_PREV_CMD_ENV = "ORCA_CLAUDE_STATUSLINE_PREV_CMD";
export const ORCA_CLAUDE_STATUSLINE_STATE_DIR_ENV = "ORCA_CLAUDE_STATUSLINE_STATE_DIR";
export const ORCA_CLAUDE_STATUSLINE_WRAPPER_ENV = "ORCA_CLAUDE_STATUSLINE_WRAPPER";
export const ORCA_CLAUDE_STATUSLINE_ACTIVE_ENV = "ORCA_CLAUDE_STATUSLINE_ACTIVE";

export const CLAUDE_STATUSLINE_BRIDGE_REL_PATH =
  "packages/host-runtime/src/claude-statusline/bridge.ts";

export interface RenderClaudeStatuslineWrapperParams {
  readonly installRoot: string;
  readonly stateDir: string;
  readonly wrapperPath: string;
  readonly prevCmd: string;
}

export interface ParsedClaudeStatuslineWrapper {
  readonly nodeBin: string | null;
  readonly bridgeEntry: string | null;
  readonly stateDir: string | null;
  readonly wrapperPath: string | null;
  readonly prevCmd: string | null;
}

function quotePosixAllowNewlines(value: string): string {
  if (value.includes("\0")) {
    throw new Error("statusline command must not contain NUL bytes");
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function formatManagedStatuslineCommand(wrapperPath: string): string {
  return shellSingleQuote(
    wrapperPath,
    "statusline wrapper path must not contain NUL or newline characters",
  );
}

export function resolveManagedStatuslineTargetPaths(installRoot: string): {
  readonly nodeBin: string;
  readonly bridgeEntry: string;
} {
  return {
    nodeBin: join(installRoot, "current", "bin", "node"),
    bridgeEntry: join(installRoot, "current", "app", CLAUDE_STATUSLINE_BRIDGE_REL_PATH),
  };
}

export function renderClaudeStatuslineWrapper(
  params: RenderClaudeStatuslineWrapperParams,
): string {
  const { nodeBin, bridgeEntry } = resolveManagedStatuslineTargetPaths(params.installRoot);
  const quotedNode = shellSingleQuote(nodeBin);
  const quotedBridge = shellSingleQuote(bridgeEntry);
  const quotedPrevCmd = quotePosixAllowNewlines(params.prevCmd);
  const quotedStateDir = shellSingleQuote(params.stateDir);
  const quotedWrapper = shellSingleQuote(params.wrapperPath);
  const fallbackLine =
    params.prevCmd.length > 0
      ? `exec "$${ORCA_STATUSLINE_SHELL_ENV}" -c ${quotedPrevCmd}`
      : "exit 0";

  return [
    "#!/bin/sh",
    "if [ -x /bin/bash ]; then",
    `  ${ORCA_STATUSLINE_SHELL_ENV}=/bin/bash`,
    "else",
    `  ${ORCA_STATUSLINE_SHELL_ENV}=/bin/sh`,
    "fi",
    `NODE_BIN=${quotedNode}`,
    `BRIDGE_ENTRY=${quotedBridge}`,
    `${ORCA_CLAUDE_STATUSLINE_PREV_CMD_ENV}=${quotedPrevCmd}`,
    `${ORCA_CLAUDE_STATUSLINE_STATE_DIR_ENV}=${quotedStateDir}`,
    `${ORCA_CLAUDE_STATUSLINE_WRAPPER_ENV}=${quotedWrapper}`,
    `export ${ORCA_STATUSLINE_SHELL_ENV} ${ORCA_CLAUDE_STATUSLINE_PREV_CMD_ENV} ${ORCA_CLAUDE_STATUSLINE_STATE_DIR_ENV} ${ORCA_CLAUDE_STATUSLINE_WRAPPER_ENV}`,
    'if [ -x "$NODE_BIN" ] && [ -f "$BRIDGE_ENTRY" ]; then',
    '  exec "$NODE_BIN" "$BRIDGE_ENTRY"',
    "fi",
    fallbackLine,
    "",
  ].join("\n");
}

function readSingleQuotedAssignment(content: string, varName: string): string | null {
  const marker = `\n${varName}='`;
  const startLineIdx = content.startsWith(`${varName}='`)
    ? varName.length + 2
    : (() => {
        const idx = content.indexOf(marker);
        return idx === -1 ? -1 : idx + marker.length;
      })();
  if (startLineIdx === -1) return null;

  let value = "";
  let i = startLineIdx;
  while (i < content.length) {
    const ch = content[i];
    if (ch === "'") {
      if (content.startsWith("'\\''", i)) {
        value += "'";
        i += 4;
        continue;
      }
      return value;
    }
    value += ch ?? "";
    i += 1;
  }
  return null;
}

export function parseClaudeStatuslineWrapper(content: string): ParsedClaudeStatuslineWrapper {
  return {
    nodeBin: readSingleQuotedAssignment(content, "NODE_BIN"),
    bridgeEntry: readSingleQuotedAssignment(content, "BRIDGE_ENTRY"),
    stateDir: readSingleQuotedAssignment(content, ORCA_CLAUDE_STATUSLINE_STATE_DIR_ENV),
    wrapperPath: readSingleQuotedAssignment(content, ORCA_CLAUDE_STATUSLINE_WRAPPER_ENV),
    prevCmd: readSingleQuotedAssignment(content, ORCA_CLAUDE_STATUSLINE_PREV_CMD_ENV),
  };
}

export function readWrapperEmbeddedStateDir(wrapperFile: string): string | null {
  if (!existsSync(wrapperFile)) return null;
  try {
    const parsed = parseClaudeStatuslineWrapper(readFileSync(wrapperFile, "utf8"));
    return parsed.stateDir !== null && parsed.stateDir.length > 0 ? parsed.stateDir : null;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err) {
      const code = err.code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") return null;
    }
    throw err;
  }
}

export function resolveEffectiveStatuslineStateDir(options: {
  readonly wrapperFile: string;
  readonly serviceStateDir?: string | null;
  readonly runtimeStateDir: string;
}): string {
  const embedded = readWrapperEmbeddedStateDir(options.wrapperFile);
  if (embedded !== null) return embedded;
  const service = options.serviceStateDir?.trim();
  if (service !== undefined && service.length > 0) return service;
  return options.runtimeStateDir;
}
