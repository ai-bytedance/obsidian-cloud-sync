import { Platform } from 'obsidian';

export enum NetworkType {
  WIFI = 'wifi', CELLULAR = 'cellular', ETHERNET = 'ethernet', UNKNOWN = 'unknown', NONE = 'none'
}

interface NetworkInformation extends EventTarget {
  type?: string;
}

export class NetworkService {
  private static instance: NetworkService;
  private listeners = new Set<(online: boolean, type: NetworkType) => void>();
  private registered = false;
  private connection?: NetworkInformation;
  private notify = () => {
    const type = this.getNetworkType();
    for (const listener of this.listeners) listener(navigator.onLine, type);
  };

  static getInstance(): NetworkService {
    if (!this.instance) this.instance = new NetworkService();
    this.instance.registerEvents();
    return this.instance;
  }

  private registerEvents() {
    if (this.registered) return;
    window.addEventListener('online', this.notify);
    window.addEventListener('offline', this.notify);
    this.connection = (navigator as Navigator & { connection?: NetworkInformation }).connection;
    this.connection?.addEventListener('change', this.notify);
    this.registered = true;
  }

  unregisterEvents() {
    if (!this.registered) return;
    window.removeEventListener('online', this.notify);
    window.removeEventListener('offline', this.notify);
    this.connection?.removeEventListener('change', this.notify);
    this.listeners.clear();
    this.registered = false;
  }

  getNetworkType(): NetworkType {
    if (!navigator.onLine) return NetworkType.NONE;
    switch (this.connection?.type) {
      case 'wifi': return NetworkType.WIFI;
      case 'ethernet': return NetworkType.ETHERNET;
      case 'cellular': return NetworkType.CELLULAR;
      default: return NetworkType.UNKNOWN;
    }
  }

  shouldSync(detection: boolean): boolean {
    if (!navigator.onLine) return false;
    if (!detection) return true;
    const type = this.getNetworkType();
    return type === NetworkType.WIFI || type === NetworkType.ETHERNET ||
      (Platform.isDesktopApp && type === NetworkType.UNKNOWN);
  }

  addNetworkStatusListener(listener: (online: boolean, type: NetworkType) => void) { this.listeners.add(listener); }
  removeNetworkStatusListener(listener: (online: boolean, type: NetworkType) => void) { this.listeners.delete(listener); }
}
