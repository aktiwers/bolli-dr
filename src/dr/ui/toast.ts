// A short message in a dark rounded box at the top right (over the player too): it fades in,
// stays about three seconds and fades out; an icon before the text where one is named. A new message takes the
// place of the one showing, without a fade of its own. The look comes from the theme (#toast, bd-toast).

import { h, setText } from '../../core/dom.js';
import { icon } from './icons.js';

/** From a message's start until its fade-out begins (ms: the fade-in with it) */
var SHOWN_MS = 3500;
/** Each character of a long text adds this much */
var READ_MS = 60;

var mark: HTMLElement | null = null;
var label: HTMLElement;
/** The icon drawn in mark */
var drawn = '';
var timer = 0;

/** Shows text; iconName: an icon of ui/icons.ts before it (e.g. 'check' for something done) */
export function toast(text: string, iconName?: string): void {
    var el = document.getElementById('toast') as HTMLElement;
    if (!mark) {
        mark = el.appendChild(h('span', 'bd-toast-mark')) as HTMLElement;
        label = el.appendChild(h('span', 'bd-toast-text')) as HTMLElement;
    }
    if (iconName && iconName !== drawn) {
        mark.innerHTML = icon(iconName, 'bd-toast-icon');
        drawn = iconName;
    }
    mark.style.display = iconName ? '' : 'none';
    setText(label, text);
    // (hidden, it is not drawn at all: the class brings it in by its transition, no layout asked for)
    el.className = 'bd-toast--shown';
    clearTimeout(timer);
    // (a long text stays as long as it takes to read)
    timer = setTimeout(function () { el.className = ''; }, Math.max(SHOWN_MS, text.length * READ_MS)) as unknown as number;
}
