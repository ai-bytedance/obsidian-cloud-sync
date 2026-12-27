import { CryptoService, CryptoError } from '@services/crypto/crypto-service';

const MAGIC = new TextEncoder().encode('CLOUDSYNC1:');
const SALT_LENGTH = 16;
const IV_LENGTH = 12;

export class AESCryptoService implements CryptoService {
  static isEncrypted(content: ArrayBuffer): boolean {
    const bytes = new Uint8Array(content);
    return MAGIC.every((byte, index) => bytes[index] === byte);
  }

  async encrypt(content: ArrayBuffer, key: string): Promise<ArrayBuffer> {
    const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
    const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
    const derived = await this.deriveKey(key, salt);
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: MAGIC }, derived, content);
    const output = new Uint8Array(MAGIC.length + salt.length + iv.length + ciphertext.byteLength);
    output.set(MAGIC);
    output.set(salt, MAGIC.length);
    output.set(iv, MAGIC.length + salt.length);
    output.set(new Uint8Array(ciphertext), MAGIC.length + salt.length + iv.length);
    return output.buffer;
  }

  async decrypt(content: ArrayBuffer, key: string): Promise<ArrayBuffer> {
    const headerLength = MAGIC.length + SALT_LENGTH + IV_LENGTH;
    if (!AESCryptoService.isEncrypted(content) || content.byteLength < headerLength + 16) {
      throw new CryptoError('无效加密文件格式', 'unsupported-format');
    }
    const bytes = new Uint8Array(content);
    const salt = bytes.slice(MAGIC.length, MAGIC.length + SALT_LENGTH);
    const iv = bytes.slice(MAGIC.length + SALT_LENGTH, headerLength);
    try {
      const derived = await this.deriveKey(key, salt);
      return await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: MAGIC }, derived, bytes.slice(headerLength));
    } catch (error) {
      throw new CryptoError('解密失败，请检查密钥或文件完整性', 'decryption-failed', error as Error);
    }
  }

  generateKey(): string {
    return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  validateKey(key: string): boolean {
    return typeof key === 'string' && key.trim().length >= 16;
  }

  private async deriveKey(key: string, salt: Uint8Array): Promise<CryptoKey> {
    if (!this.validateKey(key)) throw new CryptoError('加密密钥至少需要16个字符', 'invalid-key');
    const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' },
      material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
  }
}
