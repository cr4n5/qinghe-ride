import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import worker from './worker.mjs';

class MockKV {
  constructor() { this.values = new Map(); }
  async get(key) { return this.values.get(key) ?? null; }
  async put(key, value) { this.values.set(key, String(value)); }
  async delete(key) { this.values.delete(key); }
  async list({ prefix = '' } = {}) {
    return { keys: [...this.values.keys()].filter(key => key.startsWith(prefix)).map(name => ({ name })), list_complete: true };
  }
}

const makeEnv = () => ({
  ADMIN_PASSWORD: '§',
  DATA_KEY: '¤',
  USER_STORE: new MockKV(),
});

const request = (path, options = {}) => new Request('https://qinghe.example' + path, options);

async function adminCookie(env) {
  const response = await worker.fetch(request('/api/admin/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
  }), env);
  assert.equal(response.status, 200);
  return response.headers.get('Set-Cookie').split(';')[0];
}

async function saveUser(env, patch = {}) {
  const cookie = await adminCookie(env);
  const record = {
    name: '测试用户',
    userToken: 'u',
    hzrckToken: 'old-talent-token',
    smkToken: '',
    loginPayload: null,
    ...patch,
  };
  const response = await worker.fetch(request('/api/admin/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(record),
  }), env);
  if (response.status !== 200) assert.fail(await response.text());
  return { cookie, user: (await response.json()).user };
}

function rideRequest(userToken, extraHeaders = {}) {
  return request('/api/ride', { method: 'POST', headers: { Authorization: 'Bearer ' + userToken, ...extraHeaders } });
}

function couponResponse(title = '剩余 18.50 元', expiry = '2026-12-31') {
  return Response.json({
    code: 'PY0000',
    response: [{ list: [{ couponUseType: 'subway', couponTitle: title, expireEndTime: expiry }] }],
  });
}

test('management page has strict response headers, valid script, and no credentials', async () => {
  const env = makeEnv();
  const response = await worker.fetch(request('/'), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const html = await response.text();
  assert.ok(!html.includes(env.ADMIN_PASSWORD));
  assert.ok(!html.includes(env.DATA_KEY));
  const script = html.match(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/);
  assert.ok(response.headers.get('Content-Security-Policy').includes(script[1]));
  new vm.Script(script[2]);
});

test('admin configuration and password are required', async () => {
  const env = makeEnv();
  const missing = await worker.fetch(request('/api/admin/users'), {});
  assert.equal(missing.status, 503);
  const wrong = await worker.fetch(request('/api/admin/login', {
    method: 'POST', body: JSON.stringify({ password: 'wrong-password' }),
  }), env);
  assert.equal(wrong.status, 401);
  assert.equal((await worker.fetch(request('/api/admin/users'), env)).status, 401);
});

test('admin can create and list an encrypted user record', async () => {
  const env = makeEnv();
  const loginPayload = { mobile: 'example', loginPwd: 'encrypted-password', base64EncryptedRc: 'encrypted-rc' };
  const { cookie, user } = await saveUser(env, { smkToken: 'smk-secret', loginPayload });
  assert.equal(user.name, '测试用户');
  const raw = JSON.stringify([...env.USER_STORE.values]);
  assert.ok(!raw.includes('old-talent-token'));
  assert.ok(!raw.includes('smk-secret'));
  assert.ok(!raw.includes('encrypted-password'));

  const response = await worker.fetch(request('/api/admin/users', { headers: { Cookie: cookie } }), env);
  const listed = (await response.json()).users[0];
  assert.equal(listed.hzrckToken, 'old-talent-token');
  assert.deepEqual(listed.loginPayload, loginPayload);
});

test('editing a user token invalidates the old lookup and deletion removes the user', async () => {
  const env = makeEnv();
  const { cookie, user } = await saveUser(env);
  const newToken = 'v';
  const update = await worker.fetch(request('/api/admin/users', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ ...user, userToken: newToken }),
  }), env);
  assert.equal(update.status, 200);
  assert.equal((await worker.fetch(rideRequest(user.userToken), env)).status, 401);
  const deletion = await worker.fetch(request('/api/admin/users/' + user.id, { method: 'DELETE', headers: { Cookie: cookie } }), env);
  assert.equal(deletion.status, 200);
  assert.equal((await worker.fetch(rideRequest(newToken), env)).status, 401);
});

test('valid talent token returns balance, expiry, and token-only ride URL', async () => {
  const env = makeEnv();
  const { user } = await saveUser(env);
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    if (url.endsWith('/getUserCouponList')) return couponResponse();
    throw new Error('unexpected upstream');
  };
  try {
    const response = await worker.fetch(rideRequest(user.userToken), env);
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.remainingAmount, '18.50');
    assert.equal(result.couponTitle, '剩余 18.50 元');
    assert.equal(result.expireEndTime, '2026-12-31');
    const destination = new URL(result.url);
    assert.deepEqual([...new URLSearchParams(destination.hash.split('?')[1])], [['token', 'old-talent-token']]);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body, { accessToken: 'old-talent-token' });
  } finally { globalThis.fetch = originalFetch; }
});

test('expired talent token is refreshed from SMK token and persisted', async () => {
  const env = makeEnv();
  const { cookie, user } = await saveUser(env, { smkToken: 'valid-smk-token' });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (url.endsWith('/changeToken')) return Response.json({ data: 'channel-token' });
    if (url.endsWith('/getHzrckToken')) return Response.json({ code: 'PY0000', response: { hzrckToken: 'fresh-talent-token' } });
    if (url.endsWith('/getUserCouponList')) return JSON.parse(options.body).accessToken === 'old-talent-token'
      ? Response.json({ code: 'PY0001' })
      : couponResponse('余额 20 元', '2027-01-01');
    throw new Error('unexpected upstream');
  };
  try {
    const response = await worker.fetch(rideRequest(user.userToken), env);
    assert.equal(response.status, 200);
    const listed = await worker.fetch(request('/api/admin/users', { headers: { Cookie: cookie } }), env);
    assert.equal((await listed.json()).users[0].hzrckToken, 'fresh-talent-token');
  } finally { globalThis.fetch = originalFetch; }
});

test('expired SMK token falls back to validPwdLogin and saves both refreshed tokens', async () => {
  const env = makeEnv();
  const loginPayload = { mobile: 'masked', appVersion: '6.8.2', loginPwd: 'encrypted' };
  const { cookie, user } = await saveUser(env, { smkToken: 'expired-smk', loginPayload });
  const originalFetch = globalThis.fetch;
  let changeCount = 0;
  globalThis.fetch = async (url, options) => {
    if (url.endsWith('/getUserCouponList')) return JSON.parse(options.body).accessToken === 'login-talent-token'
      ? couponResponse()
      : Response.json({ code: 'PY0001' });
    if (url.endsWith('/changeToken')) return ++changeCount === 1
      ? Response.json({ error: 'expired' }, { status: 401 })
      : Response.json({ data: 'login-channel-token' });
    if (url.endsWith('/validPwdLogin')) return Response.json({ data: { accessToken: 'login-smk-token' } });
    if (url.endsWith('/getHzrckToken')) return Response.json({ code: 'PY0000', response: { hzrckToken: 'login-talent-token' } });
    throw new Error('unexpected upstream');
  };
  try {
    const response = await worker.fetch(rideRequest(user.userToken), env);
    assert.equal(response.status, 200, await response.text());
    const listed = await worker.fetch(request('/api/admin/users', { headers: { Cookie: cookie } }), env);
    const refreshed = (await listed.json()).users[0];
    assert.equal(refreshed.smkToken, 'login-smk-token');
    assert.equal(refreshed.hzrckToken, 'login-talent-token');
  } finally { globalThis.fetch = originalFetch; }
});

test('upstream network errors do not trigger password login or disclose credentials', async () => {
  const env = makeEnv();
  const { user } = await saveUser(env, {
    smkToken: 'secret-smk',
    loginPayload: { loginPwd: 'secret-login-password' },
  });
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('secret-login-password'); };
  try {
    const response = await worker.fetch(rideRequest(user.userToken), env);
    const output = await response.text();
    assert.equal(response.status, 502);
    assert.equal(calls, 1);
    assert.ok(!output.includes('secret-login-password'));
    assert.ok(!output.includes('secret-smk'));
  } finally { globalThis.fetch = originalFetch; }
});

test('ride endpoint rejects missing users, cross-site calls, and GET', async () => {
  const env = makeEnv();
  assert.equal((await worker.fetch(request('/api/ride'), env)).status, 405);
  assert.equal((await worker.fetch(rideRequest('unknown-user-token-value'), env)).status, 401);
  const { user } = await saveUser(env);
  assert.equal((await worker.fetch(rideRequest(user.userToken, { Origin: 'https://attacker.example' }), env)).status, 403);
});

test('invalid login recovery is reported without returning raw upstream data', async () => {
  const env = makeEnv();
  const { user } = await saveUser(env, { smkToken: '', loginPayload: { loginPwd: 'private-value' } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => url.endsWith('/getUserCouponList')
    ? Response.json({ code: 'PY0001' })
    : Response.json({ code: 'LOGIN_FAILED', data: { message: 'private-value' } });
  try {
    const response = await worker.fetch(rideRequest(user.userToken), env);
    const output = await response.text();
    assert.equal(response.status, 401);
    assert.ok(!output.includes('private-value'));
    assert.ok(!output.includes('LOGIN_FAILED'));
  } finally { globalThis.fetch = originalFetch; }
});
