import type { ContractPartModule } from "./contract-part.ts";

/**
 * What `#contract-part-modules` looks like to TypeScript. The two implementations need Node's and Vite's
 * global types; the board type-checks this package with neither, so it must not be sent to either file.
 */
export declare const contractPartModules: readonly ContractPartModule[];
