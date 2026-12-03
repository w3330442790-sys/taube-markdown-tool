const THEME_COLORS = [
    '#ffffff', '#000000', '#e7e6e6', '#44546a', '#4472c4',
    '#ed7d31', '#ffc000', '#70ad47', '#2ca9a1', '#c00034',
];
const STANDARD_COLORS = [
    '#c00000', '#ff0000', '#ffc000', '#ffff00', '#92d050',
    '#00b050', '#00b0f0', '#0070c0', '#002060', '#7030a0',
];

function mixColor(color: string, toward: number, amount: number): string {
    return '#' + [1, 3, 5].map(start => {
        const base = Number.parseInt(color.slice(start, start + 2), 16);
        return Math.round(base + (toward - base) * amount).toString(16).padStart(2, '0');
    }).join('');
}

const THEME_ROWS = [THEME_COLORS, ...[.8, .6, .4, -.25, -.5].map((shade, row) =>
    THEME_COLORS.map((color, col) => {
        if (col === 0) return mixColor(color, 0, [.05, .13, .23, .36, .5][row]);
        if (col === 1) return mixColor(color, 255, [.85, .65, .45, .25, .1][row]);
        return mixColor(color, shade < 0 ? 0 : 255, Math.abs(shade));
    })
)];

export function addFontColorPicker(
    parent: HTMLElement,
    initialColor: string,
    onPick: (color: string) => void | Promise<void>,
    options: { compact?: boolean } = {},
) {
    const picker = parent.createEl('details', { cls: `sidenote-font-picker${options.compact ? ' sidenote-font-picker-compact' : ''}` });
    const toggle = picker.createEl('summary', {
        attr: { 'aria-label': '文字颜色色板', title: options.compact ? '文字颜色' : '文字颜色色板' },
    });
    if (!options.compact) toggle.createSpan({ text: '文字颜色' });
    toggle.createSpan({ cls: 'sidenote-font-caret', text: '▾' });
    const palette = picker.createDiv('sidenote-font-palette');
    const swatches: HTMLButtonElement[] = [];
    const setColor = (color: string) => {
        if (!/^#[0-9a-f]{6}$/i.test(color)) return;
        const key = color.toLowerCase();
        toggle.style.setProperty('--sidenote-font-sample', key);
        custom.value = key;
        for (const swatch of swatches) swatch.setAttribute('aria-pressed', String(swatch.dataset.color === key));
    };
    const pick = async (color: string) => {
        setColor(color);
        picker.open = false;
        await onPick(color);
    };
    const addGroup = (label: string, colors: string[]) => {
        palette.createDiv({ cls: 'sidenote-font-palette-title', text: label });
        const grid = palette.createDiv({ cls: 'sidenote-font-swatch-grid', attr: { role: 'group', 'aria-label': label } });
        for (const color of colors) {
            const name = '文字颜色 ' + color;
            const swatch = grid.createEl('button', { cls: 'sidenote-font-swatch', attr: { type: 'button', title: name, 'aria-label': name } });
            swatch.dataset.color = color;
            swatch.style.setProperty('--sidenote-font-swatch', color);
            swatch.onclick = () => { void pick(color); };
            swatches.push(swatch);
        }
    };
    addGroup('主题颜色', THEME_ROWS.flat());
    addGroup('标准色', STANDARD_COLORS);
    const label = palette.createEl('label', { cls: 'sidenote-font-custom', text: '其他文字颜色' });
    const custom = label.createEl('input', { attr: { type: 'color', 'aria-label': '选择自定义文字颜色' } });
    custom.onchange = () => { void pick(custom.value); };
    setColor(initialColor);
    return { picker, setColor };
}
