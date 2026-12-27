import { Modal, Setting } from 'obsidian';
import CloudSyncPlugin from '@main';
import { ConflictEntry, ConflictStore } from '@src/core/conflict-store';
import { compareLines, DiffLine } from './text-diff';

export class ConflictComparisonModal extends Modal {
  private closed = false;
  constructor(private plugin: CloudSyncPlugin, private entry: ConflictEntry) { super(plugin.app); }
  async onOpen() {
    this.closed = false;
    this.contentEl.addClass('cs-modal-content');
    this.modalEl.addClass('cs-comparison-modal');
    this.setTitle('版本对比');
    const store = new ConflictStore(this.plugin);
    this.contentEl.createEl('p', { text: this.entry.original, cls: 'cs-muted' });
    try {
      const result = await store.compare(this.entry);
      if (this.closed) return;
      const compare = this.contentEl.createDiv('cs-comparison');
      const diff = result.currentText !== undefined && result.backupText !== undefined ? compareLines(result.currentText, result.backupText) : undefined;
      const column = (title: string, value: string | undefined, size?: number, lines?: DiffLine[]) => {
        const panel = compare.createDiv('cs-comparison-panel');
        panel.createEl('h4', { text: title });
        const pre = panel.createEl('pre');
        if (lines) for (const line of lines) pre.createDiv({ cls: line.changed ? 'cs-diff-changed' : 'cs-diff-line', text: line.text || ' ' });
        else pre.setText(value ?? (size === undefined ? '文件不存在' : '二进制或超出预览限制（' + size + ' 字节）'));
      };
      column('当前 Vault 文件', result.currentText, result.currentSize, diff?.left);
      column('备份版本', result.backupText, result.backupSize, diff?.right);
      if (diff) this.contentEl.createEl('p', { cls: 'cs-muted', text: '高亮显示两侧不同的文本行。' });
      if (result.currentText !== undefined && result.backupText !== undefined) {
        const editor = this.contentEl.createEl('details', { cls: 'cs-disclosure' });
        editor.createEl('summary', { text: '手动合并为独立副本' });
        let merged = result.currentText;
        new Setting(editor).setName('编辑合并内容').setDesc('从当前版本开始编辑，保存将创建新文件，不覆盖原文件。')
          .addTextArea(text => text.setValue(merged).onChange(value => { merged = value; }));
        new Setting(editor).addButton(button => button.setButtonText('保存合并副本').onClick(async () => {
          button.setDisabled(true);
          try { const path = await store.restoreCopy(this.entry, merged); this.plugin.notificationManager.show('conflict-restored', '已保存：' + path); this.close(); }
          catch (error) { this.plugin.notificationManager.show('conflict-error', error.message); }
          finally { button.setDisabled(false); }
        }));
      }
      new Setting(this.contentEl).setName('选择保留版本').setDesc('保留当前文件或恢复独立副本；不会直接覆盖原文件。')
        .addButton(button => button.setButtonText('保留当前').onClick(() => this.close()))
        .addButton(button => button.setButtonText('恢复备份副本').setCta().onClick(async () => {
          button.setDisabled(true);
          try { const path = await store.restoreCopy(this.entry); this.plugin.notificationManager.show('conflict-restored', '已恢复：' + path); this.close(); }
          catch (error) { this.plugin.notificationManager.show('conflict-error', error.message || '恢复失败'); }
          finally { button.setDisabled(false); }
        }));
    } catch (error) { if (!this.closed) this.contentEl.createEl('p', { text: '对比失败：' + error.message }); }
  }
  onClose() { this.closed = true; this.contentEl.empty(); }
}
