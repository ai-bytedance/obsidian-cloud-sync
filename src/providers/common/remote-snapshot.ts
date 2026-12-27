import { FileInfo } from './storage-provider';

export interface RemoteSnapshot {
  cursor: string;
  files: FileInfo[];
}

export interface ChangeFeed {
  currentCursor(): Promise<string>;
  changesSince(cursor: string): Promise<{ cursor: string; changed: boolean }>;
}

// A cursor is acquired before the scan so that changes during enumeration
// are never skipped. Changed or expired feeds trigger a fresh complete scan.
export async function incrementalSnapshot(feed: ChangeFeed, scan: () => Promise<FileInfo[]>,
                                          previous?: RemoteSnapshot): Promise<RemoteSnapshot> {
  let cursor: string;
  if (previous) {
    try {
      const next = await feed.changesSince(previous.cursor);
      if (!next.cursor) throw new Error('云盘未返回有效的变更游标');
      if (!next.changed) return { cursor: next.cursor, files: previous.files };
      cursor = next.cursor;
    } catch (error) {
      if (!['NOT_FOUND', 'GONE', 'CURSOR_EXPIRED'].includes(error.code)) throw error;
      cursor = await feed.currentCursor();
    }
  } else {
    cursor = await feed.currentCursor();
  }
  if (!cursor) throw new Error('云盘未返回有效的变更游标');
  for (let attempt = 0; attempt < 3; attempt++) {
    const files = await scan();
    const after = await feed.changesSince(cursor);
    if (!after.cursor) throw new Error('云盘未返回有效的变更游标');
    if (!after.changed) return { cursor: after.cursor, files };
    cursor = after.cursor;
  }
  throw new Error('云盘在目录扫描期间持续变化，请稍后重试');
}
