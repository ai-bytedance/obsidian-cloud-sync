import { NotificationManager } from '@services/notification/notification-manager';
import { ConnectionStatus } from '@providers/common/storage-provider';
import { LocalFileInfo, ReviewPlan } from './sync-plan';
import { StorageProviderType } from '@models/plugin-settings';
import { SyncSession } from './sync-session';
import { SyncPathUtils } from '@src/utils/sync-path-utils';
import { SyncFileFilter } from '@src/utils/sync-file-filter';
import CloudSyncPlugin from '@main';
import { RemoteSnapshotStore } from './remote-snapshot-store';
import { effectiveSettings, scheduledProviders } from './provider-policy';
import { TaskEvent } from './task-history';

export class SyncEngine {
  constructor(private plugin: CloudSyncPlugin, private notificationManager: NotificationManager) {}

  async performSync(isAutoSync: boolean, guard = () => {}, event: (event: TaskEvent) => void = () => {},
                    selectedTargets?: StorageProviderType[], review?: ReviewPlan): Promise<void> {
    const settings = JSON.parse(JSON.stringify(this.plugin.settings)) as CloudSyncPlugin['settings'];
    const selected = selectedTargets || (isAutoSync ? scheduledProviders(settings) : settings.enabledProviders);
    const providers = Array.from(this.plugin.storageProviders.entries()).filter(([type]) => selected.includes(type) && settings.enabledProviders.includes(type));
    if (!providers.length) throw new Error('请先启用并配置云盘');
    for (const [type] of providers) SyncFileFilter.validate(effectiveSettings(settings, type));
    const assertCurrent = () => {
      guard();
      if (this.plugin.isUnloading || JSON.stringify(this.plugin.settings) !== JSON.stringify(settings)) {
        throw new Error('插件状态或同步设置已变更');
      }
    };

    for (const [type, provider] of providers) {
      const policy = effectiveSettings(settings, type);
      let failure: Error | undefined;
      try {
        assertCurrent();
        event({ kind: 'progress', provider: type, message: '正在连接' });
        provider.setRequestGuard?.(assertCurrent);
        if (!isAutoSync) this.notificationManager.show('sync-provider', `正在同步: ${provider.getName()}`, 30000);
        if (provider.getStatus() !== ConnectionStatus.CONNECTED && !await provider.connect()) {
          throw new Error('云盘连接失败');
        }
        assertCurrent();
        const base = SyncPathUtils.normalizeRelativePath(SyncPathUtils.getRemoteBasePath(settings, type));
        const createBase = type !== 'github' && !await provider.folderExists(base);
        if (createBase && (!base || policy.syncDirection === 'downloadOnly')) throw new Error('远程同步目录不存在');
        const localFiles = await this.getLocalFiles(policy, assertCurrent);
        assertCurrent();
        await provider.beginBatch?.();
        const snapshotStore = new RemoteSnapshotStore(this.plugin);
        const snapshotKey = JSON.stringify([type, provider.getSyncIdentity(), base]);
        const snapshot = !createBase && provider.listSnapshot
          ? await provider.listSnapshot(base, settings.syncMode === 'incremental' ? await snapshotStore.load(snapshotKey) : undefined)
          : undefined;
        const remoteFiles = createBase ? [] : snapshot?.files || await provider.listFiles(base);
        const missingGitDirectory = type === 'github' && !!base && !remoteFiles.length && !await provider.folderExists(base);
        if (missingGitDirectory && policy.syncDirection === 'downloadOnly') throw new Error('远程同步目录不存在');
        const report = (message: string) => {
          event({ kind: 'progress', provider: type, message });
          if (!isAutoSync) this.notificationManager.show('sync-provider', provider.getName() + ': ' + message, 30000);
        };
        await new SyncSession(this.plugin, policy.syncDirection).sync(provider, localFiles, remoteFiles, type, policy, assertCurrent, report, createBase || missingGitDirectory, event, review);
        if (snapshot) {
          // Keep the pre-execution cursor; this run's writes will be observed next time.
          try { await snapshotStore.save(snapshotKey, snapshot); }
          catch (error) { this.plugin.logService.getModuleLogger('SyncEngine').warning('目录缓存保存失败，将在下次同步重新扫描', error); }
        }
      } catch (error) {
        event({ kind: 'failure', provider: type, path: error.path, code: error.code, message: error.message || String(error) });
        failure = Object.assign(new Error(type + ': ' + (error.message || error)), { code: error.code });
        this.plugin.logService.getModuleLogger('SyncEngine').error('同步失败', error);
      } finally {
        provider.abortBatch?.();
        provider.setRequestGuard?.(() => {});
        try { await provider.disconnect(); }
        catch (error) { failure ||= new Error(type + ': 关闭连接失败'); }
      }
      // A failed provider must not feed uncertain local state into another cloud.
      if (failure) throw failure;
      event({ kind: 'done', provider: type });
    }
  }

  private async getLocalFiles(settings = this.plugin.settings, guard = () => {}): Promise<LocalFileInfo[]> {
    const files: LocalFileInfo[] = [];
    const adapter = this.plugin.app.vault.adapter;
    const visited = new Set<string>();
    const scan = async (dir: string, depth: number): Promise<void> => {
      guard();
      if (depth > 50 || visited.has(dir)) throw new Error(`目录扫描超出限制: ${dir}`);
      visited.add(dir);
      const listing = await adapter.list(dir);
      for (const path of listing.files) {
        guard();
        if (SyncFileFilter.shouldExcludeFile({ path }, settings)) continue;
        const stat = await adapter.stat(path);
        if (!stat || stat.type !== 'file') throw new Error(`无法读取文件信息: ${path}`);
        files.push({ path, mtime: stat.mtime, size: stat.size, isFolder: false });
      }
      for (const path of listing.folders) {
        if (SyncFileFilter.shouldExcludeDirectory(path, settings)) continue;
        const stat = await adapter.stat(path);
        if (!stat || stat.type !== 'folder') throw new Error(`无法读取目录信息: ${path}`);
        files.push({ path, mtime: stat.mtime, size: 0, isFolder: true });
        await scan(path, depth + 1);
      }
    };
    await scan('', 0);
    return files;
  }
}
