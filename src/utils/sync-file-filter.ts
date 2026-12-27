import { PluginSettings, FilterMode } from '@models/plugin-settings';
import { TFile, normalizePath } from 'obsidian';
import CloudSyncPlugin from '@main';

export const FILTER_FIELDS = ['ignoreFolders', 'ignoreFiles', 'ignoreExtensions'] as const;

export class SyncFileFilter {
  private static configDir = '.obsidian';
  private static compiled = new Map<string, RegExp>();

  static configureConfigDir(plugin: CloudSyncPlugin) { this.configDir = plugin.app.vault.configDir; }

  static detectFilterMode(pattern: string): FilterMode {
    if (pattern.startsWith('/') && pattern.endsWith('/')) return 'regex';
    if (/[*?]/.test(pattern)) return 'wildcard';
    return 'simple';
  }

  static patternToRegex(pattern: string, mode: FilterMode): RegExp {
    const key = mode + ':' + pattern;
    const cached = this.compiled.get(key);
    if (cached) return cached;
    const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      const regex = mode === 'regex' ? new RegExp(pattern.slice(1, -1)) : mode === 'wildcard'
        ? new RegExp('^' + pattern.split(/([*?])/).map(part => part === '*' ? '.*' : part === '?' ? '.' : escape(part)).join('') + '$')
        : new RegExp(escape(pattern));
      if (this.compiled.size >= 512) this.compiled.clear();
      this.compiled.set(key, regex);
      return regex;
    } catch { throw Object.assign(new Error('无效过滤规则: ' + pattern), { code: 'INVALID_FILTER' }); }
  }

  static validateRules(rules: string[]) {
    for (const pattern of rules) if (pattern.trim()) this.patternToRegex(pattern, this.detectFilterMode(pattern));
  }

  static validate(settings: PluginSettings) {
    for (const field of FILTER_FIELDS) this.validateRules(settings[field]);
  }

  static isPathMatched(path: string, pattern: string, mode: FilterMode): boolean {
    return !!pattern.trim() && this.patternToRegex(pattern, mode).test(path);
  }

  private static matches(value: string, patterns: string[]) {
    return patterns.find(pattern => this.isPathMatched(value, pattern, this.detectFilterMode(pattern)));
  }

  static directoryReason(dirPath: string, settings: PluginSettings): string | undefined {
    const path = normalizePath(dirPath).replace(/\/$/, '');
    if (path === this.configDir || path.startsWith(this.configDir + '/')) return 'Obsidian 配置目录';
    const segments = path.split('/');
    if (segments.some(segment => segment.startsWith('.') && segment !== '.')) return '隐藏目录';
    for (let index = 0; index < segments.length; index++) {
      const match = this.matches(segments[index], settings.ignoreFolders) || this.matches(segments.slice(0, index + 1).join('/'), settings.ignoreFolders);
      if (match) return '忽略目录规则: ' + match;
    }
    return undefined;
  }

  static fileReason(file: TFile | { path: string }, settings: PluginSettings): string | undefined {
    const path = normalizePath(file.path);
    const name = path.split('/').pop() || '';
    const extension = file instanceof TFile ? file.extension : (name.includes('.') ? name.split('.').pop() || '' : '');
    const parent = path.split('/').slice(0, -1).join('/');
    const directory = parent && this.directoryReason(parent, settings);
    if (directory) return directory;
    if (path.length > 200) return '路径超过 200 字符';
    if (name.startsWith('.')) return '隐藏文件';
    const fileMatch = this.matches(name, settings.ignoreFiles) || this.matches(path, settings.ignoreFiles);
    if (fileMatch) return '忽略文件规则: ' + fileMatch;
    const extMatch = extension && this.matches(extension, settings.ignoreExtensions);
    if (extMatch) return '忽略扩展名规则: ' + extMatch;
    return undefined;
  }

  static shouldExcludeFile(file: TFile | { path: string }, settings: PluginSettings) { return !!this.fileReason(file, settings); }
  static shouldExcludeDirectory(path: string, settings: PluginSettings) { return !!this.directoryReason(path, settings); }
}
