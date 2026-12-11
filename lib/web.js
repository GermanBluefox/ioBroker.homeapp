'use strict';

/**
 * ioBroker web extension entry: runs HomeApp inside the web adapter.
 *
 * The web adapter creates one instance of this class per HomeApp instance (see io-package.json
 * `common.webExtension`) and hands it its HTTP server, an adapter object of its own and an express router of
 * its own. The extension then
 *   - mounts the HomeApp express app (server/src/app/http.js) below `/<adapter name>` (e.g. /homeapp),
 *   - serves the live push WebSocket at `/<adapter name>/ws` on web's HTTP server,
 *   - names the endpoints that protect themselves with a token (camera webhook, kiosk agents, health) in
 *     publicRoutes(), so they are reachable in front of web's login,
 *   - reads, subscribes and writes the ioBroker states directly through the adapter object
 *     (server/src/iobroker.js); web forwards every state change to {@link HomeAppWebExtension#stateChange}.
 *     Writes run with the rights of the user logged in at web (see {@link HomeAppWebExtension#userOf}).
 * Everything else – the integrations, the live push, the configuration life cycle – is assembled by
 * server/src/app/runtime.js, which the development server (scripts/dev-server.mjs) uses as well.
 *
 * The server modules are ES modules; this file is CommonJS (web loads extensions with require), so it loads
 * them with dynamic import(). The data directory reaches them through a global symbol that
 * server/src/config/paths.js reads when it is imported.
 *
 * All web instances: with `webInstance: "*"` web loads the extension in each of its instances, but HomeApp
 * runs only in the main web instance (`mainWebInstance`, default web.0). The others start no app: they
 * forward everything below /<adapter name>/ to the main web instance – signed, with the user who signed in at
 * them – and the main web instance takes these requests at the public path /<adapter name>/_relay (see
 * server/src/relay/index.js).
 *
 * Life cycle: constructor -> start() or startRelay() (async, awaited by web through waitForReady) ...
 * unload() (on stop or hot reload; web waits at most 5 s for it). Requires web 9.5.0+: since then the
 * subscriptions made through the adapter object belong to the extension and are released by web when it
 * stops.
 */

const fs = require('node:fs');
const path = require('node:path');
const { getAbsoluteInstanceDataDir } = require('@iobroker/adapter-core');

/** Former adapter name; its instance data is taken over once (see adoptLegacyData). */
const LEGACY_ADAPTER_NAME = 'homeapp-gui';
/** Global symbol of the data directory (read by server/src/config/paths.js). */
const DATA_DIR_SYMBOL = Symbol.for('homeapp.dataDir');
/** Paths below the base path that web hands over in front of its login (see publicRoutes). */
const PUBLIC_PATHS = ['api/webhook', 'api/kiosk', 'api/health'];
/** `webInstance` value for "all web instances". */
const ALL_WEB_INSTANCES = '*';
/** The web instance HomeApp runs in when it is served by all web instances and none is chosen. */
const DEFAULT_MAIN_WEB_INSTANCE = 'web.0';
/** Path below the base path at which the main web instance takes forwarded requests (RELAY_SEGMENT of relay/index.js). */
const RELAY_PATH = '_relay';

/**
 * The web instance HomeApp runs in: the one named in the settings, or with "all web instances" the main web
 * instance.
 *
 * @param {Record<string, unknown>|undefined} native the settings of the HomeApp instance
 * @returns {{allWebInstances: boolean, mainWebInstance: string|null}} `mainWebInstance` is null for a single
 *   web instance (the one that loaded the extension is the main one)
 */
function webInstanceSettings(native) {
  const allWebInstances = native?.webInstance === ALL_WEB_INSTANCES;
  const main = typeof native?.mainWebInstance === 'string' && native.mainWebInstance ? native.mainWebInstance : '';
  return {
    allWebInstances,
    mainWebInstance: allWebInstances ? main.replace(/^system\.adapter\./, '') || DEFAULT_MAIN_WEB_INSTANCE : null,
  };
}

/**
 * Web extension of one HomeApp instance: mounts the HomeApp app in the web adapter and forwards web's state
 * changes to it (see the file description above).
 */
class HomeAppWebExtension {
  /**
   * @param {import('node:http').Server} server HTTP(S) server of the web adapter
   * @param {{secure: boolean, port: number|string, language?: string, defaultUser?: string, auth?: boolean}} webSettings
   *   settings of the web instance
   * @param {ioBroker.Adapter} adapter the adapter object web gave this extension (logging, states, objects)
   * @param {ioBroker.InstanceObject} instanceSettings the instance object of this adapter (`system.adapter.homeapp.0`)
   * @param {import('express').Router} app the router web reserved for this extension; paths are not stripped
   */
  constructor(server, webSettings, adapter, instanceSettings, app) {
    this.server = server;
    this.webSettings = webSettings || {};
    this.adapter = adapter;
    this.app = app;
    this.namespace = instanceSettings._id.substring('system.adapter.'.length);
    this.adapterName = this.namespace.split('.')[0];
    /** URL prefix of the app, with trailing slash (the frontend is built with the same base, see BASE_URL). */
    this.basePath = `/${this.adapterName}/`;
    this.dataDir = getAbsoluteInstanceDataDir(this.namespace);
    this.publicDir = path.resolve(__dirname, '..', 'src-www', 'dist');
    this.stopped = false;
    /** The web instance that loaded this extension, e.g. `web.1`. */
    this.webInstance = adapter.namespace;
    const { allWebInstances, mainWebInstance } = webInstanceSettings(instanceSettings.native);
    /** Whether HomeApp is served by all web instances (`webInstance: "*"`). */
    this.allWebInstances = allWebInstances;
    /** The web instance HomeApp runs in. */
    this.mainWebInstance = mainWebInstance ?? this.webInstance;
    /** Whether HomeApp runs here; otherwise this web instance forwards everything to the main one. */
    this.isMain = this.mainWebInstance === this.webInstance;
    /** The running app (server/src/app/runtime.js), set by start(). */
    this.homeApp = null;
    /** Router of the endpoints without login (set by start(), see publicRoutes). */
    this.publicRouter = null;
    /** Handler of the forwarded requests (main web instance with all web instances, set by start()). */
    this.relayReceiver = null;
    /** The forwarding to the main web instance (set by startRelay()). */
    this.relay = null;
    this.supportsHotReload = true;
    this.ready = this.isMain ? this.start() : this.startRelay();
  }

  /**
   * Called by web: `onReady` once the start finished (also after a failed start, which is logged).
   *
   * @param {() => void} onReady
   */
  waitForReady(onReady) {
    this.ready.then(onReady, (err) => {
      this.adapter.log.error(`HomeApp could not be started: ${err.stack || err}`);
      onReady();
    });
  }

  /** Tile on web's welcome page. */
  welcomePage() {
    return {
      link: `${this.adapterName}/`,
      name: 'ioBroker HomeApp',
      img: `adapter/${this.adapterName}/${this.adapterName}.png`,
      color: '#7658ff',
      order: 20,
      pro: false,
    };
  }

  /**
   * Called by web for every state change it receives (also of ids that others subscribed); the ioBroker
   * source keeps only the ones the configuration needs, the web components only the ones a browser subscribed.
   *
   * @param {string} id
   * @param {ioBroker.State|null|undefined} state
   */
  stateChange(id, state) {
    if (!this.stopped) {
      this.homeApp?.ctx.iobroker.onStateChange(id, state);
      this.homeApp?.ctx.webComponents.onStateChange(id, state);
    }
  }

  /**
   * Called by web for every object change it receives; the web components push the ones a browser subscribed.
   *
   * @param {string} id
   * @param {ioBroker.Object|null|undefined} obj
   */
  objectChange(id, obj) {
    if (!this.stopped) {
      this.homeApp?.ctx.webComponents.onObjectChange(id, obj);
    }
  }

  /**
   * ioBroker user whose rights apply to the writes of a request: the user logged in at web (`req.user` is
   * the user name, set by web's session, basic authentication or IP whitelist), else web's default user,
   * which web also uses for its own clients while authentication is off.
   *
   * @param {import('express').Request} req
   * @returns {string} e.g. `system.user.admin`
   */
  userOf(req) {
    const name = typeof req.user === 'string' && req.user ? req.user : this.webSettings.defaultUser || 'admin';
    return name.startsWith('system.user.') ? name : `system.user.${name}`;
  }

  /**
   * Paths web hands to this extension in front of its login. They get the raw request (full URL, no body,
   * no session), so the URL is shortened to the app's own path and only the public router answers it:
   * the token-protected webhook and kiosk agent endpoints and the health check. Anything the public router
   * does not answer (e.g. GET /api/kiosk, the list of the wall displays) goes back to web via next() and
   * then needs the usual login.
   *
   * @returns {{path: string, handler: import('express').RequestHandler}[]}
   */
  publicRoutes() {
    if (!this.isMain) {
      // the main web instance answers them; until the forwarding runs, web's normal chain answers (with login)
      const forwardToMain = (req, res, next) => (this.relay && !this.stopped ? this.relay.publicHandler(req, res) : next());
      return PUBLIC_PATHS.map((publicPath) => ({ path: `${this.basePath}${publicPath}`, handler: forwardToMain }));
    }
    const prefix = this.basePath.slice(0, -1);
    const forwardToPublicRouter = (req, res, next) => {
      const router = this.publicRouter;
      // not started yet (or failed): web's normal chain answers, with login
      if (!router || this.stopped) {
        return next();
      }
      const originalUrl = req.url;
      if (req.url.startsWith(prefix)) {
        req.url = req.url.slice(prefix.length) || '/';
      }
      router(req, res, (err) => {
        req.url = originalUrl;
        next(err);
      });
    };
    const routes = PUBLIC_PATHS.map((publicPath) => ({ path: `${this.basePath}${publicPath}`, handler: forwardToPublicRouter }));
    if (this.allWebInstances) {
      // requests forwarded by the other web instances; they bring their login as a signature
      routes.push({
        path: `${this.basePath}${RELAY_PATH}`,
        handler: (req, res, next) => {
          if (!this.relayReceiver || this.stopped) {
            res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
            return res.end('HomeApp is starting');
          }
          return this.relayReceiver(req, res, next);
        },
      });
    }
    return routes;
  }

  /**
   * Loads the server modules, builds the app and mounts it.
   *
   * @throws {Error} if the frontend is not built or the app can not be created
   */
  async start() {
    if (!fs.existsSync(path.join(this.publicDir, 'index.html'))) {
      throw new Error('Frontend not built: src-www/dist/index.html is missing');
    }
    this.adoptLegacyData();
    const systemLanguage = await this.readSystemLanguage();
    // read by server/src/config/paths.js when the server modules are imported below
    globalThis[DATA_DIR_SYMBOL] = this.dataDir;
    const { createHomeApp } = await import('../server/src/app/runtime.js');
    // unloaded while the modules were loading
    if (this.stopped) {
      return;
    }

    const homeApp = createHomeApp({
      adapter: this.adapter,
      systemLanguage,
      moduleDir: path.join(this.dataDir, 'modules'),
      publicDir: this.publicDir,
      userOf: (req) => this.userOf(req),
    });
    this.homeApp = homeApp;
    // Web does not strip the extension's prefix, and the frontend calls /<adapter name>/api/..., so the app
    // is mounted below it. (At the root, its SPA fallback would also answer every other path of web.)
    this.app.use(this.basePath.slice(0, -1), homeApp.app);
    this.publicRouter = homeApp.publicRouter;
    homeApp.start(this.server, `${this.basePath}ws`);
    if (this.allWebInstances) {
      const { createRelayReceiver, relayKey } = await import('../server/src/relay/index.js');
      const key = relayKey(await this.readSecret(), this.namespace);
      if (this.stopped) {
        return;
      }
      this.relayReceiver = createRelayReceiver({ key, basePath: this.basePath, app: homeApp.app });
    }
    await this.adapter.setForeignStateAsync(`${this.namespace}.info.extension`, true, true);
    this.adapter.log.info(
      `ioBroker HomeApp is served at ${this.basePath}${this.allWebInstances ? ' (main web instance: the other web instances forward to it)' : ''}`,
    );
  }

  /**
   * Starts forwarding everything below the base path to the main web instance (all web instances, this one
   * is not the main one). Loads only the forwarding modules, not the app.
   */
  async startRelay() {
    const { createRelayForwarder, relayKey } = await import('../server/src/relay/index.js');
    const key = relayKey(await this.readSecret(), this.namespace);
    if (this.stopped) {
      return;
    }
    this.relay = createRelayForwarder({
      adapter: this.adapter,
      mainInstance: this.mainWebInstance,
      basePath: this.basePath,
      key,
      userOf: (req) => this.userOf(req),
      server: this.server,
    });
    this.app.use(this.basePath.slice(0, -1), this.relay.handler);
    this.adapter.log.info(`ioBroker HomeApp at ${this.basePath} is forwarded to ${this.mainWebInstance}`);
  }

  /**
   * The secret of the installation (`system.config` -> `native.secret`), from which the key of the
   * forwarding between the web instances is derived.
   *
   * @returns {Promise<string|undefined>}
   */
  async readSecret() {
    const config = await this.adapter.getForeignObjectAsync('system.config');
    return config?.native?.secret;
  }

  /**
   * The ioBroker system language (`system.config` -> `common.language`, e.g. "de" or "en"), else the language
   * setting of web; empty if neither is known. HomeApp uses it for texts without a browser (push
   * notifications) while its own language setting is "automatic".
   *
   * @returns {Promise<string>}
   */
  async readSystemLanguage() {
    try {
      const config = await this.adapter.getForeignObjectAsync('system.config');
      if (typeof config?.common?.language === 'string' && config.common.language) {
        return config.common.language;
      }
    } catch (err) {
      this.adapter.log.debug(`HomeApp: system language not available: ${err.message}`);
    }
    return typeof this.webSettings.language === 'string' ? this.webSettings.language : '';
  }

  /**
   * The adapter was called `homeapp-gui` before. A new instance without data of its own starts with a copy of
   * the data folder of the old instance with the same number (iobroker-data/homeapp-gui.<n>); the old folder
   * stays untouched, so the old adapter keeps working until it is removed.
   */
  adoptLegacyData() {
    const instance = this.namespace.split('.')[1];
    const legacyDir = path.join(path.dirname(this.dataDir), `${LEGACY_ADAPTER_NAME}.${instance}`);
    if (this.adapterName === LEGACY_ADAPTER_NAME || !fs.existsSync(legacyDir)) {
      return;
    }
    if (fs.existsSync(this.dataDir) && fs.readdirSync(this.dataDir).length > 0) {
      return;
    }
    try {
      fs.cpSync(legacyDir, this.dataDir, { recursive: true });
      this.adapter.log.info(`HomeApp: data taken over from ${legacyDir} to ${this.dataDir}`);
    } catch (err) {
      this.adapter.log.warn(`HomeApp: data of ${legacyDir} could not be taken over: ${err.message}`);
    }
  }

  /** Stops everything start() set up; the router and the subscriptions web gave us are released by web itself. */
  async unload() {
    this.stopped = true;
    this.publicRouter = null;
    this.relayReceiver = null;
    this.homeApp?.stop();
    // a start still in progress could otherwise set info.extension to true after the false below
    await this.ready.catch(() => {});
    this.relay?.stop();
    this.relay = null;
    if (!this.isMain) {
      // info.extension and the data directory belong to the main web instance
      return;
    }
    try {
      await this.adapter.setForeignStateAsync(`${this.namespace}.info.extension`, false, true);
    } catch (err) {
      this.adapter.log.warn(`HomeApp state could not be updated: ${err.message}`);
    }
    // only if no newer instance (hot reload) took it over in the meantime
    if (globalThis[DATA_DIR_SYMBOL] === this.dataDir) {
      delete globalThis[DATA_DIR_SYMBOL];
    }
  }
}

module.exports = HomeAppWebExtension;
