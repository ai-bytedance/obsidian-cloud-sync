import { GenericWebDAVVendor } from './generic-vendor';

export class JianguoyunWebDAVVendor extends GenericWebDAVVendor {
  private lastRequest = 0;
  getName() { return '坚果云'; }

  protected async beforeRequest() {
    const delay = this.config.isPaidUser ? 100 :
      this.config.requestDelay === 'very-slow' ? 1000 : this.config.requestDelay === 'slow' ? 500 : 200;
    const wait = this.lastRequest + delay - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    this.lastRequest = Date.now();
  }

  protected getHeaders(): Record<string, string> {
    return { Authorization: this.getAuthHeader(), Accept: '*/*', 'Cache-Control': 'no-cache' };
  }
}
