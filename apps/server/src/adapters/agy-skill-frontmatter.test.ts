import { expect, it } from "vitest";
import { extractSkillFrontmatterBlock } from "./agy-skill-frontmatter.ts";

it("extracts only YAML frontmatter between --- fences and discards Markdown body", () => {
  const markdown = "\uFEFF---\nname: demo-skill\ndescription: short summary\n---\n\nSECRET_SKILL_BODY\n";
  expect(extractSkillFrontmatterBlock(markdown)).toBe("name: demo-skill\ndescription: short summary");
  expect(extractSkillFrontmatterBlock("---\n---\nBODY")).toBe("");
  expect(extractSkillFrontmatterBlock("plain markdown without frontmatter")).toBeNull();
});
