// In-memory cache for API responses: each URL is fetched at most once per
// TTL, parallel requests share one download, and the parsed result is kept
// (not the raw JSON). DR's own Cache-Control is only 60 s, too short to avoid
// refetching on every screen change.

import { backend } from './backend.js';
import { getJson } from '../../core/http.js';

interface Entry {
    time: number;
    value: unknown;
}

var MAX_ENTRIES = 200;
var entries: { [url: string]: Entry | undefined } = {};
var order: string[] = [];
var inflight: { [url: string]: Promise<unknown> | undefined } = {};
/** Counts forget() calls: a reply asked for before one is not kept */
var forgets = 0;
/** What the viewer changed, by a part of its addresses, with a mark of the change. Where the browser may keep
 * a personal answer for a minute, a list asked for again at the same address would come from there as it was
 * before the change: from the change on it is asked for at an address of its own */
var marks: { [match: string]: string | undefined } = {};

/** Where url is asked for: its own address, or, after changes to it, one with their marks, which the browser has
 * no answer for yet (every mark that matches: a change to all the viewer's lists and a later one to one of them
 * each give a new address) */
function address(url: string): string {
    var v = '';
    for (var match in marks) {
        if (url.indexOf(match) !== -1) {
            v += marks[match];
        }
    }
    return v ? url + '&v=' + v : url;
}

function remember(url: string, value: unknown): void {
    if (!entries[url]) {
        order.push(url);
        if (order.length > MAX_ENTRIES) {
            delete entries[order.shift() as string];
        }
    }
    entries[url] = { time: Date.now(), value: value };
}

/** url's answer is kept (younger than ttlMs): asking for it now gives it at once */
export function isKept(url: string, ttlMs: number): boolean {
    var hit = entries[url];
    return !!hit && Date.now() - hit.time < ttlMs;
}

/** url's answer when it is kept (younger than ttlMs), else undefined */
export function keptValue<T>(url: string, ttlMs: number): T | undefined {
    return isKept(url, ttlMs) ? (entries[url] as Entry).value as T : undefined;
}

/** Fetch url as JSON (with load, if given), convert it with map and keep the result for ttlMs */
export function cached<R, T>(url: string, ttlMs: number, map: (raw: R) => T, load?: (url: string) => Promise<R>): Promise<T> {
    if (isKept(url, ttlMs)) {
        return Promise.resolve((entries[url] as Entry).value as T);
    }
    if (inflight[url]) {
        return inflight[url] as Promise<T>;
    }
    var asked = forgets;
    var settled = function () {
        if (inflight[url] === p) {
            delete inflight[url];
        }
    };
    var from = address(url);
    var p: Promise<T> = (load ? load(from) : getJson<R>(from)).then(function (raw) {
        // Not in flight any more before map runs, so a reply it cannot read (an empty body is null) does not stick
        settled();
        var value = map(raw);
        if (asked === forgets) {
            remember(url, value);
        }
        return value;
    }, function (err) {
        settled();
        throw err;
    });
    inflight[url] = p;
    return p;
}

/** Forget the URLs containing match (a list the user just changed); a
 * request still on its way for one is not shared or kept either */
export function forget(match: string): void {
    forgets++;
    if (backend.kept) {
        marks[match] = Date.now().toString(36);
    }
    for (var url in entries) {
        if (url.indexOf(match) !== -1) {
            delete entries[url];
        }
    }
    for (var key in inflight) {
        if (key.indexOf(match) !== -1) {
            delete inflight[key];
        }
    }
}

/** Where DR keeps what is the viewer's own: their lists, positions and offers (each profile's), and its
 * recommendations for them, asked at the same address for every profile with the same segments (a page is the same
 * for all of them) */
var OWN = ['/account/profile/', '/recommendations/'];

/** Forget everything: logged in or out, or another profile, DR sends others. The viewer's own answers are asked
 * for at new addresses then (the browser may keep the last viewer's for a minute) */
export function clearCache(): void {
    for (var i = 0; i < OWN.length; i++) {
        forget(OWN[i]);
    }
    entries = {};
    order = [];
    inflight = {};
}
