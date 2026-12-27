import { CloudSyncSettingTab } from '@components/settings-tab';
import { NotificationManager } from '@services/notification/notification-manager';
import { SyncEngine } from '@src/core/sync-engine';
import { FileEventHandler } from '@src/core/file-event-handler';
import { AutoSyncManager } from '@src/core/auto-sync-manager';
import { ProviderManager } from '@src/core/provider-manager';
import { CacheManager } from '@src/core/cache-manager';
import { SyncManager } from '@src/core/sync-manager';
import { SettingsManager } from '@src/core/settings-manager';
import { AESCryptoService } from '@services/crypto/aes-crypto-service';
import CloudSyncPlugin from '@main';
import { LogService } from '@services/log/log-service';
import { SyncFileFilter } from '@src/utils/sync-file-filter';
import { NetworkService } from '@services/network/network-service';
import { ConflictModal } from '@components/conflict-modal';
import { TaskHistoryModal } from '@components/task-history-modal';

export class LifecycleService {
  private settingsTab?: CloudSyncSettingTab;
  constructor(private plugin: CloudSyncPlugin) {}

  async initialize() {
    const p = this.plugin;
    p.logService = new LogService('info');
    p.notificationManager = new NotificationManager();
    p.settingsManager = new SettingsManager(p);
    p.settings = await p.settingsManager.loadSettings();
    p.settingsManager.validateAndFixSettings();
    p.logService.setLogLevel(p.settings.debugMode ? p.settings.logLevel : 'info');
    SyncFileFilter.configureConfigDir(p);
    p.providerManager = new ProviderManager(p);
    await p.providerManager.initializeProviders();
    p.storageProviders = p.providerManager.getProviders();
    p.cryptoService = new AESCryptoService();
    p.syncEngine = new SyncEngine(p, p.notificationManager);
    p.syncManager = new SyncManager(p, p.notificationManager);
    p.autoSyncManager = new AutoSyncManager(p, p.notificationManager);
    p.fileEventHandler = new FileEventHandler(p);
    p.cacheManager = new CacheManager(p);
    p.settingsManager.setDependencies(p.autoSyncManager, p.providerManager);
    this.settingsTab = new CloudSyncSettingTab(p.app, p);
    p.addSettingTab(this.settingsTab);
    p.addRibbonIcon('cloud', 'Cloud Sync', () => { void p.manualSync(); });
    p.addCommand({ id: 'sync-now', name: '立即同步', callback: () => { void p.manualSync(); } });
    p.addCommand({ id: 'cancel-sync', name: '取消同步', callback: () => { p.syncManager.cancel(); } });
    p.addCommand({ id: 'show-conflicts', name: '查看冲突与恢复', callback: () => { new ConflictModal(p).open(); } });
    p.addCommand({ id: 'show-sync-history', name: '查看同步记录', callback: () => { new TaskHistoryModal(p).open(); } });
    p.fileEventHandler.registerFileEvents();
    p.autoSyncManager.updateAutoSyncStatus();
  }

  cleanup() {
    const p = this.plugin;
    this.settingsTab?.hide();
    p.autoSyncManager?.stopAutoSync(false);
    p.oauthLogin.cancel();
    p.deviceOAuth.cancel();
    p.syncManager?.cancel();
    p.providerManager?.uploadSessions.clearMemory();
    p.fileEventHandler?.unregisterFileEvents();
    NetworkService.getInstance().unregisterEvents();
    p.notificationManager?.clearAll();
  }
}
