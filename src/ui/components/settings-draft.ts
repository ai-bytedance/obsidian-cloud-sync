import CloudSyncPlugin from '@main';

const clone = <T>(value: T): T => value === undefined ? value : JSON.parse(JSON.stringify(value));

// Arrays are indivisible form fields; object leaves from unrelated edits survive.
export function mergeSettingsEdits<T>(baseline: T, draft: T, latest: T): T {
  if (JSON.stringify(baseline) === JSON.stringify(draft)) return clone(latest);
  if (baseline && draft && latest && typeof baseline === 'object' && typeof draft === 'object' && typeof latest === 'object' &&
      !Array.isArray(baseline) && !Array.isArray(draft) && !Array.isArray(latest)) {
    const before = baseline as Record<string, unknown>, next = draft as Record<string, unknown>;
    const current = latest as Record<string, unknown>;
    return Object.fromEntries(Object.keys(next).map(key => [key, mergeSettingsEdits(before[key], next[key], current[key])])) as T;
  }
  return clone(draft);
}

export function createSettingsDraft(plugin: CloudSyncPlugin) {
  const settings = clone(plugin.settings);
  let baseline = clone(settings);
  let disposed = false;
  const save = async () => {
    if (disposed || plugin.isUnloading) throw new Error('设置页面已更新，请重新操作');
    const next = mergeSettingsEdits(baseline, settings, plugin.settings);
    const submitted = clone(settings), previous = baseline;
    try {
      const pending = plugin.saveSettings(next);
      baseline = submitted;
      await pending;
    } catch (error) {
      if (baseline === submitted) baseline = previous;
      plugin.notificationManager.show('settings-save', '设置保存失败: ' + error.message);
      throw error;
    }
  };
  return { settings, save, dispose: () => { disposed = true; } };
}

export type SaveDraft = () => Promise<void>;
