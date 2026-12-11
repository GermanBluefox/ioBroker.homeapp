/**
 * Passing a request or a WebSocket upgrade on to the main web instance of HomeApp and its answer back
 * (see relay/index.js). Bodies, answers and streams (e.g. MJPEG camera streams) are piped through as they
 * are; a client that leaves ends the request to the main web instance as well.
 */
import http from 'node:http';
import https from 'node:https';
import { RELAY_HEADER, RELAY_USER_HEADER } from './signature.js';

/** Headers that only apply to one connection and are never passed on. */
const HOP_BY_HOP = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

/**
 * @typedef {import('./target.js').RelayTarget} RelayTarget
 * @typedef {import('node:http').IncomingMessage & {body?: unknown, rawBody?: Buffer, _body?: boolean,
 *   originalUrl?: string}} ForwardedRequest
 */

/**
 * The headers of `headers` without the hop-by-hop ones (also those that `Connection` names).
 *
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @returns {Record<string, string|string[]|undefined>}
 */
function endToEnd(headers) {
  const result = { ...headers };
  const named = String(headers.connection ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase());
  for (const name of [...HOP_BY_HOP, ...named]) {
    delete result[name];
  }
  return result;
}

/**
 * The headers of a forwarded request: the client's own, the X-Forwarded-* headers and `extra`. Relay
 * headers a client sent itself are dropped. Without `keepCredentials` so are its cookies and its
 * Authorization header: they belong to the login of this web instance and are of no use to the main one.
 *
 * @param {ForwardedRequest} req
 * @param {Record<string, string>} extra
 * @param {boolean} keepCredentials whether to pass cookies and the Authorization header on (the public
 *   paths: a kiosk agent sends its token as `Authorization: Bearer …`)
 * @returns {Record<string, string|string[]|undefined>}
 */
function requestHeaders(req, extra, keepCredentials) {
  const headers = endToEnd(req.headers);
  if (!keepCredentials) {
    delete headers.cookie;
    delete headers.authorization;
  }
  delete headers[RELAY_HEADER];
  delete headers[RELAY_USER_HEADER];
  const remote = req.socket?.remoteAddress;
  headers['x-forwarded-for'] = [req.headers['x-forwarded-for'], remote].filter(Boolean).join(', ');
  headers['x-forwarded-proto'] ??= /** @type {import('node:tls').TLSSocket} */ (req.socket)?.encrypted ? 'https' : 'http';
  headers['x-forwarded-host'] ??= req.headers.host;
  return { ...headers, ...extra };
}

/**
 * The body of a request that a parser of web already read (web keeps the bytes as `rawBody`; else the
 * parsed body is serialized again), or null while the body is still in the stream.
 *
 * @param {ForwardedRequest} req
 * @returns {Buffer|null}
 */
export function readBody(req) {
  const hasBody = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0;
  if (!hasBody) {
    return Buffer.alloc(0);
  }
  if (Buffer.isBuffer(req.rawBody)) {
    return req.rawBody;
  }
  if (!req._body && !req.readableEnded) {
    return null;
  }
  const { body } = req;
  if (body === undefined || body === null) {
    return Buffer.alloc(0);
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (typeof body === 'string') {
    return Buffer.from(body);
  }
  if (/application\/x-www-form-urlencoded/i.test(String(req.headers['content-type'] ?? ''))) {
    return Buffer.from(new URLSearchParams(/** @type {Record<string, string>} */ (body)).toString());
  }
  return Buffer.from(JSON.stringify(body));
}

/**
 * The options of a request to the main web instance.
 *
 * @param {RelayTarget} target
 * @param {string} method
 * @param {string} path
 * @param {Record<string, string|string[]|undefined>} headers
 * @returns {https.RequestOptions}
 */
const requestOptions = (target, method, path, headers) => ({
  protocol: target.protocol,
  host: target.host,
  port: target.port,
  method,
  path,
  headers,
  // web often runs with a self-signed certificate; the requests are authenticated by their signature
  rejectUnauthorized: false,
});

/**
 * Forwards `req` to `path` of the main web instance and pipes its answer to `res`. Cookies of the main web
 * instance are not passed back: they would replace the session cookie of this web instance in the browser.
 *
 * @param {ForwardedRequest} req
 * @param {import('node:http').ServerResponse} res
 * @param {RelayTarget} target
 * @param {object} options
 * @param {string} options.path path with query at the main web instance
 * @param {Record<string, string>} [options.headers] additional headers (the signature)
 * @param {boolean} [options.keepCredentials] pass cookies and the Authorization header on (see requestHeaders)
 * @param {(err: Error) => void} options.onError called if the main web instance can not be reached (before
 *   anything was answered)
 */
export function forwardRequest(req, res, target, { path, headers = {}, keepCredentials = false, onError }) {
  const body = readBody(req);
  const outgoing = requestHeaders(req, headers, keepCredentials);
  if (body) {
    outgoing['content-length'] = String(body.length);
  } else if (req.headers['transfer-encoding'] !== undefined) {
    outgoing['transfer-encoding'] = 'chunked';
  }
  const client = target.protocol === 'https:' ? https : http;
  const upstream = client.request(requestOptions(target, req.method ?? 'GET', path, outgoing));
  upstream.on('response', (response) => {
    const answer = endToEnd(response.headers);
    delete answer['set-cookie'];
    res.writeHead(response.statusCode ?? 502, answer);
    response.pipe(res);
    response.on('error', () => res.destroy());
  });
  upstream.on('error', (err) => {
    if (res.destroyed || res.writableEnded) {
      return;
    }
    if (res.headersSent) {
      res.destroy(err);
    } else {
      onError(err);
    }
  });
  // the browser left (e.g. closed a camera stream): stop the request to the main web instance as well
  res.on('close', () => upstream.destroy());
  if (body) {
    upstream.end(body);
  } else {
    req.pipe(upstream);
  }
}

/**
 * The status line and headers of an HTTP answer, written to a raw socket.
 *
 * @param {import('node:http').IncomingMessage} response
 * @returns {string}
 */
function rawHead(response) {
  const lines = [`HTTP/1.1 ${response.statusCode} ${response.statusMessage ?? ''}`];
  for (let i = 0; i + 1 < response.rawHeaders.length; i += 2) {
    lines.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}`);
  }
  return `${lines.join('\r\n')}\r\n\r\n`;
}

/**
 * Forwards a WebSocket upgrade request to the main web instance and, once it switched protocols, pipes the
 * two connections into each other. A refusal (e.g. 401 for a missing ticket) is passed back as it is.
 *
 * @param {ForwardedRequest} req the upgrade request of the browser
 * @param {import('node:stream').Duplex} socket the connection of the browser
 * @param {Buffer} head the first bytes after the upgrade request
 * @param {RelayTarget} target
 * @param {object} options
 * @param {string} options.path path with query at the main web instance
 * @param {(err: Error) => void} [options.onError] called if the main web instance can not be reached
 */
export function forwardUpgrade(req, socket, head, target, { path, onError }) {
  // the live push authenticates with its ticket in the URL
  const outgoing = requestHeaders(req, {}, false);
  outgoing.connection = 'Upgrade';
  outgoing.upgrade = req.headers.upgrade ?? 'websocket';
  const client = target.protocol === 'https:' ? https : http;
  const upstream = client.request(requestOptions(target, req.method ?? 'GET', path, outgoing));
  socket.on('error', () => upstream.destroy());

  upstream.on('upgrade', (response, upstreamSocket, upstreamHead) => {
    const close = () => {
      upstreamSocket.destroy();
      socket.destroy();
    };
    upstreamSocket.on('error', close);
    upstreamSocket.on('close', close);
    socket.on('close', close);
    socket.write(rawHead(response));
    if (upstreamHead?.length) {
      socket.write(upstreamHead);
    }
    if (head?.length) {
      upstreamSocket.write(head);
    }
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
  });
  upstream.on('response', (response) => {
    socket.write(rawHead(response));
    response.pipe(socket);
  });
  upstream.on('error', (err) => {
    onError?.(err);
    if (!socket.destroyed) {
      socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  });
  upstream.end();
}
