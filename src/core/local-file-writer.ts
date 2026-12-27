import { DataAdapter } from 'obsidian';
import { contentHash } from './sync-history';

/** Verify a staged file before publishing it. Never delete the old version on a failed replacement. */
export async function writeVerifiedFile(adapter: DataAdapter, path: string, data: ArrayBuffer, hash: string,
                                       expected: string | undefined, guard: () => void,
                                       preserve: (bytes: ArrayBuffer) => Promise<unknown>) {
  const parent = path.split('/').slice(0, -1).join('/');
  const prefix = (parent ? parent + '/' : '') + '.cloud-sync-' + crypto.randomUUID();
  const staged = prefix + '.tmp', previous = prefix + '.previous';
  let moved = false;
  try {
    guard();
    await adapter.writeBinary(staged, data);
    if (await contentHash(await adapter.readBinary(staged)) !== hash) throw new Error('本地暂存文件校验失败');
    if (expected !== undefined) {
      const old = await adapter.readBinary(path);
      if (await contentHash(old) !== expected) throw new Error('本地文件在同步过程中发生变化: ' + path);
      // Preserve the previous bytes even if the application stops between renames.
      await preserve(old);
      guard();
      if (await contentHash(await adapter.readBinary(path)) !== expected) throw new Error('本地文件在同步过程中发生变化: ' + path);
      guard();
      await adapter.rename(path, previous);
      moved = true;
      if (await contentHash(await adapter.readBinary(previous)) !== expected) throw new Error('本地文件在替换期间发生变化: ' + path);
    }
    guard();
    if (await adapter.exists(path)) throw new Error('本地路径在同步过程中出现: ' + path);
    guard();
    await adapter.rename(staged, path);
    if (await contentHash(await adapter.readBinary(path)) !== hash) throw new Error('本地文件写入校验失败: ' + path);
    if (moved) { await adapter.remove(previous); moved = false; }
  } catch (error) {
    if (moved && !await adapter.exists(path)) {
      try { await adapter.rename(previous, path); moved = false; } catch { /* Keep the previous file for recovery. */ }
    }
    if (moved) throw new Error((error.message || error) + '；原文件暂存于 ' + previous);
    throw error;
  } finally {
    if (await adapter.exists(staged)) await adapter.remove(staged);
  }
}
