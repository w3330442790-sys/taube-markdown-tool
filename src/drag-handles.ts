/**
 * Drag handles for moving Markdown blocks in the editor.
 *
 * A gutter handle is rendered at every block start in the visible range. Dragging
 * it with a mouse or a finger moves the whole block: the upper/lower third of a
 * target line reorders, the middle nests the block under a heading or list item.
 *
 * The transaction carries `blockMoveEffect`, so the annotation highlight plugin
 * can skip its generic change mapping and let the owner re-anchor annotation
 * ranges deterministically from the move plan.
 */
import { EditorView, GutterMarker, gutter } from '@codemirror/view';
import { RangeSetBuilder, StateEffect, type Extension, RangeSet } from '@codemirror/state';
import { BlockIndex, planBlockMove, type DocBlock, type DropMode, type MovePlan } from './block-drag';

export interface BlockDragOptions {
    /** Only the main Markdown editor of a note should expose handles. */
    isEnabled(view: EditorView): boolean;
    /** Called after the move transaction was applied. */
    onMove(plan: MovePlan, view: EditorView): void;
    onMessage?(message: string, view: EditorView): void;
}

export const blockMoveEffect = StateEffect.define<MovePlan>();

/** Applies a planned move as one undoable transaction. */
export function dispatchBlockMove(view: EditorView, plan: MovePlan): void {
    view.dispatch({
        changes: plan.edits,
        selection: { anchor: plan.newStart },
        effects: blockMoveEffect.of(plan),
        scrollIntoView: true,
    });
}

class SnapshotCache {
    private readonly indexes = new WeakMap<EditorView['state']['doc'], BlockIndex>();

    get(view: EditorView): BlockIndex {
        const doc = view.state.doc;
        let index = this.indexes.get(doc);
        if (!index) {
            index = new BlockIndex(doc.toString());
            this.indexes.set(doc, index);
        }
        return index;
    }
}

class DragHandle extends GutterMarker {
    constructor(
        private readonly view: EditorView,
        private readonly block: DocBlock,
        private readonly options: BlockDragOptions,
        private readonly cache: SnapshotCache,
    ) { super(); }

    eq(other: GutterMarker): boolean {
        return other instanceof DragHandle
            && other.block.startLine === this.block.startLine
            && other.block.kind === this.block.kind;
    }

    toDOM(): HTMLElement {
        const handle = createDiv();
        handle.className = 'mt-drag-handle';
        handle.dataset.mtBlockStart = String(this.block.startLine);
        handle.setAttribute('role', 'button');
        handle.setAttribute('aria-label', `拖动以移动这段内容：${this.block.kind === 'heading' ? '标题' : '内容'}`);
        handle.title = '拖动移动此段，拖到标题或列表项中间可调整层级';
        handle.textContent = '⠿';
        handle.addEventListener('pointerdown', event => {
            const block = this.cache.get(this.view).at(this.block.startLine);
            if (block.startLine === this.block.startLine) startDrag(this.view, block, event, this.options, this.cache);
        });
        return handle;
    }
}

function buildMarkers(view: EditorView, options: BlockDragOptions, cache: SnapshotCache): RangeSet<GutterMarker> {
    const builder = new RangeSetBuilder<GutterMarker>();
    const index = cache.get(view);
    const doc = view.state.doc;
    let nextLine = 1;
    for (const range of view.visibleRanges) {
        let line = Math.max(nextLine, doc.lineAt(range.from).number);
        const last = doc.lineAt(range.to).number;
        while (line <= last) {
            const block = index.at(line - 1);
            if (block.startLine === line - 1 && block.kind !== 'other') {
                const from = doc.line(line).from;
                builder.add(from, from, new DragHandle(view, block, options, cache));
            }
            line = block.kind === 'code' || block.kind === 'table' ? Math.max(line + 1, block.endLine + 2) : line + 1;
        }
        nextLine = line;
    }
    return builder.finish();
}

interface DropTarget {
    block: DocBlock;
    mode: DropMode;
    line: number;
}

function startDrag(view: EditorView, block: DocBlock, event: PointerEvent, options: BlockDragOptions, cache: SnapshotCache): void {
    if ((event.pointerType === 'mouse' && event.button !== 0) || !event.isPrimary || view.composing) return;
    const owner = view.dom.ownerDocument;
    const windowRef = owner.defaultView;
    if (!windowRef || view.dom.classList.contains('mt-drag-active')) return;
    const win = windowRef;
    event.preventDefault();
    event.stopPropagation();

    const doc = view.state.doc;
    const index = cache.get(view);
    const scroller = view.scrollDOM;
    const indicator = createDiv();
    indicator.className = 'mt-drop-indicator';
    indicator.hidden = true;
    view.dom.appendChild(indicator);
    view.dom.classList.add('mt-drag-active');
    owner.body.classList.add('mt-drag-cursor');

    let pointerY = event.clientY;
    let moved = false;
    let frame: number | null = null;
    let previousTime = 0;
    const matches = (pointer: PointerEvent) => pointer.pointerId === event.pointerId;
    const track = (pointer: PointerEvent) => {
        pointerY = pointer.clientY;
        moved ||= Math.hypot(pointer.clientX - event.clientX, pointerY - event.clientY) >= 3;
    };
    const valid = () => view.dom.isConnected && view.state.doc === doc;

    const update = (time: number) => {
        frame = null;
        if (!valid()) { finish(false); return; }
        const bounds = scroller.getBoundingClientRect();
        const documentTop = view.documentTop;
        const target = resolveTarget(view, block, pointerY, index, documentTop);
        if (target) positionIndicator(view, indicator, target, documentTop, bounds);
        else indicator.hidden = true;

        const edge = Math.min(50, bounds.height / 3);
        const strength = edge > 0 ? Math.max(-1, Math.min(1,
            pointerY < bounds.top + edge ? (pointerY - bounds.top - edge) / edge :
                pointerY > bounds.bottom - edge ? (pointerY - bounds.bottom + edge) / edge : 0)) : 0;
        const elapsed = previousTime ? Math.min(32, time - previousTime) : 16;
        previousTime = time;
        if (strength) {
            const current = scroller.scrollTop;
            const delta = Math.sign(strength) * Math.max(1, Math.round(Math.abs(strength) * elapsed * 1.25));
            scroller.scrollTop = current + delta;
            if (scroller.scrollTop !== current) schedule();
        }
    };

    const schedule = () => {
        if (moved && frame === null) frame = win.requestAnimationFrame(update);
    };
    const pointerMove = (moveEvent: PointerEvent) => {
        if (!matches(moveEvent)) return;
        track(moveEvent);
        moveEvent.preventDefault();
        schedule();
    };
    const pointerUp = (upEvent: PointerEvent) => {
        if (!matches(upEvent)) return;
        track(upEvent);
        upEvent.preventDefault();
        finish(moved);
    };
    const pointerCancel = (cancelEvent: PointerEvent) => {
        if (matches(cancelEvent)) finish(false);
    };
    const keyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key !== 'Escape') return;
        keyEvent.preventDefault();
        finish(false);
    };
    const blur = () => finish(false);

    function finish(commit: boolean) {
        win.removeEventListener('pointermove', pointerMove, true);
        win.removeEventListener('pointerup', pointerUp, true);
        win.removeEventListener('pointercancel', pointerCancel, true);
        win.removeEventListener('keydown', keyDown, true);
        win.removeEventListener('blur', blur);
        scroller.removeEventListener('scroll', schedule);
        if (frame !== null) win.cancelAnimationFrame(frame);
        indicator.remove();
        view.dom.classList.remove('mt-drag-active');
        owner.body.classList.remove('mt-drag-cursor');
        if (!commit || !valid()) return;
        const target = resolveTarget(view, block, pointerY, index, view.documentTop);
        if (!target) return;
        const plan = planBlockMove(index.source, block, target.block, target.mode, index);
        if (!plan) {
            options.onMessage?.('新的位置与当前位置相同。', view);
            return;
        }
        dispatchBlockMove(view, plan);
        options.onMove(plan, view);
        view.focus();
    }

    win.addEventListener('pointermove', pointerMove, true);
    win.addEventListener('pointerup', pointerUp, true);
    win.addEventListener('pointercancel', pointerCancel, true);
    win.addEventListener('keydown', keyDown, true);
    win.addEventListener('blur', blur);
    scroller.addEventListener('scroll', schedule, { passive: true });
}

function resolveTarget(view: EditorView, moving: DocBlock, y: number, index: BlockIndex, top: number): DropTarget | null {
    const height = y - top;
    const hit = view.lineBlockAtHeight(height);
    const line = view.state.doc.lineAt(hit.from).number - 1;
    if (line >= moving.startLine && line <= moving.endLine) return null;
    const block = index.at(line);
    const ratio = (height - hit.top) / Math.max(6, hit.height);
    if (block.kind !== 'other') {
        if (block.startLine >= moving.startLine && block.startLine <= moving.endLine) return null;
        const canNest = block.kind === 'heading' || block.kind === 'list';
        const mode = canNest && ratio >= 0.32 && ratio <= 0.68 ? 'child' :
            ratio < (canNest ? 0.32 : 0.5) ? 'before' : 'after';
        return { block, mode, line };
    }
    if (index.lines[line].trim()) return null;

    // Snap an empty line to the closest block boundary on either side.
    const directions = ratio <= 0.5 ? [-1, 1] : [1, -1];
    for (let distance = 1; distance <= 3; distance++) {
        for (const direction of directions) {
            const near = line + distance * direction;
            if (near < 0 || near >= index.lines.length || (near >= moving.startLine && near <= moving.endLine)) continue;
            const adjacent = index.at(near);
            if (adjacent.kind !== 'other' && (adjacent.startLine < moving.startLine || adjacent.startLine > moving.endLine)) {
                return { block: adjacent, mode: direction < 0 ? 'after' : 'before', line: near };
            }
        }
    }
    return null;
}

function positionIndicator(view: EditorView, indicator: HTMLElement, target: DropTarget, top: number, bounds: DOMRect): void {
    const child = target.mode === 'child';
    const line = child ? target.line : target.mode === 'before' ? target.block.startLine : target.block.endLine;
    const from = view.state.doc.line(line + 1).from;
    const geometry = view.lineBlockAt(from);
    const host = view.dom.getBoundingClientRect();
    const edge = top + (target.mode === 'after' ? geometry.bottom : geometry.top);
    const markerTop = Math.max(bounds.top, Math.min(bounds.bottom - (child ? 22 : 2), edge));
    const left = child ? Math.max(0, (view.coordsAtPos(from)?.left ?? host.left) - host.left + 18) : 0;
    const className = 'mt-drop-indicator mt-drop-' + target.mode;
    const topStyle = markerTop - host.top + 'px';
    const leftStyle = left + 'px';
    if (indicator.className !== className) indicator.className = className;
    if (indicator.style.top !== topStyle) indicator.style.top = topStyle;
    if (indicator.style.left !== leftStyle) indicator.style.left = leftStyle;
    if (indicator.hidden) indicator.hidden = false;
}

export function blockDragExtension(options: BlockDragOptions): Extension {
    const cache = new SnapshotCache();
    const markers = new WeakMap<EditorView, { index: BlockIndex; ranges: string; set: RangeSet<GutterMarker> }>();
    return gutter({
        class: 'mt-drag-gutter',
        markers(view) {
            if (!options.isEnabled(view)) return RangeSet.empty;
            const index = cache.get(view);
            const ranges = view.visibleRanges.map(range => range.from + ':' + range.to).join(',');
            const cached = markers.get(view);
            if (cached?.index === index && cached.ranges === ranges) return cached.set;
            const set = buildMarkers(view, options, cache);
            markers.set(view, { index, ranges, set });
            return set;
        },
    });
}
