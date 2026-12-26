/// <reference types="vite/client" />
import type { ContractPartModule } from "./contract-part.ts";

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

function toPartFile(globPath: string): string {
  return globPath.replace(/^\.\//u, "api-definition/").replace(/^\.\.\//u, "");
}

export const contractPartModules: readonly ContractPartModule[] = Object.entries(found)
  .map(([path, module]) => ({ file: toPartFile(path), module }))
  .sort((a, b) => (a.file < b.file ? -1 : 1));
