/// <reference types="vite/client" />
import type { ContractPartModule } from "./contract-part.ts";

/** Picked by bundlers through the `module` condition; Vite collects the files at build time. Same filter as part-modules.node.ts. */
const found = import.meta.glob<unknown>(
  [
    "../*/*.part.ts",
    "!../{node_modules,dist,coverage,testing}/**",
    "!../*/*.test.*",
    "!../*/*-test-fixture.*",
    "!../*/*.{integration,e2e}-helper.*",
  ],
  { eager: true },
);

export const contractPartModules: readonly ContractPartModule[] = Object.entries(found)
  .map(([path, module]) => ({ file: path.replace(/^\.\.\//u, ""), module }))
  .sort((a, b) => (a.file < b.file ? -1 : 1));
