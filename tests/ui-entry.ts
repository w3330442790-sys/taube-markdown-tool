import SideNote, { SideNoteView, CommentModal } from '../artifacts/main-test';
import { CommentManager, mapCommentChange } from '../src/commentManager';
import { ChangeSet } from '@codemirror/state';
import { DraftStore } from '../src/enhancements';
import { TFile, MarkdownView, Platform } from 'obsidian';
import { parseMarkdownDoc, syncMarkdownDoc, writeMarkdownDoc, migrateMarkdownMetadata } from '../vendor/personal-mindmap/src/fusion/markdown';

import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import { listAnnotationExtension, restoreQuoteLevels, separateListAnnotationText } from '../src/list-annotations';

(window as any).listAnnotationTest = (source: string, readingHtml: string) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const editor = new EditorView({ doc: source, parent: host, extensions: [listAnnotationExtension] });
    const reading = document.createElement('div');
    reading.innerHTML = readingHtml;
    separateListAnnotationText(reading, source, 1, source.split('\n').length - 1);
    restoreQuoteLevels(reading, source);
    restoreQuoteLevels(reading, source);
    const result = {
        levels: Array.from(reading.querySelectorAll('p'), p => [p.closest('blockquote') ? 2 : 1, p.textContent?.replace(/\s/g, '')]),
        link: reading.querySelector('a')?.getAttribute('href'),
        document: editor.state.doc.toString(),
        outside: Array.from(host.querySelectorAll('.taube-after-list-annotation'), el => el.textContent),
        annotationLevels: Array.from(host.querySelectorAll<HTMLElement>('.taube-list-annotation'), el => el.style.getPropertyValue('--taube-list-annotation-indent')),
        quote: reading.querySelector('blockquote')?.textContent?.trim(),
        following: reading.querySelector('blockquote + p')?.textContent?.trim(),
        nextItem: reading.querySelectorAll('li')[1]?.textContent,
    };
    editor.destroy();
    host.remove();
    return result;
};

const w = window as any;
w.markdownSync={parseMarkdownDoc,syncMarkdownDoc,writeMarkdownDoc,migrateMarkdownMetadata};
w.mapCommentChange=mapCommentChange;w.ChangeSet=ChangeSet;
w.notices = [];
w.setup = async (mobile = false) => {
    w.plugin?.onunload();
    w.noticeRecords = [];
    document.body.replaceChildren(); document.body.className = mobile ? 'is-mobile' : '';
    (Platform as any).isMobile = mobile;
    const files = new Map<string, string>(); const writes: string[] = [];
    const note = new TFile('note.md');
    const text = '# 章节\n甲方证 原文\n乙方证\n新选原文';
    let from = 5, to = 8;
    const editor: any = { getValue: () => text, getSelection: () => text.slice(from, to), getCursor: (which: string) => {
        const offset = which === 'from' ? from : to; const lines = text.slice(0, offset).split('\n'); return { line: lines.length - 1, ch: lines.at(-1)!.length };
    }, posToOffset: (p: any) => text.split('\n').slice(0, p.line).reduce((n, line) => n + line.length + 1, 0) + p.ch,
    setSelection: () => {}, scrollIntoView: () => {}, focus: () => {} };
    const markdownView = new MarkdownView(); markdownView.file = note; markdownView.editor = editor;
    const sourceLeaf: any = { view: markdownView, openFile: async () => {} };
    const app: any = { loadLocalStorage: (key: string) => JSON.parse(localStorage.getItem(key) || 'null'), saveLocalStorage: (key: string, value: unknown) => localStorage.setItem(key, JSON.stringify(value)), vault: { configDir: '.obsidian', getName: () => 'synthetic', getAbstractFileByPath: (path: string) => path === 'note.md' ? note : null,
        read: async () => text, createFolder: async () => {}, adapter: { exists: async (p: string) => p === 'side-note-data' || files.has(p),
            read: async (p: string) => { if (!files.has(p)) throw Error('missing'); return files.get(p); },
            write: async (p: string, data: string) => { if (w.failWrite) throw Error('simulated disk failure'); writes.push(p); files.set(p, data); },
            list: async (p: string) => ({ files: Array.from(files.keys()).filter(x => x.startsWith(p + '/')), folders: [] }), rename: async (from: string, to: string) => { if (!files.has(from)) throw Error('missing rename source'); if (files.has(to)) throw Error('rename destination exists'); files.set(to, files.get(from)!); files.delete(from); }, remove: async (p: string) => { files.delete(p); } } },
        workspace: { getActiveFile: () => note, getLeaf: () => sourceLeaf, iterateAllLeaves: (fn: any) => { fn(sourceLeaf); },
            getLeavesOfType: () => [{ view: w.view }], setActiveLeaf: () => {}, revealLeaf: async () => {} } };
    const plugin: any = new SideNote(app, { id: 'side-comments-origin' });
    plugin.toolSettings = { commentSortOrder: 'position', highlightColor: '#FFC800', highlightOpacity: .2, commentsDataFolder: 'side-note-data', markdownFolder: 'side-note-comments' };
    const c = (n: number, overrides: any = {}) => ({ filePath: 'note.md', selectedText: n === 1 ? '甲方证' : '乙方证', comment: `批注${n}`, timestamp: n,
        selectedTextHash: 'hash', startLine: n, startChar: 0, endLine: n, endChar: 3, color: '#ec4899', markType: 'underline', ...overrides });
    plugin.comments = [c(1, { absoluteFrom: 5, absoluteTo: 8 }), c(2), c(3, { markType: 'highlight', color: '#f59e0b', isOrphaned: true }), c(4, { markType: undefined, color: undefined })];
    plugin.commentManager = new CommentManager(plugin.comments);
    plugin.drafts = new DraftStore(localStorage, 'synthetic');
    plugin.refreshEditorDecorations = () => {}; plugin.scheduleRenderedTableHighlights = () => {};
    plugin.renderCommentContent = async (content: string, el: HTMLElement) => { await Promise.resolve(); el.textContent = content; };
    w.plugin = plugin; w.files = files; w.writes = writes; w.editor = editor; w.setSelection = (a: number, b: number) => { from = a; to = b; }; w.noteText = text;
    w.view = new SideNoteView({ app } as any, plugin, note);
    const jump = w.view.jumpToComment.bind(w.view);
    w.view.jumpToComment = async (comment: any) => { w.lastJump = comment.timestamp; };
    w.realJump = jump;
    w.view.renderView();
    w.openEdit = (index = 0) => { w.modal = new CommentModal(app, plugin, { mode: 'edit', comment: plugin.comments[index] }); w.modal.open(); };
    w.openAdd = (start = 5, selectedText = '甲方证') => { w.modal = new CommentModal(app, plugin, { mode: 'add', filePath: 'note.md', selectedText, anchorFrom: start, anchorTo: start + selectedText.length, onSubmitAdd: async (body: string, color: string, markType: any) => plugin.addComment(c(100 + start, { selectedText, comment: body, color, markType })) }); w.modal.open(); };
    w.openTableAnnotation = async () => {
        const source = '| 列 |\n| --- |\n| 第一张表 |\n\n| 列 |\n| --- |\n| 目标文字 |';
        const tableStart = source.lastIndexOf('| 列 |');
        let cellEditor!: EditorView;
        // Model Obsidian's viewport with only the second table mounted as a widget.
        const outer = new EditorView({
            doc: source,
            parent: document.body,
            extensions: EditorView.decorations.of(Decoration.set([
                Decoration.replace({ block: true, widget: new class extends WidgetType {
                    toDOM() {
                        const widget = document.createElement('div');
                        widget.className = 'cm-table-widget';
                        widget.innerHTML = '<table><tr><th>列</th></tr><tr><td><div class="table-cell-wrapper">目标文字</div></td></tr></table>';
                        cellEditor = new EditorView({ doc: '目标文字', selection: { anchor: 0, head: 2 }, parent: widget.querySelector('td')! });
                        return widget;
                    }
                }() }).range(tableStart, source.length)
            ])),
        });
        editor.cm = outer;
        editor.getValue = () => outer.state.doc.toString();
        plugin.toolSettings.showHighlights = true;
        w.renderTableAnnotation = () => {
            cellEditor.destroy();
            plugin.applyRenderedTableHighlights(outer);
            const marked = outer.dom.querySelector('.sidenote-table-highlight')?.textContent;
            outer.destroy();
            return marked;
        };
        await plugin.handleAddCommentFromEditorView(cellEditor, 'underline');
        return source.indexOf('目标文字');
    };
};
