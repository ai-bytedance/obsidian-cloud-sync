import { PluginSettings, StorageProviderType, SyncDirection } from '@models/plugin-settings';
import { FileInfo, StorageProvider } from '@providers/common/storage-provider';
import { SyncPathUtils } from '@src/utils/sync-path-utils';
import { SyncFileFilter } from '@src/utils/sync-file-filter';
import { SyncHistory } from './sync-history';

export interface LocalFileInfo {
  path: string;
  mtime: number;
  size: number;
  isFolder: boolean;
}

export interface FileComparison {
  path: string;
  remote?: FileInfo;
  localHash?: string;
  remoteHash?: string;
  previousRevision?: string;
}

export type SyncAction = FileComparison & {
  kind: 'upload' | 'download' | 'deleteRemote' | 'deleteLocal' | 'moveRemote' | 'moveLocal';
  backup: boolean;
  source?: FileComparison;
};

export interface SyncPlan {
  remoteFolders: string[];
  localFolders: string[];
  actions: SyncAction[];
  history: SyncHistory;
  unchanged: number;
}

export interface PlanPreview {
  provider: StorageProviderType;
  actions: { path: string; kind: SyncAction['kind']; backup: boolean; from?: string }[];
  unchanged: number;
  folders: number;
  deletionWarning: boolean;
}

export type ReviewPlan = (preview: PlanPreview) => Promise<boolean>;

export interface SnapshotReader {
  assertCurrent(): void;
  localHash(path: string): Promise<string>;
  remoteHashes(file: FileInfo): Promise<{ remoteHash: string; plainHash: string }>;
}

export class SyncPlanner {
  constructor(private reader: SnapshotReader) {}

  async build(provider: StorageProvider, localFiles: LocalFileInfo[], remoteFiles: FileInfo[],
              type: StorageProviderType, settings: PluginSettings, direction: SyncDirection,
              previousHistory: SyncHistory, base: string): Promise<SyncPlan> {
    SyncFileFilter.validate(settings);
    const upload = direction !== 'downloadOnly';
    const download = direction !== 'uploadOnly';
    const plan: SyncPlan = {
      remoteFolders: [], localFolders: [], actions: [],
      history: Object.assign(Object.create(null), previousHistory), unchanged: 0
    };
    const locals = new Map<string, LocalFileInfo>();
    const remotes = new Map<string, FileInfo>();
    for (const file of localFiles) {
      if (locals.has(file.path)) throw new Error('本地路径重复: ' + file.path);
      locals.set(file.path, file);
    }
    for (const file of remoteFiles) {
      const path = SyncPathUtils.mapRemotePathToLocal(file.path, base);
      if (!path) {
        if (!file.isFolder) throw new Error('同步路径指向文件');
        continue;
      }
      if (remotes.has(path)) throw new Error('远程路径重复: ' + path);
      remotes.set(path, file);
    }

    const paths = [...new Set([...locals.keys(), ...remotes.keys(), ...Object.keys(previousHistory)])];
    const casePaths = new Map<string, string>();
    for (const path of paths) {
      if (!path || SyncPathUtils.normalizeRelativePath(path) !== path) throw new Error('同步清单包含无效路径');
      if (!locals.has(path) && !remotes.has(path)) continue;
      // Check every ancestor, including implicit Git directories.
      const segments = path.split('/');
      for (let i = 1; i <= segments.length; i++) {
        const prefix = segments.slice(0, i).join('/');
        const key = prefix.normalize('NFC').toLowerCase();
        const existing = casePaths.get(key);
        if (existing && existing !== prefix) throw new Error('大小写或 Unicode 路径冲突: ' + path);
        casePaths.set(key, prefix);
        if (i < segments.length && ((locals.has(prefix) && !locals.get(prefix)!.isFolder) ||
            (remotes.has(prefix) && !remotes.get(prefix)!.isFolder))) throw new Error('文件与目录类型冲突: ' + prefix);
      }
    }
    paths.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
    const nonEmptyRemoteFolders = new Set<string>();
    for (const path of remotes.keys()) {
      const parts = path.split('/');
      for (let i = 1; i < parts.length; i++) nonEmptyRemoteFolders.add(parts.slice(0, i).join('/'));
    }
    for (const path of paths) {
      this.reader.assertCurrent();
      const local = locals.get(path), remote = remotes.get(path);
      const folder = !!(local?.isFolder || remote?.isFolder);
      const excluded = folder ? SyncFileFilter.shouldExcludeDirectory(path, settings)
        : SyncFileFilter.shouldExcludeFile({ path }, settings);
      if (excluded || (!local && !remote)) {
        delete plan.history[path];
        continue;
      }
      if (folder) {
        if ((local && !local.isFolder) || (remote && !remote.isFolder)) throw new Error('文件与目录类型冲突: ' + path);
        delete plan.history[path];
        if (local && !remote && upload && type !== 'github') plan.remoteFolders.push(SyncPathUtils.joinPaths(base, path));
        if (remote && !local && download && !nonEmptyRemoteFolders.has(path)) plan.localFolders.push(path);
        continue;
      }

      try {
        const previous = previousHistory[path];
        const localHash = local ? await this.reader.localHash(path) : undefined;
        if (settings.syncMode === 'incremental' && !settings.encryption.enabled && localHash && remote &&
            remote.etag && !remote.etag.startsWith('W/') && previous?.remoteRevision === remote.etag &&
            previous.localHash === localHash && previous.remoteHash === localHash) {
          plan.unchanged++;
          continue;
        }
        const unchangedRevision = settings.syncMode === 'incremental' && !settings.encryption.enabled && remote?.etag &&
          !remote.etag.startsWith('W/') && previous?.remoteRevision === remote.etag;
        const hashes = remote ? unchangedRevision && previous
          ? { remoteHash: previous.remoteHash, plainHash: previous.remoteHash }
          : await this.reader.remoteHashes(remote) : undefined;
        const remoteHash = hashes?.remoteHash, plainHash = hashes?.plainHash;
        if (localHash && remoteHash && localHash === plainHash) {
          plan.history[path] = { localHash, remoteHash, remoteRevision: remote!.etag };
          plan.unchanged++;
          continue;
        }
        const comparison: FileComparison = { path, remote, localHash, remoteHash, previousRevision: previous?.remoteRevision };
        const localChanged = !previous || localHash !== previous.localHash;
        const remoteChanged = !previous || remoteHash !== previous.remoteHash;
        if (local && !remote && download && settings.deleteLocalExtraFiles && settings.enabledProviders.length === 1 &&
            previous && !localChanged && provider.supportsLocalDeletion !== false &&
            (!provider.confirmRemoteDeletion || !!previous.remoteRevision)) {
          plan.actions.push({ ...comparison, kind: 'deleteLocal', backup: false });
          continue;
        }
        if (remote && !local && upload && settings.deleteRemoteExtraFiles && previous && !remoteChanged &&
            (!previous.remoteRevision || remote.etag === previous.remoteRevision)) {
          provider.assertWritable?.(remote.etag);
          plan.actions.push({ ...comparison, kind: 'deleteRemote', backup: false });
          continue;
        }
        let send = false;
        if (local && !remote) send = upload;
        else if (!local && remote) send = false;
        else if (!download) send = true;
        else if (!upload) send = false;
        else if (localChanged && !remoteChanged) send = true;
        else if (remoteChanged && !localChanged) send = false;
        else if (settings.conflictPolicy === 'keepLocal') send = true;
        else if (settings.conflictPolicy === 'keepRemote') send = false;
        else {
          const modified = type === 'github' ? (await provider.getFileMetadata(remote!.path)).modifiedTime : remote!.modifiedTime;
          if (!Number.isFinite(modified.getTime())) throw new Error('远程文件时间无效，请手动处理冲突');
          send = local!.mtime > modified.getTime();
        }
        if (send && upload && local) {
          provider.assertWritable?.(remote ? remote.etag : null);
          plan.actions.push({ ...comparison, kind: 'upload', backup: !!remote && (remoteChanged || !previous || !download || type === 'gdrive' || type === 'icloud' ||
            (type === 'onedrive' && local.size > 10 * 1024 * 1024 - 64)) });
        } else if (!send && download && remote) {
          plan.actions.push({ ...comparison, kind: 'download', backup: !!local });
        }
      } catch (error) {
        const contextual = new Error(path + ': ' + (error.message || error));
        throw Object.assign(contextual, { code: error.code, path });
      }
    }
    if (provider.moveFile && !settings.encryption.enabled) this.combineMoves(plan, previousHistory);
    if (!settings.encryption.enabled) this.combineLocalMoves(plan, previousHistory, provider);
    // A provider requiring explicit deletion evidence must still confirm every
    // remaining absence; a known same-item move is handled separately.
    for (const action of plan.actions) if (action.kind === 'deleteLocal') {
      this.reader.assertCurrent();
      try { await provider.confirmRemoteDeletion?.(action.previousRevision); }
      catch (error) { throw Object.assign(new Error(action.path + ': ' + (error.message || error)), { code: error.code, path: action.path }); }
    }
    this.reader.assertCurrent();
    return plan;
  }

  private combineMoves(plan: SyncPlan, history: SyncHistory) {
    const sources = new Map<string, SyncAction[]>(), destinations = new Map<string, SyncAction[]>();
    const append = (map: Map<string, SyncAction[]>, hash: string, action: SyncAction) => {
      const items = map.get(hash) || [];
      items.push(action); map.set(hash, items);
    };
    for (const action of plan.actions) {
      if (action.kind === 'deleteRemote' && action.remote?.etag && action.remoteHash && history[action.path]?.remoteRevision === action.remote.etag &&
          history[action.path]?.localHash === action.remoteHash) append(sources, action.remoteHash, action);
      if (action.kind === 'upload' && !action.remote && !history[action.path] && action.localHash) append(destinations, action.localHash, action);
    }
    const removed = new Set<SyncAction>();
    for (const [hash, matches] of destinations) {
      const old = sources.get(hash);
      if (matches.length !== 1 || old?.length !== 1) continue;
      const destination = matches[0], source = old[0];
      destination.kind = 'moveRemote'; destination.source = source; destination.backup = true;
      removed.add(source);
    }
    plan.actions = plan.actions.filter(action => !removed.has(action));
  }

  private combineLocalMoves(plan: SyncPlan, history: SyncHistory, provider: StorageProvider) {
    const sources = new Map<string, SyncAction[]>(), destinations = new Map<string, SyncAction[]>();
    const append = (map: Map<string, SyncAction[]>, hash: string, action: SyncAction) => {
      const values = map.get(hash) || []; values.push(action); map.set(hash, values);
    };
    for (const action of plan.actions) {
      if (action.kind === 'deleteLocal' && action.localHash && history[action.path]?.remoteHash === action.localHash) append(sources, action.localHash, action);
      if (action.kind === 'download' && !action.localHash && !history[action.path] && action.remoteHash && action.remote?.etag) append(destinations, action.remoteHash, action);
    }
    const removed = new Set<SyncAction>();
    for (const [hash, matches] of destinations) {
      const old = sources.get(hash);
      if (matches.length !== 1 || old?.length !== 1) continue;
      const source = old[0], target = matches[0];
      if (provider.confirmRemoteDeletion && (!source.previousRevision || !target.remote?.etag ||
          !provider.sameRemoteItem?.(source.previousRevision, target.remote.etag))) continue;
      target.kind = 'moveLocal'; target.source = source; target.backup = true;
      removed.add(source);
    }
    plan.actions = plan.actions.filter(action => !removed.has(action));
  }
}
