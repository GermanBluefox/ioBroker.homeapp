/**
 * Where a forwarding web instance reaches the main web instance of HomeApp (see relay/index.js): protocol,
 * address and port, read from the instance object of the main web instance.
 *
 * On the same host the loopback address is used, unless web is bound to one address only. On another host
 * (multihost) the address web is bound to is used, else the first address of that host that js-controller
 * reports (`system.host.<name>` -> `common.address`).
 */

/** Bind addresses of web that mean "all interfaces". */
const ALL_INTERFACES = new Set(['', '0.0.0.0', '::', '[::]']);

/**
 * @typedef {object} RelayTarget
 * @property {'http:'|'https:'} protocol
 * @property {string} host address of the main web instance
 * @property {number} port its port
 */

/**
 * The address under which another host can be reached: the first non-loopback IPv4 address js-controller
 * reports for it, else the first non-loopback IPv6 address.
 *
 * @param {Pick<ioBroker.Adapter, 'getForeignObjectAsync'>} adapter
 * @param {string|undefined} hostName name of the host, e.g. `raspberrypi`
 * @returns {Promise<string>}
 * @throws {Error} if the host reports no usable address
 */
async function hostAddress(adapter, hostName) {
  const host = hostName ? await adapter.getForeignObjectAsync(`system.host.${hostName}`) : null;
  const addresses = (Array.isArray(host?.common?.address) ? host.common.address : []).filter(
    (address) => typeof address === 'string' && address && !address.startsWith('127.') && address !== '::1',
  );
  const address = addresses.find((a) => !a.includes(':')) ?? addresses[0];
  if (!address) {
    throw new Error(`host "${hostName}" reports no address`);
  }
  return address;
}

/**
 * Where the main web instance can be reached from the web instance of `adapter`.
 *
 * @param {Pick<ioBroker.Adapter, 'getForeignObjectAsync'> & {host?: string}} adapter the adapter object web
 *   gave the extension (its `host` is the host of this web instance)
 * @param {string} mainInstance the main web instance, e.g. `web.0`
 * @returns {Promise<RelayTarget>}
 * @throws {Error} if the instance does not exist or has no port
 */
export async function resolveMainTarget(adapter, mainInstance) {
  const instance = await adapter.getForeignObjectAsync(`system.adapter.${mainInstance}`);
  if (instance?.type !== 'instance') {
    throw new Error(`${mainInstance} does not exist`);
  }
  const port = Number(instance.native?.port);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`${mainInstance} has no port`);
  }
  const bind = String(instance.native?.bind ?? '').trim();
  let host;
  if (!ALL_INTERFACES.has(bind)) {
    host = bind.replace(/^\[(.*)\]$/, '$1');
  } else if (!instance.common?.host || instance.common.host === adapter.host) {
    host = bind === '::' || bind === '[::]' ? '::1' : '127.0.0.1';
  } else {
    host = await hostAddress(adapter, instance.common.host);
  }
  return { protocol: instance.native?.secure ? 'https:' : 'http:', host, port };
}
