// How DR's requests say who asks, with what and from where. Every request to the catalogue carries these, and
// they are what DR changes between backends (the name of a viewer without a login, the country), so they are
// put together here only.

import { Backend, backend } from './backend.js';

/** Titles asked for at a time: a list's page, and each list that comes with a page */
export var LIST_SIZE = 24;
var DEVICE = 'device=web_browser&lang=da';
/** DR's feature flags (with them a list's page comes as a "list detail" page) and the country, as a page names it */
var PAGE = '&ff=idp%2Cldp%2Crpt&geoLocation=dk&isDeviceAbroad=false&';

/** What DR calls the profile of a viewer with a login: its segments, as DR lists the profile (a children's
 * profile has its own, and DR answers with its children's pages) */
var SEGMENTS = 'drtv%2Coptedin';
/** The segments of the profile in use (none: DR's for a profile that is not a children's) */
var inUse = function (): string[] | undefined { return undefined; };

/** Where the segments of the profile in use are read (the login's own: auth.ts, once) */
export function segmentsFrom(get: () => string[] | undefined): void {
    inUse = get;
}

/** Who asks: the viewer with a login, or one without (each backend has its own name for that one) */
function who(loggedIn: boolean, b: Backend): string {
    if (!loggedIn) {
        return 'sub=' + b.anon + '&segments=drtv%2Coptedout';
    }
    var list = inUse();
    return 'sub=Registered&segments=' + (list && list.length ? encodeURIComponent(list.join(',')) : SEGMENTS);
}

/** The parameters of a request that is not a page: personal lists and recommendations time out (504) on the old
 * backend with a page's long set. loggedIn left out: without who asks */
export function short(loggedIn?: boolean): string {
    return DEVICE + (loggedIn === undefined ? '' : '&' + who(loggedIn, backend)) + backend.geo;
}

/** One of DR's own paths with the short set. A path that says who asks itself (the old backend's do) keeps that */
export function asked(path: string, loggedIn: boolean): string {
    return path + (path.indexOf('?') === -1 ? '?' : '&') + short(path.indexOf('sub=') === -1 ? loggedIn : undefined);
}

/** The parameters of the request for a title's streams: asked as DR's TV app asks, in the best picture the
 * backend has (a title without 4K comes in 1080p all the same) */
export function streamParams(): string {
    return 'resolution=' + backend.best + '&device=hbbtv&sub=Registered&lang=da' + backend.geo;
}

/** Where a request goes: with a login the old backend is asked past its CDN */
export function host(loggedIn: boolean, b?: Backend): string {
    return loggedIn ? (b || backend).login : (b || backend).api;
}

/** A page on a backend, its first three lists with their titles. open: a page DR answers without the login's
 * token, asked where one without a login is (who asks still says which profile) */
export function pageAddress(b: Backend, path: string, loggedIn: boolean, open?: boolean): string {
    return host(loggedIn && !open, b) + '/page?path=' + encodeURIComponent(path) + '&item_detail_expand=all&list_page_size=' + LIST_SIZE +
        '&max_list_prefetch=3&' + DEVICE + PAGE + who(loggedIn, b);
}
