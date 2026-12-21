// DR's catalogue: pages (home, categories, Ramasjang, Mit indhold), lists
// (rows loaded on demand) and detail pages (programme, season with its
// episodes and the other seasons). Raw JSON is reduced to small objects at
// once. Logged in, pages come with the user's own rows: personal lists
// (Se videre, Min liste, Se igen) and DR's recommendations (Fordi du så,
// Mere som dette, ...), fetched with the login. Both of DR's backends are
// read here (api/backend.ts); where they differ, it says so.

import { asProfile, getWithLogin, isLoggedIn, kidsHome, sendWithLogin } from './auth.js';
import { Backend, backend } from './backend.js';
import { cached, forget, isKept, keptValue } from './cache.js';
import { asked, host, LIST_SIZE, pageAddress, short } from './params.js';
import { getJson, HttpError } from '../../core/http.js';
import { load as loadSetting, save as saveSetting } from '../../core/store.js';

export { LIST_SIZE } from './params.js';

var RECOMMENDED = 18;
/** The user's own lists: where each is asked for (the new backend's own paths for them lead nowhere; only: what
 * narrows the list), and DR's heading for its row */
var LISTS: { [list: string]: { path: string; only?: string; title: string } } = {
    continue: { path: 'continue-watching', title: 'Se videre' },
    bookmarks: { path: 'bookmarks', title: 'Min liste' },
    // (what was watched to its end, as DR's own apps ask for it)
    watched: { path: 'watched', only: '&completed=true', title: 'Se igen' }
};
/** Which of them a list of DR's is, by DR's id for it */
var LIST_IDS: { [id: string]: UserList | undefined } = { ContinueWatching: 'continue', Bookmarks: 'bookmarks', Watched: 'watched' };
/** The user's own rows a page has also where DR sends it without them (neither backend's pages have them all), by
 * the page's path: DR's ids for them, in their order */
var OWN_ROWS: { [path: string]: string[] | undefined } = { '/': ['ContinueWatching'], '/mit-indhold': ['Bookmarks', 'ContinueWatching', 'Watched'] };
/** Links the app adds to a page, by the page's path. Børn is DR's Ramasjang: from there to DR's two other
 * children's pages, which DR's own apps reach from a page before them */
var OWN_LINKS: { [path: string]: Array<{ title: string; path: string }> | undefined } = {
    '/ramasjang': [{ title: 'Minisjang', path: '/minisjang' }, { title: 'Ultra', path: '/ultra' }]
};
/** The heading of a page's own list where the app shows the page without one of its own (a section) and DR's
 * title for the list is a text for search engines, by the path the app asks for (the new backend answers with
 * the list's own path) */
var OWN_HEADINGS: { [path: string]: string | undefined } = { '/kategorier': 'Kategorier' };
/** A-Å on the new backend: one page with a list per letter (a letter's own page there stops at 50 titles) */
var LETTERS_PAGE = '/kategorier/a-aa';
/** Watched positions change while the user watches */
var WATCHED_TTL = 60 * 1000;
var PAGE_TTL = 5 * 60 * 1000;
/** How long focus rests on an item before its detail page is fetched ahead */
var PREFETCH_MS = 400;

export interface Images {
    tile: string;
    poster: string;
    wallpaper: string;
}

/** DR's live sport and events ("Se livesport"): when, on which channel, and the recording after */
export interface LiveEvent {
    start: number;
    end: number;
    channelId: string;
    /** The recording once it is over ('' = none, or known by its page only) */
    vodId: string;
    /** The recording's page ('' = none) */
    vodPath: string;
}

export interface Item {
    id: string;
    /** episode | program | movie | season | show | link | channel | event */
    type: string;
    title: string;
    /** "Sæson 2, afsnit 4" or DR's extra details line */
    subtitle: string;
    description: string;
    path: string;
    /** /se/... when the item itself is playable */
    watchPath: string;
    /** seconds, 0 when unknown */
    duration: number;
    episodeNumber: number;
    seasonNumber: number;
    year: number;
    /** DR's age rating as its own apps say it: "Alle", "7 år", "11 år", "15 år" ('': none, not rated, exempt) */
    rating: string;
    images: Images;
    /** Only on a "Se alle" tile: the row whose whole list it opens */
    list?: Row;
    /** How far the user has watched it (0..1), for "Se videre" */
    progress?: number;
    /** Episodes and seasons: their series (what "Min liste" keeps for them) */
    showId?: string;
    event?: LiveEvent;
    /** DR's label on it ("Seneste nyt" on TVA Live), when it has one */
    badge?: string;
}

/** hero = large top banner, poster = 2:3, landscape = 16:9, category = small cards, text = text links, live = channels */
export type RowKind = 'hero' | 'landscape' | 'poster' | 'category' | 'text' | 'live';

/** The user's own lists the remote's keys change: "Se videre", "Min liste" and "Se igen" */
export type UserList = 'continue' | 'bookmarks' | 'watched';

export interface Row {
    id: string;
    title: string;
    kind: RowKind;
    items: Item[];
    /** Where the items come from when they were not sent with the page */
    next: string;
    /** Items in DR's whole list (0 = not one of DR's lists) */
    size: number;
    /** list: one of DR's lists; user: the user's own (Se videre, Min liste);
     * recommendation: DR's recommendations (need a login); page: a list on a
     * page of its own (A-Å letters) */
    source: 'list' | 'user' | 'recommendation' | 'page';
    /** Recommendations on a programme page: what they are for (DR's customId) */
    contentId: string;
    /** DR's path for the next pages of the list (its page=N is replaced) */
    pages: string;
    /** source page: the page that has the list */
    path?: string;
    /** source page: the list's heading there (none: the page's first list) */
    pick?: string;
    /** Set when the row is one of the user's lists the keys change */
    list?: UserList;
    /** The user's own lists: DR has pages after the last one fetched (their size then is not the whole list's) */
    more?: boolean;
}

export interface Season {
    id: string;
    number: number;
    title: string;
    path: string;
}

export interface Page {
    path: string;
    title: string;
    template: string;
    rows: Row[];
    /** Detail pages: the programme, episode or season itself */
    item: Item | null;
    /** Season and episode pages: the series (its name and id: '' on a page of one title), its seasons and this
     * season's episodes */
    showTitle: string;
    showId: string;
    /** A series' page: the id DR is asked with for the episode Afspil plays (getOffer). '' for a page of one
     * title, and for news and current affairs: their newest episode is the one to play, as in DR's own apps */
    offerId: string;
    seasons: Season[];
    /** The season the episodes are from */
    seasonId: string;
    episodes: Item[];
}

// The parts of DR's JSON that are read
interface RawItem {
    id: string | number;
    type?: string;
    title?: string;
    episodeName?: string;
    contextualTitle?: string;
    shortDescription?: string;
    description?: string;
    path?: string;
    watchPath?: string;
    duration?: number;
    episodeNumber?: number;
    seasonNumber?: number;
    releaseYear?: number;
    images?: { [kind: string]: string | undefined };
    customFields?: { [key: string]: string | number | boolean | undefined };
    customId?: string;
    showId?: string | number;
    seasonId?: string | number;
    eventStartDate?: string;
    eventEndDate?: string;
    vodItemWatchPath?: string;
    show?: RawItem & { seasons?: { items?: RawItem[] } };
    episodes?: { items?: RawItem[] };
    /** Episode pages: the season, with its series and episodes */
    season?: RawItem;
}
interface RawList {
    id?: string | number;
    title?: string;
    items?: RawItem[];
    size?: number;
    paging?: { next?: string };
    customFields?: { UsecaseId?: string };
}
interface RawEntry {
    type: string;
    template?: string;
    title?: string;
    list?: RawList;
}
interface RawPage {
    path?: string;
    title?: string;
    template?: string;
    entries?: RawEntry[];
    item?: RawItem;
    /** A list page's own list (its place among the entries: the ListDetailEntry) */
    list?: RawList;
}

/** An item made by the app (a "Se alle" tile, a letter, a live programme) */
export function makeItem(fields: { id: string; type: string; title: string } & Partial<Item>): Item {
    var item: Item = {
        id: '', type: '', title: '', subtitle: '', description: '', path: '', watchPath: '', duration: 0,
        episodeNumber: 0, seasonNumber: 0, year: 0, rating: '', images: { tile: '', poster: '', wallpaper: '' }
    };
    for (var key in fields) {
        (item as unknown as { [k: string]: unknown })[key] = (fields as unknown as { [k: string]: unknown })[key];
    }
    return item;
}

/** Medierådet's age rating as DR's apps say it (MRAM-ALL, MRAM-07, -11, -15; MRAM-NOT-RATED and MRAM-EXCEPT:
 * nothing) */
function ageRating(code: unknown): string {
    var m = /^MRAM-(ALL|\d+)$/.exec(String(code || ''));
    return !m ? '' : m[1] === 'ALL' ? 'Alle' : +m[1] + ' år';
}

/** A text DR's editors wrote ('' for none, and for DR's placeholder for
 * one not written: a link item's "LinkItem") */
function written(text: string | undefined): string {
    return text && !/^[A-Z][A-Za-z]*Item$/.test(text.replace(/^\s+|\s+$/g, '')) ? text : '';
}

export function toItem(raw: RawItem): Item {
    var cf = raw.customFields || {};
    var img = raw.images || {};
    var item: Item = {
        id: String(raw.id),
        type: raw.type || '',
        title: raw.title || '',
        // A link's contextualTitle is an internal editors' label ("DRTV Kategori |
        // Nyheder"), not meant for viewers
        subtitle: raw.type === 'link' ? '' : raw.contextualTitle || String(cf.ExtraDetails || ''),
        description: written(raw.shortDescription) || written(raw.description),
        path: raw.path || '',
        watchPath: raw.watchPath || '',
        duration: raw.duration || 0,
        episodeNumber: raw.episodeNumber || 0,
        seasonNumber: raw.seasonNumber || 0,
        year: raw.releaseYear || 0,
        rating: ageRating(cf.ClassificationRating),
        // (DR has only a square picture of some titles and links: shown where a wide one would be, cut to the
        // tile's shape by DR's picture service)
        images: { tile: img.tile || (!img.wallpaper && img.square) || '', poster: img.poster || '', wallpaper: img.wallpaper || '' }
    };
    if (cf.LinkTextBadge_Max_20_Characters) {
        item.badge = String(cf.LinkTextBadge_Max_20_Characters);
    }
    if (raw.showId) {
        item.showId = String(raw.showId);
    }
    if (raw.type === 'event' && raw.eventStartDate && raw.eventEndDate) {
        // The recording: the old backend's id is the number its watch path ends with; the new one's ids are not
        // in the paths, so there the recording is found by its page
        var watch = raw.vodItemWatchPath || '';
        var vod = /_(\d+)$/.exec(watch);
        item.event = {
            start: Date.parse(raw.eventStartDate), end: Date.parse(raw.eventEndDate), channelId: String(cf.ChannelId || ''),
            vodId: vod && backend.name === 'old' ? vod[1] : '', vodPath: String(cf.VodItemPath || '') || watch
        };
    }
    return item;
}

/** A list page's own list (CS...): posters for films, small cards for the categories, else 16:9 */
export function rowKind(template: string): RowKind {
    if (template.indexOf('DRH') === 0) {
        return 'hero';
    }
    if (template.indexOf('DREPG') === 0) {
        return 'live';
    }
    if (template.indexOf('TX') === 0) {
        return 'text';
    }
    if (template.charAt(0) === 'P' || template === 'CS1') {
        return 'poster';
    }
    if (template.charAt(0) === 'S' || template === 'CS4') {
        return 'category';
    }
    return 'landscape';
}

function mapItems(list: RawItem[] | undefined): Item[] {
    var out: Item[] = [];
    for (var i = 0; list && i < list.length; i++) {
        out.push(toItem(list[i]));
    }
    return out;
}

/** Where one of the user's own lists is asked for: by DR's id for it, else DR's own path */
function userListPath(list: RawList): string {
    var known = LIST_IDS[String(list.id)];
    return known ? ownListPath(known) : (list.paging && list.paging.next) || '';
}

function ownListPath(list: UserList): string {
    return '/account/profile/' + LISTS[list].path + '/list?page=1' + (LISTS[list].only || '');
}

/** DR's heading for one of the user's own lists */
export function listTitle(list: UserList): string {
    return LISTS[list].title;
}

/** A row of one of the user's own lists (DR's id for it), loaded on demand with the login from path */
function userRow(id: string, title: string, kind: RowKind, path: string): Row {
    return { id: id, title: title, kind: kind, items: [], next: path, size: 0, source: 'user', contentId: '', pages: path, list: LIST_IDS[id] };
}

/** Puts the user's own rows of the page at path into rows, each one DR sent no row for: where DR's own pages have
 * them, after the rows a page begins with (the hero, the text links), and each after the ones before it in their
 * order. A front page that came without rows stays without: it is how a backend that fails is known. */
function addOwnRows(path: string, rows: Row[]): void {
    var ids = OWN_ROWS[path];
    if (!ids || path === '/' && !rows.length) {
        return;
    }
    var at = 0;
    while (at < rows.length && (rows[at].kind === 'hero' || rows[at].kind === 'text')) {
        at++;
    }
    for (var i = 0; i < ids.length; i++) {
        var list = LIST_IDS[ids[i]] as UserList;
        var sent = rowWithId(rows, ids[i]);
        if (sent >= 0) {
            at = Math.max(at, sent + 1);
        } else {
            rows.splice(at++, 0, userRow(ids[i], LISTS[list].title, 'landscape', ownListPath(list)));
        }
    }
}

/** Puts the app's own links of the page at path into rows, as a row of text links where DR's pages have theirs
 * (after the banner). Nothing is asked for them. A page that came without rows stays without. */
function addOwnLinks(path: string, rows: Row[]): void {
    var links = OWN_LINKS[path];
    if (!links || !rows.length) {
        return;
    }
    var items: Item[] = [];
    for (var i = 0; i < links.length; i++) {
        items.push(makeItem({ id: 'link:' + links[i].path, type: 'link', title: links[i].title, path: links[i].path }));
    }
    rows.splice(rows[0].kind === 'hero' ? 1 : 0, 0, staticRow('own-links', '', items, 'text'));
}

/** Where in rows the row with the id is (-1: none) */
function rowWithId(rows: Row[], id: string): number {
    for (var i = 0; i < rows.length; i++) {
        if (rows[i].id === id) {
            return i;
        }
    }
    return -1;
}

/** Where a list that came without its items starts ('' = it has none): DR's own path for it, from page 1 in
 * the app's page size (the old backend names page 1 there, the new one page 2), or made from the list's id */
function firstPage(list: RawList): string {
    var next = list.paging && list.paging.next;
    if (next) {
        return next.replace(/([?&])page=\d+/, '$1page=1').replace(/([?&])page_size=\d+/, '$1page_size=' + LIST_SIZE);
    }
    return list.size && list.size > 0 ? '/lists/' + list.id + '?page=1&page_size=' + LIST_SIZE : '';
}

/** personal: with the rows that need a login (none: by the login now) */
export function toPage(raw: RawPage, personal?: boolean, ownHeading?: string): Page {
    var rows: Row[] = [];
    var entries = raw.entries || [];
    var own = personal === undefined ? isLoggedIn() : personal;
    // An episode's page carries its season, with the series, like a season's page
    var main = raw.item;
    var season = (main && main.season) || main;
    var show = season && season.show;
    // A programme page's recommendations are for its series (DR's own apps do the same)
    var contentId = main ? (show && show.customId) || main.customId || '' : '';
    for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        // A list page's own list (a category's titles, the main categories) belongs where this entry is
        var detail = e.type === 'ListDetailEntry';
        var list = detail ? raw.list : e.list;
        if (!list) {
            continue;
        }
        var kind = rowKind(e.template || '');
        var listId = String(list.id || i);
        var empty = !list.items || !list.items.length;
        // The user's own lists and DR's recommendations are loaded on demand, with the login; DR sends some of
        // them to viewers without one too. The new backend's recommendations are ordinary list entries that
        // come empty and name what they recommend by.
        var user = e.type === 'UserEntry';
        if (user || e.type === 'RecommendationEntry' || (empty && !!list.customFields && !!list.customFields.UsecaseId)) {
            if (own) {
                rows.push(user ? userRow(listId, e.title || '', kind, userListPath(list)) : {
                    id: listId, title: e.title || '', kind: kind, items: [], next: '', size: 0, source: 'recommendation',
                    contentId: contentId, pages: ''
                });
            }
            continue;
        }
        // Custom widgets (ads, banners) are skipped
        if (e.type !== 'ListEntry' && !detail) {
            continue;
        }
        var items = mapItems(list.items);
        var next = items.length ? '' : firstPage(list);
        if (!items.length && !next) {
            continue;
        }
        rows.push({
            id: listId,
            // DR names its text-link rows internally ("Top text links"): no heading. A page's own list has the
            // page's heading, or the app's for it.
            title: kind === 'text' ? '' : detail ? ownHeading || '' : e.title || list.title || '',
            kind: kind,
            items: items,
            next: next,
            size: list.size || 0,
            source: 'list',
            contentId: '',
            pages: next || (list.paging && list.paging.next) || ''
        });
    }
    addOwnLinks(raw.path || '', rows);
    if (own) {
        addOwnRows(raw.path || '', rows);
    }
    var seasons: Season[] = [];
    var rawSeasons = (show && show.seasons && show.seasons.items) || [];
    for (var s = 0; s < rawSeasons.length; s++) {
        seasons.push({
            id: String(rawSeasons[s].id),
            number: rawSeasons[s].seasonNumber || s + 1,
            title: rawSeasons[s].title || '',
            path: rawSeasons[s].path || ''
        });
    }
    var item = main ? toItem(main) : null;
    if (item && main && main.type === 'season' && show && (main.title || '').indexOf(item.description) !== -1) {
        // A season whose own text is none, or only its name ("III" of "Borgen: III"): the series' text
        item.description = written(show.shortDescription) || written(show.description);
    }
    return {
        path: raw.path || '',
        title: raw.title || '',
        template: raw.template || '',
        rows: rows,
        item: item,
        showTitle: (show && show.title) || '',
        showId: show ? String(show.id) : '',
        offerId: offerId(main, show),
        seasons: seasons,
        seasonId: season ? String(season.id) : '',
        episodes: mapItems(season && season.episodes && season.episodes.items)
    };
}

/** Page.offerId of a page's item and its series */
function offerId(main: RawItem | undefined, show: RawItem | undefined): string {
    if (!main || main.type !== 'season' && main.type !== 'show') {
        return '';
    }
    var code = (show && show.customFields && show.customFields.PresentationTypeCode) || (main.customFields && main.customFields.PresentationTypeCode);
    return /^(News|Current ?affairs)$/i.test(String(code || '')) ? '' : String(show ? show.id : main.showId || main.id);
}

export function pageUrl(path: string): string {
    return pageAddress(backend, path, asProfile(), !isLoggedIn());
}

/** One of DR's list paths as an address */
function listUrl(path: string): string {
    return backend.api + asked(path, asProfile());
}

/** With the login when there is one */
function load<T>(url: string): Promise<T> {
    return getWithLogin<T>(url);
}

/** Told when a page could not be had: the front page (also when it came without rows), and with the status
 * DR answered (0: no answer). api/fallback.ts then looks whether DR's other backend does better */
var pageFailed: (front: boolean, status: number) => void = function () { return undefined; };

export function onPageFailed(told: (front: boolean, status: number) => void): void {
    pageFailed = told;
}

function loadPage(url: string): Promise<RawPage> {
    return getWithLogin<RawPage>(url).then(null, function (e: HttpError) {
        pageFailed(url === pageUrl('/'), (e && e.status) || 0);
        throw e;
    });
}

function toFrontPage(raw: RawPage): Page {
    var page = toPage(raw);
    if (!page.rows.length) {
        pageFailed(true, 200);
    }
    return page;
}

/** A page by its path ("/", "/kategorier", "/saeson/...", "/program/..."), cached for 5 min */
export function getPage(path: string): Promise<Page> {
    var heading = OWN_HEADINGS[path];
    return cached(pageUrl(path), PAGE_TTL, path === '/' ? toFrontPage : function (raw: RawPage) {
        return toPage(raw, undefined, heading);
    }, loadPage);
}

/** DR's front page for a viewer without a login comes from a backend, with rows (asked afresh) */
export function frontPageWorks(b: Backend): Promise<boolean> {
    return getJson<RawPage>(pageAddress(b, '/', false)).then(function (raw) {
        return toPage(raw, false).rows.length > 0;
    }).then(null, function () {
        return false;
    });
}

/** The page at path is kept: getPage gives it at once */
export function pageKept(path: string): boolean {
    return isKept(pageUrl(path), PAGE_TTL);
}

function getList(url: string): Promise<Item[]> {
    return cached(url, PAGE_TTL, function (raw: RawList) { return mapItems(raw.items); }, load);
}

/** The items of a row that came without them */
export function getRowItems(row: Row): Promise<Item[]> {
    if (row.source === 'recommendation') {
        return getRecommendations(row);
    }
    if (row.source === 'user') {
        return getUserList(row, row.next);
    }
    if (row.source === 'page') {
        // A list on a page of its own, and from it how to page on: the one under a heading (the new backend's
        // A-Å: every letter's list is on one page, asked for without their titles), or the page's first list
        // (the old backend's only: /a-aa/a). Without DR's feature flags: with them a list page comes as a
        // "list detail" page without its titles.
        var pick = row.pick;
        var url = host(isLoggedIn()) + '/page?path=' + encodeURIComponent(row.path || '') +
            (pick ? '&list_page_size=1&max_list_prefetch=0&' : '&item_detail_expand=all&list_page_size=' + LIST_SIZE + '&max_list_prefetch=1&') +
            short(asProfile());
        return cached(url, PAGE_TTL, toPage, load).then(function (page) {
            var list = pick ? rowTitled(page.rows, pick) : page.rows[0];
            if (!list) {
                return [];
            }
            row.id = list.id;
            row.size = list.size;
            row.pages = list.pages;
            return getRowItems(list);
        });
    }
    if (!row.next) {
        return Promise.resolve(row.items);
    }
    return getList(listUrl(row.next));
}

/** One page of one of the user's own lists (Se videre, Min liste, Se igen), by its path, which carries the page */
function ownList(path: string): Promise<{ size: number; items: Item[]; more: boolean }> {
    return cached(backend.login + asked(path + '&page_size=' + LIST_SIZE, true), PAGE_TTL, function (raw: RawList) {
        return { size: raw.size || 0, items: mapItems(raw.items), more: !!(raw.paging && raw.paging.next) };
    }, load);
}

/** A row of the user's own. Its size only comes with the list, and is the whole list's only when DR has no
 * further page (the new backend counts each page by itself, and does not fill its pages). */
function getUserList(row: Row, path: string): Promise<Item[]> {
    // "Se videre" shows how far each title got: asked for beside the list, not after it
    var watched = row.list === 'continue' ? getWatched().then(null, function () { return {} as { [id: string]: Watched }; }) : null;
    return ownList(path).then(function (list) {
        row.size = list.size;
        row.more = list.more;
        return watched ? watched.then(function (map) { return withProgress(list.items, map); }) : list.items;
    });
}

function getRecommendations(row: Row): Promise<Item[]> {
    var url = backend.login + '/recommendations/' + row.id + '?item_limit=' + RECOMMENDED +
        (row.contentId ? '&content_id=' + encodeURIComponent(row.contentId) : '') + '&' + short(true);
    return cached(url, PAGE_TTL, function (raw: RawList) {
        return { title: raw.title || '', items: mapItems(raw.items) };
    }, load).then(function (list) {
        // DR completes "Fordi du så:" ("Fordi du så: Deadline") and names a row sent without a heading ("Mere om
        // Matador"); other titles there are internal ("[TA] ...")
        if (row.title ? row.title.charAt(row.title.length - 1) === ':' && list.title.indexOf(row.title) === 0 : list.title.charAt(0) !== '[') {
            row.title = list.title;
        }
        return list.items;
    });
}

export interface Watched {
    position?: number;
    isFullyWatched?: boolean;
}

/** How far the user got in each title (DR's map of item id to position); {} when DR has none, or without a login
 * (nothing is asked then) */
export function getWatched(): Promise<{ [id: string]: Watched }> {
    return isLoggedIn() ? profileMap<Watched>('watched') : Promise.resolve({});
}

/** Where a title is resumed from by what DR has of it (s; 0: from its start) */
export function resumeAt(w: Watched | undefined): number {
    return w && w.position && !w.isFullyWatched ? w.position : 0;
}

/** After a change of the user's positions: they, "Se videre" and the series' offers are asked anew at the next
 * look */
export function positionsChanged(): void {
    forget('/account/profile/watched');
    forget('continue-watching');
    forget(OFFERS);
}

/** Where one of DR's maps of item id to the user's data is asked (watched, bookmarks) */
function profileMapUrl(name: string): string {
    return backend.login + '/account/profile/' + name + '?' + short(true);
}

/** One of DR's maps of item id to the user's data (watched, bookmarks); {} when DR has none */
function profileMap<T>(name: string): Promise<{ [id: string]: T }> {
    return cached(profileMapUrl(name), WATCHED_TTL, function (raw: { [id: string]: T } | null) {
        return raw || {};
    }, load);
}

/** One of DR's maps as the app last had it, without asking (let go when the app changes it); undefined: not known */
function keptMap<T>(name: string): { [id: string]: T } | undefined {
    return keptValue<{ [id: string]: T }>(profileMapUrl(name), Infinity);
}

/** How far the user got in a title as the app last had DR's positions, without asking (they are let go when the app
 * changes one); undefined: not begun, or not known */
export function keptWatched(id: string): Watched | undefined {
    var map = keptMap<Watched>('watched');
    return map ? map[id] : undefined;
}

/** How far the user is in item, 0..1 (0: not begun, or DR knows no length); ended: what one watched to its end is */
function progressOf(item: Item, watched: { [id: string]: Watched }, ended: number): number {
    var w = watched[item.id];
    return !w ? 0 : w.isFullyWatched ? ended : w.position && item.duration ? Math.min(1, w.position / item.duration) : 0;
}

/** The items with how far the user got in each */
function withProgress(items: Item[], watched: { [id: string]: Watched }): Item[] {
    for (var i = 0; i < items.length; i++) {
        var progress = progressOf(items[i], watched, 0);
        if (progress) {
            items[i].progress = progress;
        }
    }
    return items;
}

/** Sets on each of items how far the user got in it (1: watched to its end), for a list of episodes; resolves with
 * the user's positions */
export function markWatched(items: Item[]): Promise<{ [id: string]: Watched }> {
    return getWatched().then(function (watched) {
        for (var i = 0; i < items.length; i++) {
            var progress = progressOf(items[i], watched, 1);
            // (an item never begun is left as it is: without the field)
            if (progress || items[i].progress) {
                items[i].progress = progress;
            }
        }
        return watched;
    });
}

function rowTitled(rows: Row[], title: string): Row | undefined {
    for (var i = 0; i < rows.length; i++) {
        if (rows[i].title === title) {
            return rows[i];
        }
    }
    return undefined;
}

/** One page of a row's whole list ("Se alle", A-Å); page 1 is the row's own
 * items. Further pages follow DR's own paging path for the list, which keeps
 * its filter (A-Å: param=TitleGroupKey:a) and page size. */
export function getListPage(row: Row, page: number): Promise<Item[]> {
    if (page === 1) {
        return getRowItems(row);
    }
    var path = row.pages ? row.pages.replace(/([?&])page=\d+/, '$1page=' + page) : '';
    if (row.source === 'user') {
        return path ? getUserList(row, path) : Promise.resolve([]);
    }
    return getList(listUrl(path || '/lists/' + row.id + '?page_size=' + LIST_SIZE + '&page=' + page));
}

/** A-Å: one row per letter. The old backend has a page per letter (/a-aa/<letter>); the new one's stop at 50
 * titles, and its whole lists are on one page, each under its letter. */
export function letterRows(): Row[] {
    var letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZÆØÅ'.split('').concat(['0-9']);
    var old = backend.name === 'old';
    return letters.map(function (letter) {
        var row: Row = {
            id: 'letter-' + letter, title: letter, kind: 'poster', items: [], next: '', size: 0,
            source: 'page', contentId: '', pages: '', path: old ? '/a-aa/' + letter.toLowerCase() : LETTERS_PAGE
        };
        if (!old) {
            row.pick = letter;
        }
        return row;
    });
}

export interface SearchResult {
    series: Item[];
    movies: Item[];
    playable: Item[];
}

interface RawSearchGroup {
    items?: RawItem[];
}

/** DR wants a session id (or the user's id) with every search */
var searchSession = 'bolli-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e9).toString(36);

/** DR's search: series, films and single programmes or episodes. Asked as a viewer without a login (DR answers
 * any other profile the same); a children's profile asks with its own segments, as DR's own apps do, and gets only
 * what it may see */
function searchUrl(term: string): string {
    return backend.api + '/v2/search?term=' + encodeURIComponent(term) + '&sessionId=' + searchSession +
        '&include=tv%2Cmovies&group=true&max_results=' + LIST_SIZE + '&' + short(kidsHome() !== '');
}

export function search(term: string): Promise<SearchResult> {
    return cached(searchUrl(term), PAGE_TTL, function (raw: { series?: RawSearchGroup; movies?: RawSearchGroup; playable?: RawSearchGroup }) {
        return {
            series: mapItems(raw.series && raw.series.items),
            movies: mapItems(raw.movies && raw.movies.items),
            playable: mapItems(raw.playable && raw.playable.items)
        };
    });
}

/** What "Min liste" keeps for an item: the series of an episode or a season, as DR's series page does */
export function listId(item: Item): string {
    return item.showId || item.id;
}

/** True for what can go on "Min liste" (not links, channels, events or "Se alle") */
export function listable(item: Item | null): boolean {
    return !!item && !item.list && /^(show|season|episode|program|movie)$/.test(item.type);
}

/** Whether item (an episode, a season: its series) is on "Min liste", by DR's map of it (one request, kept a
 * minute); false without a login */
export function onList(item: Item): Promise<boolean> {
    return isLoggedIn() ? profileMap<unknown>('bookmarks').then(function (marks) {
        return !!marks[listId(item)];
    }) : Promise.resolve(false);
}

/** The same as the app last had DR's map, without asking (it is let go when the app changes the list); undefined:
 * not known */
export function keptOnList(item: Item): boolean | undefined {
    var map = keptMap<unknown>('bookmarks');
    return map ? !!map[listId(item)] : undefined;
}

/** Put item on "Min liste"; false when it is there already */
export function addToList(item: Item): Promise<boolean> {
    var id = listId(item);
    return profileMap<unknown>('bookmarks').then(function (marks) {
        if (marks[id]) {
            return false;
        }
        return sendWithLogin('PUT', backend.login + '/account/profile/bookmarks/' + id + '?' + short(true)).then(function () {
            forget('bookmarks');
            return true;
        });
    });
}

/** Where DR's "Min liste" shows id: the item as listed there (the series of
 * an episode) and its place; null when it is not on the first page */
export function findInList(id: string): Promise<{ item: Item; index: number } | null> {
    // The request the "Min liste" row makes: one answer serves both
    return ownList(ownListPath('bookmarks')).then(function (list) {
        for (var i = 0; i < list.items.length; i++) {
            if (list.items[i].id === id) {
                return { item: list.items[i], index: i };
            }
        }
        return null;
    });
}

/** Take an item off "Se videre" or "Min liste" (DR's own apps: the X on the tile), or out of what was watched
 * ("Se igen"; DR's web app: its history's X, which forgets how far the title was watched); the tile there is the
 * listed item itself */
export function removeFromUserList(list: UserList, item: Item): Promise<void> {
    var name = LISTS[list].path;
    // What was watched is forgotten by the ids named; with none named DR forgets all of it: never asked without one
    if (!item.id) {
        return Promise.reject(new Error('no id'));
    }
    var id = encodeURIComponent(item.id);
    return sendWithLogin('DELETE', backend.login + '/account/profile/' + name + (list === 'watched' ? '?item_ids=' + id + '&' : '/' + id + '?') + short(true)).then(function () {
        // The next look at the list asks DR again, and a series' page asks anew which episode to play. What was
        // watched goes with its position, and what DR has on "Se videre" may change with that
        if (list === 'watched') {
            positionsChanged();
        } else {
            forget(name);
            forget(OFFERS);
        }
    });
}

/** What DR plays after an item: the next episode, also into the next season.
 * null after a film, a single programme or a series' last episode (DR then
 * answers with an empty body). */
export function getNext(item: Item): Promise<Item | null> {
    return getWithLogin<{ next?: RawItem } | null>(backend.login + '/account/profile/items/' + item.id + '/next?' + short(true)).then(function (raw) {
        return raw && raw.next ? toItem(raw.next) : null;
    });
}

/** Where DR is asked what follows an item for the user (also what forget() takes, after a change of positions) */
var OFFERS = '/account/profile/items/';

/** The episode DR's own apps play from a series' page, and its season */
export interface Offer {
    item: Item;
    seasonId: string;
}

/** The episode to play for the user from the page of the series with this id (DR's "next" for a series; the old
 * backend answers for a series' id only, not for a season's): the first one of a series not begun (the page
 * comes with the newest season), the one in progress, or the one after the last watched to its end. null: DR
 * names none. Kept as long as the positions are, and asked again after a change. */
export function getOffer(showId: string): Promise<Offer | null> {
    type RawNext = { next?: RawItem } | null;
    return cached(offerUrl(showId), WATCHED_TTL, function (raw: RawNext): Offer | null {
        return raw && raw.next ? { item: toItem(raw.next), seasonId: String(raw.next.seasonId || '') } : null;
    }, load);
}

/** DR's offer for the series when it is kept (asked while the focus rested on its tile), else undefined */
export function keptOffer(showId: string): Offer | null | undefined {
    return keptValue<Offer | null>(offerUrl(showId), WATCHED_TTL);
}

function offerUrl(showId: string): string {
    return backend.login + OFFERS + showId + '/next?' + short(true);
}

/** DR's "Du vil måske også kunne lide" for an item (other series and films) */
export function getRelated(item: Item): Promise<Item[]> {
    return getList(backend.login + '/items/' + item.id + '/related?' + short(true));
}

/** The season an episode is in, as its own page lists it: its series' name, its number (0: the series has one season)
 * and its episodes */
export interface EpisodeSeason {
    showTitle: string;
    number: number;
    episodes: Item[];
}

/** The season of the episode with this id on page (the episode's own page: DR sends its season with it); null when
 * the page does not list it */
export function seasonIn(page: Page, id: string): EpisodeSeason | null {
    if (!hasItem(page.episodes, id)) {
        return null;
    }
    var at = page.seasons.length > 1 ? seasonOf(page, page.seasonId) : -1;
    return { showTitle: page.showTitle, number: at >= 0 ? page.seasons[at].number : 0, episodes: page.episodes };
}

/** Whether items has the one with this id */
export function hasItem(items: Item[], id: string): boolean {
    for (var i = 0; i < items.length; i++) {
        if (items[i].id === id) {
            return true;
        }
    }
    return false;
}

/** A row that is not one of DR's lists (a season's episodes; the app's own links: kind text) */
export function staticRow(id: string, title: string, items: Item[], kind?: RowKind): Row {
    return { id: id, title: title, kind: kind || 'landscape', items: items, next: '', size: 0, source: 'list', contentId: '', pages: '' };
}

/** The same items in the same order */
/** Whether two lists show the same: the same items, drawn the same (texts, pictures, DR's label, how far watched)
 * and opening the same. DR edits an item under its id (TVA Live's headline) */
export function sameItems(a: Item[], b: Item[]): boolean {
    return a.length === b.length && a.every(function (it, i) {
        var o = b[i];
        return it.id === o.id && it.title === o.title && it.subtitle === o.subtitle && it.description === o.description &&
            it.path === o.path && it.badge === o.badge && (it.progress || 0) === (o.progress || 0) &&
            it.images.tile === o.images.tile && it.images.poster === o.images.poster &&
            it.images.wallpaper === o.images.wallpaper;
    });
}

/** Rows of DR's lists end with a "Se alle" tile (with the first item's image)
 * that opens the whole list, unless they show all of it already; the cached item list itself stays as it is */
export function withMore(row: Row, items: Item[]): Item[] {
    if (!items.length || row.source === 'recommendation' || !row.size || (!row.more && items.length >= row.size) ||
        !/^(landscape|poster|category)$/.test(row.kind)) {
        return items;
    }
    return items.concat([makeItem({
        id: 'more-' + row.id, type: 'more', title: 'Se alle', subtitle: row.more ? '' : row.size + ' titler', images: items[0].images, list: row
    })]);
}

/** True when opening the item shows its detail page (not a list, channel or link) */
export function opensDetail(item: Item): boolean {
    return !!item.path && !item.list && item.type !== 'link' && item.type !== 'channel' && item.path.indexOf('/kanal/') !== 0;
}

/** Indstillinger's "OK på en titel" (null: not read yet; read once, as every key that moves the focus asks it) */
var okOnTitle: string | null = null;

/** Whether OK on the tile of a single title plays it (Indstillinger's "OK på en titel"), rather than open its page */
export function okPlays(): boolean {
    if (okOnTitle === null) {
        okOnTitle = loadSetting<string>('okOnTitle') || 'play';
    }
    return okOnTitle !== 'page';
}

export function setOkPlays(on: boolean): void {
    okOnTitle = on ? 'play' : 'page';
    saveSetting('okOnTitle', okOnTitle);
}

/** Whether the remote set up has a key to the held-OK panel, the other way to a title's page (held OK on Google TV's,
 * blue with the colour keys on) */
var panelKey = true;

export function setPanelKey(on: boolean): void {
    panelKey = on;
}

/** Whether OK on item's tile (in the user's list named, when its row is one: Row.list) plays it: a single title (an
 * episode, a programme, a film), signed in (DR gives no streams else: its page opens), on "Se videre" always,
 * elsewhere as Indstillinger says while the panel has a key. A series, a season, a link, a channel, an event or
 * "Se alle" opens */
export function playsOnOk(item: Item, list?: UserList): boolean {
    var type = item.type;
    return (type === 'episode' || type === 'program' || type === 'movie') && !item.list && !item.event && isLoggedIn() &&
        (list === 'continue' || panelKey && okPlays());
}

var prefetchTimer = 0;
/** Called with each prefetched page (main.ts prefetches its backdrop image) */
var pageAhead: (page: Page) => void = function () { return undefined; };

export function onPageAhead(told: (page: Page) => void): void {
    pageAhead = told;
}

/** Called with a title whose tile the focus rests on, when OK plays it there: main.ts gets its start ready */
var startAhead: (item: Item) => void = function () { return undefined; };
/** Called with what the focus went on to: main.ts drops what is still on its way of another title's start */
var startLeft: (item: Item | null) => void = function () { return undefined; };

export function onStartAhead(told: (item: Item) => void, left: (item: Item | null) => void): void {
    startAhead = told;
    startLeft = left;
}

/** The focus went on to item (null: to something that starts no title): a start got ready for another title is
 * dropped. For a view that gets starts ready itself (a title's page); prefetchSoon does it for tiles */
export function focusLeft(item: Item | null): void {
    startLeft(item);
}

/** Nothing is fetched for a tile any more: the focus is on what its view sees to itself (a title's page's buttons,
 * seasons and episodes), and that view says what becomes of a start got ready (focusLeft) */
export function prefetchNone(): void {
    clearTimeout(prefetchTimer);
}

/** Fetch what OK on the focused item (in row) leads to once focus rests on it: its detail page, a link's page, a
 * list's first page (A-Å, "Se alle"), or its start where OK plays it, so that is instant (a page gets its own
 * Afspil's start ready once it shows).
 * A start got ready for the tile the focus came from is dropped at once: nothing of it loads under a walk's keys.
 * One timer for the whole app: only one view has focus. */
export function prefetchSoon(item: Item | null, row?: Row): void {
    clearTimeout(prefetchTimer);
    startLeft(item);
    if (!item) {
        return;
    }
    var list = item.list;
    // An event's own page is never opened: OK plays its channel, or its recording once it is over (asked for
    // by its page when that is how it is known); nor a channel's, which a link to it plays (TVA Live's banner)
    var e = item.event;
    var page = e ? (Date.now() >= e.end && !e.vodId ? e.vodPath : '') :
        opensDetail(item) || item.type === 'link' && !!item.path && item.path.indexOf('/kanal/') !== 0 ? item.path : '';
    var plays = playsOnOk(item, row ? row.list : undefined);
    if (page || list || plays) {
        prefetchTimer = setTimeout(function () {
            if (list) {
                getListPage(list, 1).then(null, function () { return undefined; });
            } else if (plays) {
                startAhead(item);
            } else {
                // A recording is played from its page, not shown: its picture is not loaded
                getPage(page).then(e ? null : ahead, function () { return undefined; });
            }
        }, PREFETCH_MS) as unknown as number;
    }
}

/** A page fetched ahead: its picture; with a login, a series' offer from DR and, when the offered episode is of
 * another season than the one DR's page comes with, that season's page: the page opens on it at once; and what is on
 * Min liste, so its button is drawn as DR has it at once (what its opening asks for anyway; kept a minute) */
function ahead(page: Page): void {
    pageAhead(page);
    if (!isLoggedIn()) {
        return;
    }
    if (page.offerId) {
        getOffer(page.offerId).then(function (offer) {
            var season = offer && offer.seasonId !== page.seasonId ? seasonOf(page, offer.seasonId) : -1;
            if (season >= 0) {
                getPage(page.seasons[season].path).then(null, function () { return undefined; });
            }
        }, function () { return undefined; });
    }
    if (listable(page.item)) {
        profileMap<unknown>('bookmarks').then(null, function () { return undefined; });
    }
}

/** Where the season with this id is among the page's (-1: not one of them) */
export function seasonOf(page: Page, id: string): number {
    for (var i = 0; i < page.seasons.length; i++) {
        if (page.seasons[i].id === id) {
            return i;
        }
    }
    return -1;
}

/** "58 min" / "1 t 29 min" / "1 t" */
export function formatDuration(seconds: number): string {
    if (!seconds) {
        return '';
    }
    var min = Math.round(seconds / 60);
    return min < 60 ? min + ' min' : Math.floor(min / 60) + ' t' + (min % 60 ? ' ' + (min % 60) + ' min' : '');
}

