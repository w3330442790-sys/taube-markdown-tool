import { Prec, RangeSetBuilder, StateField, type Text } from '@codemirror/state';
import { isolateHistory } from '@codemirror/commands';
import { Decoration, EditorView, keymap, type DecorationSet } from '@codemirror/view';
import { BlockIndex, indentWidthOf, planListIndentAfterAnnotation } from './block-drag';

const outsideAnnotation = Decoration.line({ class: 'taube-after-list-annotation' });

function annotationDecorations(doc: Text): DecorationSet {
    const source = doc.toString();
    if (!/\n[ \t]*>/.test(source)) return Decoration.none;

    const index = new BlockIndex(source);
    const ranges = new RangeSetBuilder<Decoration>();
    for (const { owner, first, after } of index.listAnnotations()) {
        const indent = indentWidthOf(index.lines[owner]);
        const annotationLine = Decoration.line({
            class: 'taube-list-annotation',
            attributes: { style: '--taube-list-annotation-indent: ' + indent },
        });
        for (let line = first; line < after; line++) {
            const from = doc.line(line + 1).from;
            ranges.add(from, from, annotationLine);
        }
        for (let line = after; line < index.lines.length; line++) {
            const text = index.lines[line];
            if (!text.trim() || /^[ \t]*>/.test(text) || index.isFenced(line)) break;
            const from = doc.line(line + 1).from;
            ranges.add(from, from, outsideAnnotation);
        }
    }
    return ranges.finish();
}

const annotationState = StateField.define<DecorationSet>({
    create: state => annotationDecorations(state.doc),
    update: (value, transaction) => transaction.docChanged ? annotationDecorations(transaction.newDoc) : value,
    provide: field => EditorView.decorations.from(field),
});

export const listAnnotationExtension = [
    annotationState,
    Prec.highest(keymap.of([{
        key: 'Enter',
        run(view) {
            const { doc, selection } = view.state;
            if (view.composing || selection.ranges.length !== 1 || !selection.main.empty) return false;
            const line = doc.lineAt(selection.main.head);
            const prefix = /^[ \t]*(?:>[ \t]?)+/.exec(line.text)?.[0];
            if (!prefix || selection.main.head < line.from + prefix.length) return false;
            const index = new BlockIndex(doc.toString());
            const lineNumber = line.number - 1;
            let first = lineNumber;
            while (first > 0 && /^[ \t]*>/.test(index.lines[first - 1])) first--;
            let ownerLine = first - 1;
            while (ownerLine >= 0 && !index.lines[ownerLine].trim()) ownerLine--;
            const annotation = index.listAnnotationAt(ownerLine);
            if (!annotation || lineNumber >= annotation.after) return false;

            if (!line.text.slice(prefix.length).trim()) {
                const endOfOuterPrefix = line.from + prefix.lastIndexOf('>');
                view.dispatch({
                    changes: { from: endOfOuterPrefix, to: line.to },
                    selection: { anchor: endOfOuterPrefix },
                    userEvent: 'input.type',
                    scrollIntoView: true,
                });
                return true;
            }

            const insert = '\n' + prefix;
            const at = selection.main.head;
            view.dispatch({
                changes: { from: at, insert },
                selection: { anchor: at + insert.length },
                userEvent: 'input.type',
                scrollIntoView: true,
            });
            return true;
        },
    }, {
        key: 'Tab',
        run(view) {
            const { doc, selection } = view.state;
            if (view.composing || selection.ranges.length !== 1 || !selection.main.empty) return false;
            const line = doc.lineAt(selection.main.head);
            if (!/^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/.test(line.text)) return false;
            const index = new BlockIndex(doc.toString());
            const edits = planListIndentAfterAnnotation(index, line.number - 1);
            if (!edits?.length) return false;
            const changes = view.state.changes(edits);
            view.dispatch({
                changes,
                selection: { anchor: changes.mapPos(selection.main.head, 1) },
                annotations: isolateHistory.of('full'),
                userEvent: 'input.indent',
            });
            return true;
        },
    }])),
];

function splitParagraphAfterMarkedLines(paragraph: HTMLElement, markedLines: number): DocumentFragment | null {
    const doc = paragraph.ownerDocument;
    const walker = doc.createTreeWalker(paragraph, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    const start = doc.createRange();
    const remainder = doc.createRange();
    let seenBreak = false;

    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.nodeName === 'BR') {
            seenBreak = true;
            if (--markedLines !== 0) continue;
            start.setStartBefore(node);
            const next = node.nextSibling;
            if (next?.nodeType === Node.TEXT_NODE && next.textContent?.startsWith('\n')) remainder.setStart(next, 1);
            else remainder.setStartAfter(node);
            break;
        }
        if (node.nodeType !== Node.TEXT_NODE) continue;
        const text = node.textContent ?? '';
        // Obsidian can emit a newline text node immediately after each <br>.
        for (let i = seenBreak && text.startsWith('\n') ? 1 : 0; i < text.length; i++) {
            if (text[i] !== '\n' || --markedLines !== 0) continue;
            start.setStart(node, i);
            remainder.setStart(node, i + 1);
            break;
        }
        if (markedLines === 0) break;
        seenBreak = false;
    }

    if (markedLines !== 0) return null;
    const end = paragraph.childNodes.length;
    remainder.setEnd(paragraph, end);
    if (!remainder.toString().trim()) return null;
    const contents = remainder.extractContents();
    start.setEnd(paragraph, paragraph.childNodes.length);
    start.deleteContents();
    return contents;
}

/** Keep lazy paragraph continuations outside list annotations in reading view. */
export function separateListAnnotationText(root: HTMLElement, source: string, firstLine: number, lastLine: number): void {
    if (!root.querySelector('li[data-line] > blockquote')) return;

    const index = new BlockIndex(source);
    const items = new Map(Array.from(root.querySelectorAll<HTMLElement>('li[data-line]'), item => [Number(item.dataset.line), item]));
    for (const { owner, first, after } of index.listAnnotations()) {
        if (owner < firstLine || owner > lastLine || !index.lines[after]?.trim()) continue;
        // Blocks and explicit HTML breaks do not have a one-to-one paragraph line mapping.
        const lines = index.lines.slice(first, after).map(line => line.replace(/^[ \t]*>[ \t]?/, ''));
        if (lines.some(line => !line.trim() || /^(?:[ \t]{4}|[>\x60~#]|[-+*][ \t]|\d+[.)][ \t])|</.test(line))) continue;

        const listItem = items.get(owner - firstLine);
        if (!listItem) continue;
        const quote = listItem.querySelector(':scope > blockquote');
        const paragraph = quote?.firstElementChild;
        if (!quote || quote.children.length !== 1 || !(paragraph instanceof HTMLElement) || paragraph.tagName !== 'P') continue;

        const contents = splitParagraphAfterMarkedLines(paragraph, lines.length);
        if (!contents) continue;
        const afterQuote = listItem.createEl('p');
        afterQuote.append(contents);
        quote.after(afterQuote);
    }
}
