// On-demand player for programmes and episodes. DR's HLS (including AES-128
// encrypted segments) plays through Media Source (vod-engine.ts) at the quality
// chosen in Indstillinger; otherwise DR's progressive MP4, or for a programme
// still on air ("Se fra start") the channel's live archive, plays in the TV's
// own player. Keys: OK pause/play, Left/Right seek, Up info bar (again: on an
// episode the season's episodes above it, OK plays one; else the menu), Down
// menu, Back stop. It resumes where the user stopped, reports the position
// to DR ("Se videre"), draws DR's WebVTT subtitles itself, offers to skip an
// intro or recap (OK while its button shows), and counts down to the next
// episode once the end credits begin (prepared meanwhile), else at the end
// (preloaded paused), or shows one of DR's suggestions.

import { EpisodeSeason, getNext, getPage, getRelated, hasItem, Item, markWatched, Page, pageKept, seasonIn, staticRow } from '../api/catalog.js';
import { imageUrl } from '../api/dr.js';
import { refusal } from '../api/geo.js';
import { getPlayback, Mark, mp4For, Playback, refusedFor, reportPosition, Version, watchedPosition } from '../api/playback.js';
import { h, px, setSrc, setText, toggleClass } from '../../core/dom.js';
import { HttpError } from '../../core/http.js';
import { KEY, KeyHandler } from '../../core/keys.js';
import { onNetwork } from '../../core/network.js';
import { noteStall } from '../../core/perf.js';
import { clock } from '../../core/time.js';
import { RowView } from '../ui/row.js';
import { rowPitch } from '../ui/theme.js';
import { Access, accessFor, accessGroup, qualityHeight, subtitleGroup, Subtitles, subtitlesFor, wishAccess,
    wishedAccess, wishedQuality, wishedSubtitles, wishSubtitles } from './choices.js';
import { play } from './play.js';
import { PlayerMenu } from '../../player/menu.js';
import { PlayerOsd } from './osd.js';
import { loadVtt, SubtitleTrack, SubtitleView } from '../../player/subtitles.js';
import { bestStream } from '../../player/hls.js';
import { placeVideo, releaseVideo, watchStill } from '../../player/video.js';
import { dropAhead, prefetchStart, REFUSED, VodEngine } from './vod-engine.js';

var STEP_S = 10;
/** Left/Right presses this close together add up (each step still seeks at once) */
var SEEK_MS = 600;
/** Resume only from this position on, and not within the last minute */
var RESUME_MIN_S = 30;
var END_MARGIN_S = 60;
/** The share of a title at its end where a stop counts as watched to the end (as DR's web player) */
var END_SHARE = 0.05;
var NEXT_COUNTDOWN_S = 10;
/** An intro's or recap's skip button shows this long from where the picture entered it, and all the while the bar
 * shows (as DR's own player) */
var SKIP_S = 10;
/** After Back the title stays loaded and paused this long, so playing it again continues at once (a Back by
 * mistake is put right within seconds; all the while the TV holds the page about 0.1 s every 5 s, see leave) */
var LEFT_MS = 20 * 1000;
/** How often the position is reported to DR while playing */
var REPORT_MS = 30 * 1000;
/** Seconds of frozen picture before reloading at that position (a slow seek
 * can wait a few seconds for data); a second stall within a minute fails */
var STALL_S = 10;
/** Message for a title with no stream this player can play */
var ONLY_DR = 'Denne titel kan kun ses i DR\'s egen app.';
/** Message for a title the DR account locks with a PIN code */
var LOCKED = 'Titlen er låst med PIN-kode på din DR-konto. Den kan Bolli DR ikke låse op.';

/** An engine loaded paused on the shared video, ready to continue: the next episode during the end countdown
 * ('next'; the played title has ended, so the decoder is free), the title Back left ('left', for LEFT_MS), or one
 * play() has taken over ('taken': start() continues it); at: its position */
interface Held {
    kind: 'next' | 'left' | 'taken';
    item: Item;
    engine: VodEngine;
    hls: string;
    at: number;
}

export class VodPlayer implements KeyHandler {
    private osd: PlayerOsd;
    private menu: PlayerMenu;
    private subtitleBox: HTMLElement;
    private subtitleView: SubtitleView;
    /** End card: the next episode during the countdown, or one of DR's suggestions */
    private nextCard: HTMLElement;
    private nextImg: HTMLImageElement;
    private nextLabel: HTMLElement;
    private nextTitle: HTMLElement;
    /** "Spring intro over": OK skips the intro or recap while it shows */
    private skipButton: HTMLElement;
    private item: Item | null = null;
    private playback: Playback | null = null;
    /** The access service and subtitles in use (the user's wish where the title has it) */
    private access: Access = 'off';
    /** The access service of the version in the video (a choice at a title's end is played from its next start) */
    private loaded: Access = 'off';
    private subtitles: Subtitles = 'off';
    private track: SubtitleTrack | null = null;
    /** Loaded subtitle files by URL, so switching back loads nothing */
    private tracks: { [url: string]: SubtitleTrack } = {};
    /** What DR plays after this title, else the first of its suggestions */
    private next: Item | null = null;
    /** Where the next episode starts, once its preparation at the credits has asked (s; -1: not known) */
    private nextAt = -1;
    private suggestion: Item | null = null;
    /** The title whose next episode and suggestion are asked for once its picture plays (null: asked, or none) */
    private ahead: Item | null = null;
    /** The title has ended and the suggestion shows */
    private suggesting = false;
    private active = false;
    private seekTimer = 0;
    /** Where the pending jump goes (-1 = none) */
    private seekTo = -1;
    private lastSeekKey = 0;
    private nextTimer = 0;
    private nextIn = 0;
    private reportTimer = 0;
    /** The last position reported to DR (seconds), and the pending report */
    private reported = -1;
    private lastReport: Promise<void> | null = null;
    /** Seeks to the resume position once the title's duration is known */
    private resumeAt: (() => void) | null = null;
    /** Error message; shown instead of the key hints */
    private problem = '';
    /** With a problem: OK retries from the last position (false when a retry would not help) */
    private retryable = false;
    /** The start position the title was played with (for retries) */
    private from: number | undefined;
    /** The last position the picture reached (seconds; 0: not yet), for retries */
    private stoodAt = 0;
    /** Increases with every play, so a late answer for an earlier one is ignored */
    private playId = 0;
    private logo = '';
    private unwatch: (() => void) | null = null;
    /** The Media Source engine playing DR's HLS */
    private engine: VodEngine | null = null;
    /** A paused engine ready to continue without reloading; endedAt: where the played title ended (while the next
     * episode is held) */
    private held: Held | null = null;
    private endedAt = 0;
    private leftTimer = 0;
    /** Media Source cannot play this title: DR's MP4 from now on */
    private mp4Only = false;
    /** This title's 4K file did not play: its H.264 file for the rest of this start (a new one tries its 4K again) */
    private hdOnly = false;
    /** Frame rate of the live archive's variant (the engine knows its own) */
    private frameRate = 0;
    /** Increases with every start and stop, so a late variant lookup for an earlier one is ignored */
    private startId = 0;
    /** Position of the last start (seconds), for an access switch before the picture runs */
    private startedAt = 0;
    /** The playing version's intro, recap and credits (none for the live archive, which counts from elsewhere),
     * and its end credits among them (null: DR has not said where they begin) */
    private marks: Mark[] = [];
    private credits: Mark | null = null;
    /** The intro or recap the picture is in (null: none), where it entered it, and whether OK skipped it (not
     * offered again while the jump out of it lands) */
    private mark: Mark | null = null;
    private markFrom = 0;
    private skipped = false;
    /** The mark whose skip button shows */
    private skip: Mark | null = null;
    /** The countdown at the credits began in this play: not again (once turned down, the end has its own) */
    private creditsDone = false;
    /** The playing episode's season (from the page it was picked on, else its own page, asked at the first Up; it
     * lists the episode: kept for the next ones in it), and how far asking for it got: '' (not asked, or not had: the
     * next Up asks again), asking, due (Up again meanwhile: the shelf opens once it is known), none (no season) */
    private season: EpisodeSeason | null = null;
    private seasonAsk: '' | 'asking' | 'due' | 'none' = '';
    /** The season's episodes above the bar (built once a season, the playing one flagged), and whether it shows */
    private shelf: RowView | null = null;
    private shelfOpen = false;

    /** onBack: called on leaving with the pending position report (null: none);
     * onOpen: opens a title's own page */
    constructor(private video: HTMLVideoElement, root: HTMLElement, private onBack: (reported: Promise<void> | null) => void,
                private onOpen: (item: Item) => void) {
        this.subtitleBox = h('div', 'vod-subtitles');
        this.subtitleView = new SubtitleView(this.subtitleBox);
        root.appendChild(this.subtitleBox);
        var self = this;
        // Back online: a failed title retries
        onNetwork(function (online: boolean) {
            if (online) {
                self.retry();
            }
        });
        // Another app in front may need the decoder: release a title Back left paused
        document.addEventListener('visibilitychange', function () {
            if (document.hidden) {
                self.letGo();
            }
        });
        // The bar stays while paused, while a seek is pending, at the end, on a problem and while the menu is open
        this.osd = new PlayerOsd(root, function () {
            return self.video.paused || self.video.ended || self.seekTo >= 0 || self.nextIn > 0 || self.suggesting || !!self.problem || self.menu.open ||
                self.shelfOpen;
        }, function () {
            self.raiseSubtitles(false);
        });
        this.menu = new PlayerMenu(root);
        this.nextCard = h('div', 'player-next');
        this.nextImg = h('img', 'player-next-img bd-fade') as HTMLImageElement;
        this.nextLabel = h('div', 'player-next-label');
        this.nextTitle = h('div', 'player-next-title');
        this.nextCard.appendChild(this.nextImg);
        this.nextCard.appendChild(this.nextLabel);
        this.nextCard.appendChild(this.nextTitle);
        root.appendChild(this.nextCard);
        this.skipButton = h('div', 'player-skip');
        root.appendChild(this.skipButton);
        // Shared element: react only while this player owns it
        video.addEventListener('timeupdate', function () {
            // (Not for the next episode preloaded paused at the end)
            if (self.active && !self.primed) {
                if (video.currentTime > 0) {
                    self.stoodAt = video.currentTime;
                }
                self.tick();
            }
        });
        video.addEventListener('ended', function () {
            if (self.active) {
                self.ended();
            }
        });
        // The picture runs: the bar shows the key hints instead of "Henter …", and what comes after the title is
        // asked for (not before: its requests and answers stay out of the start)
        video.addEventListener('playing', function () {
            if (self.active) {
                self.showOsd();
                var item = self.ahead;
                if (item) {
                    self.ahead = null;
                    self.lookAhead(item);
                }
            }
        });
        // The TV's own player failed (the engines report their own failures); abroad DR's words replace the message
        video.addEventListener('error', function () {
            if (self.active && !self.engine && !self.held) {
                self.fail('Programmet kan ikke afspilles lige nu', true);
                self.ifAbroad();
            }
        });
    }

    get playing(): boolean {
        return this.active;
    }

    /** The title Back left is held: the shared video keeps its source, paused, and nothing is starting */
    get rests(): boolean {
        return !!this.held && this.held.kind === 'left';
    }

    /** Plays item; from: start position (default: where the user stopped);
     * logo: for the info bar (a channel's, when started from live);
     * again: a retry after a failure (starts exactly at from) */
    play(item: Item, from?: number, logo?: string, again?: boolean): void {
        // Take over a held engine without reloading: the next episode preloaded during the countdown, or the title
        // Back left a moment ago (continued where it stood)
        var held = this.held;
        var left = !!held && held.kind === 'left' && held.item.id === item.id && from === undefined;
        var taken = held && (left || held.kind === 'next' && held.item.id === item.id) ? held : null;
        if (taken) {
            clearTimeout(this.leftTimer);
            // (where it was loaded: the user's positions are not asked again)
            from = taken.at;
        }
        // (Any other held engine is released. The finished title is not reported here: while the next episode is
        // held the video plays that one, and the title's end went to DR as it ended)
        this.stop(!!taken);
        if (taken) {
            taken.kind = 'taken';
        }
        this.active = true;
        var id = ++this.playId;
        this.item = item;
        this.from = from;
        this.stoodAt = 0;
        this.logo = logo || '';
        this.retryable = false;
        this.mp4Only = false;
        // (a title Back left continues on the file it played)
        this.hdOnly = left && this.hdOnly;
        this.next = null;
        this.nextAt = -1;
        this.suggestion = null;
        this.ahead = null;
        this.track = null;
        this.tracks = {};
        this.problem = '';
        this.lastReport = null;
        this.marks = [];
        this.credits = null;
        this.creditsDone = false;
        this.osd.setMessage('');
        // (the season of the episode before, when this one is in it: its line and shelf without asking)
        if (this.season && !hasItem(this.season.episodes, item.id)) {
            this.dropShelf();
            this.season = null;
        }
        this.seasonAsk = '';
        this.osd.setHead(logo || '', this.where(item));
        this.osd.setTitle(item.title);
        this.osd.setMarker(-1);
        placeVideo(this.video, null);
        this.showOsd();
        this.osd.setLine('Henter …');
        var self = this;
        Promise.all([getPlayback(item), from === undefined ? watchedPosition(item) : Promise.resolve(from)]).then(function (got) {
            if (!self.active || self.playId !== id) {
                return;
            }
            var playback = got[0];
            self.playback = playback;
            if (!playable(playback.standard)) {
                self.fail(ONLY_DR, false);
                return;
            }
            var start = again || left ? got[1] : startFrom(got[1], item);
            self.access = accessFor(wishedAccess(), accessOptions(playback));
            self.start(start);
            self.reported = -1;
            clearInterval(self.reportTimer);
            self.reportTimer = setInterval(function () { self.report(); }, REPORT_MS) as unknown as number;
            self.showSubtitles(subtitlesFor(wishedSubtitles(), self.subtitleOptions()));
            self.ahead = item;
            // (its page kept: its season at no cost, for the line)
            if (pageKept(item.path)) {
                self.askSeason(item);
            }
        }, function (e: HttpError) {
            if (self.active && self.playId === id) {
                var why = refusedFor(e);
                self.fail(why === 'pin' ? LOCKED : why === 'drm' ? ONLY_DR : 'Kunne ikke hente programmet', !why);
            }
        });
    }

    /** The season of the episode about to play, from the page it was picked on (a series' page lists it): its line and
     * shelf without asking */
    seasonFrom(page: Page, item: Item): void {
        var season = seasonIn(page, item.id);
        if (season && !(this.season && this.season.episodes === season.episodes)) {
            this.dropShelf();
            this.season = season;
        }
    }

    /** After a failure (OK, or back online): plays the title again from where it stood */
    retry(): void {
        if (this.active && this.problem && this.retryable && this.item) {
            this.play(this.item, this.here(), this.logo, true);
        }
    }

    /** Stops; returns the pending position report (null: none); keep: keep the held engine (play takes it over);
     * quiet: where it stopped is not reported (the viewer it played for has gone) */
    stop(keep?: boolean, quiet?: boolean): Promise<void> | null {
        // Report where the user stopped, for "Se videre"
        if (this.active && !quiet) {
            this.report();
        }
        var reported = this.lastReport;
        this.active = false;
        this.startId++;
        this.dropResume();
        this.stopEngine();
        this.endWatch();
        clearTimeout(this.seekTimer);
        clearInterval(this.reportTimer);
        this.seekTo = -1;
        this.hideEndCard();
        this.showSkip(null);
        this.menu.close();
        this.closeShelf();
        if (!keep) {
            this.dropHeld();
            releaseVideo(this.video);
        }
        this.osd.close();
        this.subtitleView.show(null);
        return reported;
    }

    onKey(code: number): boolean {
        if (this.menu.open) {
            return this.menu.onKey(code);
        }
        if (this.shelfOpen) {
            return this.shelfKey(code);
        }
        // (a shelf asked for before its season came is not opened once another key came)
        if (this.seasonAsk === 'due') {
            this.seasonAsk = 'asking';
        }
        switch (code) {
            case KEY.OK:
                if (this.problem) {
                    this.retry();
                } else if (this.nextIn > 0) {
                    this.playNext();
                } else if (this.skip) {
                    this.skipMark(this.skip);
                } else if (this.suggesting) {
                    var suggestion = this.suggestion as Item;
                    this.onBack(this.stop());
                    this.onOpen(suggestion);
                } else if (this.primed || this.video.ended && this.loaded !== this.access) {
                    // The end, its countdown turned down, or another version chosen there: the title again from its
                    // start, as OK on an ended video
                    this.backIntoTitle(0);
                    this.showOsd();
                } else if (this.video.paused || this.video.ended) {
                    play(this.video);
                    this.showOsd();
                } else {
                    this.video.pause();
                    this.report();
                    this.showOsd();
                }
                return true;
            case KEY.LEFT:
            case KEY.RIGHT:
                this.seekKey(code === KEY.LEFT ? -1 : 1);
                return true;
            case KEY.UP:
                // Up again while the bar shows on request: an episode's season above it, else the menu, like Down
                if (!this.osd.asked) {
                    this.showOsd(true);
                    this.askSeason(this.item);
                } else if (this.season) {
                    this.openShelf();
                } else if (this.seasonAsk === 'asking') {
                    this.seasonAsk = 'due';
                } else {
                    this.openMenu();
                }
                return true;
            case KEY.BLUE:
                this.showOsd(true);
                this.askSeason(this.item);
                return true;
            case KEY.DOWN:
                this.openMenu();
                return true;
            case KEY.BACK:
                this.onBack(this.leave());
                return true;
        }
        return false;
    }

    /** Releases the title Back left (after LEFT_MS, or when the video is needed: live, another app) */
    letGo(): void {
        if (this.held && this.held.kind === 'left') {
            this.dropHeld();
        }
    }

    /** Whether the title with this id is held (nothing to prepare for its start) */
    holds(id: string): boolean {
        return !!this.held && this.held.item.id === id;
    }

    /** Back: stops; a title whose picture ran stays loaded paused (hidden) for LEFT_MS, so playing it again continues
     * where it stood (a fresh load takes about 2.5 s to 'playing') */
    private leave(): Promise<void> | null {
        this.dropShelf();
        var engine = this.engine;
        if (!engine || !this.item || !this.playback || this.stoodAt <= 0 || this.video.ended || this.held || this.problem) {
            return this.stop();
        }
        var left: Held = { kind: 'left', item: this.item, engine: engine, hls: this.fileOf(versionFor(this.playback, this.access)),
            at: this.video.currentTime };
        // (The shared video autoplays new media: autoplay in index.html)
        this.video.autoplay = false;
        this.video.pause();
        this.engine = null;
        var reported = this.stop(true);
        this.video.style.display = '';
        this.held = left;
        var self = this;
        // When the time is up, keys or not: while a Media Source exists the TV forces a garbage collection of about
        // 0.1 s every 5 s, so keeping it till the keys rest costs more than the release's own hold
        this.leftTimer = setTimeout(function () { self.letGo(); }, LEFT_MS) as unknown as number;
        return reported;
    }

    /** Starts the version for the chosen access service at at (seconds) */
    private start(at: number): void {
        var version = versionFor(this.playback as Playback, this.access);
        var video = this.video;
        var self = this;
        this.dropResume();
        // A reload (e.g. from the menu after a failure) clears the problem
        if (this.problem) {
            this.problem = '';
            this.retryable = false;
            this.osd.setMessage('');
        }
        if (!this.unwatch) {
            this.unwatch = watchStill(video, STALL_S, function (again: boolean) { self.stalled(again); });
        }
        this.stopEngine();
        this.frameRate = 0;
        this.startedAt = at;
        this.loaded = this.access;
        var id = ++this.startId;
        var hls = this.mp4Only && version.mp4 ? '' : this.fileOf(version);
        this.marks = hls || version.mp4 ? version.marks : [];
        this.credits = creditsOf(this.marks);
        this.mark = null;
        this.skipped = false;
        this.showSkip(null);
        // The engine play() took over, if it matches (already loaded paused: it continues)
        var taken = this.held && this.held.kind === 'taken' ? this.held : null;
        if (!taken || taken.hls !== hls || taken.at !== at) {
            this.dropHeld();
            taken = null;
        }
        if (hls) {
            // The engine seeks to at itself; the picture comes once the playlists are read
            this.engine = taken ? taken.engine : this.newEngine(version, hls, at);
            this.held = null;
            this.video.autoplay = true;
        } else if (version.mp4) {
            this.playNative(version.mp4, at);
        } else if (!version.ts) {
            this.fail(ONLY_DR, false);
            return;
        } else {
            // The live archive: the variant for the quality, as live plays it. A growing
            // playlist may begin at its end, so the start position is always set
            bestStream(version.ts, qualityHeight()).then(function (variant) {
                if (self.active && self.startId === id) {
                    self.frameRate = variant ? variant.frameRate : 0;
                    self.playNative(variant ? variant.url : version.ts, at, true);
                }
            });
        }
        if (!document.hidden) {
            play(video);
            return;
        }
        // Started while another app is in front: play once the app is visible
        var player = this;
        var playback = this.playback;
        var wake = function () {
            if (!document.hidden) {
                document.removeEventListener('visibilitychange', wake);
                if (player.active && player.playback === playback) {
                    play(video);
                }
            }
        };
        document.addEventListener('visibilitychange', wake);
    }

    /** The HLS this start plays of version: its 4K one, unless that did not play */
    private fileOf(version: Version): string {
        return this.hdOnly ? version.hls : hlsOf(version);
    }

    /** An engine for hls of version from at on this player's video. Its failures count once it is the playing
     * engine; a preloaded one that fails is released and the next episode starts normally */
    private newEngine(version: Version, hls: string, at: number): VodEngine {
        var self = this;
        var engine: VodEngine = new VodEngine(this.video, function (why: string) {
            if (self.engine !== engine) {
                if (self.held && self.held.engine === engine) {
                    self.dropHeld();
                }
                return;
            }
            var failed = function () {
                self.fail(why === 'drm' ? ONLY_DR : 'Programmet kan ikke afspilles lige nu', why !== 'drm');
            };
            if (why === 'network' || !self.item || !self.playback) {
                failed();
                return;
            }
            // This title's 4K does not play: its H.264 version for this start
            if (hls === version.uhd) {
                noteStall(self.item.title, '4K: ' + why);
                self.hdOnly = true;
                self.start(self.stoodAt || at);
                return;
            }
            // Media Source cannot play it (picture, key or playlists): DR's MP4 in the TV's player, if it has one
            var item = self.item;
            var playback = self.playback;
            var id = self.playId;
            var toMp4 = function () {
                mp4For(item, playback, versionFor(playback, self.access)).then(function (mp4) {
                    if (!self.active || self.playId !== id || self.engine !== engine) {
                        return;
                    }
                    if (mp4) {
                        self.mp4Only = true;
                        self.start(self.stoodAt || at);
                    } else {
                        failed();
                    }
                });
            };
            // Refused: DR's words abroad, where its MP4 would be refused too
            if (why === REFUSED) {
                self.ifAbroad(toMp4);
            } else {
                toMp4();
            }
        });
        engine.load(hls, at, qualityHeight(), wishedQuality() === 'auto');
        return engine;
    }

    /** Preloads the next episode paused in this player's video during the countdown, the way play would start it */
    private prime(next: Item): void {
        var self = this;
        var item = this.item;
        // (where it starts is known if it was prepared at the credits)
        var start = this.nextAt >= 0 ? this.nextAt : startAt(next);
        Promise.all([getPlayback(next), start]).then(function (got) {
            if (!self.active || self.item !== item || self.next !== next || self.nextIn <= 0 || self.held) {
                return;
            }
            var version = wishedVersion(got[0] as Playback);
            var hls = hlsOf(version);
            if (!hls) {
                return;
            }
            var at = got[1] as number;
            // Release the finished title; the shared video autoplays new media (autoplay in index.html), so turn
            // that off until the next episode is wanted
            self.stopEngine();
            self.video.autoplay = false;
            self.held = { kind: 'next', item: next, engine: self.newEngine(version, hls, at), hls: hls, at: at };
        }, function () { return undefined; });
    }

    /** The next episode is held while its countdown runs */
    private get primed(): boolean {
        return !!this.held && this.held.kind === 'next';
    }

    /** Releases the held engine (Back, back into the title, another title, a failure, LEFT_MS over) */
    private dropHeld(): void {
        clearTimeout(this.leftTimer);
        if (this.held) {
            this.held.engine.stop();
            this.held = null;
            this.video.autoplay = true;
        }
    }

    /** From the end back into the played title (a seek, OK, Start forfra): reloads it at at and drops the next
     * episode (no countdown, no suggestion) */
    private backIntoTitle(at: number): void {
        this.dropHeld();
        this.hideEndCard();
        this.start(at);
    }

    /** Plays url in the TV's own player from at (always: seek even to 0) */
    private playNative(url: string, at: number, always?: boolean): void {
        var video = this.video;
        var self = this;
        video.src = url;
        if (at || always) {
            this.resumeAt = function () {
                self.dropResume();
                video.currentTime = at;
            };
            video.addEventListener('loadedmetadata', this.resumeAt);
        }
    }

    private stopEngine(): void {
        if (this.engine) {
            this.engine.stop();
            this.engine = null;
        }
    }

    /** A pending seek must not move whatever the shared element plays next */
    private dropResume(): void {
        if (this.resumeAt) {
            this.video.removeEventListener('loadedmetadata', this.resumeAt);
            this.resumeAt = null;
        }
    }

    /** DR refused the stream, or the TV's player could not play it: DR is asked where it places the viewer (only
     * now), and a viewer abroad gets DR's words for it; otherwise() else */
    private ifAbroad(otherwise?: () => void): void {
        var self = this;
        var id = this.startId;
        refusal().then(function (words) {
            if (self.active && self.startId === id) {
                if (words) {
                    self.fail(words, false);
                } else if (otherwise) {
                    otherwise();
                }
            }
        });
    }

    /** retryable: OK (or the internet coming back) retries from where it stood */
    private fail(message: string, retryable: boolean): void {
        this.closeShelf();
        this.dropHeld();
        // (a countdown begun at the credits stops: the next episode does not start over the message)
        this.hideEndCard();
        this.showSkip(null);
        this.problem = message;
        this.retryable = retryable;
        this.endWatch();
        // Paused, so the screensaver may come
        this.video.pause();
        this.osd.setMessage(message);
        this.showOsd();
    }

    /** Where the picture is, for a retry there (before it began: the intended start) */
    private here(): number | undefined {
        return this.stoodAt > 0 ? this.stoodAt : this.from;
    }

    /** The picture froze: reload where it stood; a second time within a minute fails */
    private stalled(again: boolean): void {
        var title = this.item ? this.item.title : '?';
        noteStall(title, again ? 'gave up' : 'reload');
        if (again) {
            this.fail('Programmet står stille', true);
        } else if (this.engine) {
            // Media Source: the buffer continues from here (no new playlists or key)
            this.engine.recover();
        } else {
            this.start(this.video.currentTime);
        }
    }

    private endWatch(): void {
        if (this.unwatch) {
            this.unwatch();
            this.unwatch = null;
        }
    }

    /** 'off' plus the subtitle kinds DR has for the title */
    private subtitleOptions(): Subtitles[] {
        var out: Subtitles[] = ['off'];
        var subs = this.playback ? this.playback.subtitles : [];
        for (var i = 0; i < subs.length; i++) {
            out.push(subs[i].kind);
        }
        return out;
    }

    private showSubtitles(choice: Subtitles): void {
        this.subtitles = choice;
        this.track = null;
        this.subtitleView.show(null);
        var subs = this.playback ? this.playback.subtitles : [];
        var file = subs.filter(function (s) { return s.kind === choice; })[0];
        if (!file) {
            return;
        }
        var url = file.url;
        if (this.tracks[url]) {
            this.track = this.tracks[url];
            return;
        }
        var self = this;
        var item = this.item;
        loadVtt(url).then(function (cues) {
            if (self.item === item) {
                self.tracks[url] = new SubtitleTrack(cues);
                if (self.subtitles === choice) {
                    self.track = self.tracks[url];
                }
            }
        }, function () {
            // No subtitles shown; choosing them again asks again
        });
    }

    private tick(): void {
        var t = this.video.currentTime;
        this.subtitleView.show(this.track ? this.track.textAt(t) : null);
        if (this.marks.length) {
            this.checkMarks(t);
        }
        if (this.osd.shown && this.seekTo < 0) {
            this.drawTime(t);
            // A quality step shows at once (only written when it changed)
            this.showQuality();
        }
    }

    private showQuality(): void {
        // (While the next episode is held the video has its picture: the tag keeps the finished title's)
        if (this.primed) {
            return;
        }
        this.osd.setQuality(this.video.videoHeight, this.engine ? this.engine.frameRate : this.frameRate);
    }

    /** The video's duration (a programme still on air: its length in the guide) */
    private duration(): number {
        // (While the next episode is held, the video has that one's: the finished title's length is where it
        // ended; while a start's window is up, the video has the window's end: the engine knows the real one)
        var d = this.primed ? this.endedAt : (this.engine && this.engine.realLength) || this.video.duration;
        return d && isFinite(d) ? d : (this.item ? this.item.duration : 0);
    }

    private drawTime(t: number): void {
        var duration = this.duration();
        this.osd.setTime(clock(t) + ' / ' + clock(duration), duration ? t / duration : 0);
    }

    /** Left/Right: steps add up while presses repeat; quick presses take bigger steps */
    private seekKey(direction: number): void {
        // From the end countdown: back into the played title, reloaded where the presses rest
        var fromEnd = this.primed;
        this.hideEndCard();
        // (OK is not to skip a mark while the jump is under way)
        this.showSkip(null);
        var now = Date.now();
        var quick = now - this.lastSeekKey < 300;
        this.lastSeekKey = now;
        var step = quick ? STEP_S * 3 : STEP_S;
        var base = this.seekTo >= 0 ? this.seekTo : fromEnd ? this.endedAt : this.video.currentTime;
        var duration = this.duration();
        this.seekTo = Math.max(0, Math.min(duration ? duration - 1 : base + step, base + direction * step));
        this.showOsd();
        this.osd.setMarker(duration ? this.seekTo / duration : 0);
        this.drawTime(this.seekTo);
        clearTimeout(this.seekTimer);
        var self = this;
        // Seek at once: the TV needs ~1.3 s to decode after any seek, so waiting for the presses to rest only adds
        // to it (one press: 2.0 -> 1.4 s, two: 3.0 -> 2.2 s); not while the title still loads
        var atOnce = !fromEnd && this.video.readyState > 0;
        if (atOnce) {
            this.seekVideo(this.seekTo);
        }
        this.seekTimer = setTimeout(function () {
            if (self.primed) {
                self.backIntoTitle(self.seekTo);
            } else if (!atOnce && self.video.readyState > 0) {
                self.seekVideo(self.seekTo);
            }
            self.seekTo = -1;
            self.osd.setMarker(-1);
        }, SEEK_MS) as unknown as number;
    }

    /** Seeks the video to t (s): through the engine when one plays (it may have told the TV a shorter length than
     * the video's, where a seek past it would stop) */
    private seekVideo(t: number): void {
        if (this.engine) {
            this.engine.seek(t);
        } else {
            this.video.currentTime = t;
        }
    }

    /** withText: include the title's description (the user asked for the bar, not a seek) */
    private showOsd(withText?: boolean): void {
        this.raiseSubtitles(true);
        this.showQuality();
        this.osd.setDescription(this.item ? this.item.description : '');
        if (this.seekTo < 0) {
            this.drawTime(this.primed ? this.endedAt : this.video.currentTime);
        }
        this.osd.show(withText);
        // (once shown: whether it shows on request is known then)
        this.osd.setLine(this.keysLine());
    }

    /** Subtitles move up above the bar while it shows */
    private raiseSubtitles(up: boolean): void {
        toggleClass(this.subtitleBox, 'vod-subtitles--up', up);
    }

    /** The keys' hints (while the bar shows on request Up again opens the season's episodes) */
    private keysLine(): string {
        if (this.shelfOpen) {
            return 'OK: afspil afsnittet  ·  venstre/højre: flyt  ·  ned: luk';
        }
        if (this.problem) {
            return this.retryable ? 'OK: prøv igen  ·  Back: tilbage' : 'Back: tilbage';
        }
        if (this.nextIn > 0) {
            return 'OK: afspil nu  ·  Back: stop';
        }
        if (this.suggesting) {
            return 'OK: se mere  ·  Back: tilbage';
        }
        if (this.video.ended || this.primed) {
            return 'Slut  ·  OK: se igen  ·  Back: tilbage';
        }
        if (this.skip) {
            return 'OK: ' + skipText(this.skip).toLowerCase() + '  ·  venstre/højre: spol  ·  ned: menu';
        }
        var up = this.osd.asked && this.season ? '  ·  op: afsnit' : '';
        return (this.video.paused ? 'Pause  ·  OK: afspil' : 'OK: pause  ·  venstre/højre: spol') + up + '  ·  ned: menu';
    }

    // ---- the season's episodes

    /** The line over the title: an episode's series, season and number once its season is known ("Matador  ·  Sæson
     * 1  ·  Afsnit 17 af 24"), else DR's own subtitle */
    private where(item: Item): string {
        var season = this.season;
        if (!season) {
            return item.subtitle;
        }
        var parts = season.showTitle ? [season.showTitle] : [];
        if (season.number) {
            parts.push('Sæson ' + season.number);
        }
        var n = item.episodeNumber;
        var count = season.episodes.length;
        if (n) {
            parts.push('Afsnit ' + n + (n <= count ? ' af ' + count : ''));
        }
        return parts.length ? parts.join('  ·  ') : item.subtitle;
    }

    /** An episode's season, from its page: one request, none when it is kept or the season is known already */
    private askSeason(item: Item | null): void {
        if (!item || item.type !== 'episode' || !item.path || this.season || this.seasonAsk) {
            return;
        }
        this.seasonAsk = 'asking';
        var self = this;
        var settle = function (page: Page | null) {
            // (another title plays meanwhile: it asks for its own)
            if (self.item !== item) {
                return;
            }
            var due = self.seasonAsk === 'due';
            self.season = page ? seasonIn(page, item.id) : null;
            self.seasonAsk = page && !self.season ? 'none' : '';
            if (self.season) {
                self.osd.setHead(self.logo, self.where(item));
                self.osd.setLine(self.keysLine());
            }
            // (Up again while it was on its way: the shelf, else the menu as without one; not when the bar went)
            if (due && self.osd.asked) {
                if (self.season) {
                    self.openShelf();
                } else {
                    self.openMenu();
                }
            }
        };
        getPage(item.path).then(settle, function () {
            settle(null);
        });
    }

    /** Shows the season's episodes above the bar, the playing one flagged and focused */
    private openShelf(): void {
        var season = this.season;
        if (!this.item || !season) {
            return;
        }
        this.showSkip(null);
        // (a countdown to the next episode ends: it does not start one while the viewer picks)
        if (this.nextIn > 0) {
            this.hideEndCard();
        }
        if (!this.shelf) {
            this.buildShelf(season);
        }
        this.shelfOpen = true;
        // (laid out before the row measures its tiles)
        this.osd.showShelf(true);
        this.markShelf();
        this.showOsd();
    }

    /** The row of the season's episodes */
    private buildShelf(season: EpisodeSeason): void {
        var heading = (season.number ? 'Sæson ' + season.number + '  ·  ' : '') + season.episodes.length + ' afsnit';
        var row = new RowView(staticRow('shelf', heading, season.episodes));
        row.el.style.height = rowPitch('landscape') + 'px';
        this.osd.shelf.appendChild(row.el);
        this.shelf = row;
        var self = this;
        row.load(function () {
            if (self.shelf === row) {
                self.markShelf();
            }
        });
    }

    /** The shelf's tile of the playing episode flagged and focused, once its tiles are there; when another episode
     * plays than at the shelf's last look, the bars of how far each was watched (DR's positions: one request, none
     * while they are kept) */
    private markShelf(): void {
        var item = this.item;
        if (!this.shelf || !this.shelf.loaded || !this.shelfOpen || !item) {
            return;
        }
        var shelf: RowView = this.shelf;
        var self = this;
        if (shelf.flag(item.id, 'Spiller nu')) {
            markWatched(shelf.items).then(function () {
                if (self.shelf === shelf) {
                    shelf.showProgress();
                }
            }, function () { return undefined; });
        }
        shelf.moveTo(item.id);
        shelf.setActive(true);
    }

    private shelfKey(code: number): boolean {
        var shelf = this.shelf as RowView;
        switch (code) {
            case KEY.LEFT:
            case KEY.RIGHT:
                shelf.move(code === KEY.LEFT ? -1 : 1);
                return true;
            case KEY.OK:
                var pick = shelf.focused;
                var item = this.item;
                this.closeShelf();
                // Another episode plays from where the user got to in it (the position of this one is reported)
                if (pick && item && pick.id !== item.id) {
                    this.play(pick);
                } else {
                    this.showOsd();
                }
                return true;
            case KEY.DOWN:
            case KEY.BACK:
                this.closeShelf();
                this.showOsd();
                return true;
            case KEY.UP:
                return true;
        }
        return false;
    }

    private closeShelf(): void {
        if (this.seasonAsk === 'due') {
            this.seasonAsk = 'asking';
        }
        if (this.shelfOpen) {
            this.shelfOpen = false;
            (this.shelf as RowView).setActive(false);
            this.osd.showShelf(false);
        }
    }

    /** The shelf's tiles let go (the player left, or another season plays) */
    private dropShelf(): void {
        this.closeShelf();
        if (this.shelf) {
            this.osd.shelf.innerHTML = '';
            this.shelf = null;
        }
    }

    // ---- menu

    private openMenu(): void {
        this.closeShelf();
        // The countdown ends (at the credits the title plays on; at the end the next episode stays held, for its
        // entry below)
        if (this.nextIn > 0) {
            this.hideEndCard();
        }
        this.showSkip(null);
        var self = this;
        var playback = this.playback;
        var entries = subtitleGroup(this.subtitleOptions(), function () { return self.subtitles; }, function (choice) {
            wishSubtitles(choice);
            if (choice !== self.subtitles) {
                self.showSubtitles(choice);
            }
        });
        var access = playback ? accessOptions(playback) : [];
        if (access.length > 1) {
            // One of DR's versions plays at a time; switching continues from the current position
            entries = entries.concat(accessGroup(access, function () { return self.access; }, function (choice) {
                wishAccess(choice);
                if (choice !== self.access) {
                    self.access = choice;
                    // (a title that has ended is not loaded again at its end: the choice plays from its next start)
                    if (!self.primed && !self.video.ended) {
                        self.start(self.video.currentTime || self.startedAt);
                    }
                }
            }));
        }
        entries.push({ heading: 'Afspilning' }, {
            label: 'Start forfra',
            action: function () {
                // After a failure, while loading, with the next episode held at the end or another version chosen
                // there: reload from the beginning
                if (self.problem || !self.video.readyState || self.primed || self.loaded !== self.access) {
                    self.backIntoTitle(0);
                } else {
                    self.seekVideo(0);
                }
                return true;
            }
        });
        var next = this.next;
        if (next) {
            entries.push({
                label: nextLabel(next) + ': ' + next.title,
                action: function () {
                    self.playNext();
                    return true;
                }
            });
        }
        var item = this.item;
        if (item && item.path) {
            entries.push({
                label: 'Gå til programsiden',
                action: function () {
                    self.onBack(self.stop());
                    self.onOpen(item as Item);
                    return true;
                }
            });
        }
        this.menu.show(entries);
        this.showOsd();
    }

    /** Reports the position to DR (only when it changed since the last report) */
    private report(): void {
        // Only this player's picture (the shared element may play live meanwhile, or hold the preloaded next episode)
        if (!this.active || this.primed) {
            return;
        }
        var t = Math.floor(this.video.currentTime || 0);
        // Watched to its end from its last 5 % (DR's web player saves the length then) or its end credits (where
        // the next episode comes): its length goes, so DR takes it out of "Se videre" (DR itself only from 98 %)
        var length = Math.floor(this.duration());
        var credits = this.credits;
        if (length && (t >= length * (1 - END_SHARE) || (credits && t >= credits.from))) {
            t = length;
        }
        if (this.item && t > 0 && t !== this.reported) {
            this.reported = t;
            this.lastReport = reportPosition(this.item, t).then(null, function () {
                // Not worth bothering the user; the next report tries again
            });
        }
    }

    // ---- the end

    /** What comes after the title */
    private lookAhead(item: Item): void {
        var self = this;
        getNext(item).then(function (next) {
            if (self.item === item) {
                self.next = next;
            }
            return next || self.item !== item ? [] : getRelated(item);
        }).then(function (related) {
            if (self.item === item) {
                self.suggestion = related[0] || null;
            }
        }, function () {
            // Nothing comes after; the end shows no card
        });
    }

    private ended(): void {
        // Watched to the end: DR takes it out of "Se videre"
        this.report();
        this.menu.close();
        this.closeShelf();
        this.showSkip(null);
        var next = this.next;
        if (!next) {
            var suggestion = this.suggestion;
            if (suggestion) {
                this.showCard(suggestion);
                setText(this.nextLabel, 'Du vil måske også kunne lide');
            }
            this.suggesting = !!suggestion;
            this.showOsd();
            return;
        }
        // (The countdown may run since the credits began)
        if (this.nextIn <= 0) {
            this.countDown(next);
        }
        // The decoder is free now: the next one is preloaded paused meanwhile, so its start continues at once
        this.endedAt = this.video.currentTime;
        this.prime(next);
    }

    /** The skip button for the intro or recap the picture is in, and the countdown to the next episode once the
     * credits begin. Writes only on a change: this runs with every timeupdate */
    private checkMarks(t: number): void {
        var at: Mark | null = null;
        for (var i = 0; i < this.marks.length && !at; i++) {
            var m = this.marks[i];
            if (m.kind !== 'credits' && m.from <= t && t < m.to) {
                at = m;
            }
        }
        if (at !== this.mark) {
            this.mark = at;
            this.markFrom = t;
            this.skipped = false;
        }
        var video = this.video;
        // (only while the picture runs: not while it loads, is paused, a jump is under way or the menu or the season's
        // episodes show)
        var free = !video.paused && video.readyState > 2 && this.seekTo < 0 && this.nextIn <= 0 && !this.menu.open &&
            !this.shelfOpen;
        this.showSkip(at && !this.skipped && free && (t < this.markFrom + SKIP_S || this.osd.shown) ? at : null);
        // The credits: the next episode counts down while they play, prepared meanwhile (the title still plays, so
        // it cannot be preloaded in the video)
        var next = this.next;
        var credits = this.credits;
        if (credits && next && free && !this.creditsDone && t >= credits.from && !video.ended) {
            this.creditsDone = true;
            this.countDown(next);
            var self = this;
            prepareStart(next).then(function (at) {
                if (self.next === next) {
                    self.nextAt = at;
                }
            });
        }
    }

    private showSkip(mark: Mark | null): void {
        if (mark === this.skip) {
            return;
        }
        this.skip = mark;
        if (mark) {
            setText(this.skipButton, skipText(mark));
        }
        this.skipButton.style.display = mark ? 'block' : 'none';
        if (this.osd.shown) {
            this.osd.setLine(this.keysLine());
        }
    }

    /** OK on the skip button: a second past the mark's end, as DR's own player */
    private skipMark(mark: Mark): void {
        this.skipped = true;
        this.showSkip(null);
        var duration = this.duration();
        this.seekVideo(duration ? Math.min(mark.to + 1, duration - 1) : mark.to + 1);
    }

    /** The end card for after: the next episode, or a suggestion */
    private showCard(after: Item): void {
        setSrc(this.nextImg, imageUrl(after.images.tile || after.images.wallpaper, px(356), px(200)));
        setText(this.nextTitle, after.title);
        this.nextCard.style.display = 'block';
    }

    /** Counts down to next on the end card; at nought it plays */
    private countDown(next: Item): void {
        this.showCard(next);
        this.nextIn = NEXT_COUNTDOWN_S;
        this.showOsd();
        var self = this;
        var count = function () {
            // Paused while another app is in front, so the next episode does not start unseen
            if (document.hidden) {
                return;
            }
            setText(self.nextLabel, nextLabel(next) + '  ·  om ' + self.nextIn + ' s');
            if (self.nextIn-- <= 0) {
                self.playNext();
            }
        };
        count();
        this.nextTimer = setInterval(count, 1000) as unknown as number;
    }

    /** Hides the end card (and stops its countdown) */
    private hideEndCard(): void {
        clearInterval(this.nextTimer);
        this.nextIn = 0;
        this.suggesting = false;
        this.nextCard.style.display = 'none';
    }

    private playNext(): void {
        var next = this.next;
        this.hideEndCard();
        if (next) {
            this.play(next, this.nextAt >= 0 ? this.nextAt : undefined);
        }
    }
}

/** Counts the starts prepared and dropped: one that another, or a drop, came after asks the engine for nothing */
var prepared = 0;
/** The title whose start was got ready last ('': none, or dropped) */
var preparedId = '';

/** Prepares the focused title (its Afspil button, an episode, its tile where OK plays it) for a fast start: fetches
 * DR's playback info and the resume position (both cached a while) and prefetches its HLS playlists and key (kept
 * by the engine). Resolves with where it will start (s) */
export function prepareStart(item: Item): Promise<number> {
    var mine = ++prepared;
    preparedId = item.id;
    var at = startAt(item);
    Promise.all([getPlayback(item), at]).then(function (got) {
        var hls = hlsOf(wishedVersion(got[0]));
        if (hls && mine === prepared) {
            // (with where it will start: the first pieces of the picture and the sound are fetched too)
            prefetchStart(hls, qualityHeight(), got[1]);
        }
    }, function () { return undefined; });
    return at;
}

/** The focus went on to keep (null: to nothing that starts a title). Unless that is the title whose start was got
 * ready last, nothing more is asked for that start, and its media still on its way is given up (a walk over tiles
 * then loads no media under its keys) */
export function dropStart(keep: Item | null): void {
    if (preparedId && !(keep && keep.id === preparedId)) {
        preparedId = '';
        prepared++;
        dropAhead();
    }
}

/** DR's version of the title for the access service the user wishes (where the title has it) */
function wishedVersion(playback: Playback): Version {
    return versionFor(playback, accessFor(wishedAccess(), accessOptions(playback)));
}

/** Where the title starts: the user's position in it (watchedPosition answers 0 when it cannot be had) */
function startAt(item: Item): Promise<number> {
    return watchedPosition(item).then(function (position) {
        return startFrom(position, item);
    });
}

/** The first of the marks that is the end credits (null: none) */
function creditsOf(marks: Mark[]): Mark | null {
    for (var i = 0; i < marks.length; i++) {
        if (marks[i].kind === 'credits') {
            return marks[i];
        }
    }
    return null;
}

/** The resume position, or 0 when it is near the start or the end */
function startFrom(position: number, item: Item): number {
    var duration = item.duration || 0;
    return position < RESUME_MIN_S || (duration && position > duration - END_MARGIN_S) ? 0 : position;
}

/** DR's version of the title for an access service ('off': the standard one) */
function versionFor(playback: Playback, access: Access): Version {
    return access === 'spoken' ? playback.spoken : access === 'described' ? playback.described :
        access === 'signed' ? playback.signed : playback.standard;
}

/** The HLS of version that plays at the wished quality: DR's 4K one where that goes above 1080p and the title has
 * it, else the H.264 one */
function hlsOf(version: Version): string {
    return version.uhd && qualityHeight() > 1080 ? version.uhd : version.hls;
}

/** Playable: HLS for Media Source, or an MP4 or the live archive for the TV's own player */
function playable(version: Version): boolean {
    return !!(version.mp4 || version.hls || version.ts);
}

/** 'off' plus the access services DR has the title with */
function accessOptions(playback: Playback): Access[] {
    var out: Access[] = ['off'];
    if (playable(playback.spoken)) {
        out.push('spoken');
    }
    if (playable(playback.described)) {
        out.push('described');
    }
    if (playable(playback.signed)) {
        out.push('signed');
    }
    return out;
}

function nextLabel(next: Item): string {
    return next.type === 'episode' ? 'Næste afsnit' : 'Næste';
}

function skipText(mark: Mark): string {
    return mark.kind === 'intro' ? 'Spring intro over' : 'Spring resumé over';
}
