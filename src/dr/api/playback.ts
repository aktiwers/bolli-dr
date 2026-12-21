// The streams of a programme or episode: GET /account/items/{id}/videos with
// the account token (device hbbtv, the backend's best resolution). For most
// titles DR offers:
//  - HLS v6 with fMP4 segments and audio as a separate track, up to 1080p50
//    (played through Media Source: src/dr/player/vod-engine.ts)
//  - for some titles, on the new backend, a second such HLS in 4K: HEVC,
//    540p to 2160p, marked HD-4K (the H.264 one comes with it)
//  - a progressive MP4 (720p or 1080p) the TV plays natively (the fallback
//    when Media Source cannot play a title)
//  - for some titles also SpokenSubtitles (subtitles read aloud),
//    AudioDescription (synstolkning) and SignLanguage (tegnsprog) versions
//  - a programme still on air (and some just shown): HLS v3 with TS segments
//    from the channel's live archive, growing while it airs; the TV's own
//    player plays it, as it plays live
//  - WebVTT files: foreign-language parts only, and Danish for everything
//  - for many titles, where the intro, the recap and the end credits are
//    (seconds into the version)
// Some versions are HLS only, with AES-128 encrypted segments (the key from
// the playlist's EXT-X-KEY); an unencrypted version is taken first if DR has both.
// DR's new backend gives the MP4s only when they alone are asked for (mp4For).

import { accountToken, getWithAccount, putWithLogin } from './auth.js';
import { backend } from './backend.js';
import { cached } from './cache.js';
import { getWatched, Item, positionsChanged, resumeAt } from './catalog.js';
import { short, streamParams } from './params.js';
import { errorBody, HttpError } from '../../core/http.js';

/** Stream addresses are good for a while; a new play asks again after this */
var VIDEOS_TTL = 2 * 60 * 1000;

export interface Subtitle {
    /** foreign: only where something else than Danish is spoken; all: everything */
    kind: 'foreign' | 'all';
    url: string;
}

export interface Version {
    /** HLS with fMP4 segments (Media Source): H.264, up to 1080p */
    hls: string;
    /** The same in 4K: HEVC, up to 2160p ('' for a title DR has no 4K of) */
    uhd: string;
    mp4: string;
    /** HLS with TS segments (the TV's own player): the live archive */
    ts: string;
    /** Its intro, recap and end credits, in DR's order (DR's own player shows the first that applies) */
    marks: Mark[];
}

/** A part of a version the player offers to skip (intro, recap) or counts down to the next episode in (credits);
 * from and to in seconds */
export interface Mark {
    kind: 'intro' | 'recap' | 'credits';
    from: number;
    to: number;
}

export interface Playback {
    standard: Version;
    /** The subtitles read aloud ('' parts when DR has none) */
    spoken: Version;
    /** Synstolkning: the picture described */
    described: Version;
    /** Tegnsprog: with a sign language interpreter */
    signed: Version;
    subtitles: Subtitle[];
    /** Its MP4s were asked for by themselves */
    mp4s?: boolean;
}

interface RawVideo {
    accessService?: string;
    format?: string;
    /** 'TS' or 'FMP4' for HLS */
    containerFormat?: string;
    /** What the file goes up to: 'HD-4K' for the HEVC one, else 'HD-1080' */
    resolution?: string;
    url?: string;
    drm?: string;
    subtitles?: { language?: string; link?: string; format?: string }[];
    timeCodes?: { timeCodeType?: string; startTime?: number; endTime?: number }[] | null;
}

var MARK_KINDS: { [type: string]: Mark['kind'] | undefined } = { Intro: 'intro', Summary: 'recap', EndCredit: 'credits' };

export function toPlayback(raw: RawVideo[]): Playback {
    var out: Playback = {
        standard: emptyVersion(), spoken: emptyVersion(), described: emptyVersion(), signed: emptyVersion(),
        subtitles: []
    };
    var versions: { [service: string]: Version } = {
        StandardVideo: out.standard, SpokenSubtitles: out.spoken, AudioDescription: out.described, SignLanguage: out.signed
    };
    // Unencrypted versions first, then encrypted ones
    var all = raw.filter(function (v) { return !labelled(v); }).concat(raw.filter(labelled));
    for (var i = 0; i < all.length; i++) {
        var v = all[i];
        if (!v.url) {
            continue;
        }
        var version = versions[v.accessService || ''] || null;
        if (version) {
            if (!version.marks.length) {
                version.marks = toMarks(v.timeCodes);
            }
            if (v.format === 'video/hls' && v.containerFormat === 'TS') {
                version.ts = version.ts || v.url;
            } else if (v.format === 'video/hls' && v.resolution === 'HD-4K') {
                version.uhd = version.uhd || v.url;
            } else if (v.format === 'video/hls' && !version.hls) {
                version.hls = v.url;
            } else if (v.format === 'video/mp4' && !version.mp4) {
                version.mp4 = v.url;
            }
        }
        if (v.accessService === 'StandardVideo' && !out.subtitles.length) {
            var subs = v.subtitles || [];
            for (var k = 0; k < subs.length; k++) {
                if (subs[k].link && (subs[k].format || '').indexOf('vtt') !== -1) {
                    out.subtitles.push({ kind: subs[k].language === 'ForeignLanguageSubtitles' ? 'foreign' : 'all', url: subs[k].link as string });
                }
            }
        }
    }
    return out;
}

/** DR's time codes of a version as marks: the kinds the player knows, with a start before their end */
function toMarks(codes: RawVideo['timeCodes']): Mark[] {
    var out: Mark[] = [];
    for (var i = 0; codes && i < codes.length; i++) {
        var c = codes[i];
        var kind = MARK_KINDS[c.timeCodeType || ''];
        var from = c.startTime;
        var to = c.endTime;
        if (kind && typeof from === 'number' && typeof to === 'number' && from >= 0 && to > from) {
            out.push({ kind: kind, from: from, to: to });
        }
    }
    return out;
}

/** An encrypted version (HLS with AES-128 encrypted segments) */
function labelled(v: RawVideo): boolean {
    return !!v.drm && v.drm !== 'None';
}

function emptyVersion(): Version {
    return { hls: '', uhd: '', mp4: '', ts: '', marks: [] };
}

/** Titles DR refused for good (refusedFor), by id: the refusal, the account token it came to and when. Asked again
 * within VIDEOS_TTL with that token, the same refusal comes at once; another viewer or a renewed login asks DR */
var refusals: { [id: string]: { e: HttpError; token: string | null; at: number } | undefined } = {};

export function getPlayback(item: Item): Promise<Playback> {
    var token = accountToken();
    var refused = refusals[item.id];
    if (refused) {
        if (refused.token === token && Date.now() - refused.at < VIDEOS_TTL) {
            return Promise.reject(refused.e);
        }
        delete refusals[item.id];
    }
    return cached(videosUrl(item, 'stream%2Cprogressive'), VIDEOS_TTL, toPlayback, getWithAccount).then(null, function (e: HttpError) {
        if (refusedFor(e)) {
            refusals[item.id] = { e: e, token: accountToken(), at: Date.now() };
        }
        throw e;
    });
}

/** Why DR refuses a title's streams for good, from getPlayback's failure: 'pin' (the account locks titles of its
 * age rating with a PIN code), 'drm' (DR plays it in its own apps alone); '' for a failure another try may cure */
export function refusedFor(e: HttpError): '' | 'pin' | 'drm' {
    var body = e && e.status === 403 ? errorBody<{ code?: number }>(e) : null;
    var code = body && body.code;
    return code === 8012 ? 'pin' : code === 8010 ? 'drm' : '';
}

/** The MP4 of version, one of playback's ('' when DR has none): what plays a title Media Source cannot. The old
 * backend's answer has the MP4s; the new one gives them only when they alone are asked for, which is done once
 * then, for every version of the title */
export function mp4For(item: Item, playback: Playback, version: Version): Promise<string> {
    if (version.mp4 || playback.mp4s) {
        return Promise.resolve(version.mp4);
    }
    return cached(videosUrl(item, 'progressive'), VIDEOS_TTL, toPlayback, getWithAccount).then(function (download) {
        var names: ('standard' | 'spoken' | 'described' | 'signed')[] = ['standard', 'spoken', 'described', 'signed'];
        for (var i = 0; i < names.length; i++) {
            playback[names[i]].mp4 = playback[names[i]].mp4 || download[names[i]].mp4;
        }
        playback.mp4s = true;
        return version.mp4;
    }, function () {
        return '';
    });
}

function videosUrl(item: Item, delivery: string): string {
    return backend.login + '/account/items/' + item.id + '/videos?delivery=' + delivery + '&' + streamParams();
}

/** Where the user stopped watching (seconds; 0 = from the start) */
export function watchedPosition(item: Item): Promise<number> {
    return getWatched().then(function (watched) {
        return resumeAt(watched[item.id]);
    }, function () {
        return 0;
    });
}

/** Reports the watched position to DR, so "Se videre" and resuming work on
 * every device; the cached lists are dropped so the next look asks DR again */
export function reportPosition(item: Item, seconds: number): Promise<void> {
    var url = backend.login + '/account/profile/watched/' + item.id + '?position=' + Math.floor(seconds) + '&' + short(true);
    return putWithLogin(url).then(function (stored) {
        // The new backend stores no position under a minute, and then answers without the record: the lists
        // are as they were, and are not asked for again
        if (stored || backend.name !== 'new') {
            positionsChanged();
        }
    });
}
