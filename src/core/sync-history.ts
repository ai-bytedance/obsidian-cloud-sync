import CloudSyncPlugin from '@main';

export interface FileSyncState {
  localHash: string;
  remoteHash: string;
  remoteRevision?: string;
}

export type SyncHistory = Record<string, FileSyncState>;

export interface TargetState {
  files: SyncHistory;
  encryptionEnabled: boolean;
  keyCheck?: string;
  pending: string[];
}

export async function contentHash(content: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', content);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export class SyncHistoryStore {
  constructor(private plugin: CloudSyncPlugin) {}

  private get path(): string {
    const directory = this.plugin.manifest?.dir || this.plugin.app.vault.configDir + '/plugins/cloud-sync';
    return directory + '/sync-history.json';
  }

  private async read(): Promise<Record<string, TargetState>> {
    const adapter = this.plugin.app.vault.adapter;
    if (!await adapter.exists(this.path)) {
      if (await adapter.exists(this.path + '.bak') || await adapter.exists(this.path + '.tmp')) {
        throw new Error('同步历史写入中断，请备份后清除缓存');
      }
      return {};
    }
    const data = JSON.parse(await adapter.read(this.path));
    if (data.version !== 2 || !data.targets || typeof data.targets !== 'object' || Array.isArray(data.targets)) {
      throw new Error('同步历史格式无效，请备份后清除缓存');
    }
    return data.targets;
  }

  async load(target: string): Promise<TargetState | undefined> {
    const targets = await this.read();
    const state = targets[target];
    if (!state) return undefined;
    if (!state.files || typeof state.files !== 'object' || Array.isArray(state.files) ||
        typeof state.encryptionEnabled !== 'boolean' || !Array.isArray(state.pending) ||
        state.pending.some(path => typeof path !== 'string') ||
        (state.encryptionEnabled && (typeof state.keyCheck !== 'string' || !state.keyCheck)) ||
        Object.values(state.files).some(file => !file || !/^[a-f0-9]{64}$/.test(file.localHash) ||
        !/^[a-f0-9]{64}$/.test(file.remoteHash))) {
      throw new Error('同步历史记录损坏');
    }
    const files: SyncHistory = Object.assign(Object.create(null), state.files);
    // An interrupted operation may have succeeded remotely. Never propagate
    // deletions from a checkpoint whose outcome was not confirmed.
    for (const path of state.pending) delete files[path];
    return { ...state, files };
  }

  async save(target: string, state: TargetState): Promise<void> {
    const targets = await this.read();
    targets[target] = state;
    const adapter = this.plugin.app.vault.adapter;
    const temporary = this.path + '.tmp';
    await adapter.write(temporary, JSON.stringify({ version: 2, targets }));
    // Keep a valid copy if Obsidian is interrupted while replacing the history.
    const backup = this.path + '.bak';
    if (await adapter.exists(this.path)) {
      if (await adapter.exists(backup)) await adapter.remove(backup);
      await adapter.rename(this.path, backup);
    }
    try {
      await adapter.rename(temporary, this.path);
    } catch (error) {
      if (!await adapter.exists(this.path) && await adapter.exists(backup)) await adapter.rename(backup, this.path);
      throw error;
    }
  }

  async clear(): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    for (const path of [this.path, this.path + '.tmp', this.path + '.bak']) {
      if (await adapter.exists(path)) await adapter.remove(path);
    }
  }
}
