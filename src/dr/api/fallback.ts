// Changing between DR's two backends (api/backend.ts) when one stops answering. The app runs on the one it
// wants (the new one; on webOS TV 1.x-2.x's old engine the old one). When a page cannot be had there, its front
// page fails too and the other backend's comes, the app starts again on the other one; there it asks at a
// start, and when it freshens itself in the background, whether the wanted one's front page comes again, and
// returns to it. Nothing is asked while all is well: the only requests here follow a failed page (both front
// pages, at most once a minute), or are the one question from the fallback whether it is still needed (after
// ten minutes on it at the earliest).

import { restartApp } from './auth.js';
import { backend, changeBackend, fellBack, mayLeave, mayReturn, otherBackend } from './backend.js';
import { frontPageWorks, onPageFailed } from './catalog.js';
import { isOnline } from '../../core/network.js';

/** A page DR cannot give is looked into this often at most: every visit to it would else ask both front pages */
var LOOK_MS = 60 * 1000;

/** A change is being looked into */
var checking = false;
/** When a failed page was last looked into */
var lookedAt = 0;
/** The stored backend changed, and the app starts again on it when it may: this one is broken, or the wanted
 * one is back ('': no change waits) */
var waiting: '' | 'broken' | 'back' = '';
/** May the app start again now? */
var mayRestart: (broken: boolean) => boolean = function () { return false; };

/** Starts watching. mayRestart says when the app may start again by itself */
export function watchBackends(may: (broken: boolean) => boolean): void {
    mayRestart = may;
    onPageFailed(function (front: boolean, status: number) {
        // A page DR answered for with a refusal (gone, not allowed) says nothing about the backend
        if (front || status === 0 || status >= 500) {
            leaveIfBroken();
        }
    });
    document.addEventListener('visibilitychange', restartIfDue);
    checkBackends();
}

/** On the fallback: is the wanted backend back? (At the start, and when the app freshens itself in the background) */
export function checkBackends(): void {
    if (waiting) {
        restartIfDue();
    } else if (!checking && isOnline() && mayReturn(Date.now())) {
        checking = true;
        frontPageWorks(otherBackend()).then(function (works) {
            checking = false;
            if (works) {
                change('back');
            }
        });
    }
}

/** On the fallback, the wanted backend's front page has just come (what kept it away was mended: api/roots.ts):
 * the app goes back to it as when it came back by itself */
export function returnNow(): void {
    if (!waiting && fellBack()) {
        change('back');
    }
}

/** This backend failed for a page: when its front page does not come either and the other backend's does, the
 * app changes */
function leaveIfBroken(): void {
    var now = Date.now();
    if (checking || waiting || !isOnline() || now - lookedAt < LOOK_MS || !mayLeave(now)) {
        return;
    }
    lookedAt = now;
    checking = true;
    Promise.all([frontPageWorks(backend), frontPageWorks(otherBackend())]).then(function (works) {
        checking = false;
        if (!works[0] && works[1]) {
            change('broken');
        }
    });
}

function change(why: 'broken' | 'back'): void {
    changeBackend(Date.now());
    waiting = why;
    restartIfDue();
}

/** Starts the app again on the backend stored, if one waits and the app may now (the caller: when the page goes
 * to the background, and when a player closes) */
export function restartIfDue(): void {
    if (waiting) {
        restartApp(due);
    }
}

function due(): boolean {
    return mayRestart(waiting === 'broken');
}
