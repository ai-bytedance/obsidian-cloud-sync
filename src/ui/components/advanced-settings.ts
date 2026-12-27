import { Setting } from 'obsidian';
import { PluginSettings, ConflictPolicy, SyncMode, SyncDirection, LogLevel } from '@models/plugin-settings';
import CloudSyncPlugin from '@main';
import { createCredentialSettings } from './credential-settings';
import { SaveDraft } from './settings-draft';
import { SyncFileFilter } from '@src/utils/sync-file-filter';

export function createAdvancedSection(container: HTMLElement, plugin: CloudSyncPlugin, settings: PluginSettings, display: () => Promise<void>, save: SaveDraft) {
  const section = container.createDiv('cloud-sync-settings');
  new Setting(section).setName('高级').setHeading();
  const group = (name: string) => {
    const element = section.createDiv('cloud-sync-subsection');
    new Setting(element).setName(name).setHeading();
    return element;
  };
  const security = group('安全');
  new Setting(security).setName('启用加密').setDesc('加密文件内容。切换前请备份，并使用新的独立同步目录。')
    .addToggle(toggle => toggle.setValue(settings.encryption.enabled).onChange(async enabled => {
      settings.encryption.enabled = enabled;
      await save();
      await display();
    }));
  if (settings.encryption.enabled) {
    let input: HTMLInputElement;
    const key = new Setting(security).setName('加密密钥').setDesc('至少 16 个字符，各设备须使用相同密钥，请妥善备份。');
    key.addText(text => {
      input = text.inputEl;
      input.type = 'password';
      text.setValue(settings.encryption.key).setPlaceholder('至少 16 个字符').onChange(async value => {
        settings.encryption.key = value;
        await save();
      });
    }).addExtraButton(button => button.setIcon('eye').setTooltip('显示密钥').onClick(() => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      button.setIcon(show ? 'eye-off' : 'eye').setTooltip(show ? '隐藏密钥' : '显示密钥');
    })).addExtraButton(button => button.setIcon('reset').setTooltip('生成随机密钥').onClick(async () => {
      if (settings.encryption.key) {
        plugin.notificationManager.show('key-warning', '请先备份原密钥，再清空输入框');
        return;
      }
      settings.encryption.key = plugin.cryptoService.generateKey();
      input.value = settings.encryption.key;
      await save();
    })).addExtraButton(button => button.setIcon('copy').setTooltip('复制密钥').onClick(async () => {
      try {
        await navigator.clipboard.writeText(settings.encryption.key);
        plugin.notificationManager.show('key-copy', '密钥已复制');
      } catch {
        plugin.notificationManager.show('key-copy', '无法访问剪贴板');
      }
    }));
  }
  createCredentialSettings(security, plugin, display, false);
  new Setting(security).setName('大文件重启续传').setDesc('启用本地凭据保护后，Google Drive 和 OneDrive 的新文件上传会话以密文保存；重启解锁后可恢复。未保护时只在本次运行内续传。');

  const sync = group('同步选项');
  new Setting(sync).setName('冲突策略').setDesc('双方同时修改时选择保留版本，另一个版本会备份。')
    .addDropdown(dropdown => dropdown.addOption('keepLocal', '保留本地')
      .addOption('keepRemote', '保留云盘').addOption('merge', '保留最新版本')
      .setValue(settings.conflictPolicy).onChange(async value => { settings.conflictPolicy = value as ConflictPolicy; await save(); }));
  new Setting(sync).setName('同步模式').setDesc('增量同步利用强版本标记跳过未变文件；全量同步重新比较内容。')
    .addDropdown(dropdown => dropdown.addOption('incremental', '增量同步').addOption('full', '全量同步')
      .setValue(settings.syncMode).onChange(async value => { settings.syncMode = value as SyncMode; await save(); }));
  new Setting(sync).setName('同步方向').addDropdown(dropdown => dropdown.addOption('bidirectional', '双向同步')
    .addOption('uploadOnly', '仅上传').addOption('downloadOnly', '仅下载').setValue(settings.syncDirection)
    .onChange(async value => { settings.syncDirection = value as SyncDirection; await save(); }));
  new Setting(sync).setName('同步本地文件删除到云盘').setDesc('仅删除此前已同步且远端未修改的文件。改名时旧路径也遵循此规则。Google Drive 移入回收站，iCloud 移入恢复目录。')
    .addToggle(toggle => toggle.setValue(settings.deleteRemoteExtraFiles).onChange(async value => { settings.deleteRemoteExtraFiles = value; await save(); }));
  new Setting(sync).setName('同步云盘文件删除到本地').setDesc('仅启用一个支持删除传播的云盘时生效；Google Drive 需确认回收站记录，iCloud 暂不传播远端删除。')
    .addToggle(toggle => toggle.setValue(settings.deleteLocalExtraFiles).onChange(async value => { settings.deleteLocalExtraFiles = value; await save(); }));

  const filters = group('文件过滤');
  for (const [key, label, example] of [
    ['ignoreFolders', '忽略文件夹', '.git, node_modules'],
    ['ignoreFiles', '忽略文件', '.DS_Store, *.tmp'],
    ['ignoreExtensions', '忽略扩展名（不含点）', 'tmp, bak, swp']
  ] as const) {
    const description = '全局排除规则，逗号分隔，支持通配符或 /正则表达式/。';
    const row = new Setting(filters).setName(label).setDesc(description);
    row
      .addTextArea(text => {
        text.inputEl.addClass('cs-textarea');
        text.setValue(settings[key].join(', ')).setPlaceholder(example).onChange(async value => {
          const rules = value.split(',').map(item => item.trim()).filter(Boolean);
          try { SyncFileFilter.validateRules(rules); } catch (error) { row.setDesc(error.message + '（未保存）'); return; }
          settings[key] = rules;
          row.setDesc(description);
          await save();
        });
      });
  }
  const match = new Setting(filters).setName('测试过滤规则').setDesc('输入 Vault 内的相对文件路径，查看当前全局规则是否排除它。');
  match.addText(text => text.setPlaceholder('例如：notes/example.md').onChange(value => {
    try {
      SyncFileFilter.validate(plugin.settings);
      const reason = SyncFileFilter.fileReason({ path: value.trim() }, plugin.settings);
      match.setDesc(value.trim() ? reason ? '已排除：' + reason : '允许同步（全局规则）' : '输入相对文件路径进行测试。');
    } catch (error) { match.setDesc(error.message); }
  }));

  const basic = group('基础选项');
  new Setting(basic).setName('调试模式').setDesc('启用插件专属的详细日志，不捕获其他插件日志。')
    .addToggle(toggle => toggle.setValue(settings.debugMode).onChange(async value => { settings.debugMode = value; await save(); await display(); }));
  if (settings.debugMode) {
    new Setting(basic).setName('日志级别')
      .addDropdown(dropdown => dropdown.addOption('debug', '调试').addOption('info', '信息').addOption('warning', '警告')
        .addOption('error', '错误').setValue(settings.logLevel).onChange(async value => { settings.logLevel = value as LogLevel; await save(); }));
  }
  new Setting(basic).setName('导出日志').setDesc('导出当前会话最多 1000 条插件日志，分享前请检查文件名等隐私信息。')
    .addButton(button => button.setButtonText('导出').onClick(() => {
      const blob = new Blob([plugin.logService.export()], { type: 'text/plain' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'cloud-sync-log-' + new Date().toISOString().replace(/[:.]/g, '-') + '.txt';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }));
  new Setting(basic).setName('网络检测').setDesc('移动端仅允许已识别的 Wi-Fi 或以太网；桌面端也允许未知类型的在线网络。')
    .addToggle(toggle => toggle.setValue(settings.networkDetection).onChange(async value => { settings.networkDetection = value; await save(); }));
  new Setting(basic).setName('清除缓存').setDesc('清除同步检查点、目录、哈希和未完成上传会话缓存；下次重新比较内容，不依据之前的历史传播删除。')
    .addButton(button => button.setButtonText('清除').onClick(async () => {
      try { await plugin.clearCache(); } catch (error) { plugin.notificationManager.show('cache-error', '清除缓存失败: ' + error.message); }
    }));
}
