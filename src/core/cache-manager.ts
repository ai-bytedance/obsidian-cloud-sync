import CloudSyncPlugin from '@main';
import { SyncHistoryStore } from './sync-history';
import { RemoteSnapshotStore } from './remote-snapshot-store';

export class CacheManager {
  constructor(private plugin: CloudSyncPlugin) {}

  async clearCache() {
    if (this.plugin.syncInProgress) throw new Error('请等待同步完成后再清除缓存');
    this.plugin.syncInProgress = true;
    this.plugin.syncManager?.refreshStatus();
    try {
      await new SyncHistoryStore(this.plugin).clear();
      await new RemoteSnapshotStore(this.plugin).clear();
      this.plugin.localHashes?.clear();
      this.plugin.providerManager?.uploadSessions.clear();
      this.plugin.notificationManager.show('cache-cleared', '同步历史已清除');
    } finally {
      this.plugin.syncInProgress = false;
      this.plugin.syncManager?.refreshStatus();
    }
  }
}
