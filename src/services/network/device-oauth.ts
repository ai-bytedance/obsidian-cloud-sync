import { HttpRequest } from '@providers/common/http-request';
import { CloudDriveSettings } from '@models/plugin-settings';

export interface DeviceChallenge {
  userCode: string;
  verificationUrl: string;
}

export class MicrosoftDeviceOAuth {
  private active = false;
  private cancelled = false;
  cancel() { this.cancelled = true; }

  constructor(private delay: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))) {}

  async authorize(config: CloudDriveSettings, onChallenge: (challenge: DeviceChallenge) => void) {
    if (this.active) throw new Error('已有授权流程正在进行');
    if (!config.clientId.trim()) throw new Error('请先填写 OAuth 客户端 ID');
    this.active = true;
    this.cancelled = false;
    const guard = () => { if (this.cancelled) throw new Error('OAuth 授权已取消'); };
    const http = new HttpRequest('Microsoft OAuth');
    http.setGuard(guard);
    const endpoint = 'https://login.microsoftonline.com/common/oauth2/v2.0/';
    const post = (resource: string, params: Record<string, string>, accepted: number[] = []) =>
      http.send({ url: endpoint + resource, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString() }, undefined, accepted);
    try {
      const response = (await post('devicecode', { client_id: config.clientId.trim(), scope: 'Files.ReadWrite offline_access' })).json;
      const url = new URL(response.verification_uri);
      if (url.protocol !== 'https:' || !['microsoft.com', 'www.microsoft.com', 'login.microsoftonline.com'].includes(url.hostname) ||
          url.username || url.password || !response.user_code || !response.device_code ||
          !Number.isFinite(Number(response.expires_in)) || Number(response.expires_in) <= 0) throw new Error('设备授权响应无效');
      const deadline = Date.now() + Math.min(900, Number(response.expires_in)) * 1000;
      let interval = Math.max(5, Number(response.interval) || 5);
      guard();
      onChallenge({ userCode: response.user_code, verificationUrl: url.href });
      while (Date.now() < deadline) {
        for (let elapsed = 0; elapsed < interval * 1000 && Date.now() < deadline; elapsed += 250) {
          guard();
          await this.delay(250);
        }
        guard();
        if (Date.now() >= deadline) break;
        const result = await post('token', { client_id: config.clientId.trim(), grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: response.device_code }, [400]);
        guard();
        const token = result.json;
        if (result.status === 200) {
          if (typeof token.access_token !== 'string' || !token.access_token || typeof token.refresh_token !== 'string' || !token.refresh_token || !Number.isFinite(Number(token.expires_in)) ||
              Number(token.expires_in) <= 0) throw new Error('OAuth 未返回有效令牌');
          return { accessToken: String(token.access_token), refreshToken: String(token.refresh_token),
            expiresAt: Date.now() + Number(token.expires_in) * 1000 };
        }
        if (token.error === 'authorization_pending') continue;
        if (token.error === 'slow_down') { interval += 5; continue; }
        throw new Error(token.error === 'authorization_declined' ? 'OAuth 授权被拒绝' : '设备授权未完成，请重新登录');
      }
      throw new Error('设备授权已过期');
    } finally { this.active = false; }
  }
}
