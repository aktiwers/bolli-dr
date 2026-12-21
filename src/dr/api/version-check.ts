// Asks Bolli's version check service whether a newer version of the app is out: at most once a day of UTC's calendar
// (the service's days: by the device's own, two of its checks could land on one of them), half a minute after the app
// has started, come back on screen or closed a player. A video that runs does not hold a check back (Bolli DR is
// mostly left on a channel: it would seldom be counted else); one that is starting does, and the app behind another
// one: the setting and the screen are looked at once more just before a request leaves, and a look so held back is
// made again half a minute after the picture runs (checkHeld). The request names the app's version, webOS or Android and its version where known (osVersion), how many days
// ago this device last got an answer (0: never) and whether its notice is on; from that number the service counts the
// devices in use over any span of days, and nothing in it tells one device from another. The date of the last
// answered check stays here, in the app's storage, with the version that asked: an app updated later that day asks
// once more and names that version, so that the service counts the device on its new version, and once. What is
// kept is held in memory too while the app runs: where the storage takes nothing, a day is still asked once and a
// notice told once in that run. A newer version shows under Indstillinger › Om Bolli DR (newerVersion) and is told
// at most once a week, never over a full-screen player, for as long as it is out. The setting (Indstillinger › Nye
// versioner) has three choices: 'notify' is all of that, 'quiet' asks and shows but tells nothing, 'off' asks nothing
// and knows of nothing newer. A check that fails says nothing and is made again at a later look, TRIES times for one
// day in a run at most: a service that is away is not asked at every return to the screen. webOS TV 1.x-2.x
// asks over plain http (checkAddress): its engine does not know who issued the service's certificate, so https
// fails there. So it does on a later TV whose software was never renewed: a check over https that gets nowhere, at
// once, on a device that says it is online is asked once more over plain http, once a run; when that is answered,
// the device asks over http from then on (kept with the app's version: an update tries https again, as does a
// check whose day before is not one of the last PLAIN_DAYS: a clock that was wrong fails https too), one request a
// day as everywhere.

import { getJson, HttpError, NO_ANSWER } from '../../core/http.js';
import { Bridge, lunaCall, LunaReply } from '../../core/luna.js';
import { android, oldEngine } from '../../core/platform.js';
import { load, save } from '../../core/store.js';
import { utcDate } from '../../core/time.js';

/** The setting's choices: asked and told, asked only, or neither */
export type CheckMode = 'notify' | 'quiet' | 'off';

/** The service's address, without a path or a slash at its end */
var CHECK_URL = 'https://check.bolli-version.workers.dev';
/** The address in use: CHECK_URL, or the one a test gave (checkAt) */
var address = CHECK_URL;
var KEY = 'versionCheck';
var MODE_KEY = 'versionNotice';
/** A look comes this long after the app has started, come back on screen or closed a player */
var START_MS = 30000;
/** The service answers at once: a request still open after this long is given up */
var TIMEOUT_MS = 5000;
/** A day's check is asked this many times in a run at most, the failed ones among them */
var TRIES = 3;
var VERSION = /^\d+\.\d+\.\d+$/;
var DAY = /^(\d{4})-(\d\d)-(\d\d)$/;
/** The longest time since the last check a request names, in days (a little over three years): longer ago is said
 * as this */
var GAP_MAX = 1100;
/** Plain http at once holds while the check before it was answered within this many days before today: on a kept
 * day further back, or still to come, the device's clock was wrong then or is now, and https may have failed on
 * the certificate's dates */
var PLAIN_DAYS = 60;
/** A notice of a newer version comes no sooner than this many days after the one before it */
var NOTICE_DAYS = 7;
/** A system's version as a check names it: one to four numbers, no longer than this */
var OS_VERSION = /^[0-9]+(\.[0-9]+){0,3}$/;
var OS_VERSION_LENGTH = 15;
/** webOS's own word on its version (sdkVersion: "3.9.0"), and how long a check waits for it */
var SYSTEM_INFO = 'luna://com.webos.service.tv.systemproperty/getSystemInfo';
var SYSTEM_MS = 2000;

/** What is kept: the date of the last answered check (UTC's, YYYY-MM-DD; '' none yet), the latest version it named
 * ('' none), the newer version the viewer was last told of ('' none), the date of that notice ('' none) and the
 * app's version that check was sent with ('' unknown) */
interface Kept {
    day: string;
    latest: string;
    told: string;
    toldDay: string;
    sentWith: string;
    /** The app's version whose check was answered over plain http after https got nowhere (not kept where none) */
    plain?: string;
}

/** The setting in memory, read from storage the first time: it holds for this run also where the storage did not
 * take it (Fra must stay off) */
var mode: CheckMode | null = null;
/** What is kept, in memory from its first read on: it holds for this run also where the storage did not take it (a
 * day answered is not asked again, a notice told not told again) */
var known: Kept | null = null;
/** A request is on its way: none beside it (its date is kept only once it is answered) */
var asking = false;
/** Looks again half a minute from now (set by checkVersion; null before it) */
var again: (() => void) | null = null;
/** The system's version as this run's first check learned it (osVersion); null: not asked yet */
var system: Promise<string> | null = null;
/** Plain http was tried this run after https got nowhere, and got nowhere too (once a run: a service that is down
 * is not asked twice at every look) */
var plainFailed = false;
/** The date (UTC's) of this run's last failed check, and how many failed on it */
var failedDay = '';
var failed = 0;
/** The last look was held back (the app behind another one, a picture on its way): checkHeld has it made again */
var held = false;

function kept(): Kept {
    if (!known) {
        var k = load<Kept>(KEY);
        known = { day: String(k && k.day || ''), latest: String(k && k.latest || ''), told: String(k && k.told || ''),
            toldDay: String(k && k.toldDay || ''), sentWith: String(k && k.sentWith || '') };
        if (k && k.plain) {
            known.plain = String(k.plain);
        }
    }
    return known;
}

/** What is known now, written for the next start */
function keep(): void {
    save(KEY, kept());
}

/** The setting and what is kept are read from the storage again (the tests) */
export function forgetVersionCheck(): void {
    known = null;
    mode = null;
}

/** The setting: 'notify' unless another choice is stored */
export function versionCheck(): CheckMode {
    if (mode === null) {
        var stored = load<unknown>(MODE_KEY);
        mode = stored === 'off' || stored === 'quiet' ? stored : 'notify';
    }
    return mode;
}

/** Holds from the next look on, which comes half a minute from now: turned on, the app asks without a new start */
export function setVersionCheck(value: CheckMode): void {
    mode = value;
    save(MODE_KEY, value);
    checkAgain();
}

/** Tests: the service is at url, in place of CHECK_URL */
export function checkAt(url: string): void {
    address = url;
}

/** Where the app is updated, as the notice and Om say it */
export function updateHint(): string {
    return android() ? 'Hent den på github.com/aktiwers/bolli-dr.' : 'Opdater den i Homebrew Channel.';
}

/** Where a check is asked: the address without a slash at its end, over plain http on webOS TV 1.x-2.x's engine and
 * where plain says so (the request names nothing of the viewer, and the answer is a version number alone) */
function checkAddress(plain: boolean): string {
    var at = address.replace(/\/+$/, '');
    return oldEngine() || plain ? at.replace(/^https:/, 'http:') : at;
}

/** said if it is a system's version as a check may name it, else '' */
function systemVersion(said: unknown): string {
    return typeof said === 'string' && said.length <= OS_VERSION_LENGTH && OS_VERSION.test(said) ? said : '';
}

/** The version of webOS or Android for a check to name ('': unknown, the check names none). Android: its release, as
 * the shell names the device ("maker model, Android 12"; a shell from before that says none). webOS: the platform's
 * own word, waited for no longer than SYSTEM_MS; without one, and on webOS TV 1.x-2.x, which is not asked, what the
 * browser's name carries after webOS/ (mostly nothing). Asked once a run, when its first check goes out. Never
 * fails. */
function osVersion(): Promise<string> {
    system = system || new Promise<unknown>(function (resolve) {
        var shell = android();
        if (shell || oldEngine()) {
            var named = /Android ([0-9.]+)$/.exec(shell && shell.device ? shell.device() : '');
            resolve(named && named[1]);
            return;
        }
        var said = function (reply?: LunaReply): void {
            clearTimeout(late);
            bridge = null;
            // (a refusal names no version)
            resolve(reply && reply.returnValue === true ? reply.sdkVersion : null);
        };
        var late = setTimeout(said, SYSTEM_MS);
        // (the bridge is held until its reply or the wait's end: one let go of is collected with its reply)
        var bridge: Bridge | null = lunaCall(SYSTEM_INFO, { keys: ['sdkVersion'] }, function (_message, reply) {
            said(reply);
        });
        if (!bridge) {
            said();
        }
    }).then(function (said) {
        // (the Android app's browser may name an LG TV: nothing to read there)
        var inName = android() ? null : /web[o0]s\/([0-9.]+)/i.exec(navigator.userAgent);
        return systemVersion(said) || systemVersion(inName && inName[1]);
    }, function () {
        return '';
    });
    return system;
}

/** A date (YYYY-MM-DD) as a count of days, from its year, month and day alone: a day of 23 or 25 hours is one day
 * as any other. NaN for what is no date */
function dayNumber(day: string): number {
    var m = DAY.exec(day);
    return m ? Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000) : NaN;
}

/** The whole calendar days from the date last to the date today: at least 1 (also where the device's clock was set
 * back in between), at most GAP_MAX. 0: last is '' or no date, so there was nothing before today */
export function gapOf(last: string, today: string): number {
    var from = dayNumber(last);
    if (isNaN(from)) {
        return 0;
    }
    var days = dayNumber(today) - from;
    return days > 1 ? Math.min(days, GAP_MAX) : 1;
}

/** Whether the version latest is newer than the version current: their three numbers compared as numbers, the first
 * that differs deciding (0.9.10 is newer than 0.9.9). Anything that is not such a version: false. */
export function isNewer(latest: string, current: string): boolean {
    if (!VERSION.test(latest) || !VERSION.test(current)) {
        return false;
    }
    var a = latest.split('.');
    var b = current.split('.');
    for (var i = 0; i < 3; i++) {
        if (+a[i] !== +b[i]) {
            return +a[i] > +b[i];
        }
    }
    return false;
}

/** The version that is out and newer than current, the running one ('' none known, or checking is off) */
export function newerVersion(current: string): string {
    return versionCheck() !== 'off' && isNewer(kept().latest, current) ? kept().latest : '';
}

/** Asks the service if a check is due: checking is not off, version (the running app's) is one of three numbers,
 * none is on its way, and no check was answered yet on now's date (UTC's), or one was, by another version of the
 * app: updated since, the app asks once more and names that version (from), which tells the service that this is
 * the device it counted before. A check kept without its version: nothing more is asked that day. free (none: always)
 * is asked again just before each request, with the setting: the wait for the system's version may have changed
 * both, and then nothing is sent. True once the service has answered (the date, the asking version and its latest
 * version kept); false when nothing was asked or no proper answer came (nothing kept: a later look asks again, until
 * TRIES checks of that day have failed in this run). An update's check is kept as sent the moment it goes, and stays
 * so where it may have arrived (no answer in time, the app closed meanwhile): the service takes each one it gets as
 * a move from that version, so one it counted must not come twice. One that plainly did not arrive (no line, or the
 * service answering that it failed) is asked again. Never fails. */
export function checkNow(version: string, now: Date, free?: () => boolean): Promise<boolean> {
    var today = utcDate(now.getTime());
    var last = kept();
    var from = last.day === today ? last.sentWith : '';
    if (versionCheck() === 'off' || !VERSION.test(version) || asking || failedDay === today && failed >= TRIES ||
        last.day === today && (!VERSION.test(from) || from === version)) {
        return Promise.resolve(false);
    }
    asking = true;
    var sent = false;
    var mayGo = function (): boolean {
        return versionCheck() !== 'off' && (!free || free());
    };
    var failedNow = function (): void {
        failed = failedDay === today ? failed + 1 : 1;
        failedDay = today;
    };
    // (https got nowhere for this version of the app before, and http was answered: http at once)
    var since = dayNumber(today) - dayNumber(last.day);
    var plain = last.plain === version && since >= 0 && since <= PLAIN_DAYS;
    return osVersion().then(function (os) {
        if (!mayGo()) {
            return null;
        }
        sent = true;
        if (from) {
            last.sentWith = version;
            keep();
        }
        var check = '/v1/check?app=dr&v=' + version + '&os=' + (android() ? 'android' : 'webos') + (os ? '&ov=' + os : '') +
            '&g=' + gapOf(last.day, today) + '&n=' + (versionCheck() === 'notify' ? 1 : 0) + (from ? '&from=' + from : '');
        var ask = function (byHttp: boolean): Promise<{ latest?: unknown } | null> {
            return getJson<{ latest?: unknown }>(checkAddress(byHttp) + check, TIMEOUT_MS);
        };
        return ask(plain).then(null, function (e: HttpError) {
            // Nothing reached the service (no answer at all, and not for want of time) though the device says it is
            // online: most likely its certificates are too old to know the service's. Once more over plain http
            if (plain || plainFailed || oldEngine() || !/^https:/.test(address) || !e || e.status || e.message !== NO_ANSWER ||
                navigator.onLine === false || !mayGo()) {
                throw e;
            }
            return ask(true).then(function (reply) {
                plain = true;
                return reply;
            }, function (e2: HttpError) {
                plainFailed = true;
                throw e2;
            });
        });
    }).then(function (reply) {
        asking = false;
        if (!sent) {
            return false;
        }
        if (!reply || typeof reply.latest !== 'string') {
            failedNow();
            return false;
        }
        last.day = today;
        last.latest = VERSION.test(reply.latest) ? reply.latest : '';
        last.sentWith = version;
        if (plain) {
            last.plain = version;
        } else {
            delete last.plain;
        }
        keep();
        return true;
    }, function (e: HttpError) {
        asking = false;
        failedNow();
        // (the service said it failed, or the request got nowhere: nothing was counted, the update's check is due
        // again. One that got no answer in time may have been)
        if (from && e && (e.status || e.message !== 'timeout')) {
            last.sentWith = from;
            keep();
        }
        return false;
    });
}

/** Looks half a minute from now (main.ts, once the app has started), and again after each checkAgain: version is
 * the running app's. mayAsk: somebody sees the app and no picture is on its way; else nothing is asked and no timer
 * waits: the look is held back until the next checkAgain, or the checkHeld a running picture brings. mayTell: no
 * full-screen player covers the app. tell: says that a newer version is out, only where the setting is 'notify' and
 * at most once in NOTICE_DAYS days: a version that stays out is told again a week on, and a still newer one waits
 * for that week to pass too. Every look weighs the notice, also on a day whose check was answered before. One look
 * waits at a time: a later call for one takes the place of the one waiting. */
export function checkVersion(version: string, mayAsk: () => boolean, mayTell: () => boolean, tell: (version: string) => void): void {
    var timer = 0;
    var free = function (): boolean {
        held = !mayAsk();
        return !held;
    };
    var look = function (): void {
        if (versionCheck() === 'off' || !free()) {
            return;
        }
        checkNow(version, new Date(), free).then(function () {
            var newer = newerVersion(version);
            var was = kept();
            var today = utcDate(Date.now());
            // (0: nothing was told yet, or on a date still to come: the device's clock was ahead then)
            var since = was.toldDay > today ? 0 : gapOf(was.toldDay, today);
            // (held: a picture got on its way meanwhile; the look that follows it weighs the notice)
            if (held || !newer || versionCheck() !== 'notify' || since > 0 && since < NOTICE_DAYS || !mayTell()) {
                return;
            }
            was.told = newer;
            was.toldDay = today;
            keep();
            tell(newer);
        });
    };
    again = function (): void {
        held = false;
        clearTimeout(timer);
        timer = setTimeout(look, START_MS) as unknown as number;
    };
    again();
}

/** The app is back on screen, a player closed or the setting changed: looked at again half a minute from now. On a
 * day already answered nothing is asked. */
export function checkAgain(): void {
    if (again) {
        again();
    }
}

/** A picture runs (main.ts): a look that was held back is made half a minute from now */
export function checkHeld(): void {
    if (held) {
        checkAgain();
    }
}
