import { requestUrl, RequestUrlParam, RequestUrlResponse } from 'obsidian';
import { StorageProviderError } from './storage-provider';

export function httpError(service: string, status: number, headers: Record<string, string> = {}) {
  const retryAfter = header(headers, 'retry-after');
  const limited = status === 429 || (status === 403 && (header(headers, 'x-ratelimit-remaining') === '0' || !!retryAfter));
  const code = limited ? 'RATE_LIMIT' : status === 404 ? 'NOT_FOUND' : status === 410 ? 'GONE' : status === 401 || status === 403 ? 'AUTH_FAILED' :
    status === 409 || status === 412 ? 'CONFLICT' : status === 416 ? 'RANGE_NOT_SATISFIABLE' : status === 405 ? 'METHOD_NOT_ALLOWED' :
    status >= 500 ? 'SERVER_ERROR' : 'HTTP_ERROR';
  return new StorageProviderError(service + ' 请求失败 (' + status + ')', code);
}

function header(headers: Record<string, string>, name: string) {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
}

function retryDelay(response: RequestUrlResponse, attempt: number) {
  const value = header(response.headers, 'retry-after');
  if (!value) return 1000 * 2 ** attempt;
  const seconds = Number(value);
  return Math.max(0, Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now());
}

export class HttpRequest {
  private guard = () => {};
  constructor(private readonly service: string, private readonly readTimeout = 60000) {}

  setGuard(guard: () => void) { this.guard = guard; }

  async send(params: RequestUrlParam, beforeAttempt: () => Promise<void> = async () => {},
             acceptedStatuses: number[] = []): Promise<RequestUrlResponse> {
    const read = ['GET', 'HEAD', 'PROPFIND'].includes((params.method || 'GET').toUpperCase());
    for (let attempt = 0; ; attempt++) {
      this.guard();
      await beforeAttempt();
      this.guard();
      let response: RequestUrlResponse;
      try {
        const request = requestUrl({ ...params, throw: false });
        // requestUrl does not expose cancellation. Only reads may time out
        // locally; a mutation must settle before another sync can start.
        response = read ? await this.waitForRead(request) : await request;
      } catch (error) {
        if (error instanceof StorageProviderError) throw error;
        if (!read || attempt >= 2) throw new StorageProviderError(this.service + ' 网络请求失败', 'NETWORK_ERROR');
        await this.wait(1000 * 2 ** attempt);
        continue;
      }
      if (read) this.guard();
      if ((response.status >= 200 && response.status < 300) || acceptedStatuses.includes(response.status)) return response;
      const error = httpError(this.service, response.status, response.headers);
      const delay = retryDelay(response, attempt);
      if (read && attempt < 2 && (error.code === 'SERVER_ERROR' || error.code === 'RATE_LIMIT') &&
          Number.isFinite(delay) && delay <= 30000) {
        await this.wait(delay);
        continue;
      }
      throw error;
    }
  }

  private async waitForRead(request: Promise<RequestUrlResponse>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancellation: ReturnType<typeof setInterval> | undefined;
    try {
      return await Promise.race([request, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new StorageProviderError(this.service + ' 读取请求超时', 'TIMEOUT')), this.readTimeout);
        cancellation = setInterval(() => {
          try { this.guard(); } catch (error) {
            reject(new StorageProviderError(error instanceof Error ? error.message : '同步已取消', 'CANCELLED'));
          }
        }, 250);
      })]);
    } finally {
      if (timer) clearTimeout(timer);
      if (cancellation) clearInterval(cancellation);
    }
  }

  private async wait(delay: number) {
    const deadline = Date.now() + delay;
    while (Date.now() < deadline) {
      this.guard();
      await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(0, deadline - Date.now()))));
    }
    this.guard();
  }
}
