// Indstillinger (from the logo's list), tvOS style: settings as rows on the
// left with their current value (slid by whole rows when there are more than
// the screen holds); Right or OK opens a row's choices on the
// right, OK picks one (saved on the device and applied at once), Left or Back
// return to the rows. Settings: Live page (channel list or tv-guide), what OK on
// a title's tile does (plays it or opens its page), remote (Google TV or LG),
// colour keys (LG only), subtitles and accessibility (shared
// with the players' menus), picture quality, whether the focus animates, theme
// (reloads the app), which of
// DR's two systems the app asks (reloads it too), whether the app asks for newer
// versions of itself, and Om (with the newer version that is out).

import { h, setClass, setShown, setText, toggleClass, translate } from '../../core/dom.js';
import { KEY, setHoldOk } from '../../core/keys.js';
import { android, oldEngine } from '../../core/platform.js';
import { load, save } from '../../core/store.js';
import { View } from '../../core/view.js';
import { restartApp } from '../api/auth.js';
import { backendPick, fellBack, pickBackend } from '../api/backend.js';
import { okPlays, setOkPlays, setPanelKey } from '../api/catalog.js';
import { CheckMode, newerVersion, setVersionCheck, updateHint, versionCheck } from '../api/version-check.js';
import { Access, ACCESS_LABELS, playsUhd, Quality, Subtitles, SUBTITLE_LABELS, wishAccess, wishedAccess, wishedQuality, wishedSubtitles,
    wishQuality, wishSubtitles } from '../player/choices.js';
import { RemoteKind } from '../ui/keyhelp.js';
import { theme, themes } from '../ui/theme.js';

export type LivePage = 'list' | 'guide';

/** appinfo.json's version, written in by the build (tools/build_app.mjs) */
export var VERSION = '__BOLLI_VERSION__';

/** What the Live tab and key 5 show */
export function livePage(): LivePage {
    return load<LivePage>('livePage') === 'guide' ? 'guide' : 'list';
}

/** The remote the app is set up for: as chosen, else the device's own */
export function remoteKind(): RemoteKind {
    var chosen = load<string>('remote');
    return chosen === 'gtv' || chosen === 'lg' ? chosen : android() ? 'gtv' : 'lg';
}

/** Applies the remote settings: on Google TV's remote a held OK is a key of its own; the held-OK panel has a key
 * there or in blue with the colour keys on, and without one OK opens a title's page */
export function applyRemote(): void {
    setHoldOk(remoteKind() === 'gtv');
    setPanelKey(panelKeyed());
}

/** Whether the colour keys work as shortcuts */
export function colourKeys(): boolean {
    return load<boolean>('colourKeys') !== false;
}

/** Whether the focus animates: a tile's picture springs to its size, a button or a line eases to it. Without it
 * each takes its size at once, and the TV draws one frame for a step where it drew every frame of the way there */
export function animates(): boolean {
    return load<boolean>('animation') === true;
}

/** Applies the animation setting: under bd-still the theme's focus effects have no transition */
export function applyAnimation(): void {
    toggleClass(document.body, 'bd-still', !animates());
}

/** Whether the held-OK panel has a key: held OK on Google TV's remote, blue on LG's with the colour keys on */
function panelKeyed(): boolean {
    return remoteKind() === 'gtv' || colourKeys();
}

/** The rows as bolli.css draws them (56 px high, 8 apart), and how many the list shows at once */
var ROW_PITCH = 64;
var ROWS_IN_VIEW = 9;

interface Choice {
    value: string;
    label: string;
    /** A line under it, saying what it does */
    text?: string;
    /** An action instead of a value: OK runs it (Fjernbetjening's "Vis fjernbetjeningen") */
    open?: () => void;
}

interface Setting {
    label: string;
    choices: Choice[];
    get(): string;
    set(value: string): void;
    /** Instead of choices: text (Om) */
    info?: string[];
    /** The row shows only while this returns true */
    shown?: () => boolean;
}

/** A label map's choices, in its order */
function labelled(labels: { [value: string]: string }): Choice[] {
    return Object.keys(labels).map(function (v) { return { value: v, label: labels[v] }; });
}

export class SettingsView implements View {
    el: HTMLElement;
    private settings: Setting[];
    private rowEls: { el: HTMLElement; value: HTMLElement }[] = [];
    private pane: HTMLElement;
    private paneTitle: HTMLElement;
    private choiceBox: HTMLElement;
    private choiceEls: HTMLElement[] = [];
    private row = 0;
    /** The rows' box, and by how many rows it is slid up to keep the focused one in view */
    private rowBox: HTMLElement;
    private scrolled = 0;
    /** The choice in focus, -1 while the rows have the focus */
    private choice = -1;
    private hasFocus = true;

    /** onLivePage: the Live page setting changed (the app builds the other one);
     * showRemote: opens the key help panel */
    constructor(onLivePage: () => void, showRemote: () => void) {
        this.settings = [
            {
                label: 'Live-siden',
                choices: [
                    { value: 'list', label: 'Kanalliste', text: 'Kanalerne under hinanden; den valgte spiller i hjørnet med programmet og det næste.' },
                    { value: 'guide', label: 'Tv-guide', text: 'Alle kanalers programmer på én gang, efter tid. Mere at se, mindre billede.' }
                ],
                get: livePage,
                set: function (v) { save('livePage', v); onLivePage(); }
            },
            {
                label: 'OK på en titel',
                choices: [
                    { value: 'play', label: 'Afspil med det samme', text: 'Et afsnit, et program eller en film starter, hvor du kom til, som i Se videre. ' +
                        'Programsiden er i panelet: hold OK nede, eller tryk på den blå knap.' },
                    { value: 'page', label: 'Åbn programsiden', text: 'Siden med beskrivelsen, afsnittene og Afspil. Titlerne i Se videre starter dog med det samme.' }
                ],
                get: function () { return okPlays() ? 'play' : 'page'; },
                set: function (v) { setOkPlays(v === 'play'); },
                // (without a key to the panel, OK opens the page: the panel would be the only other way there)
                shown: panelKeyed
            },
            {
                label: 'Fjernbetjening',
                choices: [
                    { value: 'gtv', label: 'Google TV', text: 'Pilene, OK og Tilbage. Hold OK nede for mere: beskrivelse, Min liste og Se videre.' },
                    { value: 'lg', label: 'LG', text: 'Også talknapper, farveknapper, LIST, GUIDE og CH +/–, som på LG\'s fjernbetjening.' },
                    { value: '', label: 'Vis fjernbetjeningen', text: 'Knapperne og hvad de gør, der hvor du er.', open: showRemote }
                ],
                get: remoteKind,
                set: function (v) { save('remote', v); applyRemote(); }
            },
            {
                label: 'Farveknapper',
                shown: function () { return remoteKind() === 'lg'; },
                choices: [
                    { value: 'on', label: 'Til', text: 'Rød: Forside (starter appen forfra). Grøn: Mit indhold. Gul: Søg. Blå: Mere om programmet.' },
                    { value: 'off', label: 'Fra', text: 'Farveknapperne gør ingenting i appen, og OK på en titel åbner dens programside.' }
                ],
                get: function () { return colourKeys() ? 'on' : 'off'; },
                set: function (v) { save('colourKeys', v === 'on'); applyRemote(); }
            },
            {
                label: 'Undertekster',
                choices: labelled(SUBTITLE_LABELS),
                get: wishedSubtitles,
                set: function (v) { wishSubtitles(v as Subtitles); }
            },
            {
                label: 'Tilgængelighed',
                choices: labelled(ACCESS_LABELS),
                get: wishedAccess,
                set: function (v) { wishAccess(v as Access); }
            },
            {
                label: 'Kvalitet',
                choices: [
                    { value: 'auto', label: 'Automatisk', text: 'Det bedste DR har, op til ' + (playsUhd() ? '4K' : '1080p') +
                        '. Et trin lavere når nettet ikke kan følge med, og op igen når det kan.' }
                ].concat(playsUhd() ? [
                    { value: '2160', label: '2160p (4K)', text: '4K hvor DR har det, også når nettet er langsomt (billedet kan så holde pause).' }
                ] : [], [
                    { value: '1080', label: '1080p', text: 'Fuld HD, også når nettet er langsomt (billedet kan så holde pause).' },
                    { value: '720', label: '720p', text: 'HD. Mindre at hente, lidt mindre skarpt.' },
                    { value: '540', label: '540p', text: 'Til et svagt net.' }
                ]),
                get: wishedQuality,
                set: function (v) { wishQuality(v as Quality); }
            },
            {
                label: 'Animation',
                choices: [
                    { value: 'on', label: 'Til', text: 'Billedet på den titel, du står på, vokser med et lille spring, og knapper og linjer ' +
                        'glider til deres størrelse.' },
                    { value: 'off', label: 'Fra', text: 'Det, du står på, er stort med det samme. Tv\'et tegner mindre for hvert tryk på pilene, ' +
                        'så appen føles hurtigere, især på et ældre tv.' }
                ],
                get: function () { return animates() ? 'on' : 'off'; },
                set: function (v) { save('animation', v === 'on'); applyAnimation(); }
            },
            {
                label: 'Tema',
                choices: themes().map(function (t) { return { value: t.id, label: t.name }; }),
                get: function () { return theme().id; },
                // The app starts again, so it is built with the theme's sizes
                set: function (v) { save('theme', v); restartApp(); }
            },
            {
                label: 'DR\'s system',
                choices: [
                    { value: 'auto', label: 'Automatisk', text: fellBack() ?
                        'Lige nu det gamle, fordi det nye ikke svarede. Appen skifter selv tilbage, når det nye svarer igen.' :
                        'Det system, DR\'s egne apps bruger nu. Svarer det ikke, tager det gamle over, indtil det nye svarer igen.' },
                    { value: 'old', label: 'Det gamle', text: 'DR\'s system fra før, så længe det svarer. Det får ikke nye programmer længere.' }
                ],
                get: backendPick,
                set: function (v) {
                    if (pickBackend(v as 'auto' | 'old')) {
                        restartApp();
                    }
                },
                // webOS TV 1.x-2.x's old engine has no choice to make: the old system while it answers
                shown: function () { return !oldEngine(); }
            },
            {
                label: 'Nye versioner',
                choices: [
                    { value: 'notify', label: 'Giv besked', text: 'En gang om dagen spørger appen, om der er kommet en nyere version, og siger det ' +
                        'højst en gang om ugen. Den sender sin egen version (efter en opdatering også den forrige), ' +
                        (android() ? 'Android' : 'webOS') + '-versionen, hvor mange dage siden den sidst fik svar, og om beskeden er slået til. ' +
                        'Intet, der kan genkende dig eller dit tv.' },
                    { value: 'quiet', label: 'Ingen besked', text: 'Appen spørger stadig en gang om dagen og siger, at beskeden er slået fra. ' +
                        'En nyere version står kun under Om Bolli DR.' },
                    { value: 'off', label: 'Fra', text: 'Appen spørger ikke.' }
                ],
                get: versionCheck,
                set: function (v) { setVersionCheck(v as CheckMode); }
            },
            {
                label: 'Om Bolli DR',
                choices: [],
                get: function () { return VERSION; },
                set: function () { /* nothing to pick */ },
                info: (android() ? [
                    'En hurtig app til DR\'s live-kanaler og programmer, lavet til Google TV og Android TV.',
                    'Jævnest billede: sæt Google TV til 1080p 50 Hz (Indstillinger › Skærm og lyd › Opløsning). DR sender med 50 billeder i sekundet.'
                ] : [
                    'En hurtig app til DR\'s live-kanaler og programmer, til LG webOS, Google TV og Android TV.'
                ]).concat([
                    'Programmer, billeder, navne og logoer er DR\'s. Bolli DR er ikke en officiel DR-app; log ind med din egen DR-konto.',
                    android() ? 'Tak til Kodi-tilføjelsen for DR TV og yt-dlp for deres arbejde med DR\'s tjenester.' :
                        'Tak til Kodi-tilføjelsen for DR TV, yt-dlp, webOS Homebrew og Glasshouse for deres arbejde med DR\'s og LG\'s tjenester.'
                ])
            }
        ];

        this.el = h('div', 'bd-screen');
        this.el.appendChild(h('div', 'bd-screen-title bd-settings-title', 'Indstillinger'));
        var list = h('div', 'bd-settings-list');
        this.rowBox = list.appendChild(h('div', 'bd-settings-rows')) as HTMLElement;
        for (var i = 0; i < this.settings.length; i++) {
            var row = h('div', 'bd-settings-row');
            row.appendChild(h('span', 'bd-settings-label', this.settings[i].label));
            var value = row.appendChild(h('span', 'bd-settings-value')) as HTMLElement;
            this.rowBox.appendChild(row);
            this.rowEls.push({ el: row, value: value });
        }
        this.pane = h('div', 'bd-settings-pane');
        this.paneTitle = this.pane.appendChild(h('div', 'bd-settings-pane-title')) as HTMLElement;
        this.choiceBox = this.pane.appendChild(h('div', 'bd-settings-choices')) as HTMLElement;
        this.el.appendChild(list);
        this.el.appendChild(this.pane);
    }

    show(): void {
        setShown(this.el, true);
        // Refresh values and pane (the players' menus may have changed the choices meanwhile)
        this.fillValues();
        this.fillPane();
        this.mark();
    }

    hide(): void {
        setShown(this.el, false);
    }

    setFocused(focused: boolean): void {
        this.hasFocus = focused;
        this.mark();
    }

    onKey(code: number): boolean {
        var setting = this.settings[this.row];
        if (this.choice < 0) {
            switch (code) {
                case KEY.UP:
                case KEY.DOWN:
                    var next = this.row;
                    do {
                        next += code === KEY.UP ? -1 : 1;
                    } while (next >= 0 && next < this.settings.length && !this.isShown(next));
                    if (next >= 0 && next < this.settings.length) {
                        this.row = next;
                        this.fillPane();
                        this.mark();
                    }
                    return true;
                case KEY.RIGHT:
                case KEY.OK:
                    if (setting.choices.length) {
                        this.choice = Math.max(0, this.indexOf(setting, setting.get()));
                        this.mark();
                    }
                    return true;
            }
            return false;
        }
        switch (code) {
            case KEY.UP:
            case KEY.DOWN:
                this.choice = Math.max(0, Math.min(setting.choices.length - 1, this.choice + (code === KEY.UP ? -1 : 1)));
                this.mark();
                return true;
            case KEY.OK:
                var picked = setting.choices[this.choice];
                if (picked.open) {
                    picked.open();
                    return true;
                }
                // The one ticked already: back to the rows, nothing done again (Tema would start the app anew)
                if (picked.value === setting.get()) {
                    this.choice = -1;
                    this.mark();
                    return true;
                }
                setting.set(picked.value);
                this.fillValues();
                this.fillPane();
                this.mark();
                return true;
            case KEY.LEFT:
            case KEY.BACK:
                this.choice = -1;
                this.mark();
                return true;
        }
        return false;
    }

    private isShown(row: number): boolean {
        var shown = this.settings[row].shown;
        return !shown || shown();
    }

    private indexOf(setting: Setting, value: string): number {
        for (var i = 0; i < setting.choices.length; i++) {
            if (setting.choices[i].value === value) {
                return i;
            }
        }
        return -1;
    }

    /** Writes each row's current value next to its label, and shows or hides rows */
    private fillValues(): void {
        for (var i = 0; i < this.settings.length; i++) {
            var s = this.settings[i];
            this.rowEls[i].el.style.display = this.isShown(i) ? '' : 'none';
            var at = this.indexOf(s, s.get());
            setText(this.rowEls[i].value, at >= 0 ? s.choices[at].label : s.get());
        }
    }

    /** The focused row's choices (or text), with the current one ticked */
    private fillPane(): void {
        var s = this.settings[this.row];
        setText(this.paneTitle, s.label);
        this.choiceBox.innerHTML = '';
        this.choiceEls = [];
        if (s.info) {
            this.choiceBox.appendChild(h('div', 'bd-settings-info-title', 'Bolli DR ' + VERSION));
            // (known some time after the start: asked each time Om is drawn)
            var newer = newerVersion(VERSION);
            if (newer) {
                this.choiceBox.appendChild(h('div', 'bd-settings-info', 'Version ' + newer + ' er ude. ' + updateHint()));
            }
            for (var k = 0; k < s.info.length; k++) {
                this.choiceBox.appendChild(h('div', 'bd-settings-info', s.info[k]));
            }
            return;
        }
        var current = s.get();
        for (var i = 0; i < s.choices.length; i++) {
            var c = s.choices[i];
            var el = h('div', 'bd-settings-choice');
            // An action (no value) gets an arrow, not a choice's circle
            el.appendChild(c.open ? h('span', 'bd-settings-check bd-settings-check--open', '›') :
                h('span', 'bd-settings-check' + (c.value === current ? ' bd-settings-check--on' : ''), c.value === current ? '✓' : ''));
            el.appendChild(h('span', 'bd-settings-choice-label', c.label));
            if (c.text) {
                el.appendChild(h('div', 'bd-settings-choice-text', c.text));
            }
            this.choiceBox.appendChild(el);
            this.choiceEls.push(el);
        }
    }

    /** Marks the focused row (while the rows have the focus), else the focused choice */
    private mark(): void {
        var at = 0;
        var count = 0;
        for (var i = 0; i < this.rowEls.length; i++) {
            var state = i !== this.row ? '' : this.hasFocus && this.choice < 0 ? ' bd-settings-row--focused' : ' bd-settings-row--open';
            setClass(this.rowEls[i].el, 'bd-settings-row' + state);
            if (this.rowEls[i].el.style.display !== 'none') {
                at += i < this.row ? 1 : 0;
                count++;
            }
        }
        for (var k = 0; k < this.choiceEls.length; k++) {
            setClass(this.choiceEls[k], 'bd-settings-choice' + (this.hasFocus && k === this.choice ? ' bd-settings-choice--focused' : ''));
        }
        // More rows than the screen holds: slid by whole rows, the focused one in view with the one below it
        var by = Math.max(0, Math.min(at + 2 - ROWS_IN_VIEW, count - ROWS_IN_VIEW));
        if (by !== this.scrolled) {
            this.scrolled = by;
            translate(this.rowBox, 0, -by * ROW_PITCH);
        }
    }
}
