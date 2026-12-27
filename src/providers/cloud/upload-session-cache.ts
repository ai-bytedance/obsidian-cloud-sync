import { contentHash } from '@src/core/sync-history';
import type { CredentialStore } from '@services/crypto/local-credentials';

interface Session { url: string; hash: string; expires: number }

// Session URLs grant upload access. Persist only in the protected device store.
export class UploadSessionCache {
  private entries = new Map<string, Session>();
  private loaded = false;
  private dirty = false;
  constructor(private credentials?: CredentialStore) {}

  async restore() {
    if (this.loaded || !this.credentials?.protected || this.credentials.locked) return;
    this.loaded = true;
    const data = await this.credentials.loadUploadSessions();
    if (this.credentials.locked || !this.loaded) return;
    if (!Array.isArray(data)) return;
    for (const entry of data.slice(0, 64)) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') continue;
      const [key, item] = entry;
      if (!item || !/^[a-f0-9]{64}$/.test(item.hash) || !Number.isFinite(item.expires) || item.expires <= Date.now()) continue;
      let target: unknown;
      try { target = JSON.parse(key); } catch { continue; }
      if (!Array.isArray(target) || target.length !== 4 || !target.every(value => typeof value === 'string' && value)) continue;
      if (!this.validUrl(target[0], item.url)) continue;
      if (!this.entries.has(key) && this.entries.size < 64) this.entries.set(key, item);
    }
  }

  async flush() {
    if (!this.dirty) return;
    this.dirty = false;
    if (!this.credentials?.protected || this.credentials.locked) return;
    try { await this.credentials.saveUploadSessions([...this.entries]); }
    catch { this.dirty = true; }
  }

  private validUrl(provider: string, value: unknown) {
    if (typeof value !== 'string') return false;
    try {
      const url = new URL(value);
      return !url.username && !url.password && !url.hash && url.protocol === 'https:' &&
        (provider === 'Google Drive' ? url.origin === 'https://www.googleapis.com' && url.pathname.startsWith('/upload/') : provider === 'OneDrive');
    } catch { return false; }
  }

  async identify(provider: string, account: string, parent: string, name: string, data: ArrayBuffer) {
    return { key: this.key(provider, account, parent, name), hash: await contentHash(data) };
  }

  key(provider: string, account: string, parent: string, name: string) { return JSON.stringify([provider, account, parent, name]); }

  get(key: string, hash: string) {
    const item = this.entries.get(key);
    if (!item || item.expires <= Date.now() || item.hash !== hash) {
      this.remove(key);
      return undefined;
    }
    return item.url;
  }

  set(key: string, hash: string, url: string, expires: number) {
    let target: unknown;
    try { target = JSON.parse(key); } catch { return; }
    if (!Array.isArray(target) || target.length !== 4 || !this.validUrl(target[0], url) || !/^[a-f0-9]{64}$/.test(hash)) return;
    this.dirty = true;
    this.entries.delete(key);
    while (this.entries.size >= 64) this.entries.delete(this.entries.keys().next().value!);
    if (Number.isFinite(expires) && expires > Date.now()) this.entries.set(key, { hash, url, expires });
  }

  remove(key: string) { if (this.entries.delete(key)) this.dirty = true; }
  clearMemory() { this.entries.clear(); this.loaded = false; this.dirty = false; }
  clear() { this.clearMemory(); this.credentials?.clearUploadSessions(); }
}
