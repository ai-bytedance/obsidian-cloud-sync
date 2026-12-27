import { Setting, ToggleComponent, SliderComponent } from 'obsidian';
import { PluginSettings } from '@models/plugin-settings';
import CloudSyncPlugin from '@main';
import { TaskHistoryModal } from './task-history-modal';
import { ConflictModal } from './conflict-modal';
import { emptyCounts, TaskHistory } from '@src/core/task-history';
import { isProviderConfigured, PROVIDER_NAMES } from './provider-settings';
import { SaveDraft } from './settings-draft';
import { reviewSyncPlan } from './sync-preview-modal';

export function createGeneralSection(container: HTMLElement, plugin: CloudSyncPlugin, settings: PluginSettings, save: SaveDraft): () => void {
  const section = container.createDiv('cloud-sync-settings');
  section.addClass('cs-overview');
  const heading = section.createDiv('cs-overview-heading');
  heading.createSpan({ cls: 'cs-eyebrow', text: 'CLOUD SYNC' });
  heading.createEl('h2', { text: '同步概览' });
  heading.createEl('p', { cls: 'cs-muted', text: '管理笔记与附件在本地和云盘之间的同步。' });

  const counts = section.createDiv('cs-metrics');
  const metric = (label: string, value: string) => {
    const card = counts.createDiv('cs-metric');
    card.createDiv({ cls: 'cs-metric-label', text: label });
    return card.createDiv({ cls: 'cs-metric-value', text: value });
  };
  const enabled = settings.enabledProviders.length;
  const ready = settings.enabledProviders.filter(type => isProviderConfigured(settings, type)).length;
  const enabledMetric = metric('已启用云盘', String(enabled));
  const readyMetric = metric('已填写配置', ready + '/' + enabled);
  const changes = metric('最近文件变更', '—');
  const state = new Setting(section).setName('同步状态').setDesc(plugin.syncManager?.status || '尚未同步');
  let startButton: import('obsidian').ButtonComponent;
  let stopButton: import('obsidian').ButtonComponent;
  let previewButton: import('obsidian').ButtonComponent;
  state.addButton(button => {
    startButton = button.setButtonText('立即同步').setCta().onClick(async () => {
      button.setDisabled(true);
      try { await plugin.manualSync(); } finally { update(); }
    });
  }).addButton(button => {
    stopButton = button.setButtonText('取消').onClick(() => { plugin.syncManager?.cancel(); });
  }).addButton(button => {
    previewButton = button.setButtonText('预览同步').onClick(async () => { await plugin.manualSync(true, undefined, plan => reviewSyncPlan(plugin, plan)); });
  });
  const progress = section.createDiv('cs-live-progress');
  let disposed = false;
  let storedStatus = '';
  const update = () => {
    if (disposed) return;
    const task = plugin.syncManager?.currentTask;
    const active = task?.outcome === 'running';
    const locked = !!plugin.settingsManager?.credentials.locked;
    state.setDesc(locked ? '本地凭据已锁定' : plugin.syncInProgress && !active ? '正在处理其他操作，请稍候' : task ? plugin.syncManager.status : storedStatus || plugin.syncManager?.status || '尚未同步');
    const current = plugin.settings;
    const currentReady = current.enabledProviders.filter(type => isProviderConfigured(current, type)).length;
    enabledMetric.setText(String(current.enabledProviders.length));
    readyMetric.setText(currentReady + '/' + current.enabledProviders.length);
    for (const badge of Array.from(container.querySelectorAll<HTMLElement>('[data-provider]'))) {
      const type = badge.dataset.provider as import('@models/plugin-settings').StorageProviderType;
      const enabled = current.enabledProviders.includes(type);
      if (badge.textContent === '不支持') continue;
      const configured = enabled && isProviderConfigured(current, type);
      badge.setText(!enabled ? '未启用' : configured ? '已配置' : '待配置');
      badge.classList.toggle('cs-badge-success', configured);
      badge.classList.toggle('cs-badge-warning', enabled && !configured);
      badge.classList.toggle('cs-badge-neutral', !enabled);
    }
    startButton.setDisabled(locked || plugin.syncInProgress || !current.enabledProviders.length || currentReady !== current.enabledProviders.length);
    previewButton.setDisabled(locked || plugin.syncInProgress || !current.enabledProviders.length || currentReady !== current.enabledProviders.length);
    stopButton.setDisabled(!active);
    progress.empty();
    progress.hidden = !active;
    if (active) for (const result of task.results) {
      const done = result.counts.upload + result.counts.download + result.counts.deleteRemote + result.counts.deleteLocal + result.counts.moveRemote + result.counts.moveLocal;
      progress.createDiv({ cls: 'cs-muted', text: PROVIDER_NAMES[result.provider] + ' · ' + (result.outcome === 'queued' ? '待执行' : result.outcome === 'success' ? '完成' : done + ' / ' + result.planned) });
      if (result.planned > 0) progress.createEl('progress', { attr: { max: String(result.planned), value: String(done) } });
    }
    if (task) {
      const c = task.counts;
      changes.setText(String(c.upload + c.download + c.deleteRemote + c.deleteLocal + c.moveRemote + c.moveLocal));
    }
  };
  const unsubscribe = plugin.syncManager?.subscribe(update) || (() => {});
  update();
  if (!plugin.syncManager?.currentTask) {
    void new TaskHistory(plugin).list().then(items => {
      if (disposed || plugin.syncManager?.currentTask || !items.length) return;
      const last = items[0], c = last.counts || emptyCounts();
      changes.setText(String(c.upload + c.download + c.deleteRemote + c.deleteLocal + c.moveRemote + c.moveLocal));
      storedStatus = '上次任务：' + (last.outcome === 'success' ? '成功' : last.outcome === 'cancelled' ? '取消' : '未完成') + ' · ' + new Date(last.start).toLocaleString();
      update();
    }).catch(() => {});
  }
  new Setting(section).setName('记录与恢复').setDesc('查看同步统计、失败原因和冲突备份。')
    .addButton(button => button.setButtonText('同步记录').onClick(() => new TaskHistoryModal(plugin).open()))
    .addButton(button => button.setButtonText('冲突与恢复').onClick(() => new ConflictModal(plugin).open()));
  if (plugin.settingsManager?.credentials.locked) return () => { disposed = true; unsubscribe(); };
  let toggle: ToggleComponent;
  let slider: SliderComponent;
  const setIntervalMinutes = async (minutes: number) => {
    settings.syncInterval = minutes;
    settings.enableSync = minutes > 0;
    toggle.setValue(settings.enableSync);
    slider.setValue(minutes);
    await save();
  };
  new Setting(section).setName('自动同步').setDesc('文件变更及定时触发；各云盘可独立退出自动同步。')
    .addToggle(component => { toggle = component.setValue(settings.enableSync).onChange(value => setIntervalMinutes(value ? 5 : 0)); });
  new Setting(section).setName('同步间隔').setDesc('0–60 分钟，0 表示关闭自动同步。')
    .addSlider(component => { slider = component.setLimits(0, 60, 1).setValue(settings.syncInterval).setDynamicTooltip().onChange(setIntervalMinutes); });
  return () => { disposed = true; unsubscribe(); };
}
