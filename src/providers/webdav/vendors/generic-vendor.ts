import { ConnectionStatus, FileInfo } from '@providers/common/storage-provider';
import { RequestUrlParam } from 'obsidian';
import { HttpRequest } from '@providers/common/http-request';
import { WebDAVBase } from '@providers/webdav/webdav-base';
import { formatPath, parseFileInfoFromResponse } from '@providers/webdav/webdav-parsers';
import { SyncPathUtils } from '@src/utils/sync-path-utils';

const PROPFIND = '<?xml version="1.0" encoding="utf-8"?>' +
  '<D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getlastmodified/>' +
  '<D:getcontentlength/><D:getetag/></D:prop></D:propfind>';

export class GenericWebDAVVendor extends WebDAVBase {
  private readonly http = new HttpRequest('WebDAV');
  setRequestGuard(guard: () => void) { this.http.setGuard(guard); }
  protected async beforeRequest() {}
  protected async request(params: RequestUrlParam) { return this.http.send(params, () => this.beforeRequest()); }

  protected getAuthHeader() {
    const bytes = new TextEncoder().encode(this.config.username.trim() + ':' + this.config.password);
    return 'Basic ' + btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''));
  }

  protected getHeaders(): Record<string, string> {
    return { Authorization: this.getAuthHeader(), Accept: '*/*' };
  }

  private resourceUrl(path: string) {
    const base = new URL(this.config.serverUrl.trim());
    if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
      throw new Error('WebDAV 服务器 URL 无效');
    }
    const relative = SyncPathUtils.normalizeRelativePath(path).split('/').map(encodeURIComponent).join('/');
    return base.href.replace(/\/+$/, '') + '/' + relative;
  }

  private async send(path: string, method: string, headers: Record<string, string> = {}, body?: string | ArrayBuffer) {
    return this.request({
      url: this.resourceUrl(path), method, headers: { ...this.getHeaders(), ...headers }, body, throw: false
    });
  }

  private async properties(path: string, depth: '0' | '1') {
    const response = await this.send(path, 'PROPFIND', { Depth: depth, 'Content-Type': 'application/xml' }, PROPFIND);
    return parseFileInfoFromResponse(response.text, this.resourceUrl(path), formatPath(path));
  }

  async connect() {
    this.status = ConnectionStatus.CONNECTING;
    try {
      if (!this.config.username.trim() || !this.config.password) throw new Error('WebDAV 用户名和密码不能为空');
      const entries = await this.properties('', '0');
      if (entries.length !== 1 || !entries[0].isFolder || formatPath(entries[0].path) !== '/') throw new Error('WebDAV 根目录不可用');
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
  private async ensureConnected() {
    if (this.status !== ConnectionStatus.CONNECTED) await this.connect();
  }

  async listFiles(path = '', recursive = true): Promise<FileInfo[]> {
    await this.ensureConnected();
    if (recursive) return this.listFilesManualRecursive(formatPath(path));
    const entries = await this.properties(path, '1');
    const base = formatPath(path);
    const self = entries.filter(file => formatPath(file.path) === base);
    if (self.length !== 1 || !self[0].isFolder) throw new Error('WebDAV 响应缺少当前目录');
    const prefix = base === '/' ? '/' : base + '/';
    const children = entries.filter(file => formatPath(file.path) !== base);
    if (children.some(file => !file.path.startsWith(prefix) || formatPath(file.path).slice(prefix.length).includes('/'))) {
      throw new Error('WebDAV 返回无效的子目录清单');
    }
    return children;
  }

  private async listFilesManualRecursive(path: string): Promise<FileInfo[]> {
    const entries: FileInfo[] = [];
    const visited = new Set<string>();
    const walk = async (dir: string, depth: number) => {
      if (depth > 50 || visited.has(formatPath(dir))) throw new Error('WebDAV 目录扫描超出限制');
      visited.add(formatPath(dir));
      for (const file of await this.listFiles(dir, false)) {
        entries.push(file);
        if (file.isFolder) await walk(file.path, depth + 1);
      }
    };
    await walk(path, 0);
    return entries;
  }

  async downloadFileContent(path: string) {
    await this.ensureConnected();
    return (await this.send(path, 'GET')).arrayBuffer;
  }

  async uploadFile(path: string, content: string | ArrayBuffer, expectedRevision?: string | null) {
    this.assertWritable(expectedRevision);
    await this.ensureConnected();
    await this.ensureDirectoryExists(SyncPathUtils.normalizeRelativePath(path).split('/').slice(0, -1).join('/'));
    const headers: Record<string, string> = { 'Content-Type': typeof content === 'string' ? 'text/plain; charset=UTF-8' : 'application/octet-stream' };
    if (expectedRevision === null) headers['If-None-Match'] = '*';
    else headers['If-Match'] = expectedRevision!;
    await this.send(path, 'PUT', headers, content);
  }

  async deleteFile(path: string, expectedRevision?: string) {
    if (expectedRevision == null) throw new Error('WebDAV 文件缺少强 ETag，不能安全删除');
    this.assertWritable(expectedRevision);
    await this.ensureConnected();
    await this.send(path, 'DELETE', { 'If-Match': expectedRevision });
  }

  async moveFile(source: string, destination: string, expectedRevision: string) {
    this.assertWritable(expectedRevision);
    await this.ensureConnected();
    if (!SyncPathUtils.normalizeRelativePath(source) || !SyncPathUtils.normalizeRelativePath(destination) ||
        this.resourceUrl(source) === this.resourceUrl(destination)) throw new Error('WebDAV 移动路径无效');
    try {
      const result = await this.send(source, 'MOVE', { Destination: this.resourceUrl(destination), Overwrite: 'F', 'If-Match': expectedRevision });
      if (result.status !== 201 && result.status !== 204) throw new Error('WebDAV 移动未确认完成');
      return true;
    } catch (error) {
      if (error.code === 'METHOD_NOT_ALLOWED') return false;
      throw error;
    }
  }

  assertWritable(expectedRevision: string | null | undefined) {
    if (expectedRevision !== null && (!expectedRevision || !/^"[^"\x00-\x20\x7f]*"$/.test(expectedRevision))) {
      throw new Error('WebDAV 文件缺少强 ETag，不能安全覆盖或删除');
    }
  }

  async ensureDirectoryExists(path: string) {
    let current = '';
    for (const part of SyncPathUtils.normalizeRelativePath(path).split('/').filter(Boolean)) {
      current = SyncPathUtils.joinPaths(current, part);
      if (!await this.folderExists(current)) await this.createFolder(current);
    }
  }

  async createFolder(path: string) {
    await this.ensureConnected();
    if (!SyncPathUtils.normalizeRelativePath(path)) return;
    try {
      await this.send(path, 'MKCOL');
    } catch (error) {
      if (!['METHOD_NOT_ALLOWED', 'CONFLICT'].includes(error.code) || !await this.folderExists(path)) throw error;
    }
  }

  async folderExists(path: string) {
    try { return (await this.getFileMetadata(path)).isFolder; }
    catch (error) { if (error.code === 'NOT_FOUND') return false; throw error; }
  }

  async getFileMetadata(path: string) {
    await this.ensureConnected();
    const entries = await this.properties(path, '0');
    if (entries.length !== 1 || formatPath(entries[0].path) !== formatPath(path)) throw new Error('WebDAV 元数据响应不完整');
    return entries[0];
  }
}
