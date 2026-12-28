import type { ListMessagesQuery, PlatformBridge } from '@ridisc/platform';
import type { ChatMessage } from '@ridisc/protocol';

export function chronological(a: ChatMessage, b: ChatMessage): number {
  return a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// Deleted rows count towards the storage limit but cannot be used as the UI's
// next cursor. Process each hidden page and keep going until a visible row or EOF.
export async function readHistoryPage(
  bridge: Pick<PlatformBridge, 'listMessages'>,
  query: ListMessagesQuery & { limit: number },
  deleted: ReadonlySet<string>,
  isCurrent: () => boolean,
  applyDeletions: (page: ChatMessage[]) => void,
): Promise<ChatMessage[]> {
  let cursor = query;
  while (isCurrent()) {
    const page = await bridge.listMessages(cursor);
    if (!isCurrent()) return [];
    if (page.length < query.limit || page.some((m) => !m.deleted && !deleted.has(m.id))) return page;
    applyDeletions(page);
    const first = page[0];
    if (!first || (cursor.beforeTs != null && (first.ts > cursor.beforeTs ||
      (first.ts === cursor.beforeTs && (!cursor.beforeId || first.id >= cursor.beforeId))))) return [];
    cursor = { ...query, beforeTs: first.ts, beforeId: first.id };
  }
  return [];
}
