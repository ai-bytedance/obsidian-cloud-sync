import { App } from 'obsidian';
import { PluginSettings } from '@models/plugin-settings';
import { AESCryptoService } from './aes-crypto-service';

const STORAGE_KEY = 'cloud-sync-credentials';
const UPLOAD_KEY = 'cloud-sync-upload-sessions';
const text = (value: unknown) => typeof value === 'string' ? value : '';
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0;

function hydrate(settings: PluginSettings, saved: any = {}) {
  settings.encryption.key = text(saved.encryption);
  settings.providerSettings.github.token = text(saved.github);
  settings.providerSettings.webdav.password = text(saved.webdav);
  for (const type of ['gdrive', 'onedrive'] as const) {
    const config = settings.providerSettings[type];
    const credentials = saved[type] || {};
    config.accessToken = text(credentials.accessToken);
    config.clientSecret = text(credentials.clientSecret);
    config.refreshToken = text(credentials.refreshToken);
    config.expiresAt = number(credentials.expiresAt);
  }
}

function separate(settings: PluginSettings) {
  const publicSettings: PluginSettings = JSON.parse(JSON.stringify(settings));
  const saved = {
    encryption: settings.encryption.key,
    github: settings.providerSettings.github.token,
    webdav: settings.providerSettings.webdav.password,
    gdrive: { accessToken: '', clientSecret: '', refreshToken: '', expiresAt: 0 },
    onedrive: { accessToken: '', clientSecret: '', refreshToken: '', expiresAt: 0 }
  };
  publicSettings.encryption.key = '';
  publicSettings.providerSettings.github.token = '';
  publicSettings.providerSettings.webdav.password = '';
  for (const type of ['gdrive', 'onedrive'] as const) {
    const config = publicSettings.providerSettings[type];
    saved[type] = { accessToken: config.accessToken, clientSecret: config.clientSecret, refreshToken: config.refreshToken, expiresAt: config.expiresAt };
    config.accessToken = config.clientSecret = config.refreshToken = '';
    config.expiresAt = 0;
  }
  return { saved, publicSettings };
}

export class CredentialStore {
  private readonly cryptoService = new AESCryptoService();
  private passphrase = '';
  private encrypted = false;
  private lastSaved = '';

  constructor(private app: App) {}

  get protected() { return this.encrypted; }
  get locked() { return this.encrypted && !this.passphrase; }

  async load(settings: PluginSettings) {
    const saved = this.app.loadLocalStorage(STORAGE_KEY) || {};
    this.encrypted = Object.prototype.hasOwnProperty.call(saved, 'encrypted');
    if (!this.encrypted) {
      this.passphrase = '';
      hydrate(settings, saved);
      this.lastSaved = JSON.stringify(separate(settings).saved);
    } else if (this.passphrase) {
      const decoded = await this.decrypt(saved.encrypted, this.passphrase);
      hydrate(settings, decoded);
      this.lastSaved = JSON.stringify(separate(settings).saved);
    } else {
      hydrate(settings);
      this.lastSaved = '';
    }
  }

  async save(settings: PluginSettings): Promise<PluginSettings> {
    if (this.locked) throw new Error('本地凭据已锁定，请先解锁');
    const { saved, publicSettings } = separate(settings);
    const serialized = JSON.stringify(saved);
    if (serialized !== this.lastSaved) {
      if (this.encrypted) await this.writeEncrypted(serialized, this.passphrase);
      else this.app.saveLocalStorage(STORAGE_KEY, saved);
      this.lastSaved = serialized;
    }
    return publicSettings;
  }

  async protect(settings: PluginSettings, passphrase: string) {
    if (this.encrypted) throw new Error('凭据保护已启用');
    if (!this.cryptoService.validateKey(passphrase)) throw new Error('保护口令至少需要 16 个字符');
    const serialized = JSON.stringify(separate(settings).saved);
    await this.writeEncrypted(serialized, passphrase);
    this.encrypted = true;
    this.passphrase = passphrase;
    this.lastSaved = serialized;
  }

  async unlock(settings: PluginSettings, passphrase: string) {
    if (!this.locked) throw new Error('凭据未锁定');
    const value = this.app.loadLocalStorage(STORAGE_KEY);
    const decoded = await this.decrypt(value?.encrypted, passphrase);
    hydrate(settings, decoded);
    this.passphrase = passphrase;
    this.lastSaved = JSON.stringify(separate(settings).saved);
  }

  async changePassphrase(settings: PluginSettings, current: string, next: string) {
    if (!this.encrypted || this.locked) throw new Error('请先解锁凭据');
    if (!this.cryptoService.validateKey(next)) throw new Error('新保护口令至少需要 16 个字符');
    await this.decrypt(this.app.loadLocalStorage(STORAGE_KEY)?.encrypted, current);
    const serialized = JSON.stringify(separate(settings).saved);
    await this.writeEncrypted(serialized, next);
    this.clearUploadSessions();
    this.passphrase = next;
    this.lastSaved = serialized;
  }

  lock() {
    if (!this.encrypted) throw new Error('请先启用凭据保护');
    this.passphrase = this.lastSaved = '';
  }

  reset() {
    this.app.saveLocalStorage(STORAGE_KEY, null);
    this.clearUploadSessions();
    this.encrypted = false;
    this.passphrase = this.lastSaved = '';
  }

  async loadUploadSessions(): Promise<unknown> {
    if (!this.encrypted || this.locked) return [];
    const saved = this.app.loadLocalStorage(UPLOAD_KEY);
    if (!saved) return [];
    try {
      const bytes = Uint8Array.from(atob(saved.encrypted), char => char.charCodeAt(0));
      const decoded = JSON.parse(new TextDecoder().decode(await this.cryptoService.decrypt(bytes.buffer, this.passphrase)));
      return decoded?.kind === 'upload-sessions' && Array.isArray(decoded.entries) ? decoded.entries : [];
    } catch { return []; }
  }

  async saveUploadSessions(entries: unknown[]) {
    if (!this.encrypted || this.locked) return;
    if (!entries.length) { this.clearUploadSessions(); return; }
    const passphrase = this.passphrase;
    const data = new TextEncoder().encode(JSON.stringify({ kind: 'upload-sessions', entries }));
    const bytes = new Uint8Array(await this.cryptoService.encrypt(data.buffer, passphrase));
    if (!this.locked && this.passphrase === passphrase) this.app.saveLocalStorage(UPLOAD_KEY, { encrypted: btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')) });
  }

  clearUploadSessions() { this.app.saveLocalStorage(UPLOAD_KEY, null); }

  private async writeEncrypted(serialized: string, passphrase: string) {
    const bytes = new Uint8Array(await this.cryptoService.encrypt(new TextEncoder().encode(serialized).buffer, passphrase));
    this.app.saveLocalStorage(STORAGE_KEY, { encrypted: btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')) });
  }

  private async decrypt(value: unknown, passphrase: string) {
    try {
      if (typeof value !== 'string' || !value) throw new Error('invalid');
      const bytes = Uint8Array.from(atob(value), char => char.charCodeAt(0));
      const parsed = JSON.parse(new TextDecoder().decode(await this.cryptoService.decrypt(bytes.buffer, passphrase)));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
          ['encryption', 'github', 'webdav'].some(key => typeof parsed[key] !== 'string') ||
          ['gdrive', 'onedrive'].some(key => !parsed[key] || ['accessToken', 'clientSecret', 'refreshToken'].some(field => typeof parsed[key][field] !== 'string') || !Number.isFinite(parsed[key].expiresAt))) throw new Error('invalid');
      return parsed;
    } catch { throw new Error('凭据解锁失败，请确认保护口令及本地数据完整性'); }
  }
}
