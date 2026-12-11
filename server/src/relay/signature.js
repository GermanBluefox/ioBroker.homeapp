/**
 * Signature of the requests that a web instance forwards to the main web instance of HomeApp (see
 * relay/index.js).
 *
 * With "all web instances" HomeApp runs only in its main web instance; every other web instance forwards
 * /homeapp/… to it. The main web instance answers those requests in front of its own login (a public path of
 * web), so it has to be sure that a request comes from a web instance of this installation and which user
 * signed in there. Both sides derive the same key from the secret of the installation (`system.config` ->
 * `native.secret`, the same on every host), so no key is stored or exchanged.
 *
 * A signature covers the time, the method, the path with the query and the user, and is valid for
 * {@link MAX_AGE_MS}. It does not cover the body.
 *
 * This module, like the whole relay folder, must not import config/paths.js: a forwarding web instance does
 * not run HomeApp and must not fix the data directory of the server modules (see lib/web.js).
 */
import crypto from 'node:crypto';

/** Header with the signature of a forwarded request. */
export const RELAY_HEADER = 'x-homeapp-relay';
/** Header with the ioBroker user who signed in at the forwarding web instance, e.g. `system.user.admin`. */
export const RELAY_USER_HEADER = 'x-homeapp-relay-user';
/** How long a signature is valid, in both directions (the clocks of two hosts may differ a little). */
export const MAX_AGE_MS = 60_000;

/** Version prefix of the signature format. */
const VERSION = 'v1';

/**
 * The key of the forwarding of one HomeApp instance.
 *
 * @param {unknown} secret the secret of the installation (`system.config` -> `native.secret`)
 * @param {string} namespace the HomeApp instance, e.g. `homeapp.0`
 * @returns {Buffer}
 * @throws {Error} if the installation has no secret
 */
export function relayKey(secret, namespace) {
  if (typeof secret !== 'string' || !secret) {
    throw new Error('the installation has no secret (system.config: native.secret)');
  }
  return crypto.createHmac('sha256', secret).update(`homeapp-relay:${namespace}`).digest();
}

/**
 * @typedef {object} RelayRequest
 * @property {string} method HTTP method
 * @property {string} path the path with the query as the main web instance receives it
 * @property {string} user the ioBroker user, e.g. `system.user.admin`
 */

/**
 * The MAC of a request at a time.
 *
 * @param {Buffer} key
 * @param {string} time milliseconds since 1970 as text
 * @param {RelayRequest} request
 * @returns {string} base64url
 */
const mac = (key, time, { method, path, user }) =>
  crypto
    .createHmac('sha256', key)
    .update([time, String(method).toUpperCase(), path, user].join('\n'))
    .digest('base64url');

/**
 * Signs a request.
 *
 * @param {Buffer} key see {@link relayKey}
 * @param {RelayRequest} request
 * @param {number} [now] the current time (tests)
 * @returns {string} the value of the {@link RELAY_HEADER} header
 */
export function signRelay(key, request, now = Date.now()) {
  const time = String(now);
  return `${VERSION}:${time}:${mac(key, time, request)}`;
}

/**
 * Whether a signature is valid for a request and not too old (or from too far in the future).
 *
 * @param {Buffer} key see {@link relayKey}
 * @param {unknown} signature the value of the {@link RELAY_HEADER} header
 * @param {RelayRequest} request
 * @param {number} [now] the current time (tests)
 * @returns {boolean}
 */
export function verifyRelay(key, signature, request, now = Date.now()) {
  if (typeof signature !== 'string' || typeof request.user !== 'string' || !request.user) {
    return false;
  }
  const [version, time, given, ...rest] = signature.split(':');
  if (version !== VERSION || rest.length || !/^\d{1,15}$/.test(time ?? '') || !given) {
    return false;
  }
  if (Math.abs(now - Number(time)) > MAX_AGE_MS) {
    return false;
  }
  const expected = Buffer.from(mac(key, time, request));
  const received = Buffer.from(given);
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}
