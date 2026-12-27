import { Modal, Setting } from 'obsidian';
import CloudSyncPlugin from '@main';
import { ConflictEntry, ConflictStore } from '@src/core/conflict-store';
import { ConflictComparisonModal } from './conflict-comparison-modal';

export class ConflictModal extends Modal {
  private closed = false;
  constructor(private plugin: CloudSyncPlugin) { super(plugin.app); }
  async onOpen() {
    this.closed = false;
    this.contentEl.addClass('cs-modal-content');
    this.setTitle('同步冲突与恢复');
    const store = new ConflictStore(this.plugin);
    this.contentEl.createEl('p', { text: '备份保存在本地。恢复会创建新的文件，不覆盖当前笔记；请自行核对并合并。' });
    try {
      const entries = await store.list();
      if (this.closed) return;
      if (!entries.length) {
        this.contentEl.createEl('p', { text: '暂无冲突或删除备份。' });
        return;
      }
      const list = this.contentEl.createDiv('cloud-sync-conflict-list');
      let page = 0;
      const pageSize = 30;
      const render = (results: ConflictEntry[]) => {
        list.empty();
        const start = page * pageSize;
        for (const entry of results.slice(start, start + pageSize)) {
          new Setting(list).setName(entry.original).setDesc((entry.side === 'local' ? '本地版本' : '云盘版本') + ' · ' + (entry.modifiedAt ? new Date(entry.modifiedAt).toLocaleString() + ' · ' : '') + entry.hash.slice(0, 12))
            .addButton(button => button.setButtonText('对比').onClick(() => new ConflictComparisonModal(this.plugin, entry).open()))
            .addButton(button => button.setButtonText('恢复副本').onClick(async () => {
              button.setDisabled(true);
              try {
                const path = await store.restoreCopy(entry);
                this.plugin.notificationManager.show('conflict-restored', '已恢复：' + path);
              } catch (error) { this.plugin.notificationManager.show('conflict-error', error.message || '恢复失败'); }
              finally { button.setDisabled(false); }
            }));
        }
        if (results.length > pageSize) {
          new Setting(list).setName((start + 1) + '–' + Math.min(start + pageSize, results.length) + ' / ' + results.length)
            .addButton(button => button.setButtonText('上一页').setDisabled(page === 0).onClick(() => { page--; render(results); }))
            .addButton(button => button.setButtonText('下一页').setDisabled(start + pageSize >= results.length).onClick(() => { page++; render(results); }));
        }
        if (!results.length) list.createEl('p', { text: '未找到匹配备份。' });
      };
      const search = new Setting(this.contentEl).setName('搜索备份').addText(text => text.setPlaceholder('输入文件名或路径').onChange(value => {
        page = 0;
        render(entries.filter(entry => entry.original.toLowerCase().includes(value.toLowerCase())));
      }));
      this.contentEl.insertBefore(search.settingEl, list);
      render(entries);
    } catch (error) {
      if (!this.closed) this.contentEl.createEl('p', { text: '读取备份失败：' + error.message });
    }
  }
  onClose() { this.closed = true; this.contentEl.empty(); }
}
