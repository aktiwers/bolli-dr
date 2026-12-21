// DR's catalogue has two backends: the one its own apps use now (api.drtv-platform.dr.dk) and the one before it
// (dr-massive.com), which still answers but gets no new programmes. The app uses the new one and keeps the old
// one as its fallback. Ids, tokens and some paths differ between the two, so one start of the app uses one of
// them throughout: changing means starting again (api/fallback.ts does that when a backend stops answering).
//
// webOS TV 1.x-2.x's old engine is the other way round. The new backend refuses its connection over https and
// answers it over http, and the new backend's pictures come over https alone: there the app uses the old
// backend for as long as it answers, and the new one, without pictures, is its fallback.

import { oldEngine } from '../../core/platform.js';
import { load, save } from '../../core/store.js';

export interface Backend {
    name: 'new' | 'old';
    /** Requests without a login */
    api: string;
    /** Requests with a login (the old backend: past its CDN) */
    login: string;
    /** What DR calls a viewer without a login */
    anon: string;
    /** The country, for requests that do not carry the long parameter set ('' where DR does not ask for it) */
    geo: string;
    /** It lets the browser keep an answer to a request with the login for a minute (the old one: not at all) */
    kept: boolean;
    /** The best picture a title's streams are asked for in: the new backend has 4K for some titles, the old one
     * gives its 1080p streams whatever is asked */
    best: string;
}

export var NEW_API = (oldEngine() ? 'http' : 'https') + '://api.drtv-platform.dr.dk/api';
var NEW: Backend = {
    name: 'new', api: NEW_API, login: NEW_API, anon: 'Anonymous2', geo: '&geoLocation=dk', kept: true, best: 'HD-4K'
};
var OLD: Backend = {
    name: 'old', api: 'https://production-cdn.dr-massive.com/api', login: 'https://production.dr-massive.com/api',
    anon: 'Anonymous', geo: '', kept: false, best: 'HD-1080'
};
/** The backend the app uses while it answers; the other one is its fallback */
var WANTED = oldEngine() ? OLD : NEW;

/** What is stored (nothing: the wanted backend): the backend the app changed to, or the old one by the viewer's
 * choice (fixed) */
interface Choice {
    name: 'new' | 'old';
    fixed?: boolean;
    /** When the app last changed backend by itself */
    at?: number;
}

/** The app leaves a backend that does not answer at most this often: two that both fail now and then must not
 * send it back and forth without a pause */
var LEAVE_MS = 60 * 1000;
/** On the fallback the app looks for the wanted backend again only after this long: one that fails now and then
 * would else have the app start again on it each time it answers */
var RETURN_MS = 10 * 60 * 1000;

var choice: Choice | null = load<Choice>('backend');

/** The backend of this start */
export var backend: Backend = choice ? (choice.name === 'old' ? OLD : NEW) : WANTED;

export function otherBackend(): Backend {
    return backend === NEW ? OLD : NEW;
}

/** What Indstillinger shows: the app chooses (the wanted one, the other one while that does not answer), or
 * the viewer wants the old one */
export function backendPick(): 'auto' | 'old' {
    return choice && choice.fixed ? 'old' : 'auto';
}

/** The viewer's choice. True when the app has to start again for it: one start uses one backend throughout.
 * The choice already made changes nothing (on the fallback, "auto" again would start the app on the backend
 * that just failed) */
export function pickBackend(pick: 'auto' | 'old'): boolean {
    if (pick === backendPick()) {
        return false;
    }
    choice = pick === 'old' ? { name: 'old', fixed: true } : null;
    save('backend', choice);
    return (choice ? OLD : WANTED) !== backend;
}

/** What the app stored (the login's tokens, the live channels) is this backend's. api: the backend named with
 * it; none: stored before the app knew two, so the old one's */
export function madeHere(api?: string): boolean {
    return (api || 'old') === backend.name;
}

/** On the fallback because the wanted backend did not answer (not by the viewer's choice) */
export function fellBack(): boolean {
    return backend !== WANTED && !(choice && choice.fixed);
}

/** The app's last change of backend by itself is ms ago or more. A time after now was stored while the TV's
 * clock was wrong and counts as long ago: the app would else be held where it is till the clock gets there */
function changedBefore(now: number, ms: number): boolean {
    var since = now - ((choice && choice.at) || 0);
    return since < 0 || since >= ms;
}

/** This backend does not answer and the other one does: the app may change now (also from the viewer's choice:
 * nobody is left with a backend that is gone) */
export function mayLeave(now: number): boolean {
    return changedBefore(now, LEAVE_MS);
}

/** On the fallback: the app may look now whether the wanted backend answers again */
export function mayReturn(now: number): boolean {
    return fellBack() && changedBefore(now, RETURN_MS);
}

/** Stores the other backend as the one to use from the next start */
export function changeBackend(now: number): void {
    choice = { name: otherBackend().name, at: now };
    save('backend', choice);
}

/** For tests: the backend by name, as if stored */
export function useBackend(name: 'new' | 'old'): void {
    backend = name === 'old' ? OLD : NEW;
}
