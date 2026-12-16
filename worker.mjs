const APP_ID = '413201297836154880';
const RIDE_PAGE = 'https://talent.hzrcm.cn/exthtml/youngTalentCard/freeCoderide/';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

class PublicError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}

class TokenRejected extends Error {}

function respond(body, status = 200, extra = {}) {
  return new Response(body, { status, headers: {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    ...extra,
  }});
}

function json(body, status = 200, extra = {}) {
  return respond(JSON.stringify(body), status, { 'Content-Type': 'application/json; charset=utf-8', ...extra });
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function base64UrlToBytes(value) {
  const padded = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

async function sha256Hex(value) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function sameSecret(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const [a, b] = await Promise.all([sha256Hex(actual), sha256Hex(expected)]);
  let difference = 0;
  for (let index = 0; index < a.length; index++) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return difference === 0;
}

function requireAdminConfig(env) {
  if (typeof env.ADMIN_PASSWORD !== 'string' || !env.ADMIN_PASSWORD) {
    throw new PublicError('请配置非空的 ADMIN_PASSWORD。', 503);
  }
  if (typeof env.DATA_KEY !== 'string' || !env.DATA_KEY) {
    throw new PublicError('请配置非空的 DATA_KEY，用于加密保存用户凭据。', 503);
  }
  if (!env.USER_STORE || typeof env.USER_STORE.get !== 'function') {
    throw new PublicError('请绑定名为 USER_STORE 的 Workers KV。', 503);
  }
}

async function hmac(value, secret) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value))));
}

async function makeAdminCookie(request, env) {
  const payload = bytesToBase64Url(encoder.encode(JSON.stringify({ exp: Date.now() + SESSION_TTL_MS })));
  const signature = await hmac(payload, env.ADMIN_PASSWORD);
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `qh_admin=${payload}.${signature}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure}`;
}

function cookieValue(request, name) {
  const cookies = request.headers.get('Cookie') || '';
  for (const part of cookies.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return '';
}

async function isAdmin(request, env) {
  try {
    requireAdminConfig(env);
    const [payload, signature] = cookieValue(request, 'qh_admin').split('.');
    if (!payload || !signature || !await sameSecret(signature, await hmac(payload, env.ADMIN_PASSWORD))) return false;
    const session = JSON.parse(decoder.decode(base64UrlToBytes(payload)));
    return Number.isFinite(session.exp) && session.exp > Date.now();
  } catch {
    return false;
  }
}

async function encryptionKey(env) {
  const material = await crypto.subtle.digest('SHA-256', encoder.encode(env.DATA_KEY));
  return crypto.subtle.importKey('raw', material, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function encryptRecord(record, env) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await encryptionKey(env), encoder.encode(JSON.stringify(record)));
  return `v1.${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(ciphertext))}`;
}

async function decryptRecord(value, env) {
  try {
    const [version, iv, ciphertext] = String(value || '').split('.');
    if (version !== 'v1' || !iv || !ciphertext) throw new Error('invalid record');
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64UrlToBytes(iv) },
      await encryptionKey(env),
      base64UrlToBytes(ciphertext),
    );
    return JSON.parse(decoder.decode(plaintext));
  } catch {
    throw new PublicError('用户数据无法解密，请检查 DATA_KEY 是否发生变化。', 500);
  }
}

function userKey(id) { return `user:${id}`; }
async function tokenKey(token) { return `token:${await sha256Hex(token)}`; }

async function getUserById(id, env) {
  const encrypted = await env.USER_STORE.get(userKey(id));
  return encrypted ? decryptRecord(encrypted, env) : null;
}

async function getUserByToken(token, env) {
  const id = await env.USER_STORE.get(await tokenKey(token));
  return id ? getUserById(id, env) : null;
}

async function listUsers(env) {
  const listing = await env.USER_STORE.list({ prefix: 'user:' });
  const users = [];
  for (const key of listing.keys || []) {
    const user = await getUserById(key.name.slice(5), env);
    if (user) users.push(user);
  }
  return users.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

function cleanOptionalString(value, maxLength = 8192) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.length > maxLength) throw new PublicError('用户字段格式或长度不正确。', 400);
  return value.trim();
}

function cleanLoginPayload(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string') {
    if (value.length > 32768) throw new PublicError('登录请求体过长。', 400);
    try { value = JSON.parse(value); }
    catch { throw new PublicError('登录请求体必须是有效 JSON。', 400); }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PublicError('登录请求体必须是 JSON 对象。', 400);
  if (JSON.stringify(value).length > 32768) throw new PublicError('登录请求体过长。', 400);
  return value;
}

async function saveUser(input, env) {
  const id = cleanOptionalString(input.id, 80) || crypto.randomUUID();
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(id)) throw new PublicError('用户 ID 格式错误。', 400);
  const existing = await getUserById(id, env);
  const name = cleanOptionalString(input.name, 100);
  const userToken = cleanOptionalString(input.userToken, Infinity);
  if (!name) throw new PublicError('请填写用户名称。', 400);
  if (!userToken) throw new PublicError('请填写用户 Token。', 400);

  const owner = await env.USER_STORE.get(await tokenKey(userToken));
  if (owner && owner !== id) throw new PublicError('该用户 Token 已被其他用户使用。', 409);

  const record = {
    id,
    name,
    userToken,
    hzrckToken: cleanOptionalString(input.hzrckToken, Infinity),
    smkToken: cleanOptionalString(input.smkToken, Infinity),
    loginPayload: cleanLoginPayload(input.loginPayload),
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastUsedAt: existing?.lastUsedAt || '',
  };
  if (!record.hzrckToken && !record.smkToken && !record.loginPayload) {
    throw new PublicError('至少填写人才 Token、市民卡 Token 或登录请求体中的一项。', 400);
  }

  if (existing?.userToken && existing.userToken !== userToken) {
    await env.USER_STORE.delete(await tokenKey(existing.userToken));
  }
  await env.USER_STORE.put(userKey(id), await encryptRecord(record, env));
  await env.USER_STORE.put(await tokenKey(userToken), id);
  return record;
}

async function persistUser(record, env) {
  record.updatedAt = new Date().toISOString();
  await env.USER_STORE.put(userKey(record.id), await encryptRecord(record, env));
}

async function deleteUser(id, env) {
  const existing = await getUserById(id, env);
  if (!existing) return false;
  await env.USER_STORE.delete(await tokenKey(existing.userToken));
  await env.USER_STORE.delete(userKey(id));
  return true;
}

async function readJson(request, maxLength = 65536) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > maxLength) throw new PublicError('请求体过大。', 413);
  const text = await request.text();
  if (text.length > maxLength) throw new PublicError('请求体过大。', 413);
  try { return JSON.parse(text || '{}'); }
  catch { throw new PublicError('请求体必须是有效 JSON。', 400); }
}

async function postUpstream(url, body, headers, stage, { tokenFailureStatuses = [] } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok && tokenFailureStatuses.includes(response.status)) throw new TokenRejected(`${stage}凭据被拒绝`);
    if (!response.ok) throw new PublicError(`${stage}失败，HTTP ${response.status}。`);
    try { return await response.json(); }
    catch { throw new PublicError(`${stage}返回格式异常。`); }
  } catch (error) {
    if (error instanceof PublicError || error instanceof TokenRejected) throw error;
    if (controller.signal.aborted) throw new PublicError(`${stage}超时，请稍后重试。`, 504);
    throw new PublicError(`${stage}连接失败，请检查上游可达性。`);
  } finally {
    clearTimeout(timer);
  }
}

const talentHeaders = {
  'Content-Type': 'application/json;charset=UTF-8',
  sendClient: 'hellohzsmk',
  sendChl: 'hzsmk.h5',
  Origin: 'https://talent.hzrcm.cn',
  'X-Requested-With': 'com.smk',
};

async function exchangeSmkToken(smkToken) {
  const changed = await postUpstream(
    'https://open.iconntech.com/unifyUser/changeToken',
    { appId: APP_ID, token: smkToken },
    { Origin: 'https://talent.hzrcm.cn', 'X-Requested-With': 'com.smk', Referer: 'https://talent.hzrcm.cn/' },
    '市民卡 Token 转换',
    { tokenFailureStatuses: [400, 401, 403] },
  );
  const channelToken = changed?.data;
  if (typeof channelToken !== 'string' || !channelToken.trim()) throw new TokenRejected('市民卡 Token 已失效');

  const result = await postUpstream(
    'https://talent.hzrcm.cn/smk_hztalent/front/app/home/getHzrckToken',
    { channelToken, channel: 'smk_app' },
    { ...talentHeaders, Referer: 'https://talent.hzrcm.cn/exthtml/hangZhouTalentCard/index.html' },
    '人才系统 Token 转换',
    { tokenFailureStatuses: [400, 401, 403] },
  );
  const token = result?.response?.hzrckToken;
  if (result?.code !== 'PY0000' || typeof token !== 'string' || !token.trim()) throw new TokenRejected('未取得人才系统 Token');
  return token.trim();
}

function findAccessToken(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 5) return '';
  for (const key of ['accessToken', 'token']) {
    if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim();
  }
  if (depth === 0 && typeof value.data === 'string' && value.data.trim().length >= 16) return value.data.trim();
  for (const child of Object.values(value).filter(item => item && typeof item === 'object')) {
    const found = findAccessToken(child, depth + 1);
    if (found) return found;
  }
  return '';
}

async function loginForSmkToken(payload) {
  const result = await postUpstream(
    'https://open.iconntech.com/unifyUser/validPwdLogin',
    payload,
    {
      Accept: '*/*',
      'User-Agent': `HZCitizenCardapp/${cleanOptionalString(payload.appVersion, 40) || 'unknown'} (iPhone; iOS; Scale/3.00)`,
      'Accept-Language': 'zh-Hans-CN;q=1, en-CN;q=0.9, zh-Hant-CN;q=0.8',
    },
    '市民卡密码登录',
    { tokenFailureStatuses: [400, 401, 403] },
  );
  const token = findAccessToken(result);
  if (!token) throw new TokenRejected('登录成功响应中未找到 accessToken');
  return token;
}

async function getCouponInfo(token) {
  const result = await postUpstream(
    'https://talent.hzrcm.cn/smk_hztalent_stu/front/app/qinghe/getUserCouponList',
    { accessToken: token },
    { ...talentHeaders, Referer: 'https://talent.hzrcm.cn/exthtml/youngTalentCard/hzYouthTalentCard/' },
    '权益查询',
    { tokenFailureStatuses: [400, 401, 403] },
  );
  if (result?.code !== 'PY0000') throw new TokenRejected('人才 Token 已失效');
  const list = Array.isArray(result.response?.[0]?.list) ? result.response[0].list : [];
  const coupon = list.find(item => item?.couponUseType === 'subway');
  if (!coupon) throw new PublicError('未查询到可用的青荷乘车权益。', 404);
  const couponTitle = typeof coupon.couponTitle === 'string' ? coupon.couponTitle : '';
  return {
    remainingAmount: couponTitle.match(/\d+(?:\.\d+)?/)?.[0] || '',
    couponTitle,
    expireEndTime: typeof coupon.expireEndTime === 'string' ? coupon.expireEndTime : '',
  };
}

async function getCouponWithToken(token) {
  return { token, coupon: await getCouponInfo(token) };
}

async function resolveRideData(user) {
  if (user.hzrckToken) {
    try { return await getCouponWithToken(user.hzrckToken); }
    catch (error) { if (!(error instanceof TokenRejected)) throw error; }
  }

  if (user.smkToken) {
    try {
      const token = await exchangeSmkToken(user.smkToken);
      return await getCouponWithToken(token);
    } catch (error) {
      if (!(error instanceof TokenRejected)) throw error;
    }
  }

  if (!user.loginPayload) throw new PublicError('该用户的现有 Token 均已失效，且未配置登录请求体。', 401);
  try {
    user.smkToken = await loginForSmkToken(user.loginPayload);
    const token = await exchangeSmkToken(user.smkToken);
    return await getCouponWithToken(token);
  } catch (error) {
    if (error instanceof TokenRejected) throw new PublicError(`自动登录恢复失败：${error.message}。`, 401);
    throw error;
  }
}

async function prepareRide(user, env) {
  const { token, coupon } = await resolveRideData(user);
  user.hzrckToken = token;
  user.lastUsedAt = new Date().toISOString();
  await persistUser(user, env);
  const params = new URLSearchParams({ token });
  return { ...coupon, url: `${RIDE_PAGE}#/byBus?${params}` };
}

function adminPage(nonce) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="referrer" content="no-referrer"><title>青荷乘车码管理</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f3f6f2;color:#183329;font:15px/1.55 system-ui,-apple-system,sans-serif;padding:20px}main{max-width:900px;margin:auto}section{background:#fff;padding:22px;border-radius:18px;box-shadow:0 8px 30px #17392a12;margin-bottom:18px}h1,h2{margin:0 0 14px}label{display:block;margin:12px 0 5px}input,textarea,button{font:inherit}input,textarea{width:100%;padding:10px;border:1px solid #c8d5cc;border-radius:9px}textarea{min-height:150px;font-family:ui-monospace,monospace}button{border:0;border-radius:9px;padding:10px 14px;background:#176b46;color:#fff;cursor:pointer;margin:10px 8px 0 0}.secondary{background:#64756b}.danger{background:#a53636}.row{display:grid;grid-template-columns:1fr 1fr;gap:14px}.user{border-top:1px solid #dde5df;padding:14px 0}.muted{color:#65766c;font-size:13px;overflow-wrap:anywhere}#status{white-space:pre-wrap;color:#9b2f2f;margin-top:12px}.hidden{display:none}@media(max-width:650px){.row{grid-template-columns:1fr}body{padding:10px}section{padding:16px}}
</style></head><body><main><h1>青荷乘车码管理</h1>
<section id="login"><h2>管理员登录</h2><input id="password" type="password" autocomplete="current-password" placeholder="管理密码"><button id="loginButton">登录</button><div id="loginStatus" role="status"></div></section>
<div id="panel" class="hidden"><section><h2>用户</h2><div id="users"></div><button id="newButton">添加用户</button><button id="logoutButton" class="secondary">退出</button></section>
<section id="editor"><h2 id="editorTitle">添加用户</h2><input id="id" type="hidden"><div class="row"><div><label>名称</label><input id="name" maxlength="100"></div><div><label>用户 Token</label><input id="userToken"><button id="generateButton" type="button" class="secondary">随机生成</button></div></div>
<label>人才系统 Token（可选）</label><textarea id="hzrckToken"></textarea><label>市民卡 SMK Token（可选）</label><textarea id="smkToken"></textarea><label>validPwdLogin 请求体 JSON（可选）</label><textarea id="loginPayload" placeholder='{"mobile":"...","deviceId":"..."}'></textarea>
<button id="saveButton">保存</button><button id="cancelButton" class="secondary">清空</button><div id="status" role="status"></div></section></div>
</main><script nonce="${nonce}">
const $=id=>document.getElementById(id);let records=[];
async function api(path,options={}){const response=await fetch(path,{...options,headers:{'Content-Type':'application/json',...(options.headers||{})}});const data=await response.json().catch(()=>({error:'响应格式错误'}));if(!response.ok)throw Object.assign(new Error(data.error||'请求失败'),{status:response.status});return data}
function clearForm(){for(const id of ['id','name','userToken','hzrckToken','smkToken','loginPayload'])$(id).value='';$('editorTitle').textContent='添加用户';$('status').textContent=''}
function edit(user){$('id').value=user.id;$('name').value=user.name;$('userToken').value=user.userToken;$('hzrckToken').value=user.hzrckToken||'';$('smkToken').value=user.smkToken||'';$('loginPayload').value=user.loginPayload?JSON.stringify(user.loginPayload,null,2):'';$('editorTitle').textContent='编辑 '+user.name;$('editor').scrollIntoView({behavior:'smooth'})}
function render(){const box=$('users');box.textContent='';for(const user of records){const row=document.createElement('div');row.className='user';const title=document.createElement('strong');title.textContent=user.name;const meta=document.createElement('div');meta.className='muted';meta.textContent='Token: '+user.userToken+' · 最近使用: '+(user.lastUsedAt||'无');const editButton=document.createElement('button');editButton.textContent='编辑';editButton.onclick=()=>edit(user);const deleteButton=document.createElement('button');deleteButton.textContent='删除';deleteButton.className='danger';deleteButton.onclick=async()=>{if(!confirm('确认删除 '+user.name+'？'))return;await api('/api/admin/users/'+encodeURIComponent(user.id),{method:'DELETE'});await load()};row.append(title,meta,editButton,deleteButton);box.append(row)}if(!records.length)box.textContent='暂无用户。'}
async function load(){try{records=(await api('/api/admin/users')).users;$('login').classList.add('hidden');$('panel').classList.remove('hidden');render()}catch(error){if(error.status===401){$('login').classList.remove('hidden');$('panel').classList.add('hidden')}else $('status').textContent=error.message}}
$('loginButton').onclick=async()=>{try{await api('/api/admin/login',{method:'POST',body:JSON.stringify({password:$('password').value})});$('password').value='';$('loginStatus').textContent='';await load()}catch(error){$('loginStatus').textContent=error.message}};
$('saveButton').onclick=async()=>{try{let payload=null;if($('loginPayload').value.trim())payload=JSON.parse($('loginPayload').value);await api('/api/admin/users',{method:'POST',body:JSON.stringify({id:$('id').value,name:$('name').value,userToken:$('userToken').value,hzrckToken:$('hzrckToken').value,smkToken:$('smkToken').value,loginPayload:payload})});clearForm();await load()}catch(error){$('status').textContent=error.message}};
$('generateButton').onclick=()=>{const bytes=crypto.getRandomValues(new Uint8Array(32));$('userToken').value=btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')};
$('newButton').onclick=clearForm;$('cancelButton').onclick=clearForm;$('logoutButton').onclick=async()=>{await api('/api/admin/logout',{method:'POST',body:'{}'});location.reload()};load();
</script></body></html>`;
}

function sameOrigin(request) {
  const origin = request.headers.get('Origin');
  return !origin || origin === new URL(request.url).origin;
}

async function handleAdmin(request, env, url) {
  requireAdminConfig(env);
  if (!sameOrigin(request)) return json({ error: '不允许来自其他网站的请求。' }, 403);

  if (url.pathname === '/api/admin/login' && request.method === 'POST') {
    const body = await readJson(request);
    if (!await sameSecret(body.password, env.ADMIN_PASSWORD)) return json({ error: '管理密码错误。' }, 401);
    return json({ ok: true }, 200, { 'Set-Cookie': await makeAdminCookie(request, env) });
  }
  if (!await isAdmin(request, env)) return json({ error: '请先登录。' }, 401);
  if (url.pathname === '/api/admin/logout' && request.method === 'POST') {
    return json({ ok: true }, 200, { 'Set-Cookie': 'qh_admin=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' });
  }
  if (url.pathname === '/api/admin/users' && request.method === 'GET') return json({ users: await listUsers(env) });
  if (url.pathname === '/api/admin/users' && request.method === 'POST') return json({ user: await saveUser(await readJson(request), env) });
  const deletion = url.pathname.match(/^\/api\/admin\/users\/([a-zA-Z0-9-]{1,80})$/);
  if (deletion && request.method === 'DELETE') return json({ deleted: await deleteUser(deletion[1], env) });
  return json({ error: 'Not found' }, 404);
}

async function handleRide(request, env) {
  requireAdminConfig(env);
  if (request.method !== 'POST') return respond('Method not allowed', 405, { Allow: 'POST' });
  if (!sameOrigin(request)) return json({ error: '不允许来自其他网站的请求。' }, 403);
  const userToken = request.headers.get('Authorization')?.match(/^Bearer (.+)$/)?.[1]?.trim();
  if (!userToken) return json({ error: '请提供用户 Token。' }, 401);
  const user = await getUserByToken(userToken, env);
  if (!user) return json({ error: '用户 Token 无效。' }, 401);
  return json(await prepareRide(user, env));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/' && request.method === 'GET') {
        const nonce = crypto.randomUUID();
        return respond(adminPage(nonce), 200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
        });
      }
      if (url.pathname.startsWith('/api/admin/')) return await handleAdmin(request, env, url);
      if (url.pathname === '/api/ride') return await handleRide(request, env);
      return respond('Not found', 404);
    } catch (error) {
      if (error instanceof PublicError) return json({ error: error.message }, error.status);
      return json({ error: '服务暂时不可用。' }, 500);
    }
  },
};
