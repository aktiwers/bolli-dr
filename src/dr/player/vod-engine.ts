// On-demand HLS through Media Source Extensions. DR's on-demand streams are
// HLS v6 with fMP4 segments (byte ranges in one file per track) and audio as
// a separate track, which the TV's native HLS player (webOS 3.x) cannot play.
// The engine picks the best video variant up to the requested height, keeps
// about 20 s buffered ahead per track and removes what lies behind to save
// memory. When adaptive, a slow network steps one variant down, and a fast one
// back up after a calm while. HLS AES-128
// encrypted segments are decrypted with WebCrypto, the key from the playlist's
// EXT-X-KEY; other encryption methods fail. prefetchStart fetches a title's
// playlists and key ahead, saving ~0.45 s of sequential requests at the start.
//
// Quick starts: this TV's browser shows a start's picture only once about 3 s
// of media are in, unless the length it was told lies within 10 s of the
// playhead. So a start tells it the video ends WINDOW_S after the start (its
// window) and feeds no further, and tells the real length once the picture has
// moved. And the segment the picture lands in is asked for in pieces, a small
// one first (a 1080p segment is ~11 MB: whole, the picture waited for all of
// it), the init sections and the first pieces while the Media Source opens.
// DR's protected titles have no byte ranges: a segment (encrypted) at an
// address of its own. Its pieces are asked for by Range all the same: the
// boxes in the first tell how long it is, and its last goes to the file's end.
//
// In play no request is larger than PIECE_MAX: an answer of a whole 4K segment
// (20 MB) holds the page for a tenth of a second while its bytes are read and
// appended, at every segment; one of 4 MB is not felt. Three requests can be
// larger, each once after a landing: the part before a keyframe (askBefore:
// in pieces it would come a round trip later for each, the feed standing still
// meanwhile), a segment the buffer holds a part of that could not be removed
// while the video seeks (next: whole, in one append), and the first piece of a
// landing late in a protected segment without byte ranges (its bytes up to the
// landing, which has no keyframe to cut at: 8 s into a 1080p one, about 11 MB).
// And a title that pieces did not serve has larger ones from then on: whole
// segments after a piece that does not decrypt or does not tell its segment's
// length, a segment's rest in one after a full buffer had a segment begun anew
// (wholeRests, below).
//
// A full buffer: this TV's browser takes no piece that would bring a video
// buffer past about 85 MB, and frees what was played by itself once a piece it
// took leaves it above about 80 (then all before the keyframe the playhead is
// at). Four 4K segments are that much, and a piece of 4 MB always fits under
// the first mark from below the second: in plain play the TV frees by itself
// and refuses nothing. A piece it does refuse (a landing's first can be
// larger) stays first in line, room is made for it (makeRoom) and it goes in
// at an updateend after that. Where that room would come out of the buffered
// part a segment is half into (this browser then drops what follows of that
// segment), the piece goes in as smaller ones instead: one the buffer takes
// that fills it past the mark has the TV free what was played, and that costs
// the segment nothing. A TV that frees nothing by itself has that segment
// begun anew, once: from then on a segment's rest comes in one request
// (wholeRests), so that a full buffer finds no segment half in.
// A seek to a time within SEEK_S before a buffered part lands where that part
// begins; to one further before it, this TV's seek waits for the media before
// the part, so the engine feeds it.
//
// A start or a jump that lands CUT_S or more into a picture segment (one with a
// byte range, clear) is fed from the keyframe before the landing (fragment.ts):
// the segment's first INDEX_BYTES first (its moof), then the moof cut to begin at
// that keyframe, and the segment's bytes from there. The TV gets and works
// through no pictures before it (a landing 8 s into a 4K segment: about 2 MB and
// 20 pictures instead of 18 MB and 220). Where the moof cannot be cut, those first
// bytes are the segment's first piece. The buffer then holds the segment from
// that keyframe on: a seek before it begins the segment anew, as one whose
// beginning the TV freed. Once the picture runs, the feed stands between
// segments and the line brings it with FAR_S still ahead, the part before the
// keyframe follows as a fragment of its own (askBefore): one press of Left
// after the start lands in the buffer, as when the segment came whole. The
// feed stands still while that part comes: a landing elsewhere that waits for
// the feed, or from which Left no longer reaches that part, has it give way
// (givesWay), as does a picture that stands.
//
// And the picture lands on a keyframe (landAt): a start or a jump to a time
// the buffer does not hold goes to the keyframe at or before it, LAND_S on, so
// the TV works through no pictures before it. Less than CUT_S into a segment
// that is the segment's start; further in, the keyframe its moof names (the
// seek waits for that read, which the feed asks for first anyway: one seek
// still, and no request more). A segment that cannot be cut (encrypted, no byte
// range) is landed in where asked, as before.

import { getText } from '../../core/http.js';
import { attrs, Master, parseMaster, pickVariant, resolveUrl, Variant } from '../../player/hls.js';
import { Cut, cutAt, Keyframe, keyframeAt, MARGIN } from './fragment.js';

/** Buffer this far ahead of the playhead (seconds) */
var AHEAD = 20;
/** Keep this much behind it (Left jumps back without a new download) */
var BEHIND = 10;
var TICK_MS = 500;
var RETRIES = 3;
/** A segment (1080p: ~11 MB) may take this long */
var TIMEOUT_MS = 30000;
/** Downloads keep being retried while this much is still buffered ahead (seconds) */
var STILL_AHEAD = 3;
/** Step down when the measured speed is below this share of a variant's bandwidth */
var SLOW = 1.15;
/** Step up again to the best variant the measured speed carries this many times over, with at least HIGH_S buffered
 * ahead and CALM_MS since the start or the last step (straight there, not a variant at a time: one switch back to
 * 4K instead of up to five) */
var UP = 1.5;
var HIGH_S = 15;
var CALM_MS = 10000;
/** Playlists and keys fetched for a start (ahead of it, or by it) are cached this long, so a start soon after
 * reuses them */
var AHEAD_KEEP_MS = 2 * 60 * 1000;
/** A start's window: the TV is told the video ends this far after the start (s) until its picture has moved, as
 * this TV's browser starts at once within 10 s of the end (else after ~3 s of fed media) */
var WINDOW_S = 9.5;
/** The window lifts once the picture has moved LIFT_S and LIFT_MS have passed since it began to (told the real
 * length sooner, the TV may not have shown a frame yet and waits for its 3 s after all), or the playhead is within
 * LIFT_END_S of the window's end */
var LIFT_S = 0.25;
var LIFT_MS = 600;
var LIFT_END_S = 0.5;
/** A start keeps its window only on a line whose first video piece came at this many times the variant's bandwidth
 * (its round trip counted in: a small piece reads slower than the line is). Above it the pieces that follow, sized
 * by the line (LEAD_S), are there before the picture needs them; below it the picture would begin and stand. */
var QUICK_SPEED = 1.25;
/** Of a segment that runs past the window, this share of the bytes its time within the window stands for is fed;
 * nothing of one that begins less than SLIVER_S before the window's end */
var SHARE = 0.9;
var SLIVER_S = 1;
/** The first piece asked for after a start or a seek: the bytes up to where the picture lands and FIRST_S on, by
 * the segment's average (FIRST_SLACK times that: a segment begins with its largest frame), FIRST_BYTES at least.
 * The pieces after it double up to PIECE_MAX, and are that large once FAR_S are buffered ahead (the header; the
 * rest of the segment in one where wholeRests says so). A segment up to SMALL_BYTES (audio) is one piece; no piece
 * leaves less than TAIL_BYTES behind it */
var FIRST_S = 0.5;
var FIRST_SLACK = 1.15;
var FIRST_BYTES = 512 * 1024;
var PIECE_MAX = 4 * 1024 * 1024;
/** A request brings no more than the line does before the playhead reaches the end of what is fed, less this (s:
 * the round trip and the append) */
var LEAD_S = 0.3;
/** A piece the buffer refused is not cut into parts smaller than this */
var PART_MIN = 256 * 1024;
var FAR_S = 3;
var SMALL_BYTES = 768 * 1024;
var TAIL_BYTES = 256 * 1024;
/** A video download counts as a measure of the line from this size on (a small one's time is mostly the round
 * trip), as a whole segment does */
var MEASURE_BYTES = 2 * 1024 * 1024;
/** A seek that has to remove from the buffers waits for one still on its way (a removal at the segment the video
 * seeks into hangs this TV's Media Source), at most this long from when it was asked (ms): then it goes plain */
var SEEK_WAIT_MS = 1200;
/** A segment counts as partly in the buffer when the buffer holds more than this of it (s), its first and last
 * EDGE_S not counted (buffered parts end a little past a segment's ends) */
var PARTLY_S = 0.05;
var EDGE_S = 0.1;
/** A time counts as buffered when a buffered part begins no later than this after it (s): a seek there lands where
 * that part begins (snapped). Past a longer gap the seek waits for the media before that part, so it is fed */
var SEEK_S = 0.04;
/** A landing this far into a picture segment (s) is fed from the keyframe before it (DR's keyframes are 2 s apart:
 * nearer the segment's start there is none to begin at), its moof read first, in the segment's first INDEX_BYTES
 * (DR's: 3100 bytes for 250 pictures) */
var CUT_S = 2.1;
var INDEX_BYTES = 8192;
/** A landing on a keyframe is this far past it (s): a cut keeps MARGIN before its landing (a seek that lands less
 * than that after the keyframe a segment's feed began at needs the segment from before it), and the TV works
 * through two or three pictures at most */
var LAND_S = 0.12;
/** A seek waits for a moof's read only from a video that plays on this long before its end (s) */
var END_HOLD_S = 1;
/** A segment that ends less than this after a time (s) counts as over at it */
var OVER_S = 0.05;
/** A start lands no nearer than this before the end of a sound segment that comes whole (s; a protected title's,
 * without byte ranges): its window holds back the next one, which ends past it, and is lifted only once the
 * picture has moved LIFT_MS (seen by the tick), the next one asked then */
var WHOLE_LEAD_S = 1.5;
/** A seek lands no later than this before the title's end (s): past it no segment is fed (the last one counts as
 * over), and it would never end */
var LAST_S = 2 * OVER_S;

/** The failure of a stream whose playlists DR refused (HTTP 403: how DR's own player knows a viewer abroad) */
export var REFUSED = 'refused';

/** Quick starts (the header) for the engines made from now on; off, an engine asks and tells as before them: whole
 * segments, the whole length (a switch to compare the two on a TV) */
var quick = true;

export function setQuick(on: boolean): void {
    quick = on;
}

interface Ahead<T> {
    at: number;
    value: Promise<T>;
    /** The time it took to come (ms; 0: not there yet) */
    ms: number;
    /** Its request (media only): given up while on its way when its start is no longer wanted */
    xhr?: XMLHttpRequest;
}

/** The playlists of the titles got ready last, AHEAD_TEXTS of them at most (a title has three: its master's and the
 * two picked from it, long ones for a long title): what a way back over the last tiles starts from */
var aheadTexts: { [url: string]: Ahead<string> } = {};
var AHEAD_TEXTS = 12;
var aheadKeys: { [url: string]: Ahead<CryptoKey> } = {};
/** When the oldest of what was fetched ahead goes stale (sweepAhead) */
var aheadStaleAt = 0;
/** The first media of the start prepared last (prefetchStart): its init sections and first pieces, by address and
 * bytes; each is taken once. Which start they are of: its master playlist's address and where it starts ('' once a
 * start took one); aheadCut: some of them were given up on their way, and a rest there again asks for those */
var aheadBytes: { [key: string]: Ahead<ArrayBuffer> } = {};
var aheadStart = '';
var aheadCut = false;
/** Counts dropAhead's calls: a start that was being prepared when one came asks for no media */
var aheadDrops = 0;
/** A first piece is fetched ahead up to this size (a start mid-segment needs the segment's bytes up to there: too
 * much for every rest) */
var AHEAD_BYTES_MAX = 1536 * 1024;
/** In place of the request of bytes that were fetched ahead */
var NO_REQUEST = { abort: function () { return undefined; } } as unknown as XMLHttpRequest;

function bytesKey(url: string, range: ByteRange | null): string {
    return url + '#' + (range ? range.offset + '+' + range.length : '');
}

/** Bytes asked for: their request and themselves; ahead: they were fetched ahead (the entry knows what they took) */
interface Bytes {
    xhr: XMLHttpRequest;
    done: Promise<ArrayBuffer>;
    ahead?: Ahead<ArrayBuffer>;
}

/** The bytes of url (or a range of it): those fetched ahead for a start (taken once), else fetched now */
function bytesOf(url: string, range: ByteRange | null, whole?: boolean): Bytes {
    var key = bytesKey(url, range);
    var had = aheadBytes[key];
    if (had) {
        delete aheadBytes[key];
        aheadStart = '';
        if (Date.now() - had.at < AHEAD_KEEP_MS) {
            return { xhr: NO_REQUEST, done: had.value, ahead: had };
        }
    }
    return fetchBytes(url, range, whole);
}

/** Drops everything fetched ahead that is stale. Called wherever a playlist, a key or a piece is asked for, so while
 * a title plays too; the maps are looked through only once something in them can be stale */
function sweepAhead(now: number): void {
    if (now < aheadStaleAt) {
        return;
    }
    var oldest = now;
    var maps: { [url: string]: Ahead<unknown> }[] = [aheadTexts, aheadKeys, aheadBytes];
    for (var i = 0; i < maps.length; i++) {
        var map = maps[i];
        for (var u in map) {
            if (now - map[u].at >= AHEAD_KEEP_MS) {
                delete map[u];
            } else if (map[u].at < oldest) {
                oldest = map[u].at;
            }
        }
    }
    aheadStaleAt = oldest + AHEAD_KEEP_MS;
}

/** url's cached result in map, else make(url), cached; failures and stale entries are dropped */
function ahead<T>(map: { [url: string]: Ahead<T> }, url: string, make: (url: string) => Promise<T>): Promise<T> {
    var now = Date.now();
    sweepAhead(now);
    // (the entry asked for is checked by itself, whatever the sweep left)
    var had = map[url];
    if (had && now - had.at < AHEAD_KEEP_MS) {
        return had.value;
    }
    var entry: Ahead<T> = map[url] = { at: now, value: make(url), ms: 0 };
    entry.value.then(function () {
        entry.ms = Math.max(1, Date.now() - entry.at);
    }, function () {
        if (map[url] === entry) {
            delete map[url];
        }
    });
    return entry.value;
}

/** A playlist for a start: from the cache, else fetched now and cached, the oldest kept making way for it */
function textOf(url: string): Promise<string> {
    var had = aheadTexts[url];
    var value = ahead(aheadTexts, url, getText);
    if (aheadTexts[url] !== had) {
        var urls = Object.keys(aheadTexts);
        if (urls.length > AHEAD_TEXTS) {
            delete aheadTexts[urls[0]];
        }
    }
    return value;
}

function keyAt(url: string): Promise<CryptoKey> {
    return ahead(aheadKeys, url, function () { return fetchBytes(url, null).done.then(importAesKey); });
}

/** A media playlist's first AES-128 key URL ('': none), without a full parse */
function firstKey(text: string, base: string): string {
    var at = text.indexOf('#EXT-X-KEY:');
    var end = text.indexOf('\n', at);
    var k = at < 0 ? {} as { [name: string]: string } : attrs(text.slice(at, end < 0 ? text.length : end).trim());
    return k.METHOD === 'AES-128' && k.URI ? resolveUrl(k.URI, base) : '';
}

/** Prepares a start of the title at masterUrl: its master playlist, the video and audio playlists picked for
 * maxHeight and their first keys, cached for AHEAD_KEEP_MS; and, with startAt (s) given and quick starts on, the
 * init sections and the first pieces a start from there asks for (one start's at a time) */
export function prefetchStart(masterUrl: string, maxHeight: number, startAt?: number): void {
    // Already prepared, or played recently; its first pieces again when another start's took their place or some
    // were given up (the focus back on a tile it rested on before), from the playlists kept
    var had = aheadTexts[masterUrl];
    var start = masterUrl + ' ' + startAt;
    if (had && Date.now() - had.at < AHEAD_KEEP_MS && (startAt === undefined || !quick || aheadStart === start && !aheadCut)) {
        return;
    }
    var drops = aheadDrops;
    textOf(masterUrl).then(function (text) {
        // (the focus left the title meanwhile: no more is asked for it; a rest on it again goes on from here)
        if (drops !== aheadDrops) {
            return undefined;
        }
        var master = playableMaster(text, masterUrl);
        var variant = pickVariant(master.variants, maxHeight);
        if (!variant) {
            return;
        }
        var bandwidth = variant.bandwidth;
        var audioUrl = master.audio[variant.audio] || '';
        var urls = audioUrl ? [variant.url, audioUrl] : [variant.url];
        var texts = urls.map(function (url) {
            return textOf(url).then(function (media) {
                var key = firstKey(media, url);
                if (key && drops === aheadDrops) {
                    keyAt(key);
                }
                return media;
            });
        });
        if (startAt === undefined || !quick) {
            return undefined;
        }
        return Promise.all(texts).then(function (got) {
            // (the focus left the title meanwhile: its playlists stay, no media is asked for)
            if (drops !== aheadDrops) {
                return undefined;
            }
            var medias = got.map(function (media, i) { return parseMedia(media, urls[i]); });
            var t = snappedTo(medias[0].segments, startAt as number);
            var first = medias[0].segments[segmentAt(medias[0].segments, t)];
            var land = landAt(first, t, null);
            land = land < 0 ? land : clearOfSound(medias, land);
            // Another start's pieces make way; this one's own that are there stay, and only what was given up is
            // asked for again
            if (aheadStart !== start) {
                abortAhead();
                aheadBytes = {};
                aheadStart = start;
            }
            aheadCut = false;
            // (where the start lands on a keyframe its moof names: that read first, as the start makes it)
            if (land >= 0) {
                prefetchFrom(medias, bandwidth, land, windowFor(land, medias[0].duration));
                return undefined;
            }
            var read = fetchAhead(first.url, indexOf(first));
            return read.then(function (data) {
                prefetchFrom(medias, bandwidth, landAt(first, t, new Uint8Array(data)), heldWindow(first, t, medias[0].duration), read);
            });
        });
    }).then(null, function () { return undefined; });
}

/** Fetches ahead the init sections and first pieces of a start that lands at (s), its window ending at w (read: the
 * moof's read of its picture segment, when it was made for the landing) */
function prefetchFrom(medias: Media[], bandwidth: number, at: number, w: number, read?: Promise<ArrayBuffer>): void {
    medias.forEach(function (media, i) {
        var init = media.init;
        var seg = media.segments[i ? segmentIn(media.segments, at) : segmentAt(media.segments, at)];
        if (init) {
            fetchAhead(init.url, init.range);
        }
        if (!seg) {
            return;
        }
        // (as the engine asks: a video segment without a byte range by its variant's bandwidth, whole when
        // that is all of it; a sound segment without one whole)
        var total = lengthOf(seg, i ? 0 : bandwidth);
        // (a landing late in a picture segment, its moof read: the first piece from the keyframe before the landing,
        // or after the read where it cannot be cut)
        if (!i && read && cuttable(seg, at)) {
            read.then(function (data) {
                var bytes = new Uint8Array(data);
                var keyframe = keyframeOf(bytes, seg, at);
                var from = keyframe ? keyframe.at : bytes.length;
                var end = pieceTo(seg, total, from, 0, at, w, 0, 0, keyframe ? keyframe.end : 0);
                if (end > from && end - from <= AHEAD_BYTES_MAX) {
                    fetchAhead(seg.url, { offset: (seg.range as ByteRange).offset + from, length: end - from });
                }
            }, function () { return undefined; });
            return;
        }
        var to = total ? pieceTo(seg, total, 0, 0, at, w, 0, 0) : 0;
        var whole = !seg.range && to >= total;
        if (to <= AHEAD_BYTES_MAX && (whole || to > 0)) {
            fetchAhead(seg.url, whole ? null : { offset: seg.range ? seg.range.offset : 0, length: to }, !seg.range);
        }
    });
}

function fetchAhead(url: string, range: ByteRange | null, whole?: boolean): Promise<ArrayBuffer> {
    var key = bytesKey(url, range);
    var xhr = NO_REQUEST;
    var value = ahead(aheadBytes, key, function () {
        var req = fetchBytes(url, range, whole);
        xhr = req.xhr;
        return req.done;
    });
    if (xhr !== NO_REQUEST) {
        aheadBytes[key].xhr = xhr;
    }
    return value;
}

/** The start prepared last is no longer wanted (the focus left its title): its media still on its way is given up,
 * and no more of it is asked for. What a start has taken is the start's own; what is there stays for a way back */
export function dropAhead(): void {
    aheadDrops++;
    abortAhead();
}

/** Gives up the media fetched ahead that is still on its way: a start that comes after all fetches its own */
function abortAhead(): void {
    for (var key in aheadBytes) {
        var had = aheadBytes[key];
        if (!had.ms && had.xhr) {
            delete aheadBytes[key];
            aheadCut = true;
            had.xhr.abort();
        }
    }
}

/** Whether the TV's Media Source decodes a video codec: asked once a codec (a master playlist is read at every
 * preparation and every start, and names the same few) */
var decodes: { [codec: string]: boolean } = {};

/** The master playlist with only the variants the TV's Media Source can decode */
function playableMaster(text: string, url: string): Master {
    var master = parseMaster(text, url);
    master.variants = master.variants.filter(function (v) {
        var codec = videoCodec(v);
        var can = decodes[codec];
        if (can === undefined) {
            can = decodes[codec] = MediaSource.isTypeSupported('video/mp4; codecs="' + codec + '"');
        }
        return can;
    });
    return master;
}

export interface ByteRange {
    offset: number;
    length: number;
}

/** An HLS AES-128 key, one per EXT-X-KEY line; iv null: each segment's sequence number is its IV */
export interface SegmentKey {
    url: string;
    iv: Uint8Array | null;
}

export interface Segment {
    url: string;
    start: number;
    duration: number;
    range: ByteRange | null;
    key: SegmentKey | null;
    /** Its media sequence number (the IV when the key line has none) */
    seq: number;
    /** Its byte range was learnt from its first piece (it has an address of its own and no byte range): the least
     * it holds, so its last piece is asked to the file's end */
    learnt?: boolean;
}

export interface Media {
    init: { url: string; range: ByteRange | null; key: SegmentKey | null } | null;
    segments: Segment[];
    duration: number;
    /** An encryption method the engine cannot play ('' = none) */
    unsupported: string;
}

function byteRange(value: string, previousEnd: number): ByteRange {
    var at = value.indexOf('@');
    return at < 0 ? { length: +value, offset: previousEnd } : { length: +value.slice(0, at), offset: +value.slice(at + 1) };
}


/** The IV of a segment whose key line has none: its sequence number, big-endian (RFC 8216 5.2) */
export function sequenceIv(sequence: number): Uint8Array {
    var iv = new Uint8Array(16);
    for (var i = 0; i < 4; i++) {
        iv[15 - i] = (sequence >>> (8 * i)) & 255;
    }
    return iv;
}

/** An IV attribute ("0x" and 32 hex digits) */
function parseIv(hex: string): Uint8Array {
    var digits = hex.replace(/^0x/i, '');
    var iv = new Uint8Array(16);
    for (var i = 0; i < 16; i++) {
        iv[i] = parseInt(digits.substr(i * 2, 2), 16) || 0;
    }
    return iv;
}

/** The IV a segment is decrypted with */
export function segmentIv(segment: { key: SegmentKey | null; seq: number }): Uint8Array {
    return segment.key && segment.key.iv ? segment.key.iv : sequenceIv(segment.seq);
}

/** What a media playlist's tags have set for the segments that follow them */
interface Tags {
    duration: number;
    range: ByteRange | null;
    /** Where the last byte range ended: one without an offset begins there */
    end: number;
    sequence: number;
    key: SegmentKey | null;
}

/** A tag's line of a media playlist: what it sets. A function of its own, apart from the loop over the lines: the
 * TV's engine compiles the two quickly, where one large function stops a start for 30 ms the first time it is hot */
function readTag(line: string, media: Media, tags: Tags, base: string): void {
    if (line.lastIndexOf('#EXTINF:', 0) === 0) {
        tags.duration = parseFloat(line.slice(8));
    } else if (line.lastIndexOf('#EXT-X-BYTERANGE:', 0) === 0) {
        tags.range = byteRange(line.slice(17), tags.end);
        tags.end = tags.range.offset + tags.range.length;
    } else if (line.lastIndexOf('#EXT-X-MEDIA-SEQUENCE:', 0) === 0) {
        tags.sequence = parseInt(line.slice(22), 10) || 0;
    } else if (line.lastIndexOf('#EXT-X-KEY:', 0) === 0) {
        var k = attrs(line);
        tags.key = k.METHOD === 'AES-128' ? { url: resolveUrl(k.URI, base), iv: k.IV ? parseIv(k.IV) : null } : null;
        if (k.METHOD && k.METHOD !== 'AES-128' && k.METHOD !== 'NONE') {
            media.unsupported = k.METHOD;
        }
    } else if (line.lastIndexOf('#EXT-X-MAP:', 0) === 0) {
        var map = attrs(line);
        media.init = {
            url: resolveUrl(map.URI, base), range: map.BYTERANGE ? byteRange(map.BYTERANGE, 0) : null,
            // An encrypted init section always has its IV on the key line
            key: tags.key && tags.key.iv ? tags.key : null
        };
    }
}

/** A media playlist read in one pass over its text, without a list of its lines: a title's two are read at every
 * preparation and every start, and an hour's has some thousand lines */
export function parseMedia(text: string, base: string): Media {
    var media: Media = { init: null, segments: [], duration: 0, unsupported: '' };
    var segments = media.segments;
    var tags: Tags = { duration: 0, range: null, end: 0, sequence: 0, key: null };
    var total = 0;
    // Byte-range segments share one file: its URL is resolved once; the playlist's own directory, which the
    // addresses beside it are joined to, is found once too
    var lastLine = '';
    var lastUrl = '';
    var dir = '';
    var length = text.length;
    // (a byte order mark is no part of the first line)
    var next = text.charCodeAt(0) === 0xFEFF ? 1 : 0;
    while (next < length) {
        var from = next;
        var to = text.indexOf('\n', from);
        if (to < 0) {
            to = length;
        }
        next = to + 1;
        // (the line without the white space around it, a carriage return too)
        while (from < to && text.charCodeAt(from) <= 32) {
            from++;
        }
        while (to > from && text.charCodeAt(to - 1) <= 32) {
            to--;
        }
        if (from === to) {
            continue;
        }
        var line = text.substring(from, to);
        var c = text.charCodeAt(from);
        if (c === 35) {
            readTag(line, media, tags, base);
            continue;
        }
        // Not a tag: a segment's address
        if (line !== lastLine) {
            lastLine = line;
            lastUrl = c === 47 || c === 104 && /^https?:\/\//.test(line) ? resolveUrl(line, base) : (dir || (dir = resolveUrl('', base))) + line;
        }
        segments.push({ url: lastUrl, start: total, duration: tags.duration, range: tags.range, key: tags.key, seq: tags.sequence });
        total += tags.duration;
        tags.range = null;
        tags.sequence++;
    }
    media.duration = total;
    return media;
}

/** A variant's video codec (DR's: avc1.…) */
function videoCodec(v: Variant): string {
    var codecs = v.codecs.split(',');
    return codecs.filter(function (c) { return /^(avc|hvc|hev)/.test(c); })[0] || codecs[0];
}

/** Index of the segment playing at time t */
export function segmentAt(segments: Segment[], t: number): number {
    for (var i = 0; i < segments.length; i++) {
        if (segments[i].start + segments[i].duration > t + OVER_S) {
            return i;
        }
    }
    return segments.length;
}

/** The index of the segment t lies in: segmentAt's, or the one before it where that one begins after t (segmentAt
 * passes over a segment that ends less than OVER_S after t). Where a sound track's feed begins for a landing (the
 * picture's landing is moved to the next segment's start instead: snappedTo) */
function segmentIn(segments: Segment[], t: number): number {
    var k = segmentAt(segments, t);
    return k > 0 && k < segments.length && segments[k].start > t ? k - 1 : k;
}

/** The segment playing at time t, for what may leave a buffer: a segment's last moments, which segmentAt counts as
 * the next one's, are still its own */
function segmentOf(segments: Segment[], t: number): Segment {
    return segments[Math.min(segmentIn(segments, t), segments.length - 1)];
}

/** The bytes of url (or a range of it; of length 0: to the file's end); rejects with the HTTP status (0: no
 * response) or 'timeout' */
function fetchBytes(url: string, range: ByteRange | null, whole?: boolean): { xhr: XMLHttpRequest; done: Promise<ArrayBuffer> } {
    var xhr = new XMLHttpRequest();
    var done = new Promise<ArrayBuffer>(function (resolve, reject) {
        xhr.open('GET', url, true);
        xhr.responseType = 'arraybuffer';
        if (range) {
            xhr.setRequestHeader('Range', 'bytes=' + range.offset + '-' + (range.length ? range.offset + range.length - 1 : ''));
        }
        // A server that ignores the range answers with the whole file, a title's whole track: given up at its
        // headers, before it fills the TV's memory (whole: a segment of its own, whose length a first piece learns;
        // a range from the file's start to its end asks for the whole file anyway)
        if (range && !whole && (range.offset || range.length)) {
            xhr.onreadystatechange = function () {
                if (xhr.readyState >= 2) {
                    xhr.onreadystatechange = null;
                    if (xhr.status === 200) {
                        reject(200);
                        xhr.abort();
                    }
                }
            };
        }
        xhr.timeout = TIMEOUT_MS;
        xhr.onload = function () {
            if (xhr.status >= 200 && xhr.status < 300) {
                resolve(xhr.response as ArrayBuffer);
            } else {
                reject(xhr.status);
            }
        };
        xhr.onerror = xhr.onabort = function () {
            reject(0);
        };
        xhr.ontimeout = function () {
            reject('timeout');
        };
        xhr.send();
    });
    return { xhr: xhr, done: done };
}

/** An AES-128 key as fetched (16 bytes), ready for decrypting (and for making a piece's padding: aesDecryptPiece) */
export function importAesKey(raw: ArrayBuffer): Promise<CryptoKey> {
    return crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt', 'encrypt']) as Promise<CryptoKey>;
}

/** A segment as HLS AES-128 encrypts it: AES-CBC with PKCS7 padding */
export function aesDecrypt(key: CryptoKey, iv: Uint8Array, data: ArrayBuffer): Promise<ArrayBuffer> {
    return crypto.subtle.decrypt({ name: 'AES-CBC', iv: iv }, key, data) as Promise<ArrayBuffer>;
}

/** A piece of such a segment: whole cipher blocks, iv the block before them (the segment's IV for its first piece);
 * last: the segment's end, which has its padding. Any other piece ends without the padding WebCrypto insists on, so
 * one is made for it: the block that decrypts, after the piece's last block, to a block of padding */
export function aesDecryptPiece(key: CryptoKey, iv: Uint8Array, data: ArrayBuffer, last: boolean): Promise<ArrayBuffer> {
    if (last) {
        return aesDecrypt(key, iv, data);
    }
    var bytes = new Uint8Array(data);
    var tail = new Uint8Array(data.slice(data.byteLength - 16));
    return (crypto.subtle.encrypt({ name: 'AES-CBC', iv: tail }, key, new Uint8Array(0)) as Promise<ArrayBuffer>).then(function (pad) {
        var padded = new Uint8Array(bytes.length + 16);
        padded.set(bytes);
        padded.set(new Uint8Array(pad, 0, 16), bytes.length);
        return aesDecrypt(key, iv, padded.buffer as ArrayBuffer);
    });
}

/** The end of the buffered range that contains t (t itself when none does);
 * slack: a range starting this far after t still counts (seeks pass a small one) */
function bufferedEnd(b: TimeRanges, t: number, slack?: number): number {
    for (var i = 0; i < b.length; i++) {
        if (b.start(i) <= t + (slack === undefined ? 0.3 : slack) && b.end(i) > t) {
            return b.end(i);
        }
    }
    return t;
}

/** Where the buffered range that contains t begins (t itself when none does) */
function bufferedStart(b: TimeRanges, t: number): number {
    for (var i = 0; i < b.length; i++) {
        if (b.start(i) <= t && b.end(i) > t) {
            return b.start(i);
        }
    }
    return t;
}

/** Whether b holds the whole of segment */
function holds(b: TimeRanges, segment: Segment): boolean {
    for (var i = 0; i < b.length; i++) {
        if (b.start(i) <= segment.start + EDGE_S && b.end(i) >= segment.start + segment.duration - EDGE_S) {
            return true;
        }
    }
    return false;
}

/** Whether b holds a part of segment. A segment goes into a buffer from its start only: fed while a part of it is
 * there, it goes in over that part, and under the picture that makes it stand. So that part is removed first. */
function holdsPart(b: TimeRanges, segment: Segment): boolean {
    return heldWithin(b, segment.start + EDGE_S, segment.start + segment.duration - EDGE_S) > PARTLY_S;
}

/** How much of from..to b holds (s) */
function heldWithin(b: TimeRanges, from: number, to: number): number {
    var held = 0;
    for (var i = 0; i < b.length; i++) {
        held += Math.max(0, Math.min(b.end(i), to) - Math.max(b.start(i), from));
    }
    return held;
}

/** Whether b holds a part of segment that begins after t */
function beginsAfter(b: TimeRanges, segment: Segment, t: number): boolean {
    for (var i = 0; i < b.length; i++) {
        if (b.start(i) > t + SEEK_S && b.start(i) < segment.start + segment.duration - EDGE_S) {
            return true;
        }
    }
    return false;
}

/** Where a start's window ends (s; 0: none, for a start this near the end) */
function windowFor(at: number, length: number): number {
    return length - at > WINDOW_S + 1 ? at + WINDOW_S : 0;
}

/** t, or where the next segment begins when t lies in a segment's last moments: such a time counts as the next
 * segment's (segmentAt), which is fed from its start, and the picture would wait at the gap before it */
function snappedTo(segments: Segment[], t: number): number {
    var k = segmentAt(segments, t);
    return k < segments.length && segments[k].start > t ? segments[k].start : t;
}

/** Where a start with a window lands (medias: the picture's, the sound's): at land, or, when the sound segment land
 * lies in comes whole and ends less than WHOLE_LEAD_S after it, LAND_S past that end (the picture from the keyframe
 * before, as at land: a protected title's segments are fed from their start). With only that much sound the
 * picture would stand for good: the TV wants a moment of both tracks to show it, and the window lifts only once it
 * has moved a while (DR's sound segments run 10.0053 s, its pictures' 10 s: a landing on a picture segment's
 * keyframe lies just before a sound segment's end in a title's first half hour) */
function clearOfSound(medias: Media[], land: number): number {
    var sound = medias[1] ? medias[1].segments : [];
    var seg = sound[segmentIn(sound, land)];
    var end = seg ? seg.start + seg.duration : 0;
    return seg && !seg.range && end - land < WHOLE_LEAD_S && windowFor(land, medias[0].duration) ? end + LAND_S : land;
}

/** The bytes seg holds: its byte range's; without one, at most what bps (its variant's peak bandwidth, bits/s)
 * brings in its time, in whole cipher blocks when it is encrypted (0: not known, it is asked for whole) */
function lengthOf(seg: Segment, bps: number): number {
    if (seg.range) {
        return seg.range.length;
    }
    var bytes = Math.floor(bps * seg.duration / 8);
    return seg.key ? bytes - bytes % 16 : bytes;
}

/** The top-level boxes of an fMP4 segment */
var BOXES = /^(styp|sidx|ssix|prft|emsg|moof|mdat|free|skip|mfra)$/;

/** Where the box that runs past bytes ends (the first bytes of an fMP4 segment, its boxes from the first one): the
 * least the segment holds. 0: its boxes end within them, or they are not a segment's */
function boxesEnd(bytes: Uint8Array): number {
    var at = 0;
    while (at + 8 <= bytes.length) {
        var size = bytes[at] * 16777216 + (bytes[at + 1] << 16 | bytes[at + 2] << 8 | bytes[at + 3]);
        if (size < 8 || !BOXES.test(String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]))) {
            return 0;
        }
        at += size;
    }
    return at > bytes.length ? at : 0;
}

/** Whether a landing in seg is fed from the keyframe before it: a picture segment with a byte range (in pieces,
 * clear) the landing lies CUT_S or more into */
function cuttable(seg: Segment, landing: number): boolean {
    return !!seg.range && !seg.key && seg.range.length > SMALL_BYTES && landing >= seg.start + CUT_S && landing < seg.start + seg.duration;
}

/** The read of a cuttable segment's moof: its first INDEX_BYTES */
function indexOf(seg: Segment): ByteRange {
    var range = seg.range as ByteRange;
    return { offset: range.offset, length: Math.min(INDEX_BYTES, range.length) };
}

/** The cut of a cuttable segment at the keyframe before landing, by its moof's read, its first piece's pictures up
 * to FIRST_S past the landing (null: none, the segment goes on after the read) */
function cutOf(read: Uint8Array, seg: Segment, landing: number): Cut | null {
    var range = seg.range as ByteRange;
    return cutAt(read, seg, range.offset, range.length, landing, landing + FIRST_S);
}

/** As cutOf, without its moofs written (where the landing goes, the first piece's bytes) */
function keyframeOf(read: Uint8Array, seg: Segment, landing: number): Keyframe | null {
    var range = seg.range as ByteRange;
    return keyframeAt(read, seg, range.offset, range.length, landing, landing + FIRST_S);
}

/** Where a landing at t in seg (the picture segment t lies in) goes: to the keyframe at or before it, LAND_S on. Less
 * than CUT_S into the segment, its start, LAND_S on too (in a title's first minutes the sound's segment there begins
 * less than that after the picture's: its feed needs no segment before it, soundFrom), but at the title's start
 * (no seek); in a cuttable one, the keyframe its moof names (read: its first INDEX_BYTES; -1: they are needed
 * first); t itself where it cannot be cut */
function landAt(seg: Segment | undefined, t: number, read: Uint8Array | null): number {
    if (!seg || t < seg.start) {
        return t;
    }
    if (t < seg.start + CUT_S) {
        return seg.start ? seg.start + LAND_S : 0;
    }
    if (!cuttable(seg, t)) {
        return t;
    }
    if (!read) {
        return -1;
    }
    var keyframe = keyframeOf(read, seg, t);
    return keyframe ? keyframe.time + LAND_S : t;
}

/** A start's window where its landing waits for a moof's read: from the earliest keyframe it can land on, so it ends
 * less than 10 s after the landing (the start's time is not known before the read) */
function heldWindow(seg: Segment, t: number, length: number): number {
    return windowFor(Math.max(seg.start, t - CUT_S), length);
}

/** Where the next piece of seg (total bytes: lengthOf) ends, asked for from byte at (one past its last byte; at
 * itself: none for now, a window holds it back). piece: the bytes of the piece before it (0: it is the first since
 * the feed moved there), landing: where the picture lands (s), w: the window's end (s; 0: none), rest: the bytes of
 * a piece once FAR_S are buffered ahead (0: they are not: the pieces double), most: the bytes the line brings
 * before the playhead needs them (0: not known, or the picture
 * waits for more than is fed anyway), first: where the first piece's pictures end, known from the moof (a feed
 * from a keyframe; 0: by the segment's average). */
function pieceTo(seg: Segment, total: number, at: number, piece: number, landing: number, w: number, rest: number, most: number, first?: number): number {
    // Of a segment that runs past the window, the share of its bytes that lies within it (a little less: the
    // bytes are not spread evenly over its time); no sliver of it
    var limit = total;
    if (w && seg.start + seg.duration > w) {
        limit = w - seg.start < SLIVER_S ? 0 : Math.floor(total * SHARE * (w - seg.start) / seg.duration);
    }
    // An encrypted segment's pieces are whole cipher blocks
    var block = seg.key ? 16 : 1;
    limit -= limit % block;
    if (at >= limit) {
        return at;
    }
    var size: number;
    if (total <= SMALL_BYTES) {
        size = total;
    } else if (!piece) {
        // The first since the feed moved: up to where the picture lands and FIRST_S on
        size = Math.max(FIRST_BYTES, first ? first - at : Math.ceil(total * FIRST_SLACK * (Math.max(0, landing - seg.start) + FIRST_S) / seg.duration));
    } else {
        size = rest || Math.min(PIECE_MAX, piece * 2);
        // No more than is in before the picture gets there (a larger one makes it stand, and after that this TV
        // wants its seconds of media again); what a first piece at a segment's start is, at least
        if (most && most < size) {
            size = Math.max(most, FIRST_BYTES, Math.ceil(total * FIRST_SLACK * FIRST_S / seg.duration));
        }
    }
    var to = Math.min(limit, at + size);
    // (no sliver left for a request of its own)
    if (limit === total && total - to < TAIL_BYTES) {
        to = total;
    }
    if (to < total) {
        to -= to % block;
    }
    return Math.max(at, to);
}

/** Resets a buffer's parser (it may be mid-segment) */
function resetParser(sb: SourceBuffer): void {
    try {
        sb.abort();
    } catch (e) {
        // The source is no longer open: the stop is near
    }
}

/** What was asked for, in the order it is appended; its bytes once they are in */
interface Slot {
    /** (a view: a part of a piece the buffer refused whole) */
    data: ArrayBuffer | Uint8Array | null;
    init: boolean;
    /** The buffer's parser is reset before it: it begins a segment the parser does not expect */
    fresh: boolean;
    /** Media: the segment it is of and the byte of it it begins at, and where the feed stands once it is in (the
     * segment, the bytes of it) */
    seg: number;
    from: number;
    nextSeg: number;
    nextAt: number;
}

class Track {
    sb: SourceBuffer | null = null;
    /** The segment being fed, and the bytes of it that are in (pieces; whole segments: 0) */
    seg = 0;
    at = 0;
    initAsked = false;
    /** The media request on its way (then being decrypted), and the init section's */
    xhr: XMLHttpRequest | null = null;
    head: XMLHttpRequest | null = null;
    /** Raised when the feed moves and by stop(): media still in flight is then not appended */
    gen = 0;
    queue: Slot[] = [];
    failures = 0;
    /** The bytes of the last piece that came since the feed last moved (0: none yet) */
    piece = 0;
    /** The feed moved: the next data asked for begins where the parser does not expect it */
    moved = false;
    /** The cipher block before the next piece of an encrypted segment: that piece's IV */
    iv: Uint8Array | null = null;
    /** Another variant's playlist (a step down or up), fed from where the next segment begins */
    other: Media | null = null;
    /** The segment whose media the buffer is taking in right now (-1: none) */
    taking = -1;
    /** The segment the buffer's parser stands inside: pieces of it went in, its last one not yet (-1: none) */
    half = -1;
    /** The segment the feed began at a keyframe since it moved (-1: none), and that cut (the keyframe's time, where
     * the first piece from it ends, the part before it); beforeDue: that part is still to come (askBefore) */
    cutSeg = -1;
    cut: Cut | null = null;
    beforeDue = false;
    /** The part before a keyframe asked for since the feed last moved (askBefore; null: none): its segment, its cut
     * (where it ends: the keyframe's time), the first of the two slots that wait for its bytes, and whether those
     * have come (they go into the buffer then) */
    back: { seg: number; cut: Cut; head: Slot; came: boolean } | null = null;
    /** The last moof read (a jump back into its segment cuts it again without a request) */
    read: { seg: Segment; data: ArrayBuffer } | null = null;

    constructor(public media: Media, public mime: string, public isVideo: boolean) {}

    /** The moof read of seg, if it is the last one made */
    readOf(seg: Segment): ArrayBuffer | null {
        return this.read && this.read.seg === seg ? this.read.data : null;
    }

    /** The feed no longer stands in a segment it began at a keyframe */
    uncut(): void {
        this.cutSeg = -1;
        this.cut = null;
        this.beforeDue = false;
    }

    /** Whether media of segment i is asked for, waiting for the buffer or going into it */
    coming(i: number): boolean {
        if (this.taking === i) {
            return true;
        }
        for (var n = 0; n < this.queue.length; n++) {
            if (!this.queue[n].init && this.queue[n].seg === i) {
                return true;
            }
        }
        return false;
    }

    /** Whether the beginning of segment i has gone to the buffer (it came, and no longer waits for the buffer) */
    past(i: number): boolean {
        if (this.seg < i || (this.seg === i && !this.at)) {
            return false;
        }
        for (var n = 0; n < this.queue.length; n++) {
            if (!this.queue[n].init && this.queue[n].seg === i && !this.queue[n].from) {
                return false;
            }
        }
        return true;
    }
}

export class VodEngine {
    private source: MediaSource | null = null;
    private tracks: Track[] = [];
    private master: Master | null = null;
    private variant: Variant | null = null;
    private timer = 0;
    private stopped = false;
    /** Measured download speed (bits per second, smoothed) */
    private speed = 0;
    /** The last video piece's own speed (bits per second, its round trip counted in) */
    private rate = 0;
    /** AES-128 keys by address, fetched once */
    private keys: { [url: string]: Promise<CryptoKey> } = {};
    /** Follow the network: a variant down while it cannot keep up, back up once it can */
    private adaptive = false;
    /** The highest picture height to play */
    private maxHeight = 0;
    /** When the engine began or last stepped (ms): no step up for CALM_MS after it */
    private steppedAt = 0;
    /** Another variant's playlist is on its way */
    private switching = false;
    /** Its listeners on the shared video element, removed by stop() */
    private listeners: { [event: string]: () => void } = {};
    /** The MediaSource's object URL (revoked once open, or on stop) */
    private url = '';
    /** Quick starts for this engine (setQuick), and segments in pieces (not once a piece failed to decrypt) */
    private quick = quick;
    private pieces = quick;
    /** A segment's rest comes in one request: a full buffer had one that was half in begun anew (makeRoom) */
    private wholeRests = false;
    /** The video's real length (s) */
    private length = 0;
    /** Where the window ends (s) while the TV is told the video ends there; 0: none */
    private window = 0;
    /** Where the start or the last seek lands (s) */
    private landing = 0;
    /** When and where the picture last began to move after a start or a seek (ms, s; 0: not since) */
    private flowedAt = 0;
    private flowedFrom = 0;
    /** The real length is to be told the TV once no buffer updates, and a seek to make right after it (-1: none) */
    private realDue = false;
    private seekDue = -1;
    /** The seek being made ready (where to, when it was asked, whether its removals have begun: nothing more is
     * asked for then; reads: it waits for the moof read of the segment it lands in; null: none) */
    private pendingSeek: { to: number; at: number; removing: boolean; reads?: boolean } | null = null;
    /** The moof read a seek waits for (reads; landFor), of the segment it lands in */
    private reading: { seg: Segment; xhr: XMLHttpRequest } | null = null;
    /** The start waits for its picture segment's moof (landAt): only that is asked for meanwhile; its seek is due
     * once the video knows its length (startDue) */
    private held = false;
    private startDue = false;
    /** Looks at the pending seek again while it waits for one on its way to end (the tick does not run while paused) */
    private seekTimer = 0;
    /** The next seek begins every feed anew (recover) */
    private anew = false;

    /** onFail: why the stream cannot play: an unsupported encryption method,
     * 'media' (decoding failed), 'key', 'network', REFUSED (DR refused its playlists) or 'stream: …' (they failed
     * otherwise) */
    constructor(private video: HTMLVideoElement, private onFail: (why: string) => void) {}

    /** The playing variant's frames per second (0 = not said) */
    get frameRate(): number {
        return this.variant ? this.variant.frameRate : 0;
    }

    /** The video's real length (s; 0 until its playlists are read): the video element's is the window's end while a
     * start's window is up */
    get realLength(): number {
        return this.length;
    }

    /** maxHeight: the highest picture height to play; adaptive: a variant down
     * while the network cannot keep up, back up once it can */
    load(masterUrl: string, startAt: number, maxHeight: number, adaptive: boolean): void {
        var self = this;
        this.adaptive = adaptive;
        this.maxHeight = maxHeight;
        this.steppedAt = Date.now();
        textOf(masterUrl).then(function (text) {
            if (self.stopped) {
                return null;
            }
            self.master = playableMaster(text, masterUrl);
            self.variant = pickVariant(self.master.variants, maxHeight);
            if (!self.variant) {
                throw 'no variant';
            }
            var audioUrl = self.master.audio[self.variant.audio] || '';
            return Promise.all([textOf(self.variant.url), audioUrl ? textOf(audioUrl) : Promise.resolve(''), Promise.resolve(audioUrl)]);
        }).then(function (texts) {
            if (self.stopped || !texts) {
                return;
            }
            var variant = self.variant as Variant;
            var audioCodec = variant.codecs.split(',').filter(function (c) { return /^mp4a/.test(c); })[0] || 'mp4a.40.2';
            if (texts[1]) {
                self.tracks.push(new Track(parseMedia(texts[0], variant.url), 'video/mp4; codecs="' + videoCodec(variant) + '"', true));
                self.tracks.push(new Track(parseMedia(texts[1], texts[2]), 'audio/mp4; codecs="' + audioCodec + '"', false));
            } else {
                // Audio in the video segments
                self.tracks.push(new Track(parseMedia(texts[0], variant.url), 'video/mp4; codecs="' + variant.codecs + '"', true));
            }
            for (var i = 0; i < self.tracks.length; i++) {
                var track = self.tracks[i];
                var media = track.media;
                if (media.unsupported) {
                    self.onFail('drm');
                    return;
                }
                // Fetch the key in parallel with the first segment
                var first = media.segments[0];
                if (first && first.key) {
                    self.keyFor(first.key.url);
                }
                track.seg = i ? segmentIn(media.segments, startAt) : segmentAt(media.segments, startAt);
            }
            self.length = self.tracks[0].media.duration;
            if (self.quick) {
                startAt = self.snapped(startAt);
                // On a keyframe: the segment's start, else held for its moof (askIndex lands it)
                var segments = self.tracks[0].media.segments;
                var seg = segments[segmentAt(segments, startAt)];
                var land = landAt(seg, startAt, null);
                self.held = land < 0;
                if (!self.held) {
                    startAt = clearOfSound(self.tracks.map(function (track) { return track.media; }), land);
                    // (moved past a sound segment's end: maybe into the next picture segment)
                    self.tracks[0].seg = segmentAt(segments, startAt);
                }
                self.window = self.held ? heldWindow(seg, startAt, self.length) : windowFor(startAt, self.length);
                self.soundFrom(startAt);
                // The init sections and the first pieces are asked for while the Media Source opens
                self.landing = startAt;
                self.pumpAll();
            }
            self.landing = startAt;
            self.open(startAt);
        }).then(null, function (e) {
            if (!self.stopped) {
                // (a request that failed by its HTTP status, else what failed)
                self.onFail(e && e.status === 403 ? REFUSED : 'stream: ' + (e && e.status ? e.status : (e && e.message) || e));
            }
        });
    }

    stop(): void {
        this.stopped = true;
        if (this.reading) {
            this.reading.xhr.abort();
            this.reading = null;
        }
        clearInterval(this.timer);
        clearTimeout(this.seekTimer);
        for (var event in this.listeners) {
            this.video.removeEventListener(event, this.listeners[event]);
        }
        this.listeners = {};
        for (var i = 0; i < this.tracks.length; i++) {
            var track = this.tracks[i];
            this.drop(track);
            if (track.head) {
                track.head.abort();
                track.head = null;
            }
            track.queue = [];
        }
        this.tracks = [];
        if (this.url) {
            URL.revokeObjectURL(this.url);
        }
        this.video.removeAttribute('src');
        this.video.load();
    }

    /** The picture is stalled: unless what it waits for is still loading (its own timeout and retries cover that),
     * refill the buffer from the playhead (a start held for its moof: from its landing, where the video goes) */
    recover(): void {
        // (a video not open yet takes no seek: its start lands by itself)
        if (!this.video.readyState) {
            return;
        }
        var now = this.held ? this.landing : this.video.currentTime;
        var loading = false;
        var astray = false;
        for (var i = 0; i < this.tracks.length; i++) {
            // (what loads may be the part before a keyframe, while the feed the picture waits for stands still)
            if (this.givesWay(this.tracks[i])) {
                this.unask(this.tracks[i]);
                this.pump(this.tracks[i]);
            }
            loading = loading || !!this.tracks[i].xhr;
            // (a feed that loads further on brings nothing to where the picture stands)
            astray = astray || !this.feedFor(this.tracks[i], now).stays;
        }
        if (loading && !astray) {
            return;
        }
        // A seek to the same place: landed() fills from there, each feed begun anew (where it stood did not
        // bring the picture)
        this.anew = true;
        this.video.currentTime = now;
    }

    /** Seeks to t (s). The player seeks through the engine: while the TV is told a shorter length (a window), a
     * seek past it would land at that length, so the real one is told first */
    seek(t: number): void {
        if (this.stopped) {
            return;
        }
        this.seekDue = -1;
        // (a start still held for its moof lands here instead)
        this.held = false;
        this.startDue = false;
        if (this.length) {
            t = Math.min(t, this.length - LAST_S);
        }
        // Whole segments (before quick starts), or the video not open yet: a seek as it was
        if (!this.quick || !this.variant || !this.source || !this.video.readyState) {
            this.pendingSeek = null;
            this.plainSeek(t);
            return;
        }
        // (on a keyframe: where that waits for a moof's read, the seek waits for it; not from a video that has
        // ended, which a play() meanwhile would take to its start, nor from one that may end before the read is in)
        var to = this.snapped(t);
        var land = this.landFor(to);
        var v = this.video;
        land = land < 0 && (v.ended || (!v.paused && this.length - v.currentTime < END_HOLD_S)) ? to : land;
        this.pendingSeek = { to: land < 0 ? to : this.snapped(land), at: Date.now(), removing: false, reads: land < 0 };
        if (land < 0) {
            this.readFor(to);
            return;
        }
        this.settle();
    }

    /** Where a seek to t lands (landAt; -1: it waits for a moof's read): t itself where the picture's buffer holds it
     * (nothing is fetched for it, and a press of Left stays in the buffer) */
    private landFor(t: number): number {
        var track = this.tracks[0];
        var segments = track.media.segments;
        if (track.sb && bufferedEnd(track.sb.buffered, t, SEEK_S) > t) {
            return t;
        }
        var seg = segments[segmentAt(segments, t)];
        var read = track.readOf(seg);
        return landAt(seg, t, read ? new Uint8Array(read) : null);
    }

    /** Reads the moof of the segment a seek to t lands in (the one asked for a seek before is given up); the feed
     * takes it from track.read, as its own first request */
    private readFor(t: number): void {
        var self = this;
        var track = this.tracks[0];
        var media = track.media;
        var seg = media.segments[segmentAt(media.segments, t)];
        if (this.reading) {
            if (this.reading.seg === seg) {
                return;
            }
            this.reading.xhr.abort();
        }
        var req = bytesOf(seg.url, indexOf(seg));
        var reading = this.reading = { seg: seg, xhr: req.xhr };
        var done = function (data: ArrayBuffer | null): void {
            if (self.reading !== reading) {
                return;
            }
            self.reading = null;
            if (data && track.media === media) {
                track.read = { seg: seg, data: data };
            }
            // The seek that waited goes to the keyframe now (to t itself, where the read failed)
            var seek = self.pendingSeek;
            if (seek && seek.reads) {
                seek.reads = false;
                var land = self.landFor(seek.to);
                seek.to = land < 0 ? seek.to : self.snapped(land);
                self.settle();
            }
        };
        req.done.then(done, function () { done(null); });
    }

    /** The held start lands (its segment's moof read: landAt), each feed from there; its seek is made if due */
    private land(seg: Segment, read: Uint8Array): void {
        this.held = false;
        var to = landAt(seg, this.landing, read);
        if (to >= 0) {
            this.landing = to;
            this.soundFrom(to);
        }
        if (this.startDue) {
            this.startDue = false;
            if (!this.pendingSeek) {
                this.video.currentTime = this.landing;
            }
        }
    }

    /** The sound's feed begins at the segment t lies in (the picture's is there already). DR's sound segments run a
     * few ms longer than its picture's (469 AAC frames: 10.0053 s against 10 s), so a sound segment begins later in
     * a title the further on it is (0.9 s into a 28-minute one), and a landing near a picture segment's start may
     * come just before the next sound segment's: a seek before both tracks' media never ends on this TV */
    private soundFrom(t: number): void {
        for (var i = 1; i < this.tracks.length; i++) {
            this.tracks[i].seg = segmentIn(this.tracks[i].media.segments, t);
        }
    }

    /** Where a seek to t lands: where the next segment begins from a segment's last moments (snappedTo), and where
     * a buffered part begins that a track holds from a moment after it (this TV frees a buffer up to a keyframe):
     * the seek is in that part then, and counts on no leave of the browser's for a time just before one */
    private snapped(t: number): number {
        t = snappedTo(this.tracks[0].media.segments, t);
        // (twice: one track's part may begin a moment after where another's put the landing)
        for (var round = 0; round < 2; round++) {
            for (var i = 0; i < this.tracks.length; i++) {
                var sb = this.tracks[i].sb;
                var b = sb && sb.buffered;
                for (var n = 0; b && n < b.length; n++) {
                    if (b.start(n) > t && b.start(n) <= t + SEEK_S) {
                        t = b.start(n);
                    }
                }
            }
        }
        return t;
    }

    /** A plain seek: the real length told first if a window is up */
    private plainSeek(t: number): void {
        if (!this.window && !this.realDue) {
            this.video.currentTime = t;
            return;
        }
        this.seekDue = t;
        this.tellReal();
    }

    /** The window ends: the TV is told the real length (once no buffer updates) */
    private tellReal(): void {
        this.window = 0;
        this.realDue = true;
        this.told();
    }

    /** Where the track's feed has to be for a seek to t: after the buffered part t lies in (a gap just before that
     * part is fetched, or playback would wait on it forever), else at t's segment. stays: the feed stands there or
     * is heading there already (e.g. the seek to the resume position just after the start). */
    private feedFor(track: Track, t: number): { seg: number; stays: boolean } {
        var segments = track.media.segments;
        var end = track.sb ? bufferedEnd(track.sb.buffered, t, SEEK_S) : t;
        // (a sound fed anew from t begins at the segment t lies in, as soundFrom; after a buffered part, at the next)
        var next = track.isVideo || end > t ? segmentAt(segments, end) : segmentIn(segments, end);
        // (the segment being fed is in from its start as far as the feed has got, in the buffer or on its way to
        // it: a time in it that is not buffered yet is still coming; as is one whose media is on its way)
        var stays = next === track.seg || track.coming(next);
        // Unless its beginning has left the buffer (this TV frees what was played by itself when a buffer fills,
        // of the segment being fed too): a time before what is left of it would never come. (One in the part
        // before a keyframe that is going into the buffer will: its moof is in, its pictures not yet; once they
        // are, nothing of that segment is coming, and it does not stay for that)
        if (stays && end === t && track.sb && next < segments.length && track.past(next) && beginsAfter(track.sb.buffered, segments[next], t) &&
            !(track.back && track.back.seg === next)) {
            stays = false;
        }
        // Nor will a time before the keyframe the feed began the segment at (one within a moment after it may be
        // placed before it by the TV: the cut keeps that margin to the landing), be it t or where t's part ends
        if (stays && next === track.cutSeg && end < (track.cut as Cut).time + MARGIN) {
            stays = false;
        }
        return { seg: next, stays: stays };
    }

    /** The segment that must leave the track's buffer before a seek to t (-1: none): the one its feed will then
     * begin from the start, when a part of it is in the buffer (holdsPart) */
    private unfit(track: Track, t: number): number {
        var feed = this.feedFor(track, t);
        var seg = track.media.segments[feed.seg];
        if (!seg || !track.sb || (feed.stays && (track.at > 0 || track.xhr || track.coming(feed.seg)))) {
            return -1;
        }
        return holdsPart(track.sb.buffered, seg) ? feed.seg : -1;
    }

    /** Whether a seek to t has to wait for the seek on its way to end: a track holds a part that must go before it
     * (unfit), and that cannot go while the video seeks (clearFrom) */
    private waitsFor(t: number): boolean {
        for (var i = 0; i < this.tracks.length; i++) {
            var track = this.tracks[i];
            var part = this.unfit(track, t);
            if (part >= 0 && this.clearFrom((track.sb as SourceBuffer).buffered, track.media.segments, track.media.segments[part]) < 0) {
                return true;
            }
        }
        return false;
    }

    /** Makes the seek that is due, as far as it can now (again at each updateend, at a seek's end and at each tick).
     * What must go from the buffers goes first, once the real length is told: a segment the feed will begin anew
     * while a part of it is in the buffer (while a seek is on its way only where that is clear of its landing:
     * clearFrom; else once it has ended). Then the seek. */
    private settle(): void {
        var seek = this.pendingSeek;
        if (!seek || this.stopped || seek.reads) {
            return;
        }
        if (this.video.seeking && this.waitsFor(seek.to)) {
            // (that seek's media goes on loading meanwhile: it could not end else)
            var left = SEEK_WAIT_MS - (Date.now() - seek.at);
            if (left <= 0) {
                this.pendingSeek = null;
                this.plainSeek(seek.to);
            } else if (!this.seekTimer) {
                var self = this;
                this.seekTimer = setTimeout(function () {
                    self.seekTimer = 0;
                    self.settle();
                }, left + 20) as unknown as number;
            }
            return;
        }
        seek.removing = true;
        var t = seek.to;
        // (a feed begun anew here is for this seek's landing: where a segment is cut, from where it is fed)
        this.landing = t;
        if (this.window || this.realDue) {
            this.tellReal();
        }
        if (this.realDue) {
            return;
        }
        var busy = false;
        for (var i = 0; i < this.tracks.length; i++) {
            var track = this.tracks[i];
            var sb = track.sb as SourceBuffer;
            var segments = track.media.segments;
            if (sb.updating) {
                busy = true;
                continue;
            }
            var b = sb.buffered;
            var part = this.unfit(track, t);
            if (part >= 0) {
                var until = segments[part].start + segments[part].duration;
                // (a feed that stands in it, or has media of it on its way, begins it anew with it; so does one
                // half into a segment that this removal costs what follows of it)
                if (track.seg === part || track.coming(part) || this.tears(track, b, until)) {
                    this.feedFrom(track, part);
                }
                // (a seek is on its way: only what is clear of its landing, which is all that is in the way then)
                sb.remove(this.video.seeking ? this.clearFrom(b, segments, segments[part]) : segments[part].start, until);
                busy = true;
            }
        }
        if (busy) {
            return;
        }
        this.pendingSeek = null;
        this.video.currentTime = t;
    }

    private open(startAt: number): void {
        var self = this;
        var source = new MediaSource();
        var url = this.url = URL.createObjectURL(source);
        this.source = source;
        source.addEventListener('sourceopen', function () {
            URL.revokeObjectURL(url);
            self.url = '';
            if (self.stopped || self.tracks[0].sb) {
                return;
            }
            try {
                source.duration = self.window || self.length;
                for (var i = 0; i < self.tracks.length; i++) {
                    var track = self.tracks[i];
                    track.sb = source.addSourceBuffer(track.mime);
                    self.listen(track);
                }
            } catch (e) {
                // Not supported by this Media Source (a codec, the duration)
                self.onFail('media');
                return;
            }
            self.on('seeking', function () { self.landed(); });
            self.on('pause', function () { self.rest(); });
            self.on('playing', function () {
                self.arm();
                if (!self.video.seeking) {
                    self.flowed();
                }
            });
            self.on('seeked', function () {
                if (!self.video.paused) {
                    self.flowed();
                }
                self.settle();
            });
            self.on('waiting', function () { self.flowedAt = 0; });
            self.on('timeupdate', function () { self.mayLift(); });
            // A failure of the picture itself (the decoder, Media Source)
            self.on('error', function () { self.onFail('media'); });
            // The video knows its length: from the beginning each track asks on (pump), a resumed start goes
            // where it lands
            self.on('loadedmetadata', function () {
                self.video.removeEventListener('loadedmetadata', self.listeners.loadedmetadata);
                if (startAt <= 0) {
                    self.pumpAll();
                } else if (self.held) {
                    self.startDue = true;
                } else {
                    self.video.currentTime = self.landing;
                }
            });
            if (!self.video.paused || self.video.autoplay) {
                self.arm();
            }
            self.pumpAll();
        });
        this.video.src = url;
    }

    private on(event: string, listener: () => void): void {
        this.listeners[event] = listener;
        this.video.addEventListener(event, listener);
    }

    /** The timer runs while the video plays; while paused, the updateend chain fills the buffer */
    private arm(): void {
        if (!this.timer && !this.stopped) {
            var self = this;
            this.timer = setInterval(function () {
                self.mayLift();
                self.settle();
                self.pumpAll();
            }, TICK_MS) as unknown as number;
        }
    }

    private rest(): void {
        clearInterval(this.timer);
        this.timer = 0;
    }

    private listen(track: Track): void {
        var self = this;
        (track.sb as SourceBuffer).addEventListener('updateend', function () {
            track.taking = -1;
            self.told();
            self.settle();
            self.pump(track);
        });
    }

    private pumpAll(): void {
        for (var i = 0; i < this.tracks.length; i++) {
            this.pump(this.tracks[i]);
        }
    }

    /** The picture began to move (after a start or a seek) */
    private flowed(): void {
        this.flowedAt = Date.now();
        this.flowedFrom = this.video.currentTime;
    }

    /** Lifts a window once its picture has moved, or the playhead nears the window's end */
    private mayLift(): void {
        if (!this.window || this.stopped || this.video.seeking || this.pendingSeek) {
            return;
        }
        var t = this.video.currentTime;
        if (t >= this.window - LIFT_END_S ||
            (this.flowedAt && Date.now() - this.flowedAt >= LIFT_MS && t - this.flowedFrom >= LIFT_S)) {
            this.tellReal();
            this.pumpAll();
        }
    }

    /** Tells the TV the real length when it is due, and makes the seek that waited for it, once no buffer updates
     * (the length cannot change while one does). Never below what is buffered: a shorter length would cut that off */
    private told(): void {
        var source = this.source;
        if (!this.realDue || !source || source.readyState !== 'open') {
            return;
        }
        var length = this.length;
        for (var i = 0; i < this.tracks.length; i++) {
            var sb = this.tracks[i].sb;
            if (!sb || sb.updating) {
                return;
            }
            var b = sb.buffered;
            if (b.length) {
                length = Math.max(length, b.end(b.length - 1));
            }
        }
        try {
            if (Math.abs(source.duration - length) > 0.001) {
                source.duration = length;
            }
        } catch (e) {
            // Tried again at the next updateend
            return;
        }
        this.realDue = false;
        var t = this.seekDue;
        if (t >= 0) {
            this.seekDue = -1;
            this.video.currentTime = t;
        }
    }

    /** How far the track is buffered ahead of the playhead (s) */
    private aheadOf(track: Track): number {
        var now = this.video.currentTime;
        return track.sb ? bufferedEnd(track.sb.buffered, now) - now : 0;
    }

    /** Where the track's loading has got to (s): the end of what is buffered at the playhead, or further, where its
     * feed stands (what is asked for and waiting for the buffer counts: it is asked while the buffer still takes the
     * piece before) */
    private reach(track: Track): number {
        var now = this.video.currentTime;
        var seg = track.media.segments[track.seg];
        var fed = !seg ? this.length : seg.start + (seg.range && track.at ? seg.duration * track.at / seg.range.length : 0);
        // (as exact as a seek's feed, feedFor: a part that begins just after the playhead does not count as
        // loaded at it, or the segment a seek landed in before that part would not be asked for)
        return Math.max(track.sb ? bufferedEnd(track.sb.buffered, now, SEEK_S) : now, this.quick ? fed : now);
    }

    private pump(track: Track): void {
        if (this.stopped) {
            return;
        }
        this.feed(track);
        var sb = track.sb;
        // What was asked waits to go in. Not counted: an init section that failed, and what waits behind it (none
        // of that can go in before the init is asked again)
        var waits = track.queue.length > 0 && (track.initAsked || !track.media.init);
        // One media request at a time; whole segments also only once the last is in the buffer; nothing while a
        // seek's removals are under way
        if (track.xhr || (this.pendingSeek && this.pendingSeek.removing) || (!this.quick && (!sb || sb.updating || track.head || waits))) {
            return;
        }
        var now = this.video.currentTime;
        var segments = track.media.segments;
        // Behind the playhead: free the memory (a few seconds at a time; once a seek has ended: a removal during one
        // can hang this TV's Media Source, and only a full buffer cannot wait for that: makeRoom). With segments in
        // pieces, up to where a segment begins: none is left partly in the buffer (holdsPart); and not with a
        // segment half in (this TV's browser would drop what follows of it: makeRoom).
        if (sb && !sb.updating && track.half < 0 && !(this.quick && this.video.seeking)) {
            var b = sb.buffered;
            if (b.length && now - b.start(0) > BEHIND + 3) {
                var kept = segmentAt(segments, now - BEHIND);
                var until = this.quick && kept < segments.length ? segments[kept].start : now - BEHIND;
                if (until > b.start(0) + 0.5) {
                    sb.remove(b.start(0), until);
                    return;
                }
            }
        }
        // Another variant begins where a segment does, once what was asked of this one is in the buffer (nothing
        // more is asked of this one meanwhile; a failed init of this one is not waited for: the other variant goes
        // on from the buffer's end)
        if (track.other && !track.at) {
            if (waits || (sb && sb.updating)) {
                return;
            }
            this.takeOther(track);
        }
        var init = track.media.init;
        if (init && !track.initAsked) {
            track.initAsked = true;
            this.askInit(track);
            if (!this.quick) {
                return;
            }
        }
        if (this.held && track !== this.tracks[0]) {
            return;
        }
        segments = track.media.segments;
        // What a buffer holds is only known between its updates (a removal on its way still shows what it takes, an
        // append not yet what it brings): a segment to feed that seems to be there, whole or in part, or that the
        // buffer is taking media of (a feed begun anew while a part of it went in), is decided on at the updateend
        if (this.quick && sb && sb.updating && !track.at && track.seg < segments.length && (track.taking === track.seg || holdsPart(sb.buffered, segments[track.seg]))) {
            return;
        }
        // A segment that is in the buffer whole (the feed came back to where it was before a seek) is not asked for
        // again: it would go in over itself
        while (this.quick && sb && !track.at && track.seg < segments.length && holds(sb.buffered, segments[track.seg])) {
            track.seg++;
        }
        if (track.seg >= segments.length) {
            this.endIfDone();
            return;
        }
        // A part of the segment to feed is in the buffer (left there when a seek moved the feed away, or the end of
        // what a trim behind kept): removed first (holdsPart). While the video seeks, only where that keeps clear
        // of the segment the seek lands in and of what the buffer holds on from the landing (clearFrom): a seek's
        // own landing is cleared before it (settle), and a removal that reaches into it hangs this TV's Media
        // Source.
        if (this.quick && sb && !track.at && !sb.updating && holdsPart(sb.buffered, segments[track.seg])) {
            var part = segments[track.seg];
            var from = this.video.seeking ? this.clearFrom(sb.buffered, segments, part) : part.start;
            if (from >= 0) {
                sb.remove(from, part.start + part.duration);
                return;
            }
        }
        if (track.beforeDue && this.backfills(track)) {
            this.askBefore(track);
            return;
        }
        // Before the video knows its length: only the first piece (one on its way while the TV opens its Media
        // Source and takes the first ones makes both slower there, and the picture later). And a resumed start asks
        // on only once the video stands where it lands (until then its clock is 0, far behind what is fed)
        if (sb && this.video.readyState ? this.reach(track) - now > AHEAD : track.piece > 0) {
            return;
        }
        var ask = this.next(track);
        if (ask && ask.index) {
            this.askIndex(track);
        } else if (ask) {
            this.askMedia(track, ask.from, ask.to);
        }
    }

    /** From where what b holds of segment may be removed while the video seeks (-1: nothing of it now): where a part
     * of it begins that lies past the segment the seek lands in and past a gap after what the buffer holds on from
     * the landing. Such a removal does not hang this TV's Media Source (measured: an old part ahead, past a gap);
     * one that reaches the landing's own part could. */
    private clearFrom(b: TimeRanges, segments: Segment[], segment: Segment): number {
        var now = this.video.currentTime;
        var here = segmentOf(segments, now);
        if (segment.start < here.start + here.duration - EDGE_S) {
            return -1;
        }
        var own = bufferedEnd(b, now, SEEK_S);
        var end = segment.start + segment.duration;
        for (var i = 0; i < b.length; i++) {
            if (b.start(i) > own && b.start(i) < end - EDGE_S && b.end(i) > segment.start + EDGE_S) {
                return Math.max(segment.start, b.start(i));
            }
        }
        return -1;
    }

    /** The bytes to ask for next of the segment the track feeds (from, to: one past the last; both 0: all of a
     * segment without a byte range; index: its moof's read, askIndex); null: none for now (a window holds them back) */
    private next(track: Track): { from: number; to: number; index?: boolean } | null {
        var seg = track.media.segments[track.seg];
        // (a video segment without a byte range is asked for in pieces too, by Range: DR's protected titles)
        var total = lengthOf(seg, track.isVideo && this.variant ? this.variant.bandwidth : 0);
        var whole = seg.range ? seg.range.length : 0;
        var w = this.window;
        if (!this.pieces || !total) {
            // Whole: in a window only the segment the picture lands in, and those that end within it
            return w && seg.start > this.landing && seg.start + seg.duration > w + 0.05 ? null : { from: 0, to: whole };
        }
        // A part of it is in the buffer and could not be removed (the video seeks: pump): whole, in one append, as
        // before quick starts: in pieces, the TV could take in that old part between two of them
        if (!track.at && track.sb && holdsPart(track.sb.buffered, seg)) {
            return { from: 0, to: whole };
        }
        // The picture lands late in it: its moof first, to feed it from the keyframe before the landing
        if (!track.at && !track.piece && track.isVideo && cuttable(seg, this.landing)) {
            return { from: 0, to: 0, index: true };
        }
        var far = this.aheadOf(track) >= FAR_S;
        // What the line brings before the playhead reaches the end of what is fed: once the picture runs, or is
        // about to with what is there (a start's window, FAR_S buffered). By the line's measured speed, before
        // that is known by the last piece's own (its round trip counted in: lower than the line is).
        var bps = this.speed || this.rate;
        var most = bps && (far || w || this.flowedAt) ?
            Math.max(1, Math.floor(bps / 8 * (this.reach(track) - this.video.currentTime - LEAD_S))) : 0;
        var to = pieceTo(seg, total, track.at, track.piece, this.landing, w, far ? (this.wholeRests ? total : PIECE_MAX) : 0, most,
            track.piece || !track.cut ? 0 : track.cut.end);
        // (all of a segment without a byte range: whole, however long it is)
        if (!seg.range && to >= total) {
            return { from: 0, to: 0 };
        }
        return to > track.at ? { from: track.at, to: to } : null;
    }

    /** Asks for the track's init section; it goes into the buffer before any media asked for. One that failed keeps
     * its place at the head of the queue, holding back the media behind it, and is asked again there */
    private askInit(track: Track): void {
        var self = this;
        var media = track.media;
        var init = media.init as { url: string; range: ByteRange | null; key: SegmentKey | null };
        var first = track.queue[0];
        var slot: Slot = first && first.init && !first.data ? first : { data: null, init: true, fresh: false, seg: -1, from: 0, nextSeg: 0, nextAt: 0 };
        if (slot !== first) {
            track.queue.unshift(slot);
        }
        slot.fresh = slot.fresh || track.moved;
        track.moved = false;
        var req = this.quick ? bytesOf(init.url, init.range) : fetchBytes(init.url, init.range);
        track.head = req.xhr;
        var still = function (): boolean {
            return !self.stopped && track.media === media && track.head === req.xhr;
        };
        req.done.then(function (data) {
            return init.key ? self.keyFor(init.key.url).then(function (k) { return aesDecrypt(k, segmentIv({ key: init.key, seq: 0 }), data); }) : data;
        }).then(function (data) {
            if (!still()) {
                return;
            }
            track.head = null;
            track.failures = 0;
            slot.data = data;
            self.pump(track);
        }, function (e) {
            if (!still()) {
                return;
            }
            track.head = null;
            track.initAsked = false;
            self.failed(track, e);
        });
    }

    /** Whether the part before the keyframe a segment was fed from (beforeDue) is to be asked for now: the picture
     * runs, the feed stands between segments past that one, and the line brings it with FAR_S still loaded ahead.
     * Dropped where it is of no more use (one press of Left from the playhead lands after the keyframe) or the
     * buffer no longer holds the segment from just that keyframe on */
    private backfills(track: Track): boolean {
        var cut = track.cut as Cut;
        var sb = track.sb;
        if (!sb || track.at || track.seg <= track.cutSeg || !this.flowedAt || this.pendingSeek || this.video.seeking) {
            return false;
        }
        var b = sb.buffered;
        if (this.video.currentTime - BEHIND >= cut.time || heldWithin(b, track.media.segments[track.cutSeg].start + EDGE_S, cut.time - EDGE_S) > 0 ||
            bufferedEnd(b, cut.time + EDGE_S, 0) <= cut.time + EDGE_S) {
            track.beforeDue = false;
            return false;
        }
        var bps = this.speed || this.rate;
        return bps > 0 && this.reach(track) - this.video.currentTime - (cut.at - cut.data) * 8 / bps >= FAR_S;
    }

    /** Asks for the part before the keyframe a segment was fed from: its fragment (the moof of its pictures and its
     * mdat) goes into the buffer, between two segments, before what the feed asks for next. A seek into that part
     * while it is on its way waits for it (it is coming: back); a landing elsewhere that waits for the feed has it
     * give way (givesWay). Should its request fail, such a seek is fed anew */
    private askBefore(track: Track): void {
        var self = this;
        var cut = track.cut as Cut;
        var k = track.cutSeg;
        var seg = track.media.segments[k];
        track.beforeDue = false;
        track.cutSeg = -1;
        // (not a segment half in while its bytes wait: the part a removal could cost is not in the buffer yet)
        var head: Slot = { data: null, init: false, fresh: false, seg: k, from: 0, nextSeg: k, nextAt: 0 };
        var rest: Slot = { data: null, init: false, fresh: false, seg: k, from: cut.data, nextSeg: k + 1, nextAt: 0 };
        track.queue.push(head, rest);
        var back = { seg: k, cut: cut, head: head, came: false };
        track.back = back;
        var req = bytesOf(seg.url, { offset: (seg.range as ByteRange).offset + cut.data, length: cut.at - cut.data });
        track.xhr = req.xhr;
        // (an answer to a part asked for no more, the feed moved or it gave way, is not this one's)
        req.done.then(function (data) {
            if (track.back !== back) {
                return;
            }
            track.xhr = null;
            head.data = cut.before;
            rest.data = data;
            back.came = true;
            self.pump(track);
        }, function () {
            if (track.back !== back) {
                return;
            }
            track.xhr = null;
            self.unask(track);
            if (self.video.seeking) {
                self.landed();
            } else {
                self.pump(track);
            }
        });
    }

    /** The part before a keyframe that is on its way is asked for no more (its request failed, or it gives way):
     * its request and the two slots that wait for its bytes go, and nothing else of the track's (pieces of the feed
     * may stand in line for the buffer before them). Its segment is one fed from that keyframe again */
    private unask(track: Track): void {
        var back = track.back as { seg: number; cut: Cut; head: Slot };
        track.back = null;
        if (track.xhr) {
            track.xhr.abort();
            track.xhr = null;
        }
        track.queue.splice(track.queue.indexOf(back.head), 2);
        track.cutSeg = back.seg;
        track.cut = back.cut;
    }

    /** Whether the part before a keyframe that is on its way gives way to the picture where it landed or stands:
     * that part is of no more use there (one press of Left lands after the keyframe, as backfills), or the picture
     * has less than FAR_S there, in the buffer or waiting for it, and so waits for the feed, which stands still
     * while that part comes. A picture that waits for that part itself (it landed in it, or before it with the
     * buffer reaching up to it) has FAR_S and more there: the part was asked for with as much loaded past its
     * keyframe (backfills), and the feed stands where it stood then. Nothing of the part is in the buffer until
     * its bytes have come, so its request is given up for it and no more (unask) */
    private givesWay(track: Track): boolean {
        var back = track.back;
        if (!back || back.came) {
            return false;
        }
        var t = this.video.currentTime;
        return t - BEHIND >= back.cut.time || this.reach(track) - t < FAR_S;
    }

    /** Asks for the first bytes of the segment the track feeds, its moof (cuttable). Once they are in, the feed begins
     * at the keyframe before the landing, the cut moof first in line (no picture is in it: the first piece from the
     * keyframe is sized as a first piece is); where the moof cannot be cut, they are the segment's first piece and
     * the one after them is sized as a first piece. Not a measure of the line (a read this small is its round trip). */
    private askIndex(track: Track): void {
        var self = this;
        var gen = track.gen;
        var seg = track.media.segments[track.seg];
        var slot: Slot = { data: null, init: false, fresh: track.moved, seg: track.seg, from: 0, nextSeg: track.seg, nextAt: 0 };
        track.moved = false;
        track.queue.push(slot);
        var had = track.readOf(seg);
        var req: Bytes = had ? { xhr: NO_REQUEST, done: Promise.resolve(had) } : bytesOf(seg.url, indexOf(seg));
        track.xhr = req.xhr;
        req.done.then(function (data) {
            if (track.gen !== gen) {
                return;
            }
            track.xhr = null;
            track.failures = 0;
            track.read = { seg: seg, data: data };
            var read = new Uint8Array(data);
            var held = self.held;
            if (held) {
                self.land(seg, read);
            }
            // (by where the picture lands now: a seek since may have moved it)
            var cut = cuttable(seg, self.landing) ? cutOf(read, seg, self.landing) : null;
            if (cut) {
                slot.data = cut.head;
                slot.from = cut.at;
                track.cutSeg = slot.seg;
                track.cut = cut;
                track.beforeDue = true;
            } else {
                slot.data = data;
            }
            track.at = slot.nextAt = cut ? cut.at : read.length;
            if (held) {
                self.pumpAll();
            } else {
                self.pump(track);
            }
        }, function (e) {
            if (track.gen !== gen) {
                return;
            }
            track.xhr = null;
            track.queue.splice(track.queue.indexOf(slot), 1);
            track.moved = track.moved || slot.fresh;
            self.failed(track, e);
        });
    }

    /** Asks for bytes from..to of the segment the track feeds (both 0: the whole of one without a byte range),
     * decrypts them and queues them for the buffer. One at a time per track, so they go in in order. */
    private askMedia(track: Track, from: number, to: number): void {
        var self = this;
        var gen = track.gen;
        var seg = track.media.segments[track.seg];
        // A first piece of a segment without a byte range: its length is not known yet
        var sizing = !seg.range && to > 0;
        var total = seg.range ? seg.range.length : 0;
        var last = !sizing && to === total;
        var key = seg.key;
        var iv = from && track.iv ? track.iv : segmentIv(seg);
        /** The next piece's IV: this piece's last cipher block, the track's once this piece is in (not one dropped
         * meanwhile, nor one whose decrypting failed) */
        var nextIv: Uint8Array | null = null;
        var slot: Slot = { data: null, init: false, fresh: track.moved, seg: track.seg, from: from, nextSeg: last ? track.seg + 1 : track.seg, nextAt: last ? 0 : to };
        track.moved = false;
        track.queue.push(slot);
        var started = Date.now();
        sweepAhead(started);
        // (the last piece of a segment whose length was learnt: to the file's end, which may hold more)
        var range = sizing ? { offset: 0, length: to } :
            seg.range ? { offset: seg.range.offset + from, length: last && seg.learnt ? 0 : to - from } : null;
        var req: Bytes = this.quick ? bytesOf(seg.url, range, sizing) : fetchBytes(seg.url, range, sizing);
        track.xhr = req.xhr;
        req.done.then(function (data) {
            // Another length than asked: all of the segment (shorter: it ends there; longer: a server that ignores
            // ranges sent it all)
            if (sizing && data.byteLength !== to) {
                last = true;
                slot.nextSeg = slot.seg + 1;
                slot.nextAt = 0;
            }
            if (!key) {
                return data;
            }
            if (!last) {
                nextIv = new Uint8Array(data.slice(data.byteLength - 16));
            }
            return self.keyFor(key.url).then(function (k) { return aesDecryptPiece(k, iv, data, last); });
        }).then(function (data) {
            // The boxes the first piece holds tell how much the segment holds at least (its cipher: the next block
            // up, for its padding); when they do not tell, the segment is asked for whole (the failure below)
            if (sizing && !last) {
                var length = boxesEnd(new Uint8Array(data));
                if (length <= to) {
                    throw 'unsized';
                }
                seg.range = { offset: 0, length: key ? length - length % 16 + 16 : length };
                seg.learnt = true;
            }
            return data;
        }).then(function (data) {
            if (track.gen !== gen) {
                return;
            }
            track.xhr = null;
            track.failures = 0;
            if (nextIv) {
                track.iv = nextIv;
            }
            // What the bytes took to come (those fetched ahead: when they were fetched), and their speed by it
            var ms = Math.max(1, req.ahead ? req.ahead.ms : Date.now() - started);
            var rate = data.byteLength * 8000 / ms;
            // The first piece of a start tells the line's speed: on a slow one the picture would begin and stand
            // again at once, so the TV gets the real length before it begins, and waits for its 3 s as before. Not
            // by a piece fetched ahead (its time may hold a connection being set up): such a start keeps its window.
            if (track.isVideo && !track.piece && self.window && !self.flowedAt && !req.ahead && rate < QUICK_SPEED * (self.variant as Variant).bandwidth) {
                self.tellReal();
            }
            track.piece = data.byteLength;
            track.seg = slot.nextSeg;
            track.at = slot.nextAt;
            if (track.isVideo) {
                self.rate = rate;
                // (a small piece's time is mostly the round trip: no measure of the line)
                if (data.byteLength >= MEASURE_BYTES || (last && !from)) {
                    self.measure(data.byteLength, ms);
                }
            }
            slot.data = data;
            self.pump(track);
        }, function (e) {
            if (track.gen !== gen) {
                // Dropped for a seek or the stop
                return;
            }
            track.xhr = null;
            track.queue.splice(track.queue.indexOf(slot), 1);
            track.moved = track.moved || slot.fresh;
            // A piece that does not decrypt, or a first piece that does not tell its segment's length: this engine's
            // segments whole from here on, this one from its start
            if (typeof e !== 'number' && e !== 'timeout' && self.pieces && !(last && !from)) {
                self.pieces = false;
                track.at = 0;
                track.moved = true;
                self.pump(track);
                return;
            }
            // Too slow for this variant: a step lower (when adapting)
            if (e === 'timeout' && track.isVideo) {
                self.stepDown();
            }
            self.failed(track, e);
        });
    }

    /** A request of the track failed: tried again, or the stream fails. While the buffer still plays, a short drop
     * of the network is waited out */
    private failed(track: Track, e: unknown): void {
        var self = this;
        var ahead = bufferedEnd(this.video.buffered, this.video.currentTime) - this.video.currentTime;
        if (++track.failures > RETRIES) {
            if (ahead < STILL_AHEAD) {
                // A status or a timeout: the network; anything else: the key or the decrypting
                this.onFail(typeof e === 'number' || e === 'timeout' ? 'network' : 'key');
                return;
            }
            // Paused, what is loaded ahead does not drain: asked again once the picture runs (the tick, from
            // playing), not on and on while nobody watches
            if (this.video.paused) {
                return;
            }
        }
        setTimeout(function () { self.pump(track); }, 1000 * Math.min(track.failures, 5));
    }

    /** The key at url, fetched once (prefetched or now; fetched again after a failure) */
    private keyFor(url: string): Promise<CryptoKey> {
        var keys = this.keys;
        if (!keys[url]) {
            keys[url] = keyAt(url);
            keys[url].then(null, function () { delete keys[url]; });
        }
        return keys[url];
    }

    /** Drops the media the track has in flight or waiting for the buffer (the feed moves, stop()) */
    private drop(track: Track): void {
        track.gen++;
        track.queue = track.queue.filter(function (slot) { return slot.init; });
        track.back = null;
        track.failures = 0;
        if (track.xhr) {
            track.xhr.abort();
            track.xhr = null;
        }
    }

    /** Appends what has come, in the order it was asked for (one append at a time) */
    private feed(track: Track): void {
        var sb = track.sb;
        var slot = track.queue[0];
        if (!sb || sb.updating || !slot || !slot.data) {
            return;
        }
        if (slot.fresh) {
            slot.fresh = false;
            resetParser(sb);
            track.half = -1;
        }
        try {
            sb.appendBuffer(slot.data);
            track.queue.shift();
            track.taking = slot.seg;
            if (!slot.init) {
                track.half = slot.nextAt ? slot.seg : -1;
            }
        } catch (e) {
            if ((e as Error).name !== 'QuotaExceededError') {
                this.onFail('media');
                return;
            }
            // Buffer full: room is made and the piece goes in at an updateend after it, or it waits (tried again
            // at each pump) while there is nothing to remove
            this.makeRoom(track);
        }
    }

    /** Makes room in a buffer the TV takes no more into (the header). What the buffer holds before the segment the
     * playhead is in goes; with none of that, the last segment of what lies ahead of the part the playhead is in
     * (left there by a jump back: the furthest from the picture, and what stays is played without a new download).
     * While the video seeks too: a seek that waits for the refused piece could not end else, and a removal clear
     * of the segment it lands in does not hang this TV's Media Source. With nothing of either, the piece waits
     * until the picture has moved on a segment.
     * What lies behind stays where its removal would cost a segment half in what follows of it (tears): the piece
     * goes in as smaller ones then, and the TV frees what was played by itself once one of them fills the buffer
     * past its mark. Only a piece too small to cut, with nothing ahead to take either, has that segment begun
     * anew: fetched again from its start, and the picture stands while it is, should it be the one that plays. */
    private makeRoom(track: Track): void {
        var sb = track.sb as SourceBuffer;
        var b = sb.buffered;
        if (!b.length) {
            return;
        }
        var now = this.video.currentTime;
        var segments = track.media.segments;
        var here = segmentOf(segments, now);
        var behind = b.start(0) < here.start - EDGE_S;
        var tears = behind && this.tears(track, b, here.start);
        if (behind && !tears) {
            sb.remove(b.start(0), here.start);
            return;
        }
        if (tears && this.split(track)) {
            this.feed(track);
            return;
        }
        var last = b.length - 1;
        var end = b.end(last);
        // From where the segment that part ends in begins, when that is past the playhead's segment
        var from = Math.max(b.start(last), segments[Math.min(segmentAt(segments, end - 2 * EDGE_S), segments.length - 1)].start);
        var past = here.start + here.duration;
        // (not of the part the playhead is in; as exact as a seek: a part that begins just after the playhead is
        // ahead of it. And nothing of the playhead's segment, where that part begins a moment before its end)
        var own = bufferedEnd(b, now, SEEK_S);
        if (b.start(last) > (own > now ? own + EDGE_S : now) && from >= past - EDGE_S && end > past) {
            sb.remove(Math.max(from, past), end + 1);
        } else if (tears) {
            // (this TV frees nothing by itself: no more segments in pieces for a full buffer to find half in)
            this.wholeRests = true;
            this.feedFrom(track, track.half);
            sb.remove(b.start(0), here.start);
        }
    }

    /** Whether a removal that ends at until takes the beginning of the buffered part a segment is half into: this
     * TV's browser then drops what follows of that segment up to its next keyframe (a removal elsewhere in the
     * buffer does not do that) */
    private tears(track: Track, b: TimeRanges, until: number): boolean {
        if (track.half < 0) {
            return false;
        }
        // (a segment fed from a keyframe begins there)
        var begins = track.half === track.cutSeg ? (track.cut as Cut).time : track.media.segments[track.half].start;
        return bufferedStart(b, begins + EDGE_S) < until - EDGE_S;
    }

    /** The piece first in line becomes two halves (views of the same bytes: nothing is copied). false: it is too
     * small for that */
    private split(track: Track): boolean {
        var slot = track.queue[0];
        var data = slot.data as ArrayBuffer | Uint8Array;
        if (slot.init || data.byteLength < 2 * PART_MIN) {
            return false;
        }
        var bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        var n = bytes.byteLength >> 1;
        track.queue.splice(1, 0, { data: bytes.subarray(n), init: false, fresh: false, seg: slot.seg, from: slot.from + n, nextSeg: slot.nextSeg, nextAt: slot.nextAt });
        slot.data = bytes.subarray(0, n);
        slot.nextSeg = slot.seg;
        slot.nextAt = slot.from + n;
        return true;
    }

    /** The track's feed begins at segment k: what it has asked for or has waiting for the buffer is dropped */
    private feedFrom(track: Track, k: number): void {
        this.drop(track);
        track.seg = k;
        track.at = 0;
        track.piece = 0;
        track.uncut();
        // (the buffer's parser is reset before what comes next: it stands in no segment that could lose its rest)
        track.moved = true;
        track.half = -1;
    }

    /** The video seeks: each track's feed goes on where the buffer needs it (a start held for its moof is not any
     * more, as with seek()) */
    private landed(): void {
        var t = this.video.currentTime;
        this.landing = t;
        this.held = false;
        this.startDue = false;
        this.flowedAt = 0;
        var anew = this.anew;
        this.anew = false;
        for (var i = 0; i < this.tracks.length; i++) {
            var track = this.tracks[i];
            var feed = this.feedFor(track, t);
            // Where the feed stands or is heading already: kept, not fetched twice
            if (!feed.stays || anew) {
                this.feedFrom(track, feed.seg);
            } else if (this.givesWay(track)) {
                this.unask(track);
            }
            this.pump(track);
        }
    }

    /** All segments of all tracks appended: tell the video the end is known */
    private endIfDone(): void {
        for (var i = 0; i < this.tracks.length; i++) {
            var track = this.tracks[i];
            if (track.seg < track.media.segments.length || track.xhr || track.head || track.queue.length || (track.sb && track.sb.updating)) {
                return;
            }
        }
        if (this.source && this.source.readyState === 'open') {
            // A feed that moved here over what was buffered already left its parser inside a segment: reset now (it
            // cannot be once the stream is ended, and the next media would not fit it)
            for (var n = 0; n < this.tracks.length; n++) {
                var moved = this.tracks[n];
                if (moved.moved && moved.sb) {
                    moved.moved = false;
                    resetParser(moved.sb);
                }
            }
            this.source.endOfStream();
        }
    }

    /** After a video download: a variant down when the network is too slow for this one, one up again when it has
     * been fast enough for a higher one a while */
    private measure(bytes: number, ms: number): void {
        if (ms <= 0) {
            return;
        }
        var bps = bytes * 8000 / ms;
        this.speed = this.speed ? this.speed * 0.7 + bps * 0.3 : bps;
        var variant = this.variant as Variant;
        var ahead = bufferedEnd(this.video.buffered, this.video.currentTime) - this.video.currentTime;
        if (this.speed < variant.bandwidth * SLOW && ahead < AHEAD / 2) {
            this.stepDown();
        } else if (ahead >= HIGH_S && Date.now() - this.steppedAt >= CALM_MS) {
            this.switchTo(this.upTo());
        }
    }

    /** One variant lower */
    private stepDown(): void {
        var variant = this.variant as Variant;
        if (this.master) {
            this.switchTo(pickVariant(this.master.variants.filter(function (v) { return v.bandwidth < variant.bandwidth; }), variant.height));
        }
    }

    /** The best variant above this one, up to the highest height to play, that the line's speed carries UP times
     * over (null: none) */
    private upTo(): Variant | null {
        var speed = this.speed;
        var variant = this.variant as Variant;
        var variants = (this.master as Master).variants;
        var up: Variant | null = null;
        for (var i = 0; i < variants.length; i++) {
            var v = variants[i];
            if (v.bandwidth > variant.bandwidth && v.height <= this.maxHeight && v.bandwidth * UP <= speed &&
                (!up || v.bandwidth > up.bandwidth)) {
                up = v;
            }
        }
        return up;
    }

    /** Another variant, from the next segment after what is buffered (when adapting, and one is not on its way
     * already) */
    private switchTo(other: Variant | null): void {
        if (!other || !this.adaptive || this.switching) {
            return;
        }
        var self = this;
        this.switching = true;
        this.steppedAt = Date.now();
        getText(other.url).then(function (text) {
            self.switching = false;
            var track = self.tracks[0];
            if (self.stopped || !track) {
                return;
            }
            self.variant = other;
            self.speed = 0;
            track.other = parseMedia(text, (other as Variant).url);
            // A segment on its way with nothing of it in belongs to the old playlist: dropped (one partly in goes
            // on to its end first)
            if (!track.at) {
                self.drop(track);
            }
            self.pump(track);
        }, function () {
            // Its playlist did not come: the same variant goes on
            self.switching = false;
        });
    }

    /** Another variant's playlist takes the video track's place: it goes on after what is buffered */
    private takeOther(track: Track): void {
        var media = track.other as Media;
        track.other = null;
        this.drop(track);
        if (track.head) {
            track.head.abort();
            track.head = null;
        }
        track.queue = [];
        var at = track.sb ? bufferedEnd(track.sb.buffered, this.video.currentTime) : this.video.currentTime;
        track.media = media;
        track.initAsked = false;
        track.seg = segmentAt(media.segments, at);
        track.at = 0;
        track.uncut();
        track.moved = true;
    }
}
