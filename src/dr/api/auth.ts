// DR's TV login: the OAuth device flow (RFC 8628). The TV shows a code, the
// user approves it on a phone at dr.dk/aktiver, and the tokens are stored on
// the TV only. It uses login-legacy.dr.dk, as login.dr.dk's certificate chain
// is not trusted by the TV.
//
// A login lasts until the user logs out: tokens are renewed well before they
// expire (at start, hourly while the app runs, and after a 401). A renewal
// that fails on the network keeps the session for the next try; only DR
// refusing the refresh token ends it.
//
// DR gives a new refresh token with every refresh and uses up the one before
// it: the new one is stored as it comes, and the app does not start itself
// again while one is on its way (restartApp).
//
// The login itself (the refresh token) is good for both of DR's backends; the
// catalogue tokens made from it belong to the backend that made them. A session
// stored by the other backend keeps its login and gets new tokens at the start.
//
// Another profile of the account is changed to as DR's own TV app renews its
// tokens during a change: a fresh login token exchanged for the profile's. DR
// makes an account's token into a profile's only once, then refuses it.
//
// More than one DR account can be logged in on the device. One is in use; the others rest beside it, each with
// its login, and are changed to without a new code. A resting login asks DR nothing: its tokens are used as
// they are while they last, and are made anew through its login when it is changed to after that.

import { backend, madeHere } from './backend.js';
import { segmentsFrom, short } from './params.js';
import { errorBody, getJson, HttpError, NO_ANSWER, postForm, postJson, sendRequest } from '../../core/http.js';
import { load, save } from '../../core/store.js';

var OIDC = 'https://login-legacy.dr.dk/oidc';
/** OAuth client id of DR's TV login */
var CLIENT_ID = '65c09e7c9e45093875c29879';
var SCOPE = 'openid offline_access profile email roles tracking';
var DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
/** DR issues catalogue tokens per device type; this is the TV type */
var DEVICE = 'hbbtv';
/** A token is renewed when half its lifetime, or at most this, is left */
var RENEW_MAX_MS = 10 * 60 * 60 * 1000;
var KEEP_ALIVE_MS = 60 * 60 * 1000;
/** RFC 8628: wait 5 s more after each slow_down */
var SLOW_DOWN_MS = 5000;
/** After DR refused to make tokens, the next renewal waits this long; after no answer, this long */
var REFUSED_MS = 5 * 60 * 1000;
var NO_ANSWER_MS = 10 * 1000;
/** The account's profiles are not asked for again within this */
var PROFILES_MS = 10 * 60 * 1000;
/** No more accounts than this are logged in on a device: the logo's list has room for no more */
var MAX_ACCOUNTS = 6;
/** A resting account's tokens are used as they are when they last this much longer */
var LASTS_MS = 5 * 60 * 1000;

export interface DeviceCode {
    deviceCode: string;
    /** What the user types, e.g. "ABCD-EFGH" */
    userCode: string;
    /** Where they type it (dr.dk/aktiver) */
    uri: string;
    /** The same address with the code filled in (for a QR code) */
    uriComplete: string;
    expiresAt: number;
    intervalMs: number;
}

export interface Token {
    value: string;
    issued: number;
    expires: number;
    refreshable: boolean;
}

export interface Session {
    /** Renews the login itself (OIDC) */
    refreshToken: string;
    /** DR's catalogue tokens: the account, and its profile */
    account: Token | null;
    profile: Token | null;
    profileId: string;
    /** The profile's name as DR shows it ('' until known) */
    name: string;
    /** The backend the tokens are from (none: the old one) */
    api?: 'new' | 'old';
    /** The segments of a profile the viewer changed to (none: no profile was chosen, DR's own is in use) */
    segments?: string[];
    /** The account's profiles as DR last listed them */
    profiles?: Profile[];
    /** The DR account the login is for, as DR's login names it (none: a login made before that was kept) */
    user?: string;
}

/** A profile of the account */
export interface Profile {
    id: string;
    name: string;
    segments: string[];
    /** DR wants the profile's PIN code before it may be used */
    pin: boolean;
}

interface RawAccount {
    profiles?: Array<{ id?: string; name?: string; segments?: string[]; pinEnabled?: boolean }>;
}

/** How a login changes other than by the viewer here: DR ended it, its tokens could not be made (the app goes
 * on without a login), or they came after all */
export type LoginChange = 'ended' | 'lost' | 'back';

/** Why waiting for the user ended without a login */
export type LoginFailure = 'expired' | 'denied' | 'cancelled' | 'failed';

interface RawDeviceCode {
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
}

interface RawOidcTokens {
    access_token: string;
    id_token: string;
    refresh_token?: string;
}

/** DR's catalogue tokens as /authorization/exchange and /refresh send them */
export interface RawToken {
    Token?: string;
    TokenType?: string;
    Expires?: string;
    IsRefreshable?: boolean;
    value?: string;
    type?: string;
    expirationDate?: string;
    refreshable?: boolean;
    profileId?: string;
    ProfileId?: string;
}

var session: Session | null = ownSession(load<Session>('session'));
/** The logins of the device's other accounts, the last used first */
var others: Session[] = resting(load<Session[]>('accounts'));
segmentsFrom(function () { return session ? session.segments : undefined; });
var renewing: Promise<void> | null = null;
var onChange: ((what: LoginChange) => void) | null = null;
/** Tokens could not be made: not asked for again before this time */
var retryAt = 0;
/** The app was told that the login has no tokens */
var lost = false;
/** DR's login server was asked for a new refresh token and the answer is not stored yet (null: none on its way) */
var rotating: Promise<void> | null = null;
/** When the account's profiles were last asked for */
var listedAt = 0;
/** Counts the changes of viewer (another account or profile, logged out): a request DR refused for its token is
 * sent again only for the viewer it was made for */
var viewer = 0;

/** A stored session as this backend's: one from the other backend keeps the login and loses its tokens. A profile
 * changed to is asked for here too (a children's profile is never widened to the account's own: one this backend
 * does not know gets no tokens); the account's list of profiles is this backend's to give */
function ownSession(stored: Session | null): Session | null {
    if (!stored || madeHere(stored.api)) {
        return stored;
    }
    var chosen = !!stored.segments;
    return {
        refreshToken: stored.refreshToken, account: null, profile: null, profileId: chosen ? stored.profileId : '', name: stored.name,
        api: backend.name, segments: chosen ? stored.segments : undefined, user: stored.user
    };
}

/** The stored logins of the other accounts, each as this backend's. The login in use, or another of its account,
 * is not one of them: a change of account writes the one that rests among them before it takes it out of use,
 * and takes the one that came into use out of them last */
function resting(stored: Session[] | null): Session[] {
    var out: Session[] = [];
    for (var i = 0; stored instanceof Array && i < stored.length; i++) {
        var s = ownSession(stored[i]);
        if (s && s.refreshToken && !(session && (session.refreshToken === s.refreshToken || sameAccount(session, s)))) {
            out.push(s);
        }
    }
    return out;
}

export function profileToken(): string | null {
    return session && session.profile ? session.profile.value : null;
}

export function accountToken(): string | null {
    return session && session.account ? session.account.value : null;
}

/** With a login. One whose tokens are still to be made counts (its requests wait for them); one they could not
 * be made for does not, till they come */
export function isLoggedIn(): boolean {
    return !!session && (!!session.profile || !lost);
}

/** Whether DR is asked as the profile in use: with a login, or as a children's profile whose tokens could not be
 * made (then without them): a child is never asked for as a viewer without a login, whose catalogue is the adults' */
export function asProfile(): boolean {
    return isLoggedIn() || kidsHome() !== '';
}

/** The login for DR's API (none when logged out) */
export function authHeaders(): { [name: string]: string } | undefined {
    return bearer(profileToken());
}

function bearer(token: string | null): { [name: string]: string } | undefined {
    return token ? { Authorization: 'Bearer ' + token } : undefined;
}

/** GET JSON with the login. After a 401 the login is renewed and the
 * request tried once more. */
export function getWithLogin<T>(url: string): Promise<T> {
    return withRenew(function () { return getJson<T>(url, 10000, authHeaders()); });
}

/** GET JSON with the account token (DR's video lookups want that one) */
export function getWithAccount<T>(url: string): Promise<T> {
    return withRenew(function () { return getJson<T>(url, 10000, bearer(accountToken())); });
}

function withRenew<T>(request: () => Promise<T>): Promise<T> {
    if (session && !session.profile && !lost) {
        // A login without its tokens (it came from DR's other backend): they are made first
        return renew().then(function () {
            if (!session || !session.profile) {
                // They could not be: the request was made for a login, and DR would refuse it
                throw { status: 401, url: '', message: 'no login', body: '' } as HttpError;
            }
            return sent(request);
        });
    }
    if (lost) {
        // Without a login for now: the tokens are asked for again beside the request, not before it
        renew();
    }
    return sent(request);
}

/** After a 401 the login is renewed and the request tried once more, for the viewer it was made for alone: with
 * another one's token it would land in their lists */
function sent<T>(request: () => Promise<T>): Promise<T> {
    var asker = viewer;
    return request().then(null, function (e: HttpError) {
        if (e.status !== 401 || !session || viewer !== asker) {
            throw e;
        }
        return renew().then(function () {
            if (viewer !== asker) {
                throw e;
            }
            return request();
        });
    });
}

/** PUT or DELETE with the login (renewed once after a 401, like getWithLogin) */
export function sendWithLogin(method: string, url: string): Promise<void> {
    return withRenew(function () { return sendRequest(method, url, authHeaders()); });
}

/** PUT with the login. True when DR's reply has a body (the shared sender hands no reply back) */
export function putWithLogin(url: string): Promise<boolean> {
    return withRenew(function () {
        var headers = authHeaders();
        return new Promise<boolean>(function (resolve, reject) {
            var xhr = new XMLHttpRequest();
            xhr.open('PUT', url, true);
            xhr.timeout = 10000;
            for (var name in headers) {
                xhr.setRequestHeader(name, headers[name]);
            }
            xhr.onload = function () {
                if (xhr.status >= 200 && xhr.status < 300) {
                    resolve(!!xhr.responseText);
                } else {
                    reject({ status: xhr.status, url: url, message: 'HTTP ' + xhr.status, body: xhr.responseText } as HttpError);
                }
            };
            xhr.onerror = function () {
                reject({ status: 0, url: url, message: NO_ANSWER, body: '' } as HttpError);
            };
            // (as core/http.ts says the two apart)
            xhr.ontimeout = function () {
                reject({ status: 0, url: url, message: 'timeout', body: '' } as HttpError);
            };
            xhr.send(null);
        });
    });
}

export function profileName(): string {
    return session ? session.name || '' : '';
}

/** Ask DR for the profile's name (after logging in) */
export function loadProfileName(): Promise<string> {
    var token = profileToken();
    if (!token) {
        return Promise.resolve('');
    }
    var asker = viewer;
    return getJson<{ name?: string }>(backend.login + '/account/profile?' + short(true), 10000, bearer(token)).then(function (p) {
        // (for the viewer asked for: not another account or profile changed to meanwhile)
        if (session && viewer === asker && p && p.name) {
            session.name = p.name;
            save('session', session);
        }
        return profileName();
    }, function () {
        return profileName();
    });
}

/** Logs the account in use out; the device's other accounts stay logged in */
export function logout(): void {
    session = null;
    viewer++;
    lost = false;
    save('session', null);
}

// ---- profiles

/** The account's profiles as DR last listed them (none known: none) */
export function profiles(): Profile[] {
    return (session && session.profiles) || [];
}

/** The id of the profile in use: the one changed to, else the one DR made the tokens for ('' : not known) */
export function profileInUse(): string {
    return session ? profileIn(session) : '';
}

function profileIn(s: Session): string {
    return s.profileId || profileOf(s.profile);
}

/** The claims of a token (none when they cannot be read) */
function claims(jwt: string): { profile_id?: string; sub?: string } {
    var part = jwt.split('.')[1] || '';
    try {
        return JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/') + '===='.slice(part.length % 4 || 4))) || {};
    } catch (e) {
        return {};
    }
}

/** The profile a token of DR's is for, as its claims say ('' when they cannot be read) */
function profileOf(token: Token | null): string {
    return token ? claims(token.value).profile_id || '' : '';
}

/** Whether logins a and b are of one DR account: as DR's login names it; where a login does not say (one made
 * before that was kept), by b's profile being one of a's */
function sameAccount(a: Session, b: Session): boolean {
    if (a.user && b.user) {
        return a.user === b.user;
    }
    var id = profileIn(b);
    return !!id && (profileIn(a) === id || (a.profiles || []).some(function (p) { return p.id === id; }));
}

/** Asks DR for the account's profiles and keeps them with the login, at most every PROFILES_MS. DR's old backend
 * lists none: there the name of the profile in use is asked for, while it is not known */
export function listProfiles(): void {
    var s = session;
    if (!s || !s.account || Date.now() - listedAt < PROFILES_MS) {
        return;
    }
    listedAt = Date.now();
    if (backend.name !== 'new') {
        if (!s.name) {
            loadProfileName();
        }
        return;
    }
    var asker = viewer;
    getWithAccount<RawAccount>(backend.login + '/account?' + short(true)).then(function (raw) {
        // (for the viewer asked for: not another one changed to meanwhile)
        var now = session;
        if (!now || viewer !== asker) {
            listedAt = 0;
            return;
        }
        var listed = now.profiles = (raw.profiles || []).filter(function (p) { return !!p.id; }).map(function (p) {
            return { id: p.id || '', name: p.name || '', segments: p.segments || [], pin: !!p.pinEnabled };
        });
        // (and the name of the one in use, as DR has it now)
        var using = profileInUse();
        for (var i = 0; i < listed.length; i++) {
            if (listed[i].id === using && listed[i].name) {
                now.name = listed[i].name;
            }
        }
        save('session', now);
    }, function () {
        listedAt = 0;
    });
}

/** Changes to profile p and keeps its tokens with the login (the screens are the caller's to build again). It
 * takes a renewal's place: both use up the refresh token, and the session either keeps would make the other's
 * answer one for a session gone. Resolves whether the viewer changed: not when p is in use by then (picked again
 * while its change was on its way) or is not the account's (another account came into use meanwhile), nor when
 * the login was left meanwhile. Rejects when DR made no tokens for p */
export function useProfile(p: Profile): Promise<boolean> {
    if (renewing) {
        return renewing.then(function () { return useProfile(p); });
    }
    var s = session;
    if (!s) {
        return Promise.reject('no login');
    }
    if (profileIn(s) === p.id || !profiles().some(function (q) { return q.id === p.id; })) {
        return Promise.resolve(false);
    }
    var change = viaLogin(s, p).then(function (next) {
        if (session !== s) {
            return false;
        }
        viewer++;
        keep(next);
        return true;
    });
    renewing = change.then(changed, changed);
    return change;
}

function changed(): void {
    renewing = null;
}

/** Takes the session DR made for login s into use, unless s is no longer the one in use (logged out meanwhile) */
function used(s: Session): (next: Session) => void {
    return function (next: Session) {
        if (session === s) {
            keep(next);
        }
    };
}

// ---- several accounts

/** The device's other accounts (their logins), the last used first */
export function accounts(): Session[] {
    return others;
}

/** Whether one more account can be logged in here */
export function roomForAccount(): boolean {
    return others.length + (session ? 1 : 0) < MAX_ACCOUNTS;
}

/** Changes to another account logged in on this device (the screens are the caller's to build again). Its tokens
 * are used as they are while they last, and DR is asked nothing; after that they are made anew through its login
 * first, in a renewal's place, as at a change of profile. Resolves whether the viewer changed: not when to is in
 * use by then (picked again while its change was on its way). Rejects when its tokens could not be made; DR no
 * longer taking that login, it is forgotten too (accounts() has it no more) */
export function useAccount(to: Session): Promise<boolean> {
    if (renewing) {
        return renewing.then(function () { return useAccount(to); });
    }
    if (others.indexOf(to) === -1) {
        return session && sameAccount(session, to) ? Promise.resolve(false) : Promise.reject('no such login');
    }
    var now = Date.now();
    var gone = function (s: Session) { return s === to; };
    if (to.profile && to.account && to.profile.expires - now > LASTS_MS && to.account.expires - now > LASTS_MS) {
        bring(to, gone);
        renewIfDue();
        return Promise.resolve(true);
    }
    var change = viaLogin(to).then(function (fresh) {
        bring(fresh, gone);
        return true;
    });
    renewing = change.then(changed, changed);
    return change;
}

/** Login next comes into use, and the one in use till now rests with the others, first; gone: the others that
 * next takes the place of. A stop between the writes loses no login: the one that rests is written among the
 * others before it is taken out of use, and those gone are taken out last (resting() leaves the login in use out
 * of the others at the next start) */
function bring(next: Session, gone: (s: Session) => boolean): void {
    if (session) {
        others.unshift(session);
        save('accounts', others);
    }
    // (another account's profiles are not this one's: they are asked for at the next look)
    listedAt = 0;
    // (the caller builds the screens again: no word of a login that came back)
    lost = false;
    viewer++;
    keep(next);
    forget(gone);
}

/** The others gone names are forgotten */
function forget(gone: (s: Session) => boolean): void {
    others = others.filter(function (s) { return !gone(s); });
    save('accounts', others);
}

/** A new login comes into use, and the one in use till now rests with the others; a login the device already had
 * for the new one's account gives way to it. False, and nothing changes (the profile chosen for it stays), when
 * it is the account in use that logged in again */
function added(fresh: Session): boolean {
    if (session && session.profile && sameAccount(session, fresh)) {
        return false;
    }
    bring(fresh, function (s) { return sameAccount(s, fresh); });
    // Its name (the accounts are told apart by it), with the account's profiles where DR lists them
    listProfiles();
    return true;
}

/** Runs act once no renewal or change is under way: either would answer for a session no longer in use */
function idle<T>(act: () => T): Promise<T> {
    return renewing ? renewing.then(function () { return idle(act); }) : Promise.resolve(act());
}

/** Writes login s where it is kept: as the one in use, or among the others (one of neither: nowhere) */
function store(s: Session): void {
    if (s === session) {
        save('session', s);
    } else if (others.indexOf(s) !== -1) {
        save('accounts', others);
    }
}

/** DR no longer takes login s. The one in use: the app goes on without a login, and is told; one of the others
 * is forgotten */
function ended(s: Session): void {
    if (s === session) {
        logout();
        tell('ended');
    } else if (others.indexOf(s) !== -1) {
        forget(function (o) { return o === s; });
    }
}

/** A children's profile in use: DR's page for its universe, its home ('' for any other profile) */
export function kidsHome(): string {
    var segments = (session && session.segments) || [];
    return segments.indexOf('minisjang') !== -1 ? '/minisjang' : segments.indexOf('ramasjang') !== -1 ? '/ramasjang'
        : segments.indexOf('ultra') !== -1 ? '/ultra' : '';
}

/** Called when the login changes other than by the viewer here */
export function onLoginChange(callback: (what: LoginChange) => void): void {
    onChange = callback;
}

function tell(what: LoginChange): void {
    if (onChange) {
        onChange(what);
    }
}

// ---- logging in

export function startLogin(): Promise<DeviceCode> {
    return postForm<RawDeviceCode>(OIDC + '/device/authorize', { client_id: CLIENT_ID, scope: SCOPE })
        .then(function (raw) { return toDeviceCode(raw, Date.now()); });
}

/** Poll until the user has approved the code (or it ran out, or was denied). The login then comes into use, and
 * the one in use till then rests with the device's other accounts. Resolves false when it was the account in use
 * that logged in again: nothing changed */
export function waitForLogin(code: DeviceCode, cancelled: () => boolean): Promise<boolean> {
    return new Promise<boolean>(function (resolve, reject) {
        var interval = code.intervalMs;
        var poll = function () {
            if (cancelled()) {
                reject('cancelled' as LoginFailure);
                return;
            }
            if (Date.now() > code.expiresAt) {
                reject('expired' as LoginFailure);
                return;
            }
            postForm<RawOidcTokens>(OIDC + '/token', { grant_type: DEVICE_GRANT, device_code: code.deviceCode, client_id: CLIENT_ID })
                .then(function (oidc) {
                    return exchange(oidc, '', null).then(function (fresh) {
                        return idle(function () { return added(fresh); });
                    }).then(resolve);
                }, function (e: HttpError) {
                    var body = errorBody<{ error?: string }>(e);
                    var step = pollStep(e.status === 0 ? 'network' : (body && body.error) || '');
                    if (step === 'wait' || step === 'slower') {
                        if (step === 'slower') {
                            interval += SLOW_DOWN_MS;
                        }
                        setTimeout(poll, interval);
                    } else {
                        reject(step);
                    }
                }).then(null, function () {
                    reject('failed' as LoginFailure);
                });
        };
        setTimeout(poll, interval);
    });
}

/** What a token-endpoint error means while the code awaits approval. DR
 * answers authorization_pending while waiting, and invalid_grant for a code
 * that can no longer be used (approved with another account, used up),
 * which needs a new code. */
export function pollStep(error: string): 'wait' | 'slower' | LoginFailure {
    switch (error) {
        case 'authorization_pending':
        case 'network':
            return 'wait';
        case 'slow_down':
            return 'slower';
        case 'expired_token':
        case 'invalid_grant':
            return 'expired';
        case 'access_denied':
            return 'denied';
    }
    return 'failed';
}

export function toDeviceCode(raw: RawDeviceCode, now: number): DeviceCode {
    return {
        deviceCode: raw.device_code,
        userCode: raw.user_code,
        uri: raw.verification_uri,
        uriComplete: raw.verification_uri_complete || raw.verification_uri,
        expiresAt: now + (raw.expires_in || 600) * 1000,
        intervalMs: (raw.interval || 5) * 1000
    };
}

/** DR's catalogue tokens for a login token, as the session they make. from: the login they renew or change (the
 * account's profiles, and the chosen profile's name and segments, carry over); none: a new login, which takes
 * nothing of a session before. to: the profile changed to. Rejects, as DR refusing it, when a profile was asked
 * for and DR made no tokens for it: DR answers a profile it does not know (one deleted, or the other backend's)
 * with the account's own */
function exchange(oidc: RawOidcTokens, profileId: string, from: Session | null, to?: Profile): Promise<Session> {
    var body: { [key: string]: unknown } = { accessToken: oidc.access_token, identityToken: oidc.id_token, scopes: ['Catalog'], device: DEVICE };
    if (profileId) {
        body.userProfileId = profileId;
    }
    return postJson<RawToken[] | RawToken>(backend.login + '/authorization/exchange', body).then(function (raw) {
        var tokens = toTokens(raw, Date.now());
        var made = tokens.profileId || profileOf(tokens.profile);
        if (profileId && (!tokens.profile || (made && made !== profileId))) {
            throw { status: 403, url: '', message: 'no token', body: '' } as HttpError;
        }
        return {
            refreshToken: oidc.refresh_token || (from ? from.refreshToken : ''), account: tokens.account, profile: tokens.profile,
            profileId: tokens.profileId || profileId, name: to ? to.name : from ? from.name : '', api: backend.name,
            segments: to ? to.segments : profileId && from ? from.segments : undefined, profiles: from ? from.profiles : undefined,
            user: claims(oidc.id_token || '').sub || (from ? from.user : undefined)
        };
    });
}

/** DR's token list, in either field spelling (PascalCase or camelCase) */
export function toTokens(raw: RawToken[] | RawToken, now: number): { account: Token | null; profile: Token | null; profileId: string } {
    var list = raw instanceof Array ? raw : [raw];
    var out = { account: null as Token | null, profile: null as Token | null, profileId: '' };
    for (var i = 0; i < list.length; i++) {
        var r = list[i];
        var value = r.Token || r.value;
        if (!value) {
            continue;
        }
        var expires = Date.parse(r.Expires || r.expirationDate || '');
        var token: Token = {
            value: value,
            issued: now,
            expires: isNaN(expires) ? now + RENEW_MAX_MS : expires,
            refreshable: r.IsRefreshable === true || r.refreshable === true
        };
        if ((r.TokenType || r.type) === 'UserProfile') {
            out.profile = token;
            out.profileId = r.profileId || r.ProfileId || '';
        } else {
            out.account = token;
        }
    }
    return out;
}

// ---- staying logged in

/** Renew at start and every hour while the app runs */
export function keepAlive(): void {
    renewIfDue();
    setInterval(renewIfDue, KEEP_ALIVE_MS);
}

/** Renew now (e.g. after a 401); resolves when done or when renewal failed */
export function renew(): Promise<void> {
    if (!session || (!renewing && Date.now() < retryAt)) {
        return Promise.resolve();
    }
    if (!renewing) {
        renewing = renewNow().then(function () {
            renewed(0);
        }, function (e: HttpError) {
            renewed(e && e.status ? REFUSED_MS : NO_ANSWER_MS);
        });
    }
    return renewing;
}

/** wait: the renewal made no tokens, and the next one waits this long (0: it made them) */
function renewed(wait: number): void {
    renewing = null;
    var without = !!session && !session.profile;
    // Not asked for again at once: every request DR refuses for its tokens, or that lacks them, would start a
    // renewal
    if (wait || without) {
        retryAt = Date.now() + (wait || NO_ANSWER_MS);
    }
    // Without any: the app goes on without a login till they can be made
    if (without && !lost) {
        lost = true;
        tell('lost');
    }
}

/** Starts the app again. DR has used up the stored refresh token once a new one is asked for: an answer on its
 * way is stored first (the login were lost else), and may, when given, is asked after it */
export function restartApp(may?: () => boolean): void {
    if (rotating) {
        rotating.then(function () { restartApp(may); });
    } else if (!may || may()) {
        window.location.reload();
    }
}

function landed(): void {
    rotating = null;
}

export function needsRenew(token: Token | null, now: number): boolean {
    if (!token) {
        return true;
    }
    var margin = Math.min(RENEW_MAX_MS, (token.expires - token.issued) / 2);
    return token.expires - now < margin;
}

function renewIfDue(): void {
    if (session && (needsRenew(session.profile, Date.now()) || needsRenew(session.account, Date.now()))) {
        renew();
    }
}

/** DR's own token refresh, as each backend wants it asked: the new one is told which token it is */
function refreshToken(token: Token, type: string): Promise<RawToken[] | RawToken> {
    var body: { [key: string]: string } = { token: token.value };
    if (backend.name === 'new') {
        body.cookieType = type;
    }
    return postJson<RawToken[] | RawToken>(backend.login + '/authorization/refresh', body);
}

/** First DR's own token refresh; if DR will not, a fresh login token and a new exchange. Rejects when neither
 * made tokens */
function renewNow(): Promise<void> {
    var s = session as Session;
    var asked: Promise<RawToken[] | RawToken>[] = [];
    if (s.profile && s.profile.refreshable) {
        asked.push(refreshToken(s.profile, 'UserProfile'));
    }
    if (s.account && s.account.refreshable) {
        asked.push(refreshToken(s.account, 'UserAccount'));
    }
    return Promise.all(asked).then(function (replies) {
        var fresh: Session = {
            refreshToken: s.refreshToken, account: s.account, profile: s.profile, profileId: s.profileId, name: s.name, api: backend.name,
            segments: s.segments, profiles: s.profiles, user: s.user
        };
        for (var i = 0; i < replies.length; i++) {
            var got = toTokens(replies[i], Date.now());
            fresh.account = got.account || fresh.account;
            fresh.profile = got.profile || fresh.profile;
        }
        // Either token still due (not refreshable, or missing from DR's reply): a new exchange
        if (!asked.length || needsRenew(fresh.profile, Date.now()) || needsRenew(fresh.account, Date.now())) {
            throw 'not renewed';
        }
        if (session === s) {
            keep(fresh);
        }
    }).then(null, function () {
        // Logged out meanwhile: nothing left to renew
        if (session !== s) {
            return undefined;
        }
        return viaLogin(s).then(used(s));
    });
}

/** A fresh login token from DR for login s, exchanged for its catalogue tokens: the session they make, for profile
 * to, else for the one s uses. DR no longer taking the login, it is ended */
function viaLogin(s: Session, to?: Profile): Promise<Session> {
    var answer = postForm<RawOidcTokens>(OIDC + '/token', { grant_type: 'refresh_token', refresh_token: s.refreshToken, client_id: CLIENT_ID })
        .then(function (oidc) {
            // Stored at once: an exchange that fails now does not lose the login
            if (oidc.refresh_token) {
                s.refreshToken = oidc.refresh_token;
                store(s);
            }
            return oidc;
        });
    rotating = answer.then(landed, landed);
    return answer.then(function (oidc) {
        return exchange(oidc, to ? to.id : s.profileId, s, to);
    }, function (e: HttpError) {
        var body = errorBody<{ error?: string }>(e);
        // DR no longer accepts this login (password changed, device removed). Any other trouble, or no
        // answer: the login is kept and a later renewal tries again
        if (body && body.error === 'invalid_grant') {
            ended(s);
        }
        throw e;
    });
}

function keep(next: Session): void {
    session = next;
    save('session', next);
    retryAt = 0;
    if (lost && next.profile) {
        lost = false;
        tell('back');
    }
}
