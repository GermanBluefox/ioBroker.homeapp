/**
 * Who may change the app itself.
 *
 * Operating the home – switching devices, running scenes, playing music, acknowledging notifications – is
 * open to every user logged in at the web adapter who may write states (a group with "State permissions ->
 * write"); ioBroker checks the rights of that user on every write as well (see iobroker.js). A user without
 * that right may only look, also at what ioBroker does not check itself: the 3D printer, Spotify and the
 * notifications. What is only simulated stays open to them: in demo mode the simulated installation (switching,
 * scenes, its notifications), and the simulated 3D printer and Spotify player. Changing the app – settings, start page, modules, device discovery, the datapoint search
 * over all objects, linked accounts – needs an ioBroker administrator: the user `admin` or a member of the
 * group `administrator`. With web's authentication switched off, web's default user is the user of every
 * request. Without ioBroker (development server) everybody is an administrator.
 */
import { fail } from '../routes/respond.js';

/** Methods that only read; every other request changes something. */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Requests that change the app rather than operate the home: method and path below the app. */
export const ADMIN_ROUTES = Object.freeze([
  ['PUT', /^\/api\/config$/],
  ['PUT', /^\/api\/dashboard$/],
  ['POST', /^\/api\/extensions$/],
  ['DELETE', /^\/api\/extensions\/[^/]+$/],
  ['POST', /^\/api\/discovery$/],
  ['GET', /^\/api\/iobroker\/search$/],
  ['POST', /^\/api\/pushover\/test$/],
  ['POST', /^\/api\/waste\/preview$/],
  ['POST', /^\/api\/waste\/import$/],
  ['GET', /^\/api\/spotify\/(login|callback)$/],
  ['POST', /^\/api\/spotify\/logout$/],
]);

/** Requests that in demo mode only reach the simulated installation (the demo source and its notifications). */
export const DEMO_ROUTES = Object.freeze([
  ['POST', /^\/api\/state$/],
  ['POST', /^\/api\/scenes\/[^/]+\/run$/],
  ['POST', /^\/api\/alerts\/ack$/],
  ['POST', /^\/api\/alerts\/[^/]+\/ack$/],
]);

/** Commands of the 3D printer and of Spotify: they only reach a simulation while that one is the simulated one. */
const PRINTER_ROUTE = ['POST', /^\/api\/printer\/command$/];
const SPOTIFY_ROUTE = ['POST', /^\/api\/spotify\/command$/];

/**
 * Method and path of a request the way the router of the app matches them: Express routes paths
 * case-insensitively, ignores a trailing slash and answers HEAD with the GET handler. The check must see
 * `HEAD /API/config/` as `GET /api/config`, or such a spelling would reach an administrator's route unchecked.
 *
 * @param {import('express').Request} req the request (method and path below the app)
 * @returns {{method: string, path: string}}
 */
function routed(req) {
  const method = String(req.method).toUpperCase();
  return {
    method: method === 'HEAD' ? 'GET' : method,
    path: String(req.path).toLowerCase().replace(/\/+$/, '') || '/',
  };
}

/**
 * True if a request changes the app (see {@link ADMIN_ROUTES}).
 *
 * @param {import('express').Request} req the request (method and path below the app)
 * @returns {boolean}
 */
export const isAdminRoute = (req) => {
  const { method, path } = routed(req);
  return ADMIN_ROUTES.some(([routeMethod, pattern]) => method === routeMethod && pattern.test(path));
};

/**
 * True if a request only operates something simulated: the demo installation in demo mode
 * ({@link DEMO_ROUTES}), the simulated 3D printer or the simulated Spotify player.
 *
 * @param {import('express').Request} req the request (method and path below the app)
 * @param {{demo?: boolean, printer?: boolean, spotify?: boolean}} simulated what is simulated right now
 * @returns {boolean}
 */
export const onlySimulated = (req, { demo = false, printer = false, spotify = false }) => {
  const { method, path } = routed(req);
  const matches = ([routeMethod, pattern]) => method === routeMethod && pattern.test(path);
  return (demo && DEMO_ROUTES.some(matches)) || (printer && matches(PRINTER_ROUTE)) || (spotify && matches(SPOTIFY_ROUTE));
};

/**
 * Middleware that answers the requests of {@link ADMIN_ROUTES} with 403 unless the user is an administrator.
 * A failed check (ioBroker not answering) refuses as well.
 *
 * @param {(req: import('express').Request) => Promise<boolean>} isAdmin
 * @returns {import('express').RequestHandler}
 */
export function requireAdmin(isAdmin) {
  return async (req, res, next) => {
    if (!isAdminRoute(req)) {
      return next();
    }
    const admin = await isAdmin(req).catch(() => false);
    return admin ? next() : fail(res, 403, 'api.adminOnly');
  };
}

/**
 * Middleware that answers every changing request (any method but GET, HEAD and OPTIONS) with 403 unless the
 * user may operate the home (see IoBrokerSource#mayOperate). A request that only operates something simulated
 * (see {@link onlySimulated}) passes for everybody. A failed check refuses as well.
 *
 * @param {(req: import('express').Request) => Promise<boolean>} mayOperate
 * @param {() => {demo?: boolean, printer?: boolean, spotify?: boolean}} [simulated] what is simulated right now
 * @returns {import('express').RequestHandler}
 */
export function requireOperateRight(mayOperate, simulated = () => ({})) {
  return async (req, res, next) => {
    if (READ_METHODS.has(req.method) || onlySimulated(req, simulated())) {
      return next();
    }
    const allowed = await mayOperate(req).catch(() => false);
    return allowed ? next() : fail(res, 403, 'api.viewOnly');
  };
}
