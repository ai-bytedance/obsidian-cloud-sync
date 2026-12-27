import { CloudDriveProvider, DriveItem, shouldDiscardUploadSession } from './cloud-drive-provider';
import { incrementalSnapshot, RemoteSnapshot } from '@providers/common/remote-snapshot';

interface GoogleItem {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  version?: string;
}

const FOLDER = 'application/vnd.google-apps.folder';
const FIELDS = 'id,name,mimeType,size,modifiedTime,version';

export class GoogleDriveProvider extends CloudDriveProvider {
  protected readonly origin = 'https://www.googleapis.com';
  getName() { return 'Google Drive'; }

  protected async getRoot() {
    const root = await this.json<GoogleItem>('/drive/v3/files/root?fields=id');
    return { id: root.id, identity: root.id };
  }

  async listSnapshot(path: string, previous?: RemoteSnapshot): Promise<RemoteSnapshot> {
    return incrementalSnapshot({
      currentCursor: async () => {
        const response = await this.json<{startPageToken: string}>('/drive/v3/changes/startPageToken');
        if (!response.startPageToken) throw new Error('Google Drive 变更游标无效');
        return response.startPageToken;
      },
      changesSince: async cursor => {
        let token = cursor;
        const seen = new Set<string>();
        let changed = false;
        while (token && !seen.has(token)) {
          seen.add(token);
          const query = new URLSearchParams({ pageToken: token, fields: 'nextPageToken,newStartPageToken,changes(fileId,removed)', pageSize: '1000', includeRemoved: 'true' });
          const page = await this.json<{nextPageToken?: string; newStartPageToken?: string; changes: unknown[]}>('/drive/v3/changes?' + query);
          if (!Array.isArray(page.changes)) throw new Error('Google Drive 变更列表不完整');
          changed ||= page.changes.length > 0;
          if (page.nextPageToken) token = page.nextPageToken;
          else if (page.newStartPageToken) return { cursor: page.newStartPageToken, changed };
          else break;
        }
        throw new Error('Google Drive 变更游标不完整');
      }
    }, () => this.listFiles(path), previous);
  }

  protected async children(id: string): Promise<DriveItem[]> {
    const items: DriveItem[] = [];
    let pageToken = '';
    const seen = new Set<string>();
    do {
      const q = "'" + id.replace(/['\\]/g, '\\$&') + "' in parents and trashed = false";
      const query = new URLSearchParams({ q, fields: 'nextPageToken,incompleteSearch,files(' + FIELDS + ')', pageSize: '1000', spaces: 'drive' });
      if (pageToken) query.set('pageToken', pageToken);
      const page = await this.json<{files: GoogleItem[]; nextPageToken?: string; incompleteSearch?: boolean}>('/drive/v3/files?' + query);
      if (page.incompleteSearch || !Array.isArray(page.files)) throw new Error('Google Drive 列表不完整');
      for (const item of page.files) {
        const unsupported = item.mimeType !== FOLDER && item.mimeType.startsWith('application/vnd.google-apps.');
        const size = Number(item.size || 0);
        if (!Number.isSafeInteger(size) || size < 0) throw new Error('文件大小无效');
        items.push({ id: item.id, name: item.name, folder: item.mimeType === FOLDER, size, modified: item.modifiedTime || '', revision: item.version ? item.id + ':' + item.version : undefined, unsupported });
      }
      pageToken = page.nextPageToken || '';
      if (pageToken && seen.has(pageToken)) throw new Error('Google Drive 分页循环');
      seen.add(pageToken);
    } while (pageToken);
    return items;
  }

  protected async makeFolder(parent: string, name: string) {
    await this.json('/drive/v3/files', 'POST', { name, mimeType: FOLDER, parents: [parent] });
  }
  protected async readItem(item: DriveItem) {
    return (await this.request('/drive/v3/files/' + encodeURIComponent(item.id) + '?alt=media')).arrayBuffer;
  }
  protected async putItem(parent: string, name: string, data: ArrayBuffer, existing?: DriveItem) {
    if (data.byteLength > 100 * 1024 * 1024) throw new Error('Google Drive 文件超过本插件 100 MiB 上传限制');
    const id = existing ? '/' + encodeURIComponent(existing.id) : '';
    const endpoint = '/upload/drive/v3/files' + id;
    let conditional: Record<string, string> = {};
    if (existing) {
      const response = await this.request('/drive/v3/files/' + encodeURIComponent(existing.id) + '?fields=id,name,version,trashed,parents');
      const item = response.json;
      if (item.id !== existing.id || item.name !== name || item.trashed ||
          existing.id + ':' + item.version !== existing.revision || !Array.isArray(item.parents) || !item.parents.includes(parent)) {
        throw new Error('Google Drive 文件在写入前发生变化');
      }
      const etag = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'etag')?.[1];
      if (etag && /^"[^"]+"$/.test(etag)) conditional = { 'If-Match': etag };
    }
    if (data.byteLength > 5 * 1024 * 1024) {
      const target = await this.uploadTarget(parent, name, data, existing);
      const cached = target && this.uploadSessions.get(target.key, target.hash);
      await this.uploadSessions.flush();
      if (cached) {
        try {
          await this.uploadSession(cached, data, true);
          this.uploadSessions.remove(target.key);
          await this.uploadSessions.flush();
          return;
        } catch (error) {
          if (shouldDiscardUploadSession(error)) this.uploadSessions.remove(target.key);
          await this.uploadSessions.flush();
          throw error;
        }
      }
      const session = await this.request(endpoint + '?uploadType=resumable', {
        method: existing ? 'PATCH' : 'POST',
        body: JSON.stringify(existing ? {} : { name, parents: [parent] }),
        headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': 'application/octet-stream', 'X-Upload-Content-Length': String(data.byteLength), ...conditional }
      });
      const location = Object.entries(session.headers).find(([key]) => key.toLowerCase() === 'location')?.[1];
      if (!location) throw new Error('Google Drive 未返回上传会话地址');
      const url = new URL(location);
      if (url.origin !== this.origin || url.username || url.password || !url.pathname.startsWith('/upload/')) throw new Error('Google Drive 上传会话地址无效');
      if (target) this.uploadSessions.set(target.key, target.hash, url.href, Date.now() + 6 * 86400000);
      await this.uploadSessions.flush();
      try {
        await this.uploadSession(url.href, data);
        if (target) this.uploadSessions.remove(target.key);
        await this.uploadSessions.flush();
      } catch (error) {
        if (target && shouldDiscardUploadSession(error)) this.uploadSessions.remove(target.key);
        await this.uploadSessions.flush();
        throw error;
      }
    } else if (existing) {
      await this.request(endpoint + '?uploadType=media', { method: 'PATCH', body: data, headers: { 'Content-Type': 'application/octet-stream', ...conditional } });
    } else {
      const boundary = 'cloudsync_' + crypto.randomUUID();
      const encoder = new TextEncoder();
      const prefix = encoder.encode('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
        JSON.stringify({ name, parents: [parent] }) + '\r\n--' + boundary + '\r\nContent-Type: application/octet-stream\r\n\r\n');
      const suffix = encoder.encode('\r\n--' + boundary + '--\r\n');
      const body = new Uint8Array(prefix.length + data.byteLength + suffix.length);
      body.set(prefix); body.set(new Uint8Array(data), prefix.length); body.set(suffix, prefix.length + data.byteLength);
      await this.request(endpoint + '?uploadType=multipart', { method: 'POST', body: body.buffer, headers: { 'Content-Type': 'multipart/related; boundary=' + boundary } });
    }
  }

  private async uploadSession(location: string, data: ArrayBuffer, resume = false) {
    let offset = 0;
    let recoveries = 0;
    const total = data.byteLength;
    const chunk = 8 * 1024 * 1024;
    const status = () => this.request(location, {
      method: 'PUT', body: new ArrayBuffer(0), headers: { 'Content-Range': 'bytes */' + total }
    }, [308]);
    const position = (response: Awaited<ReturnType<typeof status>>, min: number, max: number) => {
      const range = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'range')?.[1];
      const match = range?.match(/^bytes=0-(\d+)$/);
      const next = match ? Number(match[1]) + 1 : 0;
      if (!Number.isSafeInteger(next) || next < min || next > max || next >= total || (range && !match) || next % (256 * 1024) !== 0) {
        throw new Error('Google Drive 上传位置无效');
      }
      return next;
    };
    if (resume) {
      const response = await status();
      if (response.status !== 308) { this.reportUpload(total, total); return; }
      offset = position(response, 0, total);
    }
    this.reportUpload(offset, total);
    while (offset < total) {
      const end = Math.min(offset + chunk, total);
      let response;
      try {
        response = await this.request(location, {
          method: 'PUT', body: data.slice(offset, end),
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Range': 'bytes ' + offset + '-' + (end - 1) + '/' + total }
        }, [308]);
      } catch (error) {
        if (++recoveries > 3 || !['NETWORK_ERROR', 'SERVER_ERROR'].includes(error.code)) throw error;
        response = await status();
      }
      if (response.status !== 308) {
        if (end !== total) throw new Error('Google Drive 提前结束上传会话');
        this.reportUpload(total, total);
        return;
      }
      const next = position(response, offset, end);
      if (next === offset && ++recoveries > 3) throw new Error('Google Drive 上传会话没有进展');
      offset = next;
      this.reportUpload(offset, total);
    }
    throw new Error('Google Drive 上传未确认完成');
  }
  protected async removeItem(item: DriveItem) {
    const url = '/drive/v3/files/' + encodeURIComponent(item.id);
    const metadata = await this.request(url + '?fields=id,version,trashed,mimeType,name');
    const current = metadata.json;
    if (current.id !== item.id || current.trashed || current.mimeType === FOLDER ||
        current.name !== item.name || item.id + ':' + current.version !== item.revision) {
      throw new Error('Google Drive 删除目标已变化');
    }
    const etag = Object.entries(metadata.headers).find(([key]) => key.toLowerCase() === 'etag')?.[1];
    // Drive v3 does not guarantee an atomic version comparison; trash is recoverable.
    const result = await this.request(url + '?fields=id,trashed', {
      method: 'PATCH', body: JSON.stringify({ trashed: true }),
      headers: { 'Content-Type': 'application/json', ...(etag && /^"[^"]+"$/.test(etag) ? { 'If-Match': etag } : {}) }
    });
    if (result.json?.id !== item.id || result.json?.trashed !== true) throw new Error('Google Drive 回收站操作未确认');
  }

  protected async moveItem(item: DriveItem, oldParent: string, newParent: string, name: string) {
    const endpoint = '/drive/v3/files/' + encodeURIComponent(item.id);
    const metadata = await this.request(endpoint + '?fields=id,name,version,trashed,parents');
    const value = metadata.json;
    if (value.id !== item.id || value.name !== item.name || value.trashed || item.id + ':' + value.version !== item.revision ||
        !Array.isArray(value.parents) || value.parents.length !== 1 || value.parents[0] !== oldParent) throw new Error('Google Drive 移动源已变化');
    const etag = Object.entries(metadata.headers).find(([key]) => key.toLowerCase() === 'etag')?.[1];
    // Without a strong conditional validator, use the existing verified copy/delete flow.
    if (!etag || !/^"[^"\x00-\x20\x7f]*"$/.test(etag)) return false;
    const query = new URLSearchParams({ fields: 'id,name,parents' });
    if (oldParent !== newParent) { query.set('addParents', newParent); query.set('removeParents', oldParent); }
    const result = await this.request(endpoint + '?' + query, { method: 'PATCH', body: JSON.stringify({ name }), headers: { 'If-Match': etag, 'Content-Type': 'application/json' } });
    if (result.json?.id !== item.id || result.json?.name !== name || result.json?.parents?.[0] !== newParent) throw new Error('Google Drive 移动结果无效');
    return true;
  }

  async confirmRemoteDeletion(previousRevision?: string) {
    const id = previousRevision?.split(':')[0];
    if (!id) throw new Error('Google Drive 缺少可确认的删除记录');
    const file = await this.json<{id: string; trashed: boolean}>('/drive/v3/files/' + encodeURIComponent(id) + '?fields=id,trashed');
    if (file.id !== id || file.trashed !== true) throw new Error('Google Drive 文件未确认进入回收站');
  }

  sameRemoteItem(previousRevision: string, currentRevision: string) {
    return previousRevision.split(':')[0] === currentRevision.split(':')[0];
  }
}
