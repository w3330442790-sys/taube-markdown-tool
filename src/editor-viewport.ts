/** Minimal shape of a CodeMirror scroll container, kept structural for tests. */
export type ScrollScroller = { scrollTop: number } | null | undefined;

/** Remember a reader's position so a modal edit can put them back where they were. */
export function captureScrollTop(scroller: ScrollScroller): number | null {
    if (!scroller || typeof scroller.scrollTop !== 'number' || !Number.isFinite(scroller.scrollTop)) return null;
    return scroller.scrollTop > 0 ? scroller.scrollTop : null;
}

/**
 * Put the viewport back only when something reset it to the very top.
 * A live scroll, a jump to another annotation or a deliberate scroll to the
 * start all leave a non-zero or already-changed value alone.
 */
export function restoreScrollTop(scroller: ScrollScroller, top: number | null): boolean {
    if (!scroller || top === null || !Number.isFinite(top) || top <= 0) return false;
    if (typeof scroller.scrollTop !== 'number' || !Number.isFinite(scroller.scrollTop)) return false;
    if (scroller.scrollTop > 0) return false;
    scroller.scrollTop = top;
    return true;
}
