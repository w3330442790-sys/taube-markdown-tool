import type { Comment } from './commentManager';

export const ANNOTATION_COLOR_PRESETS = [
    { name: '红色', value: '#dc2626' },
    { name: '紫色', value: '#8b5cf6' },
    { name: '粉色', value: '#ec4899' },
    { name: '蓝色', value: '#3b82f6' },
    { name: '绿色', value: '#10b981' },
    { name: '黄色', value: '#f59e0b' },
] as const;

export const DEFAULT_ANNOTATION_COLOR = '#ffc800';
export const DEFAULT_FONT_COLOR = '#dc2626';

/** Names of the light study marks written by 2.5.23, kept readable in the sidebar filter. */
const LEGACY_LIGHT_LABELS: Record<string, string> = {
    '#c0504d': '浅红（既有标记）',
    '#b45f06': '浅橙（既有标记）',
    '#bf9000': '浅黄（既有标记）',
    '#548235': '浅绿（既有标记）',
    '#4f81bd': '浅蓝（既有标记）',
    '#8064a2': '浅紫（既有标记）',
};

export function annotationColorLabel(color: string): string {
    const key = (color || '').toLowerCase();
    return LEGACY_LIGHT_LABELS[key]
        || ANNOTATION_COLOR_PRESETS.find(preset => preset.value === key)?.name
        || (key === DEFAULT_ANNOTATION_COLOR ? '默认黄色' : color);
}

/** Shared by source, reading view and rendered tables. Colors are never raw CSS. */
export function markPresentation(comment: Comment, opacity: number): { className: string; style: string } {
    const fallback = comment.markType === 'text-color' ? '#dc2626' : '#ffc800';
    const color = /^#[0-9a-f]{6}$/i.test(comment.color || '') ? comment.color! : fallback;
    const r = parseInt(color.slice(1, 3), 16), g = parseInt(color.slice(3, 5), 16), b = parseInt(color.slice(5, 7), 16);
    const alpha = Number.isFinite(opacity) ? Math.max(0, Math.min(1, opacity)) : .2;
    return {
        className: `sidenote-highlight${comment.isOrphaned ? ' orphaned' : ''} sidenote-mark-${comment.markType || 'highlight'}`,
        style: (comment.timestamp < 0 && comment.markType === 'text-color' ? `--regular-text-color: ${color}; ` : '') +
            `--sidenote-text-color: ${color}; --sidenote-highlight-color: rgba(${r}, ${g}, ${b}, ${alpha}); ` +
            `--sidenote-highlight-hover: rgba(${r}, ${g}, ${b}, ${Math.min(alpha + .15, 1)}); ` +
            `--sidenote-highlight-border: rgba(${r}, ${g}, ${b}, ${Math.min(alpha + .4, 1)});`
    };
}
