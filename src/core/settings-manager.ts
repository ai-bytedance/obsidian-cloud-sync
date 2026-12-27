import { PluginSettings, DEFAULT_SETTINGS, StorageProviderType, defaultProviderPolicy } from '@models/plugin-settings';
import CloudSyncPlugin from '@main';
import { AutoSyncManager } from '@src/core/auto-sync-manager';
import { ProviderManager } from '@src/core/provider-manager';
import { CredentialStore } from '@services/crypto/local-credentials';

/**
 * 设置管理器类
 * 负责管理插件设置的加载、保存及默认值处理
 * @author Bing
 */
export class SettingsManager {
  private autoSyncManager: AutoSyncManager | null = null;
  private providerManager: ProviderManager | null = null;
  private saveQueue: Promise<void> = Promise.resolve();
  private changingCredentials = false;
  readonly credentials: CredentialStore;
  
  /**
   * 构造函数
   * @param plugin 插件实例
   * @param notificationManager 通知管理器
   * @author Bing
   */
  constructor(private plugin: CloudSyncPlugin) { this.credentials = new CredentialStore(plugin.app); }
  
  /**
   * 设置依赖组件
   * 在所有组件初始化后调用
   * @param autoSyncManager 自动同步管理器
   * @param providerManager 提供商管理器
   * @author Bing
   */
  setDependencies(
    autoSyncManager: AutoSyncManager, 
    providerManager: ProviderManager
  ): void {
    this.autoSyncManager = autoSyncManager;
    this.providerManager = providerManager;
  }
  
  /**
   * 加载插件设置
   * @returns 加载的设置
   * @author Bing
   */
  async loadSettings(): Promise<PluginSettings> {
    const merge = (defaults: any, saved: any): any => {
      if (Array.isArray(defaults)) return Array.isArray(saved) ? saved : [...defaults];
      if (defaults && typeof defaults === 'object') {
        return Object.fromEntries(Object.keys(defaults).map(key => [key, merge(defaults[key], saved?.[key])]));
      }
      return typeof saved === typeof defaults ? saved : defaults;
    };
    const settings: PluginSettings = merge(DEFAULT_SETTINGS, await this.plugin.loadData());
    await this.credentials.load(settings);
    if (!settings.setupConfirmed) {
      settings.enableSync = false;
      settings.syncInterval = 0;
      settings.deleteLocalExtraFiles = false;
      settings.deleteRemoteExtraFiles = false;
    }
    return settings;
  }
  
  /**
   * 保存插件设置
   * @param newSettings 新设置
   * @author Bing
   */
  async saveSettings(newSettings?: PluginSettings): Promise<void> {
    if (this.changingCredentials) throw new Error('正在切换凭据保护状态，请稍后再试');
    if (this.credentials.locked) throw new Error('请先解锁凭据');
    if (this.plugin.isUnloading) throw new Error('插件已停止');
    if (newSettings) this.plugin.settings = JSON.parse(JSON.stringify(newSettings));
    this.validateAndFixSettings();
    this.plugin.logService.setLogLevel(this.plugin.settings.debugMode ? this.plugin.settings.logLevel : 'info');
    const snapshot = JSON.parse(JSON.stringify(this.plugin.settings));
    const save = this.saveQueue.catch(() => {}).then(async () => {
      await this.plugin.saveData(await this.credentials.save(snapshot));
      if (this.plugin.isUnloading) return;
      await this.refreshRuntime();
    });
    this.saveQueue = save;
    return save;
  }

  async changeCredentialProtection(action: 'protect' | 'unlock' | 'lock' | 'reset' | 'change', passphrase = '', nextPassphrase = '') {
    if (this.plugin.syncInProgress || this.plugin.isUnloading) throw new Error('请等待当前操作结束');
    this.changingCredentials = true;
    this.plugin.syncInProgress = true;
    this.plugin.syncManager?.refreshStatus();
    try {
      await this.saveQueue.catch(() => {});
      if (this.plugin.isUnloading) throw new Error('插件已停止');
      if (action === 'protect') await this.credentials.protect(this.plugin.settings, passphrase);
      else if (action === 'change') await this.credentials.changePassphrase(this.plugin.settings, passphrase, nextPassphrase);
      else if (action === 'unlock') {
        await this.credentials.unlock(this.plugin.settings, passphrase);
      } else {
        if (action === 'lock') this.credentials.lock();
        else this.credentials.reset();
        const settings = JSON.parse(JSON.stringify(this.plugin.settings));
        await this.credentials.load(settings);
        this.plugin.settings = settings;
      }
      if (action === 'reset') {
        this.plugin.settings.enableSync = false;
        this.plugin.settings.syncInterval = 0;
        await this.plugin.saveData(await this.credentials.save(this.plugin.settings));
      }
      if (action === 'lock') this.providerManager?.uploadSessions.clearMemory();
      if (action === 'reset' || action === 'change') this.providerManager?.uploadSessions.clear();
      await this.refreshRuntime();
    } finally {
      this.changingCredentials = false;
      this.plugin.syncInProgress = false;
      this.plugin.syncManager?.refreshStatus();
    }
  }

  private async refreshRuntime() {
    if (this.plugin.isUnloading) return;
    if (this.providerManager) {
      await this.providerManager.initializeProviders();
      this.plugin.storageProviders = this.providerManager.getProviders();
    }
    this.autoSyncManager?.updateAutoSyncStatus();
    this.plugin.syncManager?.refreshStatus?.();
  }

  validateAndFixSettings(): boolean {
    const settings = this.plugin.settings;
    const before = JSON.stringify(settings);
    if (!Array.isArray(settings.enabledProviders)) settings.enabledProviders = [];
    settings.enabledProviders = Array.from(new Set(settings.enabledProviders || []))
      .filter(type => Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS.providerSettings, type));
    if (!['debug', 'info', 'warning', 'error'].includes(settings.logLevel)) settings.logLevel = 'info';
    if (!settings.setupConfirmed) {
      settings.enableSync = false;
      settings.deleteLocalExtraFiles = false;
      settings.deleteRemoteExtraFiles = false;
    }
    if (!settings.enableSync || !Number.isFinite(settings.syncInterval) || settings.syncInterval <= 0) {
      settings.syncInterval = 0;
      settings.enableSync = false;
    }
    settings.syncInterval = Math.min(60, Math.floor(settings.syncInterval));
    if (!settings.syncInterval) settings.enableSync = false;
    for (const field of ['ignoreFolders', 'ignoreFiles', 'ignoreExtensions'] as const) {
      if (!Array.isArray(settings[field])) settings[field] = [...DEFAULT_SETTINGS[field]];
      else settings[field] = settings[field].filter(value => typeof value === 'string');
    }
    if (!['incremental', 'full'].includes(settings.syncMode)) settings.syncMode = 'incremental';
    if (!['bidirectional', 'uploadOnly', 'downloadOnly'].includes(settings.syncDirection)) settings.syncDirection = 'bidirectional';
    if (!['keepLocal', 'keepRemote', 'merge'].includes(settings.conflictPolicy)) settings.conflictPolicy = 'merge';
    for (const type of Object.keys(DEFAULT_SETTINGS.providerPolicies) as StorageProviderType[]) {
      const policy = settings.providerPolicies[type] || (settings.providerPolicies[type] = defaultProviderPolicy());
      if (!['bidirectional', 'uploadOnly', 'downloadOnly'].includes(policy.direction)) policy.direction = 'bidirectional';
      for (const field of ['ignoreFolders', 'ignoreFiles', 'ignoreExtensions'] as const) {
        policy[field] = Array.isArray(policy[field]) ? policy[field].filter(value => typeof value === 'string') : [];
      }
    }
    return JSON.stringify(settings) !== before;
  }
}
