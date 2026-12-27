import { Platform } from 'obsidian';
import { StorageProvider } from '@providers/common/storage-provider';
import { StorageProviderType } from '@models/plugin-settings';
import { WebDAVFactory } from '@providers/webdav/webdav-factory';
import { GitHubProvider } from '@providers/github/github-provider';
import { GoogleDriveProvider } from '@providers/cloud/google-drive-provider';
import { OneDriveProvider } from '@providers/cloud/onedrive-provider';
import { ICloudProvider } from '@providers/cloud/icloud-provider';
import { parseRepositoryConfig } from '@providers/github/github-utils';
import { SyncPathUtils } from '@src/utils/sync-path-utils';
import CloudSyncPlugin from '@main';
import { refreshAccessToken } from '@services/network/oauth-token-service';
import { UploadSessionCache } from '@providers/cloud/upload-session-cache';

export class ProviderManager {
  private storageProviders = new Map<StorageProviderType, StorageProvider>();
  private configuration = '';
  readonly uploadSessions: UploadSessionCache;

  constructor(private plugin: CloudSyncPlugin) { this.uploadSessions = new UploadSessionCache(plugin.settingsManager?.credentials); }

  getProviders(): Map<StorageProviderType, StorageProvider> {
    return this.storageProviders;
  }

  async initializeProviders(): Promise<void> {
    await this.uploadSessions.restore();
    const settings = this.plugin.settings;
    const configuration = JSON.stringify([settings.enabledProviders, settings.providerSettings]);
    if (configuration === this.configuration) return;

    const providers = new Map<StorageProviderType, StorageProvider>();
    for (const type of settings.enabledProviders) {
      if (type === 'webdav') {
        const config = settings.providerSettings.webdav;
        if (config.username.trim() && config.password && /^https?:\/\//i.test(config.serverUrl)) {
          try {
            const url = new URL(config.serverUrl);
            if (url.search || url.hash || url.username || url.password) continue;
            SyncPathUtils.normalizeRelativePath(config.syncPath.trim());
            providers.set(type, WebDAVFactory.createProvider({ ...config }));
          } catch {
            // Configuration can still be edited in the settings page.
          }
        }
      } else if (type === 'github') {
        const config = settings.providerSettings.github;
        if (config.token.trim() && config.branch.trim()) {
          try {
            parseRepositoryConfig(config);
            SyncPathUtils.normalizeRelativePath(config.syncPath.trim());
            providers.set(type, new GitHubProvider({ ...config }));
          } catch {
            // An incomplete form remains enabled so the user can finish configuring it.
          }
        }
      } else if (type === 'gdrive' || type === 'onedrive') {
        const config = settings.providerSettings[type];
        if (config.accessToken.trim() && config.syncPath.trim()) {
          try {
            if (!SyncPathUtils.normalizeRelativePath(config.syncPath.trim())) continue;
            providers.set(type, type === 'gdrive' ? new GoogleDriveProvider({ ...config }, this.uploadSessions) : new OneDriveProvider({ ...config }, this.uploadSessions));
          } catch { /* Incomplete configuration. */ }
        }
      } else if (type === 'icloud' && Platform.isDesktopApp) {
        const config = settings.providerSettings.icloud;
        if (config.directory.trim()) providers.set(type, new ICloudProvider({ ...config }, this.plugin.app));
      }
    }
    this.storageProviders = providers;
    this.configuration = configuration;
  }

  async ensureProvidersInitialized(selected = this.plugin.settings.enabledProviders): Promise<boolean> {
    await this.initializeProviders();
    const enabled = selected;
    if (enabled.includes('github') && !this.storageProviders.has('github')) {
      const config = this.plugin.settings.providerSettings.github;
      parseRepositoryConfig(config);
      if (!config.token.trim()) throw new Error('GitHub Token 不能为空');
      if (!config.branch.trim()) throw new Error('GitHub 分支不能为空');
      SyncPathUtils.normalizeRelativePath(config.syncPath.trim());
    }
    return enabled.length > 0 && enabled.every(type => this.storageProviders.has(type));
  }

  async refreshCredentials(guard = () => {}, selected = this.plugin.settings.enabledProviders) {
    let changed = false;
    for (const type of ['gdrive', 'onedrive'] as const) {
      const settings: CloudSyncPlugin['settings'] = JSON.parse(JSON.stringify(this.plugin.settings));
      const snapshot = JSON.stringify(settings);
      if (selected.includes(type)) {
        guard();
        const refreshed = await refreshAccessToken(type, settings.providerSettings[type]);
        changed = changed || refreshed;
        if (JSON.stringify(this.plugin.settings) !== snapshot || this.plugin.isUnloading) throw new Error('授权期间设置已变更');
        if (refreshed) {
          await this.plugin.saveSettings(settings);
        }
        guard();
      }
    }
    return changed;
  }
}
