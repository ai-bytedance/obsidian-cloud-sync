import { Setting } from 'obsidian';
import { PluginSettings, RequestDelayLevel } from '@models/plugin-settings';
import CloudSyncPlugin from '@main';
import { WebDAVFactory } from '@providers/webdav/webdav-factory';
import { createProviderPolicy } from './provider-policy-ui';
import { SaveDraft } from './settings-draft';

export function createWebDAVSection(container: HTMLElement, plugin: CloudSyncPlugin, settings: PluginSettings, display: () => Promise<void>, save: SaveDraft) {
  const config = settings.providerSettings.webdav;
  const section = container.createDiv('cloud-sync-settings');
  new Setting(section).setName('WebDAV').setHeading();
  const field = (key: 'serverUrl' | 'username' | 'password' | 'syncPath', name: string, desc: string, placeholder: string, secret = false) => {
    const setting = new Setting(section).setName(name).setDesc(desc);
    if (name.endsWith(' *')) setting.nameEl.addClass('cloud-sync-required');
    let input: HTMLInputElement;
    setting.addText(text => {
      input = text.inputEl;
      text.setValue(config[key]).setPlaceholder(placeholder).onChange(async value => {
        config[key] = value;
        await save();
      });
      if (secret) text.inputEl.type = 'password';
      if (key === 'serverUrl') text.inputEl.addEventListener('blur', () => {
        const current = WebDAVFactory.identifyProviderType(config.serverUrl);
        if (current !== providerType) void display();
      });
    });
    if (secret) setting.addExtraButton(button => button.setIcon('eye').setTooltip('显示密码').onClick(() => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      button.setIcon(show ? 'eye-off' : 'eye').setTooltip(show ? '隐藏密码' : '显示密码');
    }));
  };
  const providerType = WebDAVFactory.identifyProviderType(config.serverUrl);
  field('serverUrl', '服务器 URL *', 'WebDAV 服务地址，推荐 HTTPS', 'https://example.com/dav/');
  field('username', '用户名 *', 'WebDAV 账号', '用户名');
  field('password', '密码 *', '坚果云请使用应用密码', '应用密码', true);
  field('syncPath', '同步路径', '留空表示服务器根目录', 'Obsidian');
  if (providerType === 'jianguoyun') {
    new Setting(section).setName('账户类型').addDropdown(dropdown => dropdown
      .addOption('false', '免费用户').addOption('true', '付费用户').setValue(String(!!config.isPaidUser))
      .onChange(async value => { config.isPaidUser = value === 'true'; await save(); }));
    new Setting(section).setName('请求延迟').addDropdown(dropdown => dropdown
      .addOption('normal', '标准').addOption('slow', '慢速').addOption('very-slow', '更慢')
      .setValue(config.requestDelay || 'normal').onChange(async value => {
        config.requestDelay = value as RequestDelayLevel;
        await save();
      }));
  }
  new Setting(section).setName('测试连接').setDesc('检查 WebDAV 读取能力').addButton(button => button.setButtonText('测试连接').setCta()
    .onClick(async () => {
      button.setDisabled(true).setButtonText('测试中...');
      try {
        if (!await WebDAVFactory.createProvider({ ...plugin.settings.providerSettings.webdav }).testConnection()) throw new Error('连接失败');
        plugin.notificationManager.show('webdav-test', '读取测试成功', 4000);
      } catch (error) {
        plugin.notificationManager.show('webdav-test', '测试失败: ' + (error.message || error), 6000);
      } finally { button.setDisabled(false).setButtonText('测试连接'); }
    }));
  createProviderPolicy(section, plugin, settings, 'webdav', display, save);
}
