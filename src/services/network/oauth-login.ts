import { Platform } from 'obsidian';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { CloudDriveSettings } from '@models/plugin-settings';
import { HttpRequest } from '@providers/common/http-request';
import { OAuthProvider } from './oauth-token-service';

function base64url(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function createAuthorizationRequest(type: OAuthProvider, clientId: string, redirect: string) {
  if (!clientId.trim()) throw new Error('请先填写 OAuth 客户端 ID');
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const url = new URL(type === 'gdrive' ? 'https://accounts.google.com/o/oauth2/v2/auth' :
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
  url.search = new URLSearchParams({
    client_id: clientId.trim(), redirect_uri: redirect, response_type: 'code',
    state, code_challenge: challenge, code_challenge_method: 'S256',
    scope: type === 'gdrive' ? 'https://www.googleapis.com/auth/drive' : 'Files.ReadWrite offline_access',
    ...(type === 'gdrive' ? { access_type: 'offline', prompt: 'consent' } : { prompt: 'select_account' })
  }).toString();
  return { url: url.href, verifier, state };
}

export function parseAuthorizationCallback(url: URL, expectedState: string): string {
  if (url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== expectedState) {
    throw new Error('OAuth 回调状态不匹配');
  }
  if (url.searchParams.has('error')) throw new Error('OAuth 授权被拒绝或取消');
  const codes = url.searchParams.getAll('code');
  if (codes.length !== 1 || !codes[0]) throw new Error('OAuth 回调缺少授权码');
  return codes[0];
}

export async function exchangeAuthorizationCode(type: OAuthProvider, config: CloudDriveSettings,
                                                 code: string, verifier: string, redirect: string) {
  const endpoint = type === 'gdrive' ? 'https://oauth2.googleapis.com/token' :
    'https://login.microsoftonline.com/common/oauth2/v2.0/token';
  const body = new URLSearchParams({ client_id: config.clientId.trim(), code, code_verifier: verifier,
    redirect_uri: redirect, grant_type: 'authorization_code' });
  if (type === 'gdrive' && config.clientSecret.trim()) body.set('client_secret', config.clientSecret.trim());
  const response = await new HttpRequest('OAuth').send({
    url: endpoint, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString()
  });
  const token = response.json;
  if (typeof token?.access_token !== 'string' || !token.access_token || typeof token.refresh_token !== 'string' ||
      !token.refresh_token || !Number.isFinite(Number(token.expires_in)) || Number(token.expires_in) <= 0) {
    throw new Error('OAuth 未返回有效访问和刷新令牌，请检查应用授权设置');
  }
  return { accessToken: token.access_token as string, refreshToken: token.refresh_token as string,
    expiresAt: Date.now() + Number(token.expires_in) * 1000 };
}

export class OAuthLogin {
  private stop?: () => void;
  constructor(private openBrowser: (url: string) => Promise<void> = async url => {
    if (!Platform.isDesktopApp) throw new Error('浏览器回环授权仅支持桌面端');
    await require('electron').shell.openExternal(url);
  }) {}
  cancel() { this.stop?.(); }

  async authorize(type: OAuthProvider, config: CloudDriveSettings) {
    if (!Platform.isDesktopApp) throw new Error('浏览器授权仅支持桌面版');
    if (this.stop) throw new Error('已有授权流程正在进行');
    if (!config.clientId.trim()) throw new Error('请先填写 OAuth 客户端 ID');
    const http: typeof import('http') = require('http');
    const server: Server = http.createServer();
    let cancelled = false;
    let rejectCallback: (error: Error) => void = () => {};
    let rejectListen: (error: Error) => void = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const close = () => { server.close(); server.closeAllConnections?.(); };
    this.stop = () => {
      cancelled = true;
      rejectListen(new Error('OAuth 授权已取消'));
      rejectCallback(new Error('OAuth 授权已取消'));
      close();
    };
    try {
      await new Promise<void>((resolve, reject) => {
        rejectListen = reject;
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
      });
      if (cancelled) throw new Error('OAuth 授权已取消');
      const port = (server.address() as AddressInfo).port;
      // Entra ignores the port of localhost redirects, not arbitrary IP-based URIs.
      const redirect = type === 'onedrive' ? 'http://localhost:' + port + '/callback' : 'http://127.0.0.1:' + port + '/';
      const authorization = await createAuthorizationRequest(type, config.clientId, redirect);
      if (cancelled) throw new Error('OAuth 授权已取消');
      const callback = new Promise<string>((resolve, reject) => {
        rejectCallback = reject;
        timer = setTimeout(() => reject(new Error('OAuth 授权超时')), 5 * 60 * 1000);
        server.on('request', (request, response) => {
          let url: URL;
          try { url = new URL(request.url || '/', redirect); }
          catch { response.writeHead(400).end('Invalid request'); return; }
          response.setHeader('Content-Type', 'text/plain; charset=utf-8');
          response.setHeader('Cache-Control', 'no-store');
          if (request.method !== 'GET' || url.origin !== new URL(redirect).origin ||
              url.pathname !== new URL(redirect).pathname || request.headers.host !== new URL(redirect).host) {
            response.writeHead(404).end('Not found');
            return;
          }
          try {
            const code = parseAuthorizationCallback(url, authorization.state);
            response.end('Cloud Sync: authorization received. Return to Obsidian.', () => resolve(code));
          } catch (error) {
            response.writeHead(400).end('Cloud Sync: authorization failed. Return to Obsidian.');
            // Ignore unrelated/mismatched callbacks; only the intended state may end the flow.
            if (url.searchParams.get('state') === authorization.state) reject(error);
          }
        });
      });
      void callback.catch(() => {});
      // Electron opens the system browser rather than embedding a login page.
      void Promise.resolve().then(() => this.openBrowser(authorization.url))
        .catch(() => rejectCallback(new Error('无法打开系统浏览器')));
      const code = await callback;
      if (cancelled) throw new Error('OAuth 授权已取消');
      close();
      const tokens = await exchangeAuthorizationCode(type, config, code, authorization.verifier, redirect);
      if (cancelled) throw new Error('OAuth 授权已取消');
      return tokens;
    } finally {
      if (timer) clearTimeout(timer);
      close();
      this.stop = undefined;
    }
  }
}
