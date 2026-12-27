/**
 * 存储提供商类型
 * @author Bing
 */
export type StorageProviderType = 'webdav' | 'gdrive' | 'onedrive' | 'icloud' | 'github';

/**
 * 冲突策略
 * @author Bing
 */
export type ConflictPolicy = 'keepLocal' | 'keepRemote' | 'merge';

/**
 * 同步模式
 * @author Bing
 */
export type SyncMode = 'incremental' | 'full';

/**
 * 同步方向
 * @author Bing
 */
export type SyncDirection = 'bidirectional' | 'uploadOnly' | 'downloadOnly';

/**
 * 日志级别
 * @author Bing
 */
export type LogLevel = 'debug' | 'info' | 'warning' | 'error';

/**
 * 请求延迟级别
 * @author Bing
 */
export type RequestDelayLevel = 'normal' | 'slow' | 'very-slow';

/**
 * 过滤模式
 * @author Bing
 */
export type FilterMode = 'simple' | 'wildcard' | 'regex';

/**
 * WebDAV设置
 * @author Bing
 */
export interface WebDAVSettings {
  username: string;
  password: string;
  serverUrl: string;
  syncPath: string;
  // 坚果云特定设置
  isPaidUser?: boolean;
  requestDelay?: RequestDelayLevel;
}

/**
 * Google Drive设置
 * @author Bing
 */
export interface CloudDriveSettings {
  accessToken: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  expiresAt: number;
  syncPath: string;
}

/**
 * iCloud设置
 * @author Bing
 */
export interface iCloudSettings {
  directory: string;
  syncPath: string;
}

/**
 * GitHub设置
 * @author Bing
 */
export interface GitHubSettings {
  token: string;
  repository: string;
  branch: string;
  syncPath: string;
}

/**
 * 加密设置
 * @author Bing
 */
export interface EncryptionSettings {
  enabled: boolean;
  key: string;
}

/**
 * 存储提供商设置
 * @author Bing
 */
export interface ProviderSettings {
  webdav: WebDAVSettings;
  gdrive: CloudDriveSettings;
  onedrive: CloudDriveSettings;
  icloud: iCloudSettings;
  github: GitHubSettings;
}

export interface ProviderPolicy {
  custom: boolean;
  direction: SyncDirection;
  autoSync: boolean;
  ignoreFolders: string[];
  ignoreFiles: string[];
  ignoreExtensions: string[];
}

export const defaultProviderPolicy = (): ProviderPolicy => ({
  custom: false, direction: 'bidirectional', autoSync: true,
  ignoreFolders: [], ignoreFiles: [], ignoreExtensions: []
});

/**
 * 插件设置
 * @author Bing
 */
export interface PluginSettings {
  // 通用设置
  setupConfirmed: boolean;
  enableSync: boolean;
  syncInterval: number; // 分钟，0表示禁用自动同步
  
  // 存储提供商设置
  enabledProviders: StorageProviderType[];
  providerSettings: ProviderSettings;
  providerPolicies: Record<StorageProviderType, ProviderPolicy>;
  
  // 加密设置
  encryption: EncryptionSettings;
  
  // 同步设置
  conflictPolicy: ConflictPolicy;
  syncMode: SyncMode;
  syncDirection: SyncDirection;
  deleteRemoteExtraFiles: boolean; // 删除远程端多余文件
  deleteLocalExtraFiles: boolean;  // 删除本地端多余文件
  
  // 过滤设置
  ignoreFolders: string[];
  ignoreFiles: string[];
  ignoreExtensions: string[];
  
  // 高级设置
  debugMode: boolean;
  logLevel: LogLevel;
  networkDetection: boolean;
}

/**
 * 默认设置
 * @author Bing
 */
export const DEFAULT_SETTINGS: PluginSettings = {
  // 通用设置
  setupConfirmed: false,
  enableSync: false,
  syncInterval: 0, // 默认值改为0，与enableSync=false保持一致
  
  // 存储提供商设置
  enabledProviders: [],
  providerPolicies: {
    webdav: defaultProviderPolicy(), github: defaultProviderPolicy(), gdrive: defaultProviderPolicy(),
    onedrive: defaultProviderPolicy(), icloud: defaultProviderPolicy()
  },
  providerSettings: {
    webdav: {
      username: '',
      password: '',
      serverUrl: '',
      syncPath: '',
      isPaidUser: false,
      requestDelay: 'normal'
    },
    icloud: {
      directory: '',
      syncPath: ''
    },
    gdrive: { accessToken: '', clientId: '', clientSecret: '', refreshToken: '', expiresAt: 0, syncPath: 'Obsidian' },
    onedrive: { accessToken: '', clientId: '', clientSecret: '', refreshToken: '', expiresAt: 0, syncPath: 'Obsidian' },
    github: {
      token: '',
      repository: '',
      branch: 'main',
      syncPath: ''
    }
  },
  
  // 加密设置
  encryption: {
    enabled: false,
    key: ''
  },
  
  // 同步设置
  conflictPolicy: 'merge',
  syncMode: 'incremental',
  syncDirection: 'bidirectional',
  deleteRemoteExtraFiles: false, // 默认不删除远程端多余文件
  deleteLocalExtraFiles: false,  // 默认不删除本地端多余文件
  
  // 过滤设置
  ignoreFolders: ['.git', 'node_modules'],  // 配置目录会在运行时添加
  ignoreFiles: ['.DS_Store', 'desktop.ini', 'thumbs.db'],
  ignoreExtensions: ['tmp', 'bak', 'swp'],
  
  // 高级设置
  debugMode: false,
  logLevel: 'info',
  networkDetection: false
};
