import type { Comment } from './commentManager';

export const ANNOTATION_COLOR_PRESETS = [
    { name: '浅红', value: '#c0504d', swatch: '#f2dcdb' },
    { name: '浅橙', value: '#b45f06', swatch: '#fce4d6' },
    { name: '浅黄', value: '#bf9000', swatch: '#fff2cc' },
    { name: '浅绿', value: '#548235', swatch: '#e2efda' },
    { name: '浅蓝', value: '#4f81bd', swatch: '#dce6f1' },
    { name: '浅紫', value: '#8064a2', swatch: '#e4dfec' },
] as const;

export const DEFAULT_ANNOTATION_COLOR = '#bf9000';

/** Shared by source, reading view and rendered tables. Colors are never raw CSS. */
export function markPresentation(comment: Comment, opacity: number): { className: string; style: string } {
    const fallback = comment.markType === 'text-color' ? '#dc2626' : '#ffc800';
    const color = /^#[0-9a-f]{6}$/i.test(comment.color || '') ? comment.color! : fallback;
    const r = parseInt(color.slice(1, 3), 16), g = parseInt(color.slice(3, 5), 16), b = parseInt(color.slice(5, 7), 16);
    const alpha = Number.isFinite(opacity) ? Math.max(0, Math.min(1, opacity)) : .2;
    return {
        className: `sidenote-highlight${comment.isOrphaned ? ' orphaned' : ''} sidenote-mark-${comment.markType || 'highlight'}`,
        style: `--sidenote-text-color: ${color}; --sidenote-highlight-color: rgba(${r}, ${g}, ${b}, ${alpha}); ` +
            `--sidenote-highlight-hover: rgba(${r}, ${g}, ${b}, ${Math.min(alpha + .15, 1)}); ` +
            `--sidenote-highlight-border: rgba(${r}, ${g}, ${b}, ${Math.min(alpha + .4, 1)});`
    };
}
