import CloudSyncPlugin from '@main';
import { StorageProviderType } from '@models/plugin-settings';
import { StorageProvider } from '@providers/common/storage-provider';
import { SyncPathUtils } from '@src/utils/sync-path-utils';
import { gitBlobSha } from '@providers/github/github-utils';
import { contentHash, FileSyncState, SyncHistoryStore, TargetState } from './sync-history';
import { SyncContent } from './sync-content';
import { SyncAction, SyncPlan } from './sync-plan';
import { ConflictStore } from './conflict-store';
import { ActionType } from './task-history';
import { writeVerifiedFile } from './local-file-writer';

export class SyncExecutor {
  constructor(private plugin: CloudSyncPlugin, private provider: StorageProvider,
              private type: StorageProviderType,
              private content: SyncContent, private report: (message: string) => void,
              private completed: (action: ActionType, count: number) => void) {}

  async execute(plan: SyncPlan, store: SyncHistoryStore, target: string, state: TargetState, base: string) {
    const pending = new Set(plan.actions.flatMap(action => action.source ? [action.path, action.source.path] : [action.path]));
    const checkpoint: TargetState = { ...state, files: plan.history, pending: [...pending] };
    this.content.assertCurrent();
    // Review may have taken time. Reject changed local targets before recording intent or touching files.
    for (const action of plan.actions) await this.withPath(action, async () => {
      await this.content.assertLocal(action.path, action.localHash);
      if (action.source) await this.content.assertLocal(action.source.path, action.source.localHash);
    });
    this.content.assertCurrent();
    // Persist intent before any mutation. A crash invalidates only unconfirmed paths.
    await store.save(target, checkpoint);
    const staged = new Map<string, { state: FileSyncState | null; action: ActionType }>();
    const record = (path: string, value: FileSyncState | null, action: ActionType) => {
      if (value) checkpoint.files[path] = value;
      else delete checkpoint.files[path];
      pending.delete(path);
      this.completed(action, 1);
    };
    let finished = 0;
    const progress = () => this.report('已处理 ' + (++finished) + '/' + plan.actions.length + ' 项');
    try {
      for (const path of plan.remoteFolders) {
        this.content.assertCurrent();
        if (!await this.provider.folderExists(path)) {
          this.content.assertCurrent();
          await this.provider.createFolder(path);
        }
      }
      // Stage/execute remote writes before touching the local Vault.
      for (const action of plan.actions.filter(item => item.kind === 'upload')) {
        const value = await this.withPath(action, () => this.upload(action, base));
        if (this.provider.commitBatch) staged.set(action.path, { state: value, action: action.kind });
        else record(action.path, value, action.kind);
        progress();
      }
      for (const action of plan.actions.filter(item => item.kind === 'deleteRemote' && !!this.provider.commitBatch)) {
        await this.withPath(action, () => this.deleteRemote(action));
        staged.set(action.path, { state: null, action: action.kind });
        progress();
      }
      this.content.assertCurrent();
      await this.provider.commitBatch?.(this.content.assertCurrent);
      for (const [path, value] of staged) record(path, value.state, value.action);

      for (const path of plan.localFolders) {
        this.content.assertCurrent();
        await this.ensureFolder(path);
      }
      for (const action of plan.actions.filter(item => item.kind === 'download')) {
        record(action.path, await this.withPath(action, () => this.download(action)), action.kind);
        progress();
      }
      for (const action of plan.actions.filter(item => item.kind === 'moveRemote')) {
        const result = await this.withPath(action, () => this.move(action, base));
        delete checkpoint.files[action.source!.path];
        pending.delete(action.source!.path);
        record(action.path, result, action.kind);
        progress();
      }
      for (const action of plan.actions.filter(item => item.kind === 'moveLocal')) {
        const result = await this.withPath(action, () => this.moveLocal(action, base));
        delete checkpoint.files[action.source!.path];
        pending.delete(action.source!.path);
        record(action.path, result, action.kind);
        progress();
      }
      for (const action of plan.actions.filter(item => item.kind === 'deleteRemote' && !this.provider.commitBatch)) {
        await this.withPath(action, () => this.deleteRemote(action));
        record(action.path, null, action.kind);
        progress();
      }
      for (const action of plan.actions.filter(item => item.kind === 'deleteLocal')) {
        await this.withPath(action, () => this.deleteLocal(action, base));
        record(action.path, null, action.kind);
        progress();
      }
    } finally {
      checkpoint.pending = [...pending];
      await store.save(target, checkpoint);
    }
  }

  private async withPath<T>(action: SyncAction, execute: () => Promise<T>): Promise<T> {
    try { return await execute(); }
    catch (error) { throw Object.assign(new Error(action.path + ': ' + (error.message || error)), { path: action.path, code: error.code }); }
  }

  private async upload(action: SyncAction, base: string): Promise<FileSyncState> {
    const { path, localHash, remote, remoteHash } = action;
    const local = await this.content.readLocal(path, localHash);
    const payload = await this.content.encode(local);
    if (remote) {
      const current = await this.content.readRemote(remote, remoteHash);
      if (action.backup) await this.backup(path, current.plain, 'remote');
    }
    await this.content.assertLocal(path, localHash);
    this.content.assertCurrent();
    const remotePath = SyncPathUtils.joinPaths(base, path);
    this.provider.setUploadProgress?.((sent, total) => this.report('上传 ' + path + ' · ' + Math.floor(sent / total * 100) + '%（' + sent + '/' + total + ' 字节）'));
    let revision: string | void;
    try { revision = await this.provider.uploadFile(remotePath, payload, remote ? remote.etag : null); }
    finally { this.provider.setUploadProgress?.(() => {}); }
    const payloadHash = await contentHash(payload);
    if (this.type === 'webdav') {
      this.content.assertCurrent();
      const readback = await this.provider.downloadFileContent(remotePath);
      const bytes = typeof readback === 'string' ? new TextEncoder().encode(readback).buffer : readback;
      if (await contentHash(bytes) !== payloadHash) throw new Error('WebDAV 上传结果校验失败');
    }
    return { localHash: localHash!, remoteHash: payloadHash,
      remoteRevision: this.type === 'github' ? await gitBlobSha(payload) : revision || undefined };
  }

  private async download(action: SyncAction): Promise<FileSyncState> {
    const { path, localHash, remote, remoteHash } = action;
    const current = await this.content.readRemote(remote!, remoteHash);
    await this.ensureFolder(path.split('/').slice(0, -1).join('/'));
    if (remote!.etag && (await this.provider.getFileMetadata(remote!.path)).etag !== remote!.etag) {
      throw new Error('远程文件在本地写入前发生变化');
    }
    await this.content.assertLocal(path, localHash);
    this.content.assertCurrent();
    await writeVerifiedFile(this.plugin.app.vault.adapter, path, current.plain, current.plainHash, localHash,
      this.content.assertCurrent, bytes => new ConflictStore(this.plugin).backup(path, bytes, 'local', this.content.assertCurrent));
    this.plugin.localHashes?.invalidate(path, false);
    return { localHash: current.plainHash, remoteHash: current.remoteHash,
      remoteRevision: remote!.etag };
  }

  private async deleteRemote(action: SyncAction) {
    await this.content.assertLocal(action.path);
    const current = await this.content.readRemote(action.remote!, action.remoteHash);
    if (this.type !== 'github') await this.backup(action.path, current.plain, 'remote');
    await this.content.assertLocal(action.path);
    this.content.assertCurrent();
    await this.provider.deleteFile(action.remote!.path, action.remote!.etag);
  }

  private async move(action: SyncAction, base: string): Promise<FileSyncState> {
    const source = action.source!;
    const old = await this.content.readRemote(source.remote!, source.remoteHash);
    await this.backup(source.path, old.plain, 'remote');
    await this.content.assertLocal(source.path);
    await this.content.assertLocal(action.path, action.localHash);
    this.content.assertCurrent();
    const destination = SyncPathUtils.joinPaths(base, action.path);
    if (!await this.provider.moveFile!(source.remote!.path, destination, source.remote!.etag!)) {
      const result = await this.upload(action, base);
      await this.deleteRemote({ ...source, kind: 'deleteRemote', backup: true });
      return result;
    }
    const metadata = await this.provider.getFileMetadata(destination);
    const moved = await this.content.readRemote(metadata, source.remoteHash);
    try {
      await this.provider.getFileMetadata(source.remote!.path);
      throw new Error('移动后旧路径仍存在，请重新预检');
    } catch (error) { if (error.code !== 'NOT_FOUND' && error.status !== 404) throw error; }
    return { localHash: action.localHash!, remoteHash: moved.remoteHash, remoteRevision: metadata.etag };
  }

  private async moveLocal(action: SyncAction, base: string): Promise<FileSyncState> {
    const source = action.source!;
    const current = await this.content.readRemote(action.remote!, action.remoteHash);
    const old = await this.content.readLocal(source.path, source.localHash);
    await this.backup(source.path, old, 'local');
    await this.ensureFolder(action.path.split('/').slice(0, -1).join('/'));
    await this.assertRemoteAbsent(SyncPathUtils.joinPaths(base, source.path));
    if ((await this.provider.getFileMetadata(action.remote!.path)).etag !== action.remote!.etag) throw new Error('移动目标版本已变化');
    await this.content.assertLocal(source.path, source.localHash);
    this.content.assertCurrent();
    await writeVerifiedFile(this.plugin.app.vault.adapter, action.path, current.plain, current.plainHash, undefined,
      this.content.assertCurrent, async () => {});
    await this.assertRemoteAbsent(SyncPathUtils.joinPaths(base, source.path));
    if (action.remote!.etag && (await this.provider.getFileMetadata(action.remote!.path)).etag !== action.remote!.etag) throw new Error('移动目标版本已变化');
    await this.content.assertLocal(action.path, current.plainHash);
    await this.content.assertLocal(source.path, source.localHash);
    this.content.assertCurrent();
    await this.plugin.app.vault.adapter.trashLocal(source.path);
    this.plugin.localHashes?.invalidate(source.path, false);
    this.plugin.localHashes?.invalidate(action.path, false);
    return { localHash: current.plainHash, remoteHash: current.remoteHash, remoteRevision: action.remote!.etag };
  }

  private async assertRemoteAbsent(path: string) {
    try { await this.provider.getFileMetadata(path); throw new Error('远程文件已重新出现'); }
    catch (error) { if (error.code !== 'NOT_FOUND' && error.status !== 404) throw error; }
  }

  private async deleteLocal(action: SyncAction, base: string) {
    await this.content.assertLocal(action.path, action.localHash);
    await this.assertRemoteAbsent(SyncPathUtils.joinPaths(base, action.path));
    await this.provider.confirmRemoteDeletion?.(action.previousRevision);
    await this.content.assertLocal(action.path, action.localHash);
    this.content.assertCurrent();
    await this.plugin.app.vault.adapter.trashLocal(action.path);
    this.plugin.localHashes?.invalidate(action.path, false);
  }

  private async ensureFolder(path: string) {
    const adapter = this.plugin.app.vault.adapter;
    let current = '';
    for (const part of path.split('/').filter(Boolean)) {
      this.content.assertCurrent();
      current = current ? current + '/' + part : part;
      if (!await adapter.exists(current)) {
        this.content.assertCurrent();
        await adapter.mkdir(current);
      }
    }
  }

  private async backup(path: string, content: ArrayBuffer, side: 'local' | 'remote') {
    this.content.assertCurrent();
    const backup = await new ConflictStore(this.plugin).backup(path, content, side, this.content.assertCurrent);
    this.plugin.notificationManager.show('sync-conflict', '冲突版本已保存在 ' + backup, 6000);
  }
}
