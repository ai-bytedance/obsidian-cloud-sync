import { RequestUrlParam } from 'obsidian';
import { HttpRequest } from '@providers/common/http-request';
import { StorageProviderError } from '@providers/common/storage-provider';
import { GitHubSettings } from '@models/plugin-settings';
import {
  GitHubCommitResponse,
  GitHubContentFile,
  GitHubContentItem,
  GitHubRepoRef,
  GitHubRepoResponse,
  GitHubTreeResponse
} from './github-types';
import {
  encodeGitHubContent,
  encodeGitHubPath,
  normalizeGitHubPath,
  parseRepositoryConfig
} from './github-utils';

export class GitHubClient {
  private readonly apiBase = 'https://api.github.com';
  private readonly http = new HttpRequest('GitHub');

  constructor(private readonly settings: GitHubSettings) {}
  setRequestGuard(guard: () => void) { this.http.setGuard(guard); }

  getRepoRef(): GitHubRepoRef {
    return parseRepositoryConfig(this.settings);
  }

  async getRepo(): Promise<GitHubRepoResponse> {
    const { owner, repo } = this.getRepoRef();
    return this.requestJson<GitHubRepoResponse>(`/repos/${owner}/${repo}`);
  }

  async branchExists(branch: string): Promise<boolean> {
    const { owner, repo } = this.getRepoRef();

    try {
      await this.requestJson(`/repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}`);
      return true;
    } catch (error) {
      if (StorageProviderError.isStorageProviderError(error) && error.code === 'NOT_FOUND') {
        return false;
      }

      throw error;
    }
  }

  async getLatestCommitDate(branch: string, path?: string): Promise<Date> {
    const { owner, repo } = this.getRepoRef();
    const query = new URLSearchParams({
      sha: branch,
      per_page: '1'
    });

    const normalizedPath = path ? normalizeGitHubPath(path) : '';
    if (normalizedPath) {
      query.set('path', normalizedPath);
    }

    const commits = await this.requestJson<GitHubCommitResponse[]>(
      `/repos/${owner}/${repo}/commits?${query.toString()}`
    );

    if (!Array.isArray(commits) || commits.length === 0) {
      throw new StorageProviderError('无法获取文件提交时间', 'INVALID_RESPONSE');
    }

    return new Date(commits[0].commit.committer.date);
  }

  async getContents(path: string, branch: string): Promise<GitHubContentItem | GitHubContentItem[]> {
    const { owner, repo } = this.getRepoRef();
    const normalizedPath = normalizeGitHubPath(path);
    const suffix = normalizedPath ? `/${encodeGitHubPath(normalizedPath)}` : '';
    const query = new URLSearchParams({ ref: branch });

    return this.requestJson<GitHubContentItem | GitHubContentItem[]>(
      `/repos/${owner}/${repo}/contents${suffix}?${query.toString()}`
    );
  }

  async getTree(ref: string, recursive = true): Promise<GitHubTreeResponse> {
    const { owner, repo } = this.getRepoRef();
    return this.requestJson(`/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}${recursive ? '?recursive=1' : ''}`);
  }

  async getHead(branch: string): Promise<string> {
    const { owner, repo } = this.getRepoRef();
    const result = await this.requestJson<{object: {sha: string}}>(`/repos/${owner}/${repo}/git/ref/heads/${encodeGitHubPath(branch)}`);
    return result.object.sha;
  }

  async getCommitTree(sha: string): Promise<string> {
    const { owner, repo } = this.getRepoRef();
    const result = await this.requestJson<{tree: {sha: string}}>(`/repos/${owner}/${repo}/git/commits/${sha}`);
    return result.tree.sha;
  }

  async createBlob(content: ArrayBuffer): Promise<string> {
    const result = await this.gitWrite<{sha: string}>('blobs', { content: encodeGitHubContent(content), encoding: 'base64' });
    return result.sha;
  }

  async createTree(baseTree: string, changes: Array<{path: string; mode: string; type: 'blob'; sha: string | null}>): Promise<string> {
    const result = await this.gitWrite<{sha: string}>('trees', { base_tree: baseTree, tree: changes });
    return result.sha;
  }

  async createCommit(parent: string, tree: string, message: string): Promise<string> {
    const result = await this.gitWrite<{sha: string}>('commits', { message, tree, parents: [parent] });
    return result.sha;
  }

  async advanceBranch(branch: string, sha: string): Promise<void> {
    const { owner, repo } = this.getRepoRef();
    await this.requestJson(`/repos/${owner}/${repo}/git/refs/heads/${encodeGitHubPath(branch)}`, {
      method: 'PATCH', body: JSON.stringify({ sha, force: false })
    });
  }

  private async gitWrite<T>(resource: string, body: object): Promise<T> {
    const { owner, repo } = this.getRepoRef();
    return this.requestJson<T>(`/repos/${owner}/${repo}/git/${resource}`, { method: 'POST', body: JSON.stringify(body) });
  }

  async getRawFile(path: string, branch: string): Promise<ArrayBuffer> {
    const { owner, repo } = this.getRepoRef();
    const query = new URLSearchParams({ ref: branch });
    const response = await this.request(`/repos/${owner}/${repo}/contents/${encodeGitHubPath(path)}?${query}`, {
      headers: { Accept: 'application/vnd.github.raw+json' }
    });
    return response.arrayBuffer;
  }

  private async requestJson<T>(path: string, options: Partial<RequestUrlParam> = {}): Promise<T> {
    const response = await this.request(path, options);
    return response.text ? JSON.parse(response.text) as T : undefined as T;
  }

  private async request(path: string, options: Partial<RequestUrlParam> = {}) {
    const params: RequestUrlParam = {
      url: `${this.apiBase}${path}`,
      method: options.method || 'GET',
      headers: {
        'Authorization': `Bearer ${this.settings.token.trim()}`,
        'Accept': 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(options.headers || {})
      },
      body: options.body,
      throw: false
    };

    return this.http.send(params);
  }

  async getFile(path: string, branch: string): Promise<GitHubContentFile> {
    const result = await this.getContents(path, branch);

    if (Array.isArray(result) || result.type !== 'file') {
      throw new StorageProviderError('目标路径不是文件', 'INVALID_PATH');
    }

    return result;
  }
}
