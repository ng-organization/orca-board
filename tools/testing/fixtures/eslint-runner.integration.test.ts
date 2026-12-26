import { expect, it } from "vitest";
import { createSyntaxOnlyRepoEslint } from "./eslint-runner.ts";

function getObjectProp(target: unknown, key: string): unknown {
  return typeof target === "object" && target !== null ? Reflect.get(target, key) : undefined;
}

it("keeps projectService, project, and program disabled even when extraOverrideConfig tries to enable them", async () => {
  const eslint = createSyntaxOnlyRepoEslint({
    extraOverrideConfig: [
      {
        files: ["**/*.ts"],
        languageOptions: {
          parserOptions: {
            projectService: true,
            project: true,
          },
        },
      },
    ],
  });

  const config: unknown = await eslint.calculateConfigForFile("tools/sample.test.ts");
  const parserOptions = getObjectProp(getObjectProp(config, "languageOptions"), "parserOptions");

  expect(getObjectProp(parserOptions, "projectService")).toBe(false);
  expect(getObjectProp(parserOptions, "project")).toBe(false);
  expect(getObjectProp(parserOptions, "program")).toBeNull();
});
