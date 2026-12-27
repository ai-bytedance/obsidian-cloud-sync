import { LogLevel } from '@models/plugin-settings';

const levels: Record<LogLevel, number> = { debug: 0, info: 1, warning: 2, error: 3 };

function redact(message: string): string {
  return message
    .replace(/github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9]+/g, '[REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [REDACTED]')
    .replace(/https?:\/\/[^\s]+/gi, '[URL]');
}

export class ModuleLogger {
  constructor(private service: LogService, private module: string) {}
  debug(message: string, data?: unknown) { this.service.logWithModule('debug', this.module, message, data); }
  info(message: string, data?: unknown) { this.service.logWithModule('info', this.module, message, data); }
  warning(message: string, data?: unknown) { this.service.logWithModule('warning', this.module, message, data); }
  error(message: string, data?: unknown) { this.service.logWithModule('error', this.module, message, data); }
}

export class LogService {
  private entries: Array<{ level: LogLevel; line: string }> = [];
  constructor(private level: LogLevel = 'info') {}
  setLogLevel(level: LogLevel) { this.level = level; }
  getModuleLogger(module: string) { return new ModuleLogger(this, module); }
  logWithModule(level: LogLevel, module: string, message: string, data?: unknown) {
    if (levels[level] < levels[this.level]) return;
    const detail = data instanceof Error ? ' ' + data.message : '';
    const line = redact(new Date().toISOString() + ' [' + level + '] [' + module + '] ' + message + detail).slice(0, 4000);
    this.entries.push({ level, line });
    if (this.entries.length > 1000) this.entries.shift();
    if (level === 'error') console.error('[Cloud Sync] ' + line);
    else if (this.level === 'debug') console[level === 'warning' ? 'warn' : level]('[Cloud Sync] ' + line);
  }
  export(level: LogLevel = this.level) {
    return '=== Cloud Sync ===\n' + this.entries.filter(entry => levels[entry.level] >= levels[level]).map(entry => entry.line).join('\n');
  }
}
