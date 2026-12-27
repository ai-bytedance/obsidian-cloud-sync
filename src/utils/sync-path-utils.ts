import { PluginSettings, StorageProviderType } from '@models/plugin-settings';

export class SyncPathUtils {
  static getRemoteBasePath(settings: PluginSettings, providerType: StorageProviderType): string {
    return this.normalizeRelativePath(settings.providerSettings[providerType].syncPath.trim());
  }

  static normalizeRelativePath(path: string): string {
    const normalized = path.replace(/^\/+|\/+$/g, '');
    if (normalized.includes('\\') || normalized.includes('\0') ||
        normalized.split('/').some(segment => segment === '.' || segment === '..' || (!segment && normalized))) {
      throw new Error(`无效同步路径: ${path}`);
    }
    return normalized;
  }

  static joinPaths(basePath: string, relativePath: string): string {
    return [this.normalizeRelativePath(basePath), this.normalizeRelativePath(relativePath)].filter(Boolean).join('/');
  }

  static mapRemotePathToLocal(remotePath: string, basePath: string): string {
    const remote = this.normalizeRelativePath(remotePath);
    const base = this.normalizeRelativePath(basePath);
    if (!base) return remote;
    if (remote === base) return '';
    if (!remote.startsWith(base + '/')) throw new Error(`远程文件超出同步范围: ${remotePath}`);
    return remote.slice(base.length + 1);
  }
}
