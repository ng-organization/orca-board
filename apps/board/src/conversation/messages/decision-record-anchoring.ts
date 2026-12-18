import type { ApprovalDecisionRecord } from "../../questions/question-store.ts";
import type { GroupedConversationItem } from "../activity/activity-grouping.ts";

export interface AnchoredDecisionBuckets {
  readonly leading: readonly ApprovalDecisionRecord[];
  readonly afterItemByIndex: ReadonlyMap<number, readonly ApprovalDecisionRecord[]>;
  readonly trailing: readonly ApprovalDecisionRecord[];
}

const EMPTY_RECORDS: readonly ApprovalDecisionRecord[] = [];

function buildBlockToItemIndexMap(
  items: readonly GroupedConversationItem[],
): ReadonlyMap<string, number> {
  const map = new Map<string, number>();
  for (const [index, item] of items.entries()) {
    if (item.kind === "single_block") {
      map.set(item.block.id, index);
      continue;
    }
    for (const block of item.blocks) {
      map.set(block.id, index);
    }
  }
  return map;
}

export function groupDecisionRecordsByAnchor(
  items: readonly GroupedConversationItem[],
  records: readonly ApprovalDecisionRecord[],
): AnchoredDecisionBuckets {
  if (records.length === 0) {
    return { leading: EMPTY_RECORDS, afterItemByIndex: new Map(), trailing: EMPTY_RECORDS };
  }
  const blockToItemIndex = buildBlockToItemIndexMap(items);
  const leading: ApprovalDecisionRecord[] = [];
  const afterItemByIndex = new Map<number, ApprovalDecisionRecord[]>();
  const trailing: ApprovalDecisionRecord[] = [];

  for (const record of records) {
    if (record.afterBlockId === null) {
      leading.push(record);
      continue;
    }
    const itemIndex = blockToItemIndex.get(record.afterBlockId);
    if (itemIndex === undefined) {
      trailing.push(record);
      continue;
    }
    const existing = afterItemByIndex.get(itemIndex);
    if (existing !== undefined) {
      existing.push(record);
    } else {
      afterItemByIndex.set(itemIndex, [record]);
    }
  }
  return { leading, afterItemByIndex, trailing };
}
