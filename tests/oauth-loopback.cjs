const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

// Exercise the production listener on an actual loopback socket, with only
// browser launch and the remote token endpoint substituted.
const mock = { Platform: { isDesktopApp: true } };
function load(file) {
  const full = path.resolve(__dirname, '..', file);
  const mod = { exports: {} };
  const source = ts.transpileModule(fs.readFileSync(full, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
  }).outputText;
  new Function('require', 'module', 'exports', source)(id => {
    if (id === 'obsidian') return mock;
    if (id.startsWith('@providers/')) return load('src/providers/' + id.slice(11) + '.ts');
    if (id.startsWith('.')) return load(path.resolve(path.dirname(full), id) + '.ts');
    return require(id);
  }, mod, mod.exports);
  return mod.exports;
}

const { OAuthLogin } = load('src/services/network/oauth-login.ts');
test('desktop OAuth loopback validates state, exchanges the code, and closes the socket', async () => {
  let redirect;
  mock.requestUrl = async req => {
    const body = new URLSearchParams(req.body);
    assert.equal(body.get('code'), 'test-code');
    assert.ok(body.get('code_verifier'));
    assert.equal(body.get('redirect_uri'), redirect);
    return { status: 200, headers: {}, json: { access_token: 'test-access', refresh_token: 'test-refresh', expires_in: 3600 } };
  };
  const login = new OAuthLogin(async uri => {
    const authorization = new URL(uri);
    redirect = authorization.searchParams.get('redirect_uri');
    const bad = await fetch(redirect + '?state=wrong&code=invalid');
    assert.equal(bad.status, 400);
    const good = await fetch(redirect + '?state=' + authorization.searchParams.get('state') + '&code=test-code');
    assert.equal(good.status, 200);
  });
  const tokens = await login.authorize('gdrive', { clientId: 'test-client', clientSecret: '', accessToken: '', refreshToken: '', expiresAt: 0, syncPath: 'notes' });
  assert.equal(tokens.refreshToken, 'test-refresh');
  await assert.rejects(fetch(redirect), /fetch failed/);
});

test('cancelling desktop OAuth closes the callback without exchanging a code', async () => {
  let redirect;
  mock.requestUrl = async () => assert.fail('must not exchange a cancelled code');
  const login = new OAuthLogin(async uri => {
    redirect = new URL(uri).searchParams.get('redirect_uri');
    login.cancel();
  });
  await assert.rejects(login.authorize('onedrive', { clientId: 'test-client', clientSecret: '', accessToken: '', refreshToken: '', expiresAt: 0, syncPath: 'notes' }), /取消/);
  await assert.rejects(fetch(redirect), /fetch failed/);
});

test('Microsoft OAuth uses registered localhost callback with a random port', async () => {
  mock.requestUrl = async req => {
    const body = new URLSearchParams(req.body);
    assert.equal(new URL(body.get('redirect_uri')).hostname, 'localhost');
    return { status: 200, headers: {}, json: { access_token: 'access', refresh_token: 'refresh', expires_in: 3600 } };
  };
  const login = new OAuthLogin(async uri => {
    const url = new URL(uri);
    const callback = new URL(url.searchParams.get('redirect_uri'));
    assert.equal(callback.hostname, 'localhost');
    callback.searchParams.set('code', 'test-code');
    callback.searchParams.set('state', url.searchParams.get('state'));
    assert.equal((await fetch(callback)).status, 200);
  });
  assert.equal((await login.authorize('onedrive', { clientId: 'test-client', clientSecret: '', accessToken: '', refreshToken: '', expiresAt: 0, syncPath: 'notes' })).accessToken, 'access');
});
