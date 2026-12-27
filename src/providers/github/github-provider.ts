import {
  ConnectionStatus,
  FileInfo,
  FileMetadata,
  StorageProvider,
  StorageProviderError
} from '@providers/common/storage-provider';
import { GitHubSettings } from '@models/plugin-settings';
import { GitHubClient } from './github-client';
import { GitHubTreeResponse } from './github-types';
import { toFileMetadata } from './github-parsers';
import {
  decodeGitHubBinaryContent,
  normalizeGitHubPath,
  gitBlobSha,
  parseRepositoryConfig
} from './github-utils';

export class GitHubProvider implements StorageProvider {
  private readonly client: GitHubClient;
  private treeCache?: { tree: string; entries: GitHubTreeResponse['tree'] };
  private status: ConnectionStatus = ConnectionStatus.DISCONNECTED;
  private batch?: {
    head: string;
    tree: string;
    entries: Map<string, GitHubTreeResponse['tree'][number]>;
    blobs: Set<string>;
    changes: Map<string, {path: string; mode: string; type: 'blob'; sha: string | null}>;
  };

  constructor(private readonly config: GitHubSettings) {
    this.client = new GitHubClient(config);
  }

  getName(): string {
    return 'GitHub';
  }

  setRequestGuard(guard: () => void) { this.client.setRequestGuard(guard); }


  getStatus(): ConnectionStatus {
    return this.status;
  }

  getSyncIdentity(): string {
    const repo = parseRepositoryConfig(this.config);
    return JSON.stringify([repo.owner.toLowerCase(), repo.repo.toLowerCase(), repo.branch]);
  }

  async connect(): Promise<boolean> {
    parseRepositoryConfig(this.config);
    if (!this.config.token.trim()) {
      this.status = ConnectionStatus.ERROR;
      throw new StorageProviderError('GitHub Token 不能为空', 'CONFIG_ERROR');
    }
    if (!this.config.branch.trim()) throw new StorageProviderError('GitHub 分支不能为空', 'CONFIG_ERROR');

    this.status = ConnectionStatus.CONNECTING;

    try {
      await this.client.getRepo();
      const branch = this.getBranch();
      const branchExists = await this.client.branchExists(branch);

      if (!branchExists) {
        this.status = ConnectionStatus.ERROR;
        throw new StorageProviderError(`GitHub 分支不存在: ${branch}`, 'NOT_FOUND');
      }

      this.status = ConnectionStatus.CONNECTED;
      return true;
    } catch (error) {
      this.status = ConnectionStatus.ERROR;
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.status = ConnectionStatus.DISCONNECTED;
  }

  async testConnection(): Promise<boolean> {
    try {
      await this.connect();
      await this.client.getTree(this.getBranch(), false);
      return true;
    } finally {
      await this.disconnect();
    }
  }

  async listFiles(path: string): Promise<FileInfo[]> {
    await this.ensureConnected();
    const base = normalizeGitHubPath(path);
    const entries = this.batch ? Array.from(this.batch.entries.values()) : await this.readTree(this.getBranch());
    const results: FileInfo[] = [];
    for (const entry of entries) {
      if (base && entry.path !== base && !entry.path.startsWith(base + '/')) continue;
      if (entry.type !== 'tree' && (entry.type !== 'blob' || entry.mode === '120000')) {
        throw new StorageProviderError(`同步范围包含不支持的 Git 对象: ${entry.path}`, 'UNSUPPORTED_FILE');
      }
      if (entry.path === base && entry.type === 'tree') continue;
      results.push({
        path: entry.path,
        name: entry.path.split('/').pop()!,
        isFolder: entry.type === 'tree',
        size: entry.size || 0,
        modifiedTime: new Date(0),
        etag: entry.sha
      });
    }
    return results;
  }

  async downloadFileContent(remotePath: string): Promise<ArrayBuffer> {
    await this.ensureConnected();
    const ref = this.batch?.head || this.getBranch();
    const file = await this.client.getFile(remotePath, ref);
    const content = file.encoding === 'base64' && typeof file.content === 'string'
      ? decodeGitHubBinaryContent(file.content)
      : await this.client.getRawFile(remotePath, ref);
    if (content.byteLength !== file.size || await gitBlobSha(content) !== file.sha) {
      throw new StorageProviderError('GitHub 文件内容不完整或已发生变化', 'CONFLICT');
    }
    return content;
  }

  async uploadFile(remotePath: string, content: string | ArrayBuffer, expectedRevision?: string | null): Promise<void> {
    await this.ensureConnected();

    const normalizedPath = normalizeGitHubPath(remotePath);
    if (!normalizedPath) {
      throw new StorageProviderError('GitHub 不支持写入空路径', 'INVALID_PATH');
    }

    const bytes = typeof content === 'string' ? new TextEncoder().encode(content).buffer : content;
    if (bytes.byteLength > 100 * 1024 * 1024) throw new StorageProviderError('GitHub 文件超过100MB限制', 'FILE_TOO_LARGE');
    if (this.batch) {
      const existing = this.batch.entries.get(normalizedPath);
      if ((existing && (existing.type !== 'blob' || existing.mode === '120000')) ||
          (expectedRevision !== undefined && (existing?.sha || null) !== expectedRevision)) {
        throw new StorageProviderError('GitHub 文件已变化或类型冲突', 'CONFLICT');
      }
      const sha = await gitBlobSha(bytes);
      if (existing?.sha === sha) return;
      if (!this.batch.blobs.has(sha)) {
        if (await this.client.createBlob(bytes) !== sha) throw new StorageProviderError('GitHub blob 校验失败', 'INVALID_RESPONSE');
        this.batch.blobs.add(sha);
      }
      this.batch.changes.set(normalizedPath, { path: normalizedPath, mode: existing?.mode || '100644', type: 'blob', sha });
      return;
    }
    throw new Error('GitHub 写入需要活动批次');
  }

  async deleteFile(remotePath: string, expectedRevision?: string): Promise<void> {
    await this.ensureConnected();

    const normalizedPath = normalizeGitHubPath(remotePath);
    if (this.batch) {
      const existing = this.batch.entries.get(normalizedPath);
      if (!existing || existing.type !== 'blob' || (expectedRevision && existing.sha !== expectedRevision)) {
        throw new StorageProviderError('GitHub 删除目标已变化', 'CONFLICT');
      }
      this.batch.changes.set(normalizedPath, { path: normalizedPath, mode: existing.mode, type: 'blob', sha: null });
      return;
    }
    throw new Error('GitHub 删除需要活动批次');
  }

  async createFolder(_path: string): Promise<void> {
    // Git stores files; directories are implicit.
  }

  async folderExists(path: string): Promise<boolean> {
    if (!normalizeGitHubPath(path)) {
      return true;
    }

    try {
      const result = await this.client.getContents(path, this.getBranch());
      return Array.isArray(result) || result.type === 'dir';
    } catch (error) {
      if (StorageProviderError.isStorageProviderError(error) && error.code === 'NOT_FOUND') {
        return false;
      }

      throw error;
    }
  }

  async getFileMetadata(path: string): Promise<FileMetadata> {
    await this.ensureConnected();
    const ref = this.batch?.head || this.getBranch();
    const file = await this.client.getFile(path, ref);
    const modifiedTime = await this.client.getLatestCommitDate(ref, normalizeGitHubPath(path));
    return toFileMetadata(file, modifiedTime);
  }

  private async ensureConnected(): Promise<void> {
    if (this.status !== ConnectionStatus.CONNECTED) {
      await this.connect();
    }
  }

  async beginBatch(): Promise<void> {
    await this.ensureConnected();
    if (this.batch) throw new Error('GitHub 同步任务已存在');
    const head = await this.client.getHead(this.getBranch());
    const tree = await this.client.getCommitTree(head);
    const entries = this.treeCache?.tree === tree ? this.treeCache.entries : await this.readTree(tree);
    this.treeCache = { tree, entries };
    this.batch = { head, tree, entries: new Map(entries.map(entry => [entry.path, entry])),
      blobs: new Set(entries.filter(entry => entry.type === 'blob').map(entry => entry.sha)), changes: new Map() };
  }

  async commitBatch(assertCurrent = () => {}): Promise<void> {
    const batch = this.batch;
    if (!batch) throw new Error('GitHub 同步批次不存在');
    if (await this.client.getHead(this.getBranch()) !== batch.head) throw new StorageProviderError('GitHub 分支已更新，请重新同步', 'CONFLICT');
    if (batch.changes.size) {
      const tree = await this.client.createTree(batch.tree, Array.from(batch.changes.values()));
      const commit = await this.client.createCommit(batch.head, tree, 'Cloud Sync: ' + batch.changes.size + ' files');
      assertCurrent();
      if (await this.client.getHead(this.getBranch()) !== batch.head) throw new StorageProviderError('GitHub 分支已更新，请重新同步', 'CONFLICT');
      assertCurrent();
      await this.client.advanceBranch(this.getBranch(), commit);
    }
    this.batch = undefined;
  }

  abortBatch(): void {
    this.batch = undefined;
  }

  private async readTree(ref: string): Promise<GitHubTreeResponse['tree']> {
    const tree = await this.client.getTree(ref);
    return tree.truncated ? this.walkTree(tree.sha || ref) : tree.tree;
  }

  private getBranch(): string {
    return this.config.branch.trim();
  }

  private async walkTree(ref: string, prefix = '', depth = 0): Promise<GitHubTreeResponse['tree']> {
    if (depth > 50) throw new Error('GitHub 目录扫描超出限制');
    const result = await this.client.getTree(ref, false);
    if (result.truncated) throw new StorageProviderError('GitHub 目录列表不完整', 'INCOMPLETE_LIST');
    const entries: GitHubTreeResponse['tree'] = [];
    for (const item of result.tree) {
      const path = prefix + item.path;
      entries.push({ ...item, path });
      if (item.type === 'tree') entries.push(...await this.walkTree(item.sha, path + '/', depth + 1));
    }
    return entries;
  }
}
