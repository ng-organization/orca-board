import { expect, it } from "vitest";
import {
  diffOrchestrationTableModels,
  extractOrchestrationRoleModels,
  planOldVersionCleanup,
  scanShimReferencedVersionIds,
} from "./upgrade-table-diff.ts";

const OLD_TOML = `
[roles.lead]
model = "gemini-4-neon-high"

[roles.worker]
model = "gemini-helium-high"

[roles.legacy_helper]
model = "claude-legacy-4"
`;

const NEW_TOML = `
[roles.lead]
model = "gemini-4-neon-high"

[roles.worker]
model = "gemini-helium-877-next"

[roles.verifier]
model = "claude-opus-5-5"
`;

it("extracts role models and computes added, changed, and removed orchestration models", () => {
  expect([...extractOrchestrationRoleModels(OLD_TOML).entries()]).toEqual([
    ["lead", "gemini-4-neon-high"],
    ["worker", "gemini-helium-high"],
    ["legacy_helper", "claude-legacy-4"],
  ]);

  const diff = diffOrchestrationTableModels(OLD_TOML, NEW_TOML);
  expect(diff).toEqual({
    hasChanges: true,
    addedModels: ["claude-opus-5-5", "gemini-helium-877-next"],
    removedModels: ["claude-legacy-4", "gemini-helium-high"],
    roleChanges: [
      { roleId: "legacy_helper", fromModel: "claude-legacy-4", toModel: null },
      { roleId: "verifier", fromModel: null, toModel: "claude-opus-5-5" },
      { roleId: "worker", fromModel: "gemini-helium-high", toModel: "gemini-helium-877-next" },
    ],
  });

  expect(diffOrchestrationTableModels(OLD_TOML, OLD_TOML).hasChanges).toBe(false);
});

it("scans shim scripts for /versions/<id>/ references and skips deleting referenced old versions", () => {
  const installRoot = "/tmp/orca-home/install";
  const gitShim = `#!/bin/bash\nORCA_BOARD_NODE_BIN='${installRoot}/versions/0.8.0/bin/node'\nexec '${installRoot}/versions/0.8.0/bin/node' '/tmp/shims/check.mjs'\n`;
  const ghShim = `#!/bin/bash\nexec '${installRoot}/current/bin/node' '/tmp/shims/gh.mjs'\n`;

  expect([...scanShimReferencedVersionIds([gitShim, ghShim], installRoot)]).toEqual(["0.8.0"]);

  const plan = planOldVersionCleanup({
    availableVersionIds: ["0.7.0", "0.8.0", "0.9.0", "0.10.0", ".staging-tmp"],
    keepVersionIds: ["0.9.0", "0.10.0"],
    shimContents: [gitShim, ghShim],
    installRoot,
  });
  expect(plan).toEqual({
    deleteIds: ["0.7.0"],
    skippedReferencedIds: ["0.8.0"],
  });
});
