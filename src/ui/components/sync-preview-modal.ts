import { Modal, Setting } from 'obsidian';
import CloudSyncPlugin from '@main';
import { PlanPreview } from '@src/core/sync-plan';
import { PROVIDER_NAMES } from './provider-settings';

const labels = { upload: '上传', download: '下载', deleteLocal: '删除本地', deleteRemote: '删除云盘', moveRemote: '移动云盘文件', moveLocal: '移动本地文件' };

export function reviewSyncPlan(plugin: CloudSyncPlugin, preview: PlanPreview): Promise<boolean> {
  return new Promise(resolve => new SyncPreviewModal(plugin, preview, resolve).open());
}

class SyncPreviewModal extends Modal {
  private accepted = false;
  private unsubscribe = () => {};
  constructor(private plugin: CloudSyncPlugin, private preview: PlanPreview, private finish: (approved: boolean) => void) { super(plugin.app); }

  onOpen() {
    this.setTitle(PROVIDER_NAMES[this.preview.provider] + ' · 同步预览');
    this.contentEl.addClass('cs-modal-content');
    const { actions, folders, unchanged, deletionWarning } = this.preview;
    const counts = Object.keys(labels).map(key => labels[key as keyof typeof labels] + ' ' + actions.filter(action => action.kind === key).length);
    this.contentEl.createEl('p', { cls: 'cs-muted', text: counts.join(' · ') + ' · 创建目录 ' + folders + ' · 未变 ' + unchanged });
    if (deletionWarning) this.contentEl.createEl('p', { cls: 'cs-plan-warning', text: '检测到批量删除。请检查清单，确认不是误删或目录变化。' });
    this.contentEl.createEl('p', { cls: 'cs-muted', text: '确认后执行本云盘计划。操作前仍会检查文件版本；后续云盘将单独预览。' });
    const list = this.contentEl.createDiv('cs-plan-list');
    let filter = 'all', page = 0;
    const render = () => {
      list.empty();
      const results = filter === 'all' ? actions : filter === 'backup' ? actions.filter(a => a.backup) : actions.filter(a => a.kind === filter);
      for (const action of results.slice(page * 40, (page + 1) * 40)) {
        const row = list.createDiv('cs-plan-row');
        row.createSpan({ cls: 'cs-badge', text: labels[action.kind] });
        row.createSpan({ text: (action.from ? action.from + ' → ' : '') + action.path + (action.backup ? ' · 保留旧版本' : '') });
      }
      if (!results.length) list.createEl('p', { cls: 'cs-empty', text: '没有匹配的文件操作。' });
      if (results.length > 40) new Setting(list).setName((page * 40 + 1) + '–' + Math.min((page + 1) * 40, results.length) + ' / ' + results.length)
        .addButton(b => b.setButtonText('上一页').setDisabled(page === 0).onClick(() => { page--; render(); }))
        .addButton(b => b.setButtonText('下一页').setDisabled((page + 1) * 40 >= results.length).onClick(() => { page++; render(); }));
    };
    const selection = new Setting(this.contentEl).setName('操作类型').addDropdown(d => d.addOption('all', '全部')
      .addOption('upload', '上传').addOption('download', '下载').addOption('deleteLocal', '删除本地')
      .addOption('deleteRemote', '删除云盘').addOption('moveRemote', '移动云盘文件').addOption('moveLocal', '移动本地文件').addOption('backup', '需备份').onChange(v => { filter = v; page = 0; render(); }));
    this.contentEl.insertBefore(selection.settingEl, list);
    render();
    let confirmed = !deletionWarning;
    let execute: import('obsidian').ButtonComponent;
    if (deletionWarning) new Setting(this.contentEl).setName('我已核对删除清单').addToggle(t => t.setValue(false).onChange(v => { confirmed = v; execute.setDisabled(!v); }));
    new Setting(this.contentEl).addButton(b => b.setButtonText('取消').onClick(() => this.close()))
      .addButton(b => { execute = b.setButtonText('确认同步').setCta().setDisabled(!confirmed).onClick(() => { if (confirmed) { this.accepted = true; this.close(); } }); });
    this.unsubscribe = this.plugin.syncManager.subscribe(() => {
      if (this.plugin.isUnloading || this.plugin.syncManager.status.startsWith('正在停止')) this.close();
    });
  }

  onClose() { this.unsubscribe(); this.contentEl.empty(); this.finish(this.accepted); }
}
