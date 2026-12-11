import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { readBody } from '../src/relay/forward.js';
import { createRelayForwarder, createRelayReceiver } from '../src/relay/index.js';
import { MAX_AGE_MS, RELAY_HEADER, RELAY_USER_HEADER, relayKey, signRelay, verifyRelay } from '../src/relay/signature.js';
import { resolveMainTarget } from '../src/relay/target.js';
import { interceptUpgrades } from '../src/util/upgrades.js';

const require = createRequire(import.meta.url);
const KEY = relayKey('secret-of-the-installation', 'homeapp.0');
const silentLog = { warn() {}, info() {}, debug() {}, error() {} };

// --- signature -----------------------------------------------------------------------------------------

test('relayKey depends on the secret and the instance and needs a secret', () => {
  assert.deepEqual(relayKey('a', 'homeapp.0'), relayKey('a', 'homeapp.0'));
  assert.notDeepEqual(relayKey('a', 'homeapp.0'), relayKey('a', 'homeapp.1'));
  assert.notDeepEqual(relayKey('a', 'homeapp.0'), relayKey('b', 'homeapp.0'));
  assert.throws(() => relayKey(undefined, 'homeapp.0'), /secret/);
  assert.throws(() => relayKey('', 'homeapp.0'), /secret/);
});

test('a signature is valid for its request only', () => {
  const request = { method: 'POST', path: '/homeapp/_relay/api/state', user: 'system.user.user' };
  const now = 1_800_000_000_000;
  const signature = signRelay(KEY, request, now);
  assert.equal(verifyRelay(KEY, signature, request, now), true);
  assert.equal(verifyRelay(KEY, signature, { ...request, method: 'post' }, now), true);
  assert.equal(verifyRelay(KEY, signature, { ...request, user: 'system.user.admin' }, now), false);
  assert.equal(verifyRelay(KEY, signature, { ...request, path: '/homeapp/_relay/api/config' }, now), false);
  assert.equal(verifyRelay(KEY, signature, { ...request, method: 'PUT' }, now), false);
  assert.equal(verifyRelay(relayKey('other', 'homeapp.0'), signature, request, now), false);
});

test('a signature expires and must be well-formed', () => {
  const request = { method: 'GET', path: '/homeapp/_relay/', user: 'system.user.admin' };
  const now = 1_800_000_000_000;
  const signature = signRelay(KEY, request, now);
  assert.equal(verifyRelay(KEY, signature, request, now + MAX_AGE_MS), true);
  assert.equal(verifyRelay(KEY, signature, request, now + MAX_AGE_MS + 1), false);
  assert.equal(verifyRelay(KEY, signature, request, now - MAX_AGE_MS - 1), false);
  for (const broken of [undefined, '', 'v1', `v2${signature.slice(2)}`, `${signature}:x`, signature.replace(/:\d+:/, ':x:')]) {
    assert.equal(verifyRelay(KEY, broken, request, now), false, String(broken));
  }
  assert.equal(verifyRelay(KEY, signature, { ...request, user: '' }, now), false);
});

// --- address of the main web instance ------------------------------------------------------------------

/**
 * A fake adapter object with the given objects.
 *
 * @param {Record<string, unknown>} objects
 * @param {string} [host] host of the web instance that forwards
 */
const adapterWith = (objects, host = 'pi') => ({
  host,
  log: silentLog,
  getForeignObjectAsync: async (id) => objects[id] ?? null,
});

const webInstance = (native, host = 'pi') => ({ type: 'instance', common: { host }, native });

test('resolveMainTarget uses the loopback address on the same host', async () => {
  const adapter = adapterWith({ 'system.adapter.web.0': webInstance({ port: 8082, bind: '0.0.0.0', secure: false }) });
  assert.deepEqual(await resolveMainTarget(adapter, 'web.0'), { protocol: 'http:', host: '127.0.0.1', port: 8082 });
  const v6 = adapterWith({ 'system.adapter.web.0': webInstance({ port: '8443', bind: '::', secure: true }) });
  assert.deepEqual(await resolveMainTarget(v6, 'web.0'), { protocol: 'https:', host: '::1', port: 8443 });
});

test('resolveMainTarget uses the bind address of web if it is a single one', async () => {
  const adapter = adapterWith({ 'system.adapter.web.0': webInstance({ port: 8082, bind: '192.0.2.5' }, 'other') });
  assert.equal((await resolveMainTarget(adapter, 'web.0')).host, '192.0.2.5');
});

test('resolveMainTarget uses the address of another host', async () => {
  const adapter = adapterWith({
    'system.adapter.web.0': webInstance({ port: 8082, bind: '0.0.0.0' }, 'nas'),
    'system.host.nas': { common: { address: ['127.0.0.1', '::1', 'fe80::1', '192.0.2.7'] } },
  });
  assert.equal((await resolveMainTarget(adapter, 'web.0')).host, '192.0.2.7');
  const none = adapterWith({
    'system.adapter.web.0': webInstance({ port: 8082, bind: '' }, 'nas'),
    'system.host.nas': { common: { address: ['127.0.0.1'] } },
  });
  await assert.rejects(resolveMainTarget(none, 'web.0'), /no address/);
});

test('resolveMainTarget refuses a missing instance or one without port', async () => {
  await assert.rejects(resolveMainTarget(adapterWith({}), 'web.3'), /does not exist/);
  const noPort = adapterWith({ 'system.adapter.web.0': webInstance({ bind: '0.0.0.0' }) });
  await assert.rejects(resolveMainTarget(noPort, 'web.0'), /no port/);
});

// --- bodies ---------------------------------------------------------------------------------------------

test('readBody takes what a parser of web already read', () => {
  const base = { headers: { 'content-length': '7' }, readableEnded: true };
  assert.deepEqual(readBody({ ...base, rawBody: Buffer.from('{"a":1}') }), Buffer.from('{"a":1}'));
  assert.deepEqual(readBody({ ...base, _body: true, body: { a: 1 } }), Buffer.from('{"a":1}'));
  assert.deepEqual(
    readBody({
      ...base,
      headers: { ...base.headers, 'content-type': 'application/x-www-form-urlencoded' },
      _body: true,
      body: { a: '1', b: 'x y' },
    }),
    Buffer.from('a=1&b=x+y'),
  );
  assert.deepEqual(readBody({ headers: {}, readableEnded: false }), Buffer.alloc(0));
  assert.equal(readBody({ headers: { 'content-length': '5' }, readableEnded: false }), null);
});

// --- forwarding end to end ------------------------------------------------------------------------------

/**
 * Listens on a free port of the loopback interface.
 *
 * @param {http.Server} server
 * @returns {Promise<number>} the port
 */
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return /** @type {import('node:net').AddressInfo} */ (server.address()).port;
}

/**
 * The main web instance: web's public path /homeapp/_relay with the receiver in front of a "login" that
 * refuses everything else, a public health path, and the live push WebSocket at /homeapp/ws.
 */
async function startMain() {
  const app = express();
  app.use(express.json());
  app.get('/api/echo', (req, res) => {
    res.cookie('connect.sid', 'session-of-the-main-web-instance');
    res.json({ url: req.url, baseUrl: req.baseUrl, user: req.user, relayHeader: req.headers[RELAY_HEADER] ?? null });
  });
  app.post('/api/echo', (req, res) => res.json({ body: req.body, user: req.user }));
  app.get('/stream', (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('part1;');
    setTimeout(() => res.end('part2'), 20);
  });
  const receiver = createRelayReceiver({ key: KEY, basePath: '/homeapp/', app });

  const web = express();
  web.use((req, res, next) =>
    req.path === '/homeapp/_relay' || req.path.startsWith('/homeapp/_relay/') ? receiver(req, res, next) : next(),
  );
  web.get('/homeapp/api/health', (req, res) => res.json({ ok: true, authorization: req.headers.authorization ?? null }));
  web.use((_req, res) => res.status(401).send('login required'));
  const server = http.createServer(web);

  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (ws) => ws.on('message', (data) => ws.send(`echo:${data}`)));
  interceptUpgrades(
    server,
    (req) => req.url?.startsWith('/homeapp/ws'),
    (req, socket, head) => {
      if (!req.url.includes('token=ok')) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        return socket.destroy();
      }
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    },
  );
  const port = await listen(server);
  return { server, port, wss };
}

/**
 * A forwarding web instance: web's body parsers and login (every request is user "user"), the forwarding
 * mounted at /homeapp and the public health path in front of the login.
 *
 * @param {() => Promise<import('../src/relay/target.js').RelayTarget>} resolve
 */
async function startForwarder(resolve) {
  const web = express();
  const server = http.createServer(web);
  const forwarder = createRelayForwarder({
    adapter: { log: silentLog },
    mainInstance: 'web.0',
    basePath: '/homeapp/',
    key: KEY,
    userOf: (req) => `system.user.${req.user}`,
    server,
    resolve,
  });
  web.use('/homeapp/api/health', (req, res) => forwarder.publicHandler(req, res));
  web.use(express.json({ verify: (req, _res, buf) => (req.rawBody = buf) }));
  web.use((req, _res, next) => {
    req.user = 'user';
    next();
  });
  web.use('/homeapp', forwarder.handler);
  const port = await listen(server);
  return { server, port, forwarder };
}

test('requests are forwarded signed with the user of the forwarding web instance', async (t) => {
  const main = await startMain();
  const relay = await startForwarder(async () => ({ protocol: 'http:', host: '127.0.0.1', port: main.port }));
  t.after(() => {
    relay.forwarder.stop();
    relay.server.close();
    main.server.close();
  });
  const base = `http://127.0.0.1:${relay.port}`;

  const get = await fetch(`${base}/homeapp/api/echo?x=1`, { headers: { cookie: 'connect.sid=of-the-forwarder' } });
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('set-cookie'), null, 'cookies of the main web instance stay there');
  assert.deepEqual(await get.json(), { url: '/api/echo?x=1', baseUrl: '/homeapp', user: 'system.user.user', relayHeader: null });

  const post = await fetch(`${base}/homeapp/api/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'a.b', value: true }),
  });
  assert.deepEqual(await post.json(), { body: { id: 'a.b', value: true }, user: 'system.user.user' });

  const stream = await fetch(`${base}/homeapp/stream`);
  assert.equal(await stream.text(), 'part1;part2');

  // the public paths keep the token of the kiosk agent
  const health = await fetch(`${base}/homeapp/api/health`, { headers: { authorization: 'Bearer kiosk-token' } });
  assert.deepEqual(await health.json(), { ok: true, authorization: 'Bearer kiosk-token' });
});

test('the main web instance refuses forwarded requests without a valid signature', async (t) => {
  const main = await startMain();
  t.after(() => main.server.close());
  const url = `http://127.0.0.1:${main.port}/homeapp/_relay/api/echo`;

  const unsigned = await fetch(url, { headers: { [RELAY_USER_HEADER]: 'system.user.admin' } });
  assert.equal(unsigned.status, 403);

  // a signature taken from another request does not make the caller an administrator
  const signature = signRelay(KEY, { method: 'GET', path: '/homeapp/_relay/api/echo', user: 'system.user.user' });
  const forged = await fetch(url, { headers: { [RELAY_HEADER]: signature, [RELAY_USER_HEADER]: 'system.user.admin' } });
  assert.equal(forged.status, 403);

  const valid = await fetch(url, { headers: { [RELAY_HEADER]: signature, [RELAY_USER_HEADER]: 'system.user.user' } });
  assert.equal(valid.status, 200);
  assert.equal((await valid.json()).user, 'system.user.user');
});

test('a client can not bring its own signature through the forwarding web instance', async (t) => {
  const main = await startMain();
  const relay = await startForwarder(async () => ({ protocol: 'http:', host: '127.0.0.1', port: main.port }));
  t.after(() => {
    relay.forwarder.stop();
    relay.server.close();
    main.server.close();
  });
  const signature = signRelay(KEY, { method: 'GET', path: '/homeapp/_relay/api/echo', user: 'system.user.admin' });
  const res = await fetch(`http://127.0.0.1:${relay.port}/homeapp/api/echo`, {
    headers: { [RELAY_HEADER]: signature, [RELAY_USER_HEADER]: 'system.user.admin' },
  });
  assert.equal((await res.json()).user, 'system.user.user');
});

test('the live push WebSocket is piped through to the main web instance', async (t) => {
  const main = await startMain();
  const relay = await startForwarder(async () => ({ protocol: 'http:', host: '127.0.0.1', port: main.port }));
  t.after(() => {
    relay.forwarder.stop();
    relay.server.close();
    main.server.close();
  });

  const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/homeapp/ws?token=ok`);
  await once(ws, 'open');
  ws.send('ping');
  const [message] = await once(ws, 'message');
  assert.equal(String(message), 'echo:ping');
  ws.close();

  const refused = new WebSocket(`ws://127.0.0.1:${relay.port}/homeapp/ws?token=bad`);
  refused.on('error', () => {});
  const [, response] = await once(refused, 'unexpected-response');
  assert.equal(response.statusCode, 401);
  refused.terminate();
});

test('an unreachable main web instance answers 502 and is looked up again', async (t) => {
  const closed = http.createServer();
  const deadPort = await listen(closed);
  await new Promise((resolve) => closed.close(resolve));
  let lookups = 0;
  const relay = await startForwarder(async () => {
    lookups++;
    return { protocol: 'http:', host: '127.0.0.1', port: deadPort };
  });
  t.after(() => {
    relay.forwarder.stop();
    relay.server.close();
  });

  const api = await fetch(`http://127.0.0.1:${relay.port}/homeapp/api/status`);
  assert.equal(api.status, 502);
  assert.match((await api.json()).error, /web\.0/);
  const page = await fetch(`http://127.0.0.1:${relay.port}/homeapp/`);
  assert.equal(page.status, 502);
  assert.match(await page.text(), /web\.0/);
  assert.equal(lookups, 2, 'the address is not kept after a failure');
});

// --- lib/web.js -----------------------------------------------------------------------------------------

/**
 * The web extension of lib/web.js with a fake web around it.
 *
 * @param {Record<string, unknown>} native settings of the HomeApp instance
 * @param {string} webNamespace the web instance that loads it
 */
function loadExtension(native, webNamespace) {
  const HomeAppWebExtension = require('../../lib/web.js');
  const started = [];
  class Probe extends HomeAppWebExtension {
    start() {
      started.push('app');
      return Promise.resolve();
    }
  }
  const adapter = {
    namespace: webNamespace,
    host: 'pi',
    log: silentLog,
    getForeignObjectAsync: async (id) => (id === 'system.config' ? { native: { secret: 'secret' } } : null),
    setForeignStateAsync: async () => {},
  };
  const router = express.Router();
  const server = http.createServer();
  const ext = new Probe(server, { defaultUser: 'user' }, adapter, { _id: 'system.adapter.homeapp.0', native }, router);
  return { ext, started, server };
}

test('lib/web.js: one web instance runs HomeApp itself', async () => {
  const { ext, started } = loadExtension({ webInstance: 'web.0' }, 'web.0');
  await ext.ready;
  assert.equal(ext.isMain, true);
  assert.deepEqual(started, ['app']);
  assert.deepEqual(
    ext.publicRoutes().map((r) => r.path),
    ['/homeapp/api/webhook', '/homeapp/api/kiosk', '/homeapp/api/health'],
  );
});

test('lib/web.js: with all web instances only the main one runs HomeApp, the others forward', async () => {
  const main = loadExtension({ webInstance: '*', mainWebInstance: 'web.1' }, 'web.1');
  await main.ext.ready;
  assert.equal(main.ext.isMain, true);
  assert.deepEqual(main.started, ['app']);
  assert.ok(main.ext.publicRoutes().some((r) => r.path === '/homeapp/_relay'));

  const other = loadExtension({ webInstance: '*', mainWebInstance: 'system.adapter.web.1' }, 'web.0');
  await other.ext.ready;
  assert.equal(other.ext.isMain, false);
  assert.equal(other.ext.mainWebInstance, 'web.1');
  assert.deepEqual(other.started, []);
  assert.ok(other.ext.relay, 'forwarding runs');
  assert.ok(!other.ext.publicRoutes().some((r) => r.path === '/homeapp/_relay'));
  await other.ext.unload();
  assert.equal(other.ext.relay, null);

  const byDefault = loadExtension({ webInstance: '*' }, 'web.0');
  await byDefault.ext.ready;
  assert.equal(byDefault.ext.isMain, true, 'web.0 is the main web instance unless another one is chosen');
});
