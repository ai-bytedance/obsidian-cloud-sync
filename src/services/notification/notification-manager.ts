import { Notice } from 'obsidian';

export class NotificationManager {
  private active = new Map<string, { notice: Notice; timer: ReturnType<typeof setTimeout> }>();

  show(id: string, message: string, timeout = 4000) {
    this.clear(id);
    const notice = new Notice(message, timeout);
    const timer = setTimeout(() => this.active.delete(id), timeout);
    this.active.set(id, { notice, timer });
  }

  clear(id: string) {
    const item = this.active.get(id);
    if (!item) return;
    clearTimeout(item.timer);
    item.notice.hide();
    this.active.delete(id);
  }

  clearAll() {
    for (const id of this.active.keys()) this.clear(id);
  }
}
