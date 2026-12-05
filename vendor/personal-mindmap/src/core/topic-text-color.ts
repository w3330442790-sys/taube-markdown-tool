import { INLINE_COLORS, type InlineFormat } from './inline-format';

export interface TopicTextColor {
  from: number;
  to: number;
  color: string;
}

export type TopicColorFormat = keyof typeof INLINE_COLORS | 'clear-color';

export function isTopicColorFormat(format: InlineFormat): format is TopicColorFormat {
  return format === 'clear-color' || Object.prototype.hasOwnProperty.call(INLINE_COLORS, format);
}

export function paintTopicText(
  colors: readonly TopicTextColor[] | undefined, from: number, to: number, format: TopicColorFormat,
): TopicTextColor[] {
  return setTopicTextColor(colors,from,to,format==="clear-color"?undefined:INLINE_COLORS[format]);
}

export function setTopicTextColor(colors: readonly TopicTextColor[] | undefined, from: number, to: number, color?: string): TopicTextColor[] {
  const next = (colors ?? []).flatMap(mark => {
    if (mark.to <= from || mark.from >= to) return [mark];
    const parts: TopicTextColor[] = [];
    if (mark.from < from) parts.push({ ...mark, to: from });
    if (mark.to > to) parts.push({ ...mark, from: to });
    return parts;
  });
  if (color) next.push({ from, to, color:color.toLowerCase() });
  return next.sort((a, b) => a.from - b.from).reduce<TopicTextColor[]>((merged, mark) => {
    const last = merged.at(-1);
    if (last?.to === mark.from && last.color === mark.color) {
      merged[merged.length - 1] = { ...last, to: mark.to };
    } else merged.push(mark);
    return merged;
  }, []);
}

/** Preserve color on unchanged text and inherit it for edits inside a colored range. */
export function rebaseTopicColors(
  before: string, after: string, colors: TopicTextColor[] | undefined,
): TopicTextColor[] | undefined {
  if (!colors?.length || before === after) return colors;
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let oldEnd = before.length, newEnd = after.length;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const delta = newEnd - oldEnd;
  const next = colors.flatMap(mark => {
    if (mark.to <= start) return [mark];
    if (mark.from >= oldEnd) return [{ ...mark, from: mark.from + delta, to: mark.to + delta }];
    if (mark.from <= start && mark.to >= oldEnd) return [{ ...mark, to: mark.to + delta }];
    if (mark.from < start) return [{ ...mark, to: start }];
    if (mark.to > oldEnd) return [{ ...mark, from: newEnd, to: mark.to + delta }];
    return [];
  }).filter(mark => mark.from < mark.to);
  return next.length ? next : undefined;
}

export function selectedTopicColor(
  colors: readonly TopicTextColor[] | undefined, from: number, to: number, base?: string,
): string | undefined | null {
  const used = new Set<string | undefined>();
  let covered = from;
  for (const range of colors ?? []) {
    if (!range || typeof range.color!=="string" || range.to <= from || range.from >= to) continue;
    if (range.from > covered) used.add(base?.toLowerCase());
    used.add(range.color.toLowerCase());
    covered = Math.max(covered, range.to);
  }
  if (covered < to) used.add(base?.toLowerCase());
  return used.size > 1 ? null : used.values().next().value;
}
