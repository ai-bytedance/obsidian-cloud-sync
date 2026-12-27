import { Modal, Setting } from 'obsidian';
import CloudSyncPlugin from '@main';
import { TaskHistory, TaskRecord } from '@src/core/task-history';
import { PROVIDER_NAMES } from './provider-settings';
import { reviewSyncPlan } from './sync-preview-modal';

const outcomes = { running: '同步中', success: '成功', failed: '未完成', cancelled: '已取消' };

export class TaskHistoryModal extends Modal {
  private closed = false;
  constructor(private plugin: CloudSyncPlugin) { super(plugin.app); }
  async onOpen() {
    this.closed = false;
    this.contentEl.addClass('cs-modal-content');
    this.setTitle('同步记录');
    this.contentEl.createEl('p', { cls: 'cs-muted', text: '最近 100 次任务。只统计确认完成的文件操作，不含尚未提交的 GitHub 变更。' });
    try {
      const records = await new TaskHistory(this.plugin).list();
      if (this.closed) return;
      const list = this.contentEl.createDiv('cs-task-list');
      let page = 0, outcome = 'all', provider = 'all', period = 'all';
      const render = () => {
        list.empty();
        const results = records.filter(item => (outcome === 'all' || item.outcome === outcome) &&
          (provider === 'all' || item.providers.includes(provider as TaskRecord['providers'][number])) &&
          (period === 'all' || item.start >= Date.now() - Number(period) * 86400000));
        if (!results.length) {
          list.createEl('p', { cls: 'cs-empty', text: '暂无匹配的同步记录。' });
          return;
        }
        const start = page * 15;
        for (const item of results.slice(start, start + 15)) this.renderRecord(list, item);
        if (results.length > 15) {
          new Setting(list).setName((start + 1) + '–' + Math.min(start + 15, results.length) + ' / ' + results.length)
            .addButton(button => button.setButtonText('上一页').setDisabled(page === 0).onClick(() => { page--; render(); }))
            .addButton(button => button.setButtonText('下一页').setDisabled(start + 15 >= results.length).onClick(() => { page++; render(); }));
        }
      };
      const filter = new Setting(this.contentEl).setName('筛选任务').addDropdown(d => d.addOption('all', '全部状态')
        .addOption('success', '成功').addOption('failed', '未完成').addOption('cancelled', '已取消').onChange(v => { outcome = v; page = 0; render(); }))
        .addDropdown(d => { d.addOption('all', '全部云盘'); for (const [key, label] of Object.entries(PROVIDER_NAMES)) d.addOption(key, label); d.onChange(v => { provider = v; page = 0; render(); }); })
        .addDropdown(d => d.addOption('all', '不限时间').addOption('1', '最近一天').addOption('7', '最近七天').addOption('30', '最近三十天').onChange(v => { period = v; page = 0; render(); }));
      this.contentEl.insertBefore(filter.settingEl, list);
      render();
    } catch (error) {
      if (!this.closed) this.contentEl.createEl('p', { text: '读取记录失败：' + error.message });
    }
  }
  private renderRecord(container: HTMLElement, item: TaskRecord) {
    const card = container.createDiv('cs-task-card');
    const header = card.createDiv('cs-task-header');
    header.createSpan({ text: new Date(item.start).toLocaleString() });
    const badge = header.createSpan({ cls: 'cs-badge', text: outcomes[item.outcome] });
    badge.addClass(item.outcome === 'success' ? 'cs-badge-success' : item.outcome === 'failed' ? 'cs-badge-error' : 'cs-badge-neutral');
    card.createDiv({ cls: 'cs-muted', text: (item.automatic ? '自动' : '手动') + ' · ' +
      item.providers.map(type => PROVIDER_NAMES[type] || type).join(' / ') + ' · ' +
      Math.max(0, Math.round(((item.end || item.start) - item.start) / 1000)) + ' 秒' });
    const c = item.counts;
    card.createDiv({ cls: 'cs-task-counts', text: '上传 ' + c.upload + ' · 下载 ' + c.download +
      ' · 删除 ' + (c.deleteRemote + c.deleteLocal) + ' · 移动 ' + (c.moveRemote + c.moveLocal) + ' · 未变 ' + c.unchanged });
    for (const result of item.results) {
      const count = result.counts;
      card.createDiv({ cls: 'cs-muted', text: PROVIDER_NAMES[result.provider] + ' · ' + (result.outcome === 'skipped' ? '未执行' : result.outcome === 'queued' ? '待执行' : outcomes[result.outcome]) +
        ' · 上传 ' + count.upload + ' / 下载 ' + count.download + ' / 删除 ' + (count.deleteLocal + count.deleteRemote) + ' / 移动 ' + (count.moveRemote + count.moveLocal) });
    }
    if (item.failed) {
      const details = [item.failed.provider && PROVIDER_NAMES[item.failed.provider], item.failed.path, item.failed.code].filter(Boolean);
      if (details.length) card.createDiv({ cls: 'cs-muted', text: details.join(' · ') });
      card.createDiv({ cls: 'cs-task-failure', text: item.failed.message });
      const failed = item.failed.provider;
      if (failed && this.plugin.settings.enabledProviders.includes(failed)) new Setting(card).addButton(button => button.setButtonText('重新预检此云盘').onClick(async () => {
        this.close();
        await this.plugin.manualSync(true, [failed], plan => reviewSyncPlan(this.plugin, plan));
      }));
    }
  }
  onClose() { this.closed = true; this.contentEl.empty(); }
}
