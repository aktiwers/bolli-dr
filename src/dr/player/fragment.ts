// A picture segment fed from a keyframe inside it. DR's segments are one moof and one mdat each, a keyframe every 2 s,
// and the moof names every picture's size: from its first bytes the keyframe before a landing is found, and the
// moof is written anew to begin there (its trun from that picture on, its decode time moved on to it, the data
// counted from the new moof), followed by the header of a mdat that holds the rest of the segment's. The segment's
// bytes from the keyframe on go into the buffer after it as they come. A start or a jump late in a segment then
// waits for those bytes only, and the TV works through no pictures before the keyframe. The part before the
// keyframe can follow later as a fragment of its own (before): the moof of the pictures up to the keyframe and the
// header of a mdat of just their bytes. The moof is read and written here from a moof read alone, and the mdat's
// header written alone (its bytes are asked for after it).

/** A keyframe this far before the landing at least (s): a moment more than a picture, so that the picture at the
 * landing is in the fragment even should the TV place it a little later than the moof reads */
export var MARGIN = 0.1;

/** The keyframe a segment is fed from: at, its first byte in the segment, and time, when it is shown (s); end, where
 * the pictures up to the time asked for end (byte in the segment, one past); data, the first picture's first byte */
export interface Keyframe {
    at: number;
    time: number;
    end: number;
    data: number;
}

/** A segment fed from a keyframe: head, the moof written to begin there and the header of the mdat after it; before,
 * the moof and mdat header of the pictures before the keyframe, whose bytes run from data to at */
export interface Cut extends Keyframe {
    head: Uint8Array;
    before: Uint8Array;
}

/** The cut of a segment (start and duration in s, base: its first byte in its file, total: its bytes) at the last
 * keyframe at least MARGIN before landing, its end at the pictures that begin by until (s); bytes: its first bytes,
 * from its start. null where the segment is not one moof (one traf of tfhd, tfdt and one trun) with a mdat after it
 * that the read holds, where its keyframe before landing is its first picture, or where anything in it is not known
 * here (the segment is fed from its start then) */
export function cutAt(bytes: Uint8Array, seg: { start: number; duration: number }, base: number, total: number, landing: number, until: number): Cut | null {
    return parsed(bytes, seg, base, total, landing, until, true) as Cut | null;
}

/** As cutAt, without its moofs written: where a landing goes and what its first piece is */
export function keyframeAt(bytes: Uint8Array, seg: { start: number; duration: number }, base: number, total: number, landing: number, until: number): Keyframe | null {
    return parsed(bytes, seg, base, total, landing, until, false);
}

function parsed(bytes: Uint8Array, seg: { start: number; duration: number }, base: number, total: number, landing: number, until: number, heads: boolean): Keyframe | null {
    // (a box cut short throws)
    try {
        return cut(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), seg, base, total, landing, until, heads);
    } catch (e) {
        return null;
    }
}

function boxType(view: DataView, at: number): string {
    return String.fromCharCode(view.getUint8(at + 4), view.getUint8(at + 5), view.getUint8(at + 6), view.getUint8(at + 7));
}

/** Where each box of the names given lies between from and to (one of each, every one there); null if another box
 * is among them, one is there twice or missing */
function boxesIn(view: DataView, from: number, to: number, names: string[]): { [name: string]: number } | null {
    var found: { [name: string]: number } = {};
    var size = 0;
    for (var p = from; p < to; p += size) {
        size = view.getUint32(p);
        var name = boxType(view, p);
        if (size < 8 || p + size > to || names.indexOf(name) < 0 || found[name] !== undefined) {
            return null;
        }
        found[name] = p;
    }
    for (var i = 0; i < names.length; i++) {
        if (found[names[i]] === undefined) {
            return null;
        }
    }
    return found;
}

function cut(view: DataView, seg: { start: number; duration: number }, base: number, total: number, landing: number, until: number, heads: boolean): Keyframe | null {
    // (a 64-bit size reads 1, one to the file's end 0: both below 8)
    var moof = view.getUint32(0);
    if (boxType(view, 0) !== 'moof' || moof < 8 || moof + 8 > view.byteLength) {
        return null;
    }
    var mdat = view.getUint32(moof);
    if (boxType(view, moof) !== 'mdat' || mdat < 8 || moof + mdat > total) {
        return null;
    }
    var top = boxesIn(view, 8, moof, ['mfhd', 'traf']);
    var traf = top ? top.traf : 0;
    var boxes = top ? boxesIn(view, traf + 8, traf + view.getUint32(traf), ['tfhd', 'tfdt', 'trun']) : null;
    if (!top || !boxes) {
        return null;
    }
    // tfhd: a base of its own (0x1: in the file), the sample description (0x2), defaults (0x8, 0x10, 0x20), the moof
    // as the base (0x20000); without a base of its own the data counts from the moof (its first traf) either way
    var tfhd = boxes.tfhd;
    var flags = view.getUint32(tfhd + 8) & 0xffffff;
    if (flags & ~0x2003b) {
        return null;
    }
    var q = tfhd + 16;
    var origin = 0;
    if (flags & 1) {
        origin = view.getUint32(q) * 4294967296 + view.getUint32(q + 4) - base;
        q += 8;
    }
    var description = flags & 2 ? view.getUint32(q) : -1;
    q += flags & 2 ? 4 : 0;
    var defaults = [-1, -1, -1];
    for (var d = 0; d < 3; d++) {
        if (flags & (8 << d)) {
            defaults[d] = view.getUint32(q);
            q += 4;
        }
    }
    var tfdt = boxes.tfdt;
    var version = view.getUint8(tfdt + 8);
    if (version > 1) {
        return null;
    }
    var decode = version ? view.getUint32(tfdt + 12) * 4294967296 + view.getUint32(tfdt + 16) : view.getUint32(tfdt + 12);
    // trun: its data offset (0x1), the first picture's flags (0x4), each picture's duration, size, flags, time
    // offset (0x100-0x800)
    var trun = boxes.trun;
    var signed = view.getUint8(trun + 8);
    var tf = view.getUint32(trun + 8) & 0xffffff;
    if (signed > 1 || tf & ~0xf05 || !(tf & 1)) {
        return null;
    }
    var count = view.getUint32(trun + 12);
    var data = origin + view.getInt32(trun + 16);
    var r = trun + 20;
    var firstFlags = tf & 4 ? view.getUint32(r) : -1;
    r += tf & 4 ? 4 : 0;
    var trunEnd = trun + view.getUint32(trun);
    // (each picture's duration, size, flags and time offset: four numbers a picture)
    var samples: number[] = [];
    var ticks = 0;
    var bytes = 0;
    for (var i = 0; i < count; i++) {
        var duration = tf & 0x100 ? view.getUint32(r) : defaults[0];
        r += tf & 0x100 ? 4 : 0;
        var size = tf & 0x200 ? view.getUint32(r) : defaults[1];
        r += tf & 0x200 ? 4 : 0;
        var pictureFlags = tf & 0x400 ? view.getUint32(r) : i === 0 && firstFlags >= 0 ? firstFlags : defaults[2];
        r += tf & 0x400 ? 4 : 0;
        var offset = tf & 0x800 ? (signed ? view.getInt32(r) : view.getUint32(r)) : 0;
        r += tf & 0x800 ? 4 : 0;
        // (a default only the init's trex holds: not known here)
        if (duration < 0 || size < 0 || pictureFlags < 0 || r > trunEnd) {
            return null;
        }
        samples.push(duration, size, pictureFlags, offset);
        ticks += duration;
        bytes += size;
    }
    // The pictures' data within the mdat
    if (!count || !ticks || data < moof + 8 || data + bytes > moof + mdat) {
        return null;
    }
    // The last keyframe shown MARGIN before the landing at least, by the pictures' durations over the segment's own
    // (their times shown from the first picture's), and the end of the pictures that begin by until
    var scale = seg.duration / ticks;
    var shown = samples[3];
    var k = 0;
    var kTicks = 0;
    var kBytes = 0;
    var end = 0;
    var t = 0;
    var b = 0;
    for (i = 0; i < count; i++) {
        var at = seg.start + t * scale;
        if (!(samples[4 * i + 2] & 0x10000) && at + (samples[4 * i + 3] - shown) * scale <= landing - MARGIN) {
            k = i;
            kTicks = t;
            kBytes = b;
        }
        t += samples[4 * i];
        b += samples[4 * i + 1];
        if (at <= until) {
            end = b;
        }
    }
    if (!k) {
        return null;
    }
    var from = data + kBytes;
    var time = seg.start + (kTicks + samples[4 * k + 3] - shown) * scale;
    if (!heads) {
        return { at: from, time: time, end: Math.max(from, data + end), data: data };
    }
    // (the moofs written: mfhd as it was, the decode time in a version 1 tfdt)
    var mfhd = new Uint8Array(view.buffer, view.byteOffset + top.mfhd, view.getUint32(top.mfhd));
    var track = view.getUint32(tfhd + 12);
    var offsets = !!(tf & 0x800);
    var found: Cut = {
        head: written(mfhd, track, description, decode + kTicks, signed, offsets, samples, k, count, moof + mdat - from),
        at: from,
        time: time,
        end: Math.max(from, data + end),
        before: written(mfhd, track, description, decode, signed, offsets, samples, 0, k, kBytes),
        data: data
    };
    return found;
}

/** A moof of one traf (track; the sample description index, -1: none; the moof as the data's base; decode time
 * time; a trun of the durations, sizes, flags and, with offsets, time offsets of samples a to b (four numbers each),
 * signed: version 1), mfhd as given, then the header of a mdat of bytes */
function written(mfhd: Uint8Array, track: number, description: number, time: number, signed: number, offsets: boolean, samples: number[], a: number, b: number, bytes: number): Uint8Array {
    var entry = offsets ? 16 : 12;
    var tfhdSize = description >= 0 ? 20 : 16;
    var trunSize = 20 + (b - a) * entry;
    var trafSize = 8 + tfhdSize + 20 + trunSize;
    var moofSize = 8 + mfhd.length + trafSize;
    var head = new Uint8Array(moofSize + 8);
    var w = new DataView(head.buffer);
    var p = 0;
    var box = function (length: number, name: string, versionFlags?: number): void {
        w.setUint32(p, length);
        for (var c = 0; c < 4; c++) {
            w.setUint8(p + 4 + c, name.charCodeAt(c));
        }
        p += 8;
        if (versionFlags !== undefined) {
            w.setUint32(p, versionFlags);
            p += 4;
        }
    };
    box(moofSize, 'moof');
    head.set(mfhd, p);
    p += mfhd.length;
    box(trafSize, 'traf');
    box(tfhdSize, 'tfhd', 0x20000 | (description >= 0 ? 2 : 0));
    w.setUint32(p, track);
    p += 4;
    if (description >= 0) {
        w.setUint32(p, description);
        p += 4;
    }
    box(20, 'tfdt', 0x01000000);
    w.setUint32(p, Math.floor(time / 4294967296));
    w.setUint32(p + 4, time % 4294967296);
    p += 8;
    box(trunSize, 'trun', (signed ? 0x01000000 : 0) | 0x701 | (offsets ? 0x800 : 0));
    w.setUint32(p, b - a);
    w.setUint32(p + 4, moofSize + 8);
    p += 8;
    for (var i = 4 * a; i < 4 * b; i += 4) {
        w.setUint32(p, samples[i]);
        w.setUint32(p + 4, samples[i + 1]);
        w.setUint32(p + 8, samples[i + 2]);
        if (offsets) {
            w.setUint32(p + 12, samples[i + 3] >>> 0);
        }
        p += entry;
    }
    box(8 + bytes, 'mdat');
    return head;
}
