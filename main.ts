import { Plugin } from 'obsidian';
import { PluginSettings, StorageProviderType } from '@models/plugin-settings';
import { StorageProvider } from '@providers/common/storage-provider';
import { CryptoService } from '@services/crypto/crypto-service';
import { NotificationManager } from '@services/notification/notification-manager';
import { SyncEngine } from '@src/core/sync-engine';
import { FileEventHandler } from '@src/core/file-event-handler';
import { AutoSyncManager } from '@src/core/auto-sync-manager';
import { ProviderManager } from '@src/core/provider-manager';
import { CacheManager } from '@src/core/cache-manager';
import { SyncManager } from '@src/core/sync-manager';
import { SettingsManager } from '@src/core/settings-manager';
import { LifecycleService } from '@services/lifecycle-service';
import { LogService } from '@services/log/log-service';
import { OAuthLogin } from '@services/network/oauth-login';
import { MicrosoftDeviceOAuth } from '@services/network/device-oauth';
import { LocalHashCache } from '@src/core/local-hash-cache';
import { ReviewPlan } from '@src/core/sync-plan';

export default class CloudSyncPlugin extends Plugin {
  settings: PluginSettings;
  storageProviders: Map<StorageProviderType, StorageProvider>;
  cryptoService: CryptoService;
  syncInProgress = false;
  isUnloading = false;
  notificationManager: NotificationManager;
  syncEngine: SyncEngine;
  fileEventHandler: FileEventHandler;
  autoSyncManager: AutoSyncManager;
  providerManager: ProviderManager;
  cacheManager: CacheManager;
  syncManager: SyncManager;
  settingsManager: SettingsManager;
  logService: LogService;
  readonly oauthLogin = new OAuthLogin();
  readonly deviceOAuth = new MicrosoftDeviceOAuth();
  readonly localHashes = new LocalHashCache(this);
  private lifecycleService: LifecycleService;

  async onload() {
    this.isUnloading = false;
    this.lifecycleService = new LifecycleService(this);
    await this.lifecycleService.initialize();
  }
  onunload() {
    this.isUnloading = true;
    this.lifecycleService?.cleanup();
  }
  async saveSettings(settings?: PluginSettings) {
    await this.settingsManager.saveSettings(settings);
  }
  async ensureProvidersInitialized(selected = this.settings.enabledProviders) {
    const success = await this.providerManager.ensureProvidersInitialized(selected);
    this.storageProviders = this.providerManager.getProviders();
    return success;
  }
  async manualSync(showNotice = true, targets?: StorageProviderType[], review?: ReviewPlan) {
    return this.syncManager.manualSync(showNotice, targets, review);
  }
  async clearCache() {
    await this.cacheManager.clearCache();
  }
}
