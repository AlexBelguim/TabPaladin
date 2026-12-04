// Signing in with Home's login (HOME_LOGIN=1, where TabPaladin is hosted beside Home).
//
// home-guard.js is a copy of Home's guard/home-guard.mjs (named .js here: the image takes server/*.js). Home is where the home's people sign in for every app;
// who has TabPaladin, and whether as a user or an admin, is set there under People. TabPaladin then has no password
// of its own: no sign-in form, no password change, no accounts made here.
//
// What stays TabPaladin's is the session token. The app keeps one in the browser, the service worker uploads shares
// with it, and requests are Bearer-only on purpose (a cross-origin request can't ride on a browser's cookies). So
// Home's cookie is used for exactly one thing: POST /api/login/home, from the app's own page, trades it for an
// ordinary session of the person's account here. After that everything is as it was, with one addition: a session
// made this way is checked against Home (once a minute at most), so someone removed there, or no longer given
// TabPaladin, is signed out here too. MCP tokens and /llm share links are keys of their own and are not touched.
//
// Each person on Home is one account here (users.home_id), so everything kept per user id stays theirs: on a first
// visit Home's admin takes over the account that owns the data from before accounts were separated, anyone else the
// account of their own name, else a new one. Ids never change (clients stamp their copies with them).
import crypto from 'node:crypto';
import { homeGuard } from './home-guard.js';
import { insertUser, tenancyOwnerId, usernameClash, validateUsername } from './users.js';

export const HOME_LOGIN = process.env.HOME_LOGIN === '1';

const norm = (name) => String(name).normalize('NFKC').toLowerCase();

export function attachHomeLogin(app, { db, issueSession, userFor, serverId, hosts = [] }) {
    if (!HOME_LOGIN) return null;
    for (const table of ['users', 'sessions']) {
        if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = 'home_id'`).get()) db.exec(`ALTER TABLE ${table} ADD COLUMN home_id TEXT`);
    }
    // Nothing is refused by the guard here: the routes have their own token check. It reads Home's cookie for the
    // one route below, and answers its own pages under /_home/ (to Home's login and back, signing out).
    const guard = homeGuard({ app: 'tabpaladin', needs: () => 0, hosts: ['bookmarks.apsonater.win', ...hosts] });

    // a name this server takes: Home allows spaces, usernames here don't
    const fit = (name) => {
        const cleaned = String(name).trim().replace(/\s+/g, '.').replace(/[^\p{L}\p{N}._@-]/gu, '').slice(0, 60) || 'person';
        return validateUsername(cleaned).username || 'person';
    };
    const freeName = (name) => {
        const base = fit(name);
        for (let n = 1; ; n++) {
            const candidate = n === 1 ? base : `${base}.${n}`;
            if (!usernameClash(db, candidate)) return candidate;
        }
    };
    const roleOf = (rank) => (rank >= 2 ? 'admin' : 'user');

    /** The account of someone signed in on Home, made or taken over on their first visit. One transaction. */
    const accountOf = db.transaction((person, rank) => {
        let u = db.prepare('SELECT id, username, role FROM users WHERE home_id = ?').get(person.id);
        if (!u) {
            const owner = tenancyOwnerId(db);
            const free = db.prepare('SELECT id, username FROM users WHERE home_id IS NULL').all();
            const mine = (person.admin && owner !== null && free.find((r) => r.id === owner))
                || free.find((r) => norm(r.username) === norm(fit(person.name)));
            // no password works on a new one: there is no sign-in here to try it on
            const id = mine ? mine.id : insertUser(db, { username: freeName(person.name), passwordHash: `!home:${crypto.randomBytes(12).toString('hex')}`, role: roleOf(rank) }).id;
            db.prepare('UPDATE users SET home_id = ? WHERE id = ?').run(person.id, id);
            u = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(id);
            console.log(`[TabPaladin] ${person.name} is account ${u.id} (${u.username})${mine ? ', from before' : ', new'}`);
        }
        // The name is Home's, when this server can take it and nobody else has it (or had it: a deleted account's
        // name stays taken). Sessions go by name, so they move with it.
        const want = fit(person.name);
        if (want !== u.username) {
            const clash = usernameClash(db, want);
            if (!clash || norm(clash) === norm(u.username)) {
                db.prepare('UPDATE sessions SET username = ? WHERE username = ?').run(want, u.username);
                db.prepare('UPDATE users SET username = ? WHERE id = ?').run(want, u.id);
                u.username = want;
            }
        }
        syncRole(u, rank);
        return u;
    });

    // admin or user is Home's to say. The account that owns the data from before is never lowered here (as over
    // HTTP): it is Home's admin, and losing that on Home takes the whole sign-in away instead.
    function syncRole(u, rank) {
        const want = roleOf(rank);
        if (u.role === want || (want === 'user' && u.id === tenancyOwnerId(db))) return;
        db.prepare('UPDATE users SET role = ? WHERE id = ?').run(want, u.id);
        u.role = want;
    }

    // Home's own pages in the app: /_home/login?to=, /_home/logout, /_home/me, /_home/session
    app.use('/_home', (req, res, next) => { guard(req, res).then((who) => { if (who) res.status(404).type('text/plain').send('not found'); }, next); });

    // Home's cookie, traded for a session here. From the app's own page only: the guard refuses another site's
    // POST, and a browser doesn't send the cookie along with one anyway (SameSite).
    app.post('/api/login/home', async (req, res) => {
        try {
            const who = await guard.peek(req);
            if (!who) return res.status(403).json({ error: 'Not from here.' });
            if (!who.user || !who.rank) {
                return res.status(401).json({
                    error: who.user ? `${who.user.name} hasn't been given TabPaladin. An admin can add it on Home, under People.` : 'Sign in on Home first.',
                    signedInAs: who.user ? who.user.name : null,
                    login: '/_home/login'
                });
            }
            const account = accountOf(who.user, who.rank);
            const session = issueSession(account.username, who.user.id);
            res.json({ ok: true, username: account.username, user: userFor(account), serverId, home: true, ...session });
        } catch (e) {
            console.error('[TabPaladin] Sign-in through Home failed:', e);
            res.status(500).json({ error: 'Sign in failed.' });
        }
    });

    /**
     * After the token check: is this session still someone Home lets in? True for the legacy AUTH_TOKEN (a script's
     * key, not a person's sign-in). A session from before Home's login counts for nothing. While Home can't be
     * reached, a session it made keeps working: it was good when it was issued.
     */
    async function stillWelcome(req, token) {
        if (req.user.via !== 'session') return true;
        const s = db.prepare('SELECT home_id FROM sessions WHERE token = ?').get(token);
        if (!s || !s.home_id) {
            db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
            return false;
        }
        const p = await guard.person(s.home_id);
        if (p.down) return true;
        if (!p.ok || !p.rank) {
            db.prepare('DELETE FROM sessions WHERE home_id = ?').run(s.home_id);
            console.log(`[TabPaladin] ${req.user.username} signed out: no longer given TabPaladin on Home`);
            return false;
        }
        syncRole(req.user, p.rank);
        return true;
    }

    return { stillWelcome };
}
