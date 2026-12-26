import { TextFormats } from '../src/text-formats';
import { DraftStore } from '../src/enhancements';
import SideNote from '../artifacts/main-selection-test';
import { CommentManager } from '../src/commentManager';
import { EditorView } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { MarkdownView, TFile } from 'obsidian';

const w = window as any;
w.notices = [];
w.selectionSetup = (auto = true, quick = false) => {
    w.selectionCM?.destroy();
    document.body.replaceChildren();
    const note = new TFile('selection.md');
    const markdown = new MarkdownView(); markdown.file = note;
    const leaf = { view: markdown };
    const app: any = {
        workspace: { getActiveFile: () => note, iterateAllLeaves: (fn: any) => fn(leaf), getLeavesOfType: () => [] },
        loadLocalStorage: (key: string) => JSON.parse(localStorage.getItem(key) ?? 'null'),
        saveLocalStorage: (key: string, value: unknown) => localStorage.setItem(key, JSON.stringify(value)),
    };
    const plugin: any = new SideNote(app, { id: 'side-comments-origin' });
    const adapter = {
        write: async (_path: string, data: string) => localStorage.setItem('formats', data),
        read: async () => localStorage.getItem('formats'),
        exists: async () => !!localStorage.getItem('formats'),
    };
    plugin.formats = new TextFormats(adapter as any, 'formats', () => { throw Error('save failed'); });
    plugin.toolSettings = { enableSelectionToolbar: auto, highlightColor: '#ffc800', highlightOpacity: .2 };
    plugin.comments = [{ filePath: note.path, selectedText: '重点原文', comment: '保留批注正文', timestamp: 123, selectedTextHash: 'hash', absoluteFrom: 0, absoluteTo: 4, startLine: 0, startChar: 0, endLine: 0, endChar: 4, markType: 'highlight', color: '#ffc800' }];
    plugin.commentManager = new CommentManager(plugin.comments);
    plugin.editComment = async (timestamp: number, body: string, color: string, type: any) => {
        plugin.commentManager.editComment(timestamp, body, color, type);
        plugin.hideSelectionToolbars();
    };
    if (quick) {
        markdown.editor = {} as any;
        plugin.toolSettings.showHighlights = true;
        plugin.drafts = new DraftStore(localStorage, 'quick-test');
        plugin.activateViewAndHighlightComment = async (id: number) => { w.lastLocated = id; };
        plugin.registerDomEvent = (target: EventTarget, name: string, callback: EventListener, opts: any) => target.addEventListener(name, callback, opts);
        plugin.registerReadingViewInteractions();
        plugin.registerSelectionToolbarDismissal();
        plugin.saveCommentsForSingleFile = async () => {};
        plugin.refreshViews = () => {};
        plugin.scheduleRenderedTableHighlights = () => {};
        plugin.applyRenderedTableHighlights = () => {};
    }
    const cm = new EditorView({ parent: document.body, state: EditorState.create({ doc: '重点原文 后续内容', extensions: [plugin.createSelectionToolbarPlugin(), quick ? plugin.createHighlightPlugin() : []] }) });
    markdown.containerEl.appendChild(cm.dom); document.body.appendChild(markdown.containerEl);
    markdown.editor = { cm, getValue: () => cm.state.doc.toString() } as any;
    if (quick) plugin.refreshEditorDecorations();
    cm.focus(); cm.dispatch({ selection: { anchor: 0, head: 4 } });
    w.selectionPlugin = plugin; w.selectionCM = cm;
    w.openSelectionTools = () => plugin.openSelectionToolbar(markdown.editor);
};
