import { FileInfo } from '@providers/common/storage-provider';
import { SyncPathUtils } from '@src/utils/sync-path-utils';

export function parseFileInfoFromResponse(xmlText: string, baseUrl: string, basePath: string): FileInfo[] {
  const xml = new DOMParser().parseFromString(xmlText, 'text/xml');
  if (xml.getElementsByTagName('parsererror').length) throw new Error('WebDAV XML 响应无效');
  const responses = Array.from(xml.getElementsByTagNameNS('DAV:', 'response'));
  if (!responses.length) throw new Error('WebDAV 目录响应不完整');
  const base = new URL(baseUrl);
  const baseUrlPath = decodeURIComponent(base.pathname).replace(/\/$/, '');
  const field = (element: Element, name: string) => element.getElementsByTagNameNS('DAV:', name)[0];

  return responses.map(response => {
    const rawHref = field(response, 'href')?.textContent;
    if (!rawHref) throw new Error('WebDAV 响应缺少 href');
    const resolved = new URL(rawHref, base);
    if (resolved.origin !== base.origin || resolved.search || resolved.hash) throw new Error('WebDAV 响应超出服务器范围');
    const href = decodeURIComponent(resolved.pathname);
    if (href !== baseUrlPath && !href.startsWith(baseUrlPath + '/')) throw new Error('WebDAV 响应超出同步目录');
    const relative = href.slice(baseUrlPath.length);
    const path = formatPath(SyncPathUtils.joinPaths(basePath, relative));
    const groups = Array.from(response.getElementsByTagNameNS('DAV:', 'propstat'))
      .filter(group => /\s2\d\d(?:\s|$)/.test(field(group, 'status')?.textContent || ''))
      .map(group => field(group, 'prop')).filter(Boolean);
    const property = (name: string) => groups.map(group => field(group, name)).find(Boolean);
    const resourceType = property('resourcetype');
    if (!resourceType) throw new Error('WebDAV 响应缺少资源类型');
    const isFolder = !!field(resourceType, 'collection');
    const sizeText = property('getcontentlength')?.textContent;
    const size = isFolder ? 0 : Number(sizeText);
    if (!isFolder && (!sizeText || !Number.isSafeInteger(size) || size < 0)) throw new Error('WebDAV 响应缺少有效文件大小');
    const modifiedTime = new Date(property('getlastmodified')?.textContent || '');
    const etag = property('getetag')?.textContent?.trim() || undefined;
    return { path, name: path.split('/').pop() || '', isFolder, size, modifiedTime, etag };
  });
}

export function formatPath(path: string): string {
  return '/' + SyncPathUtils.normalizeRelativePath(path);
}
