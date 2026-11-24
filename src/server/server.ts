// HTTP + WebSocket server with live TSX transpilation (dev) or static serving (prod)
// Thin orchestrator — delegates to server-*.ts modules
import {
  APP_STYLE,
  appHasStylesheet,
  BUNDLE_JS,
  UI_ENTRY,
} from "./app-files.ts";
import { declaresOverLimit, readBounded } from "./read-body.ts";
import { answerPinProof } from "./pin-proof.ts";
import {
  instances,
  isOwnLock,
  listenInLockDir,
  slugify,
} from "./single-instance-lock.ts";
import { isPipePath } from "./local-listen.ts";
import { serveHttpOverLocal } from "./http-over-conn.ts";
import { enc } from "../protocol/envelope.ts";
import { dirname, fromFileUrl, join, resolve, toFileUrl } from "@std/path";
import { AsyncLocalStorage } from "node:async_hooks";
import { WS_BUFFER_HIGH_WATER } from "./write-backlog.ts";
import { resolveShare } from "./app-dirs.ts";
import { locateDenoJsonAbove } from "./deno-json.ts";
import { DEFAULT_SYNC_INTERVAL_MS } from "./aio.ts";
import {
  _diagEventScope,
  _diagScopeNow,
  diagEmit,
  diagSubscribe,
  initDiagnosticBus,
} from "../diagnostics/diagnostic-bus.ts";
import { setDiagEmit } from "../diagnostics/error.ts";
import { getLogDir, log } from "../diagnostics/logger-api.ts";
import { _serverHere } from "../diagnostics/logger-format.ts";
import {
  disposeClientLog,
  initClientLog,
  writeClientLog,
} from "./client-log.ts";

// ── Re-exports (public API) ──
export {
  buildBrowserImportMap,
  classifyBrowserError,
  generateDiagnosticHTML,
  generateHTML,
  MIME,
  TEXT_EXTENSIONS,
} from "./server-html.ts";
import { appLocalImmer, hasVendorImmer } from "./server-vendor.ts";
import { appDenoJson, appDenoJsonLocated } from "./aio-run-helpers.ts";
import {
  assetDirCandidates,
  isCompiled,
  mountLeavesProject,
  mountOutsideMessage,
} from "./paths.ts";
import { PIN_TTL_MS, verifyPin } from "./pairing.ts";
import { pakePairRoute } from "./pair-pake-route.ts";
import { BLOB_URL_PREFIX } from "./blobs.ts";
import {
  PEER_HEADER,
  PEER_UPLOAD_PATH,
  peerUpload,
  provePeer,
} from "./peer-proof.ts";
export type { ServerConfig, ServerHandle } from "./server-types.ts";
export { _timingSafeEqual } from "./server-auth.ts";

// ── Internal imports ──
import type { ServerConfig, ServerHandle } from "./server-types.ts";
import {
  isReservedRoutePath,
  matchRoute,
  parseCookies,
  routePatternKey,
  routeRequestPath,
} from "./route.ts";
import type { RawRouteHandler, RouteMatch } from "./route.ts";
import {
  makeServerRequest,
  runWithRequest,
  runWithUser,
} from "./auth-context.ts";
import type { AioUser } from "./aio-types.ts";
import { buildBrowserImportMap } from "./server-html.ts";
import {
  devLocalAliases,
  graphImportMap,
  readAppDenoImports,
} from "./server-html-importmap.ts";
import {
  _buildUserResolver,
  _extractTokenWithSource,
  _isPresented,
  _shapeChecked,
  _timingSafeEqual,
  _userShapeFault,
  armLocalControl,
  authFailBudgetExceeded,
  bearerToken,
  certHostNames,
  clearSessionCookie,
  crossOriginRefusal,
  hostRefusal,
  localControlAuthorized,
  originVerdict,
  rawStateControlAllowed,
  recordAuthFail,
  requestHost,
  sessionCookieFrom,
  sessionCookieNameFor,
  TROJAN_PREFIX,
  trojanDenialForUserMode,
  VIEW_PATH,
  WEAK_TOKEN_MIN_BITS,
  WEAK_TOKEN_MIN_CHARS,
  weakStaticTokenUsers,
} from "./server-auth.ts";
import { handleAuthFlow, servedOverHttps } from "./auth-flows.ts";
import { stopEsbuild } from "./server-transpile.ts";
import { createWsManager, isPeerGone } from "./server-ws.ts";
import { readBuildStamp } from "./app-version.ts";
import { VERSION } from "./aio-cli.ts";
import { createBroadcaster } from "./server-broadcast.ts";
import {
  aioMethodDenial,
  createStaticHandler,
  isShellAsset,
  noteReload,
  type ReloadLog,
} from "./server-static.ts";
import { createFileWatcher } from "./server-watcher.ts";
import { _runAppCssStep } from "./server-css-step.ts";
import {
  scanServerOnlyImports,
  startGraphValidation,
} from "./server-dev-checks.ts";
import type { TrojanDeps } from "./server-trojan.ts";
import { resetTrojanRateLimit } from "./server-trojan.ts";
import { encodeResponse, etagOf } from "./http-encoding.ts";
import {
  contentSecurityPolicy,
  cspNonce,
  frameAncestors,
  securityHeaders,
} from "./security-headers.ts";

// B-11: tokens in the URL query string leak via browser history, proxy logs,
// and Referer headers. The timing-safe `?token=` path stays as an opt-in
// fallback (e.g. WS upgrades that can't set headers), but warn once per process
// the first time it's actually relied on so it isn't a silent hijacking surface.
let _tokenInUrlWarned = false;
function _warnTokenInUrl(): void {
  if (_tokenInUrlWarned) return;
  _tokenInUrlWarned = true;
  log.warn(
    "[aio] security: authenticated via ?token= in the URL — tokens leak via " +
      "browser history, proxy logs, and Referer. Prefer the Authorization: " +
      "Bearer header. Query-param auth is a fallback for header-less contexts.",
  );
}

/** Headers a reverse proxy adds to say "the real client is someone else". */
const _FORWARD_HEADERS = [
  "x-forwarded-for",
  "forwarded",
  "x-real-ip",
  "cf-connecting-ip",
  "true-client-ip",
] as const;

// A proxy in front + `trustProxyHeader` unset = EVERY client shares one abuse
// bucket, because the only address this process sees is the proxy's. The
// per-IP fail budget, the pairing-PIN budget and the WS denylist all key off
// it, so one attacker's failures land on everyone. That was silent: the docs'
// own nginx/Caddy snippet sets no forwarded header and never mentions the
// setting. Warn ONCE, from evidence (a request actually carrying a forwarding
// header), naming the header we saw and what to set.
let _proxyCollapseWarned = false;
function _warnProxyBucketCollapse(req: Request): void {
  if (_proxyCollapseWarned) return;
  const seen = _FORWARD_HEADERS.find((h) => req.headers.get(h) !== null);
  if (!seen) return;
  _proxyCollapseWarned = true;
  log.warn(
    `[aio] security: request carried "${seen}" but trustProxyHeader is not ` +
      `set — this app is behind a proxy, so every client collapses into ONE ` +
      `abuse bucket (per-IP auth budget, pairing PIN, WS denylist). One ` +
      `attacker's failures then throttle every user. Set ` +
      `trustProxyHeader: "${seen}" in aio.run(), and make sure the proxy ` +
      `OVERWRITES that header (nginx: proxy_set_header X-Forwarded-For ` +
      `$remote_addr;) — an app that trusts a client-settable header lets an ` +
      `attacker forge a fresh bucket per request instead.`,
  );
}

/** The client key for an abuse bucket: the connecting address. One spelling,
 *  so a second listener cannot grow its own idea of "who is this". */
function peerKeyOf(info?: Deno.ServeHandlerInfo): string | undefined {
  const addr = info?.remoteAddr;
  return addr && "hostname" in addr && typeof addr.hostname === "string"
    ? addr.hostname
    : undefined;
}

let _proxyUnbackedWarned = false;
/** `trustProxyHeader` is set but nothing in front is writing it. */
function _warnProxyHeaderUnbacked(
  header: string,
  hop: string | undefined,
  peerKey: string,
): void {
  if (_proxyUnbackedWarned) return;
  // A hop that IS the TCP peer means the request came straight from the
  // client, which set the header itself.
  if (hop !== undefined && hop !== peerKey) return;
  _proxyUnbackedWarned = true;
  log.warn(
    "security",
    `trustProxyHeader: "${header}" is set, but this request ` +
      `${
        hop === undefined
          ? `carried no such header`
          : `carried it with the connecting address (${hop}) as its last hop`
      } — so there is no trusted proxy in front, and the abuse bucket (per-IP ` +
      `auth budget, pairing PIN, WS denylist) is whatever the CALLER says it ` +
      `is. An attacker mints a fresh bucket per request. Remove ` +
      `trustProxyHeader unless a proxy OVERWRITES that header (nginx: ` +
      `proxy_set_header X-Forwarded-For $remote_addr;).`,
  );
}

/** Test isolation — re-arm the one-shot security warnings. @internal */
// aio-ok(dead-wiring): a test seam — only tests/ reach it, the product never does
export function _resetSecurityWarnings(): void {
  _proxyCollapseWarned = false;
  _proxyUnbackedWarned = false;
  _tokenInUrlWarned = false;
}

/** The framework's own diagnostic routes. Public on a public app (that is what
 *  a dev panel and a `curl /__aio/health` are for), but NEVER anonymous on an
 *  app that has accounts: they describe the app rather than serve it. Listed
 *  once so the anonymous fall-through and any future gate read the same set. */
const _ANON_DENIED_DIAGNOSTICS = [
  "/__aio/health",
  "/__aio/metrics",
  "/__aio/vitals",
  "/__aio/error",
] as const;

/** Is this peer address the loopback interface, in any spelling the kernel can
 *  hand us?
 *
 *  Every form here is one a REMOTE host cannot present: a packet arriving on a
 *  real interface with a loopback source is a martian and is dropped, so
 *  "loopback source" means "same machine" and accepting more spellings of it
 *  loosens nothing.
 *
 *  The spelling that mattered: on a dual-stack listener (`--host=::`) an IPv4
 *  loopback client arrives as `::ffff:127.0.0.1`, the IPv4-mapped form.
 *  Matching only `127.0.0.1` refused it, so `am` could not drive an app bound
 *  to `::` from the machine it was running on — a control plane that is
 *  same-machine-only, refusing the same machine.
 *
 *  All of `127.0.0.0/8` is loopback, not just `.1` (a per-service alias on
 *  `127.0.0.2` is an ordinary Linux setup). Deliberately NOT merged with
 *  `_hostIsExposed`'s loopback test: that one answers "is this BIND address
 *  private", a different question about a value an operator typed, where a
 *  mapped address cannot occur. */
export function _isLoopbackAddr(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "::1" || h === "localhost") return true;
  // IPv4-mapped IPv6 (`::ffff:127.0.0.1`), and the deprecated `::127.0.0.1`.
  const mapped = /^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h);
  const v4 = mapped ? mapped[1]! : h;
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(v4)) return false;
  const parts = v4.split(".").map(Number);
  return parts.every((n) => n <= 255) && parts[0] === 127;
}

/** `req.url`, or null when it does not parse. The runtime synthesises the URL
 *  from the client's Host header, so this is the client's input, not ours —
 *  and `new URL` throwing on it was a 500 on every listener. One reader. */
export function parseRequestUrl(req: Request): URL | null {
  try {
    return new URL(req.url);
  } catch {
    return null;
  }
}

/** True when a handler's throw is the CLIENT leaving mid-request — the body
 *  stream ended before the declared bytes arrived, or the socket reset. Deno
 *  surfaces these as body-read errors inside `req.json()`/`req.text()`, i.e.
 *  inside app code, which is why the route used to take the blame. Kept
 *  narrow: a real handler bug must still be an error. Pure; exported for
 *  tests. */
export function isClientAbort(e: unknown): boolean {
  if (e instanceof Deno.errors.BadResource) return true;
  if (e instanceof Deno.errors.ConnectionReset) return true;
  if (e instanceof Deno.errors.UnexpectedEof) return true;
  if (e instanceof Deno.errors.BrokenPipe) return true;
  const msg = e instanceof Error ? e.message : String(e);
  return isPeerGone(msg) ||
    /error reading a body from connection|body stream|request body was aborted|unexpected end of file|incomplete body/i
      .test(msg);
}

/** The 400 for a request whose Host header does not form a URL. */
function malformedHost(req: Request): Response {
  return new Response(
    `Bad Request — the Host header "${
      req.headers.get("host") ?? ""
    }" does not form a valid URL`,
    { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } },
  );
}
/** True when a request originates from the SAME MACHINE — loopback TCP or a
 *  Unix socket. The trojan control plane uses this to stay off the network
 *  entirely: it is never reachable remotely, even under `--expose`. Unknown or
 *  absent origin fails CLOSED (treated as non-local).
 *
 *  Pass the REQUEST as well wherever one exists. A loopback peer is only the
 *  last hop: behind a reverse proxy on the same host — the nginx/Caddy setup
 *  `docs/auth/auth.md` prescribes, with `trustProxyHeader` — EVERY internet
 *  client arrives from 127.0.0.1. Measured with `trustProxyHeader` set and a
 *  forwarded remote address: `GET /__aio/snapshot` returned raw state
 *  (`visible.exclude`d secrets included) and `POST /__aio/snapshot?force=1`
 *  overwrote it. A request carrying a forwarding header (the configured one,
 *  or any header a proxy uses to say "the real client is someone else") was
 *  relayed, so it is not a same-machine request, whatever the socket says.
 *  Failing closed costs nothing: a local tool does not send those headers,
 *  and a client that adds one only makes itself remote. */
export function _isLocalRequest(
  addr: Deno.Addr | undefined,
  req?: Request,
  trustProxyHeader?: string,
): boolean {
  if (!addr) return false;
  if (req && _isForwarded(req, trustProxyHeader)) return false;
  if (addr.transport === "unix") return true; // same-machine by construction
  if ("hostname" in addr) return _isLoopbackAddr(addr.hostname);
  return false;
}

/** Did a proxy relay this request? See `_isLocalRequest`. */
function _isForwarded(req: Request, trustProxyHeader?: string): boolean {
  if (trustProxyHeader && req.headers.has(trustProxyHeader)) return true;
  return _FORWARD_HEADERS.some((h) => req.headers.has(h));
}

/** The peer a control request over the Unix socket presents. Named once so the
 *  claim "a `ctl` frame is a same-machine request" is a value the gate reads,
 *  not a boolean some caller passed in. */
const UDS_PEER: Deno.Addr = { transport: "unix", path: "" };

/** Starts HTTP + WS server, returns broadcast handle for state pushes and shutdown */
/** The shared-key cookie's name, scoped to the app.
 *
 *  Cookies ignore the PORT, so two aio apps on one host share a cookie jar: a
 *  single `aio_key` would have them overwriting each other's credential all day
 *  (and each 401-ing on the other's). The appId keeps them apart. */
export function keyCookieNameFor(appId: string | undefined): string {
  // THE transform — the same one that produced the appId this is named for.
  // A cookie whose slug rule differs from the lock's is how two apps end up
  // sharing a credential while believing they are separate.
  const slug = slugify(appId ?? "app", "app");
  return `aio_key_${slug}`;
}

/** The `Set-Cookie` value handing a browser the shared key for its follow-up
 *  requests.
 *
 *  HttpOnly: script cannot read it — strictly better than the `?token=` URL it
 *  replaces, which leaks into history, referrers and proxy logs (the server
 *  already warns about that). SameSite=Strict: never sent cross-site, so the
 *  ambient authority a cookie creates cannot be driven from another origin.
 *  Secure whenever the page itself is https, taken from the request rather than
 *  from config so it is right per request. Session-scoped (no Max-Age): the
 *  credential lasts as long as the window, and a shared key is not something to
 *  persist on disk for a user who closed the app. */
export function keyCookieHeader(
  url: URL,
  token: string,
  /** The server's OWN cookie name. Defaults to the module-level appId, which
   *  is whichever server was created LAST — see `createServer`'s call. */
  name: string = keyCookieNameFor(_cookieAppId),
): string {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${name}=${
    encodeURIComponent(token)
  }; Path=/; HttpOnly; SameSite=Strict${secure}`;
}

/** The `boot` frame's id. One rule, dev and prod: a page reloads when the
 *  code it holds may be stale.
 *
 *  • A BUILT app (prod, serving `dist/`) knows its code exactly: the id is the
 *    served bundle's hash plus the build stamp's `builtAt` (which also covers
 *    what the bundle does not carry, e.g. a CSS-only rebuild). A restart of
 *    the same build — crash-restart, `am restart` — keeps every open tab and
 *    its unsaved input; a new build reloads them. One file read, no walk: a
 *    binary started from any cwd pays ~0 ms.
 *  • A SOURCE run (dev) cannot know cheaply: the page's code spans files
 *    outside the app dir (shared cells, a linked framework, the import map
 *    in deno.json). So it is conservative — a fresh id per boot, and every
 *    restart reloads. Dev reloads MORE than prod, never less: not a
 *    behavioural divergence, the same rule with less knowledge. */
function _bootId(distDir: string | null, prod: boolean): string {
  if (prod && distDir) {
    try {
      const bundle = Deno.readFileSync(join(distDir, BUNDLE_JS));
      const located = appDenoJsonLocated();
      const builtAt = located ? readBuildStamp(located.dir)?.builtAt : "";
      return etagOf(
        new TextEncoder().encode(
          `${VERSION}\0${builtAt ?? ""}\0${etagOf(bundle)}`,
        ),
      ).slice(1, -1);
    } catch (e) {
      // No bundle = no pages (a cli / server-only app): nothing to reload,
      // nothing to say. Only a bundle that exists and cannot be read is.
      if (e instanceof Deno.errors.NotFound) {
        return crypto.randomUUID().slice(0, 8);
      }
      log.warn(
        `boot id: the served bundle could not be read (${
          e instanceof Error ? e.message : String(e)
        }) — every restart will reload open pages`,
      );
    }
  }
  return crypto.randomUUID().slice(0, 8);
}

/** The appId the cookie name is derived from, set once per server. */
let _cookieAppId: string | undefined;

export function createServer(config: ServerConfig): ServerHandle {
  const { port, title, getUIState, dispatch, debug, prod = false, distDir } =
    config;
  _cookieAppId = config.appId;
  /** The port the TCP listener ACTUALLY bound. Equal to `config.port` whenever
   *  one was named; it differs only for `port: 0`, the documented "pick a free
   *  port" setting, whose resolved value nothing used to learn. Undefined when
   *  this app binds no TCP port at all (a unix socket / named pipe). */
  let boundPort: number | undefined;
  /** What to TELL a client about the port — the bound one, once known. Every
   *  number that leaves this process (pairing reply, trojan `config`/`profile`)
   *  goes through here, so a `port: 0` app never advertises port 0. */
  const livePort = (): number => boundPort ?? port;
  const keyCookieName = keyCookieNameFor(config.appId);
  /** The DNS names in the certificate this listener SERVES, parsed once — the
   *  Host gate admits them (an attacker's rebinding name cannot be in our
   *  cert). Only when TLS is actually on: the same `cert && key` test as the
   *  `Deno.serve` call below. */
  const servedCertNames = config.cert && config.key
    ? certHostNames(config.cert)
    : [];
  /** This app's session cookie — per app for the same reason the key cookie
   *  is (see `sessionCookieNameFor`). */
  const sessionCookieName = sessionCookieNameFor(config.appId);
  const authFlows = config.authFlows
    ? {
      ...config.authFlows,
      cookieName: sessionCookieName,
      // The POST flows' Origin check reads the same list the server-wide gate
      // does — see `sameOrigin` in auth-flows.ts.
      allowedOrigins: config.allowedOrigins,
      // …and the proxy it trusts, whose X-Forwarded-Proto tells the flows the
      // browser is on https — see `servedOverHttps` in auth-flows.ts.
      trustProxyHeader: config.trustProxyHeader,
    }
    : undefined;

  // Diagnostic bus — dev-only event system for surfacing silent failures.
  //
  // Mode only: the subscribers registered earlier in boot (the bridge to the
  // structured logger, the feedback collector) must survive this. See
  // `initDiagnosticBus`.
  initDiagnosticBus(!prod, { keepListeners: true });
  // The log DIRECTORY is not a dev feature — the UDS transport writes client
  // log frames whether or not this is prod (uds.ts), and with this call gated
  // behind `!prod` the module kept its default `".aio/log"`: a CWD-RELATIVE
  // path, in prod, that nothing wipes and that `am log --client` does not read
  // (it reads `~/.<appId>/logs/client.log`). An Electron app's renderer logs
  // went to a fourth place depending on where it was launched from. Setting a
  // path costs nothing; only the dev-only diagnostic BUS stays gated.
  initClientLog(getLogDir());
  // Wired in prod too: there `diagEmit` forwards only errors, and only to the
  // listeners that asked (feedback auto-capture) — see `diagEmit`.
  setDiagEmit(diagEmit);

  // Unified user resolver — one code path for both static map and dynamic hook (AIO-171)
  // AUTH-1: session tokens resolve FIRST (cheap indexed lookup, revocable),
  // then fall through to users/resolveUser. Sessions alone activate per-user
  // auth mode — an app with only `sessions: true` is a per-user app.
  const _baseResolver = _buildUserResolver(config);
  // Dev AND prod: a weak static token is a config smell wherever it runs, and
  // the failure budget cannot save it (a valid token is served over budget).
  const _weak = config.users && !config.resolveUser
    ? weakStaticTokenUsers(config.users)
    : [];
  if (_weak.length > 0) {
    log.warn(
      "auth",
      `security: weak static \`users:\` token for ${
        _weak.map((id) => JSON.stringify(id)).join(", ")
      } — under ${WEAK_TOKEN_MIN_CHARS} chars or ~${WEAK_TOKEN_MIN_BITS} ` +
        "bits, it is guessable at network speed (the failure budget slows a " +
        "guesser, a valid token is still served). Generate one with " +
        "`openssl rand -base64 24` or `crypto.randomUUID()`, and load it from " +
        "the environment.",
    );
  }
  // A static map is known at boot, so its malformed entries are said HERE —
  // not on the first login, where dev refuses that token as "names nobody".
  // By position, never by token: this is a log line.
  if (config.users && !config.resolveUser) {
    Object.values(config.users).forEach((u, i) => {
      const bad = _userShapeFault(u);
      if (!bad) return;
      log.warn(
        "auth",
        `users: entry #${i + 1} is ${bad.fault} — expected { id: "<non-empty ` +
          `string or finite number>", role: "<string>" }.` +
          (bad.identity
            ? ` Its token names nobody: a dev boot refuses every login with ` +
              `it, a production build admits it with no identity.`
            : ""),
      );
    });
  }
  // The local control plane: mint an owner-only, per-boot credential so `am`
  // and amui can reach /__aio/trojan/* on an auth-enabled app. Without it the
  // trojan's (correct) admin gate locks the developer out of inspecting their
  // own running app, which is the pressure that makes people turn auth off in
  // dev. In prod it authorizes the stop alone (`am stop` — on Windows a
  // signal is a hard kill). No-op for an app with no appId.
  armLocalControl(config);
  const _sessionResolver = config.sessionResolver;
  /** One login-CSRF warning per app (see the `/ws` `viaLink` branch). */
  let _linkSessionWarned = false;
  // A LOGIN SESSION does not authenticate an HTTP request from the URL.
  //
  // `?token=` is a deliberate fallback for header-less contexts, and those
  // mostly carry the app KEY — a value meant to be pasted into a share link.
  // A session token is not: it is long-lived, per-user, and the login flow
  // delivers it as an HttpOnly cookie or a Bearer header (`handleAuthFlow`'s
  // own reader ignores the query string entirely). In a URL it lands in
  // browser history, proxy logs and the `Referer` of every outbound link,
  // with nothing preventing it.
  //
  // The ONE place it stays allowed is the `/ws` handshake: a browser
  // `new WebSocket(...)` cannot set headers, so for any client without the
  // cookie the query string is the only channel there. `/ws` URLs are not
  // navigations, so they carry no Referer. Static `users` / `resolveUser`
  // tokens are unaffected everywhere, and the loud ?token= warning still
  // fires (see `_warnTokenInUrl`).
  /** `resolvePeer`, shape-checked like `resolveUser` (absent: no path 0). */
  const _peerResolver = config.resolvePeer
    ? _shapeChecked("resolvePeer", config.resolvePeer)
    : undefined;
  const _userResolver = _sessionResolver
    ? async (tok: string, urlBlocked = false) =>
      (urlBlocked ? null : _sessionResolver(tok)) ??
        (_baseResolver ? await _baseResolver(tok) : null)
    : _baseResolver;

  /** This server authenticates INDIVIDUALS (sessions, users:, resolveUser,
   *  login flows) — the mode where a collapsed abuse bucket hurts users. */
  const _perUserAuth = !!_userResolver || !!config.authFlows;

  /** `GET /__aio/view` (VIEW_PATH) — called ONLY after this request's
   *  credential passed its gate, with the identity it resolved to. The answer
   *  is the view a WebSocket with that credential gets, by the same function
   *  (`getUIState(user)`), so it can never hold more than that socket does.
   *  Refused beyond the credential exactly where the socket would be: a
   *  foreign Origin (the WS upgrade's own decider). And one place stricter:
   *  an exposed app with NO credential at all (`key: false`) answers the
   *  machine it runs on only — a network scanner gets nothing new. */
  const viewAnswer = (
    req: Request,
    user: AioUser | undefined,
    local: boolean,
  ): Response => {
    const badMethod = aioMethodDenial(VIEW_PATH, req.method, prod);
    if (badMethod) return badMethod;
    const origin = req.headers.get("origin");
    const verdict = origin
      ? originVerdict(origin, {
        hostHeader: requestHost(req),
        secure: !!config.cert,
        allowedOrigins: config.allowedOrigins,
      })
      : null;
    if (verdict) {
      return new Response(
        `Forbidden — ${verdict.reason}. ${VIEW_PATH} answers what a ` +
          `WebSocket with this credential receives, and a WebSocket from ` +
          `that origin is refused the same way — add it to allowedOrigins ` +
          `if it is meant to read this app.`,
        { status: verdict.status },
      );
    }
    if (!local && !config.token && !_perUserAuth) {
      return new Response(
        `Forbidden — ${VIEW_PATH} on an exposed app with no credential ` +
          `(key: false) answers this machine only. Give the app a key ` +
          `(key: true) and present it as \`Authorization: Bearer <key>\`, ` +
          `or run the probe on the app's own machine.`,
        { status: 403 },
      );
    }
    let view: unknown;
    try {
      view = getUIState(user);
    } catch (e) {
      log.error(
        "http",
        `${VIEW_PATH}: the client view could not be built — ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
      // Fixed text: the exception may quote app data, and the caller may be
      // remote. The detail is in the log line above.
      return Response.json(
        { error: "the view could not be built — see the app log" },
        { status: 500 },
      );
    }
    return Response.json(view ?? null, {
      headers: { "Cache-Control": "no-store" },
    });
  };

  // Boot-time half of the bucket-collapse warning (the runtime half fires on
  // the first request that actually carries a forwarding header). An exposed
  // per-user app is the deployment the docs prescribe a reverse proxy for, so
  // "exposed + per-user auth + no trustProxyHeader" is worth saying out loud
  // even before the first client arrives.
  if (_perUserAuth && config.expose && !config.trustProxyHeader) {
    log.warn(
      "[aio] security: --expose with per-user auth and no trustProxyHeader. " +
        "Direct-to-internet is fine (the TCP peer IS the client), but behind " +
        "a reverse proxy every client shares ONE abuse bucket and one " +
        "attacker throttles everybody. Behind a proxy set trustProxyHeader: " +
        '"x-forwarded-for" (and have the proxy OVERWRITE that header).',
    );
  }

  // `auth: { totp: false }` turns ENROLLMENT off. It no longer turns
  // VERIFICATION off (that was a silent factor drop — see the login route),
  // so an app restarted with the flag on an auth.db that already has enrolled
  // accounts still challenges them. That is the safe behavior AND the
  // surprising one, so it is stated at boot rather than discovered.
  if (config.authFlows?.totp === false) {
    const enrolled = config.authFlows.users.list().filter((u) => u.totpEnabled);
    if (enrolled.length > 0) {
      log.warn(
        `[aio] auth: totp: false disables ENROLLMENT only — ${enrolled.length} ` +
          `account(s) already enrolled (${
            enrolled.slice(0, 5).map((u) => u.id).join(", ")
          }) still require their second factor to log in. Clear one with ` +
          `\`am auth totp <id> off\` if a user has lost their device.`,
      );
    }
  }

  // A shared app KEY and the login FLOWS cannot both gate this server, and a
  // gate that silently gates nothing is the worst of the three outcomes.
  //
  // What the code did: `key: true` + `auth: true` + `--expose` resolved a key,
  // printed `share: https://…?token=<key>` and handed it out from
  // `/__aio/pair` — while the per-user path below always returns, so the
  // shared-key gate was unreachable. An anonymous LAN client got the shell and
  // every file under `baseDir` (in dev: the app's TypeScript sources).
  //
  // And the two cannot be reconciled by simply checking both: the login flows
  // REQUIRE a public shell (a browser must load the UI to render SignIn before
  // it has a session), while a key that is only presentable as `?token=` never
  // reaches a subresource — a browser does not copy the query string onto
  // `/App.tsx` or `/bundle.js`. Whichever gate wins, one of the two promises
  // is broken. So refuse at boot, where it is cheap and legible, instead of
  // shipping an app whose advertised key protects nothing.
  if (config.token && config.authFlows) {
    throw new Error(
      `[aio] config conflict: a shared app key (key:) and the login flows ` +
        `(auth:) cannot both guard this server. The login flows need a PUBLIC ` +
        `shell so a browser can render SignIn, and a key presented as ` +
        `?token= never reaches a subresource — so the key would gate nothing ` +
        `while the boot banner and /__aio/pair still advertised it. Pick one: ` +
        `drop \`key\` and let per-user login be the gate (recommended for ` +
        `--expose), or drop \`auth\` and share the key.`,
    );
  }

  // Custom routes: reserve the framework namespaces loudly at boot.
  for (const key of Object.keys(config.routes ?? {})) {
    // The handler, before the key. `Object.keys` visits a key whose value is
    // `undefined`, and that is the realistic mistake: a typo'd or missing
    // import resolves to `undefined`, the route is DECLARED, and nothing ever
    // says otherwise — `matchRoute` returns null for a falsy handler, so the
    // request falls through to the app shell and answers **200 text/html**.
    // An API client sees success and parses HTML as JSON, failing somewhere
    // far from the cause. A non-function value is the same class one step
    // louder: a 500 and a `handler is not a function` line, but only once
    // someone hits the path, and forever after. Both are knowable here.
    const handler = (config.routes ?? {})[key];
    if (typeof handler !== "function") {
      throw new Error(
        `[aio] custom route "${key}" has no handler — its value is ` +
          `${handler === undefined ? "undefined" : typeof handler}, not a ` +
          `function. A declared route with no handler is never served: the ` +
          `request falls through to the app shell and answers 200 text/html, ` +
          `so a caller sees success and parses the wrong thing. The usual ` +
          `cause is a typo'd or missing import — check the name you passed ` +
          `for "${key}".`,
      );
    }
    if (!key.startsWith("/") || isReservedRoutePath(key)) {
      throw new Error(
        `[aio] invalid custom route "${key}" — routes must start with "/" and ` +
          `cannot use the reserved /__aio or /ws namespaces`,
      );
    }
    // A `*` that is not the LAST segment is refused, because `matchRoute`
    // returns the moment it reaches one: `/files/*/x` matches `/files/foo` and
    // `/files/a/b/c` alike, and the `/x` it demands is never checked. The
    // docstring only ever advertised a trailing wildcard, but nothing enforced
    // it, so a pattern that silently over-matches was accepted and then
    // answered requests it was never meant to. Loud at boot beats wrong at
    // runtime.
    // aio-ok: path-split — an import-map key, not a path
    const star = key.split("/").indexOf("*");
    // aio-ok: path-split — an import-map key
    if (star !== -1 && star !== key.split("/").length - 1) {
      throw new Error(
        `[aio] invalid custom route "${key}" — "*" must be the LAST segment. ` +
          `A wildcard captures everything after it, so anything written after ` +
          `the "*" can never be matched: this pattern would answer requests it ` +
          `does not describe. Use "${
            // aio-ok: path-split — a route pattern
            key.split("/").slice(0, star + 1).join(
              "/",
            )}" and branch inside the handler.`,
      );
    }
    // A `?` or `#` in a key can never match: the matcher compares
    // `url.pathname`, which never carries the query or the fragment, so
    // `"/api/x?y"` is declared, accepted, and every request for it falls
    // through to the app shell — 200 text/html, read as success. Warn, not
    // throw: 1.0.11 booted with such a key, and the surface is frozen.
    if (key.includes("?") || key.includes("#")) {
      log.warn(
        "http",
        `custom route "${key}" contains "?" or "#" and can never match — ` +
          `routes match the request PATH only, so every request for it falls ` +
          `through to the app shell (200 text/html). Declare "${
            key.split(/[?#]/)[0]
          }" and read the query in the handler: ` +
          `new URL(req.url).searchParams.`,
      );
    }
    // A trailing wildcard/param pattern can't be refused (an SPA catch-all is
    // exactly what `"/*"` is for) — but it does NOT get the reserved namespace, and
    // silently not-serving a route the app declared is the failure mode this
    // whole check exists to prevent. Say so once, at boot, naming the pattern.
    if (
      (key.includes(":") || key.includes("*")) &&
      (matchRoute(key, "/__aio/health") !== null ||
        matchRoute(key, "/ws") !== null)
    ) {
      log.warn(
        "http",
        `custom route "${key}" matches the framework's reserved paths ` +
          `(/__aio/*, /ws) — those keep being served by aio (health, metrics, ` +
          `vitals, snapshot, and the dev module routes the page imports). ` +
          `Your handler sees every OTHER path it matches.`,
      );
    }
  }

  const absBaseDir = resolve(config.baseDir);
  // THE app-dir ladder for every asset this server serves, most authoritative
  // first. `baseDir` alone was the whole answer, which is why a compiled
  // binary served every non-bundle asset out of `<cwd>/src` — a directory that
  // exists on no user's machine. The ORDER is decided once, upstream
  // (`baseDirCandidates`); this only resolves it. Deduped, because a caller
  // that repeats the primary must not make the server stat it twice per file.
  const absBaseDirs = [
    absBaseDir,
    ...(config.baseDirFallbacks ?? []).map((d) => resolve(d)),
  ].filter((d, i, a) => a.indexOf(d) === i);

  // The app's deno.json imports feed the browser import map (see
  // readAppDenoImports — the startup linter reads the same thing, through the
  // same function, so the two can never disagree about what resolves).
  const denoImports = readAppDenoImports(absBaseDir) ?? {};
  const importMapObj = buildBrowserImportMap(denoImports, {
    // prod serves bundles and the vendor route is dev-only — never point a
    // prod import map at it.
    vendorImmer: !prod && hasVendorImmer(appLocalImmer(absBaseDir)),
  });
  const IMPORT_MAP = JSON.stringify({ imports: importMapObj });
  // What the client graph is judged against: the served map plus the app's
  // local aliases, which the dev server rewrites to their file's url.
  const graphMapObj = graphImportMap(absBaseDir, importMapObj);

  const absDistDir = distDir ? resolve(distDir) : null;
  const hasCSS = absBaseDirs.some((d) => appHasStylesheet(d, absDistDir));
  if (hasCSS) debug("style.css detected — injecting <link>");
  else {
    // A stylesheet that exists and is never served is the quietest failure in
    // this whole area: `style.css` is resolved from the APP DIR (the entry's
    // directory), so one written next to a `ui.entry` in a subdirectory is
    // simply not there as far as dev and the build are concerned — and with
    // `ui.theme: "auto"` the framework then styles an app that visibly styles
    // itself. The stray `src/style.css` case has been loud at build time for
    // releases; this is the same mistake one directory further in.
    const entry = config.uiEntry ?? UI_ENTRY;
    const entryDir = dirname(entry);
    const uiDir = entryDir === "." ? null : join(absBaseDir, entryDir);
    if (uiDir && appHasStylesheet(uiDir)) {
      log.warn(
        `style: ${join(uiDir, APP_STYLE)} exists but is NOT served — ` +
          `${APP_STYLE} is read from the app dir (${absBaseDir}), the same ` +
          `place the build copies it from. Move it there, or point ` +
          `baseDir at ${uiDir}.`,
      );
    }
  }

  // Explicit in BOTH modes so prod caching isn't left to proxy heuristics — an
  // empty header lets an intermediary serve a stale asset after redeploy, a bug
  // that reproduces only in prod. Dev never caches (instant edits); prod may
  // cache but MUST revalidate, so a redeploy is always picked up.
  const noCache = prod
    ? { "Cache-Control": "no-cache" } as Record<string, string>
    : { "Cache-Control": "no-store" } as Record<string, string>;
  // The `boot` frame's id — a page reloads when it changes (see `_bootId`).
  const bootId = _bootId(absDistDir, prod);
  const syncIntervalMs = config.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS;

  // ── Dev startup checks ──
  const uiEntry = config.uiEntry ?? UI_ENTRY;
  if (!prod) {
    debug(
      `ui: serving ${uiEntry}${
        config.uiEntry ? "" : " (default convention — set ui.entry to override)"
      }`,
    );
    // `ui.entry` (runtime) and `build.ui` (deno.json) name the same component
    // to two different readers — the dev server and the bundler. Only the dev
    // server can see both, so it says so HERE, at boot, instead of letting the
    // compiled app render a different component than dev did. (The prod server
    // refuses that bundle outright; this is the same fact, caught days
    // earlier. Observe-only, so dev and prod still behave identically.)
    const declaredUi = (appDenoJson()?.build as { ui?: string } | undefined)
      ?.ui ?? UI_ENTRY;
    if (declaredUi !== uiEntry) {
      log.warn(
        `ui.entry is ${uiEntry} but deno.json build.ui is ${declaredUi} — dev ` +
          `serves ${uiEntry} and a build would bundle ${declaredUi}. Set ` +
          `"build": { "ui": "${uiEntry}" } in deno.json so the compiled app ` +
          `renders what you see here (the prod server refuses the mismatch).`,
      );
    }
  }
  /** Dev: when this server started and when each hot reload went out (the
   *  last `RELOAD_LOG_MAX` of them; `count` is all of them). `/__aio/error`
   *  hands it to `am errors`, which tags each error with the reload it
   *  happened under. */
  const reloadLog: ReloadLog = { bootAt: Date.now(), count: 0, at: [] };
  const graphValidation = !prod
    ? startGraphValidation(
      absBaseDir,
      graphMapObj,
      debug,
      uiEntry,
      config.shell,
    )
    : null;
  if (!prod) scanServerOnlyImports(absBaseDir, debug);

  // ── WS Manager — handles upgrades, per-client state, message routing ──
  const wsMgr = createWsManager({
    dispatch,
    getUIState,
    // Late-bound: the broadcaster is made below, before any socket opens.
    iconReplay: () => broadcaster.iconReplay(),
    debug,
    prod,
    appVersion: config.appVersion,
    maxConnections: config.maxConnections,
    wsLimits: config.wsLimits,
    expose: config.expose,
    allowedOrigins: config.allowedOrigins,
    strictOrigin: config.strictOrigin,
    // The scheme half of the Origin check — see `secure` in WsDeps.
    secure: !!config.cert,
    // Revocation must reach sockets that are ALREADY open — the store is the
    // only thing that knows a session died (see `_revalidate` in server-ws).
    revalidateSession: _sessionResolver
      ? (tok: string) => {
        // The WHOLE record, as the handshake adopted it: rebuilt as
        // `{ id, role }`, every hook after the socket's first frame saw a
        // different shape than `onConnect` did (`expiresAt` gone).
        return _sessionResolver(tok);
      }
      : undefined,
    // Not only sessions die: an API key is deleted, a JWT expires. The same
    // resolver the handshake used, re-asked by the sweep.
    revalidateToken: _baseResolver ?? undefined,
    clientCounter: config.clientCounter ?? { value: 0 },
    bootId,
    vitalsSystem: config.vitalsSystem,
    costMeter: config.costMeter,
    onConnect: config.onConnect,
    onDisconnect: config.onDisconnect,
    onTTCommand: config.onTTCommand,
    // A `tt-cmd` frame rewinds/freezes state for every client — the same power
    // /__aio/snapshot has, so in per-user mode it takes the same admin bar.
    perUserAuth: _perUserAuth,
    getTTBroadcast: config.getTTBroadcast,
    syncHandler: config.syncHandler,
    // The same values the page shell embeds — the shell covers first paint,
    // this frame covers shells the build templated before compose time.
    clientConfig: {
      // The app's identity. `localStorage` is per ORIGIN, so the browser's
      // offline sync queue needs it to scope its key: without it two aio apps
      // on one host:port shared pending CRDT ops for any same-named cell, and
      // app B's first catch-up flushed app A's unsent mutations into B's
      // server. The client half of that fix reads this field.
      ...(config.appId ? { appId: config.appId } : {}),
      ...(config.renderBudget ? { renderBudget: config.renderBudget } : {}),
      ...(config.wire ? { wire: config.wire } : {}),
      ...(config.syncCells && config.syncCells.length
        ? { syncCells: config.syncCells }
        : {}),
      ...(config.callTimeouts ? { callTimeouts: config.callTimeouts } : {}),
      ...(config.bootedCells && config.bootedCells.length
        ? { bootedCells: config.bootedCells }
        : {}),
    },
  });

  // ── Broadcaster — throttled state pushes to all WS clients ──
  const broadcaster = createBroadcaster({
    connections: wsMgr.connections,
    payloadStats: wsMgr.payloadStats,
    getUIState,
    debug,
    syncIntervalMs,
    fullStateThreshold: config.fullStateThreshold,
    vitalsSystem: config.vitalsSystem,
    costMeter: config.costMeter,
    getTTBroadcast: config.getTTBroadcast,
    udsBroadcastRef: config.udsBroadcastRef,
    udsClientCount: config.udsClientCount,
    iconReplay: config.iconReplay,
  });

  // Forward diagnostic bus events to all connected dev clients via WS.
  //
  // THIS app's events only (plus unscoped ones, emitted outside any app). The
  // bus is one per process; with two apps in it, app B's reduce error — its
  // thrown message verbatim — reached app A's dev overlay and A's client logs.
  // Same filter as feedback auto-capture (feedback-boot.ts). `createServer`
  // runs inside the app's boot, so the scope now is the app's.
  //
  // Unsubscribed at shutdown: the bus outlives any one server, and a closed
  // server's relay stayed on it for the life of the process.
  const _ownDiagScope = _diagScopeNow();
  let _unsubDiag: (() => void) | undefined;
  if (!prod) {
    _unsubDiag = diagSubscribe((ev) => {
      const from = _diagEventScope(ev);
      if (from !== undefined && from !== _ownDiagScope) return;
      // A diag event is the SERVER's view of the app — a reduce error carries
      // the thrown message, which is whatever the method put in it (a card
      // number, another user's note). With per-user auth it went to every
      // socket, so bob's dev overlay showed alice's failures verbatim. There
      // it is operator telemetry, so it reaches admins only — the same bar as
      // raw state. Without per-user auth there is no user boundary to cross.
      //
      // A peer holding more than the high-water mark of unread bytes is
      // SKIPPED for this frame — the check every other broadcast loop makes
      // (write-backlog.ts). The per-user loop made none, so a dev overlay that
      // stopped reading had every diagnostic held for it on the server's heap;
      // the shared path went through `broadcastRaw`, which CLOSES such a peer,
      // because a sync op cannot be skipped without a gap. A diag frame can:
      // it is observe-only, nothing is derived from the sequence, so one loop
      // with one rule — skip, never close — serves both modes. The count goes
      // to the debug channel, never back onto the bus (that would re-enter
      // this subscriber).
      const frame = enc("diag", ev);
      let backlogged = 0;
      for (const [ws, meta] of wsMgr.connections) {
        if (_perUserAuth) {
          if (!rawStateControlAllowed(meta.user)) continue;
        }
        if (ws.readyState !== WebSocket.OPEN) continue;
        if (ws.bufferedAmount > WS_BUFFER_HIGH_WATER) {
          backlogged++;
          continue;
        }
        try {
          ws.send(frame);
        } catch {
          /* aio-ok: a socket mid-close — the same skip broadcastRaw makes */
        }
      }
      if (backlogged > 0) {
        debug(
          `diag: ${ev.type} skipped for ${backlogged} socket(s) not draining ` +
            `(> ${WS_BUFFER_HIGH_WATER} bytes unread)`,
        );
      }
      if (ev.severity === "error" || ev.severity === "warning") {
        for (const meta of wsMgr.connections.values()) {
          writeClientLog(meta.index, {
            level: ev.severity === "error" ? "error" : "warn",
            msg: ev.message,
            ts: Date.now(),
            source: "diag",
          });
        }
      }
    });
  }

  // ── Static handler — HTTP routes, transpilation, trojan API ──
  const runAssets = _runMounts("assets", config.assets);
  const _served = _servedAssets(runAssets, absBaseDir);
  const staticHandler = createStaticHandler({
    prod,
    debug,
    title,
    absBaseDir,
    absBaseDirs,
    // DEV ONLY: prod serves the bundle, which already followed these imports
    // at build time. Gating it here means a production server cannot be made
    // to read outside its own root by a config key at all.
    serveDirs: prod ? undefined : _runMounts("serveDirs", config.serveDirs),
    // …and `assets` in BOTH. That is the entire difference between the two:
    // `serveDirs` exists so the DEV server can resolve a module that lives
    // outside baseDir (prod bundles follow the import themselves), while
    // `assets` is for DATA a running app serves — a model, a font, a sample
    // pack — which prod needs exactly as much as dev does.
    // deno.json's mounts are served too (`_servedAssets`): the build reads
    // that declaration, so the server must.
    assets: _served,
    assetsFill: _mountsDenoJsonOnly(runAssets, _served),
    // …and a compiled binary falls back, per file, to the copy it EMBEDDED —
    // see assetDirCandidates.
    assetFallbacks: _assetFallbacks(runAssets),
    // The shell's own CSP, when the app turned a nonce on. `securityHeaders`
    // computes the server-wide one from the same inputs; this is the same
    // function with a nonce threaded through, so the two cannot drift.
    ...(config.security?.cspNonce
      ? {
        cspForShell: {
          nonce: cspNonce,
          policy: (n: string) =>
            contentSecurityPolicy(
              config.security,
              frameAncestors(config.allowedOrigins),
              n,
            ),
        },
      }
      : {}),
    // A declared workspace share (deno.json "share"): dev only, like serveDirs.
    share: prod ? undefined : _shareRoots(absBaseDir),
    // A module served from outside the app root (a relative import that left
    // it) reloads the page on edit like any app-root file — the watcher is
    // told each one as it enters the served graph. Dev only (no watcher in
    // prod).
    onSrcServed: (file) => watcher?.watchServed(file),
    // …and every module the page actually loads, from any root: a served
    // `.js`/`.mjs`/`.jsx` edit reloads, and a `serveDirs`/`share` module is
    // watched where it lives. Build output the page never loads stays out.
    onModuleServed: (file) => watcher?.watchServed(file),
    absDistDir,
    // Dev asks again per shell: a `style.css` created (or deleted) while dev
    // runs — by hand or by `am theme adopt` — must be linked, and `"auto"` must
    // step aside, on the next reload, as the docs promise. Prod keeps the boot
    // answer: its files do not change under it.
    get hasCSS() {
      return prod
        ? hasCSS
        : absBaseDirs.some((d) => appHasStylesheet(d, absDistDir));
    },
    importMap: IMPORT_MAP,
    localAliases: devLocalAliases(absBaseDir, importMapObj),
    noCache,
    showStatus: config.showStatus,
    uiEntry: config.uiEntry,
    headless503: config.headless503,
    viewport: config.viewport,
    headExtra: config.headExtra,
    chrome: config.chrome,
    theme: config.theme,
    layout: config.layout,
    lang: config.lang,
    dir: config.dir,
    themeName: config.themeName,
    hue: config.hue,
    // Injected into the page's `window.__aioConfig` — see `clientConfig`
    // above. The shell carries it as well as the `cfg` frame because a page
    // can boot sync before the frame lands.
    appId: config.appId,
    appVersion: config.appVersion,
    width: config.width,
    height: config.height,
    renderBudget: config.renderBudget,
    wire: config.wire,
    syncCells: config.syncCells,
    callTimeouts: config.callTimeouts,
    getGraphResult: () => graphValidation?.getResult() ?? null,
    getReloads: () => reloadLog,
    getSnapshot: config.getSnapshot,
    loadSnapshot: config.loadSnapshot,
    blobs: config.blobs,
    blobsPrivate: _perUserAuth || !!config.token,
    getHealth: config.getHealth,
    vitalsSystem: config.vitalsSystem,
    getVitalsExtra: () => {
      const clientBP: Record<string, number> = {};
      for (const [, meta] of wsMgr.connections) {
        clientBP[meta.id] = meta.bpMultiplier;
      }
      return {
        payloadStats: wsMgr.payloadStats,
        clientBackpressure: clientBP,
        udsClients: config.udsClientCount?.() ?? 0,
        // The meter's, when there is one: it sees BOTH transports' sends and
        // is always on. The broadcaster's own totals are WS-only and counted
        // only with a vitals system — a desktop app (all clients on the
        // socket) or `vitals: false` scraped a confident 0 forever.
        broadcastTotals: config.costMeter?.lifetime() ??
          broadcaster.lifetimeBroadcast(),
        rawState: config.trojan
          ? config.trojan.getState() as Record<string, unknown>
          : undefined,
      };
    },
    trojan: config.trojan ? { getState: config.trojan.getState } : undefined,
    getTrojanDeps: () => _buildTrojanDeps(),
  });

  // ── File watcher — debounced live reload (dev only) ──
  let watcher: ReturnType<typeof createFileWatcher> | null = null;
  /** The boot run of the app's `build.css` step, awaited at shutdown. */
  let _cssBootRun: Promise<void> | null = null;
  /** Ends a `build.css` step still running at close — the boot's or a save's. */
  const _cssStop = new AbortController();
  if (!prod) {
    watcher = createFileWatcher({
      absBaseDir,
      uiEntry,
      importMapObj: graphMapObj,
      // `aio.run({ watch })` — false, or the paths to watch.
      watch: config.watch,
      debug,
      broadcastWs: (msg) => broadcaster.broadcastRaw(msg),
      onReload: (signal) => {
        noteReload(reloadLog, signal);
        config.onReload?.(signal);
      },
      onCellChange: config.onCellChange,
      savedBeforeWatch: config.savedBeforeWatch,
      onGraphResult: (result) => graphValidation?.setResult(result),
      prodGraph: graphValidation?.prodGraph,
      runCss: () => _runAppCssStep(absBaseDir, _cssStop.signal),
    });
    watcher.start();
  }

  // ── Build TrojanDeps lazily (uses wsMgr) ──
  function _buildTrojanDeps(): TrojanDeps {
    return {
      dispatch,
      dispatchAsServer: config.dispatchAsServer,
      getUIState,
      debug,
      prod,
      port: livePort(),
      title,
      appId: config.appId,
      token: config.token,
      certPem: config.cert,
      expose: config.expose,
      pairingPake: config.pairingPake,
      trojan: config.trojan!,
      authInfo: {
        mode: _userResolver
          ? (config.resolveUser ? "resolveUser" : "users")
          : config.token
          ? "token"
          : "public",
        expose: config.expose ?? false,
      },
      loadSnapshot: config.loadSnapshot,
      onTTCommand: config.onTTCommand,
      costMeter: config.costMeter,
      getWsClients: () =>
        [...wsMgr.connections.entries()].map(([ws, m]) => ({
          ws,
          meta: {
            index: m.index,
            id: m.id,
            clientType: m.clientType,
            mac: m.mac,
            peer: m.peer,
            user: m.user?.id,
            readyState: ws.readyState,
          },
        })),
      sendToWsClient: (idx, msg) => wsMgr.sendToWsClient(idx, msg),
      getRecentErrors: () => staticHandler.getRecentErrors(),
      lastPersistError: config.lastPersistError,
      getGraphStatus: () =>
        graphValidation
          ? {
            pending: graphValidation.getResult() === null &&
              !graphValidation.settled,
            result: graphValidation.getResult(),
          }
          : null,
      findUserById: config.users
        ? (id) => Object.values(config.users!).find((u) => u.id === id)
        : undefined,
      // Headless `am surface`: render the UI entry in-process
      // against live cell state — works with zero connected clients. Lazy:
      // happy-dom + the renderer load only when the route is hit.
      renderServerSurface: !prod
        ? async (full?: boolean) => {
          const { renderHeadlessSurface } = await import(
            "./server-surface.ts"
          );
          return renderHeadlessSurface(join(absBaseDir, uiEntry), full);
        }
        : undefined,
    };
  }

  // ── HTTP request handler (with auth gates) ──
  // THE response finisher — one decider for every header that belongs on
  // every response, and for the transfer encoding.
  //
  // It wraps `handleRequestInner` rather than living at its dozen return
  // points, because "every response" is the actual requirement: a route an app
  // added tomorrow gets the same treatment as `/app.js` did today, with no
  // chance of a path being forgotten. `encodeResponse` is deliberately
  // conservative — anything that is not a buffered, compressible 200 comes
  // back untouched (see its header comment for the full list).
  const _securityHeaders = securityHeaders(config.security, {
    allowedOrigins: config.allowedOrigins,
    secure: !!config.cert,
    operatorCert: config.operatorCert,
  });

  /** The security headers on a response — an explicit header from a route or
   *  the auth flows always wins. A response whose headers are IMMUTABLE
   *  (`Response.redirect()`, a proxied `fetch()` — the fetch spec's
   *  "immutable" guard) is copied first: setting on it threw, and the route's
   *  redirect became a 500. */
  const withSecurityHeaders = (resp: Response): Response => {
    let out = resp;
    for (const [k, v] of Object.entries(_securityHeaders)) {
      if (out.headers.has(k)) continue;
      try {
        out.headers.set(k, v);
      } catch {
        // aio-ok: immutable headers — the copy below carries them and ours.
        out = new Response(out.body, {
          status: out.status,
          statusText: out.statusText,
          headers: new Headers(out.headers),
        });
        out.headers.set(k, v);
      }
    }
    return out;
  }; // AS THIS APP. `Deno.serve` runs its handler outside the AsyncLocalStorage
  // context `createServer` was called in, so with two apps in one process a
  // route, a socket and everything they logged or reported belonged to no app
  // — and fell back to the last one booted. The boot's own context, captured
  // here, is put back around every request (and the sockets it upgrades).
  const _asThisApp = AsyncLocalStorage.snapshot();
  const handleRequest = (
    req: Request,
    info?: Deno.ServeHandlerInfo,
  ): Promise<Response> =>
    _asThisApp(async () => {
      try {
        const resp = await handleRequestInner(req, info);
        // A 101 is a protocol switch: its headers are the handshake, and
        // adding to them is at best ignored and at worst a failed upgrade.
        if (resp.status === 101) return resp;
        return await encodeResponse(req, withSecurityHeaders(resp), {
          compress: config.security?.compress,
        });
      } catch (e) {
        // Anything that escapes here reached `Deno.serve`'s default handler:
        // a bare `Error: …` on stderr naming no method, path or app, and in no
        // log file. The common case is a route whose STREAMED body errors
        // while the finisher reads it (a DB cursor that dies mid-response).
        log.error(
          "http",
          `${req.method} ${
            parseRequestUrl(req)?.pathname ?? "?"
          } failed before its response was sent — ${
            e instanceof Error ? (e.stack ?? e.message) : String(e)
          }`,
        );
        return withSecurityHeaders(
          new Response("Internal Server Error", { status: 500 }),
        );
      }
    });

  const handleRequestInner = async (
    req: Request,
    info?: Deno.ServeHandlerInfo,
  ): Promise<Response> => {
    // ── THE Host gate — DNS-rebinding defense, one decider ──
    // FIRST, ahead of every other rule, because it answers a question the
    // rules below all assume: "is this request even addressed to this app?".
    // A tab on evil.com whose DNS flips to 127.0.0.1 is same-origin with a
    // loopback app — its cookies ride along, the WS `isOwnHost` check passes
    // (Origin and Host both say evil.com), and in public mode there is no
    // credential to miss. From there `/__aio/trojan/state` is a raw,
    // unfiltered state read and `/dispatch`, `/sql`, `/snapshot`, `/shutdown`
    // are one POST each. HTTP, static, the trojan and the `/ws` upgrade all
    // funnel through this function, so the rule is written exactly once.
    const hostDenied = hostRefusal(req, info?.remoteAddr, {
      bindHost: config.host ?? (config.expose ? "0.0.0.0" : "127.0.0.1"),
      allowedOrigins: config.allowedOrigins,
      certNames: servedCertNames,
    });
    if (hostDenied) return hostDenied;
    // Only now is the URL parsed: `req.url` is built FROM the Host header, so
    // a malformed one (`Host: [::1`, a space, a bare colon) made `new URL`
    // throw — a 500, before the gate above had even looked at it.
    const url = parseRequestUrl(req);
    if (!url) return malformedHost(req);
    // ── THE Origin gate for state-changing HTTP — CSRF, one decider ──
    // Second, for the same reason the Host gate is first: every surface below
    // (app routes, auth flows, pairing, snapshot, the trojan) would otherwise
    // have to remember it. App routes did not: a form POST from any other
    // origin ran the handler, as the signed-in user when a cookie rode along.
    // Refused only where that grants something — a cookie, or authority by
    // network position (see `crossOriginRefusal`). The WS upgrade keeps its own
    // Origin check (server-ws.ts).
    const originDenied = crossOriginRefusal(req, info?.remoteAddr, {
      secure: !!config.cert,
      allowedOrigins: config.allowedOrigins,
      exposed: !!config.expose,
      authConfigured: !!config.token || _perUserAuth,
      peerLocal: _isLocalRequest(
        info?.remoteAddr,
        req,
        config.trustProxyHeader,
      ),
    });
    if (originDenied) return originDenied;
    const { pathname } = url;
    // F-4: derive a stable client key for cross-connection abuse tracking
    // (denylist, per-IP auth-fail budget, lockout bucketing).
    // TCP: remote hostname (IP). UDS: no key — in-process trust, skip denylist.
    // Behind a trusted reverse proxy the TCP peer is the proxy — every client
    // would collapse into ONE bucket (shared auth budget = trivial global
    // login DoS). When `trustProxyHeader` is set, take the client ip from the
    // RIGHTMOST hop of that header instead. Opt-in: honoring a client-settable
    // header without a proxy in front would let an attacker forge a fresh key
    // per request and evade the budget entirely.
    //
    // RIGHTMOST, never leftmost. `X-Forwarded-For` is APPENDED to by every hop
    // (that is the nginx/Caddy idiom the docs prescribe: `proxy_set_header
    // X-Forwarded-For $proxy_add_x_forwarded_for`), so element 0 is whatever
    // the CLIENT sent — pure attacker input. Reading it handed an attacker a
    // fresh abuse bucket per request: 30 bad tokens with a rotating first hop
    // never reached the 429 that ten from a fixed address do, which defeated
    // the per-IP auth budget, the 6-digit pairing-PIN budget (brute-forceable
    // inside its 3-minute TTL) and the WS denylist in one move. The LAST
    // element is the address the nearest trusted proxy actually observed, and
    // nothing downstream of that proxy can write it.
    const addr = info?.remoteAddr;
    const peerKey = addr && "hostname" in addr &&
        typeof addr.hostname === "string"
      ? addr.hostname
      : undefined;
    let clientKey = peerKey;
    if (config.trustProxyHeader && peerKey) {
      const fwd = req.headers.get(config.trustProxyHeader);
      const hops = fwd?.split(",") ?? [];
      const last = hops[hops.length - 1]?.trim();
      if (last) clientKey = last;
      // The MIRROR of the warning below: `trustProxyHeader` set with no proxy
      // in front. The option was validated only when it FIRED — so an app that
      // set it "to be safe" and is reached directly took the client's OWN
      // header (or nothing) as its abuse bucket. A caller then mints a fresh
      // bucket per request, which defeats the auth budget, the WS denylist and
      // the 6-digit pairing PIN (brute-forceable inside its 3-minute TTL) in
      // one move. Warned from EVIDENCE — a real request that carries no
      // trusted hop, or one that is the TCP peer itself — never from a guess.
      _warnProxyHeaderUnbacked(config.trustProxyHeader, last, peerKey);
    } else if (_perUserAuth && !config.trustProxyHeader) {
      // Bucket collapse used to be SILENT. Warn from EVIDENCE — a forwarding
      // header on a real request — not from a guess about the deployment.
      _warnProxyBucketCollapse(req);
    }

    // The trojan control plane is same-machine-ONLY — never reachable over the
    // network, even under --expose (its localhost binding is not load-bearing).
    // A remote caller gets a plain 404 so the endpoint's existence isn't even
    // revealed to a network scanner. This composes with the dev-only mount gate
    // in server-static: the trojan answers only when the request is BOTH local
    // AND the build is dev.
    if (
      pathname.startsWith(TROJAN_PREFIX) &&
      !_isLocalRequest(addr, req, config.trustProxyHeader)
    ) {
      return new Response("Not Found", { status: 404 });
    }

    // The machine owner reaches the control plane directly. This lives HERE —
    // one branch on one path prefix, after the same-machine 404 has already
    // removed every remote caller — rather than at the three
    // `trojanDenialForUserMode` call sites: in `users:` mode a credential-less
    // request dies at the "no token, no bytes" gate long before any trojan
    // check runs, so spreading this rule across cooperating conditionals is
    // one refactor away from a hole. The credential authorizes this prefix and
    // nothing else.
    if (
      pathname.startsWith(TROJAN_PREFIX) && localControlAuthorized(req)
    ) {
      const resp = await staticHandler.serveStatic(pathname, req);
      resp.headers.set("X-Content-Type-Options", "nosniff");
      return resp;
    }

    // AUTH-2 login flows — mounted BEFORE the auth gates for the same reason
    // as pairing: the caller is asking FOR credentials, so it can't present
    // them. Each route does its own gating (origin check, fail budget).
    if (authFlows) {
      const authResp = await handleAuthFlow(
        req,
        url,
        authFlows,
        clientKey,
      );
      if (authResp) return authResp;
    }

    // Pairing endpoint — the ONE route that bypasses the key gate (the client
    // is asking FOR the key, so it can't present it). PIN-gated instead:
    // POST { pin } → the app profile (cert + key) when the PIN is valid.
    if (pathname === "/__aio/pair" && req.method === "POST" && config.token) {
      // Same class as the auth routes' body cap: this is reachable BEFORE any
      // credential (that is the point of it), and a `{ pin }` payload is a few
      // dozen bytes. An unbounded `req.json()` here was an anonymous memory
      // pump on every exposed app.
      //
      // The cap is on bytes RECEIVED, not on the length the client declared —
      // a declared length is a number the sender chose. That also means a body
      // arriving with no Content-Length at all (chunked) is now read and
      // bounded rather than refused outright, which is what the guard should
      // always have done: the header's absence was never the risk.
      const PAIR_MAX_BODY = 4096;
      const tooBig = declaresOverLimit(req, PAIR_MAX_BODY);
      if (tooBig) req.body?.cancel().catch(() => {});
      const raw = tooBig ? null : await readBounded(req, PAIR_MAX_BODY);
      if (raw === null) {
        return new Response(
          JSON.stringify({
            error: "pairing body must be a small { pin } JSON",
          }),
          { status: 413, headers: { "Content-Type": "application/json" } },
        );
      }
      try {
        const body = JSON.parse(raw) as { pin?: unknown };
        // ONE builder for both exchanges' profile.
        const profile = () =>
          JSON.stringify({
            aio: 1,
            name: config.appId ?? title,
            title,
            port: livePort(),
            tls: !!config.cert,
            cert: config.cert ?? null,
            key: config.token,
          });
        // `pairing: { pake: true }` (cpace.ts): the CPace exchange, and the
        // refusals that keep the two modes apart — null is the plain path.
        const pake = await pakePairRoute(
          body && typeof body === "object"
            ? body as Record<string, unknown>
            : null,
          url,
          {
            pake: config.pairingPake === true,
            token: config.token,
            cert: config.cert,
            profile,
            clientKey,
            budgetExceeded: authFailBudgetExceeded,
            recordFail: recordAuthFail,
          },
        );
        if (pake) return pake;
        // A pin that is not a string is a malformed REQUEST, not a wrong
        // guess: 400 naming the field, and no charge to the PIN budget — the
        // "invalid or expired" reply it used to get sent people to `am pair`
        // for a new code when the fix was in their JSON.
        if (typeof body?.pin !== "string") {
          return new Response(
            JSON.stringify({ error: "pin must be a string" }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        // The shared auth-failure ledger meters a wrong PIN like a wrong key:
        // an address already over budget from key guesses gets no fresh
        // allowance of PIN guesses, and vice versa.
        if (authFailBudgetExceeded(clientKey)) {
          return new Response("Too Many Requests", { status: 429 });
        }
        // Scoped to THIS app's key — see pairing.ts: one process-wide PIN let
        // app B's code pair app A.
        if (!verifyPin(body.pin, clientKey, config.token)) {
          recordAuthFail(clientKey, "wrong pairing code");
          return new Response(
            JSON.stringify({
              error: "invalid or expired pairing code",
              // A PIN is consumed on first use, so "wait and retry" is wrong
              // advice. It used to say "restart the app" because boot was the
              // only thing that could mint one — downtime for every connected
              // client to recover a missed 3-minute window. `am pair` mints one
              // on a running app, so that is the honest answer now.
              //
              // The window comes from PIN_TTL_MS rather than a number typed
              // here: this hint and the PIN's real lifetime are one fact, and
              // the copy was already free to drift out of sync with it.
              hint:
                `pairing codes expire after ${
                  Math.round(PIN_TTL_MS / 60_000)
                } minutes and are single-use — run \`am pair\` to mint a new one ` +
                `without restarting the app`,
            }),
            { status: 401, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          profile(),
          {
            // The reply IS the app key: no cache, proxy or service worker
            // may hold it (the auth flows' rule for identity-bearing bodies).
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
            },
          },
        );
      } catch {
        return new Response(JSON.stringify({ error: "invalid request" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    // Pin proof — the second route before the key gate, for the same reason:
    // the caller is deciding whether this server may be SENT the key. It
    // answers only a caller that already holds it (pin-proof.ts), on the
    // certificate this server serves. A wrong tag is metered like a wrong key.
    if (
      pathname === "/__aio/pin-proof" && req.method === "POST" &&
      config.token && config.cert
    ) {
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "Content-Type": "application/json" },
        });
      const PROOF_MAX_BODY = 4096;
      const tooBig = declaresOverLimit(req, PROOF_MAX_BODY);
      if (tooBig) {
        req.body?.cancel().catch(() => {
          // aio-ok: an oversized body is being dropped, not read
        });
      }
      const raw = tooBig ? null : await readBounded(req, PROOF_MAX_BODY);
      if (raw === null) {
        return json(413, { error: "the body must be a small { nonce, tag }" });
      }
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        return json(400, { error: "invalid request" });
      }
      // The tag FIRST, like the shared-key gate: it is an HMAC under the app
      // key, so the budget slows no guesser worth slowing — checked first, it
      // refused the device that HOLDS the key (often the one whose stale key
      // spent the budget). Only a wrong tag meets it.
      const answer = await answerPinProof(body, config.token, config.cert);
      if (answer.ok) {
        return json(200, { proof: answer.proof, cert: answer.cert });
      }
      if (answer.wrong) recordAuthFail(clientKey, "wrong pin-proof tag");
      if (authFailBudgetExceeded(clientKey)) {
        return new Response("Too Many Requests", { status: 429 });
      }
      return json(answer.wrong ? 401 : 400, { error: answer.error });
    }

    // Auth path 0: a PROVEN local aio app (`peer()`), when this app opted in
    // with `resolvePeer`. Without the option the header means nothing and
    // every request takes the paths below, exactly as before. With it, a
    // proof is honoured only from this machine and never through a proxy;
    // a proof that is presented and wrong is refused and charged, never
    // quietly downgraded to anonymous.
    // Its doors: the socket, blob bytes (`peer().blob`), and the upload only
    // a proven peer has (`peer().upload`) — nothing else takes a proof.
    const peerDoor = pathname === "/ws" || pathname === PEER_UPLOAD_PATH ||
      pathname.startsWith(BLOB_URL_PREFIX);
    if (peerDoor && _peerResolver && req.headers.has(PEER_HEADER)) {
      const why = !_isLocalRequest(
          info?.remoteAddr,
          req,
          config.trustProxyHeader,
        )
        ? "a peer proof from off this machine"
        : null;
      // THE decider — the local socket's identity hello asks the same one.
      const proven = why === null
        ? await provePeer(
          req.headers.get(PEER_HEADER)!,
          config.appId ?? "",
          _peerResolver,
        )
        : { ok: false as const, why };
      if (!proven.ok) {
        recordAuthFail(clientKey, `peer: ${proven.why}`);
        log.warn("auth", `peer connection refused — ${proven.why}`);
        // The same budget every other credential meets: a caller that keeps
        // presenting wrong proofs is told to back off.
        return authFailBudgetExceeded(clientKey)
          ? new Response("Too Many Requests", { status: 429 })
          : new Response("Unauthorized", { status: 401 });
      }
      const user = proven.user;
      if (user && pathname === "/ws") {
        return wsMgr.handleWs(req, user, clientKey);
      }
      if (user && pathname === PEER_UPLOAD_PATH) {
        return await peerUpload(req, url, config.blobs);
      }
      if (user) {
        // Blob bytes: the store's own GET/HEAD, Range and caching rules.
        const resp = await staticHandler.serveStatic(pathname, req);
        resp.headers.set("X-Content-Type-Options", "nosniff");
        return resp;
      }
      // null: this app admits no identity for that peer — the paths below
      // decide, as for any other caller.
    }
    // The upload door is a proven peer's only; anyone else fell through to
    // the static 404, which read as "this app has no such door" — say why.
    if (pathname === PEER_UPLOAD_PATH) {
      return new Response(
        JSON.stringify({
          error: !_peerResolver
            ? "this app admits no peer uploads — it sets no resolvePeer"
            : !req.headers.has(PEER_HEADER)
            ? "no peer identity sent — peer() proves one only from inside a " +
              "running aio app, over loopback TCP or its local HTTP socket, " +
              "without a token"
            : "resolvePeer admitted no identity for this caller",
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      );
    }

    // Auth path 1: per-user auth — resolveUser hook or static users map (AIO-171)
    if (_userResolver) {
      // THE BUDGET GATES FAILED AUTHENTICATION, NEVER SERVICE.
      //
      // This used to be `if (authFailBudgetExceeded(clientKey)) return 429`
      // right here, ahead of token resolution — so a key over budget was
      // refused EVERY request, not just its bad ones. Cost to weaponize:
      // 10 × `POST /auth/login {id:"anyone", password:"wrong"}` (unknown ids
      // record a failure too), ~2 requests/minute to sustain. Effect: the
      // victim's shell request WITH A VALID SESSION got 429, their
      // authenticated HTTP calls got 429, and their WS handshake was refused.
      // Behind the reverse proxy the docs prescribe, every client shares one
      // bucket (see `_warnProxyBucketCollapse`), so that is the whole app,
      // off the air, from one unauthenticated attacker.
      //
      // The rule now: resolve the credential FIRST; a caller presenting a
      // valid one is served no matter what the budget says, and only a
      // request whose credential is absent or wrong can be throttled.
      // Resolution is not free (a `resolveUser` hook may hit a DB/JWKS) —
      // but it is exactly one credential check, the same one a legitimate
      // request performs, and refusing to make it was refusing service.
      // A `?token=` that CANNOT authenticate this request is not a
      // credential, and must not stand in front of one that can. A login
      // session is refused from the URL on every path but `/ws` (see
      // `_userResolver`), and with no `users:`/`resolveUser` there is nothing
      // else for it to be — so it is an app's own query parameter (an invite,
      // a confirmation link). Taken first, it masked the session cookie: a
      // signed-in user was served as anonymous (an app route answered 401)
      // and every such link was charged as a failed login, until 429.
      const urlTokenInert = !_baseResolver && pathname !== "/ws" &&
        url.searchParams.has("token");
      const credUrl = urlTokenInert ? new URL(url) : url;
      if (urlTokenInert) credUrl.searchParams.delete("token");
      let { token, fromUrl, source, legacyCookie } = _extractTokenWithSource(
        credUrl,
        req,
        sessionCookieName,
      );
      // AUTH-2: with the login flows enabled, the app SHELL is public — a
      // browser must load the UI (code, not state) to show SignIn before it
      // has a session. Everything stateful stays gated: /ws requires a valid
      // session, /__aio/snapshot and /__aio/trojan/* require admin. Without
      // authFlows the classic behavior is untouched: no token, no bytes.
      const shellIsPublic = config.authFlows !== undefined;
      if (!token && !shellIsPublic) {
        return new Response("Unauthorized", { status: 401 });
      }
      // A URL-borne session token is refused everywhere except the WS
      // handshake, which has no header channel (see the resolver above).
      //
      // COOKIE CLAMP: a cookie may authenticate a SESSION and nothing else.
      // The login flow is the only thing that ever sets the session cookie
      // (`aio_session_<app>`, or the legacy `aio_session`), and it
      // only ever puts a session token in it — so falling through to the
      // static `users:` map / `resolveUser` for a cookie value bought nothing
      // and cost the one thing that makes the budget exemption below safe:
      // a short static token would otherwise be guessable through an
      // unmetered channel.
      const resolve = async (tok: string, src: typeof source, inUrl: boolean) =>
        src === "cookie"
          ? (_sessionResolver?.(tok) ?? null)
          : await _userResolver(tok, inUrl && pathname !== "/ws");
      // Where the URL IS a credential channel (`/ws`, and every path once
      // `users:`/`resolveUser` is set), a `?token=` may still be the app's
      // own parameter (an invite link — the browser client even builds its
      // socket URL from the PAGE's). Read first, it masked the session
      // cookie or Bearer: a signed-in user's handshake answered 401, and on
      // an `auth: true` + `users:` app so did every app route such a link
      // reached. A URL token that resolves to nobody gives way to the next
      // credential the request carries. It is still CHARGED — else an
      // attacker's own valid Bearer made the URL an unmetered oracle for
      // other users' tokens. Like every credential, a VALID URL token is
      // honored over budget ("the budget throttles failed authentication,
      // never service").
      const urlTok = source === "url";
      let charged = false;
      let user = token ? await resolve(token, source, fromUrl) : null;
      if (!user && urlTok) {
        if (token) {
          recordAuthFail(clientKey, "invalid token (per-user mode)");
          charged = true;
        }
        const bare = new URL(url);
        bare.searchParams.delete("token");
        const next = _extractTokenWithSource(bare, req, sessionCookieName);
        const nextUser = next.token
          ? await resolve(next.token, next.source, false)
          : null;
        if (nextUser) {
          ({ token, fromUrl, source, legacyCookie } = next);
          user = nextUser;
        }
      }
      // …and a URL SESSION that is valid does not outrank this browser's own
      // sign-in either. A URL is a link anyone can craft; the cookie is what
      // THIS browser logged in as. The client builds its socket URL from the
      // page's `?token=`, so `https://app/?token=<attacker's session>` sent
      // to a signed-in victim opened the victim's socket AS THE ATTACKER —
      // their tab wrote into the attacker's account while `/me` (cookie)
      // still named the victim. Only a session token yields: a static
      // `users:`/`resolveUser` share link is a credential the URL was meant
      // to carry, and keeps its old precedence.
      if (user && urlTok && pathname === "/ws" && _sessionResolver?.(token!)) {
        const own = sessionCookieFrom(req, sessionCookieName);
        const ownUser = own && own.token !== token
          ? _sessionResolver(own.token)
          : null;
        if (own && ownUser) {
          token = own.token;
          fromUrl = false;
          source = "cookie";
          legacyCookie = own.legacy;
          user = ownUser;
        }
      }
      if (!user) {
        // Only a DELIBERATELY presented credential is an attack signal. An
        // ambient cookie is attached by the browser to every subresource, so
        // charging it to the budget meant one reload after a session expired
        // locked the legitimate user out of /login for 5 minutes.
        const presented = !!token && _isPresented(source);
        if (presented && !charged) {
          recordAuthFail(clientKey, "invalid token (per-user mode)");
        }
        // Fail LOUD rather than silently forever: tell the browser to drop the
        // dead cookie so the next request is a clean anonymous one. Only THIS
        // app's cookie: a value under the legacy shared name that this app's
        // store does not know is most likely another app's live session on
        // the same host, and clearing it would log that app out.
        const extra = source === "cookie" && !legacyCookie
          ? {
            "Set-Cookie": clearSessionCookie(!!config.cert, sessionCookieName),
          }
          : undefined;
        // Over budget AND presenting a bad credential → "back off", not
        // "wrong token". A request that presented NOTHING is not an attack
        // signal and is answered exactly as it would be with an empty budget
        // (401, or the public shell) — throttling anonymous shell loads is
        // how the refusal became a whole-app outage in the first place.
        if (presented && authFailBudgetExceeded(clientKey)) {
          return new Response("Too Many Requests", {
            status: 429,
            headers: extra,
          });
        }
        if (!shellIsPublic || pathname === "/ws" || pathname === VIEW_PATH) {
          return new Response("Unauthorized", { status: 401, headers: extra });
        }
        // public shell: fall through to static serving as anonymous
        if (pathname === "/__aio/snapshot") {
          return new Response("Unauthorized", { status: 401, headers: extra });
        }
        // Blob BYTES are app data, not app shell. The login flows make the
        // shell (code) public so SignIn can render — but an anonymous client
        // must not read stored binaries through the same door.
        if (pathname.startsWith("/__aio/blobs/")) {
          return new Response("Unauthorized", { status: 401, headers: extra });
        }
        // Nor the DIAGNOSTIC surface. `authFlows` makes the shell public so
        // SignIn can render; it says nothing about telemetry. Anonymously,
        // these answered: how many cells there are and how big each one is,
        // the ids and user ids of every connected client, connection and
        // dispatch counts, and the app's most recent error STRINGS — which is
        // a live map of an app whose whole point is that you must log in to
        // see anything. They are operator surfaces, so they answer to an
        // account, exactly like /__aio/snapshot two lines up.
        if (_ANON_DENIED_DIAGNOSTICS.some((p) => pathname === p)) {
          return new Response(
            `Unauthorized — ${pathname} reports on this app's internals ` +
              `(cell sizes, connected clients, recent errors) and requires a ` +
              `signed-in user. The app SHELL is public so the sign-in page can ` +
              `render; nothing behind it is.\n\n` +
              // The one thing an operator needs and would otherwise have to
              // discover the hard way: a liveness probe does not need a
              // credential, because it does not need this endpoint. Without
              // this line the fix people reach for is giving their monitoring
              // an account — which is a credential in a config file, sitting
              // there forever, to answer "is it up".
              `For a liveness/readiness probe, use GET / — it answers 200 ` +
              `anonymously on this app (that is what makes the sign-in page ` +
              `reachable) and needs no credential.`,
            { status: 401, headers: extra },
          );
        }

        // …but NEVER to the control plane. serveStatic mounts the trojan, and
        // the trojan has no auth of its own: without this the login flows made
        // raw-state read, arbitrary dispatch, SQL and full-state overwrite
        // ANONYMOUS on every `auth: true` app.
        const denied = trojanDenialForUserMode(pathname, undefined);
        if (denied) return denied;
        // Nor to an app ROUTE. This branch never called `tryRoutes`, so an
        // anonymous `POST /api/webhook` on an `auth: true` app got the SPA
        // shell — 200, text/html, the handler never ran, nothing logged — while
        // the same request on a `users:` app was refused with 401. One rule
        // for both per-user modes: a route answers to a signed-in user. Said
        // in the reply, because the caller here is usually a machine (a
        // webhook sender) whose operator is reading its delivery log.
        const anonRoute = findRoute(pathname);
        if (anonRoute) {
          return new Response(
            `Unauthorized — ${pathname} is an app route (${anonRoute.pattern}) ` +
              `on an app with per-user auth, and routes run for signed-in ` +
              `users only. Send a session cookie or a Bearer token. A route ` +
              `that must accept anonymous callers (a webhook receiver) ` +
              `belongs on an app without \`auth\`, or behind its own ` +
              `signature check on a public app.`,
            { status: 401, headers: extra },
          );
        }
        // The SHELL is public, not the app's FILESYSTEM. Without this every
        // non-dotfile, non-`*.server.ts` file under baseDir was readable with
        // no credential, at any depth — `/data/app.db`, `/uploads/*.png`,
        // `/backup.sql` — while the same paths on a `users:` app answer 401.
        // See `isShellAsset`.
        const publicDir = config.authFlows?.publicDir;
        if (!isShellAsset(pathname, !prod, publicDir)) {
          return new Response(
            `Unauthorized — ${pathname} is app DATA, and this app's public ` +
              `surface is its SHELL (the code, styles and fonts the sign-in ` +
              `page needs), not its directory. Sign in; publish a ` +
              `deliberately-public file ${
                publicDir === undefined
                  ? "with a shell extension, or declare `auth: { publicDir }`"
                  : `under /${publicDir}/`
              }; keep private ` +
              `binaries in the blob store, which is refused here too.`,
            { status: 401, headers: extra },
          );
        }
        // `anonymous`: the name passed, but an existing extensionless FILE
        // is not the shell the gate waved through — the file layer refuses it.
        const anonResp = await staticHandler.serveStatic(pathname, req, {
          anonymous: true,
          publicDir,
        });
        anonResp.headers.set("X-Content-Type-Options", "nosniff");
        if (extra) anonResp.headers.set("Set-Cookie", extra["Set-Cookie"]);
        return anonResp;
      }
      if (fromUrl) _warnTokenInUrl();
      if (pathname === "/ws") {
        // Sockets outlive the credential that opened them, so the socket keeps
        // the session token and re-validates it (see `revalidateSession`).
        const sessionToken = _sessionResolver?.(token!) ? token! : undefined;
        // …and a `users:`/`resolveUser` token is kept for the same reason:
        // an API key or a JWT dies too (see `_revalidateResolved`).
        const resolverToken = sessionToken ? undefined : token!;
        // LOGIN CSRF, said out loud (never refused: `?token=` is the
        // documented session channel). A BROWSER socket (it sent `Origin`)
        // signed in from a URL session with no cookie of its own may be a
        // link someone else crafted: the tab writes into THEIR account. One
        // warn per app, and the tab is told whose account it is in.
        // Only where a cookie login EXISTS (`authFlows`: auth: true / OIDC):
        // a `sessions: true`-only app has no other way in, so there the
        // link is simply how its users connect.
        const viaLink = !!config.authFlows && !!sessionToken &&
          source === "url" && !!req.headers.get("origin");
        if (viaLink && !_linkSessionWarned) {
          _linkSessionWarned = true;
          log.warn(
            "auth",
            `a browser socket signed in from a ?token= session link as ` +
              `"${user.id}" — a link can sign a browser into someone else's ` +
              `account. Use the session cookie: sign in normally (the login ` +
              `flow sets it) instead of sharing a session link.`,
          );
        }
        return wsMgr.handleWs(
          req,
          user,
          clientKey,
          sessionToken,
          resolverToken,
          viaLink,
        );
      }
      if (pathname === VIEW_PATH) {
        return viewAnswer(
          req,
          user,
          _isLocalRequest(addr, req, config.trustProxyHeader),
        );
      }
      // Snapshot dumps/overwrites RAW state — it bypasses ui include/exclude
      // and forUser filtering, so only admins may touch it in per-user mode.
      if (pathname === "/__aio/snapshot" && user.role !== "admin") {
        return new Response(
          'Forbidden — /__aio/snapshot exposes unfiltered state and requires role "admin"',
          { status: 403 },
        );
      }
      // The control plane is snapshot's power and more — same admin bar.
      const denied = trojanDenialForUserMode(pathname, user);
      if (denied) return denied;
      debug(`http: ${req.method} ${pathname} user=${user.id}`);
      // Custom routes run authenticated in per-user mode too — the handler's
      // ctx.user is this resolved user.
      const routed = await tryRoutes(req, pathname, user, clientKey);
      if (routed) return routed;
      const resp = await staticHandler.serveStatic(pathname, req);
      resp.headers.set("X-Content-Type-Options", "nosniff");
      return resp;
    }

    // Set on the ONE request that proved it holds the key; attached to whatever
    // response the paths below produce. Request-SCOPED deliberately: a
    // module-level carrier would hand one request's cookie to another's
    // response the first time two arrived together.
    let setKeyCookie: string | null = null;
    /** Attach the shared-key cookie when this request earned one. `append`,
     *  never `set`: an app route may have set cookies of its own. */
    const withKeyCookie = (r: Response): Response => {
      if (!setKeyCookie) return r;
      try {
        r.headers.append("Set-Cookie", setKeyCookie);
        return r;
      } catch {
        // aio-ok: IMMUTABLE headers (`Response.redirect()`, a proxied
        // `fetch()` from a route) — the append threw, and the `?token=` share
        // link into such a route answered 500. Copied, as withSecurityHeaders
        // does.
        const out = new Response(r.body, {
          status: r.status,
          statusText: r.statusText,
          headers: new Headers(r.headers),
        });
        out.headers.append("Set-Cookie", setKeyCookie);
        return out;
      }
    };

    // Auth path 2: single shared token (--expose without users)
    if (config.token) {
      // Same rule as the per-user path above: compare the key FIRST (two
      // timing-safe string compares — nothing an attacker can drive), so the
      // holder of the correct key is served even while someone else on the
      // same bucket is being throttled. Only a wrong key meets the budget.
      const qToken = url.searchParams.get("token");
      const hToken = bearerToken(req);
      // …and the cookie this mode sets on the shell load. Without it, shared-key
      // mode could not serve a BROWSER at all: the page loads with `?token=`,
      // then requests `/App.tsx` and `/bundle.js` with no query and no header —
      // nothing carries the credential — so every asset 401'd and the shell
      // rendered nothing. Key mode was native-clients-only by accident.
      const cToken = parseCookies(req.headers.get("cookie"))[keyCookieName];
      const validQ = qToken !== null && _timingSafeEqual(qToken, config.token);
      const validH = hToken !== null && _timingSafeEqual(hToken, config.token);
      const validC = cToken !== undefined &&
        _timingSafeEqual(cToken, config.token);
      if (!validQ && !validH && !validC) {
        // Only PRESENTED-and-wrong tokens burn budget — a tokenless probe
        // (health check, crawler) is a plain 401, not an attack signal.
        if (qToken !== null || hToken !== null || cToken !== undefined) {
          recordAuthFail(clientKey, "invalid token (shared-key mode)");
          if (authFailBudgetExceeded(clientKey)) {
            return new Response("Too Many Requests", { status: 429 });
          }
        }
        return new Response("Unauthorized", { status: 401 });
      }
      if (validQ && !validH) _warnTokenInUrl();
      // Hand the browser the credential for its follow-up requests, once, on
      // the request that proved it has the key. HttpOnly so script cannot read
      // it (strictly better than the `?token=` URL it replaces, which leaks to
      // history, referrers and proxy logs); SameSite=Strict so it is never sent
      // cross-site, which is what keeps ambient cookie authority from becoming
      // CSRF; Secure whenever the page itself is https. The control plane
      // additionally requires the `X-AIO` header, which a cross-origin form
      // post cannot set — so the cookie widens READS to the browser, not the
      // ability to drive the app from another site.
      // THIS server's name, never the module-level one: with two apps in one
      // process (tests, a multi-app host) that was whichever booted LAST, so
      // app A handed out `aio_key_<B>` — a cookie A itself never reads, and
      // the browser's follow-up assets 401'd exactly as before the cookie.
      if (validQ && !validC) {
        // Secure when the BROWSER is on https — behind a trusted TLS proxy
        // this socket is http, and the request URL alone said "not secure".
        const pageUrl = new URL(url);
        if (
          servedOverHttps(req, {
            secure: !!config.cert,
            trustProxyHeader: config.trustProxyHeader,
          })
        ) pageUrl.protocol = "https:";
        setKeyCookie = keyCookieHeader(pageUrl, config.token, keyCookieName);
      }
    }

    // Snapshot dumps/overwrites RAW unfiltered state (bypasses ui.exclude /
    // ui.include / forUser). Per-user mode admin-gates it above (auth path 1,
    // where an admin may act remotely); in shared-token and public modes there
    // is no role boundary, so it is same-machine-only — a shared token must not
    // grant a network client a raw-state read or a full-state overwrite.
    if (
      pathname === "/__aio/snapshot" &&
      !_isLocalRequest(addr, req, config.trustProxyHeader)
    ) {
      return new Response(
        "Forbidden — /__aio/snapshot exposes unfiltered state; localhost or an authenticated admin only",
        { status: 403 },
      );
    }

    // A 101 upgrade carries no useful Set-Cookie, and a socket authenticated
    // by its own query token needs none.
    if (pathname === "/ws") return wsMgr.handleWs(req, undefined, clientKey);
    if (pathname === VIEW_PATH) {
      return viewAnswer(
        req,
        undefined,
        _isLocalRequest(addr, req, config.trustProxyHeader),
      );
    }
    debug(`http: ${req.method} ${pathname}`);
    // ── Custom user routes (uploads, webhooks, API endpoints) ──
    const routed = await tryRoutes(req, pathname, undefined, clientKey);
    if (routed) return withKeyCookie(routed);

    const resp = await staticHandler.serveStatic(pathname, req);
    resp.headers.set("X-Content-Type-Options", "nosniff");
    return withKeyCookie(resp);
  };

  /** Match config.routes and invoke the handler with a route match (params +
   *  the resolved user + client ip). `:param`/`*` patterns supported; a literal
   *  exact match is tried first. Returns null when no route matches. Shared by
   *  every auth path so custom routes work authenticated too. */
  async function tryRoutes(
    req: Request,
    pathname: string,
    user: AioUser | undefined,
    /** THE client key (the trusted proxy hop when `trustProxyHeader` is set),
     *  never the raw TCP peer: behind a proxy the peer is the proxy, and a WS
     *  call already saw the client key — one app, two answers to "which ip". */
    ip: string | undefined,
  ): Promise<Response | null> {
    if (!config.routes) return null;
    // The framework's own namespace is never routable — the SAME rule the boot
    // check applies to a literal pattern, applied to the path a wildcard would
    // otherwise have swallowed (see isReservedRoutePath).
    if (isReservedRoutePath(pathname)) return null;
    // Ambient request + identity: a handler (and every cell method / serverFn
    // it calls, across awaits) can ask serverRequest() for the client IP,
    // headers and cookies without the route threading them down by hand.
    const rc = makeServerRequest(req, ip, "http");
    const run = <T>(fn: () => T): T =>
      runWithRequest(rc, () => runWithUser(user, fn));
    /** Invoke ONE matched handler. An app route is app code, and app code has
     *  bugs — but a bug in it must not be a process event:
     *
     *  • a THROW reached Deno.serve, which answered a bare 500 naming neither
     *    the route, the method nor the path — "Error: boom" in the terminal and
     *    nothing to bisect from;
     *  • returning a NON-Response (the raw `(req) => Response` form is public
     *    API — forget a `return`, or return the object you meant to `json()`)
     *    escaped as an UNHANDLED REJECTION at the serve boundary
     *    ("Return value from serve handler must be a response…"), which the
     *    crash handler reports as a process-level fault. One mistyped handler
     *    could take the app down instead of failing one request.
     *
     *  Both now: 500 to the client, one attributed error line in the terminal,
     *  server still up. Identical in dev and prod — no fork. */
    async function invoke(
      pattern: string,
      handler: RawRouteHandler,
      match: RouteMatch,
    ): Promise<Response> {
      let res: unknown;
      try {
        res = await run(() => handler(req, match));
      } catch (e) {
        // A client that hangs up mid-body makes `req.json()` throw INSIDE the
        // handler. That is the peer leaving, not the route's bug — logging it
        // as "route threw" at ERROR (with a stack into the app's code) sent
        // people debugging a handler that was never wrong. Info, named for
        // what it is; no one is left to receive the 500 anyway.
        if (isClientAbort(e)) {
          log.info(
            "http",
            `route "${pattern}" (${req.method} ${pathname}): the client ` +
              `closed the connection before its request body arrived — ${
                e instanceof Error ? e.message : String(e)
              }`,
          );
          return new Response("Bad Request", { status: 400 });
        }
        log.error(
          "http",
          `route "${pattern}" (${req.method} ${pathname}) threw — ${
            e instanceof Error ? (e.stack ?? e.message) : String(e)
          }`,
        );
        return new Response("Internal Server Error", { status: 500 });
      }
      if (!(res instanceof Response)) {
        log.error(
          "http",
          `route "${pattern}" (${req.method} ${pathname}) returned ` +
            `${res === undefined ? "undefined" : typeof res} instead of a ` +
            `Response — a routes handler must return one (use ctx.json/ctx.text/` +
            `ctx.redirect from route(), or \`new Response(...)\`). Answered 500.`,
        );
        return new Response("Internal Server Error", { status: 500 });
      }
      return res;
    }
    const hit = findRoute(pathname);
    if (!hit) return null;
    return await invoke(hit.pattern, hit.handler, {
      params: hit.params,
      user,
      ip,
    });
  }

  /** THE route matcher — which `config.routes` entry claims `pathname`, or
   *  null. Exact literal first (fast + unambiguous), then patterns. Separate
   *  from `tryRoutes` so a caller can ask "is this a route?" without running
   *  it (the anonymous branch of per-user auth refuses routes by name). */
  function findRoute(
    pathname: string,
  ): {
    pattern: string;
    handler: RawRouteHandler;
    params: Record<string, string>;
  } | null {
    if (!config.routes) return null;
    if (isReservedRoutePath(pathname)) return null;
    const table = routeTable(config.routes);
    // As requested first, then without its trailing slash — `/api/get/` is
    // `/api/get`, the client router's rule (see `routeRequestPath`). The
    // spelling as requested wins, so an app that declared BOTH `/a` and `/a/`
    // keeps both answering exactly as they did.
    const exact = table.exact.get(pathname) ??
      table.exact.get(routeRequestPath(pathname));
    if (exact) {
      return { pattern: exact, handler: config.routes[exact]!, params: {} };
    }
    for (const [pattern, canon] of table.patterns) {
      const params = matchRoute(canon, pathname);
      if (params) {
        return { pattern, handler: config.routes[pattern]!, params };
      }
    }
    return null;
  }

  /** The routes as the matcher compares them: every key in the form a request
   *  pathname ARRIVES in. `url.pathname` is percent-encoded — `/café` arrives
   *  as `/caf%C3%A9` — while a key is written as text, so a literal route with
   *  a non-ASCII (or space, `"`, `<`…) character never matched and the request
   *  fell through to the app shell: 200 text/html. Canonicalised with the SAME
   *  parser that produced the pathname (`new URL`), never by decoding the
   *  request, so `/a%2Fb` still cannot reach a route written `/a/b`. Rebuilt
   *  only when the routes object is replaced. */
  let _routeTableFor: Record<string, RawRouteHandler> | undefined;
  let _routeTable: {
    exact: Map<string, string>;
    patterns: [string, string][];
  } = { exact: new Map(), patterns: [] };
  function routeTable(routes: Record<string, RawRouteHandler>) {
    if (routes === _routeTableFor) return _routeTable;
    const canon = (key: string): string => {
      try {
        // Concatenated, not resolved against a base: `//x` must stay a path,
        // not become a host. `:` and `*` are not in the path percent-encode
        // set, so a pattern's params and wildcard survive untouched.
        const c = new URL(`http://route.invalid${key}`).pathname;
        // Percent-encoding is the ONLY difference allowed. `/a/../b`, `/a?b`
        // or a backslash would canonicalise to a DIFFERENT path, and a key
        // must never start answering a path its author did not write.
        return decodeURI(c) === key ? c : key;
      } catch {
        return key;
      }
    };
    const exact = new Map<string, string>();
    const patterns: [string, string][] = [];
    for (const key of Object.keys(routes)) {
      if (key.includes(":") || key.includes("*")) {
        patterns.push([key, canon(key)]);
      } else {
        // The key as written wins a tie with another key's canonical form.
        exact.set(key, key);
      }
    }
    for (const key of [...exact.keys()]) {
      const c = canon(key);
      if (!exact.has(c)) exact.set(c, key);
    }
    // …and each literal key without its trailing slash, so a key written
    // `/api/` answers `/api` — never displacing a key written that way.
    for (const [form, key] of [...exact.entries()]) {
      const bare = routePatternKey(form);
      if (!exact.has(bare)) exact.set(bare, key);
    }
    _routeTableFor = routes;
    _routeTable = { exact, patterns };
    return _routeTable;
  }

  // ── Start HTTP server ──
  let httpServer: Pick<Deno.HttpServer, "finished" | "shutdown">;
  const udsPath = config.socketPath;
  const peerGate = config.localPeerGate;
  if (udsPath) {
    // The handler on a local socket is served by the minimal HTTP/1.1 server
    // over the local listener — the same handler, the same peer claim
    // (`UDS_PEER`), connections kept alive, bodies streamed both ways —
    // on every OS and in every mode.
    //
    // Windows has no `Deno.serve({ path })` for a pipe. And under the
    // local-peer lockdown `Deno.serve` cannot be used on a unix socket either:
    // it hands the handler no connection to ask "who is this", so this door —
    // the page, the app's routes, `/__aio/*`, the `/ws` upgrade — answered any
    // process of the user while the socket beside it refused them. Here each
    // connection is put to the app's ONE gate before the handler sees a byte.
    //
    // Dev takes the same server, ungated: a production-only HTTP server is
    // one whose every difference from the platform's reaches a packaged app's
    // window and nothing else. What it owes `Deno.serve` is pinned request by
    // request in tests/http-over-conn-differential.test.ts.
    if (!isPipePath(udsPath)) {
      try {
        Deno.removeSync(udsPath);
      } catch { /* aio-ok: no stale socket to remove */ }
    }
    const over = serveHttpOverLocal(
      // Its lock dir pruned since `lockDir()` cached it is made again — uds.ts
      listenInLockDir(udsPath, !!peerGate),
      handleRequest,
      peerGate && ((conn) => peerGate.refusal(conn, udsPath)),
      // A route on a unix socket sees the URL `Deno.serve` gave it there.
      { unixUrls: !isPipePath(udsPath) },
    );
    // The window exited: the connections it was trusted for go with it.
    peerGate?.onDisarm(() => over.dropConnections());
    httpServer = { finished: over.finished, shutdown: () => over.close() };
  } else {
    const hostname = config.host ?? (config.expose ? "0.0.0.0" : "127.0.0.1");
    const tlsOpts = config.cert && config.key
      ? { cert: config.cert, key: config.key }
      : {};
    try {
      httpServer = Deno.serve({
        port,
        hostname,
        // `port: 0` is the documented "pick a free port" setting, and the
        // resolved number was thrown away here — so the boot banner printed
        // `http://localhost:0`, the lock recorded 0, and `am` answered
        // "Requests to port 0 are blocked" for a perfectly healthy app. The
        // trojan listener ten lines below has always captured its address the
        // same way; this one discarded it.
        onListen: (addr) => {
          boundPort = addr.port;
        },
        ...tlsOpts,
      }, handleRequest);
    } catch (e) {
      // EVERY path below throws, so this call never returns the handle that
      // owns `watcher.shutdown()` — and the dev file watcher, its FsEvents
      // read and its health-check interval go on running with nobody left to
      // stop them. Measured, not guessed: a second `testServer` on a taken
      // port reported "Leaks detected: a file system watcher ... an interval"
      // instead of the port refusal
      // (tests/test-server-port-race.test.ts). It has always been the shape of
      // a failed boot; the harness retrying a lost port race is what made it
      // land in tests that then PASS, dragging the leak into an unrelated one.
      watcher?.shutdown();
      if (e instanceof Deno.errors.AddrInUse) {
        // Loud + fatal: refuse to start rather than run a second cell runtime
        // that could write to the same DB/journal.
        //
        // It does NOT say "another instance is likely already running" any
        // more. By the time this throws, `acquireSingletonLock` has already
        // succeeded — so this app is NOT running twice, and the server knew
        // that while asserting the opposite. Two deciders, one contradicting
        // the other, in the message an operator reads while looking at an
        // unrelated process on the port.
        // Name the holder when it is an aio app — typically another profile
        // or home of THIS app, whose declared port is fixed.
        let holder = "";
        try {
          const h = instances().find((i) =>
            i.port === port && !isOwnLock(i) && i.alive
          );
          if (h) {
            holder = ` It is held by aio app ${h.appId}${
              h.profile ? `@${h.profile}` : ""
            } (pid ${h.pid}).`;
          }
        } catch { /* aio-ok: no lock dir to read — the port is named anyway */ }
        throw new Error(
          `port ${port} already in use — something else is listening on it ` +
            `(this app's own singleton lock was free, so it is not a second ` +
            `copy of this app).${holder} Refusing to start: a second cell ` +
            `runtime on shared persistence could corrupt it. Free the port, ` +
            `or use --port=0 (a free one) or --port=N.`,
        );
      }
      // A HOST THIS MACHINE CANNOT BIND is user input too, and it arrived as a
      // raw `URIError: invalid host 'not..a..host': empty label found in FQDN`
      // out of Deno's TLS internals, with eight stack frames of aio above it —
      // the same shape a CLI typo used to have (`aio.ts`, the parseCli guard).
      // The port-in-use case beside this one has been teachable for releases;
      // this is the other way the same call fails.
      if (e instanceof Deno.errors.AddrNotAvailable || e instanceof URIError) {
        const why = e instanceof URIError
          ? `it is not a valid address or hostname`
          : `no interface on this machine answers on it`;
        throw new Error(
          `cannot bind ${hostname}:${port} — ${why} (${
            e instanceof Error ? e.message : String(e)
          }). \`--host=\` takes an address THIS machine already answers on: an ` +
            `interface IP, 127.0.0.1 for loopback, or 0.0.0.0 for every ` +
            `interface. It is not a name to advertise, and a NON-loopback ` +
            `value is treated as \`--expose\`.`,
        );
      }
      throw e;
    }
  }

  if (!prod) {
    // AFTER the listener is bound, never before: a boot that loses its port
    // throws out of this (synchronous) function with nothing left to wait for
    // the step, and its read of the project's deno.json then finished inside
    // whatever ran next — "an async readTextFile started before the test",
    // in a test that never touched a file (tests/test-server-port-race.test.ts).
    //
    // Once at boot too: a dev server that serves the stylesheet from the last
    // BUILD until the first edit is the same wrong-answer shape as serving a
    // stale one after an edit.
    //
    // TRACKED, not fire-and-forget. `void`-ing it left a promise (and, for an
    // app with no step, a `Deno.readDir`) outliving whatever started the
    // server: eight tests that only boot one reported a leaked readDir, and
    // the sanitizers are right — work nobody owns is exactly what this
    // project's own leak round existed to remove. `_runAppCssStep` returns
    // immediately for an app that declares no step, so the common case costs
    // nothing at all.
    _cssBootRun = _runAppCssStep(absBaseDir, _cssStop.signal).then(
      () => {},
      () => {
        // aio-ok: `_runAppCssStep` runs with `throwOnFail: false` and has
        // ALREADY logged the failure with its command and the tool's own output
        // (server-css-step.ts). Rejecting here would only turn a reported,
        // recoverable dev-loop failure into an unhandled rejection — the dev
        // server stays up on purpose so the next save can fix it.
      },
    );
  }

  // When TLS is active: spin up a plain-HTTP trojan server on 127.0.0.1
  let trojanServer: Deno.HttpServer | null = null;
  let trojanPort: number | undefined;
  if (config.cert) {
    trojanServer = Deno.serve(
      {
        port: 0,
        hostname: "127.0.0.1",
        onListen: (addr) => {
          trojanPort = addr.port;
        },
      },
      // AS THIS APP, like the main listener's `handleRequest`: this handler is
      // just as far outside the boot's context, so with two apps in one
      // process a `/__aio/health` asked through app A's control listener
      // listed degraded rows only app B had tripped, and what it logged went
      // to whichever app booted last.
      (req, info) => _asThisApp(handleControlRequest, req, info),
    );
  }

  async function handleControlRequest(
    req: Request,
    info: Deno.ServeHandlerInfo,
  ): Promise<Response> {
    // Every response off this listener carries the SAME headers the main
    // one adds. It bypassed the `_securityHeaders` + `nosniff` wrapper
    // entirely — a second listener serving the same routes with different
    // hardening is the shape this file keeps closing elsewhere.
    const harden = (r: Response): Response => {
      const out = withSecurityHeaders(r);
      out.headers.set("X-Content-Type-Options", "nosniff");
      return out;
    };
    // The Host gate is a security rule, so it holds on BOTH listeners —
    // this one is plain HTTP on loopback, which is exactly what a rebound
    // domain reaches. Same decider, no second copy of the rule.
    const denied = hostRefusal(req, info?.remoteAddr, {
      bindHost: "127.0.0.1",
      allowedOrigins: config.allowedOrigins,
    });
    if (denied) return harden(denied);
    // Same rule as the main listener: a Host that does not parse is the
    // client's 400, never this server's 500.
    const url = parseRequestUrl(req);
    if (!url) return harden(malformedHost(req));
    // …and so does the Origin gate: this listener speaks plain http.
    const originDenied = crossOriginRefusal(req, info?.remoteAddr, {
      secure: false,
      allowedOrigins: config.allowedOrigins,
      // Loopback-only by construction: its authority is position.
      exposed: false,
      authConfigured: !!config.token || _perUserAuth,
      peerLocal: true,
    });
    if (originDenied) return harden(originDenied);
    // The machine owner, exactly as on the main listener. Under TLS this is
    // the port `am` talks to (`trojanPort`), and it never consulted the
    // control credential — so every exposed per-user app answered `am`/amui
    // with 401. Loopback-only by construction, and it opens the trojan prefix
    // and nothing else.
    if (
      url.pathname.startsWith(TROJAN_PREFIX) && localControlAuthorized(req)
    ) {
      return harden(await staticHandler.serveStatic(url.pathname, req));
    }
    // Authenticate trojan requests on localhost — same rules as main server
    /** The identity this request proved (per-user mode), for VIEW_PATH. */
    let viewUser: AioUser | undefined;
    if (config.token) {
      const qToken = url.searchParams.get("token");
      // THE reader — "same rules as main server" has to mean the same
      // code, or this listener quietly grows its own. It did: this spelled
      // the Bearer rule for itself, so a client sending `bearer <token>`
      // was accepted by the app and refused by its control plane.
      const hToken = bearerToken(req);
      const validQ = qToken !== null &&
        _timingSafeEqual(qToken, config.token);
      const validH = hToken !== null &&
        _timingSafeEqual(hToken, config.token);
      if (!validQ && !validH) {
        // METERED, like the main listener. This one verified credentials
        // and never called `recordAuthFail`, so it was an unmetered
        // guessing oracle for any local process — the one gate the whole
        // budget exists to be. Only a PRESENTED-and-wrong token is charged,
        // as there: a tokenless local call filled the 127.0.0.1 bucket and
        // 429'd the operator's own `/__aio/pair`.
        if (qToken !== null || hToken !== null) {
          recordAuthFail(peerKeyOf(info), "invalid token (control listener)");
          // …and REFUSED once over budget, like the main listener. Recording
          // a failure that nothing ever reads is a meter with no breaker:
          // the budget filled and the guessing carried on at full speed.
          if (authFailBudgetExceeded(peerKeyOf(info))) {
            return harden(
              new Response("Too Many Requests", { status: 429 }),
            );
          }
        }
        return harden(new Response("Unauthorized", { status: 401 }));
      }
    } else if (_userResolver) {
      // users/resolveUser mode: config.token is unset — still require a
      // valid user token, and gate snapshot to admins like the main server
      const { token, fromUrl, source } = _extractTokenWithSource(
        url,
        req,
        sessionCookieName,
      );
      // Same cookie clamp as the main listener: a cookie carries a
      // session, never a static `users:`/`resolveUser` token.
      const user = token
        ? (source === "cookie"
          ? (_sessionResolver?.(token) ?? null)
          : await _userResolver(token, fromUrl && url.pathname !== "/ws"))
        : null;
      if (!user) {
        if (token) {
          recordAuthFail(
            peerKeyOf(info),
            "invalid token (control listener, per-user)",
          );
          if (authFailBudgetExceeded(peerKeyOf(info))) {
            return harden(
              new Response("Too Many Requests", { status: 429 }),
            );
          }
        }
        return harden(new Response("Unauthorized", { status: 401 }));
      }
      if (url.pathname === "/__aio/snapshot" && user.role !== "admin") {
        return harden(
          new Response(
            'Forbidden — /__aio/snapshot exposes unfiltered state and requires role "admin"',
            { status: 403 },
          ),
        );
      }
      const denied = trojanDenialForUserMode(url.pathname, user);
      if (denied) return harden(denied);
      viewUser = user;
    }
    const { pathname } = url;
    if (pathname === VIEW_PATH) {
      return harden(viewAnswer(req, viewUser, true));
    }
    if (pathname.startsWith("/__aio/")) {
      return harden(await staticHandler.serveStatic(pathname, req));
    }
    if (pathname === "/") {
      return harden(new Response("ok", { status: 200 }));
    }
    return harden(new Response("Not Found", { status: 404 }));
  }

  // An identity change must disarm sockets that are ALREADY open. The periodic
  // sweep in the WS manager is the universal backstop (it also catches TTL
  // expiry and out-of-band deletes); this subscription removes the latency for
  // the deliberate ones — logout, kick, password change, reset, demotion.
  //
  // Through `config.onIdentityChange`, NOT `config.authFlows.sessions`: that
  // reached the session store only under `auth: true`, and only for
  // revocation. See the field on ServerConfig for what each half missed.
  const _unsubRevoke = config.onIdentityChange?.(() => wsMgr.sweepSessions());

  // ── Zombie-server guard (watcher-loop field report #4) ──
  // Event-loop starvation once killed the HTTP listener while the process kept
  // spinning (alive-but-dead). Crash loudly instead so a supervisor restarts us.
  //
  // It watched `.then(onFulfilled)` only, so it saw the listener ending
  // CLEANLY and missed it ending BADLY — which is the way it actually ends.
  // Measured under `ulimit -n 128`: the accept loop threw "Too many open
  // files", `finished` rejected, the guard never ran, and the rejection was
  // reported by the crash handler as an unhandled rejection. The process then
  // sat there alive with cells running and NOTHING listening — `ss` showed no
  // socket, every request failed, and no supervisor had a reason to restart
  // it. A guard that only covers the harmless half is the shape it exists to
  // prevent. (`detail` was `String()` — the empty string — so even the half it
  // did cover named no reason.)
  let _shuttingDown = false;
  const _listenerDied = (why: unknown): void => {
    if (_shuttingDown) return;
    log.error(
      "[aio] FATAL: HTTP listener died unexpectedly — exiting so a supervisor can restart (zombie-server guard)",
      {
        detail: why === undefined
          ? "the accept loop ended without an error"
          : String(why),
      },
    );
    Deno.exit(1);
  };
  httpServer.finished.then(() => _listenerDied(undefined), _listenerDied);
  // Event-loop stall detector: a 1s timer that arrives seconds late means the
  // loop was blocked (sync-write storms, runaway reducers). Named diagnostic
  // beats downstream symptoms.
  let _lastTick = Date.now();
  const _stallTimer = setInterval(() => {
    const nowMs = Date.now();
    const drift = nowMs - _lastTick - 1000;
    _lastTick = nowMs;
    if (drift > 3000) {
      log.warn(
        "loop",
        `event-loop stalled ~${Math.round(drift / 1000)}s — a sync-blocking ` +
          `storm or runaway reducer is starving the server`,
      );
      diagEmit({
        type: "loop:stall",
        severity: "warning",
        source: "server",
        message: `event loop blocked ~${Math.round(drift / 1000)}s`,
        hint:
          "look for a high-frequency dispatch loop or sync work in reducers/effects",
      });
    }
  }, 1000);
  Deno.unrefTimer?.(_stallTimer as unknown as number);

  // This process's console is a server's from here to `shutdown` — a page
  // runtime beside it (the in-process harness) does not forward its log back.
  _serverHere(1);
  return {
    broadcast: (patches) => broadcaster.broadcast(patches),
    broadcastRaw: (msg, exclude) => broadcaster.broadcastRaw(msg, exclude),
    broadcastTT: () => broadcaster.broadcastTT(),
    broadcastUi: (raw) => broadcaster.broadcastUi(raw),
    iconReplay: () => broadcaster.iconReplay(),
    clientCount: () => wsMgr.connections.size,
    trojanPort,
    boundPort,
    socketPath: udsPath,
    watcherActive: watcher?.active,
    // The control plane over a non-TCP wire. Not a second implementation —
    // the SAME handler, told the truth about its peer: a unix socket, which
    // `_isLocalRequest` already treats as same-machine by construction, and
    // which carries no abuse-bucket key by design (see `clientKey`).
    control: (req) => handleRequest(req, { remoteAddr: UDS_PEER } as never),
    shutdown: async () => {
      if (!_shuttingDown) _serverHere(-1);
      _shuttingDown = true;
      clearInterval(_stallTimer);
      watcher?.shutdown();
      broadcaster.shutdown();
      resetTrojanRateLimit({ appId: config.appId });
      _unsubRevoke?.();
      _unsubDiag?.();
      wsMgr.shutdown();
      // The boot's graph validation is ENDED here and waited for below, by
      // `stopEsbuild()` — it is esbuild work, and that wait is the bounded
      // one. Awaiting it here was blind: with an esbuild that had stopped
      // answering it never settled, and this close ran until the teardown
      // budget cut it.
      graphValidation?.stop();
      // The app's CSS step, if one is running — the boot's or a save's: a
      // subprocess that must not outlive the server that started it. Asked
      // to end, killed if it does not, and waited for until it has exited.
      _cssStop.abort();
      // Every part of this close is STARTED before any of them is waited
      // for, so none can keep another from happening. They used to be
      // awaited one after the other: a CSS step that would not end, or a
      // response that never finished, left the listener accepting and
      // esbuild running, because the lines that close them were never
      // reached.
      const listeners = Promise.all([
        httpServer.shutdown(),
        trojanServer?.shutdown(),
      ]);
      const parts = await Promise.allSettled([
        _cssBootRun,
        watcher?.cssSettled(),
        // esbuild is stopped NOW, not behind the listeners…
        stopEsbuild(),
        // …and once more when they have closed: a request that was still in
        // flight may have transpiled, and started the service again.
        listeners.finally(() => stopEsbuild()),
        listeners.then(() => {
          if (udsPath && !isPipePath(udsPath)) {
            try {
              Deno.removeSync(udsPath);
            } catch { /* already removed */ }
          }
          disposeClientLog();
        }),
      ]);
      // A part that failed is this close's failure — after every other part
      // has had its turn.
      for (const part of parts) {
        if (part.status === "rejected") throw part.reason;
      }
    },
  };
}

/** The share roots deno.json declares for the app whose UI lives under
 *  `absBaseDir` — resolved by THE decider (`resolveShare`), which throws on a
 *  path outside the repo, a missing dir or a basename collision.
 *
 *  The deno.json is found by THE walk (`locateDenoJsonAbove`), the one the
 *  build's project root comes from. It looked one folder up only, so an entry
 *  two folders deep (`src/agent/app.ts`) had no share in dev while its bundle
 *  resolved one. @internal */
export function _shareRoots(absBaseDir: string) {
  const dj = locateDenoJsonAbove(toFileUrl(join(resolve(absBaseDir), "/")));
  if (!dj) return undefined;
  const raw = (dj.config as { share?: unknown }).share;
  if (raw === undefined) return undefined;
  return resolveShare(fromFileUrl(dj.dir), raw);
}

/** `aio.run({ assets | serveDirs })` as the static handler matches it — THE
 *  normalizer, for every reader of those keys: each prefix with its leading
 *  `/` (deno.json's `"media"` has always been `/media`, while the same
 *  spelling here never matched a pathname and served nothing, silently).
 *  A non-string dir crashed the boot inside `resolve` ("Path must be a
 *  string") naming neither key nor prefix — refused here, naming both. A
 *  blank dir resolved to the process CWD and SERVED it; it booted through
 *  1.0.24, so it still boots — said through `warn`, and that mount skipped.
 *  @internal */
export function _runMounts(
  label: "assets" | "serveDirs",
  mounts: Record<string, string> | undefined,
  warn: (msg: string) => void = (m) => log.warn("server", m),
): Record<string, string> | undefined {
  if (!mounts) return mounts;
  const out: Record<string, string> = {};
  for (const [prefix, dir] of Object.entries(mounts)) {
    if (typeof dir !== "string") {
      throw new Error(
        `[aio] ${label}[${JSON.stringify(prefix)}] is ${
          JSON.stringify(dir)
        } — not a directory path. Map each URL prefix to a directory: ` +
          `${label}: { "/media": "./media" }`,
      );
    }
    if (dir.trim() === "") {
      warn(
        `${label}[${JSON.stringify(prefix)}] is ${
          JSON.stringify(dir)
        } — an empty path would serve the whole working directory, so ` +
          `NOTHING is served there. Name the directory: ` +
          `${label}: { "/media": "./media" }`,
      );
      continue;
    }
    out[prefix.startsWith("/") ? prefix : `/${prefix}`] = dir;
  }
  return out;
}

/** The `assets` mounts the server serves: deno.json's, under
 *  `aio.run({ assets })`'s.
 *
 *  The BUILD reads deno.json `assets` (the binary embeds each mount, the web
 *  and Android builds package it) and the server read `aio.run({ assets })`
 *  alone — so a mount declared where the docs show it first answered 404 in
 *  dev, with `--prod` and from the binary that carried it, and 200 from the
 *  web build and the APK. One declaration, both readers. A deno.json mount is
 *  relative to that file, as the build resolves it (in a compiled binary:
 *  the embedded copy); a prefix `aio.run` also names is `aio.run`'s, as
 *  before. A mount the build refuses (not a path; outside the project) is
 *  not served either, and says so — through `warn`, so a boot that reads the
 *  mounts twice says it once. @internal */
export function _servedAssets(
  runAssets: Record<string, string> | undefined,
  absBaseDir: string,
  warn: (msg: string) => void = (m) => log.warn("server", m),
): Record<string, string> | undefined {
  const dj = locateDenoJsonAbove(toFileUrl(join(resolve(absBaseDir), "/")));
  const declared = (dj?.config as { assets?: unknown } | undefined)?.assets;
  if (
    !dj || dj.dir.protocol !== "file:" || !declared ||
    typeof declared !== "object" || Array.isArray(declared)
  ) {
    return runAssets;
  }
  const root = fromFileUrl(dj.dir);
  const out: Record<string, string> = {};
  for (const [prefix, dir] of Object.entries(declared)) {
    if (typeof dir === "string" && mountLeavesProject(root, dir.trim())) {
      // Dev == build: the build refuses this mount, so the server does not
      // serve it (as before 1.0.20, when no deno.json mount was served).
      warn(
        `${mountOutsideMessage(prefix, dir)} Nothing is served from it, ` +
          `and the build refuses it.`,
      );
    } else if (typeof dir === "string" && dir.trim()) {
      // `"media"` is /media, as the web build and the APK pack it.
      out[prefix.startsWith("/") ? prefix : `/${prefix}`] = resolve(
        root,
        dir.trim(),
      );
    } else {
      warn(
        `deno.json assets["${prefix}"] is ${JSON.stringify(dir)} — not a ` +
          `directory path, so nothing is served there (and the build ` +
          `refuses it).`,
      );
    }
  }
  // `aio.run`'s first, in the order it gave them (the first prefix that
  // matches answers), with its value where both name one.
  return { ...runAssets, ...out, ...runAssets };
}

/** The prefixes of `served` that deno.json ALONE declares. They FILL IN (see
 *  `StaticDeps.assetsFill`): served since 1.0.20, such a mount answers only
 *  what answered 404 before. @internal */
export function _mountsDenoJsonOnly(
  runAssets: Record<string, string> | undefined,
  served: Record<string, string> | undefined,
): string[] {
  return Object.keys(served ?? {}).filter((p) =>
    !Object.hasOwn(runAssets ?? {}, p)
  );
}

/** The boot line for the mounts deno.json ALONE declares (`aio.run` names
 *  none of them) — served since 1.0.20, so said once, dev and prod alike:
 *  nothing an app serves is a surprise. `open` (exposed, no key, no auth)
 *  makes it a warning: anyone who can reach the port reads those files.
 *  `null` when there is no such mount. @internal */
export function _denoJsonMountsNote(
  runAssets: Record<string, string> | undefined,
  served: Record<string, string> | undefined,
  open: boolean,
): { level: "info" | "warn"; text: string } | null {
  const only = _mountsDenoJsonOnly(runAssets, served);
  if (only.length === 0) return null;
  const list = only.map((p) => `${p} → ${served![p]}`).join(", ");
  return open
    ? {
      level: "warn",
      text: `serving deno.json mount(s) ${list} — exposed with no key and ` +
        `no auth, so anyone who can reach this port reads them. Set a key ` +
        `(drop \`key: false\`), or remove the mount from deno.json \`assets\`.`,
    }
    : { level: "info", text: `serving deno.json mount(s) ${list}` };
}

/** Per `assets` prefix, the directories a compiled binary falls back to when
 *  the mount's own (CWD-relative) dir does not hold a file: the copy embedded
 *  under its own project root, the directory of its embedded deno.json — see
 *  {@link assetDirCandidates}. `undefined` when there is none (uncompiled, no
 *  embedded root, only absolute mounts). */
function _assetFallbacks(
  assets: Record<string, string> | undefined,
): Record<string, string[]> | undefined {
  if (!assets || !isCompiled()) return undefined;
  const located = appDenoJsonLocated();
  const embeddedRoot = located?.dir.protocol === "file:"
    ? fromFileUrl(located.dir)
    : null;
  const cwd = Deno.cwd();
  const out: Record<string, string[]> = {};
  for (const [prefix, dir] of Object.entries(assets)) {
    if (typeof dir !== "string") continue;
    const rest = assetDirCandidates(dir, { cwd, compiled: true, embeddedRoot })
      .slice(1);
    if (rest.length) out[prefix] = rest;
  }
  return Object.keys(out).length ? out : undefined;
}
