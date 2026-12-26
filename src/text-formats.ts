import type { ViewUpdate } from '@codemirror/view';
import type { Text } from '@codemirror/state';
import type { Comment } from './commentManager';
import type { DataAdapter } from 'obsidian';

type Style = NonNullable<Comment['markType']>;
export interface Format {
    filePath: string;
    from: number;
    to: number;
    text: string;
    startLine: number;
    startChar: number;
    endLine: number;
    endChar: number;
    style: Exclude<Style, 'none'>;
    color: string;
}

function range(doc: Text, from: number, to: number) {
    const a = doc.lineAt(from), b = doc.lineAt(to);
    return { from, to, text: doc.sliceString(from, to), startLine: a.number - 1, startChar: from - a.from, endLine: b.number - 1, endChar: to - b.from };
}

// Independent of the annotation database. Only the renderer needs a common range shape.
export class TextFormats {
    items: Format[] = [];
    private pending = Promise.resolve();
    private writable = true;
    constructor(private adapter: DataAdapter, private path: string, private onFailure: () => void) {}

    async load() {
        try {
            if (!await this.adapter.exists(this.path)) return;
            const data: unknown = JSON.parse(await this.adapter.read(this.path));
            if (!Array.isArray(data) || !data.every((f: Format) => typeof f?.filePath === 'string' &&
                typeof f.text === 'string' && f.to > f.from && f.text.length === f.to - f.from &&
                [f.from,f.to,f.startLine,f.startChar,f.endLine,f.endChar].every(n => Number.isSafeInteger(n) && n >= 0) &&
                ['text-color','bold','underline','strikethrough','highlight'].includes(f.style) && /^#[a-f0-9]{6}$/i.test(f.color))) throw Error();
            this.items = data as Format[];
        } catch { this.writable = false; this.onFailure(); }
    }

    private save() {
        if (!this.writable) { this.onFailure(); return; }
        this.pending = this.pending.then(() => this.adapter.write(this.path, JSON.stringify(this.items))).catch(this.onFailure);
    }

    rename(oldPath: string, path: string) {
        let changed = false;
        for (const item of this.items) {
            if (item.filePath === oldPath || item.filePath.startsWith(oldPath + '/')) {
                item.filePath = path + item.filePath.slice(oldPath.length);
                changed = true;
            }
        }
        if (changed) this.save();
    }

    apply(filePath: string, doc: Text, from: number, to: number, style: Style, color: string) {
        if (!this.writable) { this.onFailure(); return; }
        if (from >= to || !/^#[a-f0-9]{6}$/i.test(color)) return;
        const next: Format[] = [];
        let toggle = false;
        for (const f of this.items) {
            if (f.filePath !== filePath || f.to <= from || f.from >= to || (style !== 'none' && f.style !== style)) {
                next.push(f);
                continue;
            }
            if (f.to > doc.length || doc.sliceString(f.from, f.to) !== f.text) continue;
            if (style !== 'highlight' && style !== 'text-color' && f.from <= from && f.to >= to) toggle = true;
            if (f.from < from) next.push({ ...f, ...range(doc, f.from, from) });
            if (f.to > to) next.push({ ...f, ...range(doc, to, f.to) });
        }
        if (style !== 'none' && !toggle) next.push({ filePath, ...range(doc, from, to), style, color });
        this.items = next;
        this.save();
    }

    convert(filePath: string, from?: number, to?: number) {
        const keep = this.items.filter(f => f.filePath !== filePath || f.from !== from || f.to !== to || f.style === 'text-color');
        if (keep.length !== this.items.length) { this.items = keep; this.save(); }
    }

    map(path: string, update: ViewUpdate, moved?: (from: number, to: number) => { from: number; to: number } | null | undefined) {
        const before = update.startState.doc, after = update.state.doc;
        let changed = false;
        this.items = this.items.filter(f => {
            if (f.filePath !== path || f.to > before.length || before.sliceString(f.from, f.to) !== f.text) return true;
            const mapped = moved?.(f.from, f.to);
            const from = mapped?.from ?? update.changes.mapPos(f.from, 1);
            const to = mapped?.to ?? update.changes.mapPos(f.to, -1);
            if (from === f.from && to === f.to && before.lineAt(from).from === after.lineAt(from).from &&
                after.lineAt(from).number === f.startLine + 1 && after.sliceString(from, to) === f.text) return true;
            changed = true;
            if (from >= to) return false;
            Object.assign(f, range(after, from, to));
            return true;
        });
        if (changed) this.save();
    }

    private ids = new WeakMap<Format, number>();
    private nextId = 0;
    lookup(id: number) {
        const f = this.items.find(item => this.ids.get(item) === id);
        return f && this.display(f.filePath).find(mark => mark.timestamp === -1 - id);
    }

    display(path: string): Comment[] {
        const result: Comment[] = [];
        this.items.forEach(f => {
            if (f.filePath !== path) return;
            let i = this.ids.get(f);
            if (i === undefined) { i = this.nextId++; this.ids.set(f, i); }
            result.push({ filePath: path, startLine: f.startLine, startChar: f.startChar, endLine: f.endLine, endChar: f.endChar,
                absoluteFrom: f.from, absoluteTo: f.to, selectedText: f.text, markType: f.style, color: f.color,
                timestamp: -1-i, selectedTextHash: '', comment: '' });
        });
        return result;
    }
}
