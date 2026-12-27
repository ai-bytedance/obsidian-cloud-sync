import { CloudDriveProvider, DriveItem, shouldDiscardUploadSession } from './cloud-drive-provider';
import { incrementalSnapshot, RemoteSnapshot } from '@providers/common/remote-snapshot';

interface GraphItem {
  id: string;
  name: string;
  size: number;
  lastModifiedDateTime: string;
  eTag?: string;
  folder?: object;
  file?: object;
  remoteItem?: object;
  package?: object;
}

export class OneDriveProvider extends CloudDriveProvider {
  protected readonly origin = 'https://graph.microsoft.com';
  protected nameKey(name: string) { return name.normalize('NFC').toLowerCase(); }
  getName() { return 'OneDrive'; }
  protected async getRoot() {
    const drive = await this.json<{id: string}>('/v1.0/me/drive?$select=id');
    const root = await this.json<GraphItem>('/v1.0/me/drive/root?$select=id');
    return { id: root.id, identity: drive.id };
  }
  private itemUrl(id: string) { return '/v1.0/me/drive/items/' + encodeURIComponent(id); }
  async listSnapshot(path: string, previous?: RemoteSnapshot): Promise<RemoteSnapshot> {
    const read = async (start: string) => {
      let next = start;
      let changed = false;
      const seen = new Set<string>();
      while (next && !seen.has(next)) {
        seen.add(next);
        const page = await this.json<{value: unknown[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string}>(next);
        if (!Array.isArray(page.value)) throw new Error('OneDrive 变更列表不完整');
        changed ||= page.value.length > 0;
        if (page['@odata.nextLink']) next = page['@odata.nextLink'];
        else if (page['@odata.deltaLink']) return { cursor: page['@odata.deltaLink'], changed };
        else break;
      }
      throw new Error('OneDrive 变更游标不完整');
    };
    return incrementalSnapshot({
      currentCursor: async () => (await read('/v1.0/me/drive/root/delta?token=latest')).cursor,
      changesSince: read
    }, () => this.listFiles(path), previous);
  }
  protected async children(id: string): Promise<DriveItem[]> {
    const items: DriveItem[] = [];
    let next = this.itemUrl(id) + '/children?$select=id,name,size,lastModifiedDateTime,eTag,folder,file,remoteItem,package';
    const seen = new Set<string>();
    while (next) {
      if (seen.has(next)) throw new Error('OneDrive 分页循环');
      seen.add(next);
      const page = await this.json<{value: GraphItem[]; '@odata.nextLink'?: string}>(next);
      if (!Array.isArray(page.value)) throw new Error('OneDrive 列表不完整');
      for (const item of page.value) {
        const unsupported = !!(item.remoteItem || item.package || (!item.file && !item.folder));
        items.push({ id: item.id, name: item.name, size: item.size, folder: !!item.folder, modified: item.lastModifiedDateTime, revision: item.eTag, unsupported });
      }
      next = page['@odata.nextLink'] || '';
    }
    return items;
  }
  protected async makeFolder(parent: string, name: string) {
    await this.json(this.itemUrl(parent) + '/children', 'POST', { name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' });
  }
  protected async readItem(item: DriveItem) {
    const response = await this.json<{'@microsoft.graph.downloadUrl'?: string}>(this.itemUrl(item.id));
    const url = response['@microsoft.graph.downloadUrl'];
    if (!url || new URL(url).protocol !== 'https:') throw new Error('OneDrive 下载地址无效');
    const result = await this.requestExternal({ url, throw: false });
    return result.arrayBuffer;
  }
  protected async putItem(parent: string, name: string, data: ArrayBuffer, existing?: DriveItem) {
    if (data.byteLength > 250_000_000) throw new Error('OneDrive 文件超过 250 MB 上传限制');
    if (existing && !existing.revision) throw new Error('OneDrive 文件缺少版本信息');
    if (data.byteLength > 10 * 1024 * 1024) {
      await this.uploadSession(parent, name, data, existing);
      return;
    }
    const url = existing ? this.itemUrl(existing.id) + '/content' :
      this.itemUrl(parent) + ':/' + encodeURIComponent(name) + ':/content?@microsoft.graph.conflictBehavior=fail';
    await this.request(url, { method: 'PUT', body: data, headers: {
      'Content-Type': 'application/octet-stream',
      ...(existing?.revision ? { 'If-Match': existing.revision } : { 'If-None-Match': '*' })
    } });
  }

  private async uploadSession(parent: string, name: string, data: ArrayBuffer, existing?: DriveItem) {
    const target = await this.uploadTarget(parent, name, data, existing);
    const cached = target && this.uploadSessions.get(target.key, target.hash);
    await this.uploadSessions.flush();
    if (cached) {
      try {
        await this.transferSession(cached, data, true, target);
        this.uploadSessions.remove(target.key);
        await this.uploadSessions.flush();
        return;
      } catch (error) {
        if (shouldDiscardUploadSession(error)) this.uploadSessions.remove(target.key);
        await this.uploadSessions.flush();
        throw error;
      }
    }
    const path = existing ? this.itemUrl(existing.id) + '/createUploadSession' :
      this.itemUrl(parent) + ':/' + encodeURIComponent(name) + ':/createUploadSession';
    const session = await this.request(path, {
      method: 'POST', body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': existing ? 'replace' : 'fail', name } }),
      headers: { 'Content-Type': 'application/json', ...(existing?.revision ? { 'If-Match': existing.revision } : {}) }
    });
    const url = new URL(session.json.uploadUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('OneDrive 上传会话地址无效');
    if (target) this.uploadSessions.set(target.key, target.hash, url.href, Date.parse(session.json.expirationDateTime));
    await this.uploadSessions.flush();
    try {
      await this.transferSession(url.href, data, false, target);
      if (target) this.uploadSessions.remove(target.key);
      await this.uploadSessions.flush();
    } catch (error) {
      if (target && shouldDiscardUploadSession(error)) this.uploadSessions.remove(target.key);
      await this.uploadSessions.flush();
      throw error;
    }
  }

  private async transferSession(url: string, data: ArrayBuffer, resume: boolean, target?: { key: string; hash: string }) {
    const total = data.byteLength;
    const chunk = 32 * 320 * 1024;
    let offset = 0, recoveries = 0;
    const position = (result: { json: any }, min: number, max: number) => {
      const ranges = result.json?.nextExpectedRanges;
      const match = Array.isArray(ranges) && ranges.length === 1 && /^(\d+)-$/.exec(String(ranges[0]));
      const next = match ? Number(match[1]) : NaN;
      if (!Number.isSafeInteger(next) || next < min || next > max || next >= total || next % (320 * 1024) !== 0) {
        throw new Error('OneDrive 上传会话位置无效');
      }
      const expires = Date.parse(result.json.expirationDateTime);
      if (target && Number.isFinite(expires)) this.uploadSessions.set(target.key, target.hash, url, expires);
      return next;
    };
    const query = () => this.requestExternal({ url, method: 'GET' });
    if (resume) { offset = position(await query(), 0, total); await this.uploadSessions.flush(); }
    this.reportUpload(offset, total);
    while (offset < total) {
      const end = Math.min(offset + chunk, total);
      let result;
      try {
        result = await this.requestExternal({
          url, method: 'PUT', body: data.slice(offset, end),
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Range': 'bytes ' + offset + '-' + (end - 1) + '/' + total }
        });
      } catch (error) {
        if (++recoveries > 3 || !['NETWORK_ERROR', 'SERVER_ERROR', 'RANGE_NOT_SATISFIABLE'].includes(error.code)) throw error;
        const next = position(await query(), offset, end);
        await this.uploadSessions.flush();
        offset = next;
        this.reportUpload(offset, total);
        continue;
      }
      if (result.status === 200 || result.status === 201) {
        if (end !== total) throw new Error('OneDrive 提前结束上传会话');
        this.reportUpload(total, total);
        return;
      }
      if (result.status !== 202 || position(result, end, end) !== end) throw new Error('OneDrive 上传会话位置无效');
      await this.uploadSessions.flush();
      offset = end;
      this.reportUpload(offset, total);
    }
    throw new Error('OneDrive 上传未确认完成');
  }
  protected async removeItem(item: DriveItem) {
    if (!item.revision) throw new Error('OneDrive 文件缺少版本信息');
    await this.request(this.itemUrl(item.id), { method: 'DELETE', headers: { 'If-Match': item.revision } });
  }

  protected async moveItem(item: DriveItem, oldParent: string, newParent: string, name: string) {
    if (!item.revision) throw new Error('OneDrive 移动缺少版本信息');
    const current = await this.json<GraphItem & { parentReference?: { id: string } }>(this.itemUrl(item.id) + '?$select=id,name,eTag,parentReference,file');
    if (current.id !== item.id || current.name !== item.name || current.eTag !== item.revision || current.parentReference?.id !== oldParent || !current.file) {
      throw new Error('OneDrive 移动源已变化');
    }
    const result = await this.request(this.itemUrl(item.id), {
      method: 'PATCH', headers: { 'If-Match': item.revision, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, parentReference: { id: newParent }, '@microsoft.graph.conflictBehavior': 'fail' })
    });
    if (result.json?.id !== item.id || result.json?.name !== name || result.json?.parentReference?.id !== newParent) throw new Error('OneDrive 移动结果无效');
    return true;
  }
}
