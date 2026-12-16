import http from 'node:http';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import worker from './worker.mjs';

const host = process.env.HOST || '0.0.0.0';
const port = Number.parseInt(process.env.PORT || '8787', 10);
const storePath = process.env.STORE_PATH || fileURLToPath(new URL('./.local-users.json', import.meta.url));

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT 必须是 1 到 65535 之间的整数。');
}

class FileKV {
  constructor(path, values) {
    this.path = path;
    this.values = values;
    this.pending = Promise.resolve();
  }

  static async open(path) {
    try {
      return new FileKV(path, JSON.parse(await readFile(path, 'utf8')));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return new FileKV(path, {});
    }
  }

  async get(key) {
    return Object.hasOwn(this.values, key) ? this.values[key] : null;
  }

  async put(key, value) {
    this.values[key] = String(value);
    await this.flush();
  }

  async delete(key) {
    delete this.values[key];
    await this.flush();
  }

  async list({ prefix = '' } = {}) {
    return {
      keys: Object.keys(this.values).filter(key => key.startsWith(prefix)).sort().map(name => ({ name })),
      list_complete: true,
    };
  }

  async flush() {
    this.pending = this.pending.then(async () => {
      const temporary = `${this.path}.tmp`;
      await writeFile(temporary, JSON.stringify(this.values), { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, this.path);
    });
    return this.pending;
  }
}

const localEnv = { ...process.env, USER_STORE: await FileKV.open(storePath) };

const server = http.createServer(async (incoming, outgoing) => {
  try {
    const forwardedProtocol = String(incoming.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const protocol = forwardedProtocol === 'https' ? 'https' : 'http';
    const forwardedHost = String(incoming.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const requestHost = forwardedHost || incoming.headers.host || `localhost:${port}`;
    const origin = `${protocol}://${requestHost}`;
    const request = new Request(new URL(incoming.url || '/', origin), {
      method: incoming.method,
      headers: incoming.headers,
      body: ['GET', 'HEAD'].includes(incoming.method || '') ? undefined : incoming,
      duplex: 'half',
    });
    const response = await worker.fetch(request, localEnv);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error(error);
    outgoing.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    outgoing.end('本地服务异常。');
  }
});

server.listen(port, host, () => {
  console.log(`青荷乘车码本地服务已启动：http://localhost:${port}`);
  console.log(`手机与电脑连接同一局域网后，访问：http://<电脑局域网IP>:${port}`);
});
