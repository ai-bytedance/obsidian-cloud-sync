import { Setting } from 'obsidian';
import CloudSyncPlugin from '@main';
import { PluginSettings, StorageProviderType, SyncDirection } from '@models/plugin-settings';
import { SaveDraft } from './settings-draft';
import { SyncFileFilter } from '@src/utils/sync-file-filter';
import { reviewSyncPlan } from './sync-preview-modal';

export function createProviderPolicy(container: HTMLElement, plugin: CloudSyncPlugin, settings: PluginSettings,
                                     type: StorageProviderType, display: () => Promise<void>, save: SaveDraft) {
  const policy = settings.providerPolicies[type];
  new Setting(container).setName('单云盘同步').setDesc('仅运行此云盘；仍遵循全局删除保护。')
    .addButton(button => button.setButtonText('预览并同步').onClick(async () => {
      await plugin.manualSync(true, [type], plan => reviewSyncPlan(plugin, plan));
    }));
  const group = container.createEl('details', { cls: 'cs-disclosure' });
  group.open = policy.custom;
  group.createEl('summary', { text: '独立同步策略' });
  const body = group.createDiv('cs-disclosure-body');
  new Setting(body).setName('使用独立策略').setDesc('关闭时继承全局方向、过滤规则和自动同步。')
    .addToggle(toggle => toggle.setValue(policy.custom).onChange(async value => {
      policy.custom = value;
      await save();
      await display();
    }));
  if (!policy.custom) return;
  new Setting(body).setName('同步方向').addDropdown(dropdown => dropdown
    .addOption('bidirectional', '双向同步').addOption('uploadOnly', '仅上传').addOption('downloadOnly', '仅下载')
    .setValue(policy.direction).onChange(async value => { policy.direction = value as SyncDirection; await save(); }));
  new Setting(body).setName('参与自动同步').setDesc('关闭后仍可通过手动同步运行。')
    .addToggle(toggle => toggle.setValue(policy.autoSync).onChange(async value => {
      policy.autoSync = value;
      await save();
    }));
  for (const [key, label] of [['ignoreFolders', '附加忽略目录'], ['ignoreFiles', '附加忽略文件'], ['ignoreExtensions', '附加忽略扩展名']] as const) {
    const description = '与全局排除规则叠加，逗号分隔。';
    const row = new Setting(body).setName(label).setDesc(description);
    row
      .addTextArea(text => text.setValue(policy[key].join(', ')).setPlaceholder('可留空').onChange(async value => {
        const rules = value.split(',').map(item => item.trim()).filter(Boolean);
        try { SyncFileFilter.validateRules(rules); } catch (error) { row.setDesc(error.message + '（未保存）'); return; }
        policy[key] = rules;
        row.setDesc(description);
        await save();
      }));
  }
}
