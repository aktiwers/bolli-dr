// The default tile: image plus title (text rows: a text pill). A theme can
// replace this with its own builder (Theme.tile). Rows and grids share the
// focus marking and the image loading below.

import { imageUrl } from '../api/dr.js';
import { Item, RowKind } from '../api/catalog.js';
import { h, px, toggleClass } from '../../core/dom.js';
import { theme, tileSize, tileUnder, TileParts } from './theme.js';

function defaultTile(item: Item, kind: RowKind): TileParts {
    var el = h('div', 'bd-tile bd-tile--' + kind);
    if (kind === 'text') {
        el.appendChild(h('div', 'bd-tile-text', item.title));
        return { el: el, img: null };
    }
    var size = tileSize(kind);
    el.style.width = size.w + 'px';
    // Empty element under the image, the size of it: themes draw focus shadows on it
    var under = h('div', 'bd-tile-under');
    under.style.width = size.w + 'px';
    under.style.height = size.h + 'px';
    el.appendChild(under);
    var frame = h('div', 'bd-tile-frame');
    frame.style.width = size.w + 'px';
    frame.style.height = size.h + 'px';
    el.appendChild(frame);
    var img = h('img', 'bd-tile-img bd-fade') as HTMLImageElement;
    frame.appendChild(img);
    if (item.badge) {
        frame.appendChild(h('div', 'bd-tile-badge', item.badge));
    }
    if (item.list) {
        // "Se alle": the row's first image, dimmed, with the label over it
        var label = h('div', 'bd-tile-more');
        label.appendChild(h('div', 'bd-tile-more-title', item.title));
        label.appendChild(h('div', 'bd-tile-more-count', item.subtitle));
        frame.appendChild(label);
    } else if (tileUnder(kind) === 0) {
        // No room under the image: the title goes on it
        frame.appendChild(h('div', 'bd-tile-label', item.title));
    } else {
        var title = h('div', 'bd-tile-title', item.title);
        title.style.height = title.style.lineHeight = tileUnder(kind) + 'px';
        el.appendChild(title);
    }
    var tile = { el: el, img: img };
    if (item.progress) {
        tileProgress(tile, item.progress);
    }
    return tile;
}

/** The bar for how far a tile's item is watched ("Se videre", a list of episodes), along the bottom of its
 * picture: drawn, changed, or taken away at 0 */
export function tileProgress(tile: TileParts, progress: number): void {
    var frame = tile.img && tile.img.parentNode as HTMLElement | null;
    if (!frame) {
        return;
    }
    // (the bar is the last thing on the picture)
    var bar = frame.lastChild as HTMLElement;
    var there = bar.className === 'bd-tile-progress';
    if (!progress) {
        if (there) {
            frame.removeChild(bar);
        }
        return;
    }
    if (!there) {
        bar = h('div', 'bd-tile-progress');
        bar.appendChild(h('div', 'bd-tile-progress-fill'));
        frame.appendChild(bar);
    }
    // (a title only just begun still shows a sliver; written only when it changes)
    var fill = bar.firstChild as HTMLElement;
    var width = Math.max(2, Math.round(progress * 100)) + '%';
    if (fill.style.width !== width) {
        fill.style.width = width;
    }
}

/** The badge on a tile's picture: drawn, changed, or taken away when text is '' */
export function tileBadge(tile: TileParts, text: string): void {
    var img = tile.img;
    var frame = img && img.parentNode as HTMLElement | null;
    if (!img || !frame) {
        return;
    }
    // (the badge comes right after the picture)
    var badge = img.nextSibling as HTMLElement | null;
    var there = !!badge && badge.className === 'bd-tile-badge';
    if (!text) {
        if (there) {
            frame.removeChild(badge as HTMLElement);
        }
        return;
    }
    if (!there) {
        badge = h('div', 'bd-tile-badge');
        frame.insertBefore(badge, img.nextSibling);
    }
    if ((badge as HTMLElement).textContent !== text) {
        (badge as HTMLElement).textContent = text;
    }
}

export function buildTile(item: Item, kind: RowKind): TileParts {
    var custom = theme().tile;
    return custom ? custom(item, kind) : defaultTile(item, kind);
}

/** The image URL for a tile, at the size the theme draws it */
export function tileImage(item: Item, kind: RowKind): string {
    var size = tileSize(kind);
    var src = kind === 'poster' ? item.images.poster || item.images.tile : item.images.tile || item.images.wallpaper;
    return imageUrl(src, px(size.w), px(size.h));
}

/** A full-screen background (banner, detail page): the banner's size in both, so opening a programme from the
 * banner reuses the image already loaded */
export function bannerImage(item: Item): string {
    var size = theme().metrics.hero.image;
    return imageUrl(item.images.wallpaper || item.images.tile, px(size.w), px(size.h));
}

/** Move the focus mark from one tile to another (only those two change) */
export function markTile(tiles: TileParts[], from: number, to: number): void {
    if (tiles[from]) {
        toggleClass(tiles[from].el, 'bd-tile--focused', false);
    }
    if (tiles[to]) {
        toggleClass(tiles[to].el, 'bd-tile--focused', true);
    }
}

/** A picture that failed (DR's image server, the line) is asked once more this long after */
var PICTURE_RETRY_MS = 3000;

/** Pictures that fail are asked once more after PICTURE_RETRY_MS, where their element still shows the same one; a
 * second failure leaves it (a picture DR lacks stays missing). One listener for the page: an error does not bubble,
 * so it is caught on its way down */
export function retryPictures(root: Document): void {
    root.addEventListener('error', function (e: Event) {
        var img = e.target as HTMLImageElement;
        var src = img && img.tagName === 'IMG' ? img.getAttribute('src') : null;
        if (!src || img.getAttribute('data-retried') === src) {
            return;
        }
        img.setAttribute('data-retried', src);
        setTimeout(function () {
            if (img.getAttribute('src') === src) {
                img.removeAttribute('src');
                img.setAttribute('src', src as string);
            }
        }, PICTURE_RETRY_MS);
    }, true);
}

/** Request the images of tiles from..to-1 that have none yet. Off screen
 * they skip the fade-in: nobody sees it, and it only costs work. */
export function fillImages(tiles: TileParts[], items: Item[], kind: RowKind, from: number, to: number, offScreen?: boolean): void {
    for (var i = Math.max(0, from); i < Math.min(tiles.length, to); i++) {
        var img = tiles[i].img;
        if (img && !img.getAttribute('src')) {
            if (offScreen) {
                toggleClass(img, 'bd-fade--in', true);
            }
            img.src = tileImage(items[i], kind);
        }
    }
}
