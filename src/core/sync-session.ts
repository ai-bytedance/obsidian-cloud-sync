import CloudSyncPlugin from '@main';
import { PluginSettings, StorageProviderType, SyncDirection } from '@models/plugin-settings';
import { StorageProvider, FileInfo } from '@providers/common/storage-provider';
import { SyncPathUtils } from '@src/utils/sync-path-utils';
import { SyncHistoryStore, TargetState } from './sync-history';
import { SyncContent } from './sync-content';
import { SyncPlanner, LocalFileInfo, ReviewPlan } from './sync-plan';
import { SyncExecutor } from './sync-executor';
import { TaskEvent } from './task-history';

const KEY_CHECK = 'Cloud Sync key check';

export class SyncSession {
  constructor(private plugin: CloudSyncPlugin, private direction: SyncDirection) {}

  async sync(provider: StorageProvider, localFiles: LocalFileInfo[], remoteFiles: FileInfo[],
             type: StorageProviderType, settings = this.plugin.settings, guard = () => {},
             report: (message: string) => void = () => {}, createBase = false, event: (event: TaskEvent) => void = () => {}, review?: ReviewPlan) {
    const snapshot = JSON.stringify(this.plugin.settings);
    const assertCurrent = () => {
      guard();
      if (this.plugin.isUnloading || JSON.stringify(this.plugin.settings) !== snapshot) throw new Error('插件状态或同步设置已变更，请重新同步');
    };
    assertCurrent();
    const base = SyncPathUtils.getRemoteBasePath(settings, type);
    const store = new SyncHistoryStore(this.plugin);
    const target = JSON.stringify([type, provider.getSyncIdentity(), base]);
    const saved = await store.load(target);
    if (createBase && saved && Object.keys(saved.files).length) {
      throw new Error('已同步的远程目录不存在，请确认云盘目录后再同步');
    }
    const encryption = settings.encryption;
    if (saved && saved.encryptionEnabled !== encryption.enabled) {
      throw new Error(saved.encryptionEnabled ? '该同步目录此前已加密，请使用原加密设置或新的同步目录' : '该同步目录此前未加密，请使用新的同步目录');
    }
    let keyCheck = saved?.keyCheck;
    if (encryption.enabled) {
      if (!this.plugin.cryptoService.validateKey(encryption.key)) throw new Error('加密密钥无效');
      if (keyCheck) {
        const bytes = Uint8Array.from(atob(keyCheck), char => char.charCodeAt(0));
        const plain = await this.plugin.cryptoService.decrypt(bytes.buffer, encryption.key);
        if (new TextDecoder().decode(plain) !== KEY_CHECK) throw new Error('加密密钥校验失败');
      } else {
        const bytes = await this.plugin.cryptoService.encrypt(new TextEncoder().encode(KEY_CHECK).buffer, encryption.key);
        keyCheck = btoa(Array.from(new Uint8Array(bytes), byte => String.fromCharCode(byte)).join(''));
      }
    }
    const state: TargetState = { files: saved?.files || Object.create(null), encryptionEnabled: encryption.enabled, keyCheck, pending: [] };
    const content = new SyncContent(this.plugin, provider, type, settings, assertCurrent);
    report('预检文件和加密状态');
    const plan = await new SyncPlanner(content).build(provider, localFiles, remoteFiles, type, settings, this.direction, state.files, base);
    if (createBase && type !== 'github') {
      let current = '';
      const folders = [];
      for (const part of base.split('/').filter(Boolean)) {
        current = SyncPathUtils.joinPaths(current, part);
        folders.push(current);
      }
      plan.remoteFolders.unshift(...folders);
    }
    report('计划完成：' + plan.actions.length + ' 项变更，' + plan.unchanged + ' 个未变文件');
    const deletes = plan.actions.filter(action => action.kind === 'deleteLocal' || action.kind === 'deleteRemote' || action.kind === 'moveRemote' || action.kind === 'moveLocal').length;
    const deletionWarning = deletes >= 20 || (deletes >= 5 && deletes * 2 >= Object.keys(state.files).length);
    if (review) {
      report('等待确认同步计划');
      const approved = await review({ provider: type, actions: plan.actions.map(({ path, kind, backup, source }) => ({ path, kind, backup, from: source?.path })),
        unchanged: plan.unchanged, folders: plan.remoteFolders.length + plan.localFolders.length, deletionWarning });
      if (!approved) throw Object.assign(new Error('已取消同步计划'), { code: 'CANCELLED' });
      assertCurrent();
    } else if (deletionWarning) throw Object.assign(new Error('检测到批量删除，请通过同步预览核对并确认'), { code: 'DELETE_LIMIT' });
    event({ kind: 'plan', provider: type, total: plan.actions.length });
    event({ kind: 'unchanged', provider: type, count: plan.unchanged });
    await new SyncExecutor(this.plugin, provider, type, content, report, (action, count) => event({ kind: 'action', provider: type, action, count })).execute(plan, store, target, state, base);
    return { changes: plan.actions.length, unchanged: plan.unchanged };
  }
}
