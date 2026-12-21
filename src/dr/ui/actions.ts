// List actions on a focused tile, like the X on a tile and "Min liste" on a
// programme page in DR's own apps:
//   LIST     adds it to "Min liste" (an episode: its series)
//   0        on a "Se videre", "Min liste" or "Se igen" tile removes it from
//            that list: the first press asks, a second press within a few
//            seconds removes
//   OK held  (Google TV's remote, which has neither key; on LG's: blue) the
//            tile's text in the panel, with Åbn (Programsiden where OK plays
//            the title), Tilføj til Min liste, Markér som set / ikke set and
//            Fjern fra ... buttons
// Changes are passed on (main.ts) so every screen showing the list updates.

import { isLoggedIn } from '../api/auth.js';
import { addToList, findInList, Item, keptWatched, listable, listId, listTitle, playsOnOk, removeFromUserList, Row, UserList } from '../api/catalog.js';
import { reportPosition } from '../api/playback.js';
import { Button } from '../../ui/buttons.js';
import { PanelContent } from '../../ui/panel.js';
import { toast } from './toast.js';

export interface ListChange {
    list: UserList;
    item: Item;
    /** Whether it is on the list now */
    on: boolean;
    /** Its index in DR's list (-1: off it, or where is not known) */
    index: number;
}

/** A programme's text when DR has none */
export var NO_TEXT = 'DR har ingen beskrivelse af programmet.';

var CONFIRM_MS = 4000;
var askedFor = '';
var askedUntil = 0;
var changed: ((change: ListChange) => void) | null = null;
var showPanel: ((content: PanelContent) => void) | null = null;
var opener: (item: Item) => void = function () { return undefined; };

/** Sets the listener told once DR has changed one of the lists */
export function onListChange(listener: (change: ListChange) => void): void {
    changed = listener;
}

/** Sets where a held OK shows a tile (the app's panel) */
export function onPanel(show: (content: PanelContent) => void): void {
    showPanel = show;
}

/** Sets how a title's page is opened from the panel (what its tile leads to when OK does not play it) */
export function onOpenPage(open: (item: Item) => void): void {
    opener = open;
}

/** Opens item's page, as the panel's first button does on a tile */
export function openPage(item: Item): void {
    opener(item);
}

/** 0 pressed on item in row; false when 0 means nothing there */
export function removeKey(item: Item | null, row: Row): boolean {
    var list = row.list;
    if (!item || item.list || !list) {
        return false;
    }
    var key = list + ' ' + item.id;
    if (askedFor !== key || Date.now() > askedUntil) {
        askedFor = key;
        askedUntil = Date.now() + CONFIRM_MS;
        toast('Tryk 0 igen for at fjerne "' + item.title + '" fra ' + listTitle(list));
        return true;
    }
    askedFor = '';
    removeFrom(list, item);
    return true;
}

/** OK held on item (in row, when it is one of the screen's rows): its text
 * and what can be done with it; open: its first button, labelled openLabel
 * (Åbn, or Programsiden where OK on the tile plays it; none on its own page).
 * Not a programme (a channel, a link, "Se alle"): false, so it acts as OK */
export function holdKey(item: Item | null, row: Row | null, open?: (item: Item) => void, openLabel?: string): boolean {
    if (!listable(item) || !showPanel) {
        return false;
    }
    var it = item as Item;
    var buttons: Button[] = [];
    var list = row ? row.list : undefined;
    if (open) {
        buttons.push({ label: openLabel || (playsOnOk(it, list) ? 'Programsiden' : 'Åbn'), action: function () { open(it); } });
    }
    if (list !== 'bookmarks') {
        buttons.push({ label: 'Tilføj til Min liste', action: function () { listKey(it); } });
    }
    var seen = seenOf(it, list);
    // (a title of a minute or more: DR stores no shorter position)
    if (seen !== 'ended' && it.duration >= 60 && isLoggedIn()) {
        buttons.push({ label: 'Markér som set', action: function () { markSeen(it); } });
    }
    // (on "Se igen" its own button does it)
    if (seen && list !== 'watched' && isLoggedIn()) {
        buttons.push({ label: 'Markér som ikke set', action: function () { markUnseen(it); } });
    }
    if (list) {
        var from = list;
        buttons.push({ label: 'Fjern fra ' + listTitle(from), action: function () { removeFrom(from, it); } });
    }
    showPanel({
        // DR's subtitle is often the end of the title already
        meta: [it.title.indexOf(it.subtitle) < 0 ? it.subtitle : '', it.year ? String(it.year) : ''].filter(function (s) { return !!s; }).join('  ·  '),
        title: it.title,
        text: it.description || NO_TEXT,
        buttons: buttons
    });
    return true;
}

/** done: whether it is on the list after DR's answer */
function removeFrom(list: UserList, item: Item, done?: (on: boolean) => void): void {
    removeFromUserList(list, item).then(function () {
        if (done) {
            done(false);
        }
        toast('"' + item.title + '" er fjernet fra ' + listTitle(list), 'check');
        tell({ list: list, item: item, on: false, index: -1 });
    }, function () {
        if (done) {
            done(true);
        }
        toast('Kunne ikke fjerne den lige nu. Prøv igen.');
    });
}

/** What the app knows, without asking, of how far the user got in item (in list): 'ended' (watched to its end),
 * 'begun', or '' (not begun, or not known) */
function seenOf(item: Item, list: UserList | undefined): string {
    var w = keptWatched(item.id);
    if (list === 'watched' || item.progress === 1 || w && w.isFullyWatched) {
        return 'ended';
    }
    return list === 'continue' || item.progress || w && w.position ? 'begun' : '';
}

/** Forgotten by DR, how far it was watched and that it was (as "Fjern fra Se igen", DR's web app's X in its
 * history): out of "Se videre" and "Se igen" */
function markUnseen(item: Item): void {
    removeFromUserList('watched', item).then(function () {
        toast('"' + item.title + '" er markeret som ikke set', 'check');
        tell({ list: 'continue', item: item, on: false, index: -1 });
        tell({ list: 'watched', item: item, on: false, index: -1 });
    }, function () {
        toast('Kunne ikke markere den som ikke set lige nu. Prøv igen.');
    });
}

/** Stored with DR as watched to its end (its length as its position, as the player reports a title it ended):
 * out of "Se videre", first in "Se igen" */
function markSeen(item: Item): void {
    reportPosition(item, item.duration).then(function () {
        toast('"' + item.title + '" er markeret som set', 'check');
        tell({ list: 'continue', item: item, on: false, index: -1 });
        tell({ list: 'watched', item: item, on: true, index: 0 });
    }, function () {
        toast('Kunne ikke markere den som set lige nu. Prøv igen.');
    });
}

/** LIST pressed on item; false when it cannot go on "Min liste" */
export function listKey(item: Item | null): boolean {
    if (!listable(item)) {
        return false;
    }
    putOnList(item as Item);
    return true;
}

/** The Min liste button of a title's page (item: what goes on the list, by the name the page gives it; on: whether it
 * is there, as the button shows it): puts it on or takes it off; done: whether it is there after DR's answer */
export function listButton(item: Item, on: boolean, done: (on: boolean) => void): void {
    if (on) {
        removeFrom('bookmarks', item, done);
    } else {
        putOnList(item, done);
    }
}

/** Puts item (an episode, a season: its series) on "Min liste", saying so; done: whether it is there after DR's
 * answer */
function putOnList(wanted: Item, done?: (on: boolean) => void): void {
    if (!isLoggedIn()) {
        toast('Log ind for at bruge Min liste.');
        return;
    }
    addToList(wanted).then(function (added) {
        if (done) {
            done(true);
        }
        if (!added) {
            toast('Den er allerede på Min liste.');
            tell({ list: 'bookmarks', item: wanted, on: true, index: -1 });
            return;
        }
        findInList(listId(wanted)).then(null, function () {
            return null;
        }).then(function (found) {
            toast('"' + (found ? found.item.title : wanted.title) + '" er tilføjet til Min liste', 'check');
            // (where in DR's list, when its first page shows it: the rows of the list take it in there)
            tell(found ? { list: 'bookmarks', item: found.item, on: true, index: found.index } : { list: 'bookmarks', item: wanted, on: true, index: -1 });
        });
    }, function () {
        if (done) {
            done(false);
        }
        toast('Kunne ikke tilføje den lige nu. Prøv igen.');
    });
}

function tell(change: ListChange): void {
    if (changed) {
        changed(change);
    }
}
