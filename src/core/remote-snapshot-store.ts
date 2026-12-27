import CloudSyncPlugin from '@main';
import { RemoteSnapshot } from '@providers/common/remote-snapshot';
import { contentHash } from './sync-history';
import { SyncPathUtils } from '@src/utils/sync-path-utils';

export class RemoteSnapshotStore {
  constructor(private plugin: CloudSyncPlugin) {}
  private get path() {
    return (this.plugin.manifest?.dir || this.plugin.app.vault.configDir + '/plugins/cloud-sync') + '/remote-snapshots.json';
  }
  private async read(): Promise<Record<string, {snapshot: RemoteSnapshot; checksum: string}>> {
    const adapter = this.plugin.app.vault.adapter;
    try {
      if (!await adapter.exists(this.path)) return {};
      const data = JSON.parse(await adapter.read(this.path));
      return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    } catch { return {}; } // A cache is never required for correctness.
  }
  async load(key: string): Promise<RemoteSnapshot | undefined> {
    const entry = (await this.read())[key];
    const value = entry?.snapshot;
    if (!value || typeof value.cursor !== 'string' || !Array.isArray(value.files)) return undefined;
    try {
      if (await contentHash(new TextEncoder().encode(JSON.stringify(value)).buffer) !== entry.checksum) return undefined;
      const files = value.files.map(file => {
        if (!file.path || SyncPathUtils.normalizeRelativePath(file.path) !== file.path ||
            typeof file.isFolder !== 'boolean' || !Number.isSafeInteger(file.size) || file.size < 0 ||
            (!file.isFolder && !file.etag)) throw new Error('无效缓存');
        return { ...file, modifiedTime: new Date(file.modifiedTime) };
      });
      return { cursor: value.cursor, files };
    } catch { return undefined; }
  }
  async save(key: string, snapshot: RemoteSnapshot) {
    const data = await this.read();
    data[key] = { snapshot, checksum: await contentHash(new TextEncoder().encode(JSON.stringify(snapshot)).buffer) };
    await this.plugin.app.vault.adapter.write(this.path, JSON.stringify(data));
  }
  async clear() {
    const adapter = this.plugin.app.vault.adapter;
    if (await adapter.exists(this.path)) await adapter.remove(this.path);
  }
}
