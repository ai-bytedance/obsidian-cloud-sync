import { TFolder, TAbstractFile, EventRef } from 'obsidian';
import CloudSyncPlugin from '@main';
import { SyncFileFilter } from '@src/utils/sync-file-filter';

export class FileEventHandler {
  private events: EventRef[] = [];
  constructor(private plugin: CloudSyncPlugin) {}

  registerFileEvents() {
    if (this.events.length) return;
    const vault = this.plugin.app.vault;
    const changed = (file: TAbstractFile) => {
      this.plugin.localHashes?.invalidate(file.path, file instanceof TFolder);
      if (!this.shouldExclude(file)) this.plugin.autoSyncManager.requestFileSync();
    };
    this.events = [
      vault.on('create', changed), vault.on('modify', changed), vault.on('delete', changed),
      vault.on('rename', (file, oldPath) => {
        this.plugin.localHashes?.invalidate(oldPath, file instanceof TFolder);
        this.plugin.localHashes?.invalidate(file.path, file instanceof TFolder);
        if (!this.shouldExclude(file) || !this.excludedPath(oldPath, file instanceof TFolder)) this.plugin.autoSyncManager.requestFileSync();
      })
    ];
  }

  unregisterFileEvents() {
    for (const event of this.events) this.plugin.app.vault.offref(event);
    this.events = [];
  }

  private shouldExclude(file: TAbstractFile) {
    return this.excludedPath(file.path, file instanceof TFolder);
  }
  private excludedPath(path: string, folder: boolean) {
    try {
      return folder ? SyncFileFilter.shouldExcludeDirectory(path, this.plugin.settings) : SyncFileFilter.shouldExcludeFile({ path }, this.plugin.settings);
    } catch { return false; } // The shared task preflight reports invalid rules without touching files.
  }
}
