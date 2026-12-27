import { CloudDriveSettings } from '@models/plugin-settings';
import { HttpRequest } from '@providers/common/http-request';

export type OAuthProvider = 'gdrive' | 'onedrive';
const refreshing = new Set<OAuthProvider>();

export async function refreshAccessToken(type: OAuthProvider, config: CloudDriveSettings, force = false): Promise<boolean> {
  if (!force && config.accessToken.trim() && (
    config.expiresAt > Date.now() + 120000 || (!config.expiresAt && !config.refreshToken.trim())
  )) return false;
  if (!config.clientId.trim() || !config.refreshToken.trim()) {
    if (force || !config.accessToken.trim() || config.expiresAt) throw new Error('访问令牌不可用，请重新授权或填写刷新凭据');
    return false;
  }
  if (refreshing.has(type)) throw new Error('该云盘正在刷新授权，请稍后再试');
  refreshing.add(type);
  try {
    const endpoint = type === 'gdrive' ? 'https://oauth2.googleapis.com/token' : 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
    const body = new URLSearchParams({ client_id: config.clientId.trim(), refresh_token: config.refreshToken.trim(), grant_type: 'refresh_token' });
    if (type === 'gdrive' && config.clientSecret.trim()) body.set('client_secret', config.clientSecret.trim());
    const response = await new HttpRequest(type === 'gdrive' ? 'Google OAuth' : 'Microsoft OAuth').send({
      url: endpoint, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString()
    });
    const token = response.json;
    if (!token || typeof token.access_token !== 'string' || !token.access_token ||
        !Number.isFinite(Number(token.expires_in)) || Number(token.expires_in) <= 0) throw new Error('OAuth 返回无效的令牌');
    config.accessToken = token.access_token;
    config.expiresAt = Date.now() + Number(token.expires_in) * 1000;
    if (typeof token.refresh_token === 'string' && token.refresh_token) config.refreshToken = token.refresh_token;
    return true;
  } finally { refreshing.delete(type); }
}
