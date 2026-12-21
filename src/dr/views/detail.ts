// Detail page for a programme, film, episode or season. A season shows its
// series title, season tabs and its episodes as a row; an episode shows its
// own title and its season the same way, the row starting at it. The page's
// own rows follow below. Up/Down move between zones (buttons, seasons, each
// row), Left/Right within one; LIST adds the focused tile (above the rows:
// the programme) to "Min liste", as the button beside Afspil does, which also
// shows whether it is there and takes it off. Resting focus fetches ahead: on Afspil or an
// episode, the start (streams, playlists, key) so OK starts at once; on a
// row tile, the page it opens; on the season tabs, the neighbouring seasons.
// With a login the page knows where the user is: Afspil plays the episode of a
// series that DR's own apps would (the first one of a series not begun, though
// the page comes with the newest season; the one in progress; the one after
// the last watched), and the episodes show how far each was watched; asked
// once the page is drawn and again after a player.

import { isLoggedIn } from '../api/auth.js';
import { focusLeft, formatDuration, getOffer, getPage, Item, keptOffer, keptOnList, listable, listId, makeItem, markWatched, Offer, onList, Page, pageKept, prefetchNone, prefetchSoon, Row,
    Season, seasonOf, staticRow } from '../api/catalog.js';
import { h, setClass, setShown, setSrc, setText, translate } from '../../core/dom.js';
import { KEY } from '../../core/keys.js';
import { View } from '../../core/view.js';
import { holdKey, ListChange, listButton, listKey, openPage } from '../ui/actions.js';
import { icon } from '../ui/icons.js';
import { ButtonRow } from '../../ui/buttons.js';
import { RowView } from '../ui/row.js';
import { rowPitch } from '../ui/theme.js';
import { bannerImage } from '../ui/tile.js';
import { LoadStatus } from '../../ui/status.js';

/** A season is fetched once focus rests on its tab */
var SEASON_MS = 300;
/** A start is got ready once the focus rests this long on Afspil or an episode */
var PREPARE_MS = 500;
/** OK on Afspil while DR's offer for the series is on its way waits for it this long at most */
var OFFER_MS = 1000;

/** Up/Down moves between these, top to bottom */
type Zone = 'buttons' | 'seasons' | RowView;

export class DetailView implements View {
    el: HTMLElement;
    private backdrop: HTMLImageElement;
    private title: HTMLElement;
    /** The line under the title, and DR's age rating after it */
    private meta: HTMLElement;
    private rating: HTMLElement;
    private text: HTMLElement;
    private buttons: ButtonRow;
    private seasonsEl: HTMLElement;
    private episodesBox: HTMLElement;
    private status = new LoadStatus();
    private page: Page | null = null;
    private seasonTabs: HTMLElement[] = [];
    private seasonIndex = 0;
    private episodes: RowView | null = null;
    /** The episodes shown (the row holds the same items once it is built) */
    private episodeItems: Item[] = [];
    /** The page's own rows, under the episodes */
    private rows: RowView[] = [];
    /** The rows (episodes, then the page's rows) one under the other */
    private rowsBox: HTMLElement;
    /** Everything except the backdrop; moves up when a lower row has focus */
    private body: HTMLElement;
    private focus: Zone = 'buttons';
    private seasonTimer = 0;
    private neighbourTimer = 0;
    /** The play button and its text once logged in */
    private playButton: HTMLElement | null = null;
    /** The Min liste button, what it puts on the list (a season's or an episode's page: the series, by its name), and
     * whether it shows that on the list (null: not drawn yet) */
    private listEl: HTMLElement | null = null;
    private listItem: Item | null = null;
    private listed: boolean | null = null;
    /** The page whose episodes show (its season goes with an episode to the player) */
    private episodesFrom: Page | null = null;
    /** What Afspil plays, and the timer that gets a start ready */
    private playTarget: Item | null = null;
    private prepareTimer = 0;
    /** The focus has rested on Afspil while DR's offer was on its way: its start is got ready once that is known */
    private prepareDue = false;
    private playLabel = '';
    /** DR's offer for the series, when Afspil plays it */
    private offer: Offer | null = null;
    /** DR's offers on their way, and the timer of an OK on Afspil that waits for one */
    private offering = 0;
    private waitTimer = 0;
    /** The episodes are still to begin at what Afspil plays */
    private rowDue = false;
    /** On screen. Where the user is is still to be asked (not yet, or it changed while the page was hidden: a
     * player closed): asked when the page shows */
    private shown = false;
    private due = true;
    /** Destroyed (Back): late replies are ignored */
    private dead = false;

    /** path: the page in DR's catalogue (also how the app knows it is open); play: plays an episode or the title
     * (from: the page whose episodes show); prepare: get a start ready (called when the focus rests on what it plays) */
    constructor(readonly path: string, private play: (item: Item, from?: Page | null) => void, private open: (item: Item) => void,
        private prepare?: (item: Item) => void) {
        this.el = h('div', 'bd-detail');
        this.backdrop = h('img', 'bd-detail-backdrop bd-fade') as HTMLImageElement;
        var shade = h('div', 'bd-detail-shade');
        var info = h('div', 'bd-detail-info');
        this.title = h('div', 'bd-detail-title');
        this.meta = h('span');
        this.rating = h('span', 'bd-detail-rating');
        var line = h('div', 'bd-detail-meta');
        line.appendChild(this.meta);
        line.appendChild(this.rating);
        this.text = h('div', 'bd-detail-text');
        this.buttons = new ButtonRow('bd-detail-buttons');
        this.seasonsEl = h('div', 'bd-detail-seasons');
        this.rowsBox = h('div', 'bd-detail-rows');
        this.episodesBox = h('div');
        this.rowsBox.appendChild(this.episodesBox);
        info.appendChild(this.title);
        info.appendChild(line);
        info.appendChild(this.text);
        info.appendChild(this.buttons.el);
        this.body = h('div', 'bd-detail-body');
        this.body.appendChild(info);
        this.body.appendChild(this.seasonsEl);
        this.body.appendChild(this.rowsBox);
        this.el.appendChild(this.backdrop);
        this.el.appendChild(shade);
        this.el.appendChild(this.body);
        this.el.appendChild(this.status.el);
        this.load(path);
    }

    private load(path: string): void {
        var self = this;
        getPage(path).then(function (page) {
            if (!self.dead) {
                self.render(page);
            }
        }, function () {
            if (!self.dead) {
                self.status.fail('Kunne ikke hente programmet.', function () { self.load(path); });
            }
        });
    }

    show(): void {
        setShown(this.el, true);
        this.shown = true;
        this.labelPlay();
        if (this.due) {
            this.refreshPersonal();
        }
        this.startAtTarget();
    }

    hide(): void {
        clearTimeout(this.prepareTimer);
        this.prepareDue = false;
        this.dropWait();
        setShown(this.el, false);
        this.shown = false;
    }

    /** What was watched changed on a screen ("Markér som set", "Fjern fra Se igen"): the bars and Afspil anew;
     * "Min liste" (LIST, the panel, a tile's 0): the button, when it is this title */
    listChanged(change: ListChange): void {
        if (change.list === 'watched') {
            this.refreshPersonal();
        } else if (change.list === 'bookmarks' && this.listItem && listId(change.item) === listId(this.listItem)) {
            this.markListed(change.on);
        }
    }

    destroy(): void {
        this.dead = true;
        clearTimeout(this.seasonTimer);
        clearTimeout(this.neighbourTimer);
        clearTimeout(this.prepareTimer);
        this.dropWait();
        this.status.stop();
    }

    retry(): boolean {
        return this.status.retry();
    }

    onKey(code: number): boolean {
        // Restarted before the key is handled (a key that opens another screen clears it in hide()); OK starts or opens
        if (code === KEY.OK) {
            clearTimeout(this.prepareTimer);
        } else {
            this.prepareSoon();
            this.dropWait();
        }
        var handled = this.keyIn(code);
        this.fetchAhead();
        return handled;
    }

    /** What the focus rests on fetched ahead: a row's tile's page; the seasons next to the chosen one. A start got
     * ready for what the focus was on is dropped (for a row's tile by prefetchSoon; not while Afspil awaits DR's
     * offer: what it plays is not known yet) */
    private fetchAhead(): void {
        var zone = this.focus;
        clearTimeout(this.neighbourTimer);
        if (zone !== 'buttons' && zone !== 'seasons' && zone !== this.episodes) {
            prefetchSoon(zone.focused);
            return;
        }
        prefetchNone();
        if (!(zone === 'buttons' && this.offering > 0 && this.onPlay())) {
            focusLeft(this.okItem());
        }
        if (zone === 'seasons') {
            var seasons = this.page ? this.page.seasons : [];
            var at = this.seasonIndex;
            this.neighbourTimer = setTimeout(function () {
                [at - 1, at + 1].forEach(function (i) {
                    if (seasons[i]) {
                        getPage(seasons[i].path).then(null, function () { return undefined; });
                    }
                });
            }, SEASON_MS) as unknown as number;
        }
    }

    /** The title OK plays from the focus (null: none there, or a row's tile, which prefetchSoon sees to) */
    private okItem(): Item | null {
        var zone = this.focus;
        return zone === 'buttons' ? (this.onPlay() ? this.playTarget : null) : zone === this.episodes ? zone.focused : null;
    }

    private keyIn(code: number): boolean {
        var zone = this.focus;
        switch (code) {
            case KEY.UP:
                return this.moveZone(-1);
            case KEY.DOWN:
                return this.moveZone(1);
            case KEY.LEFT:
            case KEY.RIGHT:
                var d = code === KEY.LEFT ? -1 : 1;
                if (zone === 'buttons') {
                    this.buttons.move(d);
                } else if (zone === 'seasons') {
                    this.selectSeason(this.seasonIndex + d, '', true);
                } else {
                    zone.move(d);
                }
                return true;
            case KEY.OK:
                if (zone === 'buttons') {
                    this.buttons.press();
                } else if (zone !== 'seasons' && zone.focused) {
                    // An episode plays; anything else opens its own page
                    if (zone === this.episodes) {
                        this.play(zone.focused, this.episodesFrom);
                    } else {
                        this.open(zone.focused);
                    }
                }
                return true;
            case KEY.LIST:
                if (zone !== 'buttons' && zone !== 'seasons') {
                    return listKey(zone.focused);
                }
                // The programme: as its button (which turns with it), or "already there"
                if (this.listEl && !this.listed) {
                    this.pressList();
                    return true;
                }
                return listKey(this.listItem);
            case KEY.BLUE:
            case KEY.HOLD:
                // A tile: its panel (an episode plays, as OK does); the buttons
                // and seasons: the programme's own (no Åbn: it is open)
                var self = this;
                return zone !== 'buttons' && zone !== 'seasons' ? (zone === this.episodes ? holdKey(zone.focused, null, function (it: Item) {
                    self.play(it, self.episodesFrom);
                }, 'Afspil') : holdKey(zone.focused, null, openPage)) : holdKey(this.page ? this.page.item : null, null);
        }
        return false;
    }

    private render(page: Page): void {
        this.page = page;
        var item = page.item;
        this.status.done(item ? '' : 'Programmet findes ikke længere.');
        if (!item) {
            return;
        }
        var isSeason = item.type === 'season' || item.type === 'show';
        setSrc(this.backdrop, bannerImage(item));
        setText(this.title, isSeason && page.showTitle ? page.showTitle : item.title);
        this.showMeta(page, item, isSeason);
        setText(this.text, item.description);
        this.body.className = 'bd-detail-body bd-detail-body--in';

        if (page.seasons.length > 1) {
            this.buildSeasons(page.seasons, page.seasonId);
        }
        // DR's offer kept (asked while the focus rested on the series' tile): the page opens on the offered
        // episode, in its season, without the one DR's page comes with drawn first, and Afspil names it at once
        var offer = page.offerId && isLoggedIn() ? keptOffer(page.offerId) : null;
        var at = offer ? offer.item.id : item.id;
        var season = this.elsewhere(offer);
        if (season >= 0) {
            this.selectSeason(season, at);
        } else if (page.episodes.length) {
            this.setEpisodes(page, at);
        }
        var first = isSeason ? page.episodes[0] : item;
        var self = this;
        if (first) {
            // (the episodes begin at the offered one already)
            this.playTarget = offer ? offer.item : first;
            this.playButton = this.buttons.add('', function () {
                self.pressPlay();
            });
            if (offer) {
                this.takeOffer(offer);
            } else {
                this.nameTarget();
            }
        }
        if (listable(item)) {
            this.listItem = page.showId ? makeItem({ id: page.showId, type: 'show', title: page.showTitle || item.title }) : item;
            this.listEl = this.buttons.add('', function () {
                self.pressList();
            });
            // (as the app last had DR's list; DR's answer below)
            this.markListed(isLoggedIn() && !!keptOnList(this.listItem));
        }
        for (var i = 0; i < page.rows.length; i++) {
            this.addPageRow(page.rows[i]);
        }
        this.mark();
        this.prepareSoon();
        this.refreshPersonal();
        if (this.listItem) {
            // One request, kept a minute, after those that name what Afspil plays
            onList(this.listItem).then(function (on) {
                if (!self.dead) {
                    self.markListed(on);
                }
            }, function () { return undefined; });
        }
    }

    /** With a login, where the user is: DR's offer for a series (one request) and the positions (as "Se videre"
     * has them) for the episodes' bars. Asked when the page is drawn, and again once a player
     * has closed and DR has its position; a hidden page asks when it shows. */
    refreshPersonal(): void {
        var page = this.page;
        if (!this.shown) {
            this.due = true;
            return;
        }
        if (!page || !this.playButton || !isLoggedIn()) {
            return;
        }
        this.due = false;
        var self = this;
        if (page.offerId) {
            var settle = function (offer: Offer | null) {
                self.offering--;
                if (self.dead) {
                    return;
                }
                var due = self.prepareDue;
                if (offer) {
                    self.takeOffer(offer);
                } else if (self.offer) {
                    self.dropOffer();
                }
                // (an OK that waits plays once no offer is on its way any more)
                if (self.waitTimer && !self.offering) {
                    self.playNow();
                } else if (due && !self.offering && self.shown) {
                    // (the focus has rested on Afspil already: its start now)
                    clearTimeout(self.prepareTimer);
                    self.prepareFocused();
                }
            };
            this.offering++;
            getOffer(page.offerId).then(settle, function () { settle(null); });
        }
        this.markEpisodes();
    }

    /** Afspil plays the episode DR offers */
    private takeOffer(offer: Offer): void {
        var changed = !this.playTarget || this.playTarget.id !== offer.item.id;
        this.playTarget = offer.item;
        this.offer = offer;
        this.nameTarget();
        if (changed) {
            this.rowDue = true;
            if (this.shown) {
                // (a start got ready for the season's first episode meanwhile is not the one OK plays now)
                this.prepareSoon();
                this.startAtTarget();
            }
        }
    }

    /** DR offers nothing now: Afspil plays as on a series it never offered for */
    private dropOffer(): void {
        this.offer = null;
        this.amongShown();
        this.nameTarget();
    }

    /** Without DR's offer Afspil names no other season: what it plays stays while it is among the episodes shown,
     * else it plays the first of them */
    private amongShown(): void {
        var shown = this.episodeItems;
        var target = this.playTarget;
        var stays = false;
        for (var i = 0; target && i < shown.length && !stays; i++) {
            stays = shown[i].id === target.id;
        }
        if (!stays && shown.length) {
            this.playTarget = shown[0];
            this.rowDue = true;
            if (this.shown) {
                this.prepareSoon();
                this.startAtTarget();
            }
        }
    }

    /** The episodes begin at what Afspil plays, as an episode's own page has them; one of another season: the page
     * goes to that season. Not under a focus that is among them or the seasons. For a page on screen: a hidden
     * one's tiles have no places to measure. */
    private startAtTarget(): void {
        var row = this.episodes;
        var target = this.playTarget;
        if (!this.rowDue || !row || !target || row === this.focus || this.focus === 'seasons') {
            return;
        }
        this.rowDue = false;
        var season = this.elsewhere(this.offer);
        if (season >= 0) {
            this.selectSeason(season, target.id);
        } else {
            row.moveTo(target.id);
        }
    }

    /** Where the offered episode's season is among the page's when it is not the one shown (-1: none offered, the
     * one shown, or not one of the page's) */
    private elsewhere(offer: Offer | null | undefined): number {
        var season = offer && this.page ? seasonOf(this.page, offer.seasonId) : -1;
        return season === this.seasonIndex ? -1 : season;
    }

    /** Afspil's text for what it plays: "Afspil" on a page of one title, "Afspil afsnit 4" on a series', with the
     * season when that is not the one shown ("Afspil sæson 1, afsnit 1"). A title in progress is named the same: it
     * plays on from where it was */
    private nameTarget(): void {
        var target = this.playTarget;
        var season = this.elsewhere(this.offer);
        var other = season >= 0 ? (this.page as Page).seasons[season].number : 0;
        this.playLabel = !target || target === (this.page && this.page.item) ? 'Afspil' :
            'Afspil' + (other ? ' sæson ' + other + ',' : '') + ' afsnit ' + (target.episodeNumber || 1);
        this.labelPlay();
    }

    /** OK on Afspil. While DR's offer for the series is on its way it plays once that is known (the season's
     * first episode is not where a series is begun or gone on with), OFFER_MS later at most. */
    private pressPlay(): void {
        var self = this;
        if (!this.offering) {
            this.play(this.playTarget as Item, this.episodesFrom);
        } else if (!this.waitTimer) {
            this.waitTimer = setTimeout(function () {
                self.playNow();
            }, OFFER_MS) as unknown as number;
        }
    }

    private playNow(): void {
        this.dropWait();
        this.play(this.playTarget as Item, this.episodesFrom);
    }

    /** An OK that waits for DR's offer is given up (another key, the page left) */
    private dropWait(): void {
        clearTimeout(this.waitTimer);
        this.waitTimer = 0;
    }

    /** The episodes' bars from the user's positions */
    private markEpisodes(): void {
        var row = this.episodes;
        var self = this;
        markWatched(this.episodeItems).then(function () {
            // (tiles built after this draw their bars themselves)
            if (!self.dead && row && row === self.episodes) {
                row.showProgress();
            }
        }, function () { return undefined; });
    }

    /** The Min liste button: a plus and "Min liste", or a check and "På Min liste" */
    private markListed(on: boolean): void {
        if (this.listEl && on !== this.listed) {
            this.listEl.innerHTML = icon(on ? 'check' : 'plus', 'bd-button-icon') + (on ? 'På Min liste' : 'Min liste');
        }
        this.listed = on;
    }

    /** OK on Min liste: on or off at once, turned back when DR could not */
    private pressList(): void {
        var item = this.listItem;
        if (!item) {
            return;
        }
        var self = this;
        var was = !!this.listed;
        if (isLoggedIn()) {
            this.markListed(!was);
        }
        listButton(item, was, function (on) {
            if (!self.dead) {
                self.markListed(on);
            }
        });
    }

    /** Once the focus rests PREPARE_MS on Afspil or an episode, gets that start ready */
    private prepareSoon(): void {
        clearTimeout(this.prepareTimer);
        this.prepareDue = false;
        if (!this.prepare) {
            return;
        }
        var self = this;
        this.prepareTimer = setTimeout(function () {
            self.prepareFocused();
        }, PREPARE_MS) as unknown as number;
    }

    /** Gets the start ready that OK plays from the focus; Afspil's once DR's offer is known (the season's first
     * episode is not where a series is begun or gone on with) */
    private prepareFocused(): void {
        var zone = this.focus;
        this.prepareDue = zone === 'buttons' && this.offering > 0;
        var item = this.prepareDue || this.dead ? null : this.okItem();
        if (item) {
            this.prepare!(item);
        }
    }

    /** Afspil with the focus (the button row marks it so) */
    private onPlay(): boolean {
        return !!this.playButton && this.playButton.className.indexOf('bd-button--focused') >= 0;
    }

    /** One of the page's rows; it shows up once it turns out to have items */
    private addPageRow(data: Row): void {
        var row = this.addRow(data);
        row.el.style.display = 'none';
        this.rowsBox.appendChild(row.el);
        this.rows.push(row);
        var self = this;
        row.load(function () {
            if (!self.dead && row.count) {
                row.el.style.display = '';
                row.showImages();
            }
        });
    }

    private showMeta(page: Page, item: Item, isSeason: boolean): void {
        setText(this.meta, this.metaLine(page, item, isSeason));
        setText(this.rating, item.rating);
    }

    private metaLine(page: Page, item: Item, isSeason: boolean): string {
        var parts: string[] = [];
        if (isSeason) {
            parts.push('Sæson ' + (item.seasonNumber || 1));
            if (page.seasons.length > 1) {
                parts.push(page.seasons.length + ' sæsoner');
            }
            parts.push(page.episodes.length + ' afsnit');
        } else {
            // (DR's text may end with the length in its short form, "Film | 1T 28M": said once here, in words)
            var subtitle = item.duration ? item.subtitle.replace(/\s*\|\s*(\d+T(\s*\d+M)?|\d+M)$/, '') : item.subtitle;
            if (subtitle) {
                parts.push(subtitle);
            }
            if (item.duration) {
                parts.push(formatDuration(item.duration));
            }
        }
        if (item.year) {
            parts.push(String(item.year));
        }
        return parts.join('  ·  ');
    }

    /** Playing needs a login; until then the button says so (and opens it) */
    private labelPlay(): void {
        if (this.playButton) {
            setText(this.playButton, isLoggedIn() ? this.playLabel : 'Log ind for at afspille');
        }
    }

    private buildSeasons(seasons: Season[], currentId: string): void {
        for (var i = 0; i < seasons.length; i++) {
            var tab = h('div', 'bd-season', 'Sæson ' + seasons[i].number);
            this.seasonsEl.appendChild(tab);
            this.seasonTabs.push(tab);
            if (seasons[i].id === currentId) {
                this.seasonIndex = i;
            }
        }
        this.markSeasons();
    }

    private markSeasons(): void {
        var inZone = this.focus === 'seasons';
        for (var i = 0; i < this.seasonTabs.length; i++) {
            var cls = 'bd-season';
            if (i === this.seasonIndex) {
                cls += inZone ? ' bd-season--focused' : ' bd-season--selected';
            }
            setClass(this.seasonTabs[i], cls);
        }
    }

    /** Chooses the season at index and shows it, its row beginning at the episode at ('' = the first). rest: chosen
     * by a key, shown once the focus rests, so running over the tabs fetches only the last one (a kept one at once) */
    private selectSeason(index: number, at: string, rest?: boolean): void {
        if (!this.page || index < 0 || index >= this.page.seasons.length || index === this.seasonIndex) {
            return;
        }
        this.seasonIndex = index;
        this.markSeasons();
        clearTimeout(this.seasonTimer);
        var self = this;
        var path = this.page.seasons[index].path;
        var show = function () {
            getPage(path).then(function (page) {
                if (!self.dead && self.seasonIndex === index) {
                    // (the season shown: its episodes, and Afspil names the offered episode's season when it is another)
                    if (page.item) {
                        self.showMeta(page, page.item, true);
                    }
                    self.showEpisodes(page, at);
                }
            }, function () {
                // Not had: the episodes shown stay; a page that opened on it, with none shown yet, shows its own
                var own = self.page;
                if (!self.dead && self.seasonIndex === index && !self.episodes && own && own.episodes.length) {
                    self.seasonIndex = Math.max(0, seasonOf(own, own.seasonId));
                    self.markSeasons();
                    self.showEpisodes(own, '');
                }
            });
        };
        if (rest) {
            this.seasonTimer = setTimeout(show, pageKept(path) ? 0 : SEASON_MS) as unknown as number;
        } else {
            show();
        }
    }

    /** A season chosen (from: its page): its episodes, Afspil named for what it plays now (without an offer, one of
     * them), and their bars */
    private showEpisodes(from: Page, at: string): void {
        this.setEpisodes(from, at);
        if (!this.offer) {
            this.amongShown();
        }
        this.nameTarget();
        this.markEpisodes();
    }

    /** The episodes of from (a season's page, or an episode's: its season); at: the episode the row starts at ('' =
     * the first) */
    private setEpisodes(from: Page, at: string): void {
        var episodes = from.episodes;
        var hadFocus = !!this.episodes && this.focus === this.episodes;
        this.episodesBox.innerHTML = '';
        this.episodesFrom = from;
        this.episodeItems = episodes;
        this.episodes = this.addRow(staticRow('episodes', 'Afsnit', episodes));
        this.episodesBox.appendChild(this.episodes.el);
        if (hadFocus) {
            this.focus = this.episodes;
        }
        var self = this;
        this.episodes.load(function () {
            if (self.episodes) {
                self.episodes.moveTo(at);
                self.episodes.setActive(self.focus === self.episodes);
                // On screen even without focus
                self.episodes.showImages();
            }
        });
    }

    private addRow(data: Row): RowView {
        var row = new RowView(data);
        row.el.style.height = rowPitch(data.kind) + 'px';
        return row;
    }

    /** The rows that are shown, top to bottom */
    private shownRows(): RowView[] {
        var out: RowView[] = this.episodes ? [this.episodes] : [];
        for (var i = 0; i < this.rows.length; i++) {
            if (this.rows[i].count) {
                out.push(this.rows[i]);
            }
        }
        return out;
    }

    private zones(): Zone[] {
        var out: Zone[] = ['buttons'];
        if (this.seasonTabs.length) {
            out.push('seasons');
        }
        return out.concat(this.shownRows());
    }

    private moveZone(delta: number): boolean {
        var zones = this.zones();
        var next = Math.max(0, zones.indexOf(this.focus)) + delta;
        if (next < 0 || next >= zones.length) {
            return delta > 0;
        }
        this.focus = zones[next];
        this.mark();
        return true;
    }

    private mark(): void {
        this.buttons.setActive(this.focus === 'buttons');
        this.markSeasons();
        var rows = this.shownRows();
        var lift = 0;
        var past = false;
        for (var i = 0; i < rows.length; i++) {
            rows[i].setActive(rows[i] === this.focus);
            if (rows[i] === this.focus) {
                past = true;
            } else if (!past && typeof this.focus !== 'string') {
                // Rows above the focused one scroll away, so it stays in view
                lift += rowPitch(rows[i].data.kind);
            }
        }
        translate(this.body, 0, -lift);
    }
}
