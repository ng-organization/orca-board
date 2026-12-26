import { resolveExecutablePath } from "./executable-paths.ts";

export const PYTHON3_BIN_NAME = "python3";

export interface ResolvePython3BinOptions {
  readonly configuredPath?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pathText?: string | undefined;
}

export function resolvePython3Bin(options?: ResolvePython3BinOptions): string | null {
  const env = options?.env ?? process.env;
  return resolveExecutablePath(PYTHON3_BIN_NAME, {
    configuredPath: options?.configuredPath,
    pathText: options?.pathText ?? env["PATH"],
    env,
    includeWellKnownDirs: false,
  });
}
