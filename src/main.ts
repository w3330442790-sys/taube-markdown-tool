import { TextFormats } from './text-formats';
import { Text as FormatDocument } from '@codemirror/state';
import { ItemView, WorkspaceLeaf, TFile, TFolder, App, MarkdownView, Notice, ViewStateResult, Setting, PluginSettingTab, MarkdownRenderer, setIcon, Component, normalizePath, Platform, Editor } from "obsidian";
import { Comment, CommentManager, sourceFingerprint, mapCommentChange } from "./commentManager";
import { mapSyncRange, mapSyncRangeAfterWhitespaceDeletion, repairMindmapMarkdown, type SourceSpan } from '../vendor/personal-mindmap/src/fusion/markdown';
import MindmapPluginBase from "../vendor/personal-mindmap/src/obsidian/main";
import type { SourceTextMark } from '../vendor/personal-mindmap/src/fusion/text-marks';
import { registerMindmapBridges } from './mindmap-bridge';
import { loadExcelTool, standaloneExcelToolEnabled } from './excel-tool';
import type { Plugin } from 'obsidian';
import { Modal } from 'obsidian';
import { filterComments, navigation, rebindComment, restoreComment, draftKey, DraftStore, Draft, Preferences, CommentFilter } from './enhancements';
import { MarkdownPostProcessorContext, MarkdownRenderChild } from "obsidian";
import { Menu } from 'obsidian';
import type { MenuItem } from 'obsidian';
import { exportNoteToDocx } from "./wordExporter";
import { EditorView, Decoration, DecorationSet, ViewPlugin, ViewUpdate, hoverTooltip } from "@codemirror/view";
import { RangeSetBuilder, SelectionRange, StateEffect } from "@codemirror/state";
import type { Text as EditorText } from "@codemirror/state";
import { generateBinaryHash, generateHash } from "./hash";
import { ANNOTATION_COLOR_PRESETS, DEFAULT_ANNOTATION_COLOR, DEFAULT_FONT_COLOR, annotationColorLabel, markPresentation } from './selection-tools';
import { addFontColorPicker } from './font-color-picker';
import { captureScrollTop, restoreScrollTop, type ScrollScroller } from './editor-viewport';
import { migrateLegacyData } from './legacy-data';
import { BlockIndex, mapPlanRange, planBlockMove, type MovePlan } from './block-drag';
import { blockDragExtension, blockMoveEffect, dispatchBlockMove } from './drag-handles';
import { MARKDOWN_TOOLBAR_COMMANDS, applyMarkdownCommand, mountMarkdownToolbar, refreshClozeToolbar, openMarkdownSearch, runMarkdownToolbarCommand } from './markdown-toolbar';
import { createClozeExtension, toggleCloze } from './cloze';
import { listAnnotationExtension, restoreQuoteLevels, separateListAnnotationText } from './list-annotations';
import { commentStorageBasename } from './comment-storage';
import { commitCommentFiles, recoverCommentFiles, CommentStorageCommitError } from './comment-storage-io';

// --- Helper Functions ---

const forceUpdateEffect = StateEffect.define<null>();
type CommentMarkType = NonNullable<Comment['markType']>;
class CommentConflictError extends Error {}
function commentEditVersion(comment: Comment): string {
    return JSON.stringify([comment.filePath, comment.selectedText, comment.comment, comment.color ?? null, comment.markType ?? null]);
}

interface CustomViewState extends Record<string, unknown> {
    filePath: string | null;
}

interface SideNoteSettings {
    commentSortOrder: "timestamp" | "position";
    showHighlights: boolean;
    markdownFolder: string;
    attachmentFolder: string;
    highlightColor: string;
    highlightOpacity: number;
    enableSelectionToolbar: boolean;
    enableMarkdownToolbar: boolean;
    enableBlockDrag: boolean;
    commentsDataFolder: string;
}

interface PluginData extends SideNoteSettings {
    comments?: Comment[];
    imageHashes: Record<string, string>;
}

interface GlobalSearchPlugin {
    openGlobalSearch(query: string): void;
}

interface InternalPlugins {
    getPluginById(id: string): { instance?: GlobalSearchPlugin } | undefined;
}

type AppWithInternalPlugins = App & { internalPlugins: InternalPlugins };

interface SettingsController {
    open(): void;
    openTabById?(id: string): void;
}

type AppWithSettings = App & { setting?: SettingsController };

interface PreviewSectionState {
    rendered?: boolean;
}

interface PreviewModeState {
    rerender(force: boolean): void;
    renderer?: {
        sections?: PreviewSectionState[];
        onRender?(): void;
    };
}

type EditorWithCodeMirror = Editor & { cm?: EditorView };

interface TableCellRange {
    start: number;
    end: number;
    contentStart: number;
    contentEnd: number;
}

interface TableBlock {
    startLine: number;
    endLine: number;
}

interface ReadingViewSectionState {
    sourcePath: string;
    sourceText: string;
    lineStart: number;
    lineEnd: number;
}

interface ReadingTextNodeRange {
    node: Text;
    start: number;
    end: number;
}

interface ReadingTextModel {
    text: string;
    nodes: ReadingTextNodeRange[];
}

class ReadingViewSectionChild extends MarkdownRenderChild {
    constructor(containerEl: HTMLElement, private readonly dispose: () => void) {
        super(containerEl);
    }

    onunload() {
        this.dispose();
    }
}

const DEFAULT_SETTINGS: SideNoteSettings = {
    commentSortOrder: "position",
    showHighlights: true,
    markdownFolder: "side-note-comments",
    attachmentFolder: "side-note-attachments",
    highlightColor: DEFAULT_ANNOTATION_COLOR,
    highlightOpacity: 0.2,
    enableSelectionToolbar: true,
    enableMarkdownToolbar: true,
    enableBlockDrag: true,
    commentsDataFolder: "side-note-data",
};

const SHORTCUT_COMMANDS = [
    { label: "加粗", commandName: "为选中内容添加加粗" },
    { label: "高亮", commandName: "为选中内容添加高亮" },
    { label: "批注", commandName: "为选中内容添加批注 (弹出输入框)" },
    { label: "下划线", commandName: "为选中内容添加下划线" },
    { label: "删除线", commandName: "为选中内容添加删除线" },
];

const MARK_TYPE_OPTIONS: Array<{ value: CommentMarkType; label: string; icon: string }> = [
    { value: "text-color", label: "文字颜色", icon: "baseline" },
    { value: "highlight", label: "高亮", icon: "highlighter" },
    { value: "underline", label: "下划线", icon: "underline" },
    { value: "strikethrough", label: "删除线", icon: "strikethrough" },
    { value: "bold", label: "加粗", icon: "bold" },
    { value: "none", label: "无标记（保留批注）", icon: "eraser" }
];

const ACTIVE_COMMENT_MODAL_KEY = '__sidenoteActiveCommentModal';
type SideNoteWindow = Window & { [ACTIVE_COMMENT_MODAL_KEY]?: CommentModal };

function getMarkTypeOption(markType?: Comment['markType']) {
    return MARK_TYPE_OPTIONS.find(option => option.value === (markType || "highlight")) || MARK_TYPE_OPTIONS[0];
}

// --- View Class ---


class SideNoteView extends ItemView {
    private file: TFile | null = null;
    private plugin: SideNote;
    private activeCommentTimestamp: number | null = null;
    private searchQuery: string = "";
    private allCollapsed: boolean = false;
    private optionsCollapsed = Platform.isMobile;
    private optionsStatusEl: HTMLElement | null = null;
    private activeActionMenu: HTMLElement | null = null;
    private activeActionMenuButton: HTMLElement | null = null;
    private renderGeneration = 0;
    private visibleComments: Comment[] = [];
    private navigationEl: HTMLElement | null = null;

    constructor(leaf: WorkspaceLeaf, plugin: SideNote, file: TFile | null = null) {
        super(leaf);
        this.plugin = plugin;
        this.file = file;
        try {
            const saved: unknown = this.app.loadLocalStorage('side-comments-origin:options-collapsed');
            if (typeof saved === 'boolean') this.optionsCollapsed = saved;
        } catch { /* Keep the platform default if local storage is unavailable. */ }
    }

    getViewType() { return "sidenote-view"; }
    getDisplayText() { return this.plugin.manifest.name + " · 批注"; }
    getIcon() { return "message-square"; }

    async onOpen() {
        await Promise.resolve();
        if (!this.file) {
            this.file = this.app.workspace.getActiveFile();
        }
        this.registerDomEvent(document, 'pointerdown', (event) => {
            const target = event.target as Node;
            if (this.activeActionMenu?.contains(target) || this.activeActionMenuButton?.contains(target)) return;
            this.closeActionMenu();
        }, { capture: true });
        this.registerDomEvent(document, 'scroll', () => this.closeActionMenu(), { capture: true });
        this.registerDomEvent(window, 'resize', () => this.closeActionMenu());
        this.renderView();
    }

    private closeActionMenu() {
        this.activeActionMenuButton?.setAttribute('aria-expanded', 'false');
        if (this.activeActionMenu) this.activeActionMenu.onkeydown = null;
        this.activeActionMenu?.remove();
        this.activeActionMenu = null;
        this.activeActionMenuButton = null;
    }

    private openActionMenu(menu: HTMLElement, button: HTMLElement) {
        if (this.activeActionMenu === menu) {
            this.closeActionMenu();
            return;
        }

        this.closeActionMenu();
        document.body.appendChild(menu);
        menu.addClass('visible', 'sidenote-action-menu-portal');
        this.activeActionMenu = menu;
        this.activeActionMenuButton = button;
        button.setAttribute('aria-expanded', 'true');
        menu.setAttribute('role', 'menu');

        const menuItems = Array.from(menu.querySelectorAll<HTMLButtonElement>('.sidenote-menu-option'));
        menuItems.forEach(item => item.setAttribute('role', 'menuitem'));
        menu.onkeydown = (event: KeyboardEvent) => {
            const currentIndex = menuItems.indexOf(document.activeElement as HTMLButtonElement);
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                const trigger = this.activeActionMenuButton;
                this.closeActionMenu();
                window.requestAnimationFrame(() => trigger?.focus({ preventScroll: true }));
                return;
            }
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            let nextIndex = currentIndex;
            if (event.key === 'Home') nextIndex = 0;
            else if (event.key === 'End') nextIndex = menuItems.length - 1;
            else if (event.key === 'ArrowDown') nextIndex = (Math.max(currentIndex, -1) + 1) % menuItems.length;
            else nextIndex = (currentIndex <= 0 ? menuItems.length : currentIndex) - 1;
            menuItems[nextIndex]?.focus({ preventScroll: true });
        };

        const buttonRect = button.getBoundingClientRect();
        const statusBar = document.querySelector('.status-bar');
        const statusBarRect = statusBar?.getBoundingClientRect();
        const safeBottom = statusBarRect && statusBarRect.height > 0
            ? Math.min(window.innerHeight - 8, statusBarRect.top - 8)
            : window.innerHeight - 8;
        const gap = 6;
        const menuWidth = menu.offsetWidth;
        const menuHeight = menu.offsetHeight;
        const left = Math.max(8, Math.min(buttonRect.right - menuWidth, window.innerWidth - menuWidth - 8));
        const belowTop = buttonRect.bottom + gap;
        const aboveTop = buttonRect.top - menuHeight - gap;
        const top = belowTop + menuHeight <= safeBottom
            ? belowTop
            : Math.max(8, Math.min(aboveTop, safeBottom - menuHeight));

        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;
        window.requestAnimationFrame(() => menuItems[0]?.focus({ preventScroll: true }));
    }

    async setState(state: CustomViewState, result: ViewStateResult): Promise<void> {
        if (state.filePath) {
            const file = this.app.vault.getAbstractFileByPath(state.filePath);
            if (file instanceof TFile) {
                this.file = file;
                this.renderView();
            }
        }
        await super.setState(state, result);
    }

    public updateActiveFile(file: TFile | null) {
        if (this.file?.path !== file?.path) this.activeCommentTimestamp = null;
        this.file = file;
        this.renderView();
    }

    public highlightComment(timestamp: number) {
        this.activeCommentTimestamp = timestamp;
        this.renderView(true);
    }

    private scrollCommentsList(container: HTMLElement, top: number) {
        const list = container.querySelector<HTMLElement>('.sidenote-comments-container');
        if (!list) return;
        list.style.removeProperty('padding-bottom');
        // Allow a card near the end of the note to reach the top of the viewport.
        const first = list.firstElementChild as HTMLElement;
        const last = list.lastElementChild as HTMLElement;
        top = Math.min(top, last.offsetTop - first.offsetTop);
        const wrapperStyle = getComputedStyle(container);
        const contentHeight = list.offsetHeight + parseFloat(wrapperStyle.paddingTop) + parseFloat(wrapperStyle.paddingBottom);
        const extra = Math.ceil(top + container.clientHeight - contentHeight);
        if (top > 0 && extra > 0) {
            const padding = parseFloat(getComputedStyle(list).paddingBottom);
            list.style.setProperty('padding-bottom', `${padding + extra}px`);
        }
        container.scrollTo({ top, behavior: 'instant' });
    }

    private alignComment(container: HTMLElement, card: HTMLElement) {
        const first = container.querySelector<HTMLElement>('.sidenote-comment-item');
        if (first) this.scrollCommentsList(container, card.offsetTop - first.offsetTop);
    }

    private selectComment(timestamp: number, align: boolean) {
        this.activeCommentTimestamp = timestamp;
        const container = this.containerEl.querySelector<HTMLElement>('.sidenote-comments-list-wrapper');
        const target = container?.querySelector<HTMLElement>(`[data-comment-timestamp="${timestamp}"]`);
        if (!container || !target) {
            this.renderView(align);
            return;
        }
        container.querySelector('.sidenote-comment-item.active')?.removeClass('active');
        target.addClass('active');
        if (align) this.alignComment(container, target);
        this.renderNavigation();
    }

    public renderView(alignActive = false) {
        this.closeActionMenu();
        const scrollTop = this.containerEl.querySelector('.sidenote-comments-list-wrapper')?.scrollTop ?? 0;

        this.containerEl.empty();
        this.containerEl.addClass("sidenote-view-container");

        const optionsHeader = this.containerEl.createDiv('sidenote-options-header');
        const optionsToggle = optionsHeader.createEl('button', { cls: 'sidenote-options-toggle' });
        this.optionsStatusEl = optionsHeader.createSpan({ cls: 'sidenote-options-status' });
        this.updateOptionsStatus();
        const options = this.containerEl.createDiv('sidenote-options');
        const updateOptions = () => {
            options.hidden = this.optionsCollapsed;
            optionsToggle.setText(this.optionsCollapsed ? '选项 ▸' : '选项 ▾');
            optionsToggle.setAttribute('aria-label', this.optionsCollapsed ? '展开选项' : '收起选项');
            optionsToggle.setAttribute('aria-expanded', String(!this.optionsCollapsed));
        };
        updateOptions();
        optionsToggle.onclick = () => {
            this.optionsCollapsed = !this.optionsCollapsed;
            updateOptions();
            try {
                this.app.saveLocalStorage('side-comments-origin:options-collapsed', this.optionsCollapsed);
            } catch { /* The toggle remains usable without persistence. */ }
        };

        // Toolbar
        const toolbar = options.createDiv("sidenote-toolbar");
        
        const searchInput = optionsHeader.createEl("input", {
            type: "text",
            placeholder: "搜索批注…",
            cls: 'sidenote-header-search'
        });
        searchInput.setAttribute('aria-label', '搜索批注');
        searchInput.value = this.searchQuery;
        
        searchInput.oninput = (e) => {
            const target = e.target as HTMLInputElement;
            this.searchQuery = target.value.toLowerCase();
            this.updateOptionsStatus();
            void this.renderCommentsList(commentsContainer);
        };

        const exportBtn = toolbar.createEl("button", { cls: "clickable-icon" });
        exportBtn.setAttribute("aria-label", "导出为 Markdown");
        setIcon(exportBtn, "file-up");
        exportBtn.onclick = async () => { await this.exportCommentsToMarkdown(); };

        const sortBtn = toolbar.createEl("button", { cls: "clickable-icon" });
        sortBtn.setAttribute("aria-label", this.plugin.toolSettings.commentSortOrder === "position" ? "改为按创建时间排序" : "改为按正文位置排序");
        setIcon(sortBtn, this.plugin.toolSettings.commentSortOrder === "position" ? "arrow-down-narrow-wide" : "clock");
        
        sortBtn.onclick = async () => {
            this.plugin.toolSettings.commentSortOrder = this.plugin.toolSettings.commentSortOrder === "position" ? "timestamp" : "position";
            await this.plugin.saveToolData();
            setIcon(sortBtn, this.plugin.toolSettings.commentSortOrder === "position" ? "arrow-down-narrow-wide" : "clock");
            sortBtn.setAttribute("aria-label", this.plugin.toolSettings.commentSortOrder === "position" ? "改为按创建时间排序" : "改为按正文位置排序");
            await this.renderCommentsList(commentsContainer);
        };

        const collapseBtn = toolbar.createEl("button", { cls: "clickable-icon" });
        collapseBtn.setAttribute("aria-label", this.allCollapsed ? "展开全部批注" : "折叠全部批注");
        setIcon(collapseBtn, this.allCollapsed ? "chevrons-up-down" : "chevrons-down-up");
        collapseBtn.onclick = () => {
            this.allCollapsed = !this.allCollapsed;
            setIcon(collapseBtn, this.allCollapsed ? "chevrons-up-down" : "chevrons-down-up");
            collapseBtn.setAttribute("aria-label", this.allCollapsed ? "展开全部批注" : "折叠全部批注");
            const contentEls = this.containerEl.querySelectorAll(".sidenote-comment-content");
            contentEls.forEach(el => el.classList.toggle("collapsed", this.allCollapsed));
        };

        this.renderEnhancementControls(options);
        this.navigationEl = this.containerEl.createDiv('sidenote-navigation');
        const commentsContainer = this.containerEl.createDiv("sidenote-comments-list-wrapper");

        void this.renderCommentsList(commentsContainer, scrollTop, alignActive ? this.activeCommentTimestamp : null);
    }

    private updateOptionsStatus() {
        const filtering = Object.values(this.plugin.preferences.filter).some(Boolean);
        this.optionsStatusEl?.setText([this.searchQuery ? '搜索中' : '', filtering ? '筛选中' : ''].filter(Boolean).join(' · '));
    }

    private renderEnhancementControls(options: HTMLElement) {
        // One compact row: filters, orphan actions, presets and the "more" menu.
        const controls = options.createDiv('sidenote-filters');
        const filter = this.plugin.preferences.filter;
        const apply = (next: CommentFilter) => {
            this.plugin.preferences.filter = { ...next };
            this.activeCommentTimestamp = null;
            void this.plugin.savePreferences().catch(() => new Notice('筛选保存失败，请重试'));
            this.renderView();
        };
        const content = controls.createEl('select', { cls: 'sidenote-content-filter', attr: { 'aria-label': '筛选批注内容' } });
        content.createEl('option', { text: '有批注文字', value: 'comments' });
        content.createEl('option', { text: '非批注内容', value: 'marks' });
        content.value = filter.content || 'comments';
        content.onchange = () => apply({ ...filter, content: content.value === 'marks' ? 'marks' : undefined });
        const style = controls.createEl('select', { attr: { 'aria-label': '筛选标记样式' } });
        style.createEl('option', { text: '全部样式', value: '' });
        MARK_TYPE_OPTIONS.forEach(x => style.createEl('option', { text: x.label, value: x.value }));
        style.value = filter.markType || '';
        style.onchange = () => apply({ ...filter, markType: style.value as CommentFilter['markType'] });
        const colors = controls.createEl('select', { attr: { 'aria-label': '筛选标记颜色' } });
        colors.createEl('option', { text: '全部颜色', value: '' });
        const values = new Set(ANNOTATION_COLOR_PRESETS.map(c => c.value.toLowerCase()));
        values.add(this.plugin.toolSettings.highlightColor.toLowerCase());
        this.plugin.commentManager.getCommentsForFile(this.file?.path || '').forEach(c => values.add((c.color || this.plugin.toolSettings.highlightColor).toLowerCase()));
        if (filter.color) values.add(filter.color.toLowerCase());
        values.forEach(value => colors.createEl('option', { value, text: annotationColorLabel(value) }));
        colors.value = filter.color || '';
        colors.onchange = () => apply({ ...filter, color: colors.value });
        const orphanCount = this.plugin.commentManager.getCommentsForFile(this.file?.path || '').filter(c => c.isOrphaned).length;
        const orphans = controls.createEl('button', { text: `定位异常 ${orphanCount}` });
        orphans.setAttribute('aria-pressed', String(!!filter.orphanOnly));
        orphans.onclick = () => apply({ ...filter, orphanOnly: !filter.orphanOnly });
        if (orphanCount > 0) {
            const repair = controls.createEl('button', { text: '批量修复', cls: 'sidenote-repair-orphans' });
            repair.setAttribute('aria-label', `批量自动修复定位异常（当前 ${orphanCount} 条）`);
            repair.title = '仅修复本笔记。比对前后文与标题，无法区分的请点断链图标选择位置。';
            repair.onclick = () => { if (this.file) void this.plugin.repairOrphanedComments('current', this.file.path); };
        }
        controls.createEl('button', { text: '显示全部', attr: { title: '清除其他筛选，保留当前批注内容类型' } }).onclick = () => { this.searchQuery = ''; apply({ content: filter.content }); };
        const preset = controls.createEl('select', { attr: { 'aria-label': '常用筛选' } });
        preset.createEl('option', { text: '常用筛选…', value: '' });
        this.plugin.preferences.presets.forEach((p, i) => preset.createEl('option', { text: p.name, value: String(i) }));
        preset.onchange = () => { if (preset.value !== '') apply(this.plugin.preferences.presets[Number(preset.value)].filter); };
        controls.createEl('button', { text: '更多', attr: { 'aria-label': '筛选与草稿操作' } }).onclick = (event: MouseEvent) => {
            const menu = new Menu();
            menu.addItem((item: MenuItem) => item.setTitle('保存当前筛选…').setIcon('save').onClick(() => this.openSavePresetModal()));
            menu.addItem((item: MenuItem) => item.setTitle('管理常用筛选').setIcon('settings-2').onClick(() => this.openManagePresetsModal()));
            menu.addSeparator();
            menu.addItem((item: MenuItem) => item.setTitle('恢复未保存草稿').setIcon('rotate-ccw').onClick(() => this.plugin.showDrafts()));
            menu.showAtMouseEvent(event);
        };
        if (this.plugin.pendingRebind) {
            const bar = this.containerEl.createDiv('sidenote-rebind-bar');
            bar.createSpan({ text: '请在原笔记编辑模式选中文字，再确认绑定。' });
            bar.createEl('button', { text: '绑定所选文字', cls: 'mod-cta' }).onclick = () => {
                let selected: MarkdownView | undefined;
                this.app.workspace.iterateAllLeaves(leaf => {
                    if (leaf.view instanceof MarkdownView && leaf.view.file?.path === this.plugin.pendingRebind?.filePath && leaf.view.getMode() !== 'preview' && leaf.view.editor.getSelection()) selected = leaf.view;
                });
                if (!selected?.file) { new Notice('请先在原笔记编辑模式选中文字'); return; }
                this.plugin.confirmRebind(selected.editor, selected.file.path);
            };
            bar.createEl('button', { text: '取消绑定' }).onclick = () => { this.plugin.pendingRebind = null; this.plugin.refreshViews(); };
        }
    }

    private openSavePresetModal(): void {
        const modal = new Modal(this.app);
        modal.titleEl.setText('保存常用筛选');
        const input = modal.contentEl.createEl('input', { placeholder: '例如：粉色下划线', attr: { 'aria-label': '筛选名称' } });
        modal.contentEl.createEl('p', { text: '同名筛选会更新为当前条件。' });
        modal.contentEl.createEl('button', { text: '保存', cls: 'mod-cta' }).onclick = async () => {
            const name = input.value.trim(); if (!name) { input.focus(); return; }
            const before = this.plugin.preferences.presets.slice();
            this.plugin.preferences.presets = before.filter(p => p.name !== name).concat({ name, filter: { ...this.plugin.preferences.filter } });
            try { await this.plugin.savePreferences(); modal.close(); this.renderView(); }
            catch { this.plugin.preferences.presets = before; new Notice('筛选保存失败'); }
        };
        modal.open(); input.focus();
    }

    private openManagePresetsModal(): void {
        const modal = new Modal(this.app); modal.titleEl.setText('管理常用筛选');
        this.plugin.preferences.presets.forEach(p => {
            const row = modal.contentEl.createDiv('sidenote-preset-row'); row.createSpan({ text: p.name });
            row.createEl('button', { text: '删除' }).onclick = async () => {
                const before = this.plugin.preferences.presets;
                this.plugin.preferences.presets = before.filter(x => x !== p);
                try { await this.plugin.savePreferences(); row.remove(); this.renderView(); }
                catch { this.plugin.preferences.presets = before; new Notice('删除筛选失败'); }
            };
        }); modal.open();
    }

    private renderNavigation() {
        const el = this.navigationEl; if (!el) return;
        el.empty();
        const state = navigation(this.visibleComments, this.activeCommentTimestamp, 0);
        const hasActive = this.visibleComments.some(c => c.timestamp === this.activeCommentTimestamp);
        const move = async (step: number) => {
            const target = navigation(this.visibleComments, this.activeCommentTimestamp, step);
            if (target.timestamp === null) return;
            const comment = this.visibleComments[target.index];
            this.selectComment(comment.timestamp, true);
            await this.jumpToComment(comment);
        };
        const prev = el.createEl('button', { text: '上一条' }); prev.disabled = !state.total || (hasActive && state.index === 0);
        prev.onclick = () => { void move(-1); };
        el.createSpan({ text: `第 ${hasActive ? state.index + 1 : 0}／${state.total} 条`, attr: { 'aria-live': 'polite' } });
        const next = el.createEl('button', { text: '下一条' }); next.disabled = !state.total || (hasActive && state.index === state.total - 1);
        next.onclick = () => { void move(1); };
    }

    private async exportCommentsToMarkdown() {
        // ... (保持不变) ...
        if (!this.file) { new Notice("No file selected."); return; }
        const comments = this.plugin.commentManager.getCommentsForFile(this.file.path);
        if (comments.length === 0) { new Notice("No comments to export."); return; }

        const sortedComments = [...comments].sort((a, b) => {
            if (a.startLine === b.startLine) return a.startChar - b.startChar;
            return a.startLine - b.startLine;
        });

        let content = `Source: [[${this.file.path}|${this.file.basename}]]\n\n`;
        sortedComments.forEach(c => {
            const quoteText = c.selectedText.replace(/\n/g, "\n> ");
            const commentBody = c.comment.replace(/\n/g, "\n>> ");
            // @ts-ignore
            const dateStr = window.moment(c.timestamp).format('YYYY-MM-DD HH:mm:ss');
            content += `> [!quote] sidenote\n> ${quoteText}\n>> [!note]+ ${dateStr}\n>> ${commentBody}\n\n`;
        });
        // @ts-ignore
        const filename = `${this.file.basename} - SideNote ${window.moment().format('YYYYMMDDHHmmss')}.md`;
        
        try {
            const file = await this.app.vault.create(filename, content);
            await this.app.workspace.getLeaf(true).openFile(file);
            new Notice(`Exported to ${filename}`);
        } catch { new Notice("Error exporting file."); }
    }

    public async renderCommentsList(container: HTMLElement, scrollTop = 0, alignTimestamp: number | null = null) {
        const generation = ++this.renderGeneration;
        this.closeActionMenu();
        container.empty();
        
        if (!this.file) {
            container.createDiv("sidenote-empty-state").createEl("p", { text: "尚未选择笔记。" });
            return;
        }

        const commentsForFile = filterComments(
            this.plugin.commentManager.getCommentsForFile(this.file.path),
            this.plugin.preferences.filter, this.plugin.toolSettings.highlightColor, this.searchQuery,
        );

        if (this.plugin.toolSettings.commentSortOrder === "position") {
            commentsForFile.sort((a, b) => {
                if (a.startLine === b.startLine) return a.startChar - b.startChar;
                return a.startLine - b.startLine;
            });
        } else {
            commentsForFile.sort((a, b) => a.timestamp - b.timestamp);
        }

        this.visibleComments = commentsForFile;
        this.renderNavigation();
        if (commentsForFile.length > 0) {
            const listEl = container.createDiv("sidenote-comments-container");
            
            for (const comment of commentsForFile) {
                const commentEl = listEl.createDiv("sidenote-comment-item");
                commentEl.setAttribute("data-comment-timestamp", comment.timestamp.toString());
                commentEl.tabIndex = 0;
                commentEl.setAttribute('role', 'button');
                const accessibleQuote = (comment.selectedText || '无引用文本').replace(/\s+/g, ' ').trim();
                commentEl.setAttribute('aria-label', `批注：${accessibleQuote}。回车定位，F2 编辑`);
                
                if (this.activeCommentTimestamp === comment.timestamp) {
                    commentEl.addClass("active");
                }

                const commentColor = comment.color || this.plugin.toolSettings.highlightColor || DEFAULT_SETTINGS.highlightColor;
                const rgb = this.plugin.hexToRgb(commentColor);
                const opacity = this.plugin.toolSettings.highlightOpacity;
                commentEl.style.setProperty('--sidenote-highlight-color', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${opacity})`);
                commentEl.style.setProperty('--sidenote-highlight-border', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${Math.min(opacity + 0.4, 1)})`);
                commentEl.style.setProperty('--interactive-accent', commentColor);
                commentEl.style.setProperty('--interactive-accent-translucent', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.3)`);

                const headerEl = commentEl.createDiv("sidenote-comment-header");
                const textInfoEl = headerEl.createDiv("sidenote-comment-text-info");
                const selectedTextEl = textInfoEl.createDiv({ cls: "sidenote-selected-text markdown-rendered" });
                await this.plugin.renderCommentContent(comment.selectedText || "", selectedTextEl, comment.filePath);
                if (generation !== this.renderGeneration || !this.containerEl.contains(container)) return;
                this.setupExpandableText(selectedTextEl);
                textInfoEl.createEl("small", { text: new Date(comment.timestamp).toLocaleString(), cls: "sidenote-timestamp" });

                const actionsEl = headerEl.createDiv("sidenote-comment-actions");
                const markOption = getMarkTypeOption(comment.markType);
                const markBadge = actionsEl.createSpan({ cls: "sidenote-mark-badge" });
                markBadge.title = `标记样式：${markOption.label}`;
                markBadge.setAttribute("aria-label", `标记样式：${markOption.label}`);
                setIcon(markBadge, markOption.icon);
                if (comment.isOrphaned) {
                    markBadge.addClass('sidenote-orphan-indicator');
                    const label = `查看候选位置，修复定位异常。标记样式：${markOption.label}`;
                    markBadge.title = label; markBadge.setAttribute('aria-label', label);
                    setIcon(markBadge, 'unlink');
                    markBadge.tabIndex = 0;
                    markBadge.setAttribute('role', 'button');
                    markBadge.onclick = e => { e.stopPropagation(); void this.plugin.reviewPositions(comment); };
                    markBadge.onkeydown = e => {
                        if (e.key !== 'Enter' && e.key !== ' ') return;
                        e.preventDefault(); e.stopPropagation(); markBadge.click();
                    };
                }
                
                const jumpToComment = async () => {
                    this.selectComment(comment.timestamp, false);
                    if (comment.isOrphaned) { await this.plugin.reviewPositions(comment); return; }
                    await this.jumpToComment(comment); 
                };
                commentEl.onclick = () => void jumpToComment();

                commentEl.ondblclick = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    new CommentModal(this.plugin.app, this.plugin, { mode: 'edit', comment: comment }).open();
                };
                commentEl.onkeydown = (event: KeyboardEvent) => {
                    if ((event.target as HTMLElement).closest('button, input, textarea')) return;
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        void jumpToComment();
                    } else if (event.key === 'F2') {
                        event.preventDefault();
                        new CommentModal(this.plugin.app, this.plugin, { mode: 'edit', comment }).open();
                    }
                };

                const contentWrapper = commentEl.createDiv({ cls: `sidenote-comment-content markdown-rendered${this.allCollapsed ? ' collapsed' : ''}` });
                await this.plugin.renderCommentContent(comment.comment || "", contentWrapper, comment.filePath);
                if (generation !== this.renderGeneration || !this.containerEl.contains(container)) return;
                this.setupExpandableText(contentWrapper);

                const menuButton = actionsEl.createEl("button", { cls: "sidenote-menu-button clickable-icon" });
                menuButton.type = 'button';
                menuButton.title = '更多操作';
                menuButton.setAttribute('aria-label', '更多批注操作');
                menuButton.setAttribute('aria-haspopup', 'menu');
                menuButton.setAttribute('aria-expanded', 'false');
                setIcon(menuButton, "more-vertical");
                const menuContainer = actionsEl.createDiv("sidenote-action-menu");

                const editOption = menuContainer.createEl("button", { text: "编辑批注", cls: "sidenote-menu-option" });
                editOption.onclick = (e) => {
                    e.stopPropagation();
                    this.closeActionMenu();
                    new CommentModal(this.app, this.plugin, { mode: 'edit', comment: comment }).open();
                };

                const copyOption = menuContainer.createEl("button", { text: "复制回链", cls: "sidenote-menu-option" });
                const review = menuContainer.createEl('button', { text: '查看候选位置', cls: 'sidenote-menu-option' });
                review.onclick = e => { e.stopPropagation(); this.closeActionMenu(); void this.plugin.reviewPositions(comment); };
                const rebind = menuContainer.createEl('button', { text: '重新绑定原文', cls: 'sidenote-menu-option' });
                rebind.onclick = e => { e.stopPropagation(); this.closeActionMenu(); void this.plugin.beginRebind(comment); };
                copyOption.onclick = (e) => {
                    e.stopPropagation();
                    this.closeActionMenu();
                    void this.plugin.copyBacklink(comment);
                };

                const searchOption = menuContainer.createEl("button", { text: "在库中搜索", cls: "sidenote-menu-option" });
                searchOption.onclick = (e) => {
                    e.stopPropagation();
                    this.closeActionMenu();
                    const searchPlugin = (this.app as AppWithInternalPlugins).internalPlugins
                        .getPluginById('global-search')?.instance;
                    searchPlugin?.openGlobalSearch(comment.selectedText);
                };

                const deleteOption = menuContainer.createEl("button", { text: "删除批注", cls: "sidenote-menu-option sidenote-menu-delete" });
                deleteOption.onclick = async (e) => {
                    e.stopPropagation();
                    this.closeActionMenu();
                    try { await this.plugin.deleteComment(comment.timestamp, comment.filePath); }
                    catch { new Notice('删除保存失败，批注已保留，请重试'); }
                };

                menuButton.onclick = (e) => {
                    e.stopPropagation();
                    this.openActionMenu(menuContainer, menuButton);
                };
            }
            if (alignTimestamp !== null && alignTimestamp === this.activeCommentTimestamp) {
                const card = listEl.querySelector<HTMLElement>(`[data-comment-timestamp="${alignTimestamp}"]`);
                if (card) {
                    this.alignComment(container, card);
                    return;
                }
            }
            if (scrollTop > 0 && container.scrollTop === 0) this.scrollCommentsList(container, scrollTop);
        } else {
            const emptyStateEl = container.createDiv("sidenote-empty-state");
            const marksOnly = this.plugin.preferences.filter.content === 'marks';
            emptyStateEl.createEl("p", { text: marksOnly
                ? "当前筛选下没有非批注内容。"
                : this.searchQuery || Object.values(this.plugin.preferences.filter).some(Boolean)
                    ? "没有符合筛选条件的批注。"
                    : "当前笔记还没有文字批注。" });
        }
    }
    
    private setupExpandableText(el: HTMLElement) {
        window.setTimeout(() => {
            if (el.scrollHeight > el.clientHeight + 2) {
                el.addClass('is-truncated');
                el.onclick = (e) => {
                    e.stopPropagation();
                    if (el.hasClass('expanded')) {
                        el.removeClass('expanded');
                        el.addClass('is-truncated');
                    } else {
                        el.addClass('expanded');
                        el.removeClass('is-truncated');
                    }
                };
            }
        }, 50);
    }

    public renderComments() { this.renderView(); }

    public async jumpToComment(comment: Comment) {
        // The same note can be open in several tabs. Jumping into a hidden copy
        // would show the reader that tab at its own scroll position (often the
        // top of the note), so the active or a visible editor always wins.
        const matches: WorkspaceLeaf[] = [];
        this.app.workspace.iterateAllLeaves((leaf: WorkspaceLeaf) => {
            if (leaf.view instanceof MarkdownView && leaf.view.file?.path === comment.filePath) matches.push(leaf);
        });
        const isVisibleLeaf = (leaf: WorkspaceLeaf) =>
            leaf.view instanceof MarkdownView && leaf.view.containerEl.clientWidth > 0 && leaf.view.containerEl.clientHeight > 0;
        const focusedLeaf = matches.find(leaf => leaf.view.containerEl.contains(document.activeElement));
        let targetLeaf: WorkspaceLeaf | null = focusedLeaf ?? matches.find(isVisibleLeaf) ?? matches[0] ?? null;

       if (!targetLeaf) {
           const file = this.app.vault.getAbstractFileByPath(comment.filePath);
           if (file instanceof TFile) {
               const newLeaf = this.app.workspace.getLeaf(true);
               await newLeaf.openFile(file);
               targetLeaf = newLeaf;
           }
       }

       if (targetLeaf && targetLeaf.view instanceof MarkdownView) {
           this.app.workspace.setActiveLeaf(targetLeaf, { focus: true });
           if (Platform.isMobile) {
               // @ts-ignore
               this.app.workspace.leftSplit?.collapse();
               // @ts-ignore
               this.app.workspace.rightSplit?.collapse();
               await new Promise(resolve => window.setTimeout(resolve, 350));
           }

            const editor = targetLeaf.view.editor;
            await this.plugin.revalidateCommentsForFile(comment.filePath);

            const updatedComment = this.plugin.comments.find(c => c.timestamp === comment.timestamp);
            if (!updatedComment) {
                new Notice('这条批注已不存在。');
                return;
            }
            if (updatedComment.isOrphaned) {
                await this.plugin.reviewPositions(updatedComment);
                return;
            }

            if (targetLeaf.view.getMode() === 'preview') {
                this.plugin.refreshReadingViewHighlights();
                await new Promise(resolve => window.requestAnimationFrame(resolve));
                const readingHighlight = targetLeaf.view.containerEl.querySelector(
                    `.sidenote-reading-highlight[data-comment-timestamp="${updatedComment.timestamp}"]`
                );
                if (readingHighlight) {
                    readingHighlight.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
                    readingHighlight.addClass('sidenote-jump-target');
                    window.setTimeout(() => readingHighlight.removeClass('sidenote-jump-target'), 1400);
                    return;
                }
            }

            editor.focus();
            editor.setSelection(
                { line: updatedComment.startLine, ch: updatedComment.startChar }, 
                { line: updatedComment.endLine, ch: updatedComment.endChar }
            );
            editor.scrollIntoView({ from: { line: updatedComment.startLine, ch: 0 }, to: { line: updatedComment.endLine, ch: 0 } }, true);
        }
    }

    getState(): CustomViewState { return { filePath: this.file ? this.file.path : null }; }
    onunload() {}
}

async function switchToSideNoteView(app: App) {
    const activeFile = app.workspace.getActiveFile();
    if (!activeFile) { new Notice("No active Markdown file found."); return; }
    let leaf = app.workspace.getLeaf('split', 'vertical');
    if (leaf) {
        await leaf.setViewState({ type: "sidenote-view", state: { filePath: activeFile.path }, active: true });
        void app.workspace.revealLeaf(leaf);
    }
}

// --- Comment Modal (Floating Popover — no Obsidian Modal backdrop) ---

class CommentModal {
    private editBaseline: string | undefined;
    private static activeModal: CommentModal | null = null;

    static closeActive() {
        const sideNoteWindow = window as SideNoteWindow;
        const globalActive = sideNoteWindow[ACTIVE_COMMENT_MODAL_KEY];
        globalActive?.close?.();
        if (CommentModal.activeModal && CommentModal.activeModal !== globalActive) {
            CommentModal.activeModal.close();
        }
        document.querySelectorAll('.sidenote-modal-floating').forEach(element => element.remove());
        CommentModal.activeModal = null;
        delete sideNoteWindow[ACTIVE_COMMENT_MODAL_KEY];
    }

    app: App;
    plugin: SideNote;
    comment: Comment | null = null;
    mode: 'add' | 'edit';
    colorInput: string;
    markType: CommentMarkType;
    commentText: string;
    selectedText: string;
    filePath: string;
    onSubmitAdd?: (comment: string, color: string, markType: CommentMarkType) => Promise<void> | void;
    textareaEl: HTMLTextAreaElement | null = null;

    private floatingEl: HTMLElement | null = null;
    private _keydownHandler: ((e: KeyboardEvent) => void) | null = null;
    private isSubmitting = false;
    private previousFocusEl: HTMLElement | null = null;
    private anchorFrom = 0;
    private anchorTo = 0;
    private draftIdentity = '';
    private originalValue = '';
    private statusEl: HTMLElement | null = null;
    private restoreCandidate: Draft | undefined;
    private cleanupViewport: (() => void) | null = null;
    private savedSuccessfully = false;
    private wroteDraft = false;
    /** Where the reader was in the note when this modal opened. */
    private scrollSnapshot: number | null = null;
    private scrollRestoreTimers: number[] = [];

    constructor(app: App, plugin: SideNote, options: {
        comment?: Comment,
        mode: 'add' | 'edit',
        selectedText?: string,
        filePath?: string,
        initialColor?: string,
        initialMarkType?: CommentMarkType,
        onSubmitAdd?: (comment: string, color: string, markType: CommentMarkType) => Promise<void> | void,
        anchorFrom?: number, anchorTo?: number, restoredDraft?: Draft
    }) {
        this.app = app;
        this.plugin = plugin;
        this.mode = options.mode;

        if (this.mode === 'edit' && options.comment) {
            this.comment = options.comment;
            this.selectedText = this.comment.selectedText || "";
            this.filePath = this.comment.filePath;
            this.colorInput = this.comment.color || plugin.toolSettings.highlightColor || DEFAULT_SETTINGS.highlightColor;
            this.markType = this.comment.markType || "highlight";
            this.commentText = this.comment.comment || "";
            this.editBaseline = options.restoredDraft?.baseVersion ?? commentEditVersion(this.comment);
        } else {
            this.comment = null;
            this.selectedText = options.selectedText || "";
            this.filePath = options.filePath || "";
            this.colorInput = options.initialColor || plugin.toolSettings.highlightColor || DEFAULT_SETTINGS.highlightColor;
            this.markType = options.initialMarkType || "highlight";
            this.commentText = "";
            this.onSubmitAdd = options.onSubmitAdd;
        }
        this.anchorFrom = options.anchorFrom ?? this.comment?.absoluteFrom ?? 0;
        this.anchorTo = options.anchorTo ?? this.comment?.absoluteTo ?? this.anchorFrom + this.selectedText.length;
        this.draftIdentity = draftKey(this.filePath, this.selectedText, this.anchorFrom, this.anchorTo, this.comment?.timestamp);
        this.originalValue = this.valueSignature();
        try { this.restoreCandidate = options.restoredDraft ?? this.plugin.drafts.list().find(d => d.key === this.draftIdentity); }
        catch { new Notice('草稿读取失败，原数据已保留'); }
        if (options.restoredDraft) this.applyDraft(options.restoredDraft);
    }

    private valueSignature() { return JSON.stringify([this.commentText, this.colorInput.toLowerCase(), this.markType]); }
    private applyDraft(draft: Draft) {
        this.commentText = draft.commentText; this.colorInput = draft.color; this.markType = draft.markType;
        if (draft.baseVersion !== undefined) this.editBaseline = draft.baseVersion;
        // Keep the original key if the source moved while this draft was closed.
        this.draftIdentity = draft.key;
    }
    private persistDraft() {
        if (this.savedSuccessfully || this.isSubmitting) return;
        if (this.originalValue === this.valueSignature()) {
            if (this.wroteDraft) {
                try { this.plugin.drafts.remove(this.draftIdentity); this.wroteDraft = false; }
                catch { this.statusEl?.setText('草稿清理失败，请重试'); return; }
            }
            this.statusEl?.setText(this.mode === 'edit' ? '已保存' : '未保存');
            return;
        }
        this.statusEl?.setText('未保存');
        try {
            this.plugin.drafts.put({ key: this.draftIdentity, filePath: this.filePath, selectedText: this.selectedText,
                from: this.anchorFrom, to: this.anchorTo, timestamp: this.comment?.timestamp, commentText: this.commentText,
                baseVersion: this.editBaseline,
                color: this.colorInput, markType: this.markType, updatedAt: Date.now() });
            this.wroteDraft = true;
            this.statusEl?.setText('草稿已暂存 · 批注未保存');
        } catch { this.statusEl?.setText('未保存 · 草稿暂存失败，请勿关闭'); }
    }

    open() {
        const sideNoteWindow = window as SideNoteWindow;
        const globalActive = sideNoteWindow[ACTIVE_COMMENT_MODAL_KEY];
        if (globalActive?.isSubmitting || this.isSubmitting) { new Notice('批注正在保存，请稍候'); return; }
        this.close();
        if (globalActive && globalActive !== this) globalActive.close?.();
        if (CommentModal.activeModal && CommentModal.activeModal !== this && CommentModal.activeModal !== globalActive) {
            CommentModal.activeModal.close();
        }
        // Remove any orphaned windows left behind by older plugin builds. The global
        // reference above handles current builds; this DOM guard also heals existing sessions.
        document.querySelectorAll('.sidenote-modal-floating').forEach(element => element.remove());
        CommentModal.activeModal = this;
        sideNoteWindow[ACTIVE_COMMENT_MODAL_KEY] = this;
        this.previousFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        this.scrollSnapshot = this.plugin.captureEditorScroll(this.filePath);
        this.clearScrollRestoreTimers();

        // 创建浮动容器，直接挂到 document.body，无任何遮罩
        const floating = document.body.createDiv('sidenote-modal-floating');
        this.floatingEl = floating;
        floating.setAttribute('role', 'dialog');
        floating.setAttribute('aria-label', this.mode === 'edit' ? '编辑批注' : '添加批注');
        if (this.comment) floating.dataset.commentTimestamp = this.comment.timestamp.toString();

        // ── 顶部栏：引用 chip + 关闭按钮 ──────────────────────────────
        const topBar = floating.createDiv('sidenote-modal-topbar');

        if (this.selectedText) {
            const quoteEl = topBar.createDiv('sidenote-modal-quote');
            quoteEl.setAttribute('title', this.selectedText);
            quoteEl.createSpan({ cls: 'sidenote-modal-quote-label', text: '引用' });
            const quoteLine = this.selectedText.replace(/\n+/g, ' · ').trim();
            quoteEl.createSpan({ cls: 'sidenote-modal-quote-text', text: quoteLine });
        } else {
            topBar.createSpan({ cls: 'sidenote-modal-title', text: this.mode === 'edit' ? '编辑批注' : '添加批注' });
        }

        const closeBtn = topBar.createEl('button', { cls: 'sidenote-modal-close-btn' });
        closeBtn.type = 'button';
        closeBtn.title = '关闭';
        closeBtn.setAttribute('aria-label', '关闭批注窗口');
        setIcon(closeBtn, 'x');
        closeBtn.onclick = () => this.close();
        this.statusEl = floating.createDiv({ cls: 'sidenote-save-status', text: this.mode === 'edit' ? '已保存' : '未保存', attr: { role: 'status', 'aria-live': 'polite' } });
        topBar.insertBefore(this.statusEl, closeBtn);
        if (this.restoreCandidate && this.originalValue === this.valueSignature()) {
            const draft = this.restoreCandidate;
            const recovery = floating.createDiv('sidenote-draft-recovery');
            recovery.createSpan({ text: '此批注有未保存草稿。' });
            recovery.createEl('button', { text: '恢复草稿' }).onclick = () => { this.applyDraft(draft); this.restoreCandidate = undefined; this.open(); this.persistDraft(); };
            recovery.createEl('button', { text: '丢弃草稿' }).onclick = () => {
                try { this.plugin.drafts.remove(draft.key); this.restoreCandidate = undefined; recovery.remove(); }
                catch { new Notice('草稿删除失败'); }
            };
        }

        const markTypesEl = floating.createDiv('sidenote-modal-mark-types');
        markTypesEl.createSpan({ cls: 'sidenote-modal-mark-label', text: '标记样式' });
        const markButtons = new Map<CommentMarkType, HTMLButtonElement>();
        let markerColor = this.markType === 'text-color' ? this.plugin.toolSettings.highlightColor : this.colorInput;
        let fontColor = this.markType === 'text-color' ? this.colorInput : DEFAULT_FONT_COLOR;
        let updateColorControls: (() => void) | undefined;
        const updateMarkButtons = () => {
            markButtons.forEach((button, value) => {
                const active = value === this.markType;
                button.classList.toggle('active', active);
                button.setAttribute('aria-pressed', active ? 'true' : 'false');
            });
        };
        MARK_TYPE_OPTIONS.forEach(option => {
            const button = markTypesEl.createEl('button', { cls: 'sidenote-modal-mark-button' });
            button.type = 'button';
            button.title = option.label;
            button.setAttribute('aria-label', option.label);
            button.setAttribute('data-mark-type', option.value);
            setIcon(button, option.icon);
            button.createSpan({ text: option.label });
            button.onclick = () => {
                if (this.markType === 'text-color') fontColor = this.colorInput;
                else markerColor = this.colorInput;
                this.markType = option.value;
                this.colorInput = this.markType === 'text-color' ? fontColor : markerColor;
                updateMarkButtons();
                updateColorControls?.();
                this.persistDraft();
            };
            button.onkeydown = (event: KeyboardEvent) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                const currentIndex = MARK_TYPE_OPTIONS.findIndex(item => item.value === option.value);
                let nextIndex = currentIndex;
                if (event.key === 'Home') nextIndex = 0;
                else if (event.key === 'End') nextIndex = MARK_TYPE_OPTIONS.length - 1;
                else if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % MARK_TYPE_OPTIONS.length;
                else nextIndex = (currentIndex - 1 + MARK_TYPE_OPTIONS.length) % MARK_TYPE_OPTIONS.length;
                markButtons.get(MARK_TYPE_OPTIONS[nextIndex].value)?.focus();
                markButtons.get(MARK_TYPE_OPTIONS[nextIndex].value)?.click();
            };
            markButtons.set(option.value, button);
        });
        updateMarkButtons();

        // ── 批注输入框 ────────────────────────────────────────────────
        const textarea = floating.createEl('textarea', { cls: 'sidenote-modal-textarea' });
        textarea.placeholder = this.mode === 'edit' ? '编辑批注...' : '写下批注...';
        textarea.value = this.commentText;
        this.textareaEl = textarea;

        const autoResize = () => {
            textarea.setCssStyles({ height: 'auto' });
            textarea.setCssStyles({ height: `${Math.min(textarea.scrollHeight, 260)}px` });
        };

        textarea.oninput = (e: Event) => {
            this.commentText = (e.target as HTMLTextAreaElement).value;
            autoResize();
            this.persistDraft();
        };
        textarea.addEventListener('paste', (event) => { void this.handlePaste(event); });
        textarea.addEventListener('keydown', (e: KeyboardEvent) => {
            if (!e.isComposing && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                void this.submitForm();
            }
        });

        // ── 底部操作栏 ────────────────────────────────────────────────
        const actionBar = floating.createDiv('sidenote-modal-actionbar');

        const colorsWrapper = actionBar.createDiv('sidenote-modal-colors');

        let activeCircle: HTMLElement | null = null;
        const updateActiveCircle = (circle: HTMLElement | null) => {
            activeCircle?.classList.remove('active');
            activeCircle?.setAttribute('aria-pressed', 'false');
            circle?.classList.add('active');
            circle?.setAttribute('aria-pressed', 'true');
            activeCircle = circle;
        };

        const colorPicker = createEl('input');
        colorPicker.type = 'color';
        colorPicker.className = 'sidenote-toolbar-color-picker';
        colorPicker.value = this.colorInput;
        const updateColor = (value: string) => {
            this.colorInput = value;
            this.persistDraft();
        };

        ANNOTATION_COLOR_PRESETS.forEach(color => {
            const circle = createEl('button');
            circle.type = 'button';
            circle.className = 'sidenote-color-circle';
            circle.style.setProperty('--circle-color', color.value);
            circle.title = color.name;
            circle.setAttribute('aria-label', color.name);
            circle.setAttribute('aria-pressed', 'false');
            if (colorPicker.value.toLowerCase() === color.value.toLowerCase()) updateActiveCircle(circle);
            circle.onclick = () => {
                colorPicker.value = color.value;
                updateActiveCircle(circle);
                updateColor(color.value);
            };
            colorsWrapper.appendChild(circle);
        });

        const customColorWrapper = createEl('label');
        customColorWrapper.className = 'sidenote-color-circle custom-color';
        customColorWrapper.title = '自定义颜色';
        customColorWrapper.setAttribute('aria-label', '自定义颜色');
        customColorWrapper.setAttribute('role', 'button');
        customColorWrapper.setAttribute('aria-pressed', 'false');
        customColorWrapper.tabIndex = 0;
        customColorWrapper.style.setProperty('--sidenote-custom-color', colorPicker.value);
        const updateCustomColor = () => {
            customColorWrapper.style.setProperty('--sidenote-custom-color', colorPicker.value);
            const matched = Array.from(colorsWrapper.querySelectorAll('.sidenote-color-circle:not(.custom-color)'))
                .find(c => (c as HTMLElement).style.getPropertyValue('--circle-color').toLowerCase() === colorPicker.value.toLowerCase());
            updateActiveCircle(matched ? matched as HTMLElement : customColorWrapper);
            updateColor(colorPicker.value);
        };
        colorPicker.setAttribute('aria-label', '选择自定义颜色');
        colorPicker.oninput = updateCustomColor;
        colorPicker.onchange = updateCustomColor;
        customColorWrapper.onkeydown = (event: KeyboardEvent) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            colorPicker.click();
        };
        customColorWrapper.appendChild(colorPicker);
        colorsWrapper.appendChild(customColorWrapper);
        if (!activeCircle) updateActiveCircle(customColorWrapper);
        const fontPicker = addFontColorPicker(actionBar, fontColor, updateColor);
        updateColorControls = () => {
            const usesFontColor = this.markType === 'text-color';
            colorsWrapper.hidden = usesFontColor;
            fontPicker.picker.hidden = !usesFontColor;
            if (usesFontColor) fontPicker.setColor(this.colorInput);
            else {
                fontPicker.picker.open = false;
                colorPicker.value = this.colorInput;
                updateCustomColor();
            }
        };
        updateColorControls();

        const actionsWrapper = actionBar.createDiv('sidenote-modal-actions');
        actionsWrapper.createSpan({ cls: 'sidenote-modal-hint', text: Platform.isMacOS ? '⌘↵' : 'Ctrl↵' });

        if (this.mode === 'edit' && this.comment) {
            const copyBtn = actionsWrapper.createEl('button', { cls: 'sidenote-icon-btn', title: '复制回链' });
            copyBtn.type = 'button';
            copyBtn.setAttribute('aria-label', '复制回链');
            setIcon(copyBtn, 'copy');
            copyBtn.onclick = () => {
                if (this.comment) void this.plugin.copyBacklink(this.comment);
            };

            const deleteBtn = actionsWrapper.createEl('button', { cls: 'sidenote-icon-btn sidenote-btn-danger', title: '删除批注' });
            deleteBtn.type = 'button';
            deleteBtn.setAttribute('aria-label', '删除批注');
            setIcon(deleteBtn, 'trash-2');
            deleteBtn.onclick = async () => {
                if (this.comment) {
                    try { await this.plugin.deleteComment(this.comment.timestamp, this.comment.filePath); }
                    catch { new Notice('删除保存失败，批注已保留，请重试'); return; }
                    this.savedSuccessfully = true;
                    try { this.plugin.drafts.remove(this.draftIdentity); } catch { /* Keep the draft on storage errors. */ }
                    this.close();
                }
            };
        }

        const cancel = actionsWrapper.createEl('button', { cls: 'sidenote-cancel', text: '取消' });
        cancel.type = 'button';
        cancel.onclick = () => this.close();
        const submitBtn = actionsWrapper.createEl('button', {
            text: '保存',
            cls: 'sidenote-update-btn'
        });
        submitBtn.type = 'button';
        submitBtn.onclick = () => { void this.submitForm(); };

        // The editor body can scroll when recovery controls and the keyboard compete
        // for height; keep the action bar outside it so Save never gets clipped.
        const scrollBody = floating.createDiv('sidenote-modal-scroll');
        Array.from(floating.children).forEach(child => {
            if (child !== actionBar && child !== scrollBody) scrollBody.appendChild(child);
        });
        floating.insertBefore(scrollBody, actionBar);

        // 拖拽支持：拖动顶部栏移动窗口
        this.makeDraggable(floating, topBar);
        const viewport = window.visualViewport;
        const fitViewport = () => {
            const height = viewport?.height ?? window.innerHeight;
            floating.style.setProperty('--sidenote-viewport-height', `${height}px`);
            floating.style.setProperty('--sidenote-viewport-top', `${viewport?.offsetTop ?? 0}px`);
            if (Platform.isMobile || window.matchMedia('(pointer: coarse)').matches) {
                floating.classList.add('sidenote-touch-editor');
                floating.style.top = `${(viewport?.offsetTop ?? 0) + 8}px`;
            }
        };
        fitViewport(); viewport?.addEventListener('resize', fitViewport); viewport?.addEventListener('scroll', fitViewport);
        window.addEventListener('resize', fitViewport);
        const flush = () => this.persistDraft();
        document.addEventListener('visibilitychange', flush); window.addEventListener('pagehide', flush);
        this.cleanupViewport = () => {
            viewport?.removeEventListener('resize', fitViewport); viewport?.removeEventListener('scroll', fitViewport);
            window.removeEventListener('resize', fitViewport); document.removeEventListener('visibilitychange', flush); window.removeEventListener('pagehide', flush);
        };
        if (this.originalValue !== this.valueSignature()) this.persistDraft();

        // Esc 关闭
        this._keydownHandler = (e: KeyboardEvent) => {
            if (e.key === 'Escape') this.close();
        };
        document.addEventListener('keydown', this._keydownHandler);

        window.setTimeout(() => {
            textarea.focus();
            if (this.commentText) autoResize();
        }, 50);
    }

    close() {
        if (this.isSubmitting) return;
        if (this.floatingEl) this.persistDraft();
        this.cleanupViewport?.(); this.cleanupViewport = null;
        const previousFocus = this.previousFocusEl;
        if (this._keydownHandler) {
            document.removeEventListener('keydown', this._keydownHandler);
            this._keydownHandler = null;
        }
        this.floatingEl?.remove();
        this.floatingEl = null;
        this.previousFocusEl = null;
        this.isSubmitting = false;
        if (CommentModal.activeModal === this) CommentModal.activeModal = null;
        const sideNoteWindow = window as SideNoteWindow;
        if (sideNoteWindow[ACTIVE_COMMENT_MODAL_KEY] === this) {
            delete sideNoteWindow[ACTIVE_COMMENT_MODAL_KEY];
        }
        this.plugin.hideSelectionToolbars();
        this.scheduleReaderScrollRestore();
        if (previousFocus?.isConnected) window.requestAnimationFrame(() => previousFocus.focus({ preventScroll: true }));
    }

    /**
     * Editing an annotation must not cost the reader their place in the note.
     * The refresh that follows a save can collapse the editor back to the first
     * line, so the captured position is re-applied at the points where the
     * plugin's own asynchronous refreshes land.
     */
    private scheduleReaderScrollRestore() {
        if (this.scrollSnapshot === null || this.scrollSnapshot <= 0) return;
        const restore = () => { this.plugin.restoreEditorScroll(this.filePath, this.scrollSnapshot); };
        restore();
        for (const delay of [120, 400, 900]) {
            const timer = window.setTimeout(restore, delay);
            this.scrollRestoreTimers.push(timer);
        }
    }

    private clearScrollRestoreTimers() {
        for (const timer of this.scrollRestoreTimers) window.clearTimeout(timer);
        this.scrollRestoreTimers = [];
    }

    private makeDraggable(el: HTMLElement, handle: HTMLElement) {
        let isDragging = false;
        let startX = 0, startY = 0, origLeft = 0, origTop = 0;

        handle.classList.add('sidenote-modal-drag-handle');

        handle.addEventListener('pointerdown', (e: PointerEvent) => {
            const target = e.target as HTMLElement;
            if (target.closest('button, input, textarea')) return;
            isDragging = true;
            handle.classList.add('is-dragging');
            startX = e.clientX;
            startY = e.clientY;
            const rect = el.getBoundingClientRect();
            origLeft = rect.left;
            origTop = rect.top;
            el.classList.add('sidenote-modal-drag-positioned');
            el.style.left = origLeft + 'px';
            el.style.top = origTop + 'px';

            const onMove = (ev: PointerEvent) => {
                if (!isDragging) return;
                const newLeft = Math.max(0, Math.min(window.innerWidth - el.offsetWidth, origLeft + ev.clientX - startX));
                const newTop = Math.max(0, Math.min(window.innerHeight - el.offsetHeight, origTop + ev.clientY - startY));
                el.style.left = newLeft + 'px';
                el.style.top = newTop + 'px';
            };
            const onUp = () => {
                isDragging = false;
                handle.classList.remove('is-dragging');
                document.removeEventListener('pointermove', onMove);
                document.removeEventListener('pointerup', onUp);
                document.removeEventListener('pointercancel', onUp);
            };
            document.addEventListener('pointermove', onMove);
            document.addEventListener('pointerup', onUp);
            document.addEventListener('pointercancel', onUp);
            e.preventDefault();
        });
    }

    async submitForm() {
        if (this.isSubmitting) return;
        this.persistDraft();
        this.isSubmitting = true;
        this.statusEl?.setText('保存中…');
        const submitButton = this.floatingEl?.querySelector('.sidenote-update-btn') as HTMLButtonElement | null;
        if (submitButton) submitButton.disabled = true;
        this.floatingEl?.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement>('input, button, textarea').forEach(el => el.disabled = true);
        try {
            if (this.mode === 'edit' && this.comment) {
                await this.plugin.editComment(this.comment.timestamp, this.commentText, this.colorInput, this.markType, '批注已更新', this.editBaseline);
            } else if (this.mode === 'add' && this.onSubmitAdd) {
                await this.onSubmitAdd(this.commentText, this.colorInput, this.markType);
            } else {
                throw new Error('批注保存入口不可用');
            }
            this.savedSuccessfully = true;
            this.isSubmitting = false;
            this.statusEl?.setText('已保存');
            try { this.plugin.drafts.remove(this.draftIdentity); }
            catch { new Notice('批注已保存，但旧草稿清理失败'); }
            new Notice('批注已保存');
            this.close();
        } catch (error) {
            console.error('[SideNote] 保存批注失败', error);
            new Notice(error instanceof CommentConflictError ? error.message : '保存批注失败，请重试');
            this.isSubmitting = false;
            this.statusEl?.setText(error instanceof CommentConflictError ? `保存失败 · ${error.message}` : '保存失败 · 草稿保留，请重试');
            this.floatingEl?.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement>('input, button, textarea').forEach(el => el.disabled = false);
            if (submitButton) submitButton.disabled = false;
        }
    }

    async handlePaste(e: ClipboardEvent) {
        if (!e.clipboardData) return;
        const files = e.clipboardData.files;
        if (files.length > 0) {
            e.preventDefault();
            for (let i = 0; i < files.length; i++) {
                const file = files[i];
                if (file.type.startsWith('image/')) {
                    await this.saveImageAndInsertLink(file);
                }
            }
        }
    }

    async saveImageAndInsertLink(file: File) {
        if (!this.textareaEl) return;
        try {
            const arrayBuffer = await file.arrayBuffer();
            // @ts-ignore
            const binaryHash = await generateBinaryHash(arrayBuffer);
            let availablePath: string;

            if (this.plugin.imageHashes && this.plugin.imageHashes[binaryHash]) {
                const existingPath = this.plugin.imageHashes[binaryHash];
                const existingFile = this.app.vault.getAbstractFileByPath(existingPath);
                if (existingFile instanceof TFile) {
                    availablePath = existingPath;
                    new Notice("Reused existing image.");
                } else {
                    availablePath = await this.createNewImage(arrayBuffer, file.name);
                    this.plugin.imageHashes[binaryHash] = availablePath;
                    await this.plugin.saveToolData();
                }
            } else {
                availablePath = await this.createNewImage(arrayBuffer, file.name);
                if (!this.plugin.imageHashes) this.plugin.imageHashes = {};
                this.plugin.imageHashes[binaryHash] = availablePath;
                await this.plugin.saveToolData();
            }

            const savedFile = this.app.vault.getAbstractFileByPath(availablePath);
            if (savedFile instanceof TFile) {
                const sourcePath = this.filePath || '/';
                let markdownLink = this.app.fileManager.generateMarkdownLink(savedFile, sourcePath);
                if (!markdownLink.startsWith('!')) markdownLink = '!' + markdownLink;

                const startPos = this.textareaEl.selectionStart;
                const endPos = this.textareaEl.selectionEnd;
                const text = this.textareaEl.value;
                this.textareaEl.value = text.substring(0, startPos) + markdownLink + text.substring(endPos);
                this.commentText = this.textareaEl.value;
                this.persistDraft();
                const newCursorPos = startPos + markdownLink.length;
                this.textareaEl.setSelectionRange(newCursorPos, newCursorPos);
                this.textareaEl.dispatchEvent(new Event('input'));
            }
        } catch (error) { console.error(error); new Notice('Failed to save image.'); }
    }

    async createNewImage(arrayBuffer: ArrayBuffer, originalName: string): Promise<string> {
        const folderSetting = this.plugin.toolSettings.attachmentFolder.trim() || "side-note-attachments";
        const folderPath = normalizePath(folderSetting);
        const folder = this.app.vault.getAbstractFileByPath(folderPath);
        if (!folder) await this.app.vault.createFolder(folderPath);

        // @ts-ignore
        const dateStr = window.moment().format('YYYYMMDDHHmmss');
        const extension = originalName.split('.').pop() || 'png';
        const fileName = `Pasted image ${dateStr}.${extension}`;
        const targetPath = `${folderPath}/${fileName}`;

        const fileOrPath = await this.app.vault.createBinary(targetPath, arrayBuffer).catch(async () => {
             // @ts-ignore
            return await this.app.fileManager.getAvailablePathForAttachment(fileName, folderPath);
        });
        return fileOrPath instanceof TFile ? fileOrPath.path : (fileOrPath);
    }
}

// --- Setting Tab ---

class SideNoteSettingTab extends PluginSettingTab {
    plugin: SideNote;
    constructor(app: App, plugin: SideNote) { super(app, plugin); }

    /**
     * Obsidian 1.13+ uses these definitions for rendering and settings search.
     * Older releases ignore this method and continue to use display().
     */
    getSettingDefinitions() {
        const orphanedCount = this.plugin.commentManager.getOrphanedCommentCount();
        return [
            {
                name: "批注排序",
                desc: "选择侧栏中批注的排列方式。",
                render: (setting: Setting) => setting.addDropdown((dropdown) => dropdown
                    .addOption("timestamp", "按创建时间")
                    .addOption("position", "按正文位置")
                    .setValue(this.plugin.toolSettings.commentSortOrder)
                    .onChange(async (value: "timestamp" | "position") => {
                        this.plugin.toolSettings.commentSortOrder = value;
                        await this.plugin.saveToolData();
                        this.plugin.refreshViews();
                    }))
            },
            {
                name: "显示批注标记",
                desc: "在编辑视图和阅读视图中显示批注的视觉标记。",
                render: (setting: Setting) => setting.addToggle((toggle) => toggle
                    .setValue(this.plugin.toolSettings.showHighlights)
                    .onChange(async (value: boolean) => {
                        this.plugin.toolSettings.showHighlights = value;
                        await this.plugin.saveToolData();
                        this.plugin.refreshEditorDecorations();
                    }))
            },
            {
                name: "启用选区工具栏",
                desc: "选中文字后显示快速批注工具栏。",
                render: (setting: Setting) => setting.addToggle((toggle) => toggle
                    .setValue(this.plugin.toolSettings.enableSelectionToolbar)
                    .onChange(async (value: boolean) => {
                        this.plugin.toolSettings.enableSelectionToolbar = value;
                        await this.plugin.saveToolData();
                    }))
            },
            {
                name: "显示 Markdown 工具栏",
                desc: "在编辑器顶部显示标题、加粗、列表、链接等语法按钮，减少手动输入 Markdown 标记。",
                render: (setting: Setting) => setting.addToggle((toggle) => toggle
                    .setValue(this.plugin.toolSettings.enableMarkdownToolbar !== false)
                    .onChange(async (value: boolean) => {
                        this.plugin.toolSettings.enableMarkdownToolbar = value;
                        await this.plugin.saveToolData();
                        this.plugin.syncMarkdownToolbars();
                    }))
            },
            {
                name: "启用拖动调整层级",
                desc: "在正文左侧显示拖动手柄，拖动可移动段落、列表项或标题，并让批注跟随原文。",
                render: (setting: Setting) => setting.addToggle((toggle) => toggle
                    .setValue(this.plugin.toolSettings.enableBlockDrag !== false)
                    .onChange(async (value: boolean) => {
                        this.plugin.toolSettings.enableBlockDrag = value;
                        await this.plugin.saveToolData();
                        this.plugin.refreshEditorDecorations();
                    }))
            },
            {
                name: "快捷键设置",
                desc: "加粗、高亮、批注、下划线都已注册为 Obsidian 命令，可在 Obsidian 快捷键设置中自定义绑定。",
                render: (setting: Setting) => setting.setHeading()
            },
            ...SHORTCUT_COMMANDS.map((command) => ({
                name: command.label,
                desc: `打开 Obsidian 快捷键设置并搜索：${command.commandName}`,
                render: (setting: Setting) => setting.addButton((button) => button
                    .setButtonText("设置快捷键")
                    .onClick(() => this.plugin.openHotkeySettings(command.commandName)))
            })),
            {
                name: "新批注默认颜色",
                desc: "仅影响之后创建的批注。",
                render: (setting: Setting) => setting.addColorPicker((colorPicker) => colorPicker
                    .setValue(this.plugin.toolSettings.highlightColor || DEFAULT_SETTINGS.highlightColor)
                    .onChange(async (value: string) => {
                        this.plugin.toolSettings.highlightColor = value;
                        await this.plugin.saveToolData();
                        this.plugin.applyHighlightColor();
                    }))
            },
            {
                name: "标记透明度",
                render: (setting: Setting) => setting.addSlider((slider) => slider
                    .setLimits(0, 1, 0.1)
                    .setValue(this.plugin.toolSettings.highlightOpacity ?? 0.2)
                    .onChange(async (value: number) => {
                        this.plugin.toolSettings.highlightOpacity = value;
                        await this.plugin.saveToolData();
                        this.plugin.applyHighlightColor();
                    }))
            },
            {
                name: "Markdown 批注备份文件夹",
                render: (setting: Setting) => setting.addText((text) => text
                    .setPlaceholder("Side-note-comments")
                    .setValue(this.plugin.toolSettings.markdownFolder || "")
                    .onChange(async (value) => {
                        this.plugin.toolSettings.markdownFolder = value.trim() || "side-note-comments";
                        await this.plugin.saveToolData();
                    }))
            },
            {
                name: "批注附件文件夹",
                render: (setting: Setting) => setting.addText((text) => text
                    .setPlaceholder("Side-note-attachments")
                    .setValue(this.plugin.toolSettings.attachmentFolder || "")
                    .onChange(async (value) => {
                        this.plugin.toolSettings.attachmentFolder = value.trim() || "side-note-attachments";
                        await this.plugin.saveToolData();
                    }))
            },
            {
                name: "批注数据文件夹",
                desc: "按笔记保存批注数据；修改后请重新加载插件。",
                render: (setting: Setting) => setting.addText((text) => text
                    .setPlaceholder("Side-note-data")
                    .setValue(this.plugin.toolSettings.commentsDataFolder || "")
                    .onChange(async (value) => {
                        this.plugin.toolSettings.commentsDataFolder = value.trim() || "side-note-data";
                        await this.plugin.saveToolData();
                    }))
            },
            {
                name: "创建 Markdown 备份",
                render: (setting: Setting) => setting.addButton((button) => button
                    .setButtonText("创建备份")
                    .onClick(async () => {
                        await this.plugin.migrateInlineCommentsToMarkdown();
                        new Notice("Markdown 备份已创建");
                    }))
            },
            {
                name: "孤立批注",
                desc: `当前有 ${orphanedCount} 条孤立批注。`
            },
            {
                name: "批量修复定位异常",
                desc: "先校验原位置，再按唯一文本、标题段和上下文自动恢复；无法确定的仍保留，不静默误绑。",
                render: (setting: Setting) => setting.addButton((button) => button
                    .setButtonText("批量修复")
                    .setDisabled(orphanedCount === 0)
                    .onClick(async () => {
                        await this.plugin.repairOrphanedComments();
                        (this as unknown as PluginSettingTab & { update(): void }).update();
                    }))
            },
            {
                name: "删除孤立批注",
                render: (setting: Setting) => setting.addButton((button) => button
                    .setButtonText(`删除 ${orphanedCount} 条孤立批注`)
                    .setWarning()
                    .setDisabled(orphanedCount === 0)
                    .onClick(async () => {
                        try { const deleted = await this.plugin.deleteOrphanedComments(); new Notice(`已删除 ${deleted} 条孤立批注`); }
                        catch { new Notice('删除保存失败，批注已保留，请重试'); }
                        (this as unknown as PluginSettingTab & { update(): void }).update();
                    }))
            }
        ];
    }

    display(): void {
        const { containerEl } = this;
        containerEl.empty();
        new Setting(containerEl).setName("批注排序").setDesc("选择侧栏中批注的排列方式。")
            .addDropdown((dropdown) => dropdown.addOption("timestamp", "按创建时间").addOption("position", "按正文位置")
                .setValue(this.plugin.toolSettings.commentSortOrder).onChange(async (value: "timestamp" | "position") => {
                    this.plugin.toolSettings.commentSortOrder = value;
                    await this.plugin.saveToolData();
                    this.plugin.refreshViews();
                }));
        new Setting(containerEl).setName("显示批注标记").setDesc("在编辑视图和阅读视图中显示批注的视觉标记。")
            .addToggle((toggle) => toggle.setValue(this.plugin.toolSettings.showHighlights).onChange(async (value: boolean) => {
                    this.plugin.toolSettings.showHighlights = value;
                    await this.plugin.saveToolData();
                    this.plugin.refreshEditorDecorations();
                }));
        new Setting(containerEl).setName("启用选区工具栏").setDesc("选中文字后显示快速批注工具栏。")
            .addToggle((toggle) => toggle.setValue(this.plugin.toolSettings.enableSelectionToolbar).onChange(async (value: boolean) => {
                    this.plugin.toolSettings.enableSelectionToolbar = value;
                    await this.plugin.saveToolData();
                }));
        new Setting(containerEl).setName("显示 Markdown 工具栏").setDesc("在编辑器顶部显示标题、加粗、列表、链接等语法按钮，减少手动输入 Markdown 标记。")
            .addToggle((toggle) => toggle.setValue(this.plugin.toolSettings.enableMarkdownToolbar !== false).onChange(async (value: boolean) => {
                    this.plugin.toolSettings.enableMarkdownToolbar = value;
                    await this.plugin.saveToolData();
                    this.plugin.syncMarkdownToolbars();
                }));
        new Setting(containerEl).setName("启用拖动调整层级").setDesc("在正文左侧显示拖动手柄，拖动可移动段落、列表项或标题，并让批注跟随原文。")
            .addToggle((toggle) => toggle.setValue(this.plugin.toolSettings.enableBlockDrag !== false).onChange(async (value: boolean) => {
                    this.plugin.toolSettings.enableBlockDrag = value;
                    await this.plugin.saveToolData();
                    this.plugin.refreshEditorDecorations();
                }));
        new Setting(containerEl)
            .setName("快捷键设置")
            .setDesc("加粗、高亮、批注、下划线都已注册为 Obsidian 命令，可在 Obsidian 快捷键设置中自定义绑定。")
            .setHeading();
        SHORTCUT_COMMANDS.forEach((command) => {
            new Setting(containerEl)
                .setName(command.label)
                .setDesc(`打开 Obsidian 快捷键设置并搜索：${command.commandName}`)
                .addButton((button) => button
                    .setButtonText("设置快捷键")
                    .onClick(() => this.plugin.openHotkeySettings(command.commandName)));
        });
        new Setting(containerEl).setName("新批注默认颜色").setDesc("仅影响之后创建的批注。") .addColorPicker((colorPicker) =>
                colorPicker.setValue(this.plugin.toolSettings.highlightColor || DEFAULT_SETTINGS.highlightColor).onChange(async (value: string) => {
                    this.plugin.toolSettings.highlightColor = value;
                    await this.plugin.saveToolData();
                    this.plugin.applyHighlightColor();
                }));
        new Setting(containerEl).setName("标记透明度").addSlider((slider) =>
                slider.setLimits(0, 1, 0.1).setValue(this.plugin.toolSettings.highlightOpacity ?? 0.2).onChange(async (value: number) => {
                    this.plugin.toolSettings.highlightOpacity = value;
                    await this.plugin.saveToolData();
                    this.plugin.applyHighlightColor();
                }));
        new Setting(containerEl).setName("Markdown 批注备份文件夹").addText((text) =>
                text.setPlaceholder("Side-note-comments").setValue(this.plugin.toolSettings.markdownFolder || "").onChange(async (value) => {
                    this.plugin.toolSettings.markdownFolder = value.trim() || "side-note-comments";
                    await this.plugin.saveToolData();
                }));
        new Setting(containerEl).setName("批注附件文件夹").addText((text) =>
                text.setPlaceholder("Side-note-attachments").setValue(this.plugin.toolSettings.attachmentFolder || "").onChange(async (value) => {
                    this.plugin.toolSettings.attachmentFolder = value.trim() || "side-note-attachments";
                    await this.plugin.saveToolData();
                }));
        new Setting(containerEl).setName("批注数据文件夹").setDesc("按笔记保存批注数据；修改后请重新加载插件。") .addText((text) =>
                text.setPlaceholder("Side-note-data").setValue(this.plugin.toolSettings.commentsDataFolder || "").onChange(async (value) => {
                    this.plugin.toolSettings.commentsDataFolder = value.trim() || "side-note-data";
                    await this.plugin.saveToolData();
                }));
        new Setting(containerEl).setName("创建 Markdown 备份").addButton((button) =>
                button.setButtonText("创建备份").onClick(async () => {
                    await this.plugin.migrateInlineCommentsToMarkdown();
                    new Notice("Markdown 备份已创建");
                }));
        const orphanedCount = this.plugin.commentManager.getOrphanedCommentCount();
        new Setting(containerEl).setName("孤立批注").setDesc(`当前有 ${orphanedCount} 条孤立批注。`);
        new Setting(containerEl).setName("批量修复定位异常").setDesc("先校验原位置，再按唯一文本、标题段和上下文自动恢复；无法确定的仍保留。")
            .addButton((button) => button.setButtonText("批量修复").onClick(async () => {
                await this.plugin.repairOrphanedComments();
                this.display();
            }).setDisabled(orphanedCount === 0));
        new Setting(containerEl).addButton((button) =>
                button.setButtonText(`删除 ${orphanedCount} 条孤立批注`).setWarning().onClick(async () => {
                    try { const deleted = await this.plugin.deleteOrphanedComments(); new Notice(`已删除 ${deleted} 条孤立批注`); }
                    catch { new Notice('删除保存失败，批注已保留，请重试'); }
                    this.display();
                }).setDisabled(orphanedCount === 0));
    }
}

// --- Main Plugin Class ---

export default class SideNote extends MindmapPluginBase {
    private pendingAnchorSaves=new Set<string>();
    getMarkdownTextMarks(path: string): SourceTextMark[] {
        if (!this.commentManager) return [];
        const marks: SourceTextMark[] = [];
        for (const comment of this.visibleMarks(path)) {
            const { absoluteFrom: from, absoluteTo: to, selectedText: text, isOrphaned } = comment;
            const format = comment.markType ?? 'highlight';
            if (isOrphaned || format === 'none' || from === undefined || to === undefined) continue;
            marks.push({ from, to, text, format, color: comment.color || this.toolSettings.highlightColor });
        }
        return marks;
    }
    /** Serialize source writes with anchor persistence so file-change handlers cannot race them. */
    async commitMarkdownSync(path:string,before:string,after:string,spans:SourceSpan[],commit:(guard?:()=>void)=>Promise<void>):Promise<void>{
        await this.enqueueMutation(async()=>{
            const guard=()=>{const live=this.getEditorTextForFile(path);if(live!==null&&live!==before&&live!==after)throw Error('Markdown 编辑器有更新内容，请等待同步后重试；未覆盖原文。');};
            guard();
            if(before===after){await commit(guard);return;}
            const anchors=this.commentManager.getCommentsForFile(path).map(comment=>({comment,from:comment.absoluteFrom,to:comment.absoluteTo,text:comment.selectedText,orphaned:comment.isOrphaned}));
            await commit(guard);
            const latest=this.getEditorTextForFile(path);
            if(latest!==null&&latest!==before&&latest!==after){this.pendingAnchorSaves.add(path);this.scheduleAnchorCheck(path);return;}
            for(const {comment,from,to,text,orphaned} of anchors){
                if(comment.anchorSourceFingerprint===sourceFingerprint(after))continue;
                if(orphaned||typeof from!=='number'||typeof to!=='number'||before.slice(from,to)!==text)continue;
                const mapped=mapSyncRange(spans,from,to)??mapSyncRangeAfterWhitespaceDeletion(spans,before,after,from,to);
                if(!mapped)continue;
                const selected=after.slice(mapped.from,mapped.to);
                const hash=selected===text?comment.selectedTextHash:await generateHash(selected);
                // Hashing can yield to a newer editor transaction; never overwrite its anchors.
                const live=this.getEditorTextForFile(path);
                if(comment.absoluteFrom!==from||comment.absoluteTo!==to||comment.selectedText!==text||live!==null&&live!==before&&live!==after){this.pendingAnchorSaves.add(path);this.scheduleAnchorCheck(path);return;}
                Object.assign(comment,rebindComment(comment,after,mapped.from,mapped.to,hash),{anchorSourceFingerprint:sourceFingerprint(after)});
            }
            const validation=this.commentManager.getCommentsForFile(path).map(target=>({target,value:{...target}}));
            const candidates=validation.map(({value})=>({...value}));
            await new CommentManager(candidates).updateCommentCoordinatesForFile(after,path);
            const currentSource=this.getEditorTextForFile(path);
            if(currentSource!==null&&currentSource!==before&&currentSource!==after||validation.some(({target,value})=>JSON.stringify(target)!==JSON.stringify(value))){this.pendingAnchorSaves.add(path);this.scheduleAnchorCheck(path);return;}
            validation.forEach(({target},i)=>Object.assign(target,candidates[i]));
            if(anchors.length)try{await this.saveCommentsForSingleFile(path);this.pendingAnchorSaves.delete(path);}catch(error){
                // The source is already committed. Keep the deterministic new anchors in memory.
                this.pendingAnchorSaves.add(path);this.scheduleAnchorCheck(path,true);new Notice(`原文已同步，批注坐标保存待重试：${String(error)}`);throw error;
            }
            this.refreshViews();this.refreshEditorDecorations();
        });
    }

    private async migrateLegacyMindmapNotes():Promise<void>{
        let migrated=0;
        for(const file of this.app.vault.getMarkdownFiles()){
            if(this.unloading)return;
            try{
                const source=this.getEditorTextForFile(file.path)??await this.app.vault.read(file);
                const record=this.markdownMaps.get(file.path);
                const result=repairMindmapMarkdown(source,file.basename,record,this.rootRule());if(!result)continue;
                // Recheck in Vault.process; concurrent user edits are never overwritten.
                await this.markdownMaps.set(file.path,{source:result.text,doc:result.doc,legacySource:source,quoteGapRepair:1,quoteGapRepairBefore:source},JSON.stringify(record??null));
                const pendingRecord=this.markdownMaps.get(file.path)!;
                await this.commitMarkdownSync(file.path,source,result.text,result.spans,async guard=>{
                    await this.app.vault.process(file,disk=>{guard?.();if(disk!==source)throw Error('迁移期间原文已变化，已跳过');return result.text;});
                });
                await this.markdownMaps.set(file.path,{...pendingRecord,quoteGapRepairBefore:undefined},JSON.stringify(pendingRecord));
                if(source!==result.text)migrated++;
            }catch(error){console.error('旧脑图标记迁移未完成，原数据已保留',file.path,error);}
        }
        if(migrated)new Notice(`已修复 ${migrated} 篇脑图笔记的旧标记及引用前空行，样式与批注已保留。`);
    }
    preferences: Preferences = { filter: {}, presets: [] };
    drafts: DraftStore;
    pendingRebind: Comment | null = null;
    private preferenceQueue: Promise<void> = Promise.resolve();
    private preferenceLoadFailed = false;
    private loadedCommentPaths = new Set<string>();
    private unreadableCommentPaths = new Set<string>();
    private writeQueue: Promise<void> = Promise.resolve();
    private mutationQueue: Promise<void> = Promise.resolve();

    private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
        const result = this.writeQueue.then(task);
        this.writeQueue = result.then(() => undefined, () => undefined);
        return result;
    }

    private enqueueMutation<T>(task: () => Promise<T>): Promise<T> {
        const result = this.mutationQueue.then(task);
        this.mutationQueue = result.then(() => undefined, () => undefined);
        return result;
    }

    private preferencePath() { return normalizePath(`${this.app.vault.configDir}/plugins/${this.manifest.id}/enhancements.json`); }

    async loadPreferences() {
        const path = this.preferencePath();
        if (!await this.app.vault.adapter.exists(path)) return;
        try {
            const value = JSON.parse(await this.app.vault.adapter.read(path)) as Preferences;
            const validFilter = (filter: CommentFilter) => !!filter && typeof filter === 'object' &&
                (filter.color === undefined || (typeof filter.color === 'string' && (!filter.color || /^#[0-9a-f]{6}$/i.test(filter.color)))) &&
                (filter.markType === undefined || ['', 'highlight', 'underline', 'strikethrough', 'bold', 'text-color', 'none'].includes(filter.markType)) &&
                (filter.orphanOnly === undefined || typeof filter.orphanOnly === 'boolean') &&
                (filter.content === undefined || filter.content === 'comments' || filter.content === 'marks');
            if (!value || !validFilter(value.filter) || !Array.isArray(value.presets) || value.presets.some(p => !p || typeof p.name !== 'string' || !validFilter(p.filter))) throw Error('invalid preferences');
            this.preferences = value;
        } catch (error) { this.preferenceLoadFailed = true; console.error(error); new Notice('筛选配置读取失败，已保留原文件；当前筛选仅本次有效。'); }
    }

    savePreferences(): Promise<void> {
        if (this.preferenceLoadFailed) return Promise.reject(Error('筛选配置读取失败'));
        const snapshot = JSON.stringify(this.preferences, null, 2);
        const result = this.preferenceQueue.then(() => this.app.vault.adapter.write(this.preferencePath(), snapshot));
        this.preferenceQueue = result.catch(() => {});
        return result;
    }

    showDrafts() {
        const modal = new Modal(this.app); modal.titleEl.setText('本机未保存草稿');
        let drafts: Draft[];
        try { drafts = this.drafts.list().sort((a, b) => b.updatedAt - a.updatedAt); }
        catch { new Notice('草稿读取失败，原数据已保留'); return; }
        if (!drafts.length) modal.contentEl.createEl('p', { text: '没有未保存草稿。' });
        drafts.forEach(draft => {
            const row = modal.contentEl.createDiv('sidenote-draft-row');
            row.createEl('strong', { text: draft.filePath });
            row.createEl('p', { text: draft.selectedText.slice(0, 100) });
            row.createEl('small', { text: `${new Date(draft.updatedAt).toLocaleString()} · ${draft.commentText.slice(0, 60)}` });
            const fullText = row.createEl('textarea', { attr: { 'aria-label': '草稿完整内容', readonly: 'true', rows: '3' } });
            fullText.value = draft.commentText;
            row.createEl('button', { text: '复制内容' }).onclick = () => { void navigator.clipboard.writeText(draft.commentText).then(() => new Notice('已复制草稿内容'), () => new Notice('复制失败，可在文本框全选复制')); };
            row.createEl('button', { text: '恢复编辑' }).onclick = async () => {
                try { await this.restoreDraft(draft); modal.close(); }
                catch (error) { new Notice(error instanceof Error ? error.message : '恢复草稿失败'); }
            };
            row.createEl('button', { text: '丢弃草稿' }).onclick = () => {
                const confirmation = new Modal(this.app); confirmation.titleEl.setText('丢弃这份未保存草稿？');
                confirmation.contentEl.createEl('p', { text: draft.commentText || '此草稿包含样式或颜色更改。' });
                confirmation.contentEl.createEl('button', { text: '确认丢弃', cls: 'mod-warning' }).onclick = () => {
                    try { this.drafts.remove(draft.key); row.remove(); confirmation.close(); }
                    catch { new Notice('丢弃草稿失败'); }
                }; confirmation.open();
            };
        }); modal.open();
    }

    private async restoreDraft(draft: Draft) {
        if (draft.timestamp !== undefined) {
            const comment = this.comments.find(c => c.filePath === draft.filePath && c.timestamp === draft.timestamp);
            if (!comment) throw Error('原批注已不存在，草稿仍保留，可复制后手动新增。');
            new CommentModal(this.app, this, { mode: 'edit', comment, restoredDraft: draft }).open();
            return;
        }
        const file = this.app.vault.getAbstractFileByPath(draft.filePath);
        if (!(file instanceof TFile)) throw Error('原笔记不存在，草稿已保留。');
        const text = this.getEditorTextForFile(file.path) ?? await this.app.vault.read(file);
        let from = draft.from, to = draft.to;
        if (text.slice(from, to) !== draft.selectedText) {
            from = text.indexOf(draft.selectedText); to = from + draft.selectedText.length;
            if (from < 0 || text.indexOf(draft.selectedText, from + 1) >= 0) throw Error('草稿引用位置已变化或存在重复，请在原文重新选择后添加；草稿内容仍在此窗口，可复制。');
        }
        const anchored = rebindComment({ filePath: file.path, selectedText: '', selectedTextHash: '', comment: '', timestamp: Date.now(), startLine: 0, startChar: 0, endLine: 0, endChar: 0 }, text, from, to, await generateHash(draft.selectedText));
        const existing = this.findCommentForRange(file.path, anchored.selectedText, from, to, anchored.startLine, anchored.startChar, anchored.endLine, anchored.endChar);
        if (existing) throw Error('该位置已有批注，请编辑现有批注；草稿已保留，避免重复添加。');
        new CommentModal(this.app, this, { mode: 'add', filePath: file.path, selectedText: draft.selectedText, anchorFrom: from, anchorTo: to, restoredDraft: draft,
            onSubmitAdd: async (comment, color, markType) => {
                const current = this.getEditorTextForFile(file.path) ?? await this.app.vault.read(file);
                if (current !== text) throw Error('原文再次变化，请重新定位后保存');
                await this.addComment({ ...anchored, comment, color, markType });
            } }).open();
    }

    private async anchorText(file: TFile) {
        return this.getEditorTextForFile(file.path) ?? (await this.app.vault.read(file)).replace(/\r\n/g, '\n');
    }

    async reviewPositions(target: Comment) {
        const file = this.app.vault.getAbstractFileByPath(target.filePath);
        if (!(file instanceof TFile)) { new Notice('找不到原笔记，请先恢复文件'); return; }
        const version = JSON.stringify(target);
        let text: string;
        try { text = await this.anchorText(file); }
        catch { new Notice('无法读取原笔记，请重试'); return; }
        const choices = this.commentManager.repairCandidates(text, target);
        const modal = new Modal(this.app);
        modal.titleEl.setText('选择批注位置');
        const body = modal.contentEl.createDiv('sidenote-repair');
        body.createEl('strong', { text: target.selectedText });
        if (target.comment) body.createDiv({cls: 'sidenote-repair-body', text: target.comment});
        const hint = body.createDiv('sidenote-repair-hint');
        hint.setText(choices.length ? `共 ${choices.length} 处，按上下文匹配程度排列。选中后确认绑定。` : '没有找到完全相同的原文，可手动框选新引用。');
        if (target.contextBefore || target.contextAfter) {
            const original = body.createDiv('sidenote-repair-original');
            original.createSpan({text: '原位置附近  ' + (target.contextBefore ?? '').slice(-32)});
            original.createEl('mark', {text: target.selectedText});
            original.createSpan({text: (target.contextAfter ?? '').slice(0,32)});
        }
        const list = body.createDiv('sidenote-repair-list');
        const footer = body.createDiv('sidenote-repair-footer');
        const manual = footer.createEl('button', {text:'手动框选'});
        manual.onclick = () => { modal.close(); void this.beginRebind(target); };
        const save = footer.createEl('button', {text:'确认绑定', cls:'mod-cta'});
        save.disabled = true;
        let selected: number | null = null;
        let shown = 0;
        const more = list.createEl('button', {text:'显示更多位置'});
        const append = () => {
            for (const item of choices.slice(shown, shown + 30)) {
                const from = item.index, to = from + target.selectedText.length;
                const prefix = text.slice(0,from);
                const line = prefix.split('\n').length;
                const title = this.getHeadingPath(text,line-1).slice(-2).join(' › ');
                const row = list.createEl('button',{cls:'sidenote-repair-row'});
                row.setAttribute('aria-pressed','false');
                const status = item.occupied ? '已有其他批注' : item.flanked ? '前后段落吻合' : item.strength ? '上下文相似' : '';
                row.createEl('small',{text:[`第 ${item.ordinal+1} 处 · 第 ${line} 行`, title, status].filter(Boolean).join('  ·  ')});
                const sample = row.createSpan();
                sample.createSpan({text: prefix.slice(-50)});
                sample.createEl('mark',{text:target.selectedText});
                sample.createSpan({text:text.slice(to,to+55)});
                row.disabled = item.occupied;
                row.onclick = () => {
                    list.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed','false');
                    row.setAttribute('aria-pressed','true');
                    selected = from; save.disabled = false;
                };
            }
            shown += 30;
            more.hidden = shown >= choices.length;
            list.appendChild(more);
        };
        more.onclick = append;
        append();
        save.onclick = async () => {
            if (selected === null) return;
            const from = selected, to = from + target.selectedText.length;
            save.disabled = true; manual.disabled = true;
            try {
                await this.enqueueMutation(async () => {
                    const hash = await generateHash(target.selectedText);
                    if (await this.anchorText(file) !== text || file.path !== target.filePath ||
                        !this.comments.includes(target) || JSON.stringify(target) !== version) throw Error('原文或批注已变化，请重新打开候选列表');
                    const replacement = rebindComment(target,text,from,to,hash);
                    const other = this.findCommentForRange(file.path,target.selectedText,from,to,
                        replacement.startLine,replacement.startChar,replacement.endLine,replacement.endChar);
                    if (other && other !== target) throw Error('该位置已有批注，请选择另一处');
                    const before = {...target};
                    Object.assign(target, replacement, {anchorSourceFingerprint: sourceFingerprint(text)});
                    try { await this.saveCommentsForSingleFile(file.path); }
                    catch { restoreComment(target,before); throw Error('保存失败，原批注已保留'); }
                    if (this.pendingRebind === target) this.pendingRebind = null;
                });
                modal.close(); this.refreshViews(); this.refreshEditorDecorations();
                new Notice(`已绑定至第 ${target.startLine + 1} 行`);
            } catch (error) {
                save.disabled = false; manual.disabled = false;
                new Notice(error instanceof Error ? error.message : '未保存，请重试');
            }
        };
        modal.open();
    }

    async beginRebind(comment: Comment) {
        this.pendingRebind = comment;
        const file = this.app.vault.getAbstractFileByPath(comment.filePath);
        if (!(file instanceof TFile)) { this.pendingRebind = null; new Notice('原笔记不存在，请先恢复原笔记'); return; }
        let leaf: WorkspaceLeaf | undefined;
        this.app.workspace.iterateAllLeaves(candidate => { if (candidate.view instanceof MarkdownView && candidate.view.file?.path === file.path) leaf = candidate; });
        if (!leaf) leaf = this.app.workspace.getLeaf('tab');
        await leaf.openFile(file); this.app.workspace.setActiveLeaf(leaf, { focus: true });
        this.refreshViews();
        new Notice('请在原笔记编辑模式选中新的引用文字，再点击“绑定所选文字”或运行“确认重新绑定”命令。', 8000);
    }

    confirmRebind(editor: Editor, filePath: string) {
        const target = this.pendingRebind;
        if (!target || target.filePath !== filePath) { new Notice('请在待绑定批注所属的笔记中选择文字'); return; }
        const text = editor.getValue(), from = editor.posToOffset(editor.getCursor('from')), to = editor.posToOffset(editor.getCursor('to'));
        if (!editor.getSelection().trim()) { new Notice('请先选择要绑定的文字'); return; }
        const modal = new Modal(this.app); modal.titleEl.setText('确认重新绑定原文');
        modal.contentEl.createEl('p', { text: `原引用：${target.selectedText}` });
        modal.contentEl.createEl('p', { text: `新引用：${text.slice(from, to)}` });
        modal.contentEl.createEl('p', { text: '批注正文、创建时间、颜色和样式均保留。' });
        const save = modal.contentEl.createEl('button', { text: '确认绑定', cls: 'mod-cta' });
        save.onclick = async () => {
            save.disabled = true;
            try {
                await this.enqueueMutation(async () => {
                if (this.pendingRebind !== target || !this.comments.includes(target) || editor.getValue() !== text) throw Error('原文或批注已变化，请重新选择');
                const replacement = rebindComment(target, text, from, to, await generateHash(text.slice(from, to)));
                replacement.anchorSourceFingerprint=sourceFingerprint(text);
                const occupied = this.findCommentForRange(filePath, replacement.selectedText, from, to, replacement.startLine, replacement.startChar, replacement.endLine, replacement.endChar);
                if (occupied && occupied !== target) throw Error('该位置已有批注，请选择另一处');
                if (editor.getValue() !== text) throw Error('原文已变化，请重新选择');
                const before = { ...target }; Object.assign(target, replacement);
                try { await this.saveCommentsForSingleFile(filePath); }
                catch (error) { restoreComment(target, before); throw error; }
                this.pendingRebind = null; this.refreshViews(); this.refreshEditorDecorations(); modal.close(); new Notice('批注已重新绑定');
                });
            } catch (error) { save.disabled = false; new Notice(error instanceof Error ? error.message : '绑定保存失败'); }
        }; modal.open();
    }
    commentManager: CommentManager;
    toolSettings: SideNoteSettings;
    /** Child component for the fused table toolkit; unloaded with this plugin. */
    excelTool: Plugin | null = null;
    private excelToolData: Record<string, unknown> | null = null;
    comments: Comment[] = [];
    imageHashes: Record<string, string> = {};
    private orphanNoticeTimer: number | null = null;
    private pendingOrphans: Comment[] = [];
    private readonly notifiedOrphans = new Set<string>();
    private activeOrphanNotice: Notice | null = null;
    private anchorCheckTimer: number | null = null;
    private readonly pendingAnchorChecks = new Set<string>();
    private readonly anchorCheckAttempts = new Map<string, number>();
    private unloading = false;
    private needsCommentStorageMigration = false;
    private readonly loadedCommentContents = new Map<string, string>();
    private storageCleanupWarned = false;
    private commentDataReloadTimer: number | null = null;
    private commentDataReloadAttempts = 0;
    private initialCommentReloadNeeded = false;
    private commentDataLoaded = false;
    private readonly pendingNoteRenames = new Map<string, { newPath: string; attempts: number }>();
    private renameRetryTimer: number | null = null;
    private isSaving: boolean = false;
    private editorViews: Set<EditorView> = new Set();
    /** Last non-zero scroll position per note, so a modal edit can return the reader there. */
    private readonly lastEditorScroll: Map<string, number> = new Map();
    private readonly markdownToolbars: Map<MarkdownView, () => void> = new Map();
    private renderedTableHighlightTimers: number[] = [];
    private selectionToolbarObserver: MutationObserver | null = null;
    private readingViewSections: Map<HTMLElement, ReadingViewSectionState> = new Map();
    private readingTooltipEl: HTMLElement | null = null;
    private readingTooltipComponent: Component | null = null;
    private readingTooltipHideTimer: number | null = null;

    public hideSelectionToolbars() {
        document.dispatchEvent(new CustomEvent("sidenote-hide-selection-toolbar"));
        document.querySelectorAll('.sidenote-selection-toolbar').forEach(el => el.remove());
    }

    private registerSelectionToolbarDismissal() {
        this.registerDomEvent(document, 'pointerdown', (event) => {
            const target = event.target as HTMLElement | null;
            this.quickToolbarRequest++;
            if (!target?.closest('.sidenote-selection-toolbar')) {
                this.hideSelectionToolbars();
            }
        }, { capture: true });

        this.registerDomEvent(document, 'focusin', (event) => {
            const target = event.target as HTMLElement | null;
            if (target && !target.closest('.sidenote-selection-toolbar, .cm-editor')) {
                this.hideSelectionToolbars();
            }
        }, { capture: true });

        this.registerDomEvent(document, 'keydown', (event) => {
            if (event.key === 'Escape') { this.quickToolbarRequest++; this.hideSelectionToolbars(); }
        }, { capture: true });

        this.registerDomEvent(window, 'blur', () => this.hideSelectionToolbars());

        this.selectionToolbarObserver = new MutationObserver((mutations) => {
            const overlaySelector = '.modal-container, .menu, .popover, .suggestion-container, .prompt';
            const overlayAdded = mutations.some(mutation =>
                Array.from(mutation.addedNodes).some(node =>
                    node.instanceOf(HTMLElement) &&
                    (node.matches(overlaySelector) || Boolean(node.querySelector(overlaySelector)))
                )
            );
            if (overlayAdded) this.hideSelectionToolbars();
        });
        this.selectionToolbarObserver.observe(document.body, { childList: true, subtree: true });
        this.register(() => {
            this.selectionToolbarObserver?.disconnect();
            this.selectionToolbarObserver = null;
            this.hideSelectionToolbars();
        });
    }

    public async renderCommentContent(markdown: string, container: HTMLElement, sourcePath: string) {
        const component = new Component();
        component.load();
        await MarkdownRenderer.render(this.app, markdown, container, sourcePath, component);
        restoreQuoteLevels(container, markdown);
        this.preserveCommentLineBreaks(container);
        container.addEventListener("click", (e) => {
            const target = e.target as HTMLElement;
            const link = target.closest("a");
            if (link) {
                e.stopPropagation();
                if (link.classList.contains("internal-link")) {
                    e.preventDefault();
                    const href = link.getAttribute("data-href");
                    if (href) {
                        const newLeaf = e.metaKey || e.ctrlKey;
                        void this.app.workspace.openLinkText(href, sourcePath, newLeaf);
                    }
                }
            }
        });
        const embedRegex = /!\[\[([^\]|]+?)(\|[^\]]+?)?\]\]/g;
        let match;
        while ((match = embedRegex.exec(markdown)) !== null) {
            const filename = match[1];
            const file = this.app.metadataCache.getFirstLinkpathDest(filename, sourcePath);
            if (file instanceof TFile) {
                const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
                let textNode;
                while ((textNode = walker.nextNode())) {
                    if (textNode.textContent?.includes(match[0])) {
                        const embedSpan = createSpan();
                        embedSpan.className = 'internal-embed';
                        const img = createEl('img');
                        img.src = this.app.vault.getResourcePath(file);
                        img.alt = file.basename;
                        img.classList.add('sidenote-embedded-image');
                        embedSpan.appendChild(img);
                        const parent = textNode.parentNode;
                        if (parent) {
                            const parts = textNode.textContent.split(match[0]);
                            parent.insertBefore(document.createTextNode(parts[0]), textNode);
                            parent.insertBefore(embedSpan, textNode);
                            textNode.textContent = parts.slice(1).join(match[0]);
                        }
                        break; 
                    }
                }
            }
        }
        container.querySelectorAll('.internal-embed').forEach((embed) => {
            if (embed.instanceOf(HTMLElement) && !embed.querySelector('img')) {
                const src = embed.getAttribute('src') || embed.getAttribute('alt') || embed.textContent?.replace(/^\[\[|\]\]$/g, '');
                 if (src) {
                    const file = this.app.metadataCache.getFirstLinkpathDest(src, sourcePath);
                    if (file instanceof TFile) {
                        embed.empty();
                        const img = embed.createEl('img');
                        img.src = this.app.vault.getResourcePath(file);
                        img.alt = file.basename;
                        img.classList.add('sidenote-embedded-image');
                    }
                 }
            }
        });
    }

    private registerReadingViewSection(el: HTMLElement, ctx: MarkdownPostProcessorContext) {
        if (el.closest(".sidenote-view-container, .sidenote-tooltip, .sidenote-comment-modal")) return;

        const sectionInfo = ctx.getSectionInfo(el);
        if (!sectionInfo) return;

        const state: ReadingViewSectionState = {
            sourcePath: ctx.sourcePath,
            sourceText: sectionInfo.text,
            lineStart: sectionInfo.lineStart,
            lineEnd: sectionInfo.lineEnd
        };
        this.readingViewSections.set(el, state);
        ctx.addChild(new ReadingViewSectionChild(el, () => {
            this.readingViewSections.delete(el);
        }));

        this.applyReadingViewHighlightsToSection(el, state);
        window.requestAnimationFrame(() => {
            if (el.isConnected && this.readingViewSections.get(el) === state) {
                this.applyReadingViewHighlightsToSection(el, state);
            }
        });
    }

    private unwrapReadingViewHighlights(root: HTMLElement) {
        root.querySelectorAll(".sidenote-reading-highlight").forEach((highlight) => {
            const parent = highlight.parentNode;
            if (!parent) return;
            while (highlight.firstChild) parent.insertBefore(highlight.firstChild, highlight);
            parent.removeChild(highlight);
            parent.normalize();
        });
    }

    private getReadingBlock(root: HTMLElement, node: Text): Element {
        const parent = node.parentElement;
        if (!parent) return root;
        const block = parent.closest(
            "p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, td, th, dt, dd, figcaption, " +
            ".callout-title, .callout-content"
        );
        return block && root.contains(block) ? block : root;
    }

    private getReadingTextModel(root: HTMLElement): ReadingTextModel {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
                const text = node.nodeValue || "";
                const parent = node.parentElement;
                if (!text || !parent) return NodeFilter.FILTER_REJECT;
                if (parent.closest(
                    "script, style, svg, canvas, button, textarea, mjx-container, [aria-hidden='true'], " +
                    ".copy-code-button, .collapse-indicator, .heading-collapse-indicator, .list-collapse-indicator, " +
                    ".sidenote-tooltip"
                )) return NodeFilter.FILTER_REJECT;
                return NodeFilter.FILTER_ACCEPT;
            }
        });

        const nodes: ReadingTextNodeRange[] = [];
        let text = "";
        let previousBlock: Element | null = null;
        let current: Node | null;
        while ((current = walker.nextNode())) {
            const node = current as Text;
            const value = node.nodeValue || "";
            const block = this.getReadingBlock(root, node);
            if (
                text && previousBlock && block !== previousBlock &&
                !previousBlock.contains(block) && !block.contains(previousBlock) &&
                !text.endsWith("\n") && !value.startsWith("\n")
            ) {
                text += "\n";
            }

            const start = text.length;
            text += value;
            nodes.push({ node, start, end: text.length });
            previousBlock = block;
        }

        return { text, nodes };
    }

    private getReadingSectionSourceText(state: ReadingViewSectionState): string {
        const lines = state.sourceText.split("\n");
        const sectionLineCount = Math.max(1, state.lineEnd - state.lineStart + 1);
        if (lines.length > sectionLineCount + 1) {
            return lines.slice(state.lineStart, state.lineEnd + 1).join("\n");
        }
        return state.sourceText;
    }

    private getOffsetInReadingSection(state: ReadingViewSectionState, sectionText: string, line: number, ch: number): number {
        if (line < state.lineStart) return 0;
        const lines = sectionText.split("\n");
        const relativeLine = line - state.lineStart;
        if (relativeLine >= lines.length) return sectionText.length;

        let offset = 0;
        for (let i = 0; i < relativeLine; i++) offset += lines[i].length + 1;
        return Math.min(sectionText.length, offset + Math.max(0, Math.min(ch, lines[relativeLine].length)));
    }

    private decodeHtmlEntities(text: string): string {
        const parsed = new DOMParser().parseFromString(text, "text/html");
        return parsed.documentElement.textContent ?? text;
    }

    private stripMarkdownForReading(text: string): string {
        const stripped = text
            .replace(/!\[\[([^\]]+)\]\]/g, "")
            .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
            .replace(/\[\[([^\]]+)\]\]/g, (_match, target: string) => {
                const withoutHeading = target.replace(/^#/, "").split("#").pop() || target;
                return withoutHeading.split("/").pop() || withoutHeading;
            })
            .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
            .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
            .replace(/(^|\n)\s{0,3}(?:#{1,6}\s+|>\s?|(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)/g, "$1")
            .replace(/```[^\n]*\n?/g, "")
            .replace(/<[^>]+>/g, "")
            .replace(/(?:\*\*|__|~~|==|`+)/g, "")
            .replace(/\\([\\`*{}[\]()#+\-.!_>])/g, "$1");
        return this.decodeHtmlEntities(stripped);
    }

    private getReadingSearchVariants(...sources: string[]): string[] {
        const variants: string[] = [];
        sources.forEach((source) => {
            const normalized = source.replace(/\r\n?/g, "\n");
            const stripped = this.stripMarkdownForReading(normalized);
            [normalized, stripped].forEach((candidate) => {
                if (candidate && !variants.includes(candidate)) variants.push(candidate);
            });
        });
        return variants;
    }

    private normalizeReadingTextWithMap(text: string): { text: string; starts: number[]; ends: number[] } {
        let normalized = "";
        const starts: number[] = [];
        const ends: number[] = [];
        let whitespaceIndex = -1;

        for (let i = 0; i < text.length; i++) {
            const char = text[i];
            if (char === "\u200b" || char === "\ufeff") continue;
            if (/\s/.test(char) || char === "\u00a0") {
                if (whitespaceIndex < 0) {
                    normalized += " ";
                    starts.push(i);
                    ends.push(i + 1);
                    whitespaceIndex = normalized.length - 1;
                } else {
                    ends[whitespaceIndex] = i + 1;
                }
                continue;
            }

            whitespaceIndex = -1;
            normalized += char;
            starts.push(i);
            ends.push(i + 1);
        }

        return { text: normalized, starts, ends };
    }

    private findAllTextMatches(text: string, candidate: string): number[] {
        const matches: number[] = [];
        let searchFrom = 0;
        while (candidate && searchFrom <= text.length - candidate.length) {
            const found = text.indexOf(candidate, searchFrom);
            if (found < 0) break;
            matches.push(found);
            searchFrom = found + 1;
        }
        return matches;
    }

    private chooseClosestReadingMatch(matches: number[], length: number, expectedStart: number): { start: number; end: number } | null {
        if (matches.length === 0) return null;
        const start = matches.reduce((best, current) =>
            Math.abs(current - expectedStart) < Math.abs(best - expectedStart) ? current : best
        );
        return { start, end: start + length };
    }

    private findReadingTextMatch(modelText: string, candidates: string[], expectedStart: number): { start: number; end: number } | null {
        for (const candidate of candidates) {
            const exact = this.chooseClosestReadingMatch(
                this.findAllTextMatches(modelText, candidate),
                candidate.length,
                expectedStart
            );
            if (exact) return exact;
        }

        const normalizedModel = this.normalizeReadingTextWithMap(modelText);
        const expectedNormalizedStart = normalizedModel.starts.reduce((closest, originalStart, index) =>
            Math.abs(originalStart - expectedStart) < Math.abs(normalizedModel.starts[closest] - expectedStart) ? index : closest,
            0
        );

        for (const candidate of candidates) {
            const normalizedCandidate = this.normalizeReadingTextWithMap(candidate).text.trim();
            if (!normalizedCandidate) continue;
            const normalizedMatch = this.chooseClosestReadingMatch(
                this.findAllTextMatches(normalizedModel.text, normalizedCandidate),
                normalizedCandidate.length,
                expectedNormalizedStart
            );
            if (!normalizedMatch) continue;

            const first = normalizedModel.starts[normalizedMatch.start];
            const last = normalizedModel.ends[normalizedMatch.end - 1];
            if (first !== undefined && last !== undefined) return { start: first, end: last };
        }

        return null;
    }

    private wrapReadingTextRange(root: HTMLElement, start: number, end: number, comment: Comment) {
        if (start < 0 || end <= start) return;
        const model = this.getReadingTextModel(root);
        const presentation = this.getCommentHighlightPresentation(comment);
        const className = presentation.className.replace("sidenote-table-highlight", "sidenote-reading-highlight");

        model.nodes.forEach(({ node, start: nodeStart, end: nodeEnd }) => {
            const sliceStart = Math.max(start, nodeStart);
            const sliceEnd = Math.min(end, nodeEnd);
            if (sliceStart >= sliceEnd) return;

            const text = node.nodeValue || "";
            const localStart = sliceStart - nodeStart;
            const localEnd = sliceEnd - nodeStart;
            const fragment = createFragment();
            if (localStart > 0) fragment.appendChild(document.createTextNode(text.slice(0, localStart)));

            const span = createSpan();
            span.className = className;
            for (const [key, value] of Object.entries(this.markAttributes(comment))) span.setAttribute(key, value);
            if (comment.timestamp >= 0) span.setAttribute("aria-label", comment.comment ? `批注：${comment.comment}` : "批注标记");
            if (comment.markType !== "text-color" || comment.timestamp >= 0) span.setAttribute("role", "button");
            if (presentation.style) span.setAttribute("style", presentation.style);
            span.textContent = text.slice(localStart, localEnd);
            fragment.appendChild(span);

            if (localEnd < text.length) fragment.appendChild(document.createTextNode(text.slice(localEnd)));
            node.parentNode?.replaceChild(fragment, node);
        });
    }

    private applyReadingViewHighlightsToSection(root: HTMLElement, state: ReadingViewSectionState) {
        this.unwrapReadingViewHighlights(root);
        if (!this.commentManager) return;

        const comments = this.visibleMarks(state.sourcePath)
            .filter(comment =>
                !comment.isOrphaned &&
                comment.startLine <= state.lineEnd &&
                comment.endLine >= state.lineStart
            )
            .sort((a, b) => a.startLine - b.startLine || a.startChar - b.startChar);
        if (!comments.length) return;
        const sectionText = this.getReadingSectionSourceText(state);

        comments.forEach((comment) => {
            const model = this.getReadingTextModel(root);
            if (!model.text) return;

            const localFrom = comment.startLine < state.lineStart
                ? 0
                : this.getOffsetInReadingSection(state, sectionText, comment.startLine, comment.startChar);
            const localTo = comment.endLine > state.lineEnd
                ? sectionText.length
                : this.getOffsetInReadingSection(state, sectionText, comment.endLine, comment.endChar);
            const sourceFragment = sectionText.slice(localFrom, Math.max(localFrom, localTo));
            if (comment.timestamp < 0) {
                if (comment.startLine > state.lineEnd || comment.endLine < state.lineStart || !sourceFragment) return;
                if (!comment.selectedText.includes(sourceFragment)) return;
            }
            const candidates = this.getReadingSearchVariants(comment.timestamp < 0 ? sourceFragment : comment.selectedText, sourceFragment);
            const expectedStart = sectionText.length > 0
                ? Math.round((localFrom / sectionText.length) * model.text.length)
                : 0;
            const sourceHits = this.findAllTextMatches(sectionText, comment.selectedText);
            const renderedHits = this.findAllTextMatches(model.text, comment.selectedText);
            const order = sourceHits.indexOf(localFrom);
            const match = order >= 0 && sourceHits.length === renderedHits.length
                ? { start: renderedHits[order], end: renderedHits[order] + comment.selectedText.length }
                : this.findReadingTextMatch(model.text, candidates, expectedStart);
            if (match) this.wrapReadingTextRange(root, match.start, match.end, comment);
        });
    }

    public refreshReadingViewHighlights() {
        this.readingViewSections.forEach((state, el) => {
            if (!el.isConnected) {
                this.readingViewSections.delete(el);
                return;
            }
            this.applyReadingViewHighlightsToSection(el, state);
        });
    }

    private rerenderReadingViews() {
        this.app.workspace.iterateAllLeaves((leaf) => {
            if (!(leaf.view instanceof MarkdownView) || leaf.view.getMode() !== "preview") return;

            const previewMode = leaf.view.previewMode as unknown as PreviewModeState;
            previewMode.rerender(true);
            const nudgePendingRenderer = () => {
                const renderer = previewMode.renderer;
                const hasPendingSection = renderer?.sections?.some((section) => !section.rendered);
                // During a plugin hot reload Obsidian can retain a stale queued render.
                // Only nudge the existing renderer when its sections are still pending.
                if (hasPendingSection) renderer?.onRender?.();
            };
            [50, 250, 750].forEach((delay) => {
                const timer = window.setTimeout(nudgePendingRenderer, delay);
                this.register(() => window.clearTimeout(timer));
            });
        });
    }

    private getReadingHighlight(target: EventTarget | null): HTMLElement | null {
        return target instanceof HTMLElement ? target.closest(".sidenote-reading-highlight[data-comment-timestamp]") : null;
    }

    private getAnyCommentHighlight(target: EventTarget | null): HTMLElement | null {
        return target instanceof HTMLElement
            ? target.closest('.sidenote-highlight[data-comment-timestamp]')
            : null;
    }

    private getCommentForReadingHighlight(highlight: HTMLElement): Comment | null {
        const timestamp = Number(highlight.getAttribute("data-comment-timestamp"));
        if (!Number.isFinite(timestamp)) return null;
        return this.comments.find(comment => comment.timestamp === timestamp) || null;
    }

    private hideReadingTooltip() {
        if (this.readingTooltipHideTimer !== null) {
            window.clearTimeout(this.readingTooltipHideTimer);
            this.readingTooltipHideTimer = null;
        }
        this.readingTooltipComponent?.unload();
        this.readingTooltipComponent = null;
        this.readingTooltipEl?.remove();
        this.readingTooltipEl = null;
    }

    private scheduleReadingTooltipHide() {
        if (this.readingTooltipHideTimer !== null) window.clearTimeout(this.readingTooltipHideTimer);
        this.readingTooltipHideTimer = window.setTimeout(() => this.hideReadingTooltip(), 180);
    }

    private positionReadingTooltip(anchor: HTMLElement, tooltip: HTMLElement) {
        const anchorRect = anchor.getBoundingClientRect();
        const tooltipRect = tooltip.getBoundingClientRect();
        const gap = 8;
        const margin = 8;
        let left = anchorRect.left + (anchorRect.width - tooltipRect.width) / 2;
        left = Math.max(margin, Math.min(left, window.innerWidth - tooltipRect.width - margin));
        let top = anchorRect.top - tooltipRect.height - gap;
        if (top < margin) top = Math.min(window.innerHeight - tooltipRect.height - margin, anchorRect.bottom + gap);
        tooltip.style.left = `${left}px`;
        tooltip.style.top = `${Math.max(margin, top)}px`;
    }

    private async showReadingTooltip(comment: Comment, anchor: HTMLElement) {
        if (!comment.comment?.trim()) return;
        this.hideReadingTooltip();

        const tooltip = createDiv();
        tooltip.className = "sidenote-tooltip sidenote-reading-tooltip";
        tooltip.setAttribute("role", "tooltip");
        tooltip.classList.add("is-loading");

        const accentBar = tooltip.createDiv("sidenote-tooltip-accent");
        accentBar.style.background = comment.color || this.toolSettings.highlightColor || DEFAULT_SETTINGS.highlightColor;
        const body = tooltip.createDiv("sidenote-tooltip-body");
        const content = body.createDiv("sidenote-tooltip-content markdown-rendered");
        const metaRow = body.createDiv("sidenote-tooltip-meta");
        const dateSpan = metaRow.createSpan("sidenote-tooltip-date");
        const date = new Date(comment.timestamp);
        dateSpan.textContent = `${date.getMonth() + 1}/${date.getDate()} ${date.getHours().toString().padStart(2, "0")}:${date.getMinutes().toString().padStart(2, "0")}`;
        const tooltipActions = metaRow.createDiv('sidenote-tooltip-actions');
        const revealButton = tooltipActions.createEl('button', { title: '在侧栏中查看' });
        revealButton.type = 'button';
        revealButton.setAttribute('aria-label', '在侧栏中查看');
        setIcon(revealButton, 'panel-right-open');
        revealButton.onclick = (event) => {
            event.preventDefault();
            event.stopPropagation();
            this.hideReadingTooltip();
            void this.activateViewAndHighlightComment(comment.timestamp);
        };
        const editButton = tooltipActions.createEl('button', { title: '编辑批注' });
        editButton.type = 'button';
        editButton.setAttribute('aria-label', '编辑批注');
        setIcon(editButton, 'pencil');
        editButton.onclick = (event) => {
            event.preventDefault();
            event.stopPropagation();
            this.hideReadingTooltip();
            new CommentModal(this.app, this, { mode: 'edit', comment }).open();
        };

        tooltip.addEventListener('pointerenter', () => {
            if (this.readingTooltipHideTimer !== null) {
                window.clearTimeout(this.readingTooltipHideTimer);
                this.readingTooltipHideTimer = null;
            }
        });
        tooltip.addEventListener('pointerleave', () => this.scheduleReadingTooltipHide());

        const component = new Component();
        component.load();
        this.readingTooltipEl = tooltip;
        this.readingTooltipComponent = component;
        document.body.appendChild(tooltip);

        await MarkdownRenderer.render(this.app, comment.comment, content, comment.filePath, component);
        restoreQuoteLevels(content, comment.comment);
        this.preserveCommentLineBreaks(content);
        if (this.readingTooltipEl !== tooltip || !anchor.isConnected) {
            component.unload();
            tooltip.remove();
            return;
        }

        tooltip.classList.remove("is-loading");
        this.positionReadingTooltip(anchor, tooltip);
    }

    private preserveCommentLineBreaks(container: HTMLElement) {
        const doc = container.ownerDocument;
        const blocks = 'p, li, ul, ol, blockquote, pre, table, div, hr';
        const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
        const softBreakNodes: Text[] = [];
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const text = node as Text;
            if (text.data.includes('\n') && text.parentElement?.closest('p, li, blockquote') &&
                !text.parentElement.closest('pre, code, mjx-container')) {
                softBreakNodes.push(text);
            }
        }
        for (const node of softBreakNodes) {
            const previous = node.previousSibling;
            const next = node.nextSibling;
            const parentIsBlock = node.parentElement?.matches(blocks);
            const boundary = (sibling: ChildNode | null) =>
                sibling?.nodeType === Node.ELEMENT_NODE && (sibling as Element).matches(blocks + ', br');
            let text = node.data;
            if (boundary(previous) || (!previous && parentIsBlock)) text = text.replace(/^\n+/, '');
            if (boundary(next) || (!next && parentIsBlock)) text = text.replace(/\n+$/, '');
            if (!text.includes('\n')) continue;
            const fragment = createFragment();
            text.split('\n').forEach((line, index) => {
                if (index) fragment.append(createEl('br'));
                fragment.append(doc.createTextNode(line));
            });
            node.replaceWith(fragment);
        }
    }

    private formats?: TextFormats;

    private async loadFormats() {
        const dir = this.manifest.dir ?? this.app.vault.configDir + '/plugins/' + this.manifest.id;
        this.formats = new TextFormats(this.app.vault.adapter, dir + '/text-formats.json',
            () => { new Notice('常规格式文件读写失败，格式未保存'); });
        await this.formats.load();
    }

    private visibleMarks(path: string) {
        const annotations = this.toolSettings.showHighlights ? this.commentManager.getCommentsForFile(path) : [];
        return annotations.concat(this.formats?.display(path) ?? []);
    }

    private markAttributes(mark: Comment): Record<string, string> {
        if (mark.timestamp >= 0) return { 'data-comment-timestamp': String(mark.timestamp) };
        if (mark.markType === 'text-color') return { 'data-regular-color': 'true' };
        return { 'data-format-index': String(-1 - mark.timestamp) };
    }

    private formatAt(target: EventTarget | null) {
        if (!(target instanceof Element) || target.closest('[data-comment-timestamp]')) return null;
        const el = target.closest<HTMLElement>('[data-format-index]');
        if (!el) return null;
        const mark = this.formats?.lookup(Number(el.dataset.formatIndex));
        return mark ? { el, mark } : null;
    }

    private applyRegular(path: string, doc: EditorText, from: number, to: number, type: CommentMarkType, color: string) {
        this.formats?.apply(path, doc, from, to, type, color);
        this.hideSelectionToolbars();
        this.refreshEditorDecorations();
    }

    private async regularAction(mark: Comment, type?: CommentMarkType, color?: string) {
        const { filePath, selectedText, absoluteFrom: from, absoluteTo: to } = mark;
        if (from === undefined || to === undefined) return;
        const read = async () => this.getEditorTextForFile(filePath) ?? (await this.app.vault.adapter.read(filePath)).replace(/\r\n/g, '\n');
        const text = await read();
        if (text.slice(from, to) !== selectedText) { new Notice('原文已变化，请重新选择'); return; }
        if (type) {
            this.applyRegular(filePath, FormatDocument.of(text.split('\n')), from, to, type, color || this.toolSettings.highlightColor);
            return;
        }
        const existing = this.findCommentForRange(filePath, selectedText, from, to, mark.startLine, mark.startChar, mark.endLine, mark.endChar);
        if (existing) { new CommentModal(this.app, this, { mode: 'edit', comment: existing }).open(); return; }
        new CommentModal(this.app, this, { mode: 'add', selectedText, filePath, anchorFrom: from, anchorTo: to,
            initialMarkType: mark.markType, initialColor: mark.color,
            onSubmitAdd: async (body, chosenColor, style) => {
                if (await read() !== text) throw Error('原文已变化');
                const anchored = rebindComment({ ...mark, timestamp: Date.now() }, text, from, to, await generateHash(selectedText));
                await this.addComment({ ...anchored, comment: body, color: chosenColor, markType: style });
            } }).open();
    }

    private quickToolbarRequest = 0;

    private async showCommentTools(event: MouseEvent, highlight: HTMLElement, comment: Comment) {
        if (event.detail > 1 || !window.getSelection()?.isCollapsed) return;
        this.hideReadingTooltip();
        this.hideSelectionToolbars();
        const request = ++this.quickToolbarRequest;
        const rects = Array.from(highlight.getClientRects());
        const anchor = rects.find(r => event.clientY >= r.top && event.clientY <= r.bottom) ?? highlight.getBoundingClientRect();
        const regular = comment.timestamp < 0;
        if (!regular) await this.activateViewAndHighlightComment(comment.timestamp);
        if (request !== this.quickToolbarRequest || !this.toolSettings.enableSelectionToolbar ||
            document.querySelector('.sidenote-modal-floating') || (!regular && !this.comments.includes(comment))) return;

        const bar = document.body.createDiv('sidenote-selection-toolbar sidenote-quick-toolbar');
        bar.setAttribute('role', 'toolbar');
        bar.setAttribute('aria-label', regular ? '常规格式工具栏' : '批注工具栏');
        bar.onmousedown = e => e.preventDefault();
        const baseline = commentEditVersion(comment);
        const apply = async (type: CommentMarkType, color = comment.color) => {
            this.hideSelectionToolbars();
            try {
                if (regular) { await this.regularAction(comment, type, color); return; }
                await this.editComment(comment.timestamp, comment.comment, color, type, '批注样式已更新', baseline);
            } catch { new Notice('样式未更新，请重新点击原文后重试'); }
        };
        const action = (icon: string, label: string, run: () => void) => {
            const button = bar.createEl('button', { cls: 'sidenote-toolbar-btn' });
            button.type = 'button';
            button.title = label;
            button.setAttribute('aria-label', label);
            setIcon(button, icon);
            button.onclick = run;
            return button;
        };
        for (const { name, value } of ANNOTATION_COLOR_PRESETS) {
            const circle = bar.createEl('button', { cls: 'sidenote-color-circle' });
            circle.type = 'button';
            circle.style.setProperty('--circle-color', value);
            circle.title = name;
            circle.setAttribute('aria-label', name);
            const selected = comment.markType !== 'text-color' && comment.color?.toLowerCase() === value;
            circle.classList.toggle('active', selected);
            circle.setAttribute('aria-pressed', String(selected));
            circle.onclick = () => void apply('highlight', value);
        }
        bar.createDiv('sidenote-toolbar-divider');
        for (const type of ['highlight', 'underline', 'bold'] as const) {
            const { icon, label } = getMarkTypeOption(type);
            const button = action(icon, label, () => void apply(type, comment.markType === 'text-color' ? this.toolSettings.highlightColor : comment.color));
            const selected = (comment.markType ?? 'highlight') === type;
            button.classList.toggle('active', selected);
            button.setAttribute('aria-pressed', String(selected));
        }
        bar.createDiv('sidenote-toolbar-divider');
        if (regular) action('message-square-plus', '添加批注', () => { void this.regularAction(comment).catch(() => new Notice('无法读取原文')); });
        else action('message-square', '编辑批注', () => new CommentModal(this.app, this, { mode: 'edit', comment }).open());
        action('copy', '复制原文', () => {
            void navigator.clipboard.writeText(comment.selectedText).then(() => new Notice('原文已复制'), () => new Notice('复制失败'));
        });
        if (regular) action('eraser', '清除常规格式', () => void apply('none'));
        else action('trash-2', '删除批注', () => {
            this.hideSelectionToolbars();
            void this.deleteComment(comment.timestamp, comment.filePath).catch(() => new Notice('删除失败，批注已保留'));
        }).classList.add('sidenote-btn-danger');

        const rect = highlight.isConnected
            ? Array.from(highlight.getClientRects())[rects.indexOf(anchor)] ?? anchor : anchor;
        const half = bar.offsetWidth / 2;
        const x = Math.max(8 + half, Math.min(window.innerWidth - half - 8, (rect.left + rect.right) / 2));
        const below = rect.bottom + bar.offsetHeight + 14 <= window.innerHeight;
        bar.classList.toggle('sidenote-toolbar-bottom', below);
        bar.style.left = x + 'px';
        bar.style.top = (below ? rect.bottom : Math.max(rect.top, bar.offsetHeight + 14)) + 'px';
    }

    private registerReadingViewInteractions() {
        this.registerDomEvent(document, "click", (event) => {
            const formatted = this.formatAt(event.target);
            if (formatted && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !formatted.el.closest('a')) {
                void this.showCommentTools(event, formatted.el, formatted.mark);
                return;
            }
            const highlight = this.getReadingHighlight(event.target);
            if (!highlight) return;
            if (highlight.closest('a') && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
            const comment = this.getCommentForReadingHighlight(highlight);
            if (!comment) return;
            event.preventDefault();
            event.stopPropagation();
            void this.showCommentTools(event, highlight, comment);
        }, { capture: true });

        this.registerDomEvent(document, "dblclick", (event) => {
            // Handle both editor and reading-view highlights before legacy target-level
            // listeners can run. stopImmediatePropagation also neutralizes listeners leaked
            // by older builds that could not remove their bound callbacks on hot reload.
            const highlight = this.getAnyCommentHighlight(event.target);
            if (!highlight) return;
            const comment = this.getCommentForReadingHighlight(highlight);
            if (!comment) return;
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            this.hideReadingTooltip();
            new CommentModal(this.app, this, { mode: "edit", comment }).open();
        }, { capture: true });

        this.registerDomEvent(document, "pointerover", (event) => {
            const highlight = this.getReadingHighlight(event.target);
            if (!highlight) return;
            const related = event.relatedTarget;
            if (related instanceof Node && highlight.contains(related)) return;
            if (this.readingTooltipHideTimer !== null) {
                window.clearTimeout(this.readingTooltipHideTimer);
                this.readingTooltipHideTimer = null;
            }
            const comment = this.getCommentForReadingHighlight(highlight);
            if (comment) void this.showReadingTooltip(comment, highlight);
        });

        this.registerDomEvent(document, "pointerout", (event) => {
            const highlight = this.getReadingHighlight(event.target);
            if (!highlight) return;
            const related = event.relatedTarget;
            if (related instanceof Node && highlight.contains(related)) return;
            if (related instanceof Node && this.readingTooltipEl?.contains(related)) return;
            this.scheduleReadingTooltipHide();
        });

        const dismissQuickTools = (event: Event) => {
            this.hideReadingTooltip();
            const bar = document.querySelector('.sidenote-quick-toolbar');
            if (bar && !(event.target instanceof Node && bar.contains(event.target)) &&
                !(event.target instanceof Element && event.target.closest('.sidenote-view-container'))) bar.remove();
        };
        this.registerDomEvent(document, "scroll", dismissQuickTools, { capture: true });
        this.registerDomEvent(window, "resize", dismissQuickTools);
        this.register(() => {
            this.hideReadingTooltip();
            this.quickToolbarRequest++;
            this.readingViewSections.clear();
        });
    }

    public openHotkeySettings(searchText: string) {
        const setting = (this.app as AppWithSettings).setting;
        if (!setting?.open) {
            new Notice(`请在 Obsidian 设置 → 快捷键 中搜索“${searchText}”并绑定快捷键。`);
            return;
        }

        setting.open();
        setting.openTabById?.("hotkeys");

        window.setTimeout(() => {
            const searchInput = document.querySelector<HTMLInputElement>(
                ".modal.mod-settings input[type='search'], " +
                ".modal.mod-settings input[placeholder*='Search'], " +
                ".modal.mod-settings input[placeholder*='搜索'], " +
                ".modal.mod-settings input"
            );

            if (!searchInput) {
                new Notice(`请搜索“${searchText}”并绑定快捷键。`);
                return;
            }

            searchInput.value = searchText;
            searchInput.dispatchEvent(new Event("input", { bubbles: true }));
            searchInput.focus();
        }, 120);
    }

    public getFilePathForEditorView(view: EditorView): string | null {
        let containingFilePath: string | null = null;

        this.app.workspace.iterateAllLeaves((leaf) => {
            if (!(leaf.view instanceof MarkdownView) || !leaf.view.file) return;

            const editor = leaf.view.editor;
            if ((editor as EditorWithCodeMirror).cm === view) {
                containingFilePath = leaf.view.file.path;
                return false;
            }

            const containerEl = leaf.view.containerEl;
            if (!containingFilePath && containerEl?.contains(view.dom)) {
                containingFilePath = leaf.view.file.path;
            }
        });

        return containingFilePath || this.app.workspace.getActiveFile()?.path || null;
    }

    private getSelectionContextFromOffsets(docText: string, from: number, to: number): { before: string, after: string } {
        return {
            before: docText.substring(Math.max(0, from - 50), from),
            after: docText.substring(to, Math.min(docText.length, to + 50))
        };
    }


    private getOccurrenceIndex(content: string, selectedText: string, targetIndex: number): number {
        if (!selectedText) return -1;
        let count = 0;
        let searchPos = 0;
        while (true) {
            const found = content.indexOf(selectedText, searchPos);
            if (found === -1) return -1;
            if (found === targetIndex) return count;
            count++;
            searchPos = found + 1;
        }
    }

    private getHeadingPath(content: string, line: number): string[] {
        const lines = content.split("\n");
        const stack: Array<{ level: number; text: string }> = [];
        for (let i = 0; i <= Math.min(line, lines.length - 1); i++) {
            const match = lines[i].match(/^(#{1,6})\s+(.*)$/);
            if (!match) continue;
            const level = match[1].length;
            const text = match[2].trim();
            while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
            stack.push({ level, text });
        }
        return stack.map(item => item.text);
    }

    private updateLineCharsFromOffsets(comment: Comment, doc: { lineAt(pos: number): { number: number; from: number } }, from: number, to: number) {
        const startLine = doc.lineAt(from);
        const endLine = doc.lineAt(to);
        comment.startLine = startLine.number - 1;
        comment.startChar = from - startLine.from;
        comment.endLine = endLine.number - 1;
        comment.endChar = to - endLine.from;
        comment.absoluteFrom = from;
        comment.absoluteTo = to;
    }

    private findCommentForRange(
        filePath: string,
        selectedText: string,
        absoluteFrom: number,
        absoluteTo: number,
        startLine: number,
        startChar: number,
        endLine: number,
        endChar: number
    ): Comment | undefined {
        return this.commentManager.getCommentsForFile(filePath).find(comment => {
            if (comment.isOrphaned || comment.selectedText !== selectedText) return false;
            const sameAbsoluteRange =
                typeof comment.absoluteFrom === 'number' &&
                typeof comment.absoluteTo === 'number' &&
                comment.absoluteFrom === absoluteFrom &&
                comment.absoluteTo === absoluteTo;
            const sameLineRange =
                comment.startLine === startLine &&
                comment.startChar === startChar &&
                comment.endLine === endLine &&
                comment.endChar === endChar;
            return comment.absoluteFrom !== undefined && comment.absoluteTo !== undefined ? sameAbsoluteRange : sameLineRange;
        });
    }

    /** Handles the drag gutter: only the main Markdown editor of a note gets handles. */
    private isBlockDragEnabled(view: EditorView): boolean {
        if (this.toolSettings.enableBlockDrag === false) return false;
        if (!this.getFilePathForEditorView(view)) return false;
        if (view.dom.closest('.cm-table-widget')) return false;
        return !!view.dom.closest('.markdown-source-view');
    }

    /**
     * Re-anchors annotations from the deterministic block-move mapping instead of
     * the fuzzy re-match used for arbitrary external edits. Only ranges whose text
     * is byte-identical after the move are updated; a marker that was rewritten
     * (heading hashes, list indentation) stays with the generic recovery path.
     */
    public reanchorAfterBlockMove(plan: MovePlan, view: EditorView): void {
        const filePath = this.getFilePathForEditorView(view);
        if (!filePath) return;
        const comments = this.commentManager.getCommentsForFile(filePath);
        if (!comments.length) return;
        const doc = view.state.doc;
        const text = doc.toString();
        let changed = false;
        for (const comment of comments) {
            if (comment.isOrphaned || typeof comment.absoluteFrom !== 'number' || typeof comment.absoluteTo !== 'number') continue;
            const mapped = mapPlanRange(plan, comment.absoluteFrom, comment.absoluteTo);
            if (!mapped) continue;
            if (text.slice(mapped.from, mapped.to) !== comment.selectedText) continue;
            const start = doc.lineAt(mapped.from);
            const end = doc.lineAt(mapped.to);
            comment.absoluteFrom = mapped.from;
            comment.absoluteTo = mapped.to;
            comment.startLine = start.number - 1;
            comment.startChar = mapped.from - start.from;
            comment.endLine = end.number - 1;
            comment.endChar = mapped.to - end.from;
            comment.isOrphaned = false;
            const context = this.getSelectionContextFromOffsets(text, mapped.from, mapped.to);
            comment.contextBefore = context.before;
            comment.contextAfter = context.after;
            comment.occurrenceIndex = this.getOccurrenceIndex(text, comment.selectedText, mapped.from);
            comment.headingPath = this.getHeadingPath(text, comment.startLine);
            comment.anchorSourceFingerprint=sourceFingerprint(text);
            changed = true;
        }
        if (!changed) return;
        this.refreshEditorDecorations();
        void this.saveCommentsForSingleFile(filePath).catch(error => console.error('保存批注坐标失败', error));
    }

    /** Keyboard and touch alternative to dragging, used by the block-move commands. */
    private moveActiveBlock(command: 'up' | 'down' | 'indent' | 'outdent', editor: Editor): void {
        const cm = (editor as EditorWithCodeMirror).cm;
        if (!cm) { new Notice('请在 Markdown 编辑模式中使用块移动命令。'); return; }
        const source = cm.state.doc.toString();
        const index = new BlockIndex(source);
        const line = cm.state.doc.lineAt(cm.state.selection.main.from);
        const block = index.at(line.number - 1);
        if (block.kind === 'other') { new Notice('光标所在位置没有可移动的内容。'); return; }
        const { sibling, parent } = index.neighbours(block);
        let plan: MovePlan | null = null;
        if (command === 'up') {
            const target = sibling ?? index.blockBefore(block);
            if (target) plan = planBlockMove(source, block, target, 'before');
        } else if (command === 'down') {
            const target = index.blockAfter(block);
            if (target) plan = planBlockMove(source, block, target, 'after');
        } else if (command === 'indent') {
            if (sibling) plan = planBlockMove(source, block, sibling, 'child');
        } else if (parent) {
            plan = planBlockMove(source, block, parent, 'after');
        }
        if (!plan) {
            new Notice(command === 'indent' ? '没有可归入的上一项。' : command === 'outdent' ? '没有可升出的上级。' : '已经到尽头，无法继续移动。');
            return;
        }
        dispatchBlockMove(cm, plan);
        this.reanchorAfterBlockMove(plan, cm);
        cm.focus();
    }

    /** Mounts or removes the fixed Markdown toolbar on every open Markdown leaf. */
    public syncMarkdownToolbars(): void {
        if (this.toolSettings.enableMarkdownToolbar === false) {
            for (const dispose of this.markdownToolbars.values()) dispose();
            this.markdownToolbars.clear();
            return;
        }
        const open = new Set<MarkdownView>();
        this.app.workspace.getLeavesOfType('markdown').forEach(leaf => {
            if (!(leaf.view instanceof MarkdownView)) return;
            open.add(leaf.view);
            if (this.markdownToolbars.has(leaf.view)) return;
            if (!leaf.view.containerEl.querySelector('.view-content')) return;
            this.markdownToolbars.set(leaf.view, mountMarkdownToolbar(leaf.view, { onNotice: message => new Notice(message) }));
        });
        for (const [view, dispose] of this.markdownToolbars) {
            if (open.has(view) && view.containerEl.querySelector('.mt-md-toolbar')) continue;
            dispose();
            this.markdownToolbars.delete(view);
        }
    }

    public mapCommentPositionsFromView(update: ViewUpdate) {
        const filePath = this.getFilePathForEditorView(update.view);
        if (!filePath || !update.docChanged) return;

        const comments = this.commentManager.getCommentsForFile(filePath);
        if (!comments.length || update.view.dom.closest('.cm-table-widget')) return;
        const before = update.startState.doc.toString(), after = update.state.doc.toString();
        const oldVersion = sourceFingerprint(before), newVersion = sourceFingerprint(after);
        let moved = false;
        for (const comment of comments) {
            if (mapCommentChange(comment,before,after,update.changes,oldVersion,newVersion,update.state.doc)) moved = true;
        }
        if (moved) this.pendingAnchorSaves.add(filePath);
        this.scheduleAnchorCheck(filePath);
    }

    public async handleAddCommentFromEditorView(editorView: EditorView, markType: CommentMarkType, initialColor?: string, skipModal: boolean = false) {
        const resolvedColor = initialColor || this.toolSettings.highlightColor || DEFAULT_SETTINGS.highlightColor;
        const selection = editorView.state.selection.main;
        if (selection.empty || selection.to <= selection.from) {
            new Notice("请先选择要批注的文字。");
            return;
        }

        const filePath = this.getFilePathForEditorView(editorView);
        if (!filePath) {
            new Notice("当前没有可用的 Markdown 笔记。");
            return;
        }

        const doc = editorView.state.doc;
        const selectedText = doc.sliceString(selection.from, selection.to);
        if (!selectedText.trim()) {
            new Notice("请先选择要批注的文字。");
            return;
        }

        const startLine = doc.lineAt(selection.from);
        const endLine = doc.lineAt(selection.to);
        const docText = doc.toString();
        
        let globalStartLine = startLine.number - 1;
        let globalStartChar = selection.from - startLine.from;
        let globalEndLine = endLine.number - 1;
        let globalEndChar = selection.to - endLine.from;
        let globalAbsoluteFrom = selection.from;
        let globalAbsoluteTo = selection.to;
        
        let finalContext = this.getSelectionContextFromOffsets(docText, selection.from, selection.to);
        let finalOccurrenceIndex = this.getOccurrenceIndex(docText, selectedText, selection.from);
        let finalHeadingPath = this.getHeadingPath(docText, globalStartLine);

        const tableCellContext = this.getTableCellContextForEditorView(editorView, filePath);

        if (editorView.dom.closest(".cm-table-widget")) {
            if (!tableCellContext) {
                new Notice("无法定位表格单元格的原文，请重新选择。");
                return;
            }
            const { sourceDoc, cell } = tableCellContext;
            const fullDocText = sourceDoc.toString();
            const lineOffset = sourceDoc.line(tableCellContext.sourceLine + 1).from;
            globalStartLine = tableCellContext.sourceLine;
            globalEndLine = tableCellContext.sourceLine;
            globalStartChar = cell.contentStart + selection.from;
            globalEndChar = cell.contentStart + selection.to;
            globalAbsoluteFrom = lineOffset + globalStartChar;
            globalAbsoluteTo = lineOffset + globalEndChar;

            if (globalEndChar > cell.contentEnd || fullDocText.slice(globalAbsoluteFrom, globalAbsoluteTo) !== selectedText) {
                new Notice("无法定位表格选中文字的原文，请重新选择。");
                return;
            }
            
            finalContext = this.getSelectionContextFromOffsets(fullDocText, globalAbsoluteFrom, globalAbsoluteTo);
            finalOccurrenceIndex = this.getOccurrenceIndex(fullDocText, selectedText, globalAbsoluteFrom);
            finalHeadingPath = this.getHeadingPath(fullDocText, globalStartLine);
        }

        if (skipModal) {
            this.applyRegular(filePath, tableCellContext?.sourceDoc ?? doc, globalAbsoluteFrom, globalAbsoluteTo, markType, resolvedColor);
            return;
        }

        const existingComment = this.findCommentForRange(
            filePath,
            selectedText,
            globalAbsoluteFrom,
            globalAbsoluteTo,
            globalStartLine,
            globalStartChar,
            globalEndLine,
            globalEndChar
        );
        if (existingComment) {
            this.hideSelectionToolbars();
            new CommentModal(this.app, this, { mode: 'edit', comment: existingComment }).open();
            return;
        }

        if (markType === 'none') {
            new Notice('请完整选中一条已有标记的原文；清除标记会保留批注。');
            return;
        }

        const createComment = async (commentText: string, color: string) => {
            const currentText = this.getEditorTextForFile(filePath) || docText;
            if (currentText.slice(globalAbsoluteFrom, globalAbsoluteTo) !== selectedText) throw Error('引用原文已变化，请重新选择；草稿已保留');
            const newComment: Comment = {
                filePath,
                startLine: globalStartLine,
                startChar: globalStartChar,
                endLine: globalEndLine,
                endChar: globalEndChar,
                absoluteFrom: globalAbsoluteFrom,
                absoluteTo: globalAbsoluteTo,
                occurrenceIndex: finalOccurrenceIndex,
                headingPath: finalHeadingPath,
                selectedText,
                selectedTextHash: await generateHash(selectedText),
                comment: commentText,
                timestamp: Date.now(),
                isOrphaned: false,
                contextBefore: finalContext.before,
                contextAfter: finalContext.after,
                markType,
                color: color || resolvedColor
            };
            await this.addComment(newComment);
            editorView.dispatch({ effects: [forceUpdateEffect.of(null)] });
            this.hideSelectionToolbars();
        };

        new CommentModal(this.app, this, {
            mode: 'add',
            selectedText,
            filePath,
            anchorFrom: globalAbsoluteFrom,
            anchorTo: globalAbsoluteTo,
            initialColor: resolvedColor,
            initialMarkType: markType,
            onSubmitAdd: async (commentText, color, selectedMarkType) => {
                markType = selectedMarkType;
                await createComment(commentText, color);
            }
        }).open();
    }

    private getEditorTextForFile(filePath: string): string | null {
        let text: string | null = null;
        let priority = -1;
        this.app.workspace.iterateAllLeaves((leaf) => {
            if (!(leaf.view instanceof MarkdownView) || leaf.view.file?.path !== filePath || !leaf.view.editor) return;
            const container = leaf.view.containerEl;
            const rank = container.contains(document.activeElement) ? 2 : container.clientWidth > 0 ? 1 : 0;
            if (rank > priority) {
                text = leaf.view.editor.getValue();
                priority = rank;
            }
        });
        return text;
    }

    private isMarkdownTableDelimiter(line: string): boolean {
        const trimmed = line.trim();
        if (!trimmed.includes("|")) return false;
        return /^:?-{3,}:?$/.test(trimmed.replace(/^\|/, "").replace(/\|$/, "").split("|")[0]?.trim() || "") &&
            trimmed.replace(/^\|/, "").replace(/\|$/, "").split("|").every(part => /^:?-{3,}:?$/.test(part.trim()));
    }

    private getMarkdownTableBlocks(lines: string[]): TableBlock[] {
        const blocks: TableBlock[] = [];
        let line = 0;

        while (line < lines.length - 1) {
            if (lines[line].includes("|") && this.isMarkdownTableDelimiter(lines[line + 1])) {
                const startLine = line;
                line += 2;
                while (line < lines.length && lines[line].includes("|") && lines[line].trim().length > 0) {
                    line++;
                }
                blocks.push({ startLine, endLine: line - 1 });
                continue;
            }
            line++;
        }

        return blocks;
    }

    private parseMarkdownTableRow(line: string): TableCellRange[] {
        const cells: TableCellRange[] = [];
        let cellStart = line.startsWith("|") ? 1 : 0;

        for (let i = cellStart; i <= line.length; i++) {
            const isDelimiter = i === line.length || (line[i] === "|" && line[i - 1] !== "\\");
            if (!isDelimiter) continue;

            const start = cellStart;
            const end = i;
            const raw = line.slice(start, end);
            const leading = raw.match(/^\s*/)?.[0].length || 0;
            const trailing = raw.match(/\s*$/)?.[0].length || 0;
            cells.push({
                start,
                end,
                contentStart: start + leading,
                contentEnd: Math.max(start + leading, end - trailing)
            });
            cellStart = i + 1;
        }

        if (line.endsWith("|")) cells.pop();
        return cells;
    }

    private getSourceLineForTableRow(block: TableBlock, renderedRowIndex: number): number {
        return renderedRowIndex === 0 ? block.startLine : block.startLine + renderedRowIndex + 1;
    }

    private getRenderedRowIndexForSourceLine(block: TableBlock, sourceLine: number): number | null {
        if (sourceLine === block.startLine) return 0;
        if (sourceLine >= block.startLine + 2 && sourceLine <= block.endLine) {
            return sourceLine - block.startLine - 1;
        }
        return null;
    }

    private getTableSource(doc: EditorText) {
        let source = this.renderedTableSources.get(doc);
        if (!source) {
            const lines = doc.toString().split("\n");
            source = { lines, blocks: this.getMarkdownTableBlocks(lines) };
            this.renderedTableSources.set(doc, source);
        }
        return source;
    }

    private getTableStartLine(view: EditorView, widget: Element): number | null {
        try {
            // CodeMirror mounts only the widgets near the viewport. Use the parent
            // editor's document position, which stays tied to the source table.
            return view.state.doc.lineAt(view.posAtDOM(widget)).number - 1;
        } catch {
            return null;
        }
    }

    public getTableCellContextForEditorView(view: EditorView, filePath: string): { sourceDoc: EditorText, sourceLine: number, cell: TableCellRange } | null {
        const widget = view.dom.closest(".cm-table-widget");
        const domCell = view.dom.closest("td, th");
        if (!widget || !domCell) return null;

        let outerView: EditorView | undefined;
        this.app.workspace.iterateAllLeaves((leaf) => {
            if (!(leaf.view instanceof MarkdownView) || leaf.view.file?.path !== filePath) return;
            const cm = (leaf.view.editor as EditorWithCodeMirror).cm;
            if (cm?.contentDOM.contains(widget)) {
                outerView = cm;
                return false;
            }
        });
        if (!outerView) return null;
        const sourceDoc = outerView.state.doc;
        const { lines, blocks } = this.getTableSource(sourceDoc);
        const startLine = this.getTableStartLine(outerView, widget);
        const block = blocks.find(block => block.startLine === startLine);
        const row = domCell.closest("tr");
        const table = widget.querySelector("table");
        if (!block || !row || !table) return null;

        const rows = Array.from(table.querySelectorAll("tr"));
        const renderedRowIndex = rows.indexOf(row);
        const cells = Array.from(row.children).filter((el) => el.matches("td, th"));
        const renderedCellIndex = cells.indexOf(domCell);
        if (renderedRowIndex < 0 || renderedCellIndex < 0) return null;

        const sourceLine = this.getSourceLineForTableRow(block, renderedRowIndex);
        if (sourceLine > block.endLine) return null;

        const cell = this.parseMarkdownTableRow(lines[sourceLine])[renderedCellIndex];
        return cell ? { sourceDoc, sourceLine, cell } : null;
    }

    public getCommentHighlightPresentation(comment: Comment): { className: string, style?: string } {
        const presentation = markPresentation(comment, this.toolSettings.highlightOpacity);
        return { ...presentation, className: `${presentation.className} sidenote-table-highlight` };
    }

    private unwrapRenderedTableHighlights(root: HTMLElement) {
        root.querySelectorAll(".sidenote-table-highlight").forEach((highlight) => {
            const parent = highlight.parentNode;
            if (!parent) return;
            while (highlight.firstChild) parent.insertBefore(highlight.firstChild, highlight);
            parent.removeChild(highlight);
            parent.normalize();
        });
    }

    private wrapTextRange(root: HTMLElement, start: number, end: number, comment: Comment) {
        if (start < 0 || end <= start) return;

        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
                const parent = node.parentElement;
                if (!node.textContent || parent?.closest("svg, .table-col-drag-handle, .table-row-drag-handle")) {
                    return NodeFilter.FILTER_REJECT;
                }
                return NodeFilter.FILTER_ACCEPT;
            }
        });

        const presentation = this.getCommentHighlightPresentation(comment);
        let offset = 0;
        const nodes: Text[] = [];
        let current: Node | null;
        while ((current = walker.nextNode())) nodes.push(current as Text);

        for (const node of nodes) {
            const text = node.nodeValue || "";
            const nodeStart = offset;
            const nodeEnd = offset + text.length;
            offset = nodeEnd;

            const sliceStart = Math.max(start, nodeStart);
            const sliceEnd = Math.min(end, nodeEnd);
            if (sliceStart >= sliceEnd) continue;

            const localStart = sliceStart - nodeStart;
            const localEnd = sliceEnd - nodeStart;
            const before = text.slice(0, localStart);
            const middle = text.slice(localStart, localEnd);
            const after = text.slice(localEnd);
            const span = createSpan();
            span.className = presentation.className;
            for (const [key, value] of Object.entries(this.markAttributes(comment))) span.setAttribute(key, value);
            if (presentation.style) span.setAttribute("style", presentation.style);
            span.textContent = middle;

            const fragment = createFragment();
            if (before) fragment.appendChild(document.createTextNode(before));
            fragment.appendChild(span);
            if (after) fragment.appendChild(document.createTextNode(after));
            node.parentNode?.replaceChild(fragment, node);
        }
    }

    private readonly renderedTableSources = new WeakMap<EditorText, { lines: string[]; blocks: TableBlock[] }>();

    public applyRenderedTableHighlights(view: EditorView) {
        if (!this.commentManager) return;
        const filePath = this.getFilePathForEditorView(view);
        if (!filePath) return;

        const widgets = Array.from(view.dom.querySelectorAll<HTMLElement>(".cm-table-widget"));
        if (!widgets.length) return;
        widgets.forEach(widget => this.unwrapRenderedTableHighlights(widget));
        const comments = this.visibleMarks(filePath).filter(comment => !comment.isOrphaned && comment.selectedText);
        if (!comments.length) return;
        const { lines, blocks } = this.getTableSource(view.state.doc);
        const widgetsByStartLine = new Map(widgets.map(widget => [this.getTableStartLine(view, widget), widget]));

        comments.forEach((comment) => {
            const block = blocks.find(block => comment.startLine >= block.startLine && comment.startLine <= block.endLine);
            if (!block) return;

            const rowIndex = this.getRenderedRowIndexForSourceLine(block, comment.startLine);
            if (rowIndex === null) return;

            const widget = widgetsByStartLine.get(block.startLine);
            const table = widget?.querySelector("table");
            const row = table ? Array.from(table.querySelectorAll("tr"))[rowIndex] : null;
            if (!row) return;

            const lineText = lines[comment.startLine] || "";
            const cellRanges = this.parseMarkdownTableRow(lineText);
            const cellIndex = cellRanges.findIndex(cell => comment.startChar >= cell.contentStart && comment.startChar <= cell.contentEnd);
            const cell = cellIndex >= 0 ? cellRanges[cellIndex] : null;
            if (!cell) return;

            const domCell = Array.from(row.children).filter(el => el.matches("td, th"))[cellIndex] as HTMLElement | undefined;
            if (!domCell || domCell.querySelector(".cm-editor")) return;

            const wrappers = Array.from(domCell.children).filter(el => el.classList.contains("table-cell-wrapper")) as HTMLElement[];
            const target = wrappers.find(wrapper => getComputedStyle(wrapper).display !== "none") || wrappers[0];
            if (!target) return;

            const expectedStart = Math.max(0, comment.startChar - cell.contentStart);
            const matches = this.findAllTextMatches(target.textContent ?? '', comment.selectedText);
            if (!matches.length) return;
            const raw = lineText.slice(cell.contentStart, cell.contentEnd);
            const occurrences = this.findAllTextMatches(raw, comment.selectedText);
            const ordinal = occurrences.indexOf(expectedStart);
            if (ordinal < 0 || occurrences.length !== matches.length) return;
            const start = matches[ordinal];

            this.wrapTextRange(target, start, start + comment.selectedText.length, comment);
        });
    }

    public applyRenderedTableHighlightsToAllEditors() {
        this.editorViews.forEach((view) => {
            try {
                this.applyRenderedTableHighlights(view);
            } catch {
                this.editorViews.delete(view);
            }
        });

        this.app.workspace.iterateAllLeaves((leaf) => {
            if (leaf.view instanceof MarkdownView) {
                const cm = (leaf.view.editor as EditorWithCodeMirror).cm;
                if (cm) this.applyRenderedTableHighlights(cm);
            }
        });
    }

    public scheduleRenderedTableHighlights() {
        this.renderedTableHighlightTimers.forEach(timer => window.clearTimeout(timer));
        this.renderedTableHighlightTimers = [0, 50, 150, 400, 900].map(delay =>
            window.setTimeout(() => this.applyRenderedTableHighlightsToAllEditors(), delay)
        );
    }

    public refreshViews() {
        this.pruneOrphanNotices();
        this.app.workspace.getLeavesOfType("sidenote-view").forEach(leaf => {
            if (leaf.view instanceof SideNoteView) leaf.view.renderComments();
        });
    }

    private async ensureCommentFolder(): Promise<string> {
        const folder = this.toolSettings.markdownFolder.trim() || DEFAULT_SETTINGS.markdownFolder;
        const normalized = folder.replace(/^\/+|\/+$/g, "");
        if (!(await this.app.vault.adapter.exists(normalized))) await this.app.vault.createFolder(normalized);
        return normalized;
    }

    private getSideNoteFilePath(notePath: string): string {
        const folder = this.toolSettings.markdownFolder.trim() || DEFAULT_SETTINGS.markdownFolder;
        const normalized = folder.replace(/^\/+|\/+$/g, "");
        const base = commentStorageBasename(notePath);
        return `${normalized}/${base}-sidenote.md`;
    }

    private buildMarkdownBlock(excerpt: string, body: string, timestamp: number): string {
        const safeExcerpt = excerpt || "(no excerpt)";
        return `## ${safeExcerpt}\n\n${body}\n\n---`;
    }

    private async writeCommentToMarkdown(notePath: string, excerpt: string, body: string, timestamp: number): Promise<string> {
        await this.ensureCommentFolder();
        const filePath = this.getSideNoteFilePath(notePath);
        const block = this.buildMarkdownBlock(excerpt, body, timestamp);
        const existing = this.app.vault.getAbstractFileByPath(filePath);
        if (existing instanceof TFile) {
            const content = await this.app.vault.read(existing);
            const updated = content.trim().length === 0 ? block : `${content}\n\n${block}`;
            await this.app.vault.modify(existing, updated);
        } else {
            const header = `# Side Notes for ${notePath}\n\n`;
            await this.app.vault.create(filePath, `${header}${block}`);
        }
        return filePath;
    }

    async migrateInlineCommentsToMarkdown() {
        let changed = false;
        for (const comment of this.comments) {
            if (!comment.commentPath) {
                const path = await this.writeCommentToMarkdown(comment.filePath, comment.selectedText, comment.comment, comment.timestamp);
                comment.commentPath = path;
                changed = true;
            }
        }
        if (changed) await this.saveToolData();
    }

    // --- Per-file comment storage ---

    private getCommentsJsonPath(notePath: string): string {
        const folder = this.toolSettings.commentsDataFolder?.trim() || DEFAULT_SETTINGS.commentsDataFolder;
        const normalized = normalizePath(folder);
        const base = commentStorageBasename(notePath);
        return `${normalized}/${base}.json`;
    }

    private async ensureCommentsDataFolder(): Promise<string> {
        const folder = this.toolSettings.commentsDataFolder?.trim() || DEFAULT_SETTINGS.commentsDataFolder;
        const normalized = normalizePath(folder);
        if (!(await this.app.vault.adapter.exists(normalized))) {
            await this.app.vault.createFolder(normalized);
        }
        return normalized;
    }

    async loadAllCommentsFromFiles(): Promise<Comment[]> {
        return this.enqueueWrite(() => this.readAllCommentsFromFiles());
    }

    private async readAllCommentsFromFiles(): Promise<Comment[]> {
        const folder = this.toolSettings.commentsDataFolder?.trim() || DEFAULT_SETTINGS.commentsDataFolder;
        const normalized = normalizePath(folder), allComments: Comment[] = [];
        const paths = new Set<string>(), contents = new Map<string, string>(), unreadable = new Set<string>();
        let needsMigration = false;
        const failedOwnedFiles: string[] = [];
        if (await this.app.vault.adapter.exists(normalized)) {
            await recoverCommentFiles(this.app.vault.adapter, normalized);
            const listing = await this.app.vault.adapter.list(normalized);
            for (const filePath of listing.files) {
                if (!filePath.endsWith('.json') || filePath.endsWith('/.taube-comments-pending.json') || filePath.endsWith('/.taube-comments-committed.json')) continue;
                try {
                    const content = await this.app.vault.adapter.read(filePath);
                    const comments = JSON.parse(content) as Comment[];
                    if (!Array.isArray(comments) || comments.some(c => !c || typeof c.filePath !== 'string' || typeof c.timestamp !== 'number')) throw Error('批注文件格式异常');
                    allComments.push(...comments); paths.add(filePath); contents.set(filePath, content);
                    if (comments.some(c => this.getCommentsJsonPath(c.filePath) !== filePath)) needsMigration = true;
                } catch (error) {
                    unreadable.add(filePath);
                    const name = filePath.slice(filePath.lastIndexOf('/') + 1);
                    if (this.loadedCommentPaths.has(filePath) || /^note-v2-[a-f0-9]{64}\.json$/i.test(name)) failedOwnedFiles.push(filePath);
                    console.error(`Error loading comments from ${filePath}:`, error);
                }
            }
        }
        if (failedOwnedFiles.length) throw Error('部分批注文件暂时无法读取，已保留内存批注，稍后重试');
        // Publish all read baselines together with the successful result.
        this.loadedCommentPaths.clear(); paths.forEach(path => this.loadedCommentPaths.add(path));
        this.loadedCommentContents.clear(); contents.forEach((content, path) => this.loadedCommentContents.set(path, content));
        this.unreadableCommentPaths.clear(); unreadable.forEach(path => this.unreadableCommentPaths.add(path));
        this.needsCommentStorageMigration = needsMigration;
        this.commentDataLoaded = true;
        return allComments;
    }

    async saveAllCommentFiles(): Promise<void> {
        return this.enqueueWrite(() => this.writeAllCommentFiles());
    }

    /** Check for external edits before publishing a recoverable transaction. */
    private async commitCommentChanges(changes: Map<string, string | null>, folder: string) {
        const adapter = this.app.vault.adapter;
        await recoverCommentFiles(adapter, folder);
        for (const path of changes.keys()) {
            if (this.unreadableCommentPaths.has(path)) throw Error('批注文件读取失败，已阻止覆盖，请先修复或备份该文件');
            const exists = await adapter.exists(path);
            const expected = this.loadedCommentContents.get(path);
            if (exists && (expected === undefined || await adapter.read(path) !== expected)) {
                this.scheduleCommentDataReload();
                throw Error('批注文件已有外部更新，已阻止覆盖；请刷新批注数据后重试');
            }
            if (!exists && expected !== undefined) { this.scheduleCommentDataReload(); throw Error('批注文件已被外部移除，已阻止覆盖；请刷新批注数据后重试'); }
        }
        try { await commitCommentFiles(adapter, changes, folder); }
        catch (error) {
            if (!(error instanceof CommentStorageCommitError) || !error.committed) throw error;
            if (!this.storageCleanupWarned) {
                this.storageCleanupWarned = true;
                new Notice('批注已保存，备份清理将在下次自动重试。');
            }
        }
        for (const [path, content] of changes) {
            if (content === null) { this.loadedCommentPaths.delete(path); this.loadedCommentContents.delete(path); }
            else { this.loadedCommentPaths.add(path); this.loadedCommentContents.set(path, content); }
        }
    }

    private async writeAllCommentFiles(): Promise<void> {
        const folder = await this.ensureCommentsDataFolder();
        const grouped = new Map<string, Comment[]>();
        for (const comment of this.comments) {
            const group = grouped.get(comment.filePath) ?? [];
            group.push(comment); grouped.set(comment.filePath, group);
        }
        const changes = new Map<string, string | null>();
        for (const [path, comments] of grouped) changes.set(this.getCommentsJsonPath(path), JSON.stringify(comments, null, 2));
        const listing = await this.app.vault.adapter.list(folder);
        for (const existing of listing.files) if (this.loadedCommentPaths.has(existing) && !changes.has(existing)) changes.set(existing, null);
        await this.commitCommentChanges(changes, folder);
        this.needsCommentStorageMigration = false;
    }

    async saveCommentsForSingleFile(filePath: string): Promise<void> {
        return this.enqueueWrite(() => this.writeCommentsForSingleFile(filePath));
    }

    private async writeCommentsForSingleFile(filePath: string): Promise<void> {
        if (this.needsCommentStorageMigration) { await this.writeAllCommentFiles(); return; }
        const folder = await this.ensureCommentsDataFolder();
        const comments = this.comments.filter(c => c.filePath === filePath);
        const path = this.getCommentsJsonPath(filePath);
        await this.commitCommentChanges(new Map([[path, comments.length ? JSON.stringify(comments, null, 2) : null]]), folder);
    }

    /**
     * One-click batch repair for orphaned annotations. For every affected note it
     * first revalidates the recorded offsets, then falls back to unique text,
     * heading-scoped unique text and a clear scoring winner. Unresolved comments
     * stay orphaned so nothing is bound silently to the wrong text.
     */
    public async repairOrphanedComments(scope: 'all' | 'current' = 'all', path?: string): Promise<void> {
        return this.enqueueMutation(async () => {
            const orphaned = this.comments.filter(comment => comment.isOrphaned);
            if (!orphaned.length) { new Notice('没有定位异常需要修复。'); return; }
            const activeFile = scope === 'current' ? (path ? { path } : this.app.workspace.getActiveFile()) : null;
            if (scope === 'current' && !activeFile) { new Notice('请先打开要修复的笔记。'); return; }
            const counts = new Map<string, number>();
            for (const comment of orphaned) {
                if (activeFile && comment.filePath !== activeFile.path) continue;
                counts.set(comment.filePath, (counts.get(comment.filePath) ?? 0) + 1);
            }
            if (!counts.size) { new Notice('当前笔记没有定位异常。'); return; }
            let repaired = 0, remaining = 0, failed = 0;
            for (const [filePath, count] of counts) {
                const file = this.app.vault.getAbstractFileByPath(filePath);
                if (!(file instanceof TFile)) { remaining += count; continue; }
                const before = this.commentManager.getCommentsForFile(filePath).map(target => ({ target, value: { ...target } }));
                try {
                    const content = await this.anchorText(file);
                    const candidates = before.map(({ value }) => ({ ...value }));
                    const result = await new CommentManager(candidates).repairOrphanedComments(content, filePath);
                    if (result.repaired) {
                        if (await this.anchorText(file) !== content || file.path !== filePath ||
                            before.some(({ target, value }) => JSON.stringify(target) !== JSON.stringify(value))) {
                            remaining += count; this.scheduleAnchorCheck(filePath); continue;
                        }
                        const changes = before.map(({target,value},i) => ({target,value,next:candidates[i]}))
                            .filter(({value,next}) => value.isOrphaned && !next.isOrphaned);
                        changes.forEach(({target,next}) => Object.assign(target,next));
                        try { await this.saveCommentsForSingleFile(filePath); }
                        catch (error) {
                            changes.forEach(({target,value,next}) => {
                                if (JSON.stringify(target) === JSON.stringify(next)) restoreComment(target,value);
                                else this.scheduleAnchorCheck(filePath,true);
                            });
                            throw error;
                        }
                    }
                    repaired += result.repaired; remaining += result.remaining;
                } catch (error) {
                    console.error('修复定位异常失败', filePath, error);
                    remaining += count; failed += count;
                }
            }
            this.refreshViews(); this.refreshEditorDecorations(); this.scheduleRenderedTableHighlights();
            new Notice(failed
                ? `已修复 ${repaired} 条，${failed} 条保存失败，已保留原状态，可重试；仍有 ${remaining} 条待处理。`
                : repaired ? `已自动修复 ${repaired} 条定位异常，仍有 ${remaining} 条待处理。`
                : `已检查 ${counts.size} 个笔记，仍有 ${remaining} 条待确认，请点击断链图标查看候选。`);
        });
    }

    /** Reload synchronized data on the same queues used by edits and storage. */
    public async refreshCommentData(retryRenames = false): Promise<void> {
        await this.retryPendingNoteRenames(retryRenames);
        return this.enqueueMutation(async () => {
            if (this.unloading) return;
            const loaded = await this.loadAllCommentsFromFiles();
            const current = new Map(this.comments.map(c => [this.orphanNoticeKey(c), c]));
            const next = loaded.map(c => {
                const existing = current.get(this.orphanNoticeKey(c));
                return existing && JSON.stringify(existing) === JSON.stringify(c) ? existing : c;
            });
            this.comments.splice(0, this.comments.length, ...next);
            this.commentManager.updateComments(this.comments);
            this.refreshViews(); this.refreshEditorDecorations(); this.scheduleRenderedTableHighlights();
            if (this.pendingNoteRenames.size) this.scheduleRenameRetry();
            new Set(this.comments.map(c => c.filePath)).forEach(path => this.scheduleAnchorCheck(path));
        });
    }

    private scheduleCommentDataReload(retry = false): void {
        if (this.unloading) return;
        if (!retry) this.commentDataReloadAttempts = 0;
        if (this.commentDataReloadTimer !== null) window.clearTimeout(this.commentDataReloadTimer);
        this.commentDataReloadTimer = window.setTimeout(() => {
            this.commentDataReloadTimer = null;
            void this.refreshCommentData().then(() => { this.commentDataReloadAttempts = 0; }).catch(error => {
                console.error('刷新批注数据失败', error);
                if (++this.commentDataReloadAttempts < 3) this.scheduleCommentDataReload(true);
                else new Notice('批注数据刷新失败，原文件已保留；可运行“重新加载并自动校验批注”重试。');
            });
        }, retry ? 1500 : 500);
    }

    private persistPendingNoteRenames(): void {
        try { this.app.saveLocalStorage('taube-markdown-tool:pending-note-renames', [...this.pendingNoteRenames].map(([oldPath, value]) => ({ oldPath, ...value }))); }
        catch (error) { console.error('保存待重试批注路径失败', error); }
    }

    private loadPendingNoteRenames(): void {
        try {
            const stored: unknown = this.app.loadLocalStorage('taube-markdown-tool:pending-note-renames');
            const valid = (path: unknown): path is string => typeof path === 'string' && !!path && !/[\\:\r\n]/.test(path) && !path.split('/').some(part => !part || part === '.' || part === '..');
            if (Array.isArray(stored)) for (const item of stored) {
                if (item && typeof item === 'object') {
                    const value = item as Record<string, unknown>;
                    if (valid(value.oldPath) && valid(value.newPath) && value.oldPath !== value.newPath) {
                        this.pendingNoteRenames.set(value.oldPath, { newPath: value.newPath, attempts: 0 });
                    }
                }
            }
            if (this.pendingNoteRenames.size) this.scheduleRenameRetry();
        } catch (error) { console.error('读取待重试批注路径失败', error); }
    }

    private scheduleRenameRetry(): void {
        if (this.unloading || this.renameRetryTimer !== null) return;
        if (![...this.pendingNoteRenames.values()].some(value => value.attempts < 3)) return;
        this.renameRetryTimer = window.setTimeout(() => {
            this.renameRetryTimer = null;
            void this.retryPendingNoteRenames().catch(error => console.error('重试批注路径失败', error));
        }, 1500);
    }

    private async retryPendingNoteRenames(force = false): Promise<void> {
        const pending = [...this.pendingNoteRenames];
        for (const [oldPath, value] of pending) {
            if (this.unloading) return;
            if (force) value.attempts = 0;
            if (value.attempts < 3) {
                try { await this.handleNoteRename(oldPath, value.newPath, true); }
                catch (error) { console.error('批注路径尚未迁移', error); }
            }
        }
    }

    /** Rename according to actual vault paths, including outstanding move intents. */
    public async handleNoteRename(oldPath: string, newPath: string, retry = false): Promise<void> {
        return this.enqueueMutation(async () => {
            if (retry) {
                const pending = this.pendingNoteRenames.get(oldPath);
                if (!pending || pending.attempts >= 3) return;
                newPath = pending.newPath;
            }
            const updates = this.comments.flatMap(target => {
                const logicalPath = target.filePath;
                const physicalPath = this.pendingNoteRenames.get(logicalPath)?.newPath ?? logicalPath;
                const matches = retry ? logicalPath === oldPath : physicalPath === oldPath || physicalPath.startsWith(oldPath + '/');
                return matches ? [{ target, logicalPath, destination: retry ? newPath : newPath + physicalPath.slice(oldPath.length), value: { ...target } }] : [];
            });
            if (!updates.length) {
                if (retry && !this.commentDataLoaded) return;
                if (retry) { this.pendingNoteRenames.delete(oldPath); this.persistPendingNoteRenames(); }
                return;
            }
            const keys = new Set(updates.map(update => update.logicalPath));
            for (const update of updates) this.pendingNoteRenames.set(update.logicalPath, { newPath: update.destination, attempts: this.pendingNoteRenames.get(update.logicalPath)?.attempts ?? 0 });
            this.persistPendingNoteRenames();
            updates.forEach(({ target, destination }) => { target.filePath = destination; });
            try { await this.saveToolData(); }
            catch (error) {
                updates.forEach(({ target, value }) => restoreComment(target, value));
                keys.forEach(path => { const pending = this.pendingNoteRenames.get(path); if (pending) pending.attempts++; });
                this.persistPendingNoteRenames(); this.scheduleRenameRetry(); throw error;
            }
            keys.forEach(path => this.pendingNoteRenames.delete(path)); this.persistPendingNoteRenames();
            this.refreshViews(); this.refreshEditorDecorations();
            new Set(updates.map(update => update.destination)).forEach(path => this.scheduleAnchorCheck(path));
        });
    }

    /** Debounce edits and synchronization bursts; retry transient I/O failures. */
    public scheduleAnchorCheck(filePath: string, retry = false): void {
        if (this.unloading || !this.comments.some(c => c.filePath === filePath)) return;
        if (!retry) this.anchorCheckAttempts.delete(filePath);
        this.pendingAnchorChecks.add(filePath);
        if (this.anchorCheckTimer !== null) window.clearTimeout(this.anchorCheckTimer);
        this.anchorCheckTimer = window.setTimeout(() => { void this.flushAnchorChecks(); }, retry ? 1500 : 500);
    }

    private async flushAnchorChecks(): Promise<void> {
        if (this.anchorCheckTimer !== null) window.clearTimeout(this.anchorCheckTimer);
        this.anchorCheckTimer = null;
        const paths = [...this.pendingAnchorChecks]; this.pendingAnchorChecks.clear();
        for (const filePath of paths) {
            if (this.unloading) return;
            try { await this.revalidateCommentsForFile(filePath); this.anchorCheckAttempts.delete(filePath); }
            catch (error) {
                console.error('自动校验批注失败，已保留原状态', filePath, error);
                const attempts = (this.anchorCheckAttempts.get(filePath) ?? 0) + 1;
                this.anchorCheckAttempts.set(filePath, attempts);
                if (attempts < 3) this.scheduleAnchorCheck(filePath, true);
            }
        }
    }

    public async revalidateCommentsForFile(filePath: string): Promise<void> {
        return this.enqueueMutation(async () => {
            if (this.unloading) return;
            const file = this.app.vault.getAbstractFileByPath(filePath);
            if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') return;
            if (!this.commentManager.getCommentsForFile(filePath).length) return;
            const diskContent = await this.app.vault.read(file);
            const content = this.getEditorTextForFile(filePath) ?? diskContent.replace(/\r\n/g, '\n');
            if (this.unloading || file.path !== filePath) return;
            const before = this.commentManager.getCommentsForFile(filePath).map(target => ({ target, value: { ...target } }));
            let applied:Comment[]|null=null;
            try {
                const candidates=before.map(({value})=>({...value}));
                await new CommentManager(candidates).updateCommentCoordinatesForFile(content, filePath);
                const latest=this.getEditorTextForFile(filePath);
                if(latest!==null&&latest!==content){this.scheduleAnchorCheck(filePath);return;}
                if(before.some(({target,value})=>JSON.stringify(target)!==JSON.stringify(value))){this.scheduleAnchorCheck(filePath);return;}
                if (this.unloading) return;
                before.forEach(({target},i)=>Object.assign(target,candidates[i]));
                applied=candidates.map(candidate=>({...candidate}));
                if (!this.pendingAnchorSaves.has(filePath)&&!before.some(({ target, value }) => JSON.stringify(target) !== JSON.stringify(value))) return;
                await this.saveCommentsForSingleFile(filePath);
                if(before.some(({target},i)=>JSON.stringify(target)!==JSON.stringify(applied![i]))){this.pendingAnchorSaves.add(filePath);this.scheduleAnchorCheck(filePath);}
                else this.pendingAnchorSaves.delete(filePath);
            } catch (error) {
                if(applied)before.forEach(({target,value},i)=>{
                    if(JSON.stringify(target)===JSON.stringify(applied![i]))restoreComment(target,value);
                    else{this.pendingAnchorSaves.add(filePath);this.scheduleAnchorCheck(filePath,true);}
                });
                throw error;
            }
            this.refreshViews(); this.refreshEditorDecorations(); this.scheduleRenderedTableHighlights();
            this.queueOrphanNotice(before.filter(({ target, value }) => target.isOrphaned && !value.isOrphaned).map(({ target }) => target));
        });
    }

    private orphanNoticeKey(comment: Comment): string {
        return JSON.stringify([comment.filePath, comment.timestamp]);
    }

    /** Recovering or deleting an annotation ends its current warning episode. */
    private pruneOrphanNotices() {
        const live = new Set(this.comments.filter(c => c.isOrphaned).map(c => this.orphanNoticeKey(c)));
        for (const key of this.notifiedOrphans) if (!live.has(key)) this.notifiedOrphans.delete(key);
    }

    public showOrphanNotice(orphans: Comment[]) {
        this.pruneOrphanNotices();
        const live = new Map(this.comments.filter(c => c.isOrphaned).map(c => [this.orphanNoticeKey(c), c]));
        const keys = [...new Set(orphans.map(c => this.orphanNoticeKey(c)))].filter(key => live.has(key) && !this.notifiedOrphans.has(key));
        if (!keys.length) return;
        keys.forEach(key => this.notifiedOrphans.add(key));
        this.activeOrphanNotice?.hide();
        this.activeOrphanNotice = new Notice(`${keys.length} 条批注定位异常，内容已保留。可在批注选项中修复或重新绑定。`, 5000);
    }

    private queueOrphanNotice(orphans: Comment[]) {
        if (!orphans.length) return;
        this.pendingOrphans.push(...orphans);
        if (this.orphanNoticeTimer !== null) window.clearTimeout(this.orphanNoticeTimer);
        this.orphanNoticeTimer = window.setTimeout(() => {
            this.orphanNoticeTimer = null;
            const pending = this.pendingOrphans;
            this.pendingOrphans = [];
            this.showOrphanNotice(pending);
        }, 2000);
    }

    // --- 捕获上下文的辅助函数 ---
    private getSelectionContext(editor: Editor): { before: string, after: string } {
        const doc = editor.getValue();
        const cursorFrom = editor.posToOffset(editor.getCursor("from"));
        const cursorTo = editor.posToOffset(editor.getCursor("to"));

        // 获取前文锚点 (最多50字符)
        const start = Math.max(0, cursorFrom - 50);
        const contextBefore = doc.substring(start, cursorFrom);

        // 获取后文锚点 (最多50字符)
        const end = Math.min(doc.length, cursorTo + 50);
        const contextAfter = doc.substring(cursorTo, end);

        return { before: contextBefore, after: contextAfter };
    }

    public async handleAddComment(editor: Editor, view: MarkdownView | import("obsidian").MarkdownFileInfo, markType: CommentMarkType, initialColor?: string, skipModal: boolean = false) {
        const resolvedColor = initialColor || this.toolSettings.highlightColor || DEFAULT_SETTINGS.highlightColor;
        const selection = editor.getSelection();
        const filePath = view.file?.path;
        if (selection && selection.trim().length > 0 && filePath) {
            const cursorStart = editor.getCursor("from");
            const cursorEnd = editor.getCursor("to");
            const docText = editor.getValue();
            const absoluteFrom = editor.posToOffset(cursorStart);
            const absoluteTo = editor.posToOffset(cursorEnd);
            if (skipModal) {
                const cm = (editor as EditorWithCodeMirror).cm;
                if (cm?.dom.closest('.cm-table-widget')) return this.handleAddCommentFromEditorView(cm, markType, initialColor, true);
                this.applyRegular(filePath, FormatDocument.of(docText.split('\n')), absoluteFrom, absoluteTo, markType, resolvedColor);
                return;
            }
            const occurrenceIndex = this.getOccurrenceIndex(docText, selection, absoluteFrom);
            const headingPath = this.getHeadingPath(docText, cursorStart.line);
            
            // 获取上下文锚点
            const { before, after } = this.getSelectionContext(editor);

            const existingComment = this.findCommentForRange(
                filePath,
                selection,
                absoluteFrom,
                absoluteTo,
                cursorStart.line,
                cursorStart.ch,
                cursorEnd.line,
                cursorEnd.ch
            );
            if (existingComment) {
                this.hideSelectionToolbars();
                new CommentModal(this.app, this, { mode: 'edit', comment: existingComment }).open();
                return;
            }

            new CommentModal(this.app, this, {
                mode: 'add',
                selectedText: selection,
                filePath: filePath,
                anchorFrom: absoluteFrom,
                anchorTo: absoluteTo,
                initialColor: resolvedColor,
                initialMarkType: markType,
                onSubmitAdd: async (commentText, color, selectedMarkType) => {
                    if (editor.getValue().slice(absoluteFrom, absoluteTo) !== selection) throw Error('引用原文已变化，请重新选择；草稿已保留');
                    const selectedTextHash = await generateHash(selection);
                    const newComment: Comment = {
                        filePath: filePath, startLine: cursorStart.line, startChar: cursorStart.ch,
                        endLine: cursorEnd.line, endChar: cursorEnd.ch,
                        absoluteFrom, absoluteTo, occurrenceIndex, headingPath,
                        selectedText: selection,
                        selectedTextHash: selectedTextHash, comment: commentText, timestamp: Date.now(), isOrphaned: false,
                        // 保存上下文
                        contextBefore: before,
                        contextAfter: after,
                        markType: selectedMarkType,
                        color: color || resolvedColor
                    };
                    await this.addComment(newComment);
                }
            }).open();
        } else {
            new Notice("请先选择要批注的文字。");
        }
    }

    async onload() {
        await migrateLegacyData(this.app, this.manifest.id, ['personal-markdown-tool', 'side-comments-origin'], ['data.json', 'enhancements.json']);
        // Heal orphaned floating windows and stale cross-reload modal references first.
        CommentModal.closeActive();
        await this.loadPluginData();
        await this.loadPreferences();
        await this.loadFormats();
        const identity = (this.app as App & { appId?: string }).appId || this.app.vault.getName();
        this.drafts = new DraftStore(window.localStorage, identity);
        this.commentManager = new CommentManager(this.comments);
        await this.migrateComments();
        if (this.needsCommentStorageMigration) await this.saveToolData();
        // Obsidian calls getSettingDefinitions() synchronously inside
        // addSettingTab(), so the annotation tab must come after toolSettings
        // and commentManager are loaded. Adding it first also keeps the plugin
        // "Options" button on the original annotation settings.
        this.addSettingTab(new SideNoteSettingTab(this.app, this));
        // The fused mind-map editor is the base plugin: it registers the full
        // Weilanx/gogoga canvas, .wmind/.xmind views, Markdown switch and
        // commands (and its own settings tab, listed after the annotation one).
        await super.onload();
        this.registerEditorExtension([
            this.createSelectionToolbarPlugin(),
            ...this.createHighlightPlugin(),
            createClozeExtension(),
            blockDragExtension({
                isEnabled: view => this.isBlockDragEnabled(view),
                onMove: (plan, view) => this.reanchorAfterBlockMove(plan, view),
                onMessage: message => new Notice(message),
            }),
        ]);
        this.registerEditorExtension(listAnnotationExtension);
        this.registerMarkdownPostProcessor((el, ctx) => {
            const section = ctx.getSectionInfo(el);
            if (!section) return;
            separateListAnnotationText(el, section.text, section.lineStart, section.lineEnd);
            if (el.querySelector('blockquote')) {
                const lines = section.text.split('\n');
                const source = lines.length > section.lineEnd - section.lineStart + 1
                    ? lines.slice(section.lineStart, section.lineEnd + 1).join('\n') : section.text;
                restoreQuoteLevels(el, source);
            }
        }, 90);
        this.registerMarkdownPostProcessor((el, ctx) => this.registerReadingViewSection(el, ctx), 100);
        this.registerReadingViewInteractions();
        this.app.workspace.onLayoutReady(() => {
            void this.migrateLegacyMindmapNotes().catch(error=>console.error('脑图标记迁移失败，原数据已保留',error));
            this.rerenderReadingViews(); this.syncMarkdownToolbars();
            const active = this.app.workspace.getActiveFile();
            if (active) this.scheduleAnchorCheck(active.path);
            new Set(this.comments.filter(c => c.isOrphaned).map(c => c.filePath)).forEach(path => this.scheduleAnchorCheck(path));
        });
        this.registerEvent(this.app.workspace.on('layout-change', () => this.syncMarkdownToolbars()));
        this.registerSelectionToolbarDismissal();
        this.scheduleRenderedTableHighlights();
        
        this.registerEvent(
            this.app.workspace.on('active-leaf-change', () => {
                this.hideSelectionToolbars();
            })
        );
        
        this.registerView("sidenote-view", (leaf) => new SideNoteView(leaf, this));
        // Workspaces created while the standalone personal-mindmap plugin was
        // installed still reference its view types. Forward those tabs to the
        // fused views instead of leaving dead leaves behind.
        registerMindmapBridges(this, this.app);
        // Table tools are a child component so their global handlers and
        // command registrations are disposed with this plugin.
        await this.installExcelTool();

        this.registerObsidianProtocolHandler("sidenote", async (params) => {
            const timestamp = parseInt(params.timestamp);
            if (timestamp) {
                const comment = this.comments.find(c => c.timestamp === timestamp);
                if (comment) {
                    let sideNoteView = null;
                    const leaves = this.app.workspace.getLeavesOfType("sidenote-view");
                    if (leaves.length > 0) sideNoteView = leaves[0].view as SideNoteView;
                    if (!sideNoteView) {
                        await this.activateView();
                        const newLeaves = this.app.workspace.getLeavesOfType("sidenote-view");
                        if (newLeaves.length > 0) sideNoteView = newLeaves[0].view as SideNoteView;
                    }
                    if (sideNoteView) void sideNoteView.jumpToComment(comment);
                }
            }
        });

        this.addCommand({ id: "open-comment-view", name: "在分屏中打开批注视图", callback: () => void switchToSideNoteView(this.app) });
        this.addCommand({ id: "activate-view", name: "在侧边栏打开批注视图", callback: () => this.activateView() });
        this.addCommand({ id: 'restore-drafts', name: '恢复未保存批注草稿', callback: () => this.showDrafts() });
        this.addCommand({ id: 'confirm-rebind', name: '确认重新绑定到选中文字', editorCallback: (editor, view) => { if (view.file) this.confirmRebind(editor, view.file.path); } });
        this.addCommand({ id: 'open-selection-toolbar', name: '打开文字工具栏', editorCallback: editor => this.openSelectionToolbar(editor) });
        this.addCommand({ id: 'red-selected-text', name: '为选中内容标红文字', editorCallback: (editor, view) => this.handleAddComment(editor, view, 'text-color', '#dc2626', true) });
        this.addCommand({ id: 'clear-selected-mark', name: '清除常规格式（保留批注）', editorCallback: (editor, view) => this.handleAddComment(editor, view, 'none', undefined, true) });
        this.addCommand({ id: 'reload-annotations', name: '重新加载并自动校验批注', callback: () => { void this.refreshCommentData(true).catch(() => new Notice('刷新批注数据失败，原文件已保留，请重试')); } });
        this.addCommand({ id: 'repair-orphans', name: '批量修复定位异常', callback: () => { void this.repairOrphanedComments(); } });
        this.addCommand({ id: 'block-move-up', name: '上移当前块（段落 / 列表项 / 标题）', editorCallback: editor => this.moveActiveBlock('up', editor) });
        this.addCommand({ id: 'block-move-down', name: '下移当前块（段落 / 列表项 / 标题）', editorCallback: editor => this.moveActiveBlock('down', editor) });
        this.addCommand({ id: 'block-indent', name: '降低当前块层级（归入上一项）', editorCallback: editor => this.moveActiveBlock('indent', editor) });
        this.addCommand({ id: 'block-outdent', name: '提升当前块层级（移出上一级）', editorCallback: editor => this.moveActiveBlock('outdent', editor) });
        for (const { command, label } of MARKDOWN_TOOLBAR_COMMANDS) {
            this.addCommand({
                id: `markdown-${command}`,
                name: `Markdown 工具栏：${label}`,
                editorCallback: editor => applyMarkdownCommand(editor, command),
            });
        }
        this.addCommand({
            id: 'markdown-undo',
            name: 'Markdown 工具栏：撤销',
            icon: 'undo-2',
            editorCallback: editor => editor.undo(),
        });
        this.addCommand({
            id: 'markdown-redo',
            name: 'Markdown 工具栏：重做',
            icon: 'redo-2',
            editorCallback: editor => editor.redo(),
        });
        this.addCommand({
            id: 'markdown-find-replace',
            name: 'Markdown 工具栏：查找替换',
            icon: 'search',
            checkCallback: checking => {
                const view = this.app.workspace.getActiveViewOfType(MarkdownView);
                if (!view || (!view.containerEl.querySelector('.mt-md-toolbar') && view.getMode() !== 'source')) return false;
                if (!checking && !openMarkdownSearch(view)) view.showSearch(true);
                return true;
            },
        });
        this.addCommand({
            id: 'markdown-go-to-start',
            name: 'Markdown 工具栏：返回开头',
            icon: 'arrow-up-to-line',
            checkCallback: checking => {
                const view = this.app.workspace.getActiveViewOfType(MarkdownView);
                if (!view) return false;
                if (!checking) runMarkdownToolbarCommand(view, 'go-to-start');
                return true;
            },
        });
        this.addCommand({
            id: 'markdown-cloze-toggle',
            name: 'Markdown 工具栏：显示 / 隐藏挖孔内容',
            icon: 'eye-off',
            checkCallback: checking => {
                const view = this.app.workspace.getActiveViewOfType(MarkdownView);
                if (!view) return false;
                if (!checking) {
                    toggleCloze(view);
                    refreshClozeToolbar(view);
                }
                return true;
            },
        });
        this.addCommand({
            id: 'markdown-cloze-mark',
            name: '挖孔：将选中文字标记为 ==高亮==',
            icon: 'highlighter',
            editorCallback: editor => applyMarkdownCommand(editor, 'highlight'),
        });
        
        this.addCommand({
            id: "add-comment-to-selection", name: "为选中内容添加高亮", icon: "message-square",
            editorCallback: async (editor, view) => this.handleAddComment(editor, view, 'highlight', undefined, true)
        });
        this.addCommand({
            id: "add-underline-comment-to-selection", name: "为选中内容添加下划线", icon: "message-square",
            editorCallback: async (editor, view) => this.handleAddComment(editor, view, 'underline', undefined, true)
        });
        this.addCommand({
            id: "add-strikethrough-comment-to-selection", name: "为选中内容添加删除线", icon: "message-square",
            editorCallback: async (editor, view) => this.handleAddComment(editor, view, 'strikethrough', undefined, true)
        });
        this.addCommand({
            id: "add-bold-comment-to-selection", name: "为选中内容添加加粗", icon: "message-square",
            editorCallback: async (editor, view) => this.handleAddComment(editor, view, 'bold', undefined, true)
        });
        this.addCommand({
            id: "add-pure-comment-to-selection", name: "为选中内容添加批注 (弹出输入框)", icon: "message-square-plus",
            editorCallback: async (editor, view) => this.handleAddComment(editor, view, 'highlight', undefined, false)
        });
        this.addCommand({
            id: "export-note-to-word", name: "导出当前笔记为 word (含批注)", icon: "file-down",
            checkCallback: (checking) => {
                const file = this.app.workspace.getActiveFile();
                const canRun = !!(file && file.extension === "md");
                if (canRun && !checking) void this.exportActiveNoteToWord();
                return canRun;
            }
        });

        this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor, view) => {
            if (editor.somethingSelected()) {
                const from = editor.getCursor('from'), to = editor.getCursor('to');
                const selectedText = editor.getSelection();
                const start = editor.posToOffset(from), end = editor.posToOffset(to);
                const restoreSelection = () => {
                    if (editor.getValue().slice(start, end) !== selectedText) {
                        new Notice('原文已变化，请重新选择文字。');
                        return false;
                    }
                    editor.setSelection(from, to);
                    return true;
                };
                menu.addItem(item => item.setTitle('打开文字工具栏').setIcon('text-cursor-input').onClick(() => { if (restoreSelection()) this.openSelectionToolbar(editor); }));
                menu.addItem(item => item.setTitle('文字标红').setIcon('baseline').onClick(() => { if (restoreSelection()) void this.handleAddComment(editor, view, 'text-color', '#dc2626', true); }));
                menu.addItem(item => item.setTitle('清除常规格式（保留批注）').setIcon('eraser').onClick(() => { if (restoreSelection()) void this.handleAddComment(editor, view, 'none', undefined, true); }));
                if (this.pendingRebind) menu.addItem(item => item.setTitle('绑定到待修复批注').setIcon('link').onClick(() => { if (view.file) this.confirmRebind(editor, view.file.path); }));
                menu.addItem((item) => {
                    item.setTitle("添加高亮").setIcon("message-square").onClick(() => this.handleAddComment(editor, view, 'highlight', undefined, true));
                });
                menu.addItem((item) => {
                    item.setTitle("添加下划线").setIcon("message-square").onClick(() => this.handleAddComment(editor, view, 'underline', undefined, true));
                });
                menu.addItem((item) => {
                    item.setTitle("添加删除线").setIcon("message-square").onClick(() => this.handleAddComment(editor, view, 'strikethrough', undefined, true));
                });
                menu.addItem((item) => {
                    item.setTitle("添加加粗").setIcon("message-square").onClick(() => this.handleAddComment(editor, view, 'bold', undefined, true));
                });
                menu.addItem((item) => {
                    item.setTitle("添加批注").setIcon("message-square-plus").onClick(() => this.handleAddComment(editor, view, 'highlight', undefined, false));
                });
            }
            menu.addItem((item) => {
                item.setTitle("导出为 word (含批注)").setIcon("file-down").onClick(() => void this.exportActiveNoteToWord(view.file ?? undefined));
            });
        }));

        this.addRibbonIcon("message-square", this.manifest.name + "：打开批注侧栏", () => { void this.activateView(); });
        this.registerEvent(this.app.workspace.on('active-leaf-change', (leaf) => {
            if (leaf && leaf.view instanceof MarkdownView) {
                const file = leaf.view.file;
                this.app.workspace.getLeavesOfType("sidenote-view").forEach(sideNoteLeaf => {
                    if (sideNoteLeaf.view instanceof SideNoteView) sideNoteLeaf.view.updateActiveFile(file);
                });
                this.refreshEditorDecorations();
                this.scheduleRenderedTableHighlights();
                this.syncMarkdownToolbars();
                if (file) this.scheduleAnchorCheck(file.path);
            }
        }));
        this.registerEvent(this.app.vault.on('rename', async (file, oldPath) => {
            if ((file instanceof TFile && file.extension.toLowerCase() === 'md') || file instanceof TFolder) {
                this.formats?.rename(oldPath, file.path);
                try { await this.handleNoteRename(oldPath, file.path); }
                catch (error) { console.error('更新批注路径失败', error); new Notice('批注路径暂未保存，原数据已保留，正在后台重试。'); }
            }
        }));
        const scheduleDataChange = (file: { path: string }) => {
            const folder = normalizePath(this.toolSettings.commentsDataFolder?.trim() || DEFAULT_SETTINGS.commentsDataFolder);
            if (file.path.startsWith(folder + '/') && file.path.endsWith('.json') && !file.path.slice(folder.length + 1).toLowerCase().startsWith('.taube-comments-')) this.scheduleCommentDataReload();
        };
        this.registerEvent(this.app.vault.on('create', scheduleDataChange));
        this.registerEvent(this.app.vault.on('delete', scheduleDataChange));
        this.registerEvent(this.app.vault.on('modify', async (file) => {
            const dataFolder = normalizePath(this.toolSettings.commentsDataFolder?.trim() || DEFAULT_SETTINGS.commentsDataFolder);
            if (file.path.startsWith(dataFolder + '/')) {
                if (file.path.endsWith('.json') && !file.path.slice(dataFolder.length + 1).toLowerCase().startsWith('.taube-comments-')) this.scheduleCommentDataReload();
                return;
            }
            const pluginDataPath = normalizePath(`${this.app.vault.configDir}/plugins/${this.manifest.id}/data.json`);
            if (file.path === pluginDataPath) {
                // Only ignore our own settings writes, never actual Markdown edits.
                if (this.isSaving) return;
                try {
                    await this.enqueueMutation(async () => {
                        await this.loadPluginData(); this.commentManager.updateComments(this.comments);
                        this.refreshViews(); this.refreshEditorDecorations(); this.scheduleRenderedTableHighlights();
                    });
                } catch (error) { console.error('Error reloading plugin data:', error); }
            } else if (file instanceof TFile && file.extension.toLowerCase() === 'md') {
                this.scheduleAnchorCheck(file.path);
            }
        }));
        this.loadPendingNoteRenames();
        if (this.initialCommentReloadNeeded) this.scheduleCommentDataReload();
    }

    onunload() {
        this.unloading = true;
        if (this.renameRetryTimer !== null) window.clearTimeout(this.renameRetryTimer);
        this.renameRetryTimer = null;
        if (this.commentDataReloadTimer !== null) window.clearTimeout(this.commentDataReloadTimer);
        this.commentDataReloadTimer = null;
        if (this.anchorCheckTimer !== null) window.clearTimeout(this.anchorCheckTimer);
        this.anchorCheckTimer = null; this.pendingAnchorChecks.clear(); this.anchorCheckAttempts.clear();
        CommentModal.closeActive();
        this.hideSelectionToolbars();
        this.hideReadingTooltip();
        for (const dispose of this.markdownToolbars.values()) dispose();
        this.markdownToolbars.clear();
        if (this.orphanNoticeTimer) {
            window.clearTimeout(this.orphanNoticeTimer);
            this.orphanNoticeTimer = null;
        }
        this.pendingOrphans = [];
        this.activeOrphanNotice?.hide();
        this.activeOrphanNotice = null;
        this.notifiedOrphans.clear();
        // Base plugin cleans up registered views, commands, events and styles.
        super.onunload();
    }

    async activateViewAndHighlightComment(timestamp: number) {
        const comment = this.comments.find(item => item.timestamp === timestamp);
        const target = comment ? this.app.vault.getAbstractFileByPath(comment.filePath) : null;
        await this.activateView(target instanceof TFile ? target : undefined);
        const leaves = this.app.workspace.getLeavesOfType("sidenote-view");
        leaves.forEach(leaf => { if (leaf.view instanceof SideNoteView) leaf.view.highlightComment(timestamp); });
    }

    async activateView(targetFile?: TFile) {
        const { workspace } = this.app;
        let leaf: WorkspaceLeaf | null = null;
        const leaves = workspace.getLeavesOfType("sidenote-view");
        if (leaves.length > 0) leaf = leaves[0];
        else {
            const rightLeaf = workspace.getRightLeaf(false);
            if (rightLeaf) { leaf = rightLeaf; await leaf.setViewState({ type: "sidenote-view", active: true }); }
        }
        if (leaf) {
            await workspace.revealLeaf(leaf);
            if (leaf.view instanceof SideNoteView) {
                const activeFile = targetFile || workspace.getActiveFile();
                leaf.view.updateActiveFile(activeFile);
            }
        }
    }

    async onCommentsChanged(message: string) {
        await this.saveToolData();
        this.refreshViews();
        this.refreshEditorDecorations();
        this.scheduleRenderedTableHighlights();
        new Notice(message);
    }

    async addComment(newComment: Comment) {
        await this.enqueueMutation(async () => {
            const source=this.getEditorTextForFile(newComment.filePath);
            if (source !== null) newComment.occurrenceCount = this.commentManager.countOccurrences(source, newComment.selectedText);
            if(source!==null&&typeof newComment.absoluteFrom==='number'&&typeof newComment.absoluteTo==='number'&&source.slice(newComment.absoluteFrom,newComment.absoluteTo)===newComment.selectedText)newComment.anchorSourceFingerprint=sourceFingerprint(source);
            while (this.comments.some(c => c.timestamp === newComment.timestamp)) newComment.timestamp++;
            await this.commentManager.addComment(newComment);
            try { await this.saveCommentsForSingleFile(newComment.filePath); }
            catch (error) { this.commentManager.deleteComment(newComment.timestamp); throw error; }
            this.formats?.convert(newComment.filePath, newComment.absoluteFrom, newComment.absoluteTo);
            this.refreshViews(); this.refreshEditorDecorations(); this.scheduleRenderedTableHighlights();
            new Notice('批注已添加');
        });
    }

    async editComment(timestamp: number, newCommentText: string, newColor?: string, newMarkType?: CommentMarkType, message: string = "批注已更新", expectedVersion?: string) {
        await this.enqueueMutation(async () => {
            const matches = this.comments.filter(c => c.timestamp === timestamp);
            const target = expectedVersion === undefined ? matches[0] : matches.find(c => commentEditVersion(c) === expectedVersion);
            if (!target && matches.length) throw new CommentConflictError('批注已有新版本，未覆盖；草稿已保留，请重新打开后合并。');
            if (!target) throw Error('原批注已不存在，草稿已保留');
            if (expectedVersion !== undefined && commentEditVersion(target) !== expectedVersion) {
                throw new CommentConflictError('批注已有新版本，未覆盖；草稿已保留，请重新打开后合并。');
            }
            const before = { ...target };
            target.comment = newCommentText;
            if (newColor) target.color = newColor;
            if (newMarkType) target.markType = newMarkType;
            try { await this.saveCommentsForSingleFile(target.filePath); }
            catch (error) { restoreComment(target, before); throw error; }
            this.refreshViews(); this.refreshEditorDecorations(); this.scheduleRenderedTableHighlights();
            new Notice(message);
        });
    }

    public async deleteOrphanedComments(): Promise<number> {
        return this.enqueueMutation(async () => {
            const before = [...this.comments];
            const count = this.commentManager.deleteOrphanedComments();
            if (!count) return 0;
            try { await this.saveToolData(); }
            catch (error) { this.comments.splice(0, this.comments.length, ...before); throw error; }
            this.refreshViews(); this.refreshEditorDecorations();
            return count;
        });
    }

    async deleteComment(timestamp: number, filePath?: string) {
        return this.enqueueMutation(async () => {
            const index = this.comments.findIndex(comment => comment.timestamp === timestamp && (filePath === undefined || comment.filePath === filePath));
            const deletedComment = this.comments[index];
            if (!deletedComment) return;
            this.comments.splice(index, 1);
            try { await this.saveCommentsForSingleFile(deletedComment.filePath); }
            catch (error) { this.comments.splice(index, 0, deletedComment); throw error; }
            this.refreshViews(); this.refreshEditorDecorations();
            const notice = new Notice('', 7000);
            notice.messageEl.empty();
            const row = notice.messageEl.createDiv('sidenote-undo-notice');
            row.createSpan({ text: '批注已删除' });
            const undoButton = row.createEl('button', { text: '撤销' });
            undoButton.onclick = async () => {
                undoButton.disabled = true;
                try {
                    await this.enqueueMutation(async () => {
                        if (this.comments.some(comment => comment.timestamp === deletedComment.timestamp && comment.filePath === deletedComment.filePath)) return;
                        this.comments.splice(Math.min(index, this.comments.length), 0, deletedComment);
                        try { await this.saveCommentsForSingleFile(deletedComment.filePath); }
                        catch (error) { const restoredIndex = this.comments.indexOf(deletedComment); if (restoredIndex >= 0) this.comments.splice(restoredIndex, 1); throw error; }
                        this.refreshViews(); this.refreshEditorDecorations();
                    });
                    notice.hide(); new Notice('已恢复批注');
                } catch { undoButton.disabled = false; new Notice('恢复保存失败，请重试'); }
            };
        });
    }

    async copyBacklink(comment: Comment) {
        const quoteText = (text: string, prefix: string) => {
            return text.split('\n').map(line => prefix + line).join('\n');
        };
        const link = `[点击跳转至原文位置](obsidian://sidenote?timestamp=${comment.timestamp})`;
        const callout = `> [!quote] 批注回链 - ${link}\n` +
                        `> **原文**：\n` +
                        `${quoteText(comment.selectedText || "", "> > ")}\n` +
                        `> \n` +
                        `> **批注**：\n` +
                        `${quoteText(comment.comment || "（无）", "> ")}`;
        await navigator.clipboard.writeText(callout);
        new Notice("已复制精确回链 (无污染防漂移)");
    }

    async exportActiveNoteToWord(target?: TFile) {
        const file = target ?? this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") {
            new Notice("请先打开一个 Markdown 笔记再导出。");
            return;
        }
        try {
            const markdown = await this.app.vault.read(file);
            const comments = this.commentManager.getCommentsForFile(file.path);
            const result = await exportNoteToDocx({ markdown, comments, formats: this.formats?.display(file.path), title: file.basename });
            const buffer = await result.blob.arrayBuffer();
            const outPath = normalizePath(file.path.replace(/\.md$/i, "") + ".docx");
            await this.app.vault.adapter.writeBinary(outPath, buffer);
            let msg = `已导出 Word：${outPath}（${result.commentCount} 条批注）`;
            if (result.skippedCount > 0) msg += `；${result.skippedCount} 条批注因原文变动无法定位，已跳过`;
            new Notice(msg);
        } catch (e) {
            console.error("[SideNote] Word 导出失败", e);
            new Notice("导出 Word 失败：" + (e instanceof Error ? e.message : String(e)));
        }
    }

    private excelToolSettingsPath(): string {
        return `${this.manifest.dir}/excel-settings.json`;
    }

    private async readExcelToolFile(path: string): Promise<Record<string, unknown> | null> {
        try {
            if (!(await this.app.vault.adapter.exists(path))) return null;
            const parsed: unknown = JSON.parse(await this.app.vault.adapter.read(path));
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                ? parsed as Record<string, unknown>
                : null;
        } catch (error) {
            console.error('[Taube Markdown Tool] 无法读取表格设置', path, error);
            return null;
        }
    }

    /**
     * One-time import from the standalone plugin, then keep table layout data
     * in its own file. Never write it to annotation data.json.
     */
    private async readExcelToolData(): Promise<Record<string, unknown>> {
        if (this.excelToolData) return this.excelToolData;
        let data = await this.readExcelToolFile(this.excelToolSettingsPath());
        let migrated = false;
        if (!data) {
            const configDir = this.app.vault.configDir;
            for (const legacy of [`${configDir}/plugins/excel-tool/data.json`, `${configDir}/plugins/table-tune/data.json`]) {
                data = await this.readExcelToolFile(legacy);
                if (data) { migrated = true; break; }
            }
        }
        this.excelToolData = data ?? {};
        if (migrated) {
            try {
                await this.writeExcelToolData(this.excelToolData);
            } catch (error) {
                console.error('[Taube Markdown Tool] 表格设置迁移写入失败', error);
            }
        }
        return this.excelToolData;
    }

    private async writeExcelToolData(data: unknown): Promise<void> {
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw new Error('表格设置格式无效');
        }
        this.excelToolData = data as Record<string, unknown>;
        await this.app.vault.adapter.write(this.excelToolSettingsPath(), JSON.stringify(data, null, 2));
    }

    private async installExcelTool(): Promise<void> {
        if (standaloneExcelToolEnabled(this.app)) {
            new Notice('检测到独立 excel tool 插件仍启用。表格工具已内置，请停用 excel-tool / table-tune 后重新加载本插件，避免两套工具栏冲突。');
            return;
        }
        const instance = await loadExcelTool(this.app, this.manifest, {
            read: () => this.readExcelToolData(),
            write: data => this.writeExcelToolData(data),
        });
        if (!instance) return;
        this.excelTool = instance;
        this.addChild(instance);
    }

    async loadPluginData() {
        const loadedData = (await this.loadData()) as unknown as Partial<PluginData> | null;
        const rawData: PluginData = {
            ...DEFAULT_SETTINGS,
            ...(loadedData ?? {}),
            imageHashes: loadedData?.imageHashes ?? {}
        };
        this.toolSettings = { ...DEFAULT_SETTINGS, ...rawData };
        this.imageHashes = rawData.imageHashes || {};

        // Load comments from per-file storage
        try { this.comments = await this.loadAllCommentsFromFiles(); }
        catch (error) {
            console.error('读取批注数据失败，保留现有批注并自动重试', error);
            if (this.commentManager) this.scheduleCommentDataReload();
            else this.initialCommentReloadNeeded = true;
            this.applyHighlightColor(); return;
        }

        // Migration: if data.json still has comments, migrate them
        if (rawData.comments && rawData.comments.length > 0) {
            const oldComments = rawData.comments;
            const existingIdentities = new Set(this.comments.map(c => JSON.stringify([c.filePath, c.timestamp])));
            let migratedCount = 0;
            for (const oc of oldComments) {
                const identity = JSON.stringify([oc.filePath, oc.timestamp]);
                if (!existingIdentities.has(identity)) {
                    this.comments.push(oc); existingIdentities.add(identity);
                    migratedCount++;
                }
            }
            if (migratedCount > 0) {
                await this.saveAllCommentFiles();
                new Notice(`已迁移 ${migratedCount} 条批注到独立文件存储。`);
            }
            // Remove the legacy field from runtime settings too, so future saves
            // cannot reintroduce deleted or already migrated annotations.
            delete (this.toolSettings as Partial<PluginData>).comments;
            const cleanData = { ...this.toolSettings, imageHashes: this.imageHashes };
            await super.saveData(cleanData);
        }

        this.applyHighlightColor();
    }

    async migrateComments() {
        let needsSave = false;
        for (const comment of this.comments) {
            if (!comment.selectedTextHash && comment.selectedText) {
                comment.selectedTextHash = await generateHash(comment.selectedText);
                needsSave = true;
            }
            if (comment.isOrphaned === undefined) {
                comment.isOrphaned = false;
                needsSave = true;
            }
            if (!comment.color) {
                comment.color = this.toolSettings.highlightColor || DEFAULT_SETTINGS.highlightColor;
                needsSave = true;
            }
        }
        if (needsSave) await this.saveToolData();
    }

    applyHighlightColor() {
        const root = document.documentElement;
        const rgb = this.hexToRgb(this.toolSettings.highlightColor);
        const opacity = this.toolSettings.highlightOpacity;
        root.style.setProperty('--sidenote-highlight-color', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${opacity})`);
        root.style.setProperty('--sidenote-highlight-hover', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${Math.min(opacity + 0.15, 1)})`);
        root.style.setProperty('--sidenote-highlight-border', `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${Math.min(opacity + 0.4, 1)})`);
        root.style.setProperty('--sidenote-orphaned-color', `rgba(255, 100, 100, ${opacity})`);
        root.style.setProperty('--sidenote-orphaned-hover', `rgba(255, 100, 100, ${Math.min(opacity + 0.15, 1)})`);
        root.style.setProperty('--sidenote-orphaned-border', `rgba(255, 100, 100, ${Math.min(opacity + 0.35, 1)})`);
        this.refreshEditorDecorations();
    }

    hexToRgb(hex: string): { r: number; g: number; b: number } {
        const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
        return result ? { r: parseInt(result[1], 16), g: parseInt(result[2], 16), b: parseInt(result[3], 16) } : { r: 255, g: 200, b: 0 };
    }

    async saveToolData() {
        return this.enqueueWrite(() => this.writePluginData());
    }

    private async writePluginData() {
        this.isSaving = true;
        try {
            const dataToSave = { ...this.toolSettings, imageHashes: this.imageHashes };
            await super.saveData(dataToSave);
            await this.writeAllCommentFiles();
        } finally {
            this.isSaving = false;
        }
        this.refreshEditorDecorations();
        this.scheduleRenderedTableHighlights();
    }

    /**
     * The scroll container of the editor showing a note. Duplicate tabs exist in
     * real vaults, so a visible editor always wins over a hidden one.
     */
    public editorScrollerForFile(filePath: string): ScrollScroller | null {
        let fallback: EditorView | null = null;
        for (const view of this.editorViews) {
            if (this.getFilePathForEditorView(view) !== filePath) continue;
            if (view.dom.isConnected && view.dom.clientWidth > 0) return view.scrollDOM;
            fallback ??= view;
        }
        if (fallback) return fallback.scrollDOM;
        const leaf = this.app.workspace.getLeavesOfType('markdown')
            .find(item => item.view instanceof MarkdownView && item.view.file?.path === filePath);
        const cm = leaf?.view instanceof MarkdownView ? (leaf.view.editor as EditorWithCodeMirror).cm : undefined;
        return cm?.scrollDOM ?? null;
    }

    /** Remember the last readable position of a note while its editor scrolls. */
    public rememberEditorScroll(filePath: string, top: number): void {
        if (!filePath || !Number.isFinite(top) || top <= 0) return;
        this.lastEditorScroll.set(filePath, top);
    }

    /** Remember where the reader was before a modal opens over the note. */
    public captureEditorScroll(filePath: string): number | null {
        if (!filePath) return null;
        const current = captureScrollTop(this.editorScrollerForFile(filePath));
        if (current !== null) {
            this.lastEditorScroll.set(filePath, current);
            return current;
        }
        return this.lastEditorScroll.get(filePath) ?? null;
    }

    /** Return the reader to that position when something collapsed the view to the top. */
    public restoreEditorScroll(filePath: string, top: number | null): boolean {
        if (!filePath) return false;
        return restoreScrollTop(this.editorScrollerForFile(filePath), top);
    }

    refreshEditorDecorations() {
        this.refreshMarkdownTextMarks?.();
        this.editorViews.forEach((view) => {
            try {
                view.dispatch({ effects: [forceUpdateEffect.of(null)] });
                this.applyRenderedTableHighlights(view);
            } catch {
                this.editorViews.delete(view);
            }
        });

        this.app.workspace.iterateAllLeaves((leaf) => {
            if (leaf.view instanceof MarkdownView) {
                const editor = leaf.view.editor;
                const cm = (editor as EditorWithCodeMirror).cm;
                if (cm) {
                    cm.dispatch({ effects: [forceUpdateEffect.of(null)] });
                    this.applyRenderedTableHighlights(cm);
                }
            }
        });
        this.refreshReadingViewHighlights();
        this.scheduleRenderedTableHighlights();
    }

    public openSelectionToolbar(editor: Editor) {
        const cm = (editor as EditorWithCodeMirror).cm;
        if (!cm || cm.state.selection.main.empty) {
            new Notice('请先在编辑模式选中文字。');
            return;
        }
        cm.dom.dispatchEvent(new Event('sidenote-show-selection-toolbar'));
    }

    private createSelectionToolbarPlugin() {
        // eslint-disable-next-line @typescript-eslint/no-this-alias -- Nested CodeMirror classes need the owning plugin instance.
        const plugin = this;
        let activeToolbarController: { view: EditorView, hideToolbar: () => void } | null = null;
        const fontColorKey = 'taube-markdown-tool:last-toolbar-font-color';
        let lastFontColor = DEFAULT_FONT_COLOR;
        try {
            const saved: unknown = plugin.app.loadLocalStorage(fontColorKey);
            if (typeof saved === 'string' && /^#[0-9a-f]{6}$/i.test(saved)) lastFontColor = saved.toLowerCase();
        } catch {
            // The toolbar can still remember the color for this session.
        }

        return ViewPlugin.fromClass(class {
            toolbar: HTMLElement | null = null;
            view: EditorView;
            hideToolbarEvent: () => void;
            showToolbarEvent: () => void;
            updateTimer: number | null = null;
            explicitToolbar = false;
            fontPaletteEvents: AbortController | null = null;
            positionFontPalette: (() => void) | null = null;
            
            constructor(view: EditorView) {
                this.view = view;
                this.hideToolbarEvent = () => this.hideToolbar();
                document.addEventListener('sidenote-hide-selection-toolbar', this.hideToolbarEvent);
                this.showToolbarEvent = () => {
                    const selection = this.view.state.selection.main;
                    if (!selection.empty) { this.explicitToolbar = true; this.showToolbar(selection); }
                };
                this.view.dom.addEventListener('sidenote-show-selection-toolbar', this.showToolbarEvent);
            }

            update(update: ViewUpdate) {
                if (update.selectionSet || update.viewportChanged) {
                    if (update.selectionSet) this.explicitToolbar = false;
                    if (this.updateTimer !== null) window.clearTimeout(this.updateTimer);
                    this.updateTimer = window.setTimeout(() => { this.updateTimer = null; this.checkSelection(); }, 10);
                }
            }

            checkSelection() {
                if (!plugin.toolSettings.enableSelectionToolbar && !this.explicitToolbar) {
                    this.hideToolbar();
                    return;
                }
                
                // Avoid showing toolbar if a modal is open to prevent overlapping
                if (document.querySelector('.sidenote-edit-modal, .sidenote-modal-floating, .sidenote-quick-toolbar')) {
                    this.hideToolbar();
                    return;
                }

                const focusedEditors = Array.from(document.querySelectorAll('.cm-editor.cm-focused'));
                const focusedEditor = focusedEditors[focusedEditors.length - 1];
                if (focusedEditor && focusedEditor !== this.view.dom) {
                    this.hideToolbar();
                    return;
                }
                
                const selection = this.view.state.selection.main;
                if (!selection.empty && selection.to - selection.from > 0) {
                    const text = this.view.state.sliceDoc(selection.from, selection.to);
                    if (text.trim().length > 0) {
                        this.showToolbar(selection);
                        return;
                    }
                }
                this.hideToolbar();
            }

            showToolbar(selection: SelectionRange) {
                if (this.toolbar && !this.toolbar.isConnected) {
                    this.toolbar = null;
                }
                if (activeToolbarController && activeToolbarController.view !== this.view) {
                    activeToolbarController.hideToolbar();
                }
                document.querySelectorAll('.sidenote-selection-toolbar').forEach((toolbar) => {
                    if (toolbar !== this.toolbar) toolbar.remove();
                });

                if (!this.toolbar) {
                    this.toolbar = createDiv();
                    this.toolbar.className = "sidenote-selection-toolbar";
                    this.toolbar.setAttribute('role', 'toolbar');
                    this.toolbar.setAttribute('aria-label', '文字工具栏');
                    document.body.appendChild(this.toolbar);
                    this.buildToolbarUI();
                    
                    this.toolbar.addEventListener('mousedown', (e) => {
                        e.preventDefault();
                    });
                    this.toolbar.addEventListener('keydown', (event) => {
                        if (event.key === 'Escape') { this.hideToolbar(); this.view.focus(); }
                    });
                }
                
                activeToolbarController = { view: this.view, hideToolbar: () => this.hideToolbar() };
                const selectedText = this.view.state.sliceDoc(selection.from, selection.to);
                const startLine = this.view.state.doc.lineAt(selection.from);
                const endLine = this.view.state.doc.lineAt(selection.to);
                const filePath = plugin.getFilePathForEditorView(this.view);
                const existingComment = filePath ? plugin.findCommentForRange(
                    filePath,
                    selectedText,
                    selection.from,
                    selection.to,
                    startLine.number - 1,
                    selection.from - startLine.from,
                    endLine.number - 1,
                    selection.to - endLine.from
                ) : undefined;
                const existingIndicator = this.toolbar.querySelector<HTMLElement>('.sidenote-existing-indicator');
                if (existingIndicator) existingIndicator.toggleAttribute('hidden', !existingComment);
                this.toolbar.classList.toggle('sidenote-toolbar-existing', Boolean(existingComment));
                const commentButton = this.toolbar.querySelector<HTMLButtonElement>('[data-sidenote-action="comment"]');
                if (commentButton) {
                    commentButton.title = existingComment ? '编辑批注' : '添加批注';
                    commentButton.setAttribute('aria-label', commentButton.title);
                }

                const context = filePath && plugin.getTableCellContextForEditorView(this.view, filePath);
                const offset = context ? context.sourceDoc.line(context.sourceLine + 1).from + context.cell.contentStart : 0;
                const styles = plugin.formats?.items.filter(f => f.filePath === filePath && f.from <= selection.from + offset && f.to >= selection.to + offset) ?? [];

                this.toolbar.querySelectorAll<HTMLButtonElement>('.sidenote-toolbar-btn[data-mark-type]:not([data-sidenote-action="comment"])')
                    .forEach((button) => {
                        const active = styles.some(f => f.style === button.dataset.markType);
                        button.classList.toggle('active', active);
                        button.setAttribute('aria-pressed', active ? 'true' : 'false');
                    });

                const activeColor = styles.find(f => f.style === 'highlight')?.color
                    || plugin.toolSettings.highlightColor || DEFAULT_SETTINGS.highlightColor;
                const toolbarColorPicker = this.toolbar.querySelector<HTMLInputElement>('.sidenote-toolbar-color-picker');
                if (toolbarColorPicker && /^#[0-9a-f]{6}$/i.test(activeColor)) toolbarColorPicker.value = activeColor;
                const colorCircles = Array.from(this.toolbar.querySelectorAll<HTMLElement>('.sidenote-color-circle'));
                colorCircles.forEach(circle => {
                    circle.classList.remove('active');
                    circle.setAttribute('aria-pressed', 'false');
                });
                const matchingPreset = colorCircles.find(circle =>
                    !circle.classList.contains('custom-color') &&
                    circle.style.getPropertyValue('--circle-color').toLowerCase() === activeColor.toLowerCase()
                );
                const customCircle = this.toolbar.querySelector<HTMLElement>('.sidenote-color-circle.custom-color');
                customCircle?.style.setProperty('--sidenote-custom-color', activeColor);
                const activeColorCircle = matchingPreset || customCircle;
                activeColorCircle?.classList.add('active');
                activeColorCircle?.setAttribute('aria-pressed', 'true');
                
                const coords = this.view.coordsAtPos(selection.to);
                const fromCoords = this.view.coordsAtPos(selection.from);
                if (coords && fromCoords) {
                    const toolbarWidth = this.toolbar.offsetWidth || 320;
                    const toolbarHeight = this.toolbar.offsetHeight || 50;

                    let leftCenter = (coords.left + fromCoords.left) / 2;
                    let topEdge = Math.min(coords.top, fromCoords.top);
                    const bottomEdge = Math.max(coords.bottom, fromCoords.bottom);
                    
                    const editorRect = this.view.dom.getBoundingClientRect();
                    
                    const padding = 10;
                    if (leftCenter - toolbarWidth / 2 < editorRect.left + padding) {
                        leftCenter = editorRect.left + toolbarWidth / 2 + padding;
                    } else if (leftCenter + toolbarWidth / 2 > editorRect.right - padding) {
                        leftCenter = editorRect.right - toolbarWidth / 2 - padding;
                    }
                    
                    if (topEdge - toolbarHeight < editorRect.top + padding) {
                        this.toolbar.classList.add('sidenote-toolbar-bottom');
                        topEdge = bottomEdge;
                    } else {
                        this.toolbar.classList.remove('sidenote-toolbar-bottom');
                    }
                    
                    this.toolbar.style.left = `${leftCenter}px`;
                    this.toolbar.style.top = `${topEdge}px`;
                    this.positionFontPalette?.();
                }
            }

            hideToolbar() {
                this.explicitToolbar = false;
                this.fontPaletteEvents?.abort();
                this.fontPaletteEvents = null;
                this.positionFontPalette = null;
                if (this.toolbar) {
                    this.toolbar.remove();
                    this.toolbar = null;
                }
                if (activeToolbarController?.view === this.view) {
                    activeToolbarController = null;
                }
            }

            destroy() {
                document.removeEventListener('sidenote-hide-selection-toolbar', this.hideToolbarEvent);
                this.view.dom.removeEventListener('sidenote-show-selection-toolbar', this.showToolbarEvent);
                if (this.updateTimer !== null) window.clearTimeout(this.updateTimer);
                this.hideToolbar();
            }

            buildToolbarUI() {
                if (!this.toolbar) return;

                const applyFontColor = async (color: string) => {
                    if (color !== lastFontColor) {
                        lastFontColor = color;
                        try { plugin.app.saveLocalStorage(fontColorKey, color); } catch {
                            // Keep the current color even when local storage is unavailable.
                        }
                    }
                    await plugin.handleAddCommentFromEditorView(this.view, 'text-color', color, true);
                };
                
                const createBtn = (iconName: string, tooltip: string, markType: CommentMarkType, skipModal: boolean = false) => {
                    const btn = createEl('button');
                    btn.type = 'button';
                    btn.className = 'sidenote-toolbar-btn';
                    btn.title = tooltip;
                    btn.setAttribute('aria-label', tooltip);
                    btn.setAttribute('data-mark-type', markType);
                    btn.setAttribute('aria-pressed', 'false');
                    setIcon(btn, iconName);
                    btn.onclick = async () => {
                        if (markType === 'text-color') return applyFontColor(DEFAULT_FONT_COLOR);
                        const color = this.toolbar?.querySelector<HTMLInputElement>('.sidenote-toolbar-color-picker')?.value || plugin.toolSettings.highlightColor || DEFAULT_SETTINGS.highlightColor;
                        await plugin.handleAddCommentFromEditorView(this.view, markType, color, skipModal);
                    };
                    return btn;
                };

                const boldBtn = createBtn('bold', '加粗', 'bold', true);
                const highlighterBtn = createBtn('highlighter', '高亮', 'highlight', true);
                const underlineBtn = createBtn('underline', '下划线', 'underline', true);
                const strikethroughBtn = createBtn('strikethrough', '删除线', 'strikethrough', true);
                const commentBtn = createBtn('message-square-plus', '添加批注', 'highlight', false);
                commentBtn.setAttribute('data-sidenote-action', 'comment');

                const redBtn = createBtn('baseline', '文字标红', 'text-color', true);
                redBtn.setAttribute('data-sidenote-action', 'red');
                const clearBtn = createBtn('eraser', '清除常规格式（保留批注）', 'none', true);

                this.toolbar.appendChild(redBtn);
                const { positionPalette } = addFontColorPicker(this.toolbar, lastFontColor, applyFontColor, { compact: true });
                this.positionFontPalette = positionPalette;
                this.fontPaletteEvents?.abort();
                this.fontPaletteEvents = new AbortController();
                const { signal } = this.fontPaletteEvents;
                window.addEventListener('resize', positionPalette, { signal });
                window.visualViewport?.addEventListener('resize', positionPalette, { signal });
                window.visualViewport?.addEventListener('scroll', positionPalette, { signal });
                this.toolbar.appendChild(boldBtn);
                this.toolbar.appendChild(highlighterBtn);
                this.toolbar.appendChild(underlineBtn);
                this.toolbar.appendChild(strikethroughBtn);
                this.toolbar.appendChild(clearBtn);

                const existingIndicator = createSpan();
                existingIndicator.className = 'sidenote-existing-indicator';
                existingIndicator.textContent = '已批注';
                existingIndicator.hidden = true;
                this.toolbar.appendChild(existingIndicator);

                const divider = createDiv();
                divider.className = 'sidenote-toolbar-divider';
                this.toolbar.appendChild(divider);

                const colorPicker = createEl('input');
                colorPicker.type = 'color';
                colorPicker.className = 'sidenote-toolbar-color-picker';
                colorPicker.value = plugin.toolSettings.highlightColor || DEFAULT_SETTINGS.highlightColor;

                let activeCircle: HTMLElement | null = null;
                const updateActiveCircle = (circle: HTMLElement | null) => {
                    if (activeCircle) {
                        activeCircle.classList.remove('active');
                        activeCircle.setAttribute('aria-pressed', 'false');
                    }
                    if (circle) {
                        circle.classList.add('active');
                        circle.setAttribute('aria-pressed', 'true');
                    }
                    activeCircle = circle;
                };

                ANNOTATION_COLOR_PRESETS.forEach(color => {
                    const circle = createEl('button');
                    circle.type = 'button';
                    circle.className = 'sidenote-color-circle';
                    circle.style.setProperty('--circle-color', color.value);
                    circle.title = color.name;
                    circle.setAttribute('aria-label', circle.title);
                    circle.setAttribute('aria-pressed', 'false');
                    if (colorPicker.value.toLowerCase() === color.value.toLowerCase()) {
                        updateActiveCircle(circle);
                    }
                    circle.onclick = async () => {
                        colorPicker.value = color.value;
                        updateActiveCircle(circle);
                        await plugin.handleAddCommentFromEditorView(this.view, 'highlight', color.value, true);
                    };
                    this.toolbar?.appendChild(circle);
                });

                const customColorWrapper = createEl('label');
                customColorWrapper.className = 'sidenote-color-circle custom-color';
                customColorWrapper.title = '自定义颜色';
                customColorWrapper.setAttribute('aria-label', '自定义颜色');
                customColorWrapper.setAttribute('role', 'button');
                customColorWrapper.setAttribute('aria-pressed', 'false');
                customColorWrapper.tabIndex = 0;
                customColorWrapper.style.setProperty('--sidenote-custom-color', colorPicker.value);
                
                const updateCustomColor = () => {
                    customColorWrapper.style.setProperty('--sidenote-custom-color', colorPicker.value);
                    const matchedPreset = Array.from(this.toolbar?.querySelectorAll('.sidenote-color-circle:not(.custom-color)') || []).find(c => {
                        return (c as HTMLElement).style.getPropertyValue('--circle-color').toLowerCase() === colorPicker.value.toLowerCase();
                    });
                    if (matchedPreset) {
                        updateActiveCircle(matchedPreset as HTMLElement);
                    } else {
                        updateActiveCircle(customColorWrapper);
                    }
                };
                colorPicker.setAttribute('aria-label', '选择自定义颜色');
                colorPicker.oninput = updateCustomColor;
                colorPicker.onchange = async () => {
                    updateCustomColor();
                    await plugin.handleAddCommentFromEditorView(this.view, 'highlight', colorPicker.value, true);
                };
                customColorWrapper.onkeydown = (event: KeyboardEvent) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    colorPicker.click();
                };

                customColorWrapper.appendChild(colorPicker);
                this.toolbar.appendChild(customColorWrapper);
                this.toolbar.appendChild(divider.cloneNode());
                this.toolbar.appendChild(commentBtn);
                if (!activeCircle) updateActiveCircle(customColorWrapper);
            }
        });
    }

    private createHighlightPlugin() {
        // eslint-disable-next-line @typescript-eslint/no-this-alias -- Nested CodeMirror classes need the owning plugin instance.
        const plugin = this;
        const commentTooltip = hoverTooltip((view, pos, side) => {
            const filePath = plugin.getFilePathForEditorView(view);
            if (!filePath) return null;

            const comments = plugin.commentManager.getCommentsForFile(filePath);
            const { doc } = view.state;
            const hoveredComment = comments.find(comment => {
                if (comment.isOrphaned) return false;
                try {
                    const startLineObj = doc.line(comment.startLine + 1);
                    const from = startLineObj.from + comment.startChar;
                    let to = from;
                    if (comment.isOrphaned) {
                        to = Math.min(from + 1, startLineObj.to);
                    } else {
                        const endLineObj = doc.line(comment.endLine + 1);
                        to = endLineObj.from + comment.endChar;
                    }
                    return pos >= from && pos <= to;
                } catch { return false; }
            });

            if (!hoveredComment) return null;
            // 没有批注内容时不显示 tooltip
            if (!hoveredComment.comment || !hoveredComment.comment.trim()) return null;

            return {
                pos, above: true, arrow: false, offset: { x: 0, y: 10 },
                create(view) {
                    const dom = createDiv();
                    dom.className = "sidenote-tooltip";
                    dom.classList.add("is-loading");

                    // 左侧颜色 accent bar
                    const accentBar = dom.createDiv("sidenote-tooltip-accent");
                    accentBar.style.background = hoveredComment.color || DEFAULT_SETTINGS.highlightColor;

                    // 右侧主体区
                    const body = dom.createDiv("sidenote-tooltip-body");

                    // 正文内容区
                    const content = body.createDiv("sidenote-tooltip-content markdown-rendered");

                    // 底部 meta：日期
                    const metaRow = body.createDiv("sidenote-tooltip-meta");
                    const dateSpan = metaRow.createSpan("sidenote-tooltip-date");
                    const d = new Date(hoveredComment.timestamp);
                    dateSpan.textContent = `${d.getMonth() + 1}/${d.getDate()} ${d.getHours().toString().padStart(2,"0")}:${d.getMinutes().toString().padStart(2,"0")}`;

                    void (async () => {
                        await plugin.renderCommentContent(hoveredComment.comment || "", content, hoveredComment.filePath);
                        dom.classList.remove("is-loading");
                    })();
                    let tooltipHost: HTMLElement | null = null;
                    return {
                        dom,
                        mount() {
                            tooltipHost = dom.closest<HTMLElement>('.cm-tooltip');
                            tooltipHost?.classList.add('sidenote-tooltip-host');
                        },
                        destroy() {
                            tooltipHost?.classList.remove('sidenote-tooltip-host');
                            tooltipHost = null;
                        }
                    };
                }
            };
        });

        const highlightPlugin = ViewPlugin.fromClass(class {
            decorations: DecorationSet;
            view: EditorView;
            private tableHighlightFrame = 0;
            constructor(view: EditorView) {
                this.view = view;
                plugin.editorViews.add(view);
                this.decorations = this.buildDecorations(view);
                this.scheduleTableHighlights();
                this.view.dom.addEventListener('click', this.handleClick);
                this.view.scrollDOM.addEventListener('scroll', this.handleScroll, { passive: true });
            }
            destroy() { 
                if (this.tableHighlightFrame) window.cancelAnimationFrame(this.tableHighlightFrame);
                plugin.editorViews.delete(this.view);
                this.view.dom.removeEventListener('click', this.handleClick);
                this.view.scrollDOM.removeEventListener('scroll', this.handleScroll);
            }
            private readonly handleScroll = () => {
                const filePath = plugin.getFilePathForEditorView(this.view);
                if (filePath) plugin.rememberEditorScroll(filePath, this.view.scrollDOM.scrollTop);
            };
            private scheduleTableHighlights() {
                if (this.tableHighlightFrame) return;
                this.tableHighlightFrame = window.requestAnimationFrame(() => {
                    this.tableHighlightFrame = 0;
                    plugin.applyRenderedTableHighlights(this.view);
                });
            }
            private readonly handleClick = (event: MouseEvent) => {
                const target = event.target as HTMLElement;
                const highlight = plugin.getAnyCommentHighlight(target);
                if (!highlight || !this.view.state.selection.main.empty || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                const comment = plugin.getCommentForReadingHighlight(highlight);
                if (comment) void plugin.showCommentTools(event, highlight, comment);
            };
            update(update: ViewUpdate) {
                const move = update.transactions.flatMap(tr => tr.effects).find(effect => effect.is(blockMoveEffect));
                const movedByDrag = Boolean(move);
                if (update.docChanged && !this.view.dom.closest('.cm-table-widget')) {
                    const path = plugin.getFilePathForEditorView(this.view);
                    if (path) plugin.formats?.map(path, update, move ? (a,b) => mapPlanRange(move.value, a, b) : undefined);
                }
                if (update.docChanged && !movedByDrag) plugin.mapCommentPositionsFromView(update);
                const refresh = update.docChanged || update.transactions.some(tr => tr.effects.some(e => e.is(forceUpdateEffect)));
                if (refresh) {
                    this.decorations = this.buildDecorations(update.view);
                }
                if (refresh || update.viewportChanged) this.scheduleTableHighlights();
            }
            buildDecorations(view: EditorView): DecorationSet {
                const builder = new RangeSetBuilder<Decoration>();

                
                const filePath = plugin.getFilePathForEditorView(view);
                if (!filePath) return builder.finish();

                const comments = plugin.visibleMarks(filePath);
                if (!comments.length) return builder.finish();
                const doc = view.state.doc;
                const decorationsArray: Array<{from: number, to: number, decoration: Decoration}> = [];
                const tableCellContext = plugin.getTableCellContextForEditorView(view, filePath);

                if (tableCellContext) {
                    const cellText = doc.toString();
                    comments.forEach(comment => {
                        if (comment.isOrphaned || comment.startLine !== tableCellContext.sourceLine) return;
                        if (comment.startChar < tableCellContext.cell.contentStart || comment.startChar > tableCellContext.cell.contentEnd) return;

                        const expectedFrom = Math.max(0, comment.startChar - tableCellContext.cell.contentStart);
                        const matches: number[] = [];
                        let search = 0;
                        while (comment.selectedText) {
                            const found = cellText.indexOf(comment.selectedText, search);
                            if (found === -1) break;
                            matches.push(found);
                            search = found + 1;
                        }

                        if (matches.length === 0) return;
                        const from = matches.sort((a, b) => Math.abs(a - expectedFrom) - Math.abs(b - expectedFrom))[0];
                        const to = from + comment.selectedText.length;

                        if (from >= 0 && to <= doc.length && from < to && doc.sliceString(from, to) === comment.selectedText) {
                            const presentation = plugin.getCommentHighlightPresentation(comment);
                            const attributes = plugin.markAttributes(comment);
                            if (presentation.style) attributes.style = presentation.style;
                            decorationsArray.push({
                                from,
                                to,
                                decoration: Decoration.mark({
                                    class: presentation.className,
                                    attributes
                                })
                            });
                        }
                    });

                    decorationsArray.sort((a, b) => a.from - b.from);
                    decorationsArray.forEach(({ from, to, decoration }) => builder.add(from, to, decoration));
                    return builder.finish();
                }

                comments.forEach(comment => {
                    try {
                        if (comment.isOrphaned) return;
                        const startLineObj = doc.line(comment.startLine + 1);
                        const from = startLineObj.from + comment.startChar;
                        const endLineObj = doc.line(comment.endLine + 1);
                        const to = endLineObj.from + comment.endChar;
                        if (from > startLineObj.to || to > endLineObj.to || doc.sliceString(from, to) !== comment.selectedText) return;
                        if (from >= 0 && to <= doc.length && from < to) {
                            const attributes = plugin.markAttributes(comment);
                            const presentation = markPresentation(comment, plugin.toolSettings.highlightOpacity);
                            attributes.style = presentation.style;
                            decorationsArray.push({
                                from, to,
                                decoration: Decoration.mark({
                                    class: presentation.className,
                                    attributes: attributes
                                })
                            });
                        }
                    } catch {
                        return;
                    }
                });
                decorationsArray.sort((a, b) => a.from - b.from);
                decorationsArray.forEach(({ from, to, decoration }) => builder.add(from, to, decoration));
                return builder.finish();
            }
        }, { decorations: (value) => value.decorations });

        return [highlightPlugin, commentTooltip];
    }
}
