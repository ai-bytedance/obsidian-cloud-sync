import CloudSyncPlugin from '@main';
import { contentHash } from './sync-history';
import { SyncPathUtils } from '@src/utils/sync-path-utils';

const ROOT = '.cloud-sync-conflicts';

export interface ConflictEntry {
  path: string;
  original: string;
  side: 'local' | 'remote';
  hash: string;
  modifiedAt?: number;
}

export class ConflictStore {
  constructor(private plugin: CloudSyncPlugin) {}

  private parse(path: string): ConflictEntry {
    const parts = path.split('/');
    if (parts[0] !== ROOT || !['local', 'remote'].includes(parts[1]) ||
        !/^[a-f0-9]{64}$/.test(parts[2]) || parts.length < 4 ||
        SyncPathUtils.normalizeRelativePath(path) !== path) throw new Error('冲突备份路径无效');
    return { path, original: parts.slice(3).join('/'), side: parts[1] as ConflictEntry['side'], hash: parts[2] };
  }

  async list(): Promise<ConflictEntry[]> {
    const adapter = this.plugin.app.vault.adapter;
    if (!await adapter.exists(ROOT)) return [];
    const entries: ConflictEntry[] = [];
    const visited = new Set<string>();
    const walk = async (dir: string, depth: number) => {
      if (depth > 55 || visited.has(dir)) throw new Error('冲突目录扫描超出限制');
      visited.add(dir);
      const listing = await adapter.list(dir);
      for (const path of listing.files) {
        if (!path.startsWith(dir + '/') || path.slice(dir.length + 1).includes('/')) throw new Error('冲突目录清单无效');
        const entry = this.parse(path);
        const stat = await adapter.stat(path);
        if (stat?.type === 'file') entry.modifiedAt = stat.mtime;
        entries.push(entry);
      }
      for (const path of listing.folders) {
        if (!path.startsWith(dir + '/') || path.slice(dir.length + 1).includes('/')) throw new Error('冲突目录清单无效');
        await walk(path, depth + 1);
      }
    };
    await walk(ROOT, 0);
    return entries.sort((a, b) => (b.modifiedAt || 0) - (a.modifiedAt || 0) || a.original.localeCompare(b.original));
  }

  async backup(path: string, content: ArrayBuffer, side: ConflictEntry['side'], guard = () => {}): Promise<string> {
    if (!path || SyncPathUtils.normalizeRelativePath(path) !== path) throw new Error('冲突文件路径无效');
    const hash = await contentHash(content);
    const backup = ROOT + '/' + side + '/' + hash + '/' + path;
    const adapter = this.plugin.app.vault.adapter;
    let folder = '';
    for (const part of backup.split('/').slice(0, -1)) {
      folder = folder ? folder + '/' + part : part;
      if (!await adapter.exists(folder)) { guard(); await adapter.mkdir(folder); }
    }
    if (!await adapter.exists(backup)) { guard(); await adapter.writeBinary(backup, content); }
    if (await contentHash(await adapter.readBinary(backup)) !== hash) throw new Error('冲突备份校验失败');
    return backup;
  }

  async read(entry: ConflictEntry): Promise<ArrayBuffer> {
    const checked = this.parse(entry.path);
    const bytes = await this.plugin.app.vault.adapter.readBinary(checked.path);
    if (await contentHash(bytes) !== checked.hash) throw new Error('冲突备份内容已损坏');
    return bytes;
  }

  async compare(entry: ConflictEntry) {
    const checked = this.parse(entry.path);
    const backup = await this.read(checked);
    const adapter = this.plugin.app.vault.adapter;
    const current = await adapter.exists(checked.original) ? await adapter.readBinary(checked.original) : undefined;
    const limit = 256 * 1024;
    const decode = (data: ArrayBuffer | undefined) => {
      if (!data || data.byteLength > limit) return undefined;
      try {
        const value = new TextDecoder('utf-8', { fatal: true }).decode(data);
        return value.includes('\0') ? undefined : value;
      } catch { return undefined; }
    };
    return { backupText: decode(backup), currentText: decode(current), backupSize: backup.byteLength,
      currentSize: current?.byteLength, currentHash: current ? await contentHash(current) : undefined };
  }

  async restoreCopy(entry: ConflictEntry, mergedText?: string): Promise<string> {
    if (this.plugin.syncInProgress || this.plugin.isUnloading) throw new Error('请等待同步结束后恢复');
    this.plugin.syncInProgress = true;
    this.plugin.syncManager?.refreshStatus();
    try {
      const checked = this.parse(entry.path);
      const backup = await this.read(checked);
      const data = mergedText === undefined ? backup : new TextEncoder().encode(mergedText).buffer;
      // Vault.createBinary refuses existing paths; never overwrite the original.
      const filename = checked.original.split('/').pop()!;
      const dot = filename.lastIndexOf('.');
      const stem = dot > 0 ? filename.slice(0, dot) : filename;
      const ext = dot > 0 ? filename.slice(dot) : '';
      const path = 'Recovered-' + stem.slice(0, 100) + '-' + checked.hash.slice(0, 8) + '-' + crypto.randomUUID().slice(0, 8) + ext;
      if (this.plugin.isUnloading) throw new Error('插件已停止');
      await this.plugin.app.vault.createBinary(path, data);
      return path;
    } finally { this.plugin.syncInProgress = false; this.plugin.syncManager?.refreshStatus(); }
  }
}
