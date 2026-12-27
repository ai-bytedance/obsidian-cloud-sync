import CloudSyncPlugin from '@main';
import { PluginSettings, StorageProviderType } from '@models/plugin-settings';
import { StorageProvider, FileInfo } from '@providers/common/storage-provider';
import { AESCryptoService } from '@services/crypto/aes-crypto-service';
import { gitBlobSha } from '@providers/github/github-utils';
import { contentHash } from './sync-history';

export class SyncContent {
  constructor(private plugin: CloudSyncPlugin, private provider: StorageProvider,
              private type: StorageProviderType, private settings: PluginSettings,
              readonly assertCurrent: () => void) {}

  async readLocal(path: string, expected?: string): Promise<ArrayBuffer> {
    this.assertCurrent();
    const bytes = await this.plugin.app.vault.adapter.readBinary(path);
    if (expected !== undefined && await contentHash(bytes) !== expected) throw new Error('本地文件在同步过程中发生变化: ' + path);
    return bytes;
  }

  async localHash(path: string) {
    this.assertCurrent();
    if (this.settings.syncMode === 'incremental' && !this.settings.encryption.enabled && this.plugin.localHashes) {
      return this.plugin.localHashes.hash(path, () => this.readLocal(path));
    }
    return contentHash(await this.readLocal(path));
  }

  async assertLocal(path: string, expected?: string) {
    this.assertCurrent();
    if (expected === undefined) {
      if (await this.plugin.app.vault.adapter.exists(path)) throw new Error('本地路径在同步过程中出现: ' + path);
    } else {
      await this.readLocal(path, expected);
    }
  }

  async readRemote(file: FileInfo, expected?: string): Promise<{ remoteHash: string; plain: ArrayBuffer; plainHash: string }> {
    this.assertCurrent();
    const content = await this.provider.downloadFileContent(file.path);
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content).buffer : content;
    if (bytes.byteLength !== file.size) throw new Error('远程文件大小已变化或内容不完整');
    if (this.type === 'github' && file.etag && await gitBlobSha(bytes) !== file.etag) throw new Error('GitHub 文件在扫描后发生变化');
    if (this.type !== 'github' && file.etag && (await this.provider.getFileMetadata(file.path)).etag !== file.etag) {
      throw new Error('远程文件在扫描后发生变化');
    }
    const remoteHash = await contentHash(bytes);
    if (expected !== undefined && remoteHash !== expected) throw new Error('远程文件在同步过程中发生变化');
    let plain: ArrayBuffer;
    if (AESCryptoService.isEncrypted(bytes)) {
      if (!this.settings.encryption.enabled) throw new Error('远程文件已加密，请启用加密并输入正确密钥');
      plain = await this.plugin.cryptoService.decrypt(bytes, this.settings.encryption.key);
    } else {
      if (this.settings.encryption.enabled) throw new Error('远程文件未使用当前加密协议，请使用独立同步目录');
      plain = bytes;
    }
    return { remoteHash, plain, plainHash: plain === bytes ? remoteHash : await contentHash(plain) };
  }

  async remoteHashes(file: FileInfo) {
    const { remoteHash, plainHash } = await this.readRemote(file);
    return { remoteHash, plainHash };
  }

  async encode(bytes: ArrayBuffer) {
    return this.settings.encryption.enabled ? this.plugin.cryptoService.encrypt(bytes, this.settings.encryption.key) : bytes;
  }
}
