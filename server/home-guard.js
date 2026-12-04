/**
 * Home's login, for an app. One file, no dependencies: copy it into the app (Node 18 or newer).
 *
 * The app holds no password and no key. A browser arrives with Home's cookie; this asks Home whose it is and
 * which level that person has in this app, and remembers the answer for half a minute. Someone who isn't signed
 * in is sent to Home's login and comes back to the page they asked for.
 *
 *   import { homeGuard } from "./home-guard.mjs";
 *   const guard = homeGuard({
 *     app: "pokedex",                    // this app's id in Home's apps.json ("pc-<worker>" for a page on the PC)
 *     home: "http://127.0.0.1:4800",     // Home as this server reaches it (default; on the PC: the NAS's address)
 *     open: ["/health", /^\/icons\//],   // paths that need no sign-in
 *     needs: (req, url) => 1,            // or decide per request: 0 open, 1 any level, 2 the second level or up, …
 *     machine: (req) => false,           // a caller with its own key (a worker, a script, a device): let through
 *     hosts: [],                         // other names this app is reached by, besides addresses and Home's domain
 *   });
 *
 *   // node:http — null means it has answered (the login, 401, 403 or 421) and the app is done with the request
 *   const who = await guard(req, res);
 *   if (!who) return;
 *   who.user?.name, who.level, who.rank, who.admin      // who.open / who.machine when nobody signed in was needed
 *
 *   app.use(guard.express());                           // Express: the same, as req.who
 *   const who = await guard.peek(req);                  // a WebSocket upgrade: who it is or null, nothing sent
 *   const p = await guard.person(id);                   // someone by id, for a device the app signed in for them:
 *                                                       //   { ok, user, level, rank } now, or { ok: false }
 *
 * It also refuses what no app should take: a request for a name that isn't the app's (a page elsewhere pointing its
 * own name at this machine: DNS rebinding), and a request that changes something from another site's page.
 * /_home/logout signs the person out everywhere; /_home/me says who is signed in; /_home/login?to=/path is a
 * sign-in link (to Home's login and back to that path), for an app that is partly open.
 */
import os from "node:os";

const isIp = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(":");
const bracket = (h) => (h.includes(":") ? `[${h}]` : h);
const under = (h, dom) => !!dom && (h === dom || h.endsWith("." + dom));
const loopback = (h) => /^(127\.|localhost$|::1$)/.test(h);
function hostOf(req) {
  const h = String(req.headers.host || "").trim().toLowerCase();
  return h.startsWith("[") ? h.slice(1, h.indexOf("]")) : h.replace(/:\d+$/, "");
}
const tailscale = (h) => { const m = /^100\.(\d+)\./.exec(h); return (m && +m[1] >= 64 && +m[1] <= 127) || h.endsWith(".ts.net"); };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

export function homeGuard({ app, home = process.env.HOME_AUTH || "http://127.0.0.1:4800", open = [], needs = null, machine = null, hosts = [] } = {}) {
  if (!app) throw new Error("homeGuard: which app? (its id in Home's apps.json)");
  home = home.replace(/\/+$/, "");
  const homeHost = new URL(home).hostname;
  const names = new Set([os.hostname().toLowerCase(), ...hosts.map((h) => String(h).toLowerCase())]);

  // what Home says about itself: its addresses, the cookie's name and domain. Asked every 5 minutes; the last answer stands.
  let cfg = { cookie: "home_sid", port: Number(new URL(home).port) || 80, lan: homeHost, tailscale: null, public: null, cookieDomain: null }, cfgAt = 0;
  async function config() {
    if (Date.now() - cfgAt < 300000) return cfg;
    cfgAt = Date.now();
    try { cfg = { ...cfg, ...(await ask("GET", "/auth/config")) }; } catch { cfgAt = Date.now() - 270000; /* again in half a minute */ }
    return cfg;
  }
  async function ask(method, path, body) {
    const r = await fetch(home + path, { method, signal: AbortSignal.timeout(5000), ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    if (!r.ok) throw new Error(`Home answered ${r.status}`);
    return r.json();
  }

  // key → what Home said. A yes counts for 30 s, a no for 10; when Home doesn't answer, a yes stands for 12 hours.
  const seen = new Map();
  async function whose(token) {
    const hit = seen.get(token), age = hit ? Date.now() - hit.at : Infinity;
    if (hit && age < (hit.r.ok ? 30000 : 10000)) return hit.r;
    try {
      const r = await ask("POST", "/auth/check", { token, app });
      seen.set(token, { at: Date.now(), r });
      if (seen.size > 2000) for (const [k, v] of seen) if (Date.now() - v.at > 43200000) seen.delete(k);
      return r;
    } catch {
      if (hit?.r.ok && age < 43200000) return hit.r;
      return { ok: false, down: true };
    }
  }

  /** A person by their id, for a device the app itself signed in for them (a TV, which carries no cookie of Home's):
   *  { ok, user, level, rank } as Home has it now. Remembered like a key: a minute, and 12 hours when Home is away. */
  const people = new Map();
  async function person(id) {
    const hit = people.get(id), age = hit ? Date.now() - hit.at : Infinity;
    if (hit && age < 60000) return hit.r;
    try {
      const r = await ask("POST", "/auth/level", { user: id, app });
      people.set(id, { at: Date.now(), r });
      return r;
    } catch {
      if (hit?.r.ok && age < 43200000) return hit.r;
      return { ok: false, down: true };
    }
  }

  const tokenOf = (req, c) => new RegExp(`(?:^|;\\s*)${c.cookie}=([\\w-]{20,})`).exec(req.headers.cookie || "")?.[1] || null;
  const isHttps = (req, c) => req.headers["x-forwarded-proto"] === "https" || under(hostOf(req), c.cookieDomain);
  const urlOf = (req) => new URL(req.originalUrl || req.url, "http://app");
  function cookie(req, c, name, value, maxAge, http = true) {
    const parts = [`${name}=${value}`, "Path=/", "SameSite=Lax", `Max-Age=${maxAge}`];
    if (http) parts.push("HttpOnly");
    if (under(hostOf(req), c.cookieDomain)) parts.push(`Domain=${c.cookieDomain}`);
    if (isHttps(req, c)) parts.push("Secure");
    return parts.join("; ");
  }
  /** Home, as this browser reaches it: its public address for a public name, else on the address the app was asked on
   *  (Home is on the same machine), else the NAS's LAN or Tailscale address (the app is on another machine). */
  function homeFor(req, c) {
    const h = hostOf(req);
    if (c.public && under(h, c.cookieDomain)) return c.public;
    if (loopback(homeHost)) return `http://${bracket(h)}:${c.port}`;
    return `http://${bracket(tailscale(h) && c.tailscale ? c.tailscale : c.lan)}:${c.port}`;
  }
  const hostOk = (req, c) => { const h = hostOf(req); return !!h && (isIp(h) || h === "localhost" || /\.(ts\.net|local)$/.test(h) || under(h, c.cookieDomain) || names.has(h)); };
  function originOk(req) {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return true;
    if (req.headers["sec-fetch-site"] === "cross-site") return false;
    const o = req.headers.origin;
    if (!o) return true; // not a browser
    try { return new URL(o).host === String(req.headers.host).toLowerCase(); } catch { return false; }
  }
  const wants = (req, url) => (needs ? Number(needs(req, url)) || 0 : open.some((p) => (p instanceof RegExp ? p.test(url.pathname) : p === url.pathname)) ? 0 : 1);
  const navigating = (req) => req.method === "GET" && (req.headers["sec-fetch-mode"] === "navigate" || (!req.headers["sec-fetch-mode"] && /text\/html/.test(req.headers.accept || "")));

  /** Who this is: { who } to go on, or { deny } with why: "host", "origin", "login", "level", "down". Sends nothing. */
  async function decide(req) {
    const c = await config(), url = urlOf(req);
    if (!hostOk(req, c)) return { deny: "host" };
    if (!originOk(req)) return { deny: "origin" };
    const need = wants(req, url);
    if (machine && (await machine(req))) return { who: { machine: true } };
    const token = tokenOf(req, c);
    const r = token ? await whose(token) : { ok: false };
    if (r.ok && r.rank >= Math.max(need, 1)) return { who: { user: r.user, level: r.level, rank: r.rank, admin: !!r.user.admin } };
    if (need === 0) return { who: { open: true, ...(r.ok && { user: r.user }) } };
    if (r.down) return { deny: "down" };
    return { deny: r.ok ? "level" : "login", user: r.user };
  }

  function answer(req, res, c, d) {
    const text = (code, msg, headers = {}) => { res.writeHead(code, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers }); res.end(msg); };
    const json = (code, body) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); };
    const html = (code, body) => { res.writeHead(code, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="background:#0e0f12;color:#ecedef;font:15px/1.5 system-ui;padding:40px 20px;text-align:center"><style>a{color:#e8663b}</style>${body}`); };
    const base = homeFor(req, c), nav = navigating(req);
    const here = `${isHttps(req, c) ? "https" : "http"}://${req.headers.host}${req.originalUrl || req.url}`;
    const login = `${base}/auth/go?return=${encodeURIComponent(here)}`;
    if (d.deny === "host") return text(421, "This app doesn't answer to that name.");
    if (d.deny === "origin") return text(403, "Not from another site's page.");
    if (d.deny === "down") return nav ? html(503, `<p>Home's login isn't answering, so this can't check who you are.</p><p><a href="">Try again</a></p>`) : json(503, { error: "Home's login isn't answering." });
    if (d.deny === "level") return nav ? html(403, `<p>${esc(d.user.name)} has no access to this app.</p><p><a href="${esc(base)}/">Home</a> · <a href="/_home/logout">Sign out</a></p>`) : json(403, { error: "No access to this app." });
    if (!nav) return json(401, { error: "Sign in first.", login });
    // sent to the login a moment ago and back without a sign-in that counts here: say so instead of going round again
    if (/(?:^|;\s*)home_try=1/.test(req.headers.cookie || "")) return html(401, `<p>Signing in didn't carry over to this app.</p><p><a href="${esc(login)}">Try again</a></p>`);
    res.writeHead(302, { Location: login, "Cache-Control": "no-store", "Set-Cookie": cookie(req, c, "home_try", "1", 15) });
    res.end();
  }

  /** Home's own corners of the app: the way back from the login, signing out, who's signed in. */
  async function own(req, res, c, url) {
    const text = (code, msg) => { res.writeHead(code, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }); res.end(msg); };
    if (!hostOk(req, c)) return text(421, "This app doesn't answer to that name.");
    if (!originOk(req)) return text(403, "Not from another site's page.");
    if (url.pathname === "/_home/session") {
      // back from Home's login with a one-time code: traded for a key of this host's own
      const r = await ask("POST", "/auth/exchange", { code: url.searchParams.get("code") || "" }).catch(() => ({ ok: false }));
      if (!r.ok) return text(400, "That sign-in link has been used or is too old. Open the app again.");
      res.writeHead(302, { Location: r.to?.startsWith("/") && !r.to.startsWith("//") ? r.to : "/", "Cache-Control": "no-store", "Set-Cookie": [cookie(req, c, c.cookie, r.token, r.maxAge), cookie(req, c, "home_try", "", 0)] });
      return res.end();
    }
    if (url.pathname === "/_home/login") {
      // a sign-in link, for an app where signing in is optional: to Home's login and back to ?to= (a path of this app)
      const to = url.searchParams.get("to") || "/";
      const back = to.startsWith("/") && !to.startsWith("//") && !to.includes("\\") ? to : "/";
      const here = `${isHttps(req, c) ? "https" : "http"}://${req.headers.host}${back}`;
      res.writeHead(302, { Location: `${homeFor(req, c)}/auth/go?return=${encodeURIComponent(here)}`, "Cache-Control": "no-store" });
      return res.end();
    }
    const token = tokenOf(req, c);
    if (url.pathname === "/_home/logout") {
      if (token) { seen.delete(token); await ask("POST", "/auth/revoke", { token }).catch(() => {}); }
      res.writeHead(302, { Location: `${homeFor(req, c)}/login`, "Cache-Control": "no-store", "Set-Cookie": cookie(req, c, c.cookie, "", 0) });
      return res.end();
    }
    if (url.pathname === "/_home/me") {
      const r = token ? await whose(token) : { ok: false };
      res.writeHead(r.ok ? 200 : 401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify(r.ok ? { user: r.user, level: r.level, rank: r.rank, home: homeFor(req, c) } : { user: null, home: homeFor(req, c) }));
    }
    text(404, "not found");
  }

  async function guard(req, res) {
    const c = await config(), url = urlOf(req);
    if (url.pathname.startsWith("/_home/")) { await own(req, res, c, url); return null; }
    const d = await decide(req);
    if (d.who) return d.who;
    answer(req, res, c, d);
    return null;
  }
  guard.peek = async (req) => (await decide(req)).who || null;
  guard.person = person;
  guard.express = () => (req, res, next) => guard(req, res).then((who) => { if (who) { req.who = who; next(); } }, next);
  return guard;
}
