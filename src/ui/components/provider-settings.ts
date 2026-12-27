import { Platform, Setting } from 'obsidian';
import { PluginSettings, StorageProviderType } from '@models/plugin-settings';
import CloudSyncPlugin from '@main';
import { parseRepositoryConfig } from '@providers/github/github-utils';
import { SyncPathUtils } from '@src/utils/sync-path-utils';
import { SaveDraft } from './settings-draft';

export const PROVIDER_NAMES: Record<StorageProviderType, string> = {
  webdav: 'WebDAV', github: 'GitHub', gdrive: 'Google Drive', onedrive: 'OneDrive', icloud: 'iCloud Drive'
};

export const PROVIDER_DESCRIPTIONS: Record<StorageProviderType, string> = {
  webdav: '通用 WebDAV · 坚果云 / Nextcloud',
  github: 'Git 仓库 · 批量提交与版本记录',
  gdrive: 'Google Drive · OAuth 授权',
  onedrive: 'Microsoft Graph · OAuth 授权',
  icloud: '系统 iCloud Drive · 本地目录'
};

export function isProviderConfigured(settings: PluginSettings, type: StorageProviderType) {
  const c = settings.providerSettings;
  try { SyncPathUtils.normalizeRelativePath(c[type].syncPath.trim()); } catch { return false; }
  if (type === 'webdav') {
    try {
      const url = new URL(c.webdav.serverUrl);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash &&
        !!c.webdav.username.trim() && !!c.webdav.password;
    } catch { return false; }
  }
  if (type === 'github') {
    try { parseRepositoryConfig(c.github); return !!c.github.token.trim() && !!c.github.branch.trim(); }
    catch { return false; }
  }
  if (type === 'icloud') return Platform.isDesktopApp && !!c.icloud.directory.trim();
  const config = c[type];
  return !!SyncPathUtils.normalizeRelativePath(config.syncPath.trim()) &&
    (!!config.accessToken.trim() || (!!config.clientId.trim() && !!config.refreshToken.trim()));
}

export function createCloudProvidersSection(container: HTMLElement, plugin: CloudSyncPlugin, settings: PluginSettings, display: () => Promise<void>, save: SaveDraft) {
  const section = container.createDiv('cloud-sync-settings');
  section.addClass('cs-provider-list');
  new Setting(section).setName('云盘').setHeading();
  for (const type of Object.keys(PROVIDER_NAMES) as StorageProviderType[]) {
    const supported = type !== 'icloud' || Platform.isDesktopApp;
    const enabled = settings.enabledProviders.includes(type);
    const row = new Setting(section).setName(PROVIDER_NAMES[type])
      .setDesc(supported ? PROVIDER_DESCRIPTIONS[type] : '仅支持桌面端')
      .addToggle(toggle => toggle.setValue(settings.enabledProviders.includes(type)).setDisabled(!supported && !settings.enabledProviders.includes(type))
        .onChange(async enabled => {
          settings.enabledProviders = settings.enabledProviders.filter(item => item !== type);
          if (enabled) settings.enabledProviders.push(type);
          await save();
          await display();
        }));
    const badge = row.nameEl.createSpan({ cls: 'cs-badge', text: !supported ? '不支持' : !enabled ? '未启用' :
      isProviderConfigured(settings, type) ? '已配置' : '待配置' });
    badge.addClass(enabled && supported && isProviderConfigured(settings, type) ? 'cs-badge-success' :
      enabled ? 'cs-badge-warning' : 'cs-badge-neutral');
    badge.dataset.provider = type;
  }
}
