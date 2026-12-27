import { GitHubSettings } from '@models/plugin-settings';
import { GitHubRepoRef } from './github-types';

export function normalizeGitHubPath(path: string): string {
  const normalized = path.replace(/^\/+|\/+$/g, '');
  if (normalized.includes('\\') || normalized.includes('\0') || normalized.split('/').some(part => part === '..' || part === '.')) {
    throw new Error('GitHub 路径无效');
  }
  return normalized;
}

export function encodeGitHubPath(path: string): string {
  return normalizeGitHubPath(path).split('/').map(encodeURIComponent).join('/');
}

export async function gitBlobSha(content: ArrayBuffer): Promise<string> {
  const header = new TextEncoder().encode('blob ' + content.byteLength + '\0');
  const bytes = new Uint8Array(header.length + content.byteLength);
  bytes.set(header);
  bytes.set(new Uint8Array(content), header.length);
  const digest = await crypto.subtle.digest('SHA-1', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function parseRepositoryConfig(settings: GitHubSettings): GitHubRepoRef {
  const repository = settings.repository.trim();
  if (!repository) throw new Error('GitHub 仓库不能为空');
  const parts = repository.split('/');

  const validOwner = (owner: string) => /^[a-zA-Z0-9-]+$/.test(owner);
  const validRepo = (repo: string) => /^[a-zA-Z0-9_.-]+$/.test(repo) && repo !== '.' && repo !== '..';
  if (parts.length === 2 && validOwner(parts[0]) && validRepo(parts[1])) {
    return {
      owner: parts[0],
      repo: parts[1],
      branch: settings.branch.trim()
    };
  }

  throw new Error('GitHub 仓库格式无效，请填写 owner/repo');
}

export function encodeGitHubContent(content: string | ArrayBuffer): string {
  if (typeof content === 'string') {
    const bytes = new TextEncoder().encode(content);
    return arrayBufferToBase64(bytes.buffer);
  }

  return arrayBufferToBase64(content);
}


export function decodeGitHubBinaryContent(base64: string): ArrayBuffer {
  return base64ToUint8Array(base64).buffer;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  let binary = '';
  const bytes = new Uint8Array(buffer);

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}

function base64ToUint8Array(base64: string): Uint8Array {
  const normalized = base64.replace(/\n/g, '');
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  return bytes;
}
