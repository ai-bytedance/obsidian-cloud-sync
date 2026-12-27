import { NotificationManager } from '@services/notification/notification-manager';
import CloudSyncPlugin from '@main';
import { NetworkService } from '@services/network/network-service';
import { scheduledProviders } from './provider-policy';

export class AutoSyncManager {
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private scheduledInterval = 0;
  private networkTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private eventTimer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private networkService = NetworkService.getInstance();
  private networkListener = (online: boolean) => {
    if (this.networkTimer) clearTimeout(this.networkTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.failures = 0;
    this.networkTimer = null;
    if (online && this.intervalId && this.networkService.shouldSync(this.plugin.settings.networkDetection)) {
      this.networkTimer = setTimeout(() => {
        this.networkTimer = null;
        void this.executeAutoSync();
      }, 30000);
    }
  };

  constructor(private plugin: CloudSyncPlugin, private notificationManager: NotificationManager) {}

  updateAutoSyncStatus() {
    const { enableSync, syncInterval } = this.plugin.settings;
    if (!this.plugin.settings.setupConfirmed || this.plugin.settingsManager?.credentials.locked || !enableSync || syncInterval <= 0 || !scheduledProviders(this.plugin.settings).length) {
      this.stopAutoSync(false);
      return;
    }
    if (this.intervalId && this.scheduledInterval === syncInterval) return;
    this.stopAutoSync(false);
    this.scheduledInterval = syncInterval;
    this.intervalId = setInterval(() => void this.executeAutoSync(), syncInterval * 60000);
    this.networkService.addNetworkStatusListener(this.networkListener);
  }

  requestFileSync() {
    if (!this.intervalId || this.plugin.isUnloading) return;
    if (this.eventTimer) clearTimeout(this.eventTimer);
    this.eventTimer = setTimeout(() => {
      this.eventTimer = null;
      if (this.plugin.syncInProgress) this.requestFileSync();
      else if (!this.retryTimer) void this.executeAutoSync();
    }, 5000);
  }

  stopAutoSync(showNotification = true) {
    const running = !!this.intervalId;
    if (this.intervalId) clearInterval(this.intervalId);
    if (this.networkTimer) clearTimeout(this.networkTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.eventTimer) clearTimeout(this.eventTimer);
    this.eventTimer = null;
    this.retryTimer = null;
    this.failures = 0;
    this.intervalId = this.networkTimer = null;
    this.scheduledInterval = 0;
    this.networkService.removeNetworkStatusListener(this.networkListener);
    if (running && showNotification) this.notificationManager.show('auto-sync-stopped', '自动同步已停止');
  }

  private async executeAutoSync() {
    if (!this.intervalId || this.plugin.syncInProgress || this.plugin.isUnloading) return;
    if (this.plugin.settingsManager?.credentials.locked) return;
    if (!this.networkService.shouldSync(this.plugin.settings.networkDetection) &&
        (this.plugin.settings.networkDetection || scheduledProviders(this.plugin.settings).some(type => type !== 'icloud'))) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.eventTimer) clearTimeout(this.eventTimer);
    this.eventTimer = null;
    this.retryTimer = null;
    const interval = this.intervalId;
    const success = await this.plugin.manualSync(false);
    if (interval !== this.intervalId || this.plugin.isUnloading) return;
    if (success) {
      this.failures = 0;
    } else if (this.failures < 3 && this.plugin.syncManager?.retryable) {
      const delay = 15000 * 2 ** this.failures++;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        void this.executeAutoSync();
      }, delay);
    }
  }

}
