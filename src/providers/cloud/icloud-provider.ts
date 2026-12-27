import { App, FileSystemAdapter, Platform } from 'obsidian';
import { iCloudSettings } from '@models/plugin-settings';
import { ConnectionStatus, FileInfo, StorageProvider, StorageProviderError } from '@providers/common/storage-provider';
import { SyncPathUtils } from '@src/utils/sync-path-utils';
import { contentHash } from '@src/core/sync-history';
import type * as FS from 'fs/promises';
import type * as Path from 'path';

export class ICloudProvider implements StorageProvider {
  readonly supportsLocalDeletion = false;
  private status = ConnectionStatus.DISCONNECTED;
  private root = '';
  private fs!: typeof FS;
  private paths!: typeof Path;
  private guard = () => {};

  constructor(private config: iCloudSettings, private app: App) {}
  getName() { return 'iCloud Drive'; }
  getStatus() { return this.status; }
  getSyncIdentity() { return this.root; }
  setRequestGuard(guard: () => void) { this.guard = guard; }

  async connect(): Promise<boolean> {
    if (!Platform.isDesktopApp || !(this.app.vault.adapter instanceof FileSystemAdapter)) {
      throw new Error('iCloud 目录同步仅支持桌面版 Obsidian');
    }
    this.status = ConnectionStatus.CONNECTING;
    try {
      this.fs = require('fs/promises');
      this.paths = require('path');
      if (!this.paths.isAbsolute(this.config.directory)) throw new Error('请填写 iCloud Drive 的绝对目录');
      const syncPath = SyncPathUtils.normalizeRelativePath(this.config.syncPath.trim());
      if (syncPath.split('/').includes('.cloud-sync-trash')) throw new Error('同步路径不能使用恢复目录');
      this.root = await this.fs.realpath(this.config.directory);
      const vault = await this.fs.realpath(this.app.vault.adapter.getBasePath());
      const overlap = (parent: string, child: string) => {
        const relative = this.paths.relative(parent.toLowerCase(), child.toLowerCase());
        return !relative || (!relative.startsWith('..' + this.paths.sep) && relative !== '..' && !this.paths.isAbsolute(relative));
      };
      if (overlap(vault, this.root) || overlap(this.root, vault)) throw new Error('iCloud 同步目录不能与当前 Vault 交叉');
      if (!(await this.fs.stat(this.root)).isDirectory()) throw new Error('iCloud 同步位置不是目录');
      this.status = ConnectionStatus.CONNECTED;
      return true;
    } catch (error) {
      this.status = ConnectionStatus.ERROR;
      throw error;
    }
  }
  async disconnect() { this.status = ConnectionStatus.DISCONNECTED; }
  async testConnection() {
    try { return await this.connect(); } finally { await this.disconnect(); }
  }

  private async resolve(path: string): Promise<string> {
    if (this.status !== ConnectionStatus.CONNECTED) await this.connect();
    let current = this.root;
    const rootStat = await this.fs.lstat(this.root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('iCloud 根目录已变化');
    for (const segment of SyncPathUtils.normalizeRelativePath(path).split('/').filter(Boolean)) {
      if (this.paths.sep === '\\' && (/[<>:"|?*]/.test(segment) || /[ .]$/.test(segment) ||
          /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(segment))) throw new Error('不支持的 Windows 文件路径');
      current = this.paths.join(current, segment);
      try {
        const stat = await this.fs.lstat(current);
        if (stat.isSymbolicLink()) throw new Error('iCloud 同步不支持符号链接');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return current;
  }

  private async info(path: string): Promise<FileInfo> {
    try {
      const stat = await this.fs.lstat(await this.resolve(path));
      if (!stat.isFile() && !stat.isDirectory()) throw new Error('不支持的文件类型');
      return { path, name: path.split('/').pop()!, isFolder: stat.isDirectory(), size: stat.isFile() ? stat.size : 0,
        modifiedTime: stat.mtime, etag: stat.isFile() ? await contentHash(await this.downloadFileContent(path)) : undefined };
    } catch (error) {
      if (error.code === 'ENOENT') throw new StorageProviderError('iCloud 文件不存在', 'NOT_FOUND');
      throw error;
    }
  }
  async listFiles(path: string): Promise<FileInfo[]> {
    const result: FileInfo[] = [];
    const walk = async (dir: string, depth: number) => {
      if (depth > 50) throw new Error('iCloud 目录深度超过限制');
      const entries = await this.fs.readdir(await this.resolve(dir), { withFileTypes: true });
      for (const entry of entries) {
        this.guard();
        // iCloud placeholders are not valid complete local files.
        if (entry.name.endsWith('.icloud')) throw new Error('请先在系统中下载 iCloud 文件: ' + entry.name);
        if (entry.name === '.cloud-sync-trash') continue;
        const child = SyncPathUtils.joinPaths(dir, entry.name);
        const info = await this.info(child);
        result.push(info);
        if (info.isFolder) await walk(child, depth + 1);
      }
    };
    if (this.status !== ConnectionStatus.CONNECTED) await this.connect();
    await walk(path, 0);
    return result;
  }
  async folderExists(path: string) {
    try { return (await this.info(path)).isFolder; } catch (error) {
      if (error.code === 'NOT_FOUND') return false;
      throw error;
    }
  }
  async createFolder(path: string) {
    const target = await this.resolve(path);
    this.guard();
    await this.fs.mkdir(target, { recursive: true });
  }
  async getFileMetadata(path: string) { return this.info(path); }
  async downloadFileContent(path: string): Promise<ArrayBuffer> {
    const target = await this.resolve(path);
    const value = await this.fs.readFile(target);
    return new Uint8Array(value).buffer;
  }
  async uploadFile(path: string, content: string | ArrayBuffer, expectedRevision?: string | null) {
    const target = await this.resolve(path);
    await this.createFolder(path.split('/').slice(0, -1).join('/'));
    let current: FileInfo | undefined;
    try { current = await this.info(path); } catch (error) { if (error.code !== 'NOT_FOUND') throw error; }
    if (current?.isFolder || (expectedRevision !== undefined && (current?.etag || null) !== expectedRevision)) throw new Error('iCloud 文件已变化');
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content);
    const temp = target + '.cloudsync-' + crypto.randomUUID() + '.tmp';
    this.guard();
    await this.fs.writeFile(temp, bytes, { flag: 'wx' });
    try {
      let latest: FileInfo | undefined;
      try { latest = await this.info(path); } catch (error) { if (error.code !== 'NOT_FOUND') throw error; }
      if ((latest?.etag || null) !== (current?.etag || null)) throw new Error('iCloud 文件已变化');
      this.guard();
      if (!current) await this.fs.link(temp, target);
      else await this.fs.rename(temp, target);
    } finally {
      await this.fs.unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
  async deleteFile(path: string, expectedRevision?: string) {
    const relative = SyncPathUtils.normalizeRelativePath(path);
    if (!relative || relative.split('/').includes('.cloud-sync-trash') || !expectedRevision) throw new Error('iCloud 删除路径或版本无效');
    const current = await this.info(relative);
    if (current.isFolder || current.etag !== expectedRevision) throw new Error('iCloud 删除目标已变化');
    const recoveryPath = '.cloud-sync-trash/' + crypto.randomUUID() + '/' + relative;
    const target = await this.resolve(relative);
    const recovery = await this.resolve(recoveryPath);
    await this.createFolder(recoveryPath.split('/').slice(0, -1).join('/'));
    const latest = await this.info(relative);
    if (latest.isFolder || latest.etag !== expectedRevision) throw new Error('iCloud 删除目标已变化');
    this.guard();
    await this.fs.rename(target, recovery);
    // If a writer raced with the rename, preserve the actual moved bytes.
    if (await contentHash(new Uint8Array(await this.fs.readFile(recovery)).buffer) !== expectedRevision) {
      try {
        await this.fs.link(recovery, target);
        await this.fs.unlink(recovery);
      } catch { /* Never replace a new file; the moved version stays recoverable. */ }
      throw new Error('iCloud 删除期间文件已变化，请检查恢复目录');
    }
  }

}
