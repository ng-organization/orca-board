import type { Page } from "playwright-core";
import { z } from "zod";

// Browser reading for the #1064 board test. Selector contract already fixed by #352 / #431 / #457:
// - the project list is `[data-testid="project-list"]` (overview) or `[data-testid="sidebar-project-list"]` (left column,
//   what a wide window shows); whichever is visible is read;
// - each project block is `[data-testid="project-section-<project id>"]` with `data-project-name` (the shown name),
//   its row `[data-testid="project-row-<project id>"]` (toggle: the element carrying `aria-expanded`);
// - each terminal row is `[role="treeitem"][data-terminal-id="<terminal id>"]`.
// A row that is not inside any project block is read with its parent element as its surroundings.

const LISTS: readonly string[] = ['[data-testid="project-list"]', '[data-testid="sidebar-project-list"]'];

const RowPlaceSchema = z.object({
  /** Project id of the block holding the row (`other` for the catch-all block), or null outside every block. */
  section: z.string().nullable(),
  sectionName: z.string().nullable(),
  /** Visible text of the block holding the row (header and rows), or of the row's parent element. */
  aroundText: z.string(),
});
export type RowPlace = z.infer<typeof RowPlaceSchema>;

const RowPlacesSchema = z.record(z.string(), RowPlaceSchema.nullable());

/** Opens every collapsed project block in the project list (one pass; call again after blocks change). */
export async function openEveryProject(page: Page): Promise<void> {
  const selector = LISTS.flatMap((list) => [
    `${list} [data-testid^="project-row-"] [aria-expanded="false"]`,
    `${list} [data-testid^="project-row-"][aria-expanded="false"]`,
  ]).join(", ");
  const toggles = page.locator(selector).filter({ visible: true });
  for (let round = 0; round < 16; round += 1) {
    if ((await toggles.count()) === 0) return;
    await toggles.first().click();
  }
}

/** Where the visible project list shows each terminal row of `ids` (null when the row is not shown). */
export async function readRowPlaces(page: Page, ids: readonly string[]): Promise<Readonly<Record<string, RowPlace | null>>> {
  const raw: unknown = await page.evaluate(`(() => {
    const ids = ${JSON.stringify(ids)};
    const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const list = [...document.querySelectorAll(${JSON.stringify(LISTS.join(", "))})].find(shown) ?? null;
    const out = {};
    for (const id of ids) {
      const row = list === null ? null : [...list.querySelectorAll('[role="treeitem"][data-terminal-id]')]
        .find((el) => el.getAttribute("data-terminal-id") === id && shown(el)) ?? null;
      if (row === null) { out[id] = null; continue; }
      const section = row.closest('[data-testid^="project-section-"]');
      const around = section ?? row.parentElement ?? row;
      out[id] = {
        section: section === null ? null : (section.getAttribute("data-testid") ?? "").slice("project-section-".length),
        sectionName: section === null ? null : section.getAttribute("data-project-name"),
        aroundText: (around.innerText ?? around.textContent ?? "").replace(/\\s+/g, " ").trim(),
      };
    }
    return out;
  })()`);
  return RowPlacesSchema.parse(raw);
}
