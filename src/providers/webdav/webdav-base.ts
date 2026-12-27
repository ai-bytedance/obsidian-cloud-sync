import { ConnectionStatus, StorageProvider, FileInfo, FileMetadata } from '@providers/common/storage-provider';
import { WebDAVSettings } from '@models/plugin-settings';

export abstract class WebDAVBase implements StorageProvider {
  protected status = ConnectionStatus.DISCONNECTED;
  constructor(protected config: WebDAVSettings) {}
  getName() { return 'WebDAV'; }
  getStatus() { return this.status; }
  getSyncIdentity() { return JSON.stringify([new URL(this.config.serverUrl.trim()).href.replace(/\/+$/, ''), this.config.username.trim()]); }
  abstract connect(): Promise<boolean>;
  abstract disconnect(): Promise<void>;
  abstract testConnection(): Promise<boolean>;
  abstract listFiles(path: string): Promise<FileInfo[]>;
  abstract downloadFileContent(path: string): Promise<string | ArrayBuffer>;
  abstract uploadFile(path: string, content: string | ArrayBuffer, expectedRevision?: string | null): Promise<void>;
  abstract deleteFile(path: string, expectedRevision?: string): Promise<void>;
  abstract createFolder(path: string): Promise<void>;
  abstract folderExists(path: string): Promise<boolean>;
  abstract getFileMetadata(path: string): Promise<FileMetadata>;
}
