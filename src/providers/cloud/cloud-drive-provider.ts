import { RequestUrlParam } from 'obsidian';
import { HttpRequest } from '@providers/common/http-request';
import { CloudDriveSettings } from '@models/plugin-settings';
import { ConnectionStatus, FileInfo, StorageProvider, StorageProviderError } from '@providers/common/storage-provider';
import { SyncPathUtils } from '@src/utils/sync-path-utils';
import { contentHash } from '@src/core/sync-history';
import { UploadSessionCache } from './upload-session-cache';

export interface DriveItem {
  id: string;
  name: string;
  folder: boolean;
  size: number;
  modified: string;
  revision?: string;
  unsupported?: boolean;
}

export const shouldDiscardUploadSession = (error: { code?: string }) =>
  !['NETWORK_ERROR', 'SERVER_ERROR', 'RATE_LIMIT', 'TIMEOUT', 'CANCELLED'].includes(error.code || '');

export abstract class CloudDriveProvider implements StorageProvider {
  private status = ConnectionStatus.DISCONNECTED;
  private rootId = '';
  private identity = '';
  private readonly http = new HttpRequest('云盘');
  private readonly scanItems = new Map<string, DriveItem>();
  protected reportUpload = (_sent: number, _total: number) => {};
  protected abstract readonly origin: string;

  constructor(protected config: CloudDriveSettings, protected readonly uploadSessions = new UploadSessionCache()) {}
  setRequestGuard(guard: () => void) { this.http.setGuard(guard); }
  setUploadProgress(report: (sent: number, total: number) => void) { this.reportUpload = report; }
  protected async requestExternal(params: RequestUrlParam) { return this.http.send(params); }

  abstract getName(): string;
  protected abstract getRoot(): Promise<{id: string; identity: string}>;
  protected abstract children(id: string): Promise<DriveItem[]>;
  protected abstract makeFolder(parent: string, name: string): Promise<void>;
  protected abstract readItem(item: DriveItem): Promise<ArrayBuffer>;
  protected abstract putItem(parent: string, name: string, data: ArrayBuffer, existing?: DriveItem): Promise<void>;
  protected abstract removeItem(item: DriveItem): Promise<void>;
  protected abstract moveItem(item: DriveItem, oldParent: string, newParent: string, name: string): Promise<boolean>;

  getStatus() { return this.status; }
  getSyncIdentity() {
    if (!this.identity) throw new Error('云盘尚未连接');
    return this.identity;
  }

  async connect(): Promise<boolean> {
    this.status = ConnectionStatus.CONNECTING;
    this.scanItems.clear();
    try {
      if (!SyncPathUtils.normalizeRelativePath(this.config.syncPath.trim())) throw new Error('请填写独立同步目录');
      const root = await this.getRoot();
      if (!root.id || !root.identity) throw new Error('云盘账户信息不完整');
      this.rootId = root.id;
      this.identity = root.identity;
      this.status = ConnectionStatus.CONNECTED;
      return true;
    } catch (error) {
      this.status = ConnectionStatus.ERROR;
      throw error;
    }
  }

  async disconnect() { this.status = ConnectionStatus.DISCONNECTED; this.scanItems.clear(); }
  async testConnection() {
    try {
      await this.connect();
      const target = await this.resolve(this.config.syncPath.trim());
      if (target && !target.folder) throw new Error('同步路径指向文件');
      if (target) await this.checkedChildren(target.id);
      return true;
    } finally { await this.disconnect(); }
  }

  protected async request(url: string, options: Partial<RequestUrlParam> = {}, acceptedStatuses: number[] = []) {
    if (!this.config.accessToken.trim()) throw new Error('访问令牌不能为空');
    const target = new URL(url, this.origin);
    if (target.origin !== this.origin) throw new Error('云盘 API 地址无效');
    return this.http.send({
      url: target.href,
      method: options.method || 'GET',
      body: options.body,
      headers: { Authorization: 'Bearer ' + this.config.accessToken.trim(), ...options.headers },
      throw: false
    }, undefined, acceptedStatuses);
  }

  protected async json<T>(url: string, method = 'GET', body?: object): Promise<T> {
    const response = await this.request(url, {
      method, body: body ? JSON.stringify(body) : undefined,
      headers: { 'Content-Type': 'application/json' }
    });
    return response.json as T;
  }

  private async checkedChildren(id: string): Promise<DriveItem[]> {
    const items = await this.children(id);
    for (const item of items) {
      if (!item.name || SyncPathUtils.normalizeRelativePath(item.name) !== item.name || item.name.includes('/')) throw new Error('云盘存在不支持的文件名');
    }
    return items;
  }

  private async resolve(path: string): Promise<DriveItem | undefined> {
    if (this.status !== ConnectionStatus.CONNECTED) await this.connect();
    let item: DriveItem = { id: this.rootId, name: '', folder: true, size: 0, modified: '' };
    for (const part of SyncPathUtils.normalizeRelativePath(path).split('/').filter(Boolean)) {
      if (!item.folder) throw new Error('同步路径指向文件');
      const matches = (await this.children(item.id)).filter(child => this.nameKey(child.name) === this.nameKey(part));
      if (matches.length > 1) throw new Error('云盘中存在同名文件: ' + part);
      const next = matches[0];
      if (!next) return undefined;
      if (next.name !== part) throw new Error('文件名大小写或 Unicode 规范冲突: ' + part);
      if (next.unsupported) throw new Error('同步路径包含不支持的云盘对象: ' + next.name);
      item = next;
    }
    return item;
  }
  protected nameKey(name: string): string { return name.normalize('NFC'); }

  protected async uploadTarget(parent: string, name: string, data: ArrayBuffer, existing?: DriveItem) {
    // Reusing a replacement session cannot guarantee the original version at
    // final commit. Only new files are eligible for cross-task resumption.
    if (existing || !this.identity) return undefined;
    return this.uploadSessions.identify(this.getName(), this.identity, parent, name, data);
  }

  private info(item: DriveItem, path: string): FileInfo {
    return { path, name: item.name, isFolder: item.folder, size: item.size, modifiedTime: new Date(item.modified), etag: item.revision };
  }

  async listFiles(path: string): Promise<FileInfo[]> {
    this.scanItems.clear();
    const base = SyncPathUtils.normalizeRelativePath(path);
    const root = await this.resolve(base);
    if (!root || !root.folder) throw new StorageProviderError('远程同步目录不存在', 'NOT_FOUND');
    const results: FileInfo[] = [];
    const visited = new Set<string>();
    const walk = async (id: string, prefix: string, depth: number) => {
      if (depth > 50 || visited.has(id)) throw new Error('云盘目录扫描超出限制');
      visited.add(id);
      const names = new Set<string>();
      for (const item of await this.checkedChildren(id)) {
        if (names.has(this.nameKey(item.name))) throw new Error('云盘中存在同名文件: ' + item.name);
        names.add(this.nameKey(item.name));
        if (item.unsupported) throw new Error('同步目录包含不支持的云盘对象: ' + item.name);
        if (!item.folder && (!Number.isSafeInteger(item.size) || item.size < 0 || !item.revision)) throw new Error('云盘文件元数据不完整: ' + item.name);
        const child = SyncPathUtils.joinPaths(prefix, item.name);
        this.scanItems.set(child, item);
        results.push(this.info(item, child));
        if (item.folder) await walk(item.id, child, depth + 1);
      }
    };
    await walk(root.id, base, 0);
    return results;
  }

  async folderExists(path: string) { return !!(await this.resolve(path))?.folder; }
  async createFolder(path: string) {
    await this.ensureDirectory(path);
  }

  private async ensureDirectory(path: string) {
    let current = '';
    if (this.status !== ConnectionStatus.CONNECTED) await this.connect();
    let parentId = this.rootId;
    for (const part of SyncPathUtils.normalizeRelativePath(path).split('/').filter(Boolean)) {
      current = SyncPathUtils.joinPaths(current, part);
      const find = async () => {
        const matches = (await this.checkedChildren(parentId)).filter(item => this.nameKey(item.name) === this.nameKey(part));
        if (matches.length > 1 || (matches[0] && (matches[0].name !== part || matches[0].unsupported))) throw new Error('云盘目录名称冲突: ' + current);
        return matches[0];
      };
      let existing = await find();
      if (existing && !existing.folder) throw new Error('文件与目录冲突');
      if (!existing) {
        await this.makeFolder(parentId, part);
        existing = await find();
        if (!existing?.folder) throw new Error('目录创建校验失败');
      }
      parentId = existing.id;
    }
    return parentId;
  }

  async getFileMetadata(path: string): Promise<FileInfo> {
    const item = await this.resolve(path);
    if (!item) throw new StorageProviderError('远程文件不存在', 'NOT_FOUND');
    return this.info(item, path);
  }

  async downloadFileContent(path: string): Promise<ArrayBuffer> {
    const item = this.scanItems.get(SyncPathUtils.normalizeRelativePath(path)) || await this.resolve(path);
    if (!item || item.folder) throw new StorageProviderError('远程文件不存在或类型错误', 'NOT_FOUND');
    const data = await this.readItem(item);
    if (data.byteLength !== item.size) throw new Error('文件内容不完整');
    const latest = await this.resolve(path);
    if (!latest || !item.revision || latest.id !== item.id || latest.revision !== item.revision) throw new Error('文件在下载期间发生变化');
    return data;
  }

  async uploadFile(path: string, content: string | ArrayBuffer, expectedRevision?: string | null) {
    const parts = SyncPathUtils.normalizeRelativePath(path).split('/');
    const name = parts.pop()!;
    if (!name) throw new Error('文件路径为空');
    const parentPath = parts.join('/');
    const parentId = await this.ensureDirectory(parentPath);
    const parent = await this.resolve(parentPath);
    if (!parent?.folder || parent.id !== parentId) throw new Error('上传父目录已变化');
    const matches = (await this.checkedChildren(parentId)).filter(item => this.nameKey(item.name) === this.nameKey(name));
    if (matches.length > 1 || (matches[0] && (matches[0].name !== name || matches[0].unsupported))) throw new Error('上传文件名冲突');
    const existing = matches[0];
    if (existing?.folder || (expectedRevision === null && existing) ||
        (typeof expectedRevision === 'string' && existing?.revision !== expectedRevision)) throw new Error('远程文件已变化');
    const data = typeof content === 'string' ? new TextEncoder().encode(content).buffer : content;
    if (existing || data.byteLength <= 5 * 1024 * 1024) this.uploadSessions.remove(this.uploadSessions.key(this.getName(), this.identity, parentId, name));
    await this.uploadSessions.flush();
    await this.putItem(parentId, name, data, existing);
    this.uploadSessions.remove(this.uploadSessions.key(this.getName(), this.identity, parentId, name));
    await this.uploadSessions.flush();
    this.scanItems.delete(SyncPathUtils.normalizeRelativePath(path));
    const uploaded = await this.resolve(path);
    if (!uploaded || uploaded.folder || !uploaded.revision || (await contentHash(await this.downloadFileContent(path))) !== await contentHash(data)) {
      throw new Error('云盘上传校验失败');
    }
    const latest = await this.resolve(path);
    if (!latest || latest.id !== uploaded.id || latest.revision !== uploaded.revision) throw new Error('云盘上传后版本发生变化');
    return uploaded.revision;
  }

  async deleteFile(path: string, expectedRevision?: string) {
    const item = await this.resolve(path);
    if (!item) return;
    if (item.folder || !expectedRevision || expectedRevision !== item.revision) throw new Error('远端删除目标已变化');
    await this.removeItem(item);
    this.scanItems.delete(SyncPathUtils.normalizeRelativePath(path));
  }

  async moveFile(source: string, destination: string, expectedRevision: string) {
    source = SyncPathUtils.normalizeRelativePath(source);
    destination = SyncPathUtils.normalizeRelativePath(destination);
    if (!source || !destination || source === destination) throw new Error('云盘移动路径无效');
    const from = await this.resolve(source);
    if (!from || from.folder || from.revision !== expectedRevision) throw new Error('云盘移动源已变化');
    if (await this.resolve(destination)) throw new Error('云盘移动目标已存在');
    const oldParent = await this.resolve(source.split('/').slice(0, -1).join('/'));
    const newParent = await this.resolve(destination.split('/').slice(0, -1).join('/'));
    if (!oldParent?.folder || !newParent?.folder) throw new Error('云盘移动目录不存在');
    if (!await this.moveItem(from, oldParent.id, newParent.id, destination.split('/').pop()!)) return false;
    this.scanItems.delete(source);
    this.scanItems.delete(destination);
    const moved = await this.resolve(destination);
    if (!moved || moved.id !== from.id || moved.folder || !moved.revision || await this.resolve(source)) throw new Error('云盘移动结果校验失败');
    return true;
  }
}
