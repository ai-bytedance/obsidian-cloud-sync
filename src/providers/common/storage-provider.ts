import type { RemoteSnapshot } from './remote-snapshot';

export enum ConnectionStatus {
  DISCONNECTED = 'disconnected',
  CONNECTING = 'connecting',
  CONNECTED = 'connected',
  ERROR = 'error'
}

export interface FileInfo {
  path: string;
  name: string;
  isFolder: boolean;
  size: number;
  modifiedTime: Date;
  etag?: string;
}

export type FileMetadata = FileInfo;

export class StorageProviderError extends Error {
  constructor(message: string, public readonly code = 'UNKNOWN_ERROR', public readonly originalError?: unknown) {
    super(message);
    this.name = 'StorageProviderError';
    Object.setPrototypeOf(this, StorageProviderError.prototype);
  }

  static isStorageProviderError(error: unknown): error is StorageProviderError {
    return error instanceof StorageProviderError;
  }
}

export interface StorageProvider {
  getName(): string;
  getStatus(): ConnectionStatus;
  connect(): Promise<boolean>;
  disconnect(): Promise<void>;
  testConnection(): Promise<boolean>;
  getSyncIdentity(): string;
  readonly supportsLocalDeletion?: boolean;
  confirmRemoteDeletion?(previousRevision?: string): Promise<void>;
  sameRemoteItem?(previousRevision: string, currentRevision: string): boolean;
  setRequestGuard?(guard: () => void): void;
  setUploadProgress?(report: (sent: number, total: number) => void): void;
  assertWritable?(expectedRevision: string | null | undefined): void;
  beginBatch?(): Promise<void>;
  commitBatch?(assertCurrent?: () => void): Promise<void>;
  abortBatch?(): void;
  listFiles(path: string): Promise<FileInfo[]>;
  listSnapshot?(path: string, previous?: RemoteSnapshot): Promise<RemoteSnapshot>;
  downloadFileContent(path: string): Promise<string | ArrayBuffer>;
  uploadFile(path: string, content: string | ArrayBuffer, expectedRevision?: string | null): Promise<void | string>;
  /** false means the provider declined before making any mutation. */
  moveFile?(source: string, destination: string, expectedRevision: string): Promise<boolean>;
  deleteFile(path: string, expectedRevision?: string): Promise<void>;
  createFolder(path: string): Promise<void>;
  folderExists(path: string): Promise<boolean>;
  getFileMetadata(path: string): Promise<FileMetadata>;
}
