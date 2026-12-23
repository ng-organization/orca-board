/// <reference types="vite/types/importMeta.d.ts" />
import type { MessagePartModule } from "./message-parts.ts";

/** The excluded names are the ones part-modules.node.ts leaves out. */
const modulesByPath = import.meta.glob(
  [
    "../{zh-CN,en}/*.part.ts",
    "!../{zh-CN,en}/*.test.*",
    "!../{zh-CN,en}/*-test-fixture.*",
    "!../{zh-CN,en}/*.{integration,e2e}-helper.*",
  ],
  { eager: true },
);

export const messagePartModules: readonly MessagePartModule[] = Object.entries(modulesByPath)
  .map(([path, module]) => ({ file: path.slice("../".length), module }))
  .sort((a, b) => (a.file < b.file ? -1 : 1));
