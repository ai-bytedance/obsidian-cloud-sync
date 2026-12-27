import { App, Platform, PluginSettingTab, Setting } from 'obsidian';
import CloudSyncPlugin from '@main';
import { PluginSettings, StorageProviderType } from '@models/plugin-settings';
import { GitHubProvider } from '@providers/github/github-provider';
import { GoogleDriveProvider } from '@providers/cloud/google-drive-provider';
import { OneDriveProvider } from '@providers/cloud/onedrive-provider';
import { ICloudProvider } from '@providers/cloud/icloud-provider';
import { StorageProvider } from '@providers/common/storage-provider';
import { createGeneralSection } from './general-settings';
import { createCloudProvidersSection, PROVIDER_NAMES } from './provider-settings';
import { createWebDAVSection } from './webdav-settings-ui';
import { createAdvancedSection } from './advanced-settings';
import { refreshAccessToken } from '@services/network/oauth-token-service';
import { createProviderPolicy } from './provider-policy-ui';
import { createCredentialSettings } from './credential-settings';
import { createSettingsDraft, SaveDraft } from './settings-draft';

export class CloudSyncSettingTab extends PluginSettingTab {
  private disposeOverview = () => {};
  private disposeDraft = () => {};
  constructor(app: App, private plugin: CloudSyncPlugin) {
    super(app, plugin);
  }

  async display(): Promise<void> {
    this.disposeOverview();
    this.disposeDraft();
    const { settings, save, dispose } = createSettingsDraft(this.plugin);
    this.disposeDraft = dispose;
    this.containerEl.empty();
    this.containerEl.addClass('cloud-sync-page');
    if (!settings.setupConfirmed && !this.plugin.settingsManager?.credentials.locked) {
      const setup = this.containerEl.createDiv('cloud-sync-settings');
      new Setting(setup).setName('开始使用 Cloud Sync 2.0').setHeading();
      setup.createEl('p', { cls: 'cs-muted', text: '新版使用新的凭据与加密格式，不导入旧同步记录。请先备份本地和云盘文件；旧加密数据需保留原版本及原密钥，建议为新版配置独立的同步目录。' });
      let confirmed = false;
      let confirmButton: import('obsidian').ButtonComponent;
      new Setting(setup).setName('已阅读并确认备份要求').addToggle(toggle => toggle.setValue(false).onChange(value => { confirmed = value; confirmButton.setDisabled(!value); }));
      new Setting(setup).addButton(button => { confirmButton = button.setButtonText('开始配置').setCta().setDisabled(true).onClick(async () => {
        if (!confirmed) return;
        settings.setupConfirmed = true;
        settings.enableSync = false;
        settings.syncInterval = 0;
        settings.deleteLocalExtraFiles = settings.deleteRemoteExtraFiles = false;
        await save();
        await this.display();
      }); });
      return;
    }
    this.disposeOverview = createGeneralSection(this.containerEl, this.plugin, settings, save);
    if (this.plugin.settingsManager?.credentials.locked) {
      createCredentialSettings(this.containerEl, this.plugin, this.display.bind(this));
      return;
    }
    createCloudProvidersSection(this.containerEl, this.plugin, settings, this.display.bind(this), save);
    for (const type of settings.enabledProviders) {
      if (type === 'webdav') createWebDAVSection(this.containerEl, this.plugin, settings, this.display.bind(this), save);
      else this.createProviderSection(type, settings, save);
    }
    createAdvancedSection(this.containerEl, this.plugin, settings, this.display.bind(this), save);
  }

  hide() { this.disposeOverview(); this.disposeDraft(); }

  private createProviderSection(type: Exclude<StorageProviderType, 'webdav'>, settings: PluginSettings, save: SaveDraft) {
    const section = this.containerEl.createDiv('cloud-sync-settings');
    new Setting(section).setName(PROVIDER_NAMES[type]).setHeading();
    const field = (name: string, description: string, placeholder: string, value: string, update: (value: string) => void, secret = false, target = section) => {
      const setting = new Setting(target).setName(name).setDesc(description);
      if (name.endsWith(' *')) setting.nameEl.addClass('cloud-sync-required');
      let inputEl: HTMLInputElement;
      setting.addText(text => {
        inputEl = text.inputEl;
        text.setValue(value).setPlaceholder(placeholder).onChange(async input => {
          update(input);
          await save();
        });
        if (secret) text.inputEl.type = 'password';
      });
      if (secret) setting.addExtraButton(button => button.setIcon('eye').setTooltip('显示令牌').onClick(() => {
        const show = inputEl.type === 'password';
        inputEl.type = show ? 'text' : 'password';
        button.setIcon(show ? 'eye-off' : 'eye').setTooltip(show ? '隐藏令牌' : '显示令牌');
      }));
    };
    let makeProvider: () => StorageProvider;
    if (type === 'github') {
      const config = settings.providerSettings.github;
      field('仓库 *', '填写 owner/repo，例如 ai-bytedance/obsidian-test', 'ai-bytedance/obsidian-test', config.repository, value => config.repository = value);
      field('个人访问令牌 *', '使用 Contents 读写权限的 Token', 'GitHub Token', config.token, value => config.token = value, true);
      field('分支 *', '已有分支名称', 'main', config.branch, value => config.branch = value);
      makeProvider = () => new GitHubProvider({ ...this.plugin.settings.providerSettings.github });
    } else if (type === 'icloud') {
      const config = settings.providerSettings.icloud;
      field('本地目录 *', '已下载的 iCloud Drive 独立目录；不能与当前 Vault 重叠', '绝对路径', config.directory, value => config.directory = value);
      makeProvider = () => new ICloudProvider({ ...this.plugin.settings.providerSettings.icloud }, this.plugin.app);
    } else {
      const config = settings.providerSettings[type];
      field('OAuth 客户端 ID', '可选：已注册的 OAuth 公共客户端 ID', 'Client ID', config.clientId, value => config.clientId = value);
      if (type === 'gdrive') field('OAuth 客户端密钥', '桌面应用类型的客户端密钥（如果授权应用要求）', 'Client Secret', config.clientSecret, value => config.clientSecret = value, true);
      const manual = section.createEl('details', { cls: 'cs-disclosure' });
      manual.open = !Platform.isDesktopApp && type === 'gdrive';
      manual.createEl('summary', { text: '手动令牌与授权续期' });
      const manualBody = manual.createDiv('cs-disclosure-body');
      field('访问令牌', '已有 Access Token；仅在需要手动授权时填写', 'OAuth Access Token', config.accessToken, value => {
        config.accessToken = value;
        config.expiresAt = 0;
      }, true, manualBody);
      field('刷新令牌', '可选：与该客户端匹配的 Refresh Token', 'Refresh Token', config.refreshToken, value => {
        config.refreshToken = value;
        config.expiresAt = 0;
      }, true, manualBody);
      const login = new Setting(section).setName('浏览器授权').setDesc(Platform.isDesktopApp
        ? '使用已注册的桌面 OAuth 应用登录；授权后自动保存访问和刷新令牌。'
        : type === 'onedrive' ? '通过 Microsoft 设备码在浏览器登录。' : '移动端请使用手动令牌或刷新凭据。');
      const challengePanel = section.createDiv('cs-oauth-challenge');
      challengePanel.hidden = true;
      const canLogin = Platform.isDesktopApp || type === 'onedrive';
      login.addButton(button => button.setButtonText('登录授权').setDisabled(!canLogin).onClick(async () => {
        if (this.plugin.syncInProgress) return;
        this.plugin.syncInProgress = true;
        this.plugin.syncManager?.refreshStatus();
        button.setDisabled(true).setButtonText('等待授权...');
        const before = JSON.stringify(this.plugin.settings);
        try {
          const tokens = Platform.isDesktopApp
            ? await this.plugin.oauthLogin.authorize(type, { ...this.plugin.settings.providerSettings[type] })
            : await this.plugin.deviceOAuth.authorize({ ...this.plugin.settings.providerSettings[type] }, challenge => {
              challengePanel.empty();
              challengePanel.hidden = false;
              challengePanel.createEl('p', { text: '在 Microsoft 官方页面输入以下设备码：' });
              challengePanel.createEl('strong', { cls: 'cs-device-code', text: challenge.userCode });
              challengePanel.createEl('p').createEl('a', { text: '打开 Microsoft 授权页面', href: challenge.verificationUrl });
            });
          if (this.plugin.isUnloading || before !== JSON.stringify(this.plugin.settings)) throw new Error('授权期间设置已变更，请重新授权');
          Object.assign(config, tokens);
          const latest = JSON.parse(JSON.stringify(this.plugin.settings)) as PluginSettings;
          Object.assign(latest.providerSettings[type], tokens);
          await this.plugin.saveSettings(latest);
          this.plugin.notificationManager.show('oauth-login', '授权成功');
          await this.display();
        } catch (error) {
          this.plugin.notificationManager.show('oauth-error', error.message || '授权失败', 6000);
        } finally {
          this.plugin.syncInProgress = false;
          this.plugin.syncManager?.refreshStatus();
          challengePanel.hidden = true;
          challengePanel.empty();
          button.setDisabled(false).setButtonText('登录授权');
        }
      })).addButton(button => button.setButtonText('取消授权').setDisabled(!canLogin)
        .onClick(() => { this.plugin.oauthLogin.cancel(); this.plugin.deviceOAuth.cancel(); }));
      new Setting(manualBody).setName('刷新授权').setDesc('使用已有刷新令牌获取新的访问令牌，不会打开登录页面。')
        .addButton(button => button.setButtonText('刷新').onClick(async () => {
          if (this.plugin.syncInProgress) {
            this.plugin.notificationManager.show('oauth-error', '请等待当前同步完成');
            return;
          }
          button.setDisabled(true);
          this.plugin.syncInProgress = true;
          this.plugin.syncManager?.refreshStatus();
          const before = JSON.stringify(this.plugin.settings);
          try {
            const latest = JSON.parse(JSON.stringify(this.plugin.settings)) as PluginSettings;
            await refreshAccessToken(type, latest.providerSettings[type], true);
            if (before !== JSON.stringify(this.plugin.settings)) throw new Error('刷新期间设置已变更，请重新操作');
            await this.plugin.saveSettings(latest);
            await this.display();
          } catch (error) {
            this.plugin.notificationManager.show('oauth-error', '授权刷新失败: ' + error.message, 6000);
          } finally { this.plugin.syncInProgress = false; this.plugin.syncManager?.refreshStatus(); button.setDisabled(false); }
        }));
      // Keep the normal authorization action above less common manual fields.
      section.appendChild(manual);
      makeProvider = () => type === 'gdrive' ? new GoogleDriveProvider({ ...this.plugin.settings.providerSettings.gdrive }) : new OneDriveProvider({ ...this.plugin.settings.providerSettings.onedrive });
    }
    const config = settings.providerSettings[type];
    const needsPath = type === 'gdrive' || type === 'onedrive';
    field(needsPath ? '同步路径 *' : '同步路径', needsPath ? '请使用独立子目录' : '相对路径，留空表示根目录', 'Obsidian', config.syncPath, value => config.syncPath = value);
    new Setting(section).setName('测试连接').setDesc('检查读取能力；写入权限将在实际同步时验证').addButton(button => button.setButtonText('测试连接').setCta().onClick(async () => {
      button.setDisabled(true).setButtonText('测试中...');
      let ownsLock = false;
      try {
          if (type === 'gdrive' || type === 'onedrive') {
            if (this.plugin.syncInProgress) throw new Error('请等待当前同步完成');
            this.plugin.syncInProgress = true;
            ownsLock = true;
            this.plugin.syncManager?.refreshStatus();
            const before = JSON.stringify(this.plugin.settings);
            const latest = JSON.parse(JSON.stringify(this.plugin.settings)) as PluginSettings;
            if (await refreshAccessToken(type, latest.providerSettings[type])) {
              if (before !== JSON.stringify(this.plugin.settings)) throw new Error('刷新期间设置已变更');
              await this.plugin.saveSettings(latest);
            }
          }
        if (!await makeProvider().testConnection()) throw new Error('连接失败');
        this.plugin.notificationManager.show('provider-test', '读取测试成功', 4000);
      } catch (error) {
        this.plugin.notificationManager.show('provider-test', '测试失败: ' + (error.message || error), 6000);
      } finally {
        if (ownsLock) { this.plugin.syncInProgress = false; this.plugin.syncManager?.refreshStatus(); }
        button.setDisabled(false).setButtonText('测试连接');
      }
    }));
    createProviderPolicy(section, this.plugin, settings, type, this.display.bind(this), save);
  }
}
