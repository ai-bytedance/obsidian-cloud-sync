import { FileMetadata } from '@providers/common/storage-provider';
import { GitHubContentFile } from './github-types';

export function toFileMetadata(item: GitHubContentFile, modifiedTime: Date): FileMetadata {
  return {
    path: item.path,
    name: item.name,
    isFolder: false,
    size: item.size,
    modifiedTime,
    etag: item.sha
  };
}
