import { StorageProvider } from '@providers/common/storage-provider';
import { WebDAVSettings } from '@models/plugin-settings';
import { GenericWebDAVVendor } from './vendors/generic-vendor';
import { JianguoyunWebDAVVendor } from './vendors/jianguoyun-vendor';

export class WebDAVFactory {
  static identifyProviderType(serverUrl: string): 'jianguoyun' | 'generic' {
    try {
      const hostname = new URL(serverUrl.trim()).hostname.toLowerCase();
      if (hostname === 'jianguoyun.com' || hostname.endsWith('.jianguoyun.com')) return 'jianguoyun';
    } catch { /* Incomplete URL while editing settings. */ }
    return 'generic';
  }

  static createProvider(config: WebDAVSettings): StorageProvider {
    return this.identifyProviderType(config.serverUrl) === 'jianguoyun'
      ? new JianguoyunWebDAVVendor(config) : new GenericWebDAVVendor(config);
  }
}
