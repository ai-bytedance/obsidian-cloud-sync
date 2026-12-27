const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

// Run the production TypeScript modules with an in-memory Obsidian adapter.
const cache = new Map();
const logger = { info() {}, debug() {}, warning() {}, error() {} };
const obsidian = { normalizePath: value => value.replace(/\/$/, ''), Modal: class {}, TFile: class {}, TFolder: class {}, Platform: { isDesktopApp: true }, FileSystemAdapter: class { constructor(base) { this.base = base; } getBasePath() { return this.base; } } };
function load(file) {
  file = path.resolve(__dirname, '..', file);
  if (cache.has(file)) return cache.get(file).exports;
  const mod = { exports: {} };
  cache.set(file, mod);
  const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
  }).outputText;
  function resolve(id) {
    if (id === 'obsidian') return obsidian;
    if (id === '@services/network/network-service') return {
      NetworkService: { getInstance: () => ({ shouldSync: () => true, addNetworkStatusListener() {}, removeNetworkStatusListener() {} }) }
    };
    if (id.startsWith('.')) return load(path.resolve(path.dirname(file), id) + '.ts');
    const alias = id.match(/^@(src|models|providers|services|components)\/(.*)$/);
    if (alias) return load('src/' + (alias[1] === 'src' ? '' : alias[1] === 'components' ? 'ui/components/' : alias[1] + '/') + alias[2] + '.ts');
    return require(id);
  }
  new Function('require', 'module', 'exports', source)(resolve, mod, mod.exports);
  return mod.exports;
}

const { DEFAULT_SETTINGS } = load('src/models/plugin-settings.ts');
const { AESCryptoService } = load('src/services/crypto/aes-crypto-service.ts');
const { SyncPathUtils } = load('src/utils/sync-path-utils.ts');
const { SyncFileFilter } = load('src/utils/sync-file-filter.ts');
const { createSettingsDraft } = load('src/ui/components/settings-draft.ts');
const { writeVerifiedFile } = load('src/core/local-file-writer.ts');
const { compareLines } = load('src/ui/components/text-diff.ts');
const { contentHash } = load('src/core/sync-history.ts');
const { gitBlobSha, encodeGitHubPath } = load('src/providers/github/github-utils.ts');
const { GitHubProvider } = load('src/providers/github/github-provider.ts');
const { StorageProviderError } = load('src/providers/common/storage-provider.ts');
const { SyncSession } = load('src/core/sync-session.ts');
const { SettingsManager } = load('src/core/settings-manager.ts');
const { ProviderManager } = load('src/core/provider-manager.ts');
const { SyncManager } = load('src/core/sync-manager.ts');
const { AutoSyncManager } = load('src/core/auto-sync-manager.ts');
const { SyncHistoryStore } = load('src/core/sync-history.ts');
const { GenericWebDAVVendor } = load('src/providers/webdav/vendors/generic-vendor.ts');
const { parseFileInfoFromResponse } = load('src/providers/webdav/webdav-parsers.ts');
const { GoogleDriveProvider } = load('src/providers/cloud/google-drive-provider.ts');
const { OneDriveProvider } = load('src/providers/cloud/onedrive-provider.ts');
const { ICloudProvider } = load('src/providers/cloud/icloud-provider.ts');
const { LogService } = load('src/services/log/log-service.ts');
const { SyncEngine } = load('src/core/sync-engine.ts');
const { HttpRequest } = load('src/providers/common/http-request.ts');
const { refreshAccessToken } = load('src/services/network/oauth-token-service.ts');
const { createAuthorizationRequest, parseAuthorizationCallback, exchangeAuthorizationCode, OAuthLogin } = load('src/services/network/oauth-login.ts');
const { incrementalSnapshot } = load('src/providers/common/remote-snapshot.ts');
const { RemoteSnapshotStore } = load('src/core/remote-snapshot-store.ts');
const { ConflictStore } = load('src/core/conflict-store.ts');
const { TaskHistory, emptyCounts } = load('src/core/task-history.ts');
const { LocalHashCache } = load('src/core/local-hash-cache.ts');
const { effectiveSettings, scheduledProviders } = load('src/core/provider-policy.ts');
const { MicrosoftDeviceOAuth } = load('src/services/network/device-oauth.ts');
const { UploadSessionCache } = load('src/providers/cloud/upload-session-cache.ts');
const { CredentialStore } = load('src/services/crypto/local-credentials.ts');
const { SyncPlanner } = load('src/core/sync-plan.ts');

const bytes = text => new TextEncoder().encode(text).buffer;
const decode = value => new TextDecoder().decode(value);

function harness() {
  const settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  settings.setupConfirmed = true;
  settings.providerSettings.github = { repository: 'example/vault', token: 'mock', branch: 'main', syncPath: '' };
  settings.enabledProviders = ['github'];
  const local = new Map();
  const remote = new Map();
  const folders = new Set(['.obsidian', '.obsidian/plugins', '.obsidian/plugins/cloud-sync']);
  const adapter = {
    exists: async p => local.has(p) || folders.has(p),
    read: async p => decode(local.get(p)),
    readBinary: async p => {
      if (!local.has(p)) throw new Error('missing: ' + p);
      return local.get(p).slice(0);
    },
    write: async (p, value) => local.set(p, bytes(value)),
    writeBinary: async (p, value) => local.set(p, value.slice(0)),
    mkdir: async p => folders.add(p),
    remove: async p => local.delete(p),
    trashLocal: async p => local.delete(p),
    rename: async (p, to) => {
      if (!local.has(p)) throw new Error('missing rename source');
      local.set(to, local.get(p));
      local.delete(p);
    }
  };
  const plugin = {
    settings, app: { vault: { adapter, configDir: '.obsidian' }, loadLocalStorage: () => null, saveLocalStorage() {} }, cryptoService: new AESCryptoService(),
    logService: { getModuleLogger: () => logger, setLogLevel() {} }, notificationManager: { show() {}, clear() {} },
    saveData: async () => {}, syncInProgress: false
  };
  let uploads = 0, downloads = 0;
  const fileInfo = async (p, content) => ({
    path: p, name: p.split('/').pop(), isFolder: false, size: content.byteLength,
    modifiedTime: new Date(2000), etag: await gitBlobSha(content)
  });
  const provider = {
    getSyncIdentity: () => JSON.stringify([settings.providerSettings.github.repository, settings.providerSettings.github.branch]),
    downloadFileContent: async p => { downloads++; return remote.get(p).slice(0); },
    uploadFile: async (p, content, expected) => {
      const actual = remote.has(p) ? await gitBlobSha(remote.get(p)) : null;
      assert.equal(actual, expected);
      uploads++;
      remote.set(p, content.slice(0));
    },
    deleteFile: async (p, expected) => {
      assert.equal(await gitBlobSha(remote.get(p)), expected);
      remote.delete(p);
    },
    getFileMetadata: async p => {
      if (!remote.has(p)) throw new StorageProviderError('missing', 'NOT_FOUND');
      return fileInfo(p, remote.get(p));
    }
  };
  async function sync(direction = 'bidirectional', review) {
    const locals = Array.from(local).filter(([p]) => !p.startsWith('.')).map(([p, value]) => ({
      path: p, isFolder: false, mtime: 1000, size: value.byteLength
    }));
    const remotes = await Promise.all(Array.from(remote, ([p, value]) => fileInfo(p, value)));
    await new SyncSession(plugin, direction).sync(provider, locals, remotes, 'github', settings, undefined, undefined, false, undefined, review);
  }
  return { plugin, settings, local, remote, provider, sync, adapter, uploads: () => uploads, downloads: () => downloads };
}

test('incremental download preserves unchanged files even when deletion is enabled', async () => {
  const h = harness();
  h.settings.deleteLocalExtraFiles = true;
  h.local.set('same.md', bytes('same'));
  h.remote.set('same.md', bytes('same'));
  h.local.set('new.md', bytes('new'));
  await h.sync('downloadOnly');
  await h.sync('downloadOnly');
  assert.equal(decode(h.local.get('same.md')), 'same');
  assert.equal(decode(h.local.get('new.md')), 'new');
});

test('bidirectional sync propagates changes and avoids duplicate GitHub uploads', async () => {
  const h = harness();
  h.local.set('nested/test.md', bytes('first'));
  await h.sync();
  assert.equal(decode(h.remote.get('nested/test.md')), 'first');
  const downloads = h.downloads();
  await h.sync();
  assert.equal(h.uploads(), 1);
  assert.equal(h.downloads(), downloads);
  h.remote.set('nested/test.md', bytes('remote change'));
  await h.sync();
  assert.equal(decode(h.local.get('nested/test.md')), 'remote change');
  h.local.set('nested/test.md', bytes('local change'));
  await h.sync();
  assert.equal(decode(h.remote.get('nested/test.md')), 'local change');
});

test('first sync preserves both versions of a conflict', async () => {
  const h = harness();
  h.local.set('note.md', bytes('older'));
  h.remote.set('note.md', bytes('newer'));
  await h.sync();
  assert.equal(decode(h.local.get('note.md')), 'newer');
  assert.ok([...h.local].some(([p, v]) => p.startsWith('.cloud-sync-conflicts/') && decode(v) === 'older'));
});

test('verified local write preserves original when staging or publishing fails', async () => {
  const h = harness(), old = bytes('original'), fresh = bytes('remote');
  h.local.set('a.md', old);
  const write = h.adapter.writeBinary;
  const rename = h.adapter.rename;
  h.adapter.writeBinary = async (p, value) => write(p, p.endsWith('.tmp') ? bytes('corrupted') : value);
  await assert.rejects(writeVerifiedFile(h.adapter, 'a.md', fresh, await contentHash(fresh), await contentHash(old), () => {}, async () => {}), /暂存文件校验失败/);
  assert.equal(decode(h.local.get('a.md')), 'original');
  h.adapter.writeBinary = write;
  h.adapter.rename = async (p, q) => { if (p.endsWith('.tmp')) throw new Error('publish failed'); return rename(p, q); };
  await assert.rejects(writeVerifiedFile(h.adapter, 'a.md', fresh, await contentHash(fresh), await contentHash(old), () => {}, async () => {}), /publish failed/);
  assert.equal(decode(h.local.get('a.md')), 'original');
  assert.deepEqual([...h.local.keys()], ['a.md']);
});

test('invalid filter aborts preflight and literal bracket filenames remain literal', async () => {
  const h = harness();
  h.local.set('note.md', bytes('new'));
  h.settings.ignoreFiles = ['/[invalid/'];
  await assert.rejects(h.sync(), /无效过滤规则/);
  assert.equal(h.uploads(), 0);
  assert.equal(h.settings.ignoreFiles[0], '/[invalid/');
  h.settings.ignoreFiles = ['draft [1].md'];
  assert.equal(SyncFileFilter.shouldExcludeFile({ path: 'draft [1].md' }, h.settings), true);
  assert.equal(SyncFileFilter.shouldExcludeFile({ path: 'draft 1.md' }, h.settings), false);
  assert.match(SyncFileFilter.fileReason({ path: '.obsidian/settings.json' }, h.settings), /配置目录/);
});

test('settings draft merges changed leaves without restoring stale OAuth or unrelated settings', async () => {
  const h = harness();
  h.plugin.saveSettings = async next => { h.plugin.settings = JSON.parse(JSON.stringify(next)); };
  const draft = createSettingsDraft(h.plugin);
  h.plugin.settings.providerSettings.gdrive.accessToken = 'fresh';
  draft.settings.providerSettings.github.branch = 'work';
  await draft.save();
  assert.equal(h.plugin.settings.providerSettings.gdrive.accessToken, 'fresh');
  h.plugin.settings.providerSettings.github.branch = 'background-edit';
  draft.settings.debugMode = true;
  await draft.save();
  assert.equal(h.plugin.settings.providerSettings.github.branch, 'background-edit');
  assert.equal(h.plugin.settings.debugMode, true);
  draft.dispose();
  await assert.rejects(draft.save(), /页面已更新/);
});

test('sync preview cancellation performs no writes or checkpoints and large deletion requires approval', async () => {
  const h = harness();
  for (let i = 0; i < 6; i++) h.local.set('note-' + i + '.md', bytes('content-' + i));
  await assert.rejects(h.sync('bidirectional', async plan => { assert.equal(plan.actions.length, 6); return false; }), /已取消/);
  assert.equal(h.uploads(), 0);
  assert.equal([...h.local.keys()].some(p => p.endsWith('sync-history.json')), false);
  await h.sync();
  h.settings.deleteRemoteExtraFiles = true;
  h.settings.deleteLocalExtraFiles = true;
  for (let i = 0; i < 6; i++) h.local.delete('note-' + i + '.md');
  await assert.rejects(h.sync(), /批量删除/);
  assert.equal(h.remote.size, 6);
  await h.sync('bidirectional', async plan => { assert.equal(plan.deletionWarning, true); assert.equal(plan.actions.filter(a => a.kind === 'deleteRemote').length, 6); return true; });
  assert.equal(h.remote.size, 0);
});

test('selected cloud tasks keep separate results and never silently enable an unavailable target', async () => {
  const h = harness();
  h.settings.enabledProviders = ['github', 'webdav'];
  h.plugin.ensureProvidersInitialized = async selected => { assert.deepEqual(selected, ['webdav']); return true; };
  h.plugin.syncEngine = { performSync: async (_, guard, event, selected) => {
    guard(); assert.deepEqual(selected, ['webdav']);
    event({ kind: 'progress', provider: 'webdav', message: 'test' });
    event({ kind: 'plan', provider: 'webdav', total: 1 });
    event({ kind: 'action', provider: 'webdav', action: 'download', count: 1 });
    event({ kind: 'done', provider: 'webdav' });
  } };
  const manager = new SyncManager(h.plugin, h.plugin.notificationManager);
  assert.equal(await manager.manualSync(true, ['onedrive']), false);
  assert.equal(await manager.manualSync(true, ['webdav']), true);
  const [task] = await new TaskHistory(h.plugin).list();
  assert.deepEqual(task.providers, ['webdav']);
  assert.equal(task.results[0].outcome, 'success');
  assert.equal(task.results[0].counts.download, 1);
});

test('files edited while a preview is open are rejected before any upload', async () => {
  const h = harness();
  h.local.set('a.md', bytes('a'));
  h.local.set('z.md', bytes('z'));
  await assert.rejects(h.sync('bidirectional', async () => { h.local.set('z.md', bytes('edited')); return true; }), /发生变化/);
  assert.equal(h.uploads(), 0);
});

test('only previously synchronized and unchanged files can be deleted', async () => {
  const h = harness();
  h.settings.deleteLocalExtraFiles = true;
  h.settings.deleteRemoteExtraFiles = true;
  h.local.set('local.md', bytes('local'));
  h.remote.set('remote.md', bytes('remote'));
  await h.sync();
  assert.ok(h.remote.has('local.md'));
  assert.ok(h.local.has('remote.md'));
  h.local.delete('local.md');
  h.remote.delete('remote.md');
  await h.sync();
  assert.equal(h.remote.has('local.md'), false);
  assert.equal(h.local.has('remote.md'), false);
});

test('edited copy survives a deletion on the other device', async () => {
  const h = harness();
  h.settings.deleteLocalExtraFiles = true;
  h.local.set('note.md', bytes('old'));
  await h.sync();
  h.remote.delete('note.md');
  h.local.set('note.md', bytes('edited'));
  await h.sync();
  assert.equal(decode(h.remote.get('note.md')), 'edited');
});

test('filtering and path mapping preserve separate attachment locations', async () => {
  const h = harness();
  h.settings.ignoreFolders = ['private'];
  h.settings.ignoreFiles = ['ignored.md'];
  assert.equal(SyncFileFilter.shouldExcludeFile({ path: 'private/nested/a.md' }, h.settings), true);
  h.local.set('private/local.md', bytes('secret'));
  h.remote.set('ignored.md', bytes('ignored'));
  await h.sync();
  assert.equal(h.remote.has('private/local.md'), false);
  assert.equal(h.local.has('ignored.md'), false);
  assert.notEqual(SyncPathUtils.joinPaths('notes/assets', 'images/a.png'), SyncPathUtils.joinPaths('notes/assets', 'assets/a.png'));
  assert.throws(() => SyncPathUtils.mapRemotePathToLocal('outside/a.md', 'notes'));
  assert.throws(() => SyncPathUtils.joinPaths('notes', '../escape.md'));
  assert.equal(encodeGitHubPath('a/# b?.md'), 'a/%23%20b%3F.md');
});

test('upload failure is reported and no deletion occurs for unrelated new files', async () => {
  const h = harness();
  h.local.set('test.md', bytes('test'));
  h.settings.deleteRemoteExtraFiles = true;
  h.remote.set('other.md', bytes('keep'));
  h.provider.uploadFile = async () => { throw new Error('mock failure'); };
  await assert.rejects(h.sync('uploadOnly'), /mock failure/);
  assert.ok(h.remote.has('other.md'));
});

test('delete operations wait until all transfers succeed', async () => {
  const h = harness();
  h.settings.deleteRemoteExtraFiles = true;
  h.local.set('delete.md', bytes('old'));
  await h.sync();
  h.local.delete('delete.md');
  h.local.set('new.md', bytes('new'));
  h.provider.uploadFile = async () => { throw new Error('mock upload failure'); };
  await assert.rejects(h.sync(), /mock upload failure/);
  assert.ok(h.remote.has('delete.md'));
});

test('unique unchanged rename becomes a verified move only with deletion propagation enabled', async () => {
  const h = harness();
  h.local.set('old.md', bytes('same bytes'));
  await h.sync();
  h.local.delete('old.md');
  h.local.set('nested/new.md', bytes('same bytes'));
  let moves = 0;
  h.provider.moveFile = async (from, to, revision) => {
    assert.equal(await gitBlobSha(h.remote.get(from)), revision);
    assert.equal(h.remote.has(to), false);
    h.remote.set(to, h.remote.get(from)); h.remote.delete(from); moves++;
    return true;
  };
  await assert.rejects(h.sync('bidirectional', async plan => {
    assert.equal(plan.actions.some(a => a.kind === 'moveRemote'), false); return false;
  }), /已取消/);
  h.settings.deleteRemoteExtraFiles = true;
  await h.sync('bidirectional', async plan => {
    assert.deepEqual(plan.actions.map(a => [a.kind, a.from, a.path]), [['moveRemote', 'old.md', 'nested/new.md']]); return true;
  });
  assert.equal(moves, 1);
  assert.equal(h.uploads(), 1);
  assert.equal(h.remote.has('old.md'), false);
  assert.equal(decode(h.remote.get('nested/new.md')), 'same bytes');
  await h.sync();
  assert.equal(moves, 1);
});

test('ambiguous rename candidates never invoke native move', async () => {
  const h = harness();
  h.settings.deleteRemoteExtraFiles = true;
  h.local.set('a.md', bytes('same')); h.local.set('b.md', bytes('same'));
  await h.sync();
  h.local.delete('a.md'); h.local.delete('b.md'); h.local.set('new.md', bytes('same'));
  h.provider.moveFile = async () => assert.fail('ambiguous move');
  await assert.rejects(h.sync('bidirectional', async plan => { assert.equal(plan.actions.some(a => a.kind === 'moveRemote'), false); return false; }), /已取消/);
  assert.equal(h.remote.size, 2);
});

test('known cloud-file identity permits a reverse rename without treating it as a trash deletion', async () => {
  const h = harness();
  h.settings.deleteLocalExtraFiles = true;
  h.local.set('old.md', bytes('same'));
  await h.sync();
  h.remote.set('new.md', h.remote.get('old.md')); h.remote.delete('old.md');
  h.provider.confirmRemoteDeletion = async () => assert.fail('known move is not a trash deletion');
  h.provider.sameRemoteItem = (a, b) => a === b;
  await h.sync('bidirectional', async plan => {
    assert.deepEqual(plan.actions.map(a => [a.kind, a.from, a.path]), [['moveLocal', 'old.md', 'new.md']]); return true;
  });
  assert.equal(h.local.has('old.md'), false);
  assert.equal(decode(h.local.get('new.md')), 'same');
});

test('failed native move never falls back to an unsafe second mutation', async () => {
  const h = harness();
  h.settings.deleteRemoteExtraFiles = true;
  h.local.set('old.md', bytes('same')); await h.sync();
  h.local.delete('old.md'); h.local.set('new.md', bytes('same'));
  h.provider.moveFile = async () => { throw new Error('ambiguous network result'); };
  await assert.rejects(h.sync(), /ambiguous network result/);
  assert.equal(h.uploads(), 1);
  assert.equal(h.remote.has('old.md'), true);
  const state = await new SyncHistoryStore(h.plugin).load(JSON.stringify(['github', h.provider.getSyncIdentity(), '']));
  assert.deepEqual(state.pending.sort(), ['new.md', 'old.md']);
});

test('AES-GCM round trip and authentication protect both text and binary', async () => {
  const crypto = new AESCryptoService();
  const key = crypto.generateKey();
  assert.ok(crypto.validateKey(key));
  const data = new Uint8Array([0, 255, 1, 128, 0, 20]).buffer;
  const encrypted = await crypto.encrypt(data, key);
  assert.deepEqual(await crypto.decrypt(encrypted, key), data);
  await assert.rejects(crypto.decrypt(encrypted, 'different-password'), /解密失败/);
  const tampered = new Uint8Array(encrypted.slice(0));
  tampered[tampered.length - 1] ^= 1;
  await assert.rejects(crypto.decrypt(tampered.buffer, key), /解密失败/);
});

test('encryption failure never uploads plaintext; wrong key never overwrites local content', async () => {
  const h = harness();
  h.settings.encryption = { enabled: true, key: 'short' };
  h.local.set('note.md', bytes('secret'));
  await assert.rejects(h.sync(), /密钥/);
  assert.equal(h.uploads(), 0);
  h.settings.encryption.key = '1234567890abcdef';
  await h.sync();
  assert.ok(AESCryptoService.isEncrypted(h.remote.get('note.md')));
  h.settings.encryption.key = 'wrong-password-123';
  await assert.rejects(h.sync(), /解密失败/);
  assert.equal(decode(h.local.get('note.md')), 'secret');
});

test('encrypted binary files download exactly and cannot silently downgrade', async () => {
  const h = harness();
  h.settings.encryption = { enabled: true, key: '1234567890abcdef' };
  const original = new Uint8Array([0, 3, 255, 128]).buffer;
  h.local.set('attachment.unknown', original);
  await h.sync();
  h.local.delete('attachment.unknown');
  await h.sync();
  assert.deepEqual(h.local.get('attachment.unknown'), original);
  h.settings.encryption.enabled = false;
  await assert.rejects(h.sync(), /此前已加密/);
  assert.deepEqual(h.local.get('attachment.unknown'), original);
});

test('remote deletion cannot remove local files while multiple clouds are enabled', async () => {
  const h = harness();
  h.settings.deleteLocalExtraFiles = true;
  h.local.set('note.md', bytes('keep'));
  await h.sync();
  h.remote.delete('note.md');
  h.settings.enabledProviders.push('webdav');
  await h.sync();
  assert.equal(decode(h.local.get('note.md')), 'keep');
});

test('settings changes target the new repository and disabling never reactivates GitHub', async () => {
  const h = harness();
  const manager = new ProviderManager(h.plugin);
  const settings = new SettingsManager(h.plugin);
  settings.setDependencies({ updateAutoSyncStatus() {} }, manager);
  await manager.initializeProviders();
  const changed = JSON.parse(JSON.stringify(h.settings));
  changed.providerSettings.github.repository = 'example/new';
  await settings.saveSettings(changed);
  assert.equal(manager.getProviders().get('github').config.repository, 'example/new');
  changed.enabledProviders = [];
  await settings.saveSettings(changed);
  assert.equal(await manager.ensureProvidersInitialized(), false);
  assert.equal(manager.getProviders().size, 0);
  assert.equal(h.plugin.settings.enabledProviders.length, 0);
});


test('GitHub metadata-only file response downloads and verifies raw bytes', async () => {
  const h = harness();
  const provider = new GitHubProvider(h.settings.providerSettings.github);
  provider.status = 'connected';
  const data = new Uint8Array([0, 1, 255, 128]).buffer;
  provider.client.getFile = async () => ({ path: 'file.bin', encoding: 'none', content: '', size: 4, sha: await gitBlobSha(data) });
  provider.client.getRawFile = async () => data;
  assert.deepEqual(await provider.downloadFileContent('file.bin'), data);
  provider.client.getRawFile = async () => new ArrayBuffer(0);
  await assert.rejects(provider.downloadFileContent('file.bin'), /不完整/);
});

test('GitHub truncated tree falls back to individual subtrees', async () => {
  const h = harness();
  const provider = new GitHubProvider(h.settings.providerSettings.github);
  provider.status = 'connected';
  provider.client.getTree = async (ref, recursive = true) => recursive ? { truncated: true, tree: [] }
    : { truncated: false, tree: ref === 'main'
      ? [{ path: 'notes', type: 'tree', mode: '040000', sha: 'folder' }]
      : [{ path: 'a.md', type: 'blob', mode: '100644', sha: 'file', size: 1 }] };
  const files = await provider.listFiles('notes');
  assert.equal(files.length, 1);
  assert.equal(files[0].path, 'notes/a.md');
});

test('WebDAV native move requires a source ETag and refuses destination overwrite', async () => {
  const provider = new GenericWebDAVVendor({ ...DEFAULT_SETTINGS.providerSettings.webdav, serverUrl: 'https://example.test/dav/' });
  provider.status = 'connected';
  let status = 201;
  obsidian.requestUrl = async req => {
    assert.equal(req.method, 'MOVE');
    assert.equal(req.url, 'https://example.test/dav/notes/a.md');
    assert.equal(req.headers.Destination, 'https://example.test/dav/other/b.md');
    assert.equal(req.headers.Overwrite, 'F');
    assert.equal(req.headers['If-Match'], '"version"');
    return { status, headers: {} };
  };
  assert.equal(await provider.moveFile('notes/a.md', 'other/b.md', '"version"'), true);
  status = 412;
  await assert.rejects(provider.moveFile('notes/a.md', 'other/b.md', '"version"'), /412/);
  status = 405;
  assert.equal(await provider.moveFile('notes/a.md', 'other/b.md', '"version"'), false);
  await assert.rejects(provider.moveFile('notes/a.md', 'other/b.md', 'W/"version"'), /强 ETag/);
});

test('cloud native move uses metadata revisions and validates the requested parent', async () => {
  const google = new GoogleDriveProvider({ ...DEFAULT_SETTINGS.providerSettings.gdrive, accessToken: 'mock' });
  const one = new OneDriveProvider({ ...DEFAULT_SETTINGS.providerSettings.onedrive, accessToken: 'mock' });
  let requests = 0, strong = true;
  obsidian.requestUrl = async req => {
    requests++;
    const url = new URL(req.url);
    if (req.method === 'GET') {
      if (url.origin === 'https://www.googleapis.com') return { status: 200, json: { id: 'file', name: 'a.md', version: '1', parents: ['old'], trashed: false }, headers: strong ? { ETag: '"old"' } : {} };
      return { status: 200, json: { id: 'file', name: 'a.md', eTag: '"old"', parentReference: { id: 'old' }, file: {} }, headers: {} };
    }
    assert.equal(req.method, 'PATCH');
    assert.equal(req.headers['If-Match'], '"old"');
    const body = JSON.parse(req.body);
    assert.equal(body.name, 'b.md');
    if (url.origin === 'https://www.googleapis.com') {
      assert.equal(url.searchParams.get('addParents'), 'new'); assert.equal(url.searchParams.get('removeParents'), 'old');
      return { status: 200, json: { id: 'file', name: 'b.md', parents: ['new'] }, headers: {} };
    }
    assert.equal(body.parentReference.id, 'new');
    return { status: 200, json: { id: 'file', name: 'b.md', parentReference: { id: 'new' } }, headers: {} };
  };
  assert.equal(await google.moveItem({ id: 'file', name: 'a.md', revision: 'file:1' }, 'old', 'new', 'b.md'), true);
  assert.equal(await one.moveItem({ id: 'file', name: 'a.md', revision: '"old"' }, 'old', 'new', 'b.md'), true);
  strong = false;
  assert.equal(await google.moveItem({ id: 'file', name: 'a.md', revision: 'file:1' }, 'old', 'new', 'b.md'), false);
  assert.equal(requests, 5);
  await assert.rejects(one.moveItem({ id: 'file', name: 'a.md', revision: '"wrong"' }, 'old', 'new', 'b.md'), /移动源已变化/);
});

test('WebDAV sends conditional writes and preserves arbitrary binary files', async () => {
  const h = harness();
  const provider = new GenericWebDAVVendor({ ...h.settings.providerSettings.webdav, serverUrl: 'https://example.test/dav/' }, {});
  provider.status = 'connected';
  provider.ensureDirectoryExists = async () => {};
  const requests = [];
  const data = new Uint8Array([255, 0, 17, 128]).buffer;
  obsidian.requestUrl = async request => {
    requests.push(request);
    return { status: 200, arrayBuffer: data, headers: {} };
  };
  await provider.uploadFile('notes/a #?.dat', data, null);
  await provider.uploadFile('notes/a #?.dat', data, '"etag"');
  assert.equal(requests[0].url, 'https://example.test/dav/notes/a%20%23%3F.dat');
  assert.equal(requests[0].headers['If-None-Match'], '*');
  assert.equal(requests[1].headers['If-Match'], '"etag"');
  assert.deepEqual(await provider.downloadFileContent('notes/a #?.dat'), data);
  await provider.deleteFile('notes/a #?.dat', '"etag"');
  assert.equal(requests.at(-1).headers['If-Match'], '"etag"');
});

test('WebDAV fails a recursive listing if any directory cannot be read', async () => {
  const h = harness();
  const provider = new GenericWebDAVVendor(h.settings.providerSettings.webdav, {});
  provider.listFiles = async p => {
    if (p === '/') return [{ path: '/sub', isFolder: true }];
    throw new Error('mock listing failure');
  };
  const original = global.setTimeout;
  try {
    global.setTimeout = callback => { queueMicrotask(callback); return 1; };
    await assert.rejects(provider.listFilesManualRecursive('/'), /mock listing failure/);
  } finally {
    global.setTimeout = original;
  }
});

test('WebDAV malformed responses fail instead of becoming an empty file list', () => {
  const original = global.DOMParser;
  try {
    global.DOMParser = class {
      parseFromString() {
        return { getElementsByTagName: () => [{}] };
      }
    };
    assert.throws(() => parseFileInfoFromResponse('<invalid', 'https://example.test/dav/', '/'), /XML/);
  } finally {
    global.DOMParser = original;
  }
});

test('manual sync holds its lock until the actual work finishes', async () => {
  const h = harness();
  let release;
  h.plugin.ensureProvidersInitialized = async () => true;
  h.plugin.syncEngine = { performSync: () => new Promise(resolve => { release = resolve; }) };
  const manager = new SyncManager(h.plugin, h.plugin.notificationManager);
  const running = manager.manualSync();
  await Promise.resolve();
  assert.equal(await manager.manualSync(), false);
  assert.equal(h.plugin.syncInProgress, true);
  release();
  assert.equal(await running, true);
  assert.equal(h.plugin.syncInProgress, false);
});

test('auto-sync interval changes replace timer, and disabling stops it', () => {
  const h = harness();
  const auto = new AutoSyncManager(h.plugin, h.plugin.notificationManager);
  h.settings.enableSync = true;
  h.settings.syncInterval = 5;
  try {
    auto.updateAutoSyncStatus();
    const original = auto.intervalId;
    assert.ok(original);
    h.settings.syncInterval = 1;
    auto.updateAutoSyncStatus();
    assert.notEqual(original, auto.intervalId);
    assert.equal(auto.scheduledInterval, 1);
    h.settings.enableSync = false;
    auto.updateAutoSyncStatus();
    assert.equal(auto.intervalId, null);
  } finally {
    auto.stopAutoSync(false);
  }
});

test('clearing history prevents deletion based on previously synchronized state', async () => {
  const h = harness();
  h.settings.deleteLocalExtraFiles = true;
  h.local.set('note.md', bytes('test'));
  await h.sync();
  await new SyncHistoryStore(h.plugin).clear();
  h.remote.clear();
  await h.sync();
  assert.ok(h.local.has('note.md'));
  assert.ok(h.remote.has('note.md'));
});

test('GitHub batches file creation and deletion into a single non-forced commit', async () => {
  const h = harness();
  const provider = new GitHubProvider(h.settings.providerSettings.github);
  provider.status = 'connected';
  const sha = await gitBlobSha(bytes('old'));
  const calls = [];
  provider.client.getHead = async () => 'head';
  provider.client.getCommitTree = async () => 'tree';
  provider.client.getTree = async () => ({ truncated: false, tree: [{ path: 'old.md', type: 'blob', mode: '100644', sha, size: 3 }] });
  provider.client.createBlob = gitBlobSha;
  provider.client.createTree = async (base, changes) => { calls.push(['tree', base, changes]); return 'new-tree'; };
  provider.client.createCommit = async (parent, tree) => { calls.push(['commit', parent, tree]); return 'commit'; };
  provider.client.advanceBranch = async (branch, commit) => calls.push(['ref', branch, commit]);
  await provider.beginBatch();
  await provider.uploadFile('nested/new.md', bytes('new'), null);
  await provider.deleteFile('old.md', sha);
  assert.equal(calls.length, 0);
  await provider.commitBatch();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0][2].map(item => [item.path, item.sha]), [['nested/new.md', await gitBlobSha(bytes('new'))], ['old.md', null]]);
  assert.deepEqual(calls[2], ['ref', 'main', 'commit']);
});

test('GitHub does not advance a concurrently changed branch', async () => {
  const h = harness();
  const provider = new GitHubProvider(h.settings.providerSettings.github);
  provider.status = 'connected';
  let head = 'head';
  provider.client.getHead = async () => head;
  provider.client.getCommitTree = async () => 'tree';
  provider.client.getTree = async () => ({ truncated: false, tree: [] });
  provider.client.createBlob = gitBlobSha;
  provider.client.createTree = async () => 'new-tree';
  provider.client.createCommit = async () => { head = 'external'; return 'commit'; };
  provider.client.advanceBranch = async () => assert.fail('must not move branch');
  await provider.beginBatch();
  await provider.uploadFile('a.md', bytes('a'), null);
  await assert.rejects(provider.commitBatch(), /分支已更新/);
  provider.abortBatch();
  assert.equal(provider.batch, undefined);
});

test('GitHub reuses an existing blob for renames and identical new files without forcing deletion', async () => {
  const h = harness(), provider = new GitHubProvider(h.settings.providerSettings.github);
  const sha = await gitBlobSha(bytes('same content'));
  provider.status = 'connected';
  provider.client.getHead = async () => 'head';
  provider.client.getCommitTree = async () => 'tree';
  provider.client.getTree = async () => ({ truncated: false, tree: [{ path: 'old.md', type: 'blob', mode: '100644', sha, size: 12 }] });
  provider.client.createBlob = async () => assert.fail('blob already exists');
  let changes;
  provider.client.createTree = async (_, entries) => { changes = entries; return 'new-tree'; };
  provider.client.createCommit = async () => 'commit';
  provider.client.advanceBranch = async () => {};
  await provider.beginBatch();
  await provider.uploadFile('new.md', bytes('same content'), null);
  await provider.commitBatch();
  assert.deepEqual(changes.map(item => [item.path, item.sha]), [['new.md', sha]]);
  await provider.beginBatch();
  await provider.uploadFile('other.md', bytes('same content'), null);
  await provider.deleteFile('old.md', sha);
  await provider.commitBatch();
  assert.deepEqual(changes.map(item => [item.path, item.sha]), [['other.md', sha], ['old.md', null]]);
});

test('failed batch commit keeps only an unconfirmed checkpoint and does not download', async () => {
  const h = harness();
  h.local.set('a.md', bytes('a'));
  h.remote.set('remote.md', bytes('remote'));
  h.provider.commitBatch = async () => { throw new Error('commit failed'); };
  await assert.rejects(h.sync(), /commit failed/);
  assert.equal(h.local.has('remote.md'), false);
  const state = await new SyncHistoryStore(h.plugin).load(JSON.stringify(['github', h.provider.getSyncIdentity(), '']));
  assert.deepEqual(Object.keys(state.files), []);
  assert.deepEqual(state.pending.sort(), ['a.md', 'remote.md']);
});

test('Google Drive traverses paginated lists, checks file identity and uploads large files through a session', async () => {
  const provider = new GoogleDriveProvider({ accessToken: 'mock', syncPath: 'notes' });
  const data = new Uint8Array(5 * 1024 * 1024 + 1).fill(7).buffer;
  let file;
  let session = false;
  const folder = { id: 'folder', name: 'notes', mimeType: 'application/vnd.google-apps.folder' };
  obsidian.requestUrl = async req => {
    const url = new URL(req.url);
    assert.equal(url.origin, 'https://www.googleapis.com');
    assert.equal(req.headers.Authorization, 'Bearer mock');
    const result = (json, extra = {}) => ({ status: 200, json, headers: {}, ...extra });
    if (url.pathname === '/drive/v3/files/root') return result({ id: 'root-id' });
    if (url.pathname === '/drive/v3/files') {
      const query = url.searchParams.get('q');
      if (query.includes("'root-id'")) return url.searchParams.has('pageToken') ? result({ files: [folder] }) : result({ files: [], nextPageToken: 'next' });
      return result({ files: file ? [file] : [] });
    }
    if (url.searchParams.get('uploadType') === 'resumable' && req.method === 'POST') {
      session = true;
      return result({}, { headers: { Location: 'https://www.googleapis.com/upload/session' } });
    }
    if (url.pathname === '/upload/session') {
      assert.deepEqual(req.body, data);
      file = { id: 'file', name: 'a.bin', mimeType: 'application/octet-stream', size: String(data.byteLength), version: '1' };
      return result(file);
    }
    if (url.pathname === '/drive/v3/files/file') return result({}, { arrayBuffer: data });
    assert.fail(req.url);
  };
  assert.equal(await provider.testConnection(), true);
  await provider.uploadFile('notes/a.bin', data, null);
  assert.equal(session, true);
  assert.equal((await provider.listFiles('notes'))[0].etag, 'file:1');
  await assert.rejects(provider.uploadFile('notes/a.bin', data, 'other:1'), /已变化/);
});

test('Google Drive rejects a changed parent or version before overwrite and sends a strong ETag when present', async () => {
  const provider = new GoogleDriveProvider({ ...DEFAULT_SETTINGS.providerSettings.gdrive, accessToken: 'mock' });
  let metadata = { id: 'file', name: 'a.md', version: '2', parents: ['folder'], trashed: false };
  const writes = [];
  obsidian.requestUrl = async req => {
    const url = new URL(req.url);
    if (url.pathname === '/drive/v3/files/file') return { status: 200, json: metadata, headers: { ETag: '"strong"' } };
    assert.equal(url.pathname, '/upload/drive/v3/files/file');
    writes.push(req);
    return { status: 200, json: {}, headers: {} };
  };
  const existing = { id: 'file', name: 'a.md', revision: 'file:1' };
  await assert.rejects(provider.putItem('folder', 'a.md', bytes('new'), existing), /写入前发生变化/);
  metadata = { ...metadata, version: '1', parents: ['other'] };
  await assert.rejects(provider.putItem('folder', 'a.md', bytes('new'), existing), /写入前发生变化/);
  assert.equal(writes.length, 0);
  metadata = { ...metadata, parents: ['folder'] };
  await provider.putItem('folder', 'a.md', bytes('new'), existing);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].headers['If-Match'], '"strong"');
});

test('OneDrive sends conditional writes and never forwards OAuth token to download URLs', async () => {
  const provider = new OneDriveProvider({ accessToken: 'mock', syncPath: 'notes' });
  const data = bytes('content');
  let file;
  const calls = [];
  const folder = { id: 'folder', name: 'notes', folder: {}, size: 0 };
  obsidian.requestUrl = async req => {
    calls.push(req);
    const url = new URL(req.url);
    const result = (json, extra = {}) => ({ status: 200, json, headers: {}, ...extra });
    if (url.origin !== 'https://graph.microsoft.com') {
      assert.equal(req.headers?.Authorization, undefined);
      return result({}, { arrayBuffer: data });
    }
    assert.equal(req.headers.Authorization, 'Bearer mock');
    if (url.pathname === '/v1.0/me/drive') return result({ id: 'drive' });
    if (url.pathname === '/v1.0/me/drive/root') return result({ id: 'root' });
    if (url.pathname.endsWith('/root/children')) return result({ value: [folder] });
    if (url.pathname.endsWith('/folder/children')) return result({ value: file ? [file] : [] });
    if (req.method === 'PUT') {
      assert.deepEqual(req.body, data);
      file = { id: 'file', name: 'a.md', file: {}, size: data.byteLength, eTag: '"v1"' };
      return result(file);
    }
    if (req.method === 'DELETE') { file = undefined; return result({}); }
    if (url.pathname.endsWith('/file')) return result({ '@microsoft.graph.downloadUrl': 'https://download.example.test/data' });
    assert.fail(req.url);
  };
  await provider.uploadFile('notes/a.md', data, null);
  assert.equal(calls.find(call => call.method === 'PUT').headers['If-None-Match'], '*');
  await provider.uploadFile('notes/a.md', data, '"v1"');
  assert.equal(calls.filter(call => call.method === 'PUT').at(-1).headers['If-Match'], '"v1"');
  await provider.deleteFile('notes/a.md', '"v1"');
  assert.equal(calls.at(-1).headers['If-Match'], '"v1"');
});

test('iCloud directory sync preserves binary files and rejects overlapping vaults and symlinks', async () => {
  const os = require('node:os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-sync-'));
  const vault = path.join(tmp, 'vault'), cloud = path.join(tmp, 'cloud');
  fs.mkdirSync(vault); fs.mkdirSync(cloud);
  const app = { vault: { adapter: new obsidian.FileSystemAdapter(vault) } };
  const provider = new ICloudProvider({ directory: cloud, syncPath: '' }, app);
  try {
    const data = new Uint8Array([0, 127, 255]).buffer;
    await provider.uploadFile('nested/a.bin', data, null);
    assert.deepEqual(await provider.downloadFileContent('nested/a.bin'), data);
    const entry = (await provider.listFiles('')).find(item => item.path === 'nested/a.bin');
    await assert.rejects(provider.uploadFile('nested/a.bin', data, null), /已变化/);
    await provider.uploadFile('nested/a.bin', bytes('changed'), entry.etag);
    assert.equal(decode(await provider.downloadFileContent('nested/a.bin')), 'changed');
    fs.symlinkSync(vault, path.join(cloud, 'link'), 'junction');
    await assert.rejects(provider.listFiles(''), /符号链接/);
    await assert.rejects(new ICloudProvider({ directory: vault, syncPath: '' }, app).connect(), /不能与当前 Vault 交叉/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('loading settings retains only the current schema', async () => {
  const h = harness();
  h.plugin.loadData = async () => ({ obsolete: true, encryption: { unused: 1 }, providerSettings: { github: { username: 'old', branch: 'work' } } });
  const settings = await new SettingsManager(h.plugin).loadSettings();
  assert.equal(settings.obsolete, undefined);
  assert.equal(settings.encryption.unused, undefined);
  assert.equal(settings.providerSettings.github.username, undefined);
  assert.equal(settings.providerSettings.github.branch, 'work');
});

test('new setup must be confirmed before manual or automatic sync and disables inherited destructive options', async () => {
  const h = harness();
  h.plugin.loadData = async () => ({ enableSync: true, syncInterval: 5, deleteRemoteExtraFiles: true, deleteLocalExtraFiles: true, enabledProviders: ['github'] });
  h.plugin.settings = await new SettingsManager(h.plugin).loadSettings();
  assert.equal(h.plugin.settings.setupConfirmed, false);
  assert.equal(h.plugin.settings.enableSync, false);
  assert.equal(h.plugin.settings.deleteRemoteExtraFiles, false);
  assert.equal(h.plugin.settings.deleteLocalExtraFiles, false);
  h.plugin.ensureProvidersInitialized = async () => assert.fail('unconfirmed setup must not connect');
  assert.equal(await new SyncManager(h.plugin, h.plugin.notificationManager).manualSync(), false);
  h.plugin.settings.enableSync = true;
  h.plugin.settings.syncInterval = 5;
  const auto = new AutoSyncManager(h.plugin, h.plugin.notificationManager);
  auto.updateAutoSyncStatus();
  assert.equal(auto.intervalId, null);
});

test('plugin logs redact authorization and do not serialize arbitrary request data', () => {
  const logs = new LogService('debug');
  logs.getModuleLogger('test').debug('Bearer mock-secret https://example.test/private', { token: 'private-token' });
  const exported = logs.export();
  assert.doesNotMatch(exported, /mock-secret|example.test|private-token/);
  assert.match(exported, /REDACTED/);
});

test('settings render all provider sections and keep independent Advanced settings after them', async () => {
  class Element {
    constructor() { this.children = []; this.className = ''; this.dataset = {}; this.classList = { toggle() {} }; }
    createDiv(cls) { const el = new Element(); el.className = cls; this.children.push(el); return el; }
    createEl(tag, options = {}) { const el = this.createDiv(options.cls || ''); el.tag = tag; el.textContent = options.text || ''; return el; }
    createSpan(options) { return this.createEl('span', options); }
    setText(value) { this.textContent = value; }
    querySelectorAll() { return []; }
    appendChild(el) { this.children = this.children.filter(child => child !== el); this.children.push(el); return el; }
    empty() { this.children = []; }
    addClass(cls) { assert.ok(!/\s/.test(cls), 'DOMTokenList requires one token'); }
    addEventListener() {}
  }
  class Control {
    constructor() { this.inputEl = new Element(); this.inputEl.type = 'text'; }
    onChange(callback) { this.change = callback; return this; }
    onClick(callback) { this.click = callback; return this; }
  }
  for (const name of ['setValue', 'setDisabled', 'setLimits', 'setDynamicTooltip', 'setPlaceholder', 'setButtonText', 'setCta', 'setIcon', 'setTooltip', 'addOption']) {
    Control.prototype[name] = function () { return this; };
  }
  class Setting {
    constructor(container) { this.container = container; container.children.push(this); this.controls = []; this.nameEl = new Element(); }
    setName(name) { this.name = name; return this; }
    setHeading() { return this; }
    setDesc() { return this; }
  }
  for (const type of ['Toggle', 'Slider', 'Text', 'TextArea', 'Dropdown', 'Button', 'ExtraButton']) {
    Setting.prototype['add' + type] = function (callback) { const control = new Control(); this.controls.push(control); callback(control); return this; };
  }
  obsidian.Setting = Setting;
  obsidian.PluginSettingTab = class { constructor() { this.containerEl = new Element(); } };
  const { CloudSyncSettingTab } = load('src/ui/components/settings-tab.ts');
  const h = harness();
  h.plugin.saveSettings = async settings => { h.plugin.settings = JSON.parse(JSON.stringify(settings)); };
  const tab = new CloudSyncSettingTab(h.plugin.app, h.plugin);
  h.plugin.settings.setupConfirmed = false;
  await tab.display();
  assert.equal(tab.containerEl.children.length, 1);
  assert.equal(tab.containerEl.children[0].children[0].name, '开始使用 Cloud Sync 2.0');
  h.plugin.settings.setupConfirmed = true;
  for (const provider of ['github', 'webdav', 'gdrive', 'onedrive', 'icloud']) {
    h.plugin.settings.enabledProviders = [provider];
    await tab.display();
    const sections = tab.containerEl.children;
    assert.equal(sections.length, 4);
    assert.ok(sections[0].children.some(child => child.name === '记录与恢复'));
    assert.ok(sections[2].children.some(child => child.tag === 'details' && child.children?.[0]?.textContent === '独立同步策略'));
    assert.equal(sections[3].children[0].name, '高级');
    assert.ok(sections[3].children.some(child => child.children?.[0]?.name === '安全'));
    if (provider === 'github') {
      assert.deepEqual(sections[2].children.filter(child => child.name).map(child => child.name), ['GitHub', '仓库 *', '个人访问令牌 *', '分支 *', '同步路径', '测试连接', '单云盘同步']);
      const token = sections[2].children[2].controls;
      assert.equal(token[0].inputEl.type, 'password');
      token[1].click();
      assert.equal(token[0].inputEl.type, 'text');
    }
    const githubToggle = sections[1].children.find(child => child.name === 'GitHub').controls[0];
    await githubToggle.change(provider !== 'github');
    assert.equal(tab.containerEl.children.at(-1).children[0].name, '高级');
  }
  const manager = new SettingsManager(h.plugin);
  h.plugin.settingsManager = manager;
  const storage = new Map();
  h.plugin.app.saveLocalStorage = (key, value) => storage.set(key, value);
  h.plugin.app.loadLocalStorage = key => storage.get(key);
  h.plugin.settings.enabledProviders = ['github'];
  await tab.display();
  const security = tab.containerEl.children.at(-1).children.find(child => child.children?.[0]?.name === '安全');
  assert.ok(security.children.some(child => child.children?.[0]?.name === '本地凭据保护'));
  await manager.changeCredentialProtection('protect', 'test-credential-passphrase');
  await manager.changeCredentialProtection('lock');
  await tab.display();
  assert.equal(tab.containerEl.children.length, 2);
  assert.equal(tab.containerEl.children[1].children[0].name, '本地凭据保护');
  assert.ok(tab.containerEl.children[1].children.some(child => child.name === '解锁口令'));
  await manager.changeCredentialProtection('unlock', 'test-credential-passphrase');
  await tab.display();
  assert.equal(tab.containerEl.children.at(-1).children[0].name, '高级');
  tab.hide();
});

test('sync engine uploads a nested note through GitHub REST in one commit and skips unchanged content', async () => {
  const h = harness();
  h.local.set('nested/a.md', bytes('test'));
  h.adapter.list = async dir => dir === '' ? { files: [], folders: ['nested'] } : { files: ['nested/a.md'], folders: [] };
  h.adapter.stat = async p => p === 'nested' ? { type: 'folder', mtime: 1000, size: 0 } : { type: 'file', mtime: 1000, size: 4 };
  const provider = new GitHubProvider(h.settings.providerSettings.github);
  h.plugin.storageProviders = new Map([['github', provider]]);
  let head = 'initial', tree = 'initial-tree', nextTree = '', entries = [];
  let writes = 0;
  let staged = [];
  obsidian.requestUrl = async req => {
    const url = new URL(req.url);
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(req.headers.Authorization, 'Bearer mock');
    const route = url.pathname.replace('/repos/example/vault', '');
    const result = json => ({ status: 200, json, headers: {}, text: JSON.stringify(json) });
    const body = req.body ? JSON.parse(req.body) : {};
    if (!route) return result({ default_branch: 'main' });
    if (route === '/branches/main') return result({});
    if (route === '/git/ref/heads/main') return result({ object: { sha: head } });
    if (route === '/git/commits/' + head) return result({ tree: { sha: tree } });
    if (route === '/git/trees/' + tree) return result({ sha: tree, truncated: false, tree: entries });
    if (route === '/git/blobs') {
      const content = Uint8Array.from(atob(body.content), char => char.charCodeAt(0)).buffer;
      assert.equal(decode(content), 'test');
      return result({ sha: await gitBlobSha(content) });
    }
    if (route === '/git/trees') {
      assert.equal(body.base_tree, tree);
      staged = body.tree.map(entry => ({ ...entry, size: 4 }));
      return result({ sha: (nextTree = 'updated-tree') });
    }
    if (route === '/git/commits') {
      assert.deepEqual(body.parents, [head]); assert.equal(body.tree, nextTree);
      return result({ sha: 'updated-head' });
    }
    if (route === '/git/refs/heads/main') {
      assert.equal(req.method, 'PATCH'); assert.equal(body.force, false);
      head = body.sha; tree = nextTree; entries = staged; writes++;
      return result({});
    }
    assert.fail(req.url);
  };
  const engine = new SyncEngine(h.plugin, h.plugin.notificationManager);
  await engine.performSync(true);
  assert.equal(writes, 1);
  assert.equal(entries[0].path, 'nested/a.md');
  await engine.performSync(true);
  assert.equal(writes, 1);
});

test('wrong key blocks all changes including new files before any write', async () => {
  const h = harness();
  h.settings.encryption = { enabled: true, key: 'original-password-123' };
  h.local.set('existing.md', bytes('existing'));
  await h.sync();
  h.settings.encryption.key = 'different-password-456';
  h.local.set('a-new.md', bytes('new'));
  await assert.rejects(h.sync(), /解密失败/);
  assert.equal(h.uploads(), 1);
  assert.equal(h.remote.has('a-new.md'), false);
  // A different device without a checkpoint must still preflight existing ciphertext.
  await new SyncHistoryStore(h.plugin).clear();
  await assert.rejects(h.sync(), /解密失败/);
  assert.equal(h.uploads(), 1);
});

test('local encryption checkpoint catches key changes even after all remote files disappeared', async () => {
  const h = harness();
  h.settings.encryption = { enabled: true, key: 'original-password-123' };
  await h.sync();
  h.settings.encryption.key = 'different-password-456';
  h.local.set('new.md', bytes('new'));
  await assert.rejects(h.sync(), /解密失败/);
  assert.equal(h.uploads(), 0);
});

test('aborted remote mutation invalidates deletion history for the affected path', async () => {
  const h = harness();
  h.local.set('note.md', bytes('first'));
  await h.sync();
  h.local.set('note.md', bytes('second'));
  const upload = h.provider.uploadFile;
  h.provider.uploadFile = async (...args) => {
    await upload(...args);
    throw new Error('response lost');
  };
  await assert.rejects(h.sync(), /response lost/);
  // The write may have succeeded, but the checkpoint must not assert that.
  const target = JSON.stringify(['github', h.provider.getSyncIdentity(), '']);
  const state = await new SyncHistoryStore(h.plugin).load(target);
  assert.deepEqual(state.pending, ['note.md']);
  assert.equal(state.files['note.md'], undefined);
  h.provider.uploadFile = upload;
  h.local.delete('note.md');
  h.settings.deleteRemoteExtraFiles = true;
  await h.sync();
  assert.equal(decode(h.local.get('note.md')), 'second');
  assert.equal(decode(h.remote.get('note.md')), 'second');
});

test('missing remote directory with prior history must not trigger mass deletion', async () => {
  const h = harness();
  h.local.set('note.md', bytes('first'));
  await h.sync();
  h.settings.deleteLocalExtraFiles = true;
  await assert.rejects(new SyncSession(h.plugin, 'bidirectional').sync(h.provider,
    [{ path: 'note.md', size: 5, mtime: 1, isFolder: false }], [], 'github',
    h.settings, () => {}, () => {}, true), /远程目录不存在/);
  assert.equal(decode(h.local.get('note.md')), 'first');
});

test('WebDAV refuses overwrite without a strong revision before sending any request', async () => {
  const h = harness();
  const provider = new GenericWebDAVVendor({ ...h.settings.providerSettings.webdav, serverUrl: 'https://example.test/dav/' });
  obsidian.requestUrl = async () => assert.fail('must not issue an unsafe write');
  for (const revision of [undefined, '', 'W/"weak"']) {
    await assert.rejects(provider.uploadFile('a.md', bytes('new'), revision), /强 ETag/);
  }
});

test('HTTP retries safe reads but never repeats ambiguous mutations', async () => {
  const request = new HttpRequest('test');
  let calls = 0;
  obsidian.requestUrl = async () => ({ status: ++calls === 1 ? 429 : 200, headers: { 'Retry-After': '0' } });
  assert.equal((await request.send({ url: 'https://example.test' })).status, 200);
  assert.equal(calls, 2);
  calls = 0;
  obsidian.requestUrl = async () => { calls++; return { status: 503, headers: {} }; };
  await assert.rejects(request.send({ url: 'https://example.test', method: 'PUT' }), /503/);
  assert.equal(calls, 1);
});

test('HTTP read timeout releases caller without reissuing request', async () => {
  const request = new HttpRequest('test', 10);
  let calls = 0;
  obsidian.requestUrl = () => { calls++; return new Promise(() => {}); };
  await assert.rejects(request.send({ url: 'https://example.test' }), /超时/);
  assert.equal(calls, 1);
});

test('cancellation keeps sync locked until the active operation settles', async () => {
  const h = harness();
  let release;
  h.plugin.ensureProvidersInitialized = async () => true;
  h.plugin.syncEngine = { performSync: async (_, guard) => {
    await new Promise(resolve => { release = resolve; });
    guard();
  } };
  const manager = new SyncManager(h.plugin, h.plugin.notificationManager);
  const running = manager.manualSync();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.cancel(), true);
  assert.equal(h.plugin.syncInProgress, true);
  assert.equal(await manager.manualSync(), false);
  release();
  assert.equal(await running, false);
  assert.equal(h.plugin.syncInProgress, false);
  assert.match(manager.status, /已取消/);
});

test('credentials stay out of data.json and are restored only from device storage', async () => {
  const h = harness();
  let localData, saved;
  h.plugin.app.saveLocalStorage = (key, data) => { localData = JSON.parse(JSON.stringify(data)); };
  h.plugin.app.loadLocalStorage = () => localData;
  h.plugin.saveData = async data => { saved = data; };
  h.plugin.loadData = async () => saved;
  h.settings.encryption.key = 'key-secret-123456';
  h.settings.providerSettings.webdav.password = 'dav-secret';
  h.settings.providerSettings.github.token = 'github-secret';
  h.settings.providerSettings.gdrive.refreshToken = 'refresh-secret';
  h.settings.providerSettings.gdrive.clientSecret = 'client-secret';
  h.settings.providerSettings.gdrive.accessToken = 'access-secret';
  const manager = new SettingsManager(h.plugin);
  await manager.saveSettings(h.settings);
  assert.doesNotMatch(JSON.stringify(saved), /key-secret|dav-secret|github-secret|refresh-secret|client-secret|access-secret/);
  assert.equal((await manager.loadSettings()).providerSettings.github.token, 'github-secret');
  assert.equal((await manager.loadSettings()).providerSettings.gdrive.refreshToken, 'refresh-secret');
  localData = undefined;
  const empty = await manager.loadSettings();
  assert.equal(empty.providerSettings.github.token, '');
  assert.equal(empty.encryption.key, '');
});

test('credential protection encrypts local secrets, locks on restart, rejects wrong passwords and safely resets', async () => {
  const h = harness();
  const storage = new Map();
  h.plugin.app.saveLocalStorage = (key, value) => storage.set(key, JSON.parse(JSON.stringify(value)));
  h.plugin.app.loadLocalStorage = key => storage.get(key);
  let saved;
  h.plugin.saveData = async value => { saved = value; };
  h.plugin.loadData = async () => saved;
  h.settings.providerSettings.github.token = 'test-secret-private';
  h.settings.encryption.key = 'file-encryption-key-123';
  h.settings.enableSync = true;
  h.settings.syncInterval = 5;
  const manager = new SettingsManager(h.plugin);
  h.plugin.settingsManager = manager;
  await manager.saveSettings(h.settings);
  const password = 'separate-passphrase-1234';
  await manager.changeCredentialProtection('protect', password);
  const snapshot = JSON.stringify([...storage]);
  assert.doesNotMatch(snapshot, /test-secret-private|file-encryption-key|separate-passphrase/);
  assert.equal(manager.credentials.protected, true);
  await manager.changeCredentialProtection('lock');
  assert.equal(manager.credentials.locked, true);
  assert.equal(h.plugin.settings.providerSettings.github.token, '');
  assert.equal(h.plugin.settings.encryption.key, '');
  await assert.rejects(manager.saveSettings(), /解锁/);
  const sync = new SyncManager(h.plugin, h.plugin.notificationManager);
  assert.equal(await sync.manualSync(), false);
  const restarted = new SettingsManager(h.plugin);
  h.plugin.settingsManager = restarted;
  h.plugin.settings = await restarted.loadSettings();
  assert.equal(restarted.credentials.locked, true);
  await assert.rejects(restarted.changeCredentialProtection('unlock', 'wrong-password-12345'), /解锁失败/);
  assert.equal(JSON.stringify([...storage]), snapshot);
  await restarted.changeCredentialProtection('unlock', password);
  assert.equal(h.plugin.settings.providerSettings.github.token, 'test-secret-private');
  assert.equal(h.plugin.settings.encryption.key, 'file-encryption-key-123');
  h.plugin.settings.providerSettings.github.token = 'rotated-secret-value';
  await restarted.saveSettings();
  assert.doesNotMatch(JSON.stringify([...storage]), /rotated-secret|test-secret-private|file-encryption-key/);
  await restarted.changeCredentialProtection('lock');
  await restarted.changeCredentialProtection('unlock', password);
  assert.equal(h.plugin.settings.providerSettings.github.token, 'rotated-secret-value');
  const nextPassword = 'replacement-passphrase-1234';
  await assert.rejects(restarted.changeCredentialProtection('change', 'incorrect-passphrase', nextPassword), /解锁失败/);
  await restarted.changeCredentialProtection('change', password, nextPassword);
  await restarted.changeCredentialProtection('lock');
  await assert.rejects(restarted.changeCredentialProtection('unlock', password), /解锁失败/);
  await restarted.changeCredentialProtection('unlock', nextPassword);
  assert.equal(h.plugin.settings.providerSettings.github.token, 'rotated-secret-value');
  await restarted.changeCredentialProtection('reset');
  assert.equal(restarted.credentials.protected, false);
  assert.equal(h.plugin.settings.enableSync, false);
  assert.equal(h.plugin.settings.providerSettings.github.token, '');
  assert.equal(saved.enableSync, false);
  assert.equal(storage.get('cloud-sync-credentials'), null);
});

test('OAuth refresh uses only the official endpoint and persists rotated token values', async () => {
  for (const type of ['gdrive', 'onedrive']) {
    const config = { ...DEFAULT_SETTINGS.providerSettings[type], clientId: 'client', clientSecret: 'desktop-secret', refreshToken: 'old', expiresAt: 1 };
    const calls = [];
    obsidian.requestUrl = async req => {
      calls.push(req);
      const body = new URLSearchParams(req.body);
      assert.equal(req.method, 'POST');
      assert.equal(body.get('grant_type'), 'refresh_token');
      assert.equal(body.get('refresh_token'), 'old');
      assert.equal(body.get('client_id'), 'client');
      assert.equal(body.get('client_secret'), type === 'gdrive' ? 'desktop-secret' : null);
      assert.equal(req.url, type === 'gdrive' ? 'https://oauth2.googleapis.com/token' : 'https://login.microsoftonline.com/common/oauth2/v2.0/token');
      return { status: 200, headers: {}, json: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 } };
    };
    assert.equal(await refreshAccessToken(type, config), true);
    assert.equal(config.accessToken, 'new-access');
    assert.equal(config.refreshToken, 'new-refresh');
    assert.ok(config.expiresAt > Date.now());
    assert.equal(await refreshAccessToken(type, config), false);
    assert.equal(calls.length, 1);
  }
});

test('automatic retry is bounded and cleared when automatic sync is disabled', async () => {
  const h = harness();
  const auto = new AutoSyncManager(h.plugin, h.plugin.notificationManager);
  h.settings.enableSync = true;
  h.settings.syncInterval = 5;
  h.plugin.syncManager = { retryable: true };
  h.plugin.manualSync = async () => false;
  try {
    auto.updateAutoSyncStatus();
    for (let i = 0; i < 3; i++) {
      await auto.executeAutoSync();
      assert.ok(auto.retryTimer);
    }
    await auto.executeAutoSync();
    assert.equal(auto.retryTimer, null);
    h.settings.enableSync = false;
    auto.updateAutoSyncStatus();
    assert.equal(auto.intervalId, null);
  } finally { auto.stopAutoSync(false); }
});

test('file event scheduling coalesces requests and clears pending work on disable', async () => {
  const h = harness(), auto = new AutoSyncManager(h.plugin, h.plugin.notificationManager);
  h.settings.enableSync = true;
  h.settings.syncInterval = 5;
  auto.updateAutoSyncStatus();
  try {
    auto.requestFileSync();
    const first = auto.eventTimer;
    auto.requestFileSync();
    assert.ok(auto.eventTimer);
    assert.notEqual(auto.eventTimer, first);
    h.settings.enableSync = false;
    auto.updateAutoSyncStatus();
    assert.equal(auto.eventTimer, null);
  } finally { auto.stopAutoSync(false); }
});

test('Google upload session resumes from server-confirmed ranges after a lost response', async () => {
  const provider = new GoogleDriveProvider({ ...DEFAULT_SETTINGS.providerSettings.gdrive, accessToken: 'mock' });
  const data = new Uint8Array(9 * 1024 * 1024).fill(42).buffer;
  const first = 8 * 1024 * 1024;
  let calls = 0;
  obsidian.requestUrl = async req => {
    assert.equal(req.url, 'https://www.googleapis.com/upload/session');
    const range = req.headers['Content-Range'];
    calls++;
    if (calls === 1) {
      assert.equal(range, 'bytes 0-' + (first - 1) + '/' + data.byteLength);
      throw new Error('connection lost');
    }
    if (calls === 2) {
      assert.equal(range, 'bytes */' + data.byteLength);
      return { status: 308, headers: { Range: 'bytes=0-' + (first - 1) } };
    }
    assert.equal(range, 'bytes ' + first + '-' + (data.byteLength - 1) + '/' + data.byteLength);
    assert.equal(req.body.byteLength, data.byteLength - first);
    return { status: 201, headers: {} };
  };
  await provider.uploadSession('https://www.googleapis.com/upload/session', data);
  assert.equal(calls, 3);
});

test('OneDrive large file upload sends aligned sequential fragments without bearer credentials', async () => {
  const provider = new OneDriveProvider({ ...DEFAULT_SETTINGS.providerSettings.onedrive, accessToken: 'mock' });
  const data = new Uint8Array(11 * 1024 * 1024).fill(5).buffer;
  const chunk = 32 * 320 * 1024;
  let calls = 0;
  obsidian.requestUrl = async req => {
    calls++;
    if (calls === 1) {
      assert.match(req.url, /createUploadSession$/);
      assert.equal(req.headers.Authorization, 'Bearer mock');
      assert.equal(req.headers['If-Match'], '"old"');
      return { status: 200, headers: {}, json: { uploadUrl: 'https://upload.example.test/session' } };
    }
    assert.equal(req.url, 'https://upload.example.test/session');
    assert.equal(req.headers.Authorization, undefined);
    if (calls === 2) {
      assert.equal(req.body.byteLength, chunk);
      assert.equal(req.headers['Content-Range'], 'bytes 0-' + (chunk - 1) + '/' + data.byteLength);
      return { status: 202, headers: {}, json: { nextExpectedRanges: [chunk + '-'] } };
    }
    assert.equal(req.headers['Content-Range'], 'bytes ' + chunk + '-' + (data.byteLength - 1) + '/' + data.byteLength);
    return { status: 201, headers: {} };
  };
  await provider.putItem('folder', 'a.bin', data, { id: 'file', revision: '"old"' });
  assert.equal(calls, 3);
});

test('Google Drive resumes a new-file session across provider instances only after querying server status', async () => {
  const cache = new UploadSessionCache();
  const config = { ...DEFAULT_SETTINGS.providerSettings.gdrive, accessToken: 'mock' };
  const first = new GoogleDriveProvider(config, cache), second = new GoogleDriveProvider(config, cache);
  first.identity = second.identity = 'account';
  const data = new Uint8Array(9 * 1024 * 1024).fill(7).buffer;
  const offset = 8 * 1024 * 1024;
  let creates = 0, phase = 'first';
  obsidian.requestUrl = async req => {
    const range = req.headers['Content-Range'];
    if (req.method === 'POST') {
      creates++;
      return { status: 200, headers: { Location: 'https://www.googleapis.com/upload/session' } };
    }
    if (phase === 'first') {
      if (range === 'bytes 0-' + (offset - 1) + '/' + data.byteLength) return { status: 308, headers: { Range: 'bytes=0-' + (offset - 1) } };
      throw new Error('offline');
    }
    if (range === 'bytes */' + data.byteLength) return { status: 308, headers: { Range: 'bytes=0-' + (offset - 1) } };
    assert.equal(range, 'bytes ' + offset + '-' + (data.byteLength - 1) + '/' + data.byteLength);
    return { status: 201, headers: {} };
  };
  await assert.rejects(first.putItem('parent', 'a.bin', data), /网络请求失败/);
  phase = 'second';
  await second.putItem('parent', 'a.bin', data);
  assert.equal(creates, 1);
  const target = await cache.identify('Google Drive', 'account', 'parent', 'a.bin', data);
  assert.equal(cache.get(target.key, target.hash), undefined);
});

test('OneDrive resumes a new-file session across tasks and never sends bearer credentials to session URLs', async () => {
  const cache = new UploadSessionCache();
  const config = { ...DEFAULT_SETTINGS.providerSettings.onedrive, accessToken: 'mock' };
  const first = new OneDriveProvider(config, cache), second = new OneDriveProvider(config, cache);
  first.identity = second.identity = 'account';
  const data = new Uint8Array(11 * 1024 * 1024).fill(9).buffer, offset = 32 * 320 * 1024;
  const expirationDateTime = new Date(Date.now() + 600000).toISOString();
  let creates = 0, phase = 'first';
  obsidian.requestUrl = async req => {
    if (req.method === 'POST') {
      creates++;
      return { status: 200, headers: {}, json: { uploadUrl: 'https://upload.example.test/session', expirationDateTime } };
    }
    assert.equal(req.headers?.Authorization, undefined);
    const range = req.headers?.['Content-Range'];
    if (phase === 'first') {
      if (range === 'bytes 0-' + (offset - 1) + '/' + data.byteLength) return { status: 202, headers: {}, json: { nextExpectedRanges: [offset + '-'], expirationDateTime } };
      return { status: 403, headers: { 'Retry-After': '60' } };
    }
    if (req.method === 'GET') return { status: 200, headers: {}, json: { nextExpectedRanges: [offset + '-'], expirationDateTime } };
    assert.equal(range, 'bytes ' + offset + '-' + (data.byteLength - 1) + '/' + data.byteLength);
    return { status: 201, headers: {} };
  };
  await assert.rejects(first.putItem('parent', 'a.bin', data), /403/);
  phase = 'second';
  await second.putItem('parent', 'a.bin', data);
  assert.equal(creates, 1);
});

test('protected upload checkpoint survives a complete provider and credential-store restart', async () => {
  const h = harness(), storage = new Map();
  h.plugin.app.loadLocalStorage = key => storage.get(key);
  h.plugin.app.saveLocalStorage = (key, value) => storage.set(key, JSON.parse(JSON.stringify(value)));
  const credentials = new CredentialStore(h.plugin.app);
  const password = 'upload-checkpoint-secret-123';
  await credentials.protect(h.settings, password);
  const cache = new UploadSessionCache(credentials);
  await cache.restore();
  const config = { ...DEFAULT_SETTINGS.providerSettings.gdrive, accessToken: 'mock' };
  const provider = new GoogleDriveProvider(config, cache);
  provider.identity = 'account';
  const data = new Uint8Array(9 * 1024 * 1024).fill(8).buffer, offset = 8 * 1024 * 1024;
  const sessionUrl = 'https://www.googleapis.com/upload/session?upload_id=sensitive-id';
  let creates = 0;
  obsidian.requestUrl = async req => {
    if (req.method === 'POST') { creates++; return { status: 200, headers: { Location: sessionUrl } }; }
    if (req.headers['Content-Range'] === 'bytes 0-' + (offset - 1) + '/' + data.byteLength) return { status: 308, headers: { Range: 'bytes=0-' + (offset - 1) } };
    throw new Error('offline');
  };
  await assert.rejects(provider.putItem('parent', 'a.bin', data), /网络请求失败/);
  assert.doesNotMatch(JSON.stringify([...storage]), /sensitive-id|a\.bin|upload-checkpoint-secret/);
  const newCredentials = new CredentialStore(h.plugin.app);
  await newCredentials.load(h.settings);
  assert.equal(newCredentials.locked, true);
  const restored = new UploadSessionCache(newCredentials);
  await restored.restore();
  const key = await restored.identify('Google Drive', 'account', 'parent', 'a.bin', data);
  assert.equal(restored.get(key.key, key.hash), undefined);
  await newCredentials.unlock(h.settings, password);
  await restored.restore();
  assert.equal(restored.get(key.key, key.hash), sessionUrl);
  const restarted = new GoogleDriveProvider(config, restored);
  restarted.identity = 'account';
  obsidian.requestUrl = async req => {
    assert.equal(req.url, sessionUrl);
    if (req.headers['Content-Range'] === 'bytes */' + data.byteLength) return { status: 308, headers: { Range: 'bytes=0-' + (offset - 1) } };
    assert.equal(req.headers['Content-Range'], 'bytes ' + offset + '-' + (data.byteLength - 1) + '/' + data.byteLength);
    return { status: 201, headers: {} };
  };
  await restarted.putItem('parent', 'a.bin', data);
  assert.equal(creates, 1);
  assert.equal(storage.get('cloud-sync-upload-sessions'), null);
});

test('OneDrive protected session resumes after unlock and reports confirmed fragment bytes', async () => {
  const h = harness(), storage = new Map(), password = 'onedrive-checkpoint-password';
  h.plugin.app.loadLocalStorage = key => storage.get(key);
  h.plugin.app.saveLocalStorage = (key, value) => storage.set(key, JSON.parse(JSON.stringify(value)));
  const credentials = new CredentialStore(h.plugin.app);
  await credentials.protect(h.settings, password);
  const cache = new UploadSessionCache(credentials);
  const data = new Uint8Array(11 * 1024 * 1024).buffer, offset = 32 * 320 * 1024;
  const target = await cache.identify('OneDrive', 'account', 'parent', 'file.bin', data);
  const url = 'https://upload.example.test/private-session';
  cache.set(target.key, target.hash, url, Date.now() + 600000);
  await cache.flush();
  credentials.lock();
  const restarted = new CredentialStore(h.plugin.app);
  await restarted.load(h.settings);
  await restarted.unlock(h.settings, password);
  const restored = new UploadSessionCache(restarted);
  await restored.restore();
  const provider = new OneDriveProvider({ ...DEFAULT_SETTINGS.providerSettings.onedrive, accessToken: 'mock' }, restored);
  provider.identity = 'account';
  const progress = [];
  provider.setUploadProgress((sent, total) => progress.push([sent, total]));
  obsidian.requestUrl = async req => {
    assert.equal(req.url, url);
    assert.equal(req.headers?.Authorization, undefined);
    if (req.method === 'GET') return { status: 200, headers: {}, json: { nextExpectedRanges: [offset + '-'], expirationDateTime: new Date(Date.now() + 600000).toISOString() } };
    assert.equal(req.headers['Content-Range'], 'bytes ' + offset + '-' + (data.byteLength - 1) + '/' + data.byteLength);
    return { status: 201, headers: {} };
  };
  await provider.putItem('parent', 'file.bin', data);
  assert.deepEqual(progress, [[offset, data.byteLength], [data.byteLength, data.byteLength]]);
  assert.equal(storage.get('cloud-sync-upload-sessions'), null);
});

test('upload session cache rejects changed payloads, accounts, targets and expired sessions', async () => {
  const cache = new UploadSessionCache();
  const target = await cache.identify('OneDrive', 'account', 'parent', 'a.bin', bytes('old'));
  const url = 'https://upload.example.test/session';
  cache.set(target.key, target.hash, url, Date.now() + 600000);
  assert.equal(cache.get(target.key, target.hash), url);
  assert.equal(cache.get(cache.key('OneDrive', 'other', 'parent', 'a.bin'), target.hash), undefined);
  assert.equal(cache.get(cache.key('OneDrive', 'account', 'other', 'a.bin'), target.hash), undefined);
  const changed = await cache.identify('OneDrive', 'account', 'parent', 'a.bin', bytes('new'));
  assert.equal(cache.get(changed.key, changed.hash), undefined);
  cache.set(target.key, target.hash, url, Date.now() - 1);
  assert.equal(cache.get(target.key, target.hash), undefined);
});

test('expired or invalid cached upload sessions fail safely and are discarded before the next plan', async () => {
  const cache = new UploadSessionCache();
  const provider = new GoogleDriveProvider({ ...DEFAULT_SETTINGS.providerSettings.gdrive, accessToken: 'mock' }, cache);
  provider.identity = 'account';
  const data = new Uint8Array(6 * 1024 * 1024).buffer;
  const target = await cache.identify('Google Drive', 'account', 'parent', 'a.bin', data);
  cache.set(target.key, target.hash, 'https://www.googleapis.com/upload/session', Date.now() + 600000);
  obsidian.requestUrl = async req => {
    assert.equal(req.method, 'PUT');
    assert.equal(req.headers['Content-Range'], 'bytes */' + data.byteLength);
    return { status: 404, headers: {} };
  };
  await assert.rejects(provider.putItem('parent', 'a.bin', data), /404/);
  assert.equal(cache.get(target.key, target.hash), undefined);
});

test('OAuth authorization uses PKCE S256, validates callback state, and exchanges codes without leaking them', async () => {
  const redirect = 'http://127.0.0.1:43123/callback';
  for (const type of ['gdrive', 'onedrive']) {
    const config = { ...DEFAULT_SETTINGS.providerSettings[type], clientId: 'app-id', clientSecret: 'desktop-secret' };
    const auth = await createAuthorizationRequest(type, config.clientId, redirect);
    const url = new URL(auth.url);
    const expected = require('node:crypto').createHash('sha256').update(auth.verifier).digest('base64url');
    assert.equal(url.searchParams.get('code_challenge'), expected);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('redirect_uri'), redirect);
    assert.equal(url.searchParams.get('state'), auth.state);
    assert.equal(url.searchParams.has('client_secret'), false);
    const callback = new URL(redirect + '?code=mock-code&state=' + auth.state);
    assert.equal(parseAuthorizationCallback(callback, auth.state), 'mock-code');
    assert.throws(() => parseAuthorizationCallback(callback, 'wrong'), /状态不匹配/);
    assert.throws(() => parseAuthorizationCallback(new URL(redirect + '?error=access_denied&state=' + auth.state), auth.state), /拒绝或取消/);
    obsidian.requestUrl = async req => {
      const body = new URLSearchParams(req.body);
      assert.equal(body.get('grant_type'), 'authorization_code');
      assert.equal(body.get('code_verifier'), auth.verifier);
      assert.equal(body.get('code'), 'mock-code');
      assert.equal(body.get('redirect_uri'), redirect);
      assert.equal(body.get('client_secret'), type === 'gdrive' ? 'desktop-secret' : null);
      return { status: 200, headers: {}, json: { access_token: 'access', refresh_token: 'refresh', expires_in: 3600 } };
    };
    const tokens = await exchangeAuthorizationCode(type, config, 'mock-code', auth.verifier, redirect);
    assert.equal(tokens.refreshToken, 'refresh');
  }
});

test('OAuth browser login rejects mobile and incomplete configuration', async () => {
  const login = new OAuthLogin();
  obsidian.Platform.isDesktopApp = false;
  try { await assert.rejects(login.authorize('gdrive', DEFAULT_SETTINGS.providerSettings.gdrive), /桌面版/); }
  finally { obsidian.Platform.isDesktopApp = true; }
  await assert.rejects(login.authorize('gdrive', DEFAULT_SETTINGS.providerSettings.gdrive), /客户端 ID/);
});

test('incremental remote scan reuses an unchanged snapshot and rescans when cursor expires', async () => {
  const files = [{ path: 'a.md', name: 'a.md', isFolder: false, size: 1, modifiedTime: new Date(), etag: 'r1' }];
  let scans = 0, changed = false, expired = false;
  const feed = {
    currentCursor: async () => 'fresh',
    changesSince: async cursor => {
      if (expired && cursor === 'old') throw new StorageProviderError('expired', 'GONE');
      return { cursor: 'next', changed };
    }
  };
  const scan = async () => { scans++; changed = false; return files; };
  const cached = { cursor: 'old', files };
  assert.deepEqual(await incrementalSnapshot(feed, scan, cached), { cursor: 'next', files });
  assert.equal(scans, 0);
  changed = true;
  await incrementalSnapshot(feed, scan, cached);
  assert.equal(scans, 1);
  expired = true;
  await incrementalSnapshot(feed, scan, cached);
  assert.equal(scans, 2);
});

test('scan does not accept a snapshot if changes occur during enumeration', async () => {
  let scans = 0, polls = 0;
  const state = await incrementalSnapshot({
    currentCursor: async () => 'before',
    changesSince: async () => ({ cursor: 'after-' + (++polls), changed: polls === 1 })
  }, async () => { scans++; return []; });
  assert.equal(scans, 2);
  assert.equal(state.cursor, 'after-2');
});

test('remote snapshot store rejects corrupted data rather than propagating false absence', async () => {
  const h = harness(), store = new RemoteSnapshotStore(h.plugin);
  const snapshot = { cursor: 'cursor', files: [{ path: 'a.md', name: 'a.md', isFolder: false, size: 1, modifiedTime: new Date(), etag: 'r1' }] };
  await store.save('target', snapshot);
  assert.deepEqual(await store.load('target'), snapshot);
  const key = [...h.local.keys()].find(key => key.endsWith('remote-snapshots.json'));
  const raw = JSON.parse(decode(h.local.get(key)));
  raw.target.snapshot.files = [];
  h.local.set(key, bytes(JSON.stringify(raw)));
  assert.equal(await store.load('target'), undefined);
  await store.clear();
  assert.equal(await store.load('target'), undefined);
});

test('Google Drive trash checks current version and confirms the recoverable deletion', async () => {
  const provider = new GoogleDriveProvider({ ...DEFAULT_SETTINGS.providerSettings.gdrive, accessToken: 'mock' });
  let version = '1', trashed = false, calls = 0;
  obsidian.requestUrl = async req => {
    if (req.method === 'PATCH') {
      calls++;
      assert.equal(req.headers['If-Match'], '"etag"');
      assert.deepEqual(JSON.parse(req.body), { trashed: true });
      trashed = true;
    }
    return { status: 200, headers: { ETag: '"etag"' }, json: { id: 'file', version, trashed, mimeType: 'application/octet-stream', name: 'a.md' } };
  };
  const item = { id: 'file', name: 'a.md', revision: 'file:1' };
  await assert.rejects(provider.confirmRemoteDeletion(item.revision), /未确认/);
  version = '2';
  await assert.rejects(provider.removeItem(item), /已变化/);
  assert.equal(calls, 0);
  version = '1';
  await provider.removeItem(item);
  await provider.confirmRemoteDeletion(item.revision);
  assert.equal(calls, 1);
});

test('iCloud deletion moves bytes into recoverable hidden directory and never deletes a changed version', async () => {
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cloud-sync-trash-'));
  const vault = path.join(tmp, 'vault'), cloud = path.join(tmp, 'cloud');
  fs.mkdirSync(vault); fs.mkdirSync(cloud);
  const provider = new ICloudProvider({ directory: cloud, syncPath: '' }, { vault: { adapter: new obsidian.FileSystemAdapter(vault) } });
  try {
    await provider.uploadFile('notes/a.md', bytes('keep'), null);
    const entry = await provider.getFileMetadata('notes/a.md');
    await assert.rejects(provider.deleteFile('notes/a.md', 'wrong'), /已变化/);
    await provider.deleteFile('notes/a.md', entry.etag);
    assert.equal(fs.existsSync(path.join(cloud, 'notes/a.md')), false);
    const recovery = fs.readdirSync(path.join(cloud, '.cloud-sync-trash'))[0];
    assert.equal(fs.readFileSync(path.join(cloud, '.cloud-sync-trash', recovery, 'notes/a.md'), 'utf8'), 'keep');
    assert.ok(!(await provider.listFiles('')).some(file => file.path.includes('.cloud-sync-trash')));
    assert.equal(provider.supportsLocalDeletion, false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('conflict restore creates a separate verified copy without overwriting the original', async () => {
  const h = harness(), store = new ConflictStore(h.plugin);
  h.local.set('note.md', bytes('current'));
  const backup = await store.backup('note.md', bytes('older'), 'remote');
  h.plugin.app.vault.createBinary = async (name, data) => {
    assert.ok(!h.local.has(name));
    h.local.set(name, data);
  };
  const entry = { path: backup };
  const restored = await store.restoreCopy(entry);
  assert.match(restored, /^Recovered-note-/);
  assert.equal(decode(h.local.get(restored)), 'older');
  assert.equal(decode(h.local.get('note.md')), 'current');
  h.local.set(backup, bytes('tampered'));
  await assert.rejects(store.restoreCopy(entry), /损坏/);
  assert.equal(h.plugin.syncInProgress, false);
});

test('Google and OneDrive change feeds reuse stored manifests when the service reports no changes', async () => {
  const previous = { cursor: 'old-token', files: [] };
  const google = new GoogleDriveProvider({ ...DEFAULT_SETTINGS.providerSettings.gdrive, accessToken: 'mock' });
  google.listFiles = async () => assert.fail('should reuse manifest');
  obsidian.requestUrl = async req => {
    assert.equal(new URL(req.url).searchParams.get('pageToken'), 'old-token');
    return { status: 200, headers: {}, json: { changes: [], newStartPageToken: 'new-token' } };
  };
  assert.equal((await google.listSnapshot('notes', previous)).cursor, 'new-token');
  const one = new OneDriveProvider({ ...DEFAULT_SETTINGS.providerSettings.onedrive, accessToken: 'mock' });
  one.listFiles = async () => assert.fail('should reuse manifest');
  const old = 'https://graph.microsoft.com/v1.0/me/drive/root/delta?token=old';
  const next = 'https://graph.microsoft.com/v1.0/me/drive/root/delta?token=new';
  obsidian.requestUrl = async req => {
    assert.equal(req.url, old);
    return { status: 200, headers: {}, json: { value: [], '@odata.deltaLink': next } };
  };
  assert.equal((await one.listSnapshot('notes', { cursor: old, files: [] })).cursor, next);
});

test('GitHub reuses an immutable tree snapshot across batches', async () => {
  const h = harness(), provider = new GitHubProvider(h.settings.providerSettings.github);
  provider.status = 'connected';
  provider.client.getHead = async () => 'head';
  provider.client.getCommitTree = async () => 'tree';
  let scans = 0;
  provider.client.getTree = async () => { scans++; return { truncated: false, tree: [] }; };
  await provider.beginBatch();
  await provider.commitBatch();
  await provider.beginBatch();
  await provider.commitBatch();
  assert.equal(scans, 1);
});

test('sync engine exercises actual disk files through the iCloud directory adapter', async () => {
  const fsp = require('node:fs/promises');
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cloud-sync-e2e-'));
  const root = path.join(tmp, 'vault'), cloud = path.join(tmp, 'cloud');
  fs.mkdirSync(root); fs.mkdirSync(cloud);
  const adapter = new obsidian.FileSystemAdapter(root);
  const at = p => path.join(root, p);
  adapter.exists = async p => fsp.stat(at(p)).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
  adapter.mkdir = p => fsp.mkdir(at(p), { recursive: true });
  adapter.readBinary = async p => new Uint8Array(await fsp.readFile(at(p))).buffer;
  adapter.read = p => fsp.readFile(at(p), 'utf8');
  adapter.write = (p, value) => fsp.writeFile(at(p), value);
  adapter.writeBinary = (p, value) => fsp.writeFile(at(p), new Uint8Array(value));
  adapter.rename = (p, q) => fsp.rename(at(p), at(q));
  adapter.remove = p => fsp.unlink(at(p));
  adapter.trashLocal = p => fsp.rename(at(p), at('.trash/' + path.basename(p)));
  adapter.stat = async p => {
    const s = await fsp.stat(at(p));
    return { type: s.isDirectory() ? 'folder' : 'file', size: s.size, mtime: s.mtimeMs };
  };
  adapter.list = async p => {
    const items = await fsp.readdir(at(p), { withFileTypes: true });
    const files = [], folders = [];
    for (const item of items) (item.isDirectory() ? folders : files).push(p ? p + '/' + item.name : item.name);
    return { files, folders };
  };
  const { plugin, settings } = harness();
  plugin.app.vault.adapter = adapter;
  settings.enabledProviders = ['icloud'];
  settings.providerSettings.icloud = { directory: cloud, syncPath: 'notes' };
  plugin.storageProviders = new Map([['icloud', new ICloudProvider(settings.providerSettings.icloud, plugin.app)]]);
  const engine = new SyncEngine(plugin, plugin.notificationManager);
  try {
    await adapter.mkdir('.obsidian/plugins/cloud-sync');
    await adapter.mkdir('nested');
    await adapter.writeBinary('nested/local.md', bytes('local'));
    await engine.performSync(true);
    assert.equal(fs.readFileSync(path.join(cloud, 'notes/nested/local.md'), 'utf8'), 'local');
    await fsp.writeFile(path.join(cloud, 'notes/remote.md'), 'remote');
    await engine.performSync(true);
    assert.equal(await adapter.read('remote.md'), 'remote');
    settings.deleteLocalExtraFiles = true;
    await fsp.unlink(path.join(cloud, 'notes/remote.md'));
    await engine.performSync(true);
    assert.equal(await adapter.read('remote.md'), 'remote');
    assert.equal(fs.readFileSync(path.join(cloud, 'notes/remote.md'), 'utf8'), 'remote');
    settings.deleteRemoteExtraFiles = true;
    await adapter.remove('nested/local.md');
    await engine.performSync(true);
    assert.equal(fs.existsSync(path.join(cloud, 'notes/nested/local.md')), false);
    assert.ok(fs.existsSync(path.join(cloud, '.cloud-sync-trash')));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('provider policy preserves global exclusions and selects automatic targets independently', async () => {
  const h = harness();
  h.settings.enabledProviders = ['github', 'webdav'];
  h.settings.ignoreFolders = ['private'];
  h.settings.providerPolicies.github = {
    custom: true, direction: 'downloadOnly', autoSync: false,
    ignoreFolders: ['work'], ignoreFiles: [], ignoreExtensions: ['png']
  };
  const effective = effectiveSettings(h.settings, 'github');
  assert.equal(effective.syncDirection, 'downloadOnly');
  assert.deepEqual(effective.ignoreFolders, ['private', 'work']);
  assert.deepEqual(h.settings.ignoreFolders, ['private']);
  assert.deepEqual(scheduledProviders(h.settings), ['webdav']);
  assert.equal(effectiveSettings(h.settings, 'webdav').syncDirection, 'bidirectional');
  await h.plugin.saveData(h.settings);
});

test('sync engine uses provider direction and automatic selection instead of global policy', async () => {
  const h = harness();
  h.settings.enabledProviders = ['github', 'webdav'];
  h.settings.providerPolicies.webdav = { custom: true, direction: 'downloadOnly', autoSync: true, ignoreFolders: [], ignoreFiles: [], ignoreExtensions: [] };
  h.settings.providerPolicies.github.custom = true;
  h.settings.providerPolicies.github.autoSync = false;
  h.remote.set('remote.md', bytes('cloud'));
  h.local.set('local.md', bytes('local'));
  h.adapter.list = async () => ({ files: [...h.local.keys()].filter(p => !p.startsWith('.')), folders: [] });
  h.adapter.stat = async p => ({ type: 'file', mtime: 1000, size: h.local.get(p).byteLength });
  Object.assign(h.provider, { getName: () => 'WebDAV', getStatus: () => 'connected', disconnect: async () => {}, folderExists: async () => true,
    listFiles: async () => [{ path: 'remote.md', name: 'remote.md', size: 5, modifiedTime: new Date(1000), isFolder: false, etag: await gitBlobSha(bytes('cloud')) }] });
  h.plugin.storageProviders = new Map([['github', { getName: () => assert.fail('auto-disabled provider executed') }], ['webdav', h.provider]]);
  const events = [];
  await new SyncEngine(h.plugin, h.plugin.notificationManager).performSync(true, () => {}, event => events.push(event));
  assert.equal(decode(h.local.get('remote.md')), 'cloud');
  assert.equal(h.remote.has('local.md'), false);
  assert.ok(events.some(event => event.kind === 'action' && event.action === 'download'));
});

test('task manager persists confirmed operations and failure details without tokens', async () => {
  const h = harness();
  h.plugin.ensureProvidersInitialized = async () => true;
  h.plugin.syncEngine = { performSync: async (_, guard, event) => {
    guard();
    event({ kind: 'progress', provider: 'github', message: 'test' });
    event({ kind: 'plan', provider: 'github', total: 3 });
    event({ kind: 'action', provider: 'github', action: 'upload', count: 2 });
    event({ kind: 'unchanged', provider: 'github', count: 5 });
    event({ kind: 'failure', provider: 'github', path: 'a.md', code: 'CONFLICT', message: 'Bearer secret-token https://example.test/path' });
    throw new Error('conflict');
  } };
  const manager = new SyncManager(h.plugin, h.plugin.notificationManager);
  assert.equal(await manager.manualSync(), false);
  const [task] = await new TaskHistory(h.plugin).list();
  assert.equal(task.outcome, 'failed');
  assert.equal(task.counts.upload, 2);
  assert.equal(task.counts.unchanged, 5);
  assert.equal(task.failed.path, 'a.md');
  assert.equal(task.results[0].counts.upload, 2);
  assert.equal(task.results[0].outcome, 'failed');
  assert.doesNotMatch(JSON.stringify(task), /secret-token|example.test/);
});

test('task history retains at most 100 records and newest first', async () => {
  const h = harness(), store = new TaskHistory(h.plugin);
  for (let i = 0; i < 105; i++) await store.append({ id: String(i), start: i, end: i + 1,
    automatic: false, outcome: 'success', providers: ['github'], counts: emptyCounts(), results: [{ provider: 'github', outcome: 'success', counts: emptyCounts(), planned: 0 }] });
  const records = await store.list();
  assert.equal(records.length, 100);
  assert.equal(records[0].id, '104');
  assert.equal(records.at(-1).id, '5');
});

test('local hash cache verifies stat and invalidates on file changes', async () => {
  const h = harness(), cache = new LocalHashCache(h.plugin);
  let mtime = 1, ctime = 1, content = bytes('one'), reads = 0;
  h.adapter.stat = async () => ({ type: 'file', size: content.byteLength, mtime, ctime });
  const read = async () => { reads++; return content; };
  const first = await cache.hash('notes/a.md', read);
  assert.equal(await cache.hash('notes/a.md', read), first);
  assert.equal(reads, 1);
  content = bytes('two'); ctime++;
  assert.notEqual(await cache.hash('notes/a.md', read), first);
  cache.invalidate('notes');
  await cache.hash('notes/a.md', read);
  assert.equal(reads, 3);
});

test('Microsoft device authorization handles pending then success without exposing device code to UI', async () => {
  const oauth = new MicrosoftDeviceOAuth(async () => {});
  let calls = 0;
  obsidian.requestUrl = async req => {
    calls++;
    if (req.url.endsWith('/devicecode')) return { status: 200, headers: {}, json: {
      user_code: 'ABCD', device_code: 'private-code', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 5
    }};
    assert.equal(new URLSearchParams(req.body).get('device_code'), 'private-code');
    return calls === 2 ? { status: 400, headers: {}, json: { error: 'authorization_pending' } }
      : { status: 200, headers: {}, json: { access_token: 'a', refresh_token: 'r', expires_in: 3600 } };
  };
  const tokens = await oauth.authorize({ ...DEFAULT_SETTINGS.providerSettings.onedrive, clientId: 'public' }, challenge => {
    assert.deepEqual(challenge, { userCode: 'ABCD', verificationUrl: 'https://microsoft.com/devicelogin' });
  });
  assert.equal(tokens.refreshToken, 'r');
  assert.equal(calls, 3);
});

test('conflict comparison safely previews UTF-8 text without modifying either version', async () => {
  const h = harness(), store = new ConflictStore(h.plugin);
  const backup = await store.backup('note.md', bytes('before'), 'local');
  h.local.set('note.md', bytes('after'));
  const result = await store.compare({ path: backup });
  assert.equal(result.backupText, 'before');
  assert.equal(result.currentText, 'after');
  assert.equal(decode(h.local.get('note.md')), 'after');
});

test('line diff highlights changes while bounding large comparisons', () => {
  const diff = compareLines('same\nold\nend', 'same\nnew\nend');
  assert.deepEqual(diff.left.map(line => line.changed), [false, true, false]);
  assert.deepEqual(diff.right.map(line => line.changed), [false, true, false]);
  assert.equal(compareLines('a\n'.repeat(2000), 'b\n'.repeat(2000)), undefined);
});

test('large Vault planner handles 20000 unchanged files without remote content reads', async () => {
  const h = harness(), count = 20000, hash = 'a'.repeat(64);
  const locals = [], remotes = [], history = Object.create(null);
  for (let index = 0; index < count; index++) {
    const p = 'folder-' + Math.floor(index / 100) + '/note-' + index + '.md';
    locals.push({ path: p, isFolder: false, size: 10, mtime: 1000 });
    remotes.push({ path: p, isFolder: false, size: 10, etag: 'revision-' + index, modifiedTime: new Date(1000) });
    history[p] = { localHash: hash, remoteHash: hash, remoteRevision: 'revision-' + index };
  }
  let reads = 0;
  const planner = new SyncPlanner({ assertCurrent() {}, localHash: async () => { reads++; return hash; }, remoteHashes: async () => assert.fail('unchanged remote bytes must not be downloaded') });
  const start = performance.now();
  const plan = await planner.build(h.provider, locals, remotes, 'github', h.settings, 'bidirectional', history, '');
  assert.equal(plan.unchanged, count);
  assert.equal(plan.actions.length, 0);
  assert.equal(reads, count);
  console.log('20000-file in-memory planner: ' + Math.round(performance.now() - start) + ' ms');
});

test('manual conflict merge creates a separate copy without changing the backup or original', async () => {
  const h = harness(), store = new ConflictStore(h.plugin);
  h.plugin.app.vault.createBinary = async (p, data) => { assert.equal(h.local.has(p), false); h.local.set(p, data); };
  const backup = await store.backup('note.md', bytes('old'), 'local');
  h.local.set('note.md', bytes('current'));
  const merged = await store.restoreCopy({ path: backup }, 'merged');
  assert.equal(decode(h.local.get(merged)), 'merged');
  assert.equal(decode(h.local.get('note.md')), 'current');
  assert.equal(decode(h.local.get(backup)), 'old');
});
