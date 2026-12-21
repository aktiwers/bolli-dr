// DR's new backend has its certificates from Let's Encrypt, whose root (ISRG Root X1) webOS TV 3.x and 4.x on older
// software do not know: every request there fails at once, and the app runs on the old backend (api/fallback.ts),
// whose catalogue DR no longer adds to. Only there, once per start: a rooted TV (the Homebrew Channel runs a command
// for the app) gets ISRG Root X1 and X2 added to its store for good (apps/bolli-dr/roots/add-roots.sh, put in the
// Homebrew Channel's init.d, which runs it at each start of the TV: the store itself is on the read-only system), and
// the app goes back to the new backend (when the TV's browser keeps the store it started with: once the TV has been
// restarted, as the viewer is asked to); another webOS TV older than 5.0 (which has the root) is told, once a day,
// that the TV's software update brings it. A TV on the new backend asks nothing.

import { Bridge, lunaCall, LunaReply } from '../../core/luna.js';
import { oldEngine } from '../../core/platform.js';
import { load, save } from '../../core/store.js';
import { utcDate } from '../../core/time.js';
import { fellBack, otherBackend } from './backend.js';
import { frontPageWorks } from './catalog.js';
import { returnNow } from './fallback.js';

/** The Homebrew Channel's service: runs a command as root for an app */
var EXEC = 'luna://org.webosbrew.hbchannel.service/exec';
/** ISRG Root X1's first line, as a store's bundle has it */
var X1 = 'MIIFazCCA1OgAwIBAgIRAIIQz7DSQONZRGPgu2OCiwAwDQYJKoZIhvcNAQELBQAw';
var STORE = '/etc/ssl/certs/ca-certificates.crt';
/** Where the roots are kept, and the script the Homebrew Channel runs at each start of the TV */
var KEPT = '/var/lib/webosbrew/bolli-dr';
var INIT_D = '/var/lib/webosbrew/init.d';
var INIT = INIT_D + '/40-bolli-dr-roots';
/** The kernel's id of the TV's start: another after each restart */
var BOOT = '/proc/sys/kernel/random/boot_id';

var ADDED = 'Bolli DR har føjet Let\'s Encrypts rodcertifikater til TV\'et og bruger nu DR\'s nye system.';
var RESTART = 'Bolli DR har føjet Let\'s Encrypts rodcertifikater til TV\'et. Genstart TV\'et, så bruger appen DR\'s nye system.';
var UPDATE = 'TV\'ets software er for gammel til DR\'s nye system, så Bolli DR viser DR\'s gamle, som ikke får nye ' +
    'programmer. Opdatér TV\'ets software i TV\'ets indstillinger.';

/** The bridge asking, kept till it answers (a dropped one loses its reply) */
var asking: Bridge | null = null;

/** Looks into it once per start (tell: a message for the viewer) */
export function checkRoots(tell: (text: string) => void): void {
    // (added at the last start, which then started again on the new backend)
    if (load<boolean>('rootsAdded')) {
        save('rootsAdded', null);
        tell(ADDED);
    }
    var folder = appFolder();
    // (webOS TV 1.x-2.x's old engine wants the old backend: its fallback is the new one, which no root mends)
    if (oldEngine() || !fellBack() || !folder || asking) {
        return;
    }
    asking = lunaCall(EXEC, { command: addCommand(folder) }, function (message: string, reply: LunaReply) {
        asking = null;
        var out = reply && reply.returnValue ? String(reply.stdoutString || '') : null;
        if (out === null) {
            // No Homebrew Channel (or it refused): only the TV's software update brings the root
            var today = utcDate(Date.now());
            if (oldWebos() && load<string>('rootsTold') !== today) {
                save('rootsTold', today);
                tell(UPDATE);
            }
            return;
        }
        var added = out.indexOf('roots: added') !== -1;
        // The TV's start (its boot id) a restart was asked at, and this one's
        var asked = load<string>('rootsRestart');
        var boot = (/boot (\S+)/.exec(out) || ['', ''])[1];
        if (added || (out.indexOf('roots: there') !== -1 && asked)) {
            // The TV's browser may use the store as it was at its start: then only a restart of the TV brings them.
            // After the restart asked for, the store has them: the same look, at once (the fallback's own look
            // waits ten minutes)
            frontPageWorks(otherBackend()).then(function (works) {
                if (works) {
                    save('rootsRestart', null);
                    save('rootsAdded', true);
                    returnNow();
                } else if (!added && (!boot || asked !== boot)) {
                    // Restarted since (or no telling: asked once), the roots in the store, and still refused: the
                    // cause is another, which a restart does not mend (the fallback's own look goes on)
                    save('rootsRestart', null);
                } else {
                    save('rootsRestart', boot || '?');
                    tell(RESTART);
                }
            });
        }
    });
}

/** The command: nothing but a look when the store has ISRG Root X1 (the fallback is for another reason; and a TV
 * that has the root by other means gets no script in init.d); else the roots and the script copied from the app's
 * folder and run. Its output says which, and the TV's start; it ends well whenever it ran */
export function addCommand(folder: string): string {
    var roots = "'" + folder + "/roots'";
    return '{ grep -q ' + X1 + ' ' + STORE + " && echo 'roots: there' || { mkdir -p " + KEPT + ' ' + INIT_D +
        ' && cp ' + roots + '/ISRG_Root_X1.pem ' + roots + '/ISRG_Root_X2.pem ' + KEPT + '/ && cp ' + roots +
        '/add-roots.sh ' + INIT + ' && chmod 755 ' + INIT + ' && ' + INIT + '; }; echo boot $(cat ' + BOOT + '); } 2>&1; true';
}

/** The app's own folder on the TV ('' off webOS, or one a command could not quote) */
function appFolder(): string {
    var w = window as unknown as { PalmServiceBridge?: unknown; location: { pathname?: string } };
    var path = w.PalmServiceBridge ? decodeURIComponent(w.location.pathname || '') : '';
    var folder = path.slice(0, path.lastIndexOf('/'));
    return /^\/[\w.\/-]+$/.test(folder) ? folder : '';
}

/** webOS TV older than 5.0 (Chrome 68): the ones whose software can lack the root. By the browser, at once (the
 * version check's osVersion asks luna) */
function oldWebos(): boolean {
    var chrome = /Chrome\/(\d+)/.exec(navigator.userAgent);
    return !!chrome && +chrome[1] < 68;
}
