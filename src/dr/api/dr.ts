// DR's public catalogue API (no login): live channels and schedules.
// Responses are reduced right away to the few fields the app uses, so the
// large raw objects can be dropped.

import { backend } from './backend.js';
import { danishOffset } from '../../core/danish-time.js';
import { px } from '../../core/dom.js';
import { getJson, HttpError } from '../../core/http.js';
import { oldEngine } from '../../core/platform.js';
import { cached } from './cache.js';
import { pageAddress, short } from './params.js';
import { clockFromLocalIso, pad2, utcDate } from '../../core/time.js';

/** DRTV Ekstra, DR's channel for events (sport, royal occasions). It is on
 * air only while DR schedules something (otherwise its stream is a grey
 * waiting picture) and not in DR's list of live channels, so the app adds it
 * last. Its page has the channel itself and that list, with every stream URL:
 * all the channels in one request, and by a path both backends know (their
 * ids differ). */
var EVENT_CHANNEL = '192100';
var EVENT_CHANNEL_PAGE = '/kanal/drtv-ekstra_' + EVENT_CHANNEL;
/** Asked when DR does not know that page (a renamed channel has a new path): its list, without DRTV Ekstra */
var MAIN_CHANNEL_PAGE = '/kanal/dr1_20875';
var HOUR_MS = 60 * 60 * 1000;
/** A channel's guide for the Live screen's shelf is refetched after this long
 * (the shelf picks the past and coming programmes from it by the clock) */
var GUIDE_TTL = 30 * 60 * 1000;

export interface Channel {
    id: string;
    /** DR's number for the channel: the end of its path on both backends (the old one's id) */
    num: string;
    title: string;
    color: string;
    hls: string;
    hlsBackup: string;
    hlsSubtitles: string;
    /** DR1syn's: the subtitles read aloud and synstolkning */
    hlsSyn: string;
    logo: string;
    /** The channel's own picture, for when no programme runs (TVA Live between bulletins) */
    image: string;
    /** Set for a channel on air only while a programme is scheduled (DRTV
     * Ekstra): what DR says when none is ('' = always on air) */
    offAir: string;
}

export interface Programme {
    id: string;
    channelId: string;
    start: number;
    end: number;
    /** "21:55" Danish local time, as DR writes it */
    startClock: string;
    endClock: string;
    title: string;
    description: string;
    image: string;
    /** The programme as an on-demand item ("Se fra start"), '' when DR gives none */
    itemId: string;
    /** Its page in DR's catalogue ("/episode/…"), '' when DR gives none */
    path: string;
}

// The parts of DR's JSON that are read (everything else is ignored)
interface RawImages { [kind: string]: string | undefined }
interface RawChannel {
    id: string;
    type: string;
    title: string;
    path?: string;
    images?: RawImages;
    customFields?: { [key: string]: string | undefined };
}
/** A channel's page: the channel, and DR's live channels as a list */
interface RawChannelPage {
    item?: RawChannel;
    entries?: { list?: { items?: RawChannel[] } }[];
}
interface RawSchedule {
    id: string;
    channelId: string;
    startDate: string;
    endDate: string;
    startTimeInDefaultTimeZone?: string;
    endTimeInDefaultTimeZone?: string;
    item?: {
        id?: string | number; title?: string; shortDescription?: string; description?: string; images?: RawImages; path?: string;
        customFields?: { HideProgramCTA?: string };
    };
}
interface RawChannelSchedules { channelId: string; schedules: RawSchedule[] }

function usable(url: string | undefined): string {
    return url && url !== 'na' ? url : '';
}

/** The format of tile pictures: lossy WebP, or JPEG on webOS TV 1.x-2.x's old engine, which decodes no WebP */
var TILE_FORMAT = oldEngine() ? 'jpg' : 'webp';
/** The new backend's picture host answers over https alone and refuses the old engine's connection: no picture
 * is asked for there (a tile shows its title alone), where each would fail and be logged */
var NO_PICTURES = oldEngine() ? '//shain-api.drtv-platform.dr.dk/' : '';

/**
 * An image-service URL at a given size. DR's own URLs ask for lossless PNG at
 * up to 3200 px; tiles get lossy WebP at exactly the drawn size. Logos keep
 * PNG because they need transparency.
 */
export function imageUrl(url: string | undefined, width: number, height: number, format?: 'webp' | 'png'): string {
    if (!url || (NO_PICTURES && url.indexOf(NO_PICTURES) !== -1)) {
        return '';
    }
    if (url.indexOf('/ResizeImage/') === -1) {
        return url;
    }
    var f = format || TILE_FORMAT;
    var out = setParam(url, 'Format', "'" + f + "'");
    out = setParam(out, 'Quality', f === 'png' ? '85' : '75');
    out = setParam(out, 'Width', String(width));
    out = setParam(out, 'Height', String(height));
    if (out.indexOf('ResizeAction=') === -1) {
        out += "&ResizeAction='fill'&HorizontalAlignment='center'&VerticalAlignment='top'";
    }
    return out;
}

/** A channel's logo, square at size (layout px), with its transparency */
export function logoUrl(c: Channel, size: number): string {
    return imageUrl(c.logo, px(size), px(size), 'png');
}

function setParam(url: string, name: string, value: string): string {
    var key = name + '=';
    var i = url.indexOf('?' + key);
    if (i === -1) {
        i = url.indexOf('&' + key);
    }
    if (i === -1) {
        return url + (url.indexOf('?') === -1 ? '?' : '&') + key + value;
    }
    var start = i + 1 + key.length;
    var end = url.indexOf('&', start);
    return url.slice(0, start) + value + (end === -1 ? '' : url.slice(end));
}

export function toChannel(raw: RawChannel): Channel | null {
    var cf = raw.customFields || {};
    var hls = usable(cf.hlsURL);
    if (raw.type !== 'channel' || !hls) {
        return null;
    }
    var num = /_(\d+)$/.exec(raw.path || '');
    return {
        id: String(raw.id),
        num: num ? num[1] : '',
        title: raw.title,
        color: cf.channelHexColour || '#444444',
        hls: hls,
        hlsBackup: usable(cf.hlsAlternativeURL),
        hlsSubtitles: usable(cf.hlsWithSubtitlesURL),
        hlsSyn: usable(cf.hlsSynURL),
        logo: (raw.images || {}).logo || '',
        image: (raw.images || {}).tile || '',
        offAir: num && num[1] === EVENT_CHANNEL ? cf.noScheduleTitle_max39char || 'Ingen udsendelse lige nu' : ''
    };
}

/** Minutes Danish time is ahead of UTC, by the hour since 1970 (it changes on the hour) */
var offsets: { [hour: number]: number } = {};

/** Danish wall-clock "hh:mm" for an instant, as danishClock gives it. A guide has hundreds of programmes: the
 * offset is worked out once per hour of it, and no Date is made per programme */
function clockAt(ms: number): string {
    var hour = Math.floor(ms / HOUR_MS);
    var minutes = Math.floor(ms / 60000) + (offsets[hour] || (offsets[hour] = danishOffset(ms)));
    return pad2(Math.floor(minutes / 60) % 24) + ':' + pad2(minutes % 60);
}

export function toProgramme(raw: RawSchedule): Programme {
    var item = raw.item || {};
    var start = Date.parse(raw.startDate);
    var end = Date.parse(raw.endDate);
    // The new backend names an item for every programme, and marks one it does not offer on demand (yet): that item
    // and its page are not found, so it is taken as the old backend gives such a programme, without them. The mark
    // goes once DR offers it, as DR's own app shows its play button then
    var offered = !(item.customFields && item.customFields.HideProgramCTA);
    return {
        id: raw.id,
        channelId: String(raw.channelId),
        start: start,
        end: end,
        // The new backend gives the times in UTC only
        startClock: raw.startTimeInDefaultTimeZone ? clockFromLocalIso(raw.startTimeInDefaultTimeZone) : clockAt(start),
        endClock: raw.endTimeInDefaultTimeZone ? clockFromLocalIso(raw.endTimeInDefaultTimeZone) : clockAt(end),
        title: item.title || '',
        description: item.shortDescription || item.description || '',
        image: (item.images || {}).tile || '',
        itemId: offered && item.id ? String(item.id) : '',
        path: offered ? item.path || '' : ''
    };
}

/** DR's live channels, then DRTV Ekstra when DR's list does not have it. kids: a children's profile is in use. DR
 * answers every other viewer the same, so they ask as one without a login; a children's profile asks as itself and
 * gets the channels DR has for it (DR Ramasjang alone, none on Minisjang), and no other */
export function fetchChannels(kids?: boolean): Promise<Channel[]> {
    // Asked as the catalogue's pages are: the old backend gives the page's list only with that whole set
    return getJson<RawChannelPage>(pageAddress(backend, EVENT_CHANNEL_PAGE, !!kids, true)).then(function (page) {
        return toChannels(page, kids);
    }, function (e: HttpError): Channel[] | Promise<Channel[]> {
        if (e.status !== 404) {
            throw e;
        }
        // (DR refuses a children's profile the main channels' pages: it has no channels then)
        return kids ? [] : getJson<RawChannelPage>(pageAddress(backend, MAIN_CHANNEL_PAGE, false)).then(function (page) {
            return toChannels(page);
        });
    });
}

/** The channels of a channel's page: its list of live channels, then the channel itself when the list lacks it
 * (listed: only the list's, what DR lists a children's profile) */
export function toChannels(page: RawChannelPage, listed?: boolean): Channel[] {
    var raws: RawChannel[] = [];
    var entries = page.entries || [];
    for (var i = 0; i < entries.length; i++) {
        var list = entries[i].list;
        if (list && list.items && list.items.length) {
            raws = list.items.slice();
            break;
        }
    }
    var own = page.item;
    if (own && !listed && !raws.some(function (r) { return r.id === (own as RawChannel).id; })) {
        raws.push(own);
    }
    var out: Channel[] = [];
    for (var k = 0; k < raws.length; k++) {
        var c = toChannel(raws[k]);
        if (c) {
            out.push(c);
        }
    }
    return out;
}

/** Programmes per channel id starting from fromMs's hour for hours, sorted by start */
export function fetchSchedules(channelIds: string[], fromMs: number, hours: number): Promise<{ [channelId: string]: Programme[] }> {
    return getJson<RawChannelSchedules[]>(scheduleUrl(channelIds, fromMs, hours)).then(toSchedules);
}

/** DR's guide only gives programmes that start in the hours asked for: one
 * still running from before them (DR2's five-hour news block) is kept from
 * the last schedules */
export function keepRunning(fresh: { [channelId: string]: Programme[] }, last: { [channelId: string]: Programme[] },
                            nowMs: number): { [channelId: string]: Programme[] } {
    for (var id in fresh) {
        var list = fresh[id];
        var first = list.length ? list[0].start : Infinity;
        var before = (last[id] || []).filter(function (p) { return p.end > nowMs && p.start < first; });
        if (before.length) {
            fresh[id] = before.concat(list);
        }
    }
    return fresh;
}

/** One channel's programmes from hours before nowMs to hours after it (the
 * earlier ones mostly on demand by now), for the Live screen's shelf; within
 * the same hour it is asked once */
export function fetchGuide(channelId: string, nowMs: number, hours: number): Promise<Programme[]> {
    var from = Math.floor(nowMs / HOUR_MS) * HOUR_MS - hours * HOUR_MS;
    return cached(scheduleUrl([channelId], from, 2 * hours + 1), GUIDE_TTL, function (blocks: RawChannelSchedules[]) {
        return toSchedules(blocks)[channelId] || [];
    });
}

/** The new backend leaves out a programme that began before the hours asked for unless told to give it, and
 * wants to know who asks */
function scheduleUrl(channelIds: string[], fromMs: number, hours: number): string {
    return backend.api + '/schedules?channels=' + channelIds.join('%2C') + '&date=' + utcDate(fromMs) +
        '&hour=' + new Date(fromMs).getUTCHours() + '&duration=' + hours + '&' +
        (backend.name === 'new' ? 'intersect=true&' + short(false) : short());
}

function toSchedules(blocks: RawChannelSchedules[]): { [channelId: string]: Programme[] } {
    var out: { [channelId: string]: Programme[] } = {};
    offsets = {};
    for (var i = 0; i < blocks.length; i++) {
        var list: Programme[] = [];
        for (var j = 0; j < blocks[i].schedules.length; j++) {
            list.push(toProgramme(blocks[i].schedules[j]));
        }
        list.sort(function (a, b) { return a.start - b.start; });
        out[String(blocks[i].channelId)] = list;
    }
    return out;
}

/** "21:55 – 22:40" */
export function timeRange(p: Programme): string {
    return p.startClock + ' – ' + p.endClock;
}

/** "Næste 22:40  Title" */
export function nextLine(p: Programme): string {
    return 'Næste ' + p.startClock + '  ' + p.title;
}

/** False while a channel that only runs scheduled programmes has none on */
export function onAir(c: Channel, list: Programme[] | undefined, nowMs: number): boolean {
    return !c.offAir || !!nowAndNext(list, nowMs).now;
}

/** The programme on air at nowMs and the one after it */
export function nowAndNext(list: Programme[] | undefined, nowMs: number): { now: Programme | null; next: Programme | null } {
    var result = { now: null as Programme | null, next: null as Programme | null };
    if (!list) {
        return result;
    }
    for (var i = 0; i < list.length; i++) {
        if (list[i].start <= nowMs && nowMs < list[i].end) {
            result.now = list[i];
            result.next = list[i + 1] || null;
            return result;
        }
        if (list[i].start > nowMs) {
            result.next = list[i];
            return result;
        }
    }
    return result;
}
