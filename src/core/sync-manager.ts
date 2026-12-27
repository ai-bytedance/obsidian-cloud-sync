import CloudSyncPlugin from '@main';
import { NotificationManager } from '@services/notification/notification-manager';
import { NetworkService } from '@services/network/network-service';
import { ModuleLogger } from '@services/log/log-service';
import { scheduledProviders } from './provider-policy';
import { TaskHistory, TaskRecord, TaskEvent, emptyCounts } from './task-history';
import { StorageProviderType } from '@models/plugin-settings';
import { ReviewPlan } from './sync-plan';

export class SyncManager {
  private readonly logger: ModuleLogger;
  private readonly networkService = NetworkService.getInstance();
  private cancelled = false;
  private running = false;
  private lastResult = '尚未同步';
  private task?: TaskRecord;
  private progress = '';
  private listeners = new Set<() => void>();
  retryable = false;

  get status() { return this.running ? (this.cancelled ? '正在停止，请等待当前操作结束' : this.progress || '同步中') : this.lastResult; }
  get currentTask() { return this.task; }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private notify() {
    for (const listener of this.listeners) {
      try { listener(); } catch { /* A detached settings view must not interrupt sync. */ }
    }
  }
  refreshStatus() { this.notify(); }
  private onEvent = (event: TaskEvent) => {
    if (!this.task) return;
    const result = this.task.results.find(item => item.provider === event.provider);
    if (event.kind === 'progress') {
      this.progress = event.provider + ' · ' + event.message;
      if (result) result.outcome = 'running';
    } else if (event.kind === 'plan') {
      if (result) result.planned = event.total;
    } else if (event.kind === 'done') {
      if (result) result.outcome = 'success';
    } else if (event.kind === 'unchanged') {
      this.task.counts.unchanged += event.count;
      if (result) result.counts.unchanged += event.count;
    } else if (event.kind === 'action') {
      this.task.counts[event.action] += event.count;
      if (result) result.counts[event.action] += event.count;
    } else {
      this.task.failed = { provider: event.provider, path: event.path, code: event.code, message: event.message };
      if (result) result.outcome = event.code === 'CANCELLED' ? 'cancelled' : 'failed';
    }
    this.notify();
  };

  cancel() {
    if (!this.running) return false;
    this.cancelled = true;
    this.notify();
    this.notificationManager.show('sync-cancel', '已请求停止同步，等待当前操作结束', 4000);
    return true;
  }

  constructor(private plugin: CloudSyncPlugin, private notificationManager: NotificationManager) {
    this.logger = plugin.logService.getModuleLogger('SyncManager');
  }

  async manualSync(showNotice = true, targets?: StorageProviderType[], review?: ReviewPlan): Promise<boolean> {
    if (this.plugin.syncInProgress || this.plugin.isUnloading) return false;
    if (!this.plugin.settings.setupConfirmed) {
      if (showNotice) this.notificationManager.show('sync-warning', '请先在设置中确认 Cloud Sync 2.0 的配置与备份要求');
      return false;
    }
    if (this.plugin.settingsManager?.credentials.locked) {
      if (showNotice) this.notificationManager.show('sync-warning', '本地凭据已锁定，请在设置中解锁');
      return false;
    }
    const eligible = () => showNotice ? this.plugin.settings.enabledProviders : scheduledProviders(this.plugin.settings);
    const selected = [...new Set(targets || eligible())];
    if (selected.some(type => !eligible().includes(type))) {
      if (showNotice) this.notificationManager.show('sync-warning', '同步目标未启用，请检查设置');
      return false;
    }
    if (!selected.length) {
      if (showNotice) this.notificationManager.show('sync-warning', '请先启用云盘');
      return false;
    }
    const detection = this.plugin.settings.networkDetection;
    if (!this.networkService.shouldSync(detection) &&
        (detection || selected.some(type => type !== 'icloud'))) {
      if (showNotice) this.notificationManager.show('sync-warning', '当前网络不符合同步条件', 3000);
      return false;
    }

    this.plugin.syncInProgress = true;
    this.running = true;
    this.cancelled = false;
    this.retryable = false;
    const task: TaskRecord = { id: crypto.randomUUID(), start: Date.now(), automatic: !showNotice,
      outcome: 'running', providers: selected, counts: emptyCounts(),
      results: selected.map(provider => ({ provider, outcome: 'queued', counts: emptyCounts(), planned: 0 })) };
    this.task = task;
    this.progress = '准备同步';
    this.notify();
    const timeout = setTimeout(() => {
      this.logger.warning('同步耗时较长，仍在等待任务结束');
      if (showNotice) this.notificationManager.show('sync-slow', '同步耗时较长，请等待当前任务结束', 5000);
    }, 5 * 60 * 1000);
    const guard = () => {
      if (this.cancelled || this.plugin.isUnloading) throw Object.assign(new Error('同步已取消'), { code: 'CANCELLED' });
    };

    try {
      if (this.plugin.providerManager) await this.plugin.providerManager.refreshCredentials(guard, selected);
      const settingsSnapshot = JSON.stringify(this.plugin.settings);
      if (selected.some(type => !eligible().includes(type)) || (!targets && JSON.stringify(selected) !== JSON.stringify(eligible()))) {
        throw new Error('同步目标已变更，请重新同步');
      }
      if (!await this.plugin.ensureProvidersInitialized(selected)) {
        throw new Error('请检查已启用云盘的配置');
      }
      if (JSON.stringify(this.plugin.settings) !== settingsSnapshot) throw new Error('同步设置已变更，请重新同步');
      guard();
      await this.plugin.syncEngine.performSync(!showNotice, guard, this.onEvent, selected, review);
      guard();
      this.lastResult = '上次同步成功：' + new Date().toLocaleString();
      task.outcome = 'success';
      if (showNotice) this.notificationManager.show('sync-success', '同步完成', 3000);
      return true;
    } catch (error) {
      this.retryable = !this.cancelled && !this.plugin.isUnloading && ['RATE_LIMIT', 'SERVER_ERROR', 'NETWORK_ERROR', 'TIMEOUT'].includes(error.code);
      const cancelled = this.cancelled || error.code === 'CANCELLED';
      this.lastResult = cancelled ? '上次同步已取消' : '上次同步未完成';
      task.outcome = cancelled ? 'cancelled' : 'failed';
      task.failed ||= { provider: selected.length === 1 ? selected[0] : undefined, code: error.code, message: error.message || String(error) };
      if (!cancelled) this.logger.error('同步失败:', error);
      if (cancelled) this.notificationManager.show('sync-cancel', '同步已取消', 4000);
      else this.notificationManager.show('sync-error', `同步未完成: ${error.message || error}`, 6000);
      return false;
    } finally {
      for (const result of task.results) {
        if (result.outcome === 'queued') result.outcome = task.failed?.provider === result.provider ? task.outcome === 'cancelled' ? 'cancelled' : 'failed' : 'skipped';
        else if (result.outcome === 'running') result.outcome = task.outcome === 'cancelled' ? 'cancelled' : 'failed';
      }
      task.end = Date.now();
      try { await new TaskHistory(this.plugin).append(task); }
      catch (error) { this.logger.warning('同步任务记录保存失败', error); }
      this.running = false;
      clearTimeout(timeout);
      this.plugin.syncInProgress = false;
      this.notificationManager.clear('sync-provider');
      this.notificationManager.clear('sync-executing');
      this.notify();
    }
  }

}
