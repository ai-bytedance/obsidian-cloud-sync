import CloudSyncPlugin from '@main';
import { StorageProviderType } from '@models/plugin-settings';

export type TaskOutcome = 'running' | 'success' | 'failed' | 'cancelled';
export interface TaskCounts {
  upload: number;
  download: number;
  deleteRemote: number;
  deleteLocal: number;
  moveRemote: number;
  moveLocal: number;
  unchanged: number;
}
export type ActionType = Exclude<keyof TaskCounts, 'unchanged'>;
export interface ProviderTaskResult {
  provider: StorageProviderType;
  outcome: TaskOutcome | 'queued' | 'skipped';
  counts: TaskCounts;
  planned: number;
}
export interface TaskRecord {
  id: string;
  start: number;
  end?: number;
  automatic: boolean;
  outcome: TaskOutcome;
  providers: StorageProviderType[];
  counts: TaskCounts;
  results: ProviderTaskResult[];
  failed?: { provider?: StorageProviderType; path?: string; code?: string; message: string };
}
export type TaskEvent =
  | { kind: 'progress'; provider: StorageProviderType; message: string }
  | { kind: 'plan'; provider: StorageProviderType; total: number }
  | { kind: 'done'; provider: StorageProviderType }
  | { kind: 'unchanged'; provider: StorageProviderType; count: number }
  | { kind: 'action'; provider: StorageProviderType; action: ActionType; count: number }
  | { kind: 'failure'; provider: StorageProviderType; path?: string; code?: string; message: string };

export const emptyCounts = (): TaskCounts => ({ upload: 0, download: 0, deleteRemote: 0, deleteLocal: 0, moveRemote: 0, moveLocal: 0, unchanged: 0 });
const safeText = (value: string) => value.replace(/https?:\/\/\S+/gi, '[URL]')
  .replace(/github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9]+/g, '[REDACTED]')
  .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [REDACTED]');

export class TaskHistory {
  constructor(private plugin: CloudSyncPlugin) {}
  private get path() {
    return (this.plugin.manifest?.dir || this.plugin.app.vault.configDir + '/plugins/cloud-sync') + '/task-history.json';
  }
  async list(): Promise<TaskRecord[]> {
    const adapter = this.plugin.app.vault.adapter;
    const existing = await adapter.exists(this.path) ? this.path : this.path + '.bak';
    if (!await adapter.exists(existing)) return [];
    const data = JSON.parse(await adapter.read(existing));
    if (!Array.isArray(data)) throw new Error('任务记录格式无效');
    const validCounts = (counts: TaskCounts) => !!counts && Object.keys(emptyCounts()).every(key =>
        Number.isSafeInteger(counts[key as keyof TaskCounts]) && counts[key as keyof TaskCounts] >= 0);
    return data.filter(item => item && typeof item.id === 'string' && Number.isFinite(item.start) &&
      Array.isArray(item.providers) && validCounts(item.counts) &&
      Array.isArray(item.results) && item.results.every((result: ProviderTaskResult) => result && item.providers.includes(result.provider) &&
        validCounts(result.counts) && Number.isSafeInteger(result.planned) && result.planned >= 0 &&
        ['success', 'failed', 'cancelled', 'skipped'].includes(result.outcome)) &&
      ['success', 'failed', 'cancelled'].includes(item.outcome)).slice(0, 100);
  }
  async append(record: TaskRecord) {
    const history = await this.list();
    const item = JSON.parse(JSON.stringify(record)) as TaskRecord;
    if (item.failed) {
      const settings = this.plugin.settings;
      const secrets = [settings.encryption.key, settings.providerSettings.github.token, settings.providerSettings.webdav.password,
        ...(['gdrive', 'onedrive'] as const).flatMap(type => {
          const config = settings.providerSettings[type];
          return [config.accessToken, config.refreshToken, config.clientSecret];
        })].filter(value => value && value.length >= 4);
      const redact = (value: string) => safeText(secrets.reduce((result, secret) => result.split(secret).join('[REDACTED]'), value)).slice(0, 500);
      item.failed.message = redact(item.failed.message);
      if (item.failed.path) item.failed.path = redact(item.failed.path);
      if (item.failed.code) item.failed.code = redact(item.failed.code);
    }
    const adapter = this.plugin.app.vault.adapter;
    const temporary = this.path + '.tmp';
    const backup = this.path + '.bak';
    await adapter.write(temporary, JSON.stringify([item, ...history].slice(0, 100)));
    if (await adapter.exists(this.path)) {
      if (await adapter.exists(backup)) await adapter.remove(backup);
      await adapter.rename(this.path, backup);
    }
    try { await adapter.rename(temporary, this.path); }
    catch (error) {
      if (!await adapter.exists(this.path) && await adapter.exists(backup)) await adapter.rename(backup, this.path);
      throw error;
    }
  }
}
