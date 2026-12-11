/**
 * Taking over WebSocket upgrade requests of an HTTP server that others listen on as well: the live push
 * (app/live.js) and the forwarding to the main web instance (relay/forward.js) both answer only the upgrades
 * of their own path on web's server and leave all others to web.
 */

/**
 * Routes the upgrade requests that `matches` accepts to `upgrade`, ahead of every 'upgrade' listener of
 * `server` (by wrapping `server.emit`).
 *
 * @param {import('node:http').Server} server the HTTP server whose upgrades are intercepted
 * @param {(req: import('node:http').IncomingMessage) => boolean} matches whether an upgrade request is ours
 * @param {(req: import('node:http').IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => void} upgrade
 *   handles a matching upgrade request
 * @returns {() => void} stops intercepting
 */
export function interceptUpgrades(server, matches, upgrade) {
  let active = true;
  const originalEmit = server.emit;
  const emit = function (event, ...args) {
    if (active && event === 'upgrade' && matches(args[0])) {
      upgrade(...args);
      return true;
    }
    return originalEmit.call(this, event, ...args);
  };
  server.emit = emit;
  // Node treats a request as an upgrade only while the server has an 'upgrade' listener
  const keepUpgrades = () => {};
  server.on('upgrade', keepUpgrades);
  return () => {
    active = false;
    // if someone wrapped emit after us, ours stays in their chain and just passes everything on
    if (server.emit === emit) {
      server.emit = originalEmit;
    }
    server.off('upgrade', keepUpgrades);
  };
}
