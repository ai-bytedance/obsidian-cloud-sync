import CloudSyncPlugin from '@main';
import { contentHash } from './sync-history';

interface CachedHash { size: number; mtime: number; ctime: number; hash: string }

// Cache only in the current plugin session. Stat checks and event invalidation
// avoid relying on timestamps alone across restarts or for destructive writes.
export class LocalHashCache {
  private entries = new Map<string, CachedHash>();
  private generation = 0;
  constructor(private plugin: CloudSyncPlugin) {}
  invalidate(path: string, recursive = true) {
    this.generation++;
    this.entries.delete(path);
    if (recursive) for (const key of this.entries.keys()) if (key.startsWith(path + '/')) this.entries.delete(key);
  }
  clear() { this.generation++; this.entries.clear(); }
  async hash(path: string, read: () => Promise<ArrayBuffer>) {
    const adapter = this.plugin.app.vault.adapter;
    const generation = this.generation;
    const before = await adapter.stat(path);
    if (!before || before.type !== 'file') throw new Error('本地文件不存在: ' + path);
    const cached = this.entries.get(path);
    if (generation === this.generation && cached && Number.isFinite(before.ctime) && cached.size === before.size &&
        cached.mtime === before.mtime && cached.ctime === before.ctime) {
      this.entries.delete(path);
      this.entries.set(path, cached);
      return cached.hash;
    }
    const hash = await contentHash(await read());
    const after = await adapter.stat(path);
    if (!after || after.type !== 'file' || before.size !== after.size || before.mtime !== after.mtime ||
        before.ctime !== after.ctime) throw new Error('计算哈希时文件发生变化: ' + path);
    if (generation === this.generation && Number.isFinite(after.ctime)) {
      this.entries.delete(path);
      if (this.entries.size >= 50000) this.entries.delete(this.entries.keys().next().value!);
      this.entries.set(path, { size: after.size, mtime: after.mtime, ctime: after.ctime, hash });
    }
    return hash;
  }
}
