/**
 * "All web instances": HomeApp in every web instance, but running in one of them only.
 *
 * With `webInstance: "*"` web loads the extension in each of its instances. HomeApp keeps its settings, its
 * history and its alarms in files and talks to printers, Spotify and Pushover; run once per web instance it
 * would keep several diverging copies and send every notification several times. So it runs only in the main
 * web instance (`mainWebInstance`, default web.0); every other web instance forwards /homeapp/… to it:
 *
 *   - Requests that passed the login of the forwarding web instance go to `/homeapp/_relay/…` of the main
 *     web instance, signed together with the user who signed in (see signature.js). The main web instance
 *     answers that path in front of its own login ({@link createRelayReceiver}) and runs the app with the
 *     rights of that user – a web instance without login passes its default user, so it can not do more
 *     there than it could itself.
 *   - The public paths (camera webhook, kiosk agents, health check) go unsigned to the same paths of the
 *     main web instance: they are protected by tokens of their own.
 *   - The WebSocket of the live push is piped through; the main web instance issued its ticket.
 *
 * The main web instance is found through its instance object (see target.js) and must be running.
 * Nothing here imports config/paths.js (see signature.js).
 */
import { forwardRequest, forwardUpgrade } from './forward.js';
import { RELAY_HEADER, RELAY_USER_HEADER, signRelay, verifyRelay } from './signature.js';
import { resolveMainTarget } from './target.js';
import { interceptUpgrades } from '../util/upgrades.js';

export { relayKey } from './signature.js';

/** Path segment below the base path at which the main web instance takes forwarded requests. */
export const RELAY_SEGMENT = '_relay';
/** How long the address of the main web instance is kept (it is read again after a failed request). */
const TARGET_TTL_MS = 30_000;

/**
 * The path of a request URL without its query.
 *
 * @param {string|undefined} url
 * @returns {string}
 */
const pathnameOf = (url) => String(url ?? '').split('?')[0];

/**
 * Answers a request that could not be forwarded with 502: JSON below /api, text otherwise.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {string} url the requested URL
 * @param {string} mainInstance
 */
function sendUnreachable(res, url, mainInstance) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const message = `HomeApp runs in ${mainInstance}, which can not be reached right now.`;
  const json = /\/api\//.test(pathnameOf(url));
  res.writeHead(502, { 'content-type': json ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8' });
  res.end(json ? JSON.stringify({ error: message }) : message);
}

/**
 * @typedef {object} RelayForwarder
 * @property {import('express').RequestHandler} handler forwards a request that passed web's login (signed)
 * @property {import('express').RequestHandler} publicHandler forwards a request of a public path (unsigned)
 * @property {() => void} stop stops forwarding the WebSocket upgrades
 */

/**
 * The forwarding of a web instance that does not run HomeApp itself.
 *
 * @param {object} options
 * @param {Pick<ioBroker.Adapter, 'getForeignObjectAsync' | 'log'> & {host?: string}} options.adapter the
 *   adapter object web gave the extension
 * @param {string} options.mainInstance the main web instance, e.g. `web.0`
 * @param {string} options.basePath base path of the app with trailing slash, e.g. `/homeapp/`
 * @param {Buffer} options.key see signature.js
 * @param {(req: import('express').Request) => string} options.userOf the ioBroker user of a request
 * @param {import('node:http').Server} options.server web's HTTP server (for the WebSocket upgrades)
 * @param {typeof resolveMainTarget} [options.resolve] finds the main web instance (tests)
 * @returns {RelayForwarder}
 */
export function createRelayForwarder({ adapter, mainInstance, basePath, key, userOf, server, resolve = resolveMainTarget }) {
  const prefix = basePath.replace(/\/$/, '');
  let cached = null;
  let warned = false;

  const target = async () => {
    if (cached && cached.until > Date.now()) {
      return cached.target;
    }
    const resolved = await resolve(adapter, mainInstance);
    cached = { target: resolved, until: Date.now() + TARGET_TTL_MS };
    return resolved;
  };
  /**
   * Forgets the address after a failure and logs the first failure (until a request succeeds again).
   *
   * @param {Error} err why the main web instance could not be reached
   */
  const failed = (err) => {
    cached = null;
    if (!warned) {
      warned = true;
      adapter.log.warn(`HomeApp: the main web instance ${mainInstance} can not be reached: ${err.message}`);
    }
  };
  const reached = () => {
    warned = false;
  };

  /**
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @param {(t: import('./target.js').RelayTarget) => {path: string, headers?: Record<string, string>, keepCredentials?: boolean}} plan
   */
  const forward = async (req, res, plan) => {
    const url = req.originalUrl ?? req.url;
    let resolved;
    try {
      resolved = await target();
    } catch (err) {
      failed(err);
      return sendUnreachable(res, url, mainInstance);
    }
    res.on('finish', reached);
    forwardRequest(req, res, resolved, {
      ...plan(resolved),
      onError: (err) => {
        failed(err);
        sendUnreachable(res, url, mainInstance);
      },
    });
  };

  const handler = (req, res) =>
    forward(req, res, () => {
      // `/homeapp/api/x?y` -> `/homeapp/_relay/api/x?y`, `/homeapp?y` -> `/homeapp/_relay/?y`
      const rest = (req.originalUrl ?? req.url).slice(prefix.length);
      const path = `${prefix}/${RELAY_SEGMENT}${rest.startsWith('/') ? rest : `/${rest}`}`;
      const user = userOf(req);
      return {
        path,
        headers: { [RELAY_HEADER]: signRelay(key, { method: req.method, path, user }), [RELAY_USER_HEADER]: user },
      };
    });

  const publicHandler = (req, res) => forward(req, res, () => ({ path: req.originalUrl ?? req.url, keepCredentials: true }));

  const stop = interceptUpgrades(
    server,
    (req) => pathnameOf(req.url) === `${prefix}/ws`,
    (req, socket, head) => {
      // until the address is known the connection could fail; without a listener that crashes web
      socket.on('error', () => {});
      target().then(
        (resolved) => forwardUpgrade(req, socket, head, resolved, { path: req.url ?? '/', onError: failed }),
        (err) => {
          failed(err);
          socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        },
      );
    },
  );

  return { handler, publicHandler, stop };
}

/**
 * The handler of the main web instance for `/homeapp/_relay/…`: checks the signature and runs the app for
 * the request with the user who signed in at the forwarding web instance. A request without a valid
 * signature is refused with 403 (it does not fall through to web's login: nobody would answer it there).
 *
 * @param {object} options
 * @param {Buffer} options.key see signature.js
 * @param {string} options.basePath base path of the app with trailing slash, e.g. `/homeapp/`
 * @param {import('express').RequestHandler} options.app the HomeApp express app
 * @returns {import('express').RequestHandler}
 */
export function createRelayReceiver({ key, basePath, app }) {
  const prefix = basePath.replace(/\/$/, '');
  const relayPrefix = `${prefix}/${RELAY_SEGMENT}`;
  return (req, res, next) => {
    const url = req.originalUrl ?? req.url;
    const user = req.headers[RELAY_USER_HEADER];
    if (
      !pathnameOf(url).startsWith(relayPrefix) ||
      typeof user !== 'string' ||
      !verifyRelay(key, req.headers[RELAY_HEADER], { method: req.method, path: url, user })
    ) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Forwarded request without a valid signature' }));
      return;
    }
    delete req.headers[RELAY_HEADER];
    delete req.headers[RELAY_USER_HEADER];
    const saved = { url: req.url, baseUrl: req.baseUrl, user: req.user };
    // as if the app were mounted at the base path: it sees its own paths, req.baseUrl is the prefix
    const rest = url.slice(relayPrefix.length);
    req.url = rest.startsWith('/') ? rest : `/${rest}`;
    req.baseUrl = prefix;
    req.user = user;
    app(req, res, (err) => {
      Object.assign(req, saved);
      next(err);
    });
  };
}
