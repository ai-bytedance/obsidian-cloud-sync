import { PluginSettings, StorageProviderType } from '@models/plugin-settings';

export function effectiveSettings(settings: PluginSettings, type: StorageProviderType): PluginSettings {
  const policy = settings.providerPolicies[type];
  if (!policy.custom) return settings;
  // Global exclusions are safety boundaries, never overridden by a provider.
  return {
    ...settings, syncDirection: policy.direction,
    ignoreFolders: [...new Set([...settings.ignoreFolders, ...policy.ignoreFolders])],
    ignoreFiles: [...new Set([...settings.ignoreFiles, ...policy.ignoreFiles])],
    ignoreExtensions: [...new Set([...settings.ignoreExtensions, ...policy.ignoreExtensions])]
  };
}

export function scheduledProviders(settings: PluginSettings): StorageProviderType[] {
  return settings.enabledProviders.filter(type => {
    const policy = settings.providerPolicies[type];
    return !policy.custom || policy.autoSync;
  });
}
