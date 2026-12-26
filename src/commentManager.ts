import { generateHash } from "./hash";
import type { ChangeDesc } from '@codemirror/state';

/** Fingerprint of the verified source version; never use offsets across versions without evidence. */
export function sourceFingerprint(text:string):string {
    let a=2166136261,b=3335557771;
    for(let i=0;i<text.length;i++){const c=text.charCodeAt(i);a=Math.imul(a^c,16777619);b=Math.imul(b^c,2246822519);}
    return `${text.length}:${(a>>>0).toString(36)}:${(b>>>0).toString(36)}`;
}

/** Map only an intact quote from the actual transaction's old document. */
export function mapCommentChange(comment:Comment,before:string,after:string,changes:ChangeDesc, oldVersion=sourceFingerprint(before), newVersion=sourceFingerprint(after), doc?: { lineAt(pos:number): {number:number; from:number} }):boolean {
    const from=comment.absoluteFrom,to=comment.absoluteTo;
    if(comment.anchorSourceFingerprint&&comment.anchorSourceFingerprint!==oldVersion)return false;
    if(comment.isOrphaned||typeof from!=='number'||typeof to!=='number'||from<0||to>before.length||from>=to||before.slice(from,to)!==comment.selectedText)return false;
    let touched=false;
    changes.iterChangedRanges((a,b)=>{if(a<b&&a<to&&b>from||a===b&&a>from&&a<to)touched=true;});
    if(touched)return false;
    const start=changes.mapPos(from,1),end=changes.mapPos(to,-1);
    if(start>=end||after.slice(start,end)!==comment.selectedText)return false;
    const position=(offset:number)=>{
        if (doc) {
            const row = doc.lineAt(offset);
            return {line:row.number-1, ch:offset-row.from};
        }
        const lines=after.slice(0,offset).split('\n');
        return {line:lines.length-1,ch:lines[lines.length-1].length};
    };
    const a=position(start),b=position(end);
    Object.assign(comment,{absoluteFrom:start,absoluteTo:end,startLine:a.line,startChar:a.ch,endLine:b.line,endChar:b.ch,
        contextBefore:after.slice(Math.max(0,start-50),start),contextAfter:after.slice(end,end+50),anchorSourceFingerprint:newVersion,isOrphaned:false});
    return true;
}

export interface Comment {
    filePath: string;
    startLine: number;
    startChar: number;
    endLine: number;
    endChar: number;

    // 绝对偏移量：比行列更适合在文档变动后追踪位置
    absoluteFrom?: number;
    absoluteTo?: number;
    anchorSourceFingerprint?: string;

    selectedText: string;
    selectedTextHash: string;
    comment: string;
    timestamp: number;
    isOrphaned?: boolean;
    commentPath?: string; // Path to markdown-stored comment (optional)
    
    // --- 新增：结构与重复文本锚点 ---
    // occurrenceIndex 用于记录同一 selectedText 在原文中第几次出现
    // headingPath 用于优先在相同标题层级内恢复批注
    occurrenceIndex?: number;
    occurrenceCount?: number;
    headingPath?: string[];
    blockHash?: string;

    // --- 新增：上下文锚点 ---
    // 用于在行号失效或文本微调后重新定位
    contextBefore?: string; 
    contextAfter?: string;

    // --- 新增：批注形式 ---
    markType?: 'highlight' | 'underline' | 'strikethrough' | 'bold' | 'text-color' | 'none';
    
    // --- 新增：批注颜色 ---
    color?: string;
}

export interface OrphanRepairResult {
    repaired: number;
    remaining: number;
    byOffset: number;
    byUnique: number;
    byScope: number;
    byContext: number;
}

export class CommentManager {
    private comments: Comment[];
    private readonly MIN_TEXT_LENGTH = 3; 

    constructor(comments: Comment[]) {
        this.comments = comments;
    }

    getCommentsForFile(filePath: string): Comment[] {
        return this.comments.filter(comment => comment.filePath === filePath);
    }

    async addComment(newComment: Comment): Promise<void> {
        // Generate hash if not present
        if (!newComment.selectedTextHash) {
            newComment.selectedTextHash = await generateHash(newComment.selectedText);
        }
        this.comments.push(newComment);
    }

    editComment(timestamp: number, newCommentText: string, newColor?: string, newMarkType?: Comment['markType']): void {
        const commentToEdit = this.comments.find(comment => comment.timestamp === timestamp);
        if (commentToEdit) {
            commentToEdit.comment = newCommentText;
            if (newColor) commentToEdit.color = newColor;
            if (newMarkType) commentToEdit.markType = newMarkType;
        }
    }

    deleteComment(timestamp: number): void {
        const indexToDelete = this.comments.findIndex(comment => comment.timestamp === timestamp);
        if (indexToDelete > -1) {
            this.comments.splice(indexToDelete, 1);
        }
    }

    deleteOrphanedComments(): number {
        const initialLength = this.comments.length;
        for (let i = this.comments.length - 1; i >= 0; i--) {
            if (this.comments[i].isOrphaned) {
                this.comments.splice(i, 1);
            }
        }
        return initialLength - this.comments.length;
    }

    getOrphanedComments(): Comment[] {
        return this.comments.filter(comment => comment.isOrphaned);
    }

    getOrphanedCommentCount(): number {
        return this.comments.filter(comment => comment.isOrphaned).length;
    }

    renameFile(oldPath: string, newPath: string): void {
        this.comments.forEach(comment => {
            if (comment.filePath === oldPath) {
                comment.filePath = newPath;
            } else if (oldPath && comment.filePath.startsWith(oldPath + '/')) {
                comment.filePath = newPath + comment.filePath.slice(oldPath.length);
            }
        });
    }

    updateComments(newComments: Comment[]): void {
        this.comments = newComments;
    }

    getComments(): Comment[] {
        return this.comments;
    }

    // --- 核心定位逻辑重构 ---

    /**
     * 将绝对索引转换为行号和列号
     */
    private getPositionFromIndex(content: string, index: number): { line: number; ch: number } {
        // 边界检查
        if (index < 0) return { line: 0, ch: 0 };
        if (index > content.length) index = content.length;

        const textBefore = content.substring(0, index);
        const lines = textBefore.split('\n');
        const line = lines.length - 1;
        const ch = lines[lines.length - 1].length;
        return { line, ch };
    }

    /**
     * 根据行号和列号估算在当前文档中的绝对索引位置
     * 用于在有多个匹配项时，找到离原位置最近的那个
     */
    private getApproximateIndex(content: string, line: number, char: number): number {
        const lines = content.split('\n');
        let index = 0;
        // 累加前 n 行的长度
        for (let i = 0; i < Math.min(line, lines.length); i++) {
            index += lines[i].length + 1; // +1 for newline character
        }
        return index + char;
    }

    /** Resolve before committing, so two old occurrences can never silently merge. */
    async updateCommentCoordinatesForFile(fileContent: string, filePath: string, onlyOrphans = false): Promise<void> {
        const fileComments = this.getCommentsForFile(filePath);
        const fingerprint = sourceFingerprint(fileContent);
        const snapshots = fileComments.map(c => ({ ...c }));
        const verified = new Set<Comment>();
        const groups = new Map<string, number>();
        for (const c of fileComments) groups.set(c.selectedText, (groups.get(c.selectedText) ?? 0) + 1);
        for (const comment of fileComments) {
            if (onlyOrphans && !comment.isOrphaned) { verified.add(comment); continue; }
            const selectedText = comment.selectedText || '';
            if (!selectedText) { comment.isOrphaned = true; continue; }
            if (comment.anchorSourceFingerprint === fingerprint && this.isOffsetMatch(fileContent, comment)) {
                verified.add(comment);
                this.applyMatch(comment, fileContent, comment.absoluteFrom!, selectedText, fingerprint);
                continue;
            }
            const exactMatches = this.occurrenceIndexes(fileContent, selectedText);
            const repeated = (comment.occurrenceCount ?? 0) > 1 || (comment.occurrenceIndex ?? 0) > 0 ||
                (groups.get(selectedText) ?? 0) > 1;
            const formattingMatches = exactMatches.length > 1 ? [] : this.findWhitespaceMatches(fileContent, selectedText);
            if (formattingMatches.length > 1 || (repeated && formattingMatches.length && !exactMatches.length)) {
                comment.isOrphaned = true;
                continue;
            }
            if (exactMatches.length > 1 || (repeated && exactMatches.length === 1)) {
                const index = this.resolveRepeated(fileContent, comment, exactMatches);
                if (index === undefined) comment.isOrphaned = true;
                else this.applyMatch(comment, fileContent, index, selectedText, fingerprint);
                continue;
            }

            // Global uniqueness is sufficient evidence even after a move outside
            // the former heading or far beyond the former coordinates.
            if (exactMatches.length === 1) {
                this.applyMatch(comment, fileContent, exactMatches[0], selectedText);
                continue;
            }

            // Formatting changes may alter only whitespace (including CRLF and
            // Unicode spaces). Keep literal characters and word boundaries, and
            // require a globally unique match; never rank duplicates by distance.
            if (formattingMatches.length > 0) {
                const match = formattingMatches[0];
                this.applyMatch(comment, fileContent, match.index, match.text);
                comment.selectedTextHash = await generateHash(match.text);
                continue;
            }

            // Short or repeated quotes must not silently turn into a different word.
            if (repeated || selectedText.trim().length < 5 || onlyOrphans) { comment.isOrphaned = true; continue; }
            const estimatedOldIndex = typeof comment.absoluteFrom === "number"
                ? comment.absoluteFrom
                : this.getApproximateIndex(fileContent, comment.startLine, comment.startChar);

            const scope = this.getSearchScope(fileContent, comment);
            const candidates = this.collectCandidates(fileContent, comment, scope);

            if (candidates.length === 0) {
                comment.isOrphaned = true;
                continue;
            }

            const scored = candidates
                .map(candidate => ({
                    ...candidate,
                    score: this.scoreCandidate(fileContent, candidate.index, candidate.text, comment, estimatedOldIndex)
                }))
                .sort((a, b) => b.score - a.score);

            const best = scored[0];
            const second = scored[1];
            const hasRepeatedText = this.countOccurrences(fileContent, selectedText) > 1;
            const clearWinner = !second || best.score - second.score >= (hasRepeatedText ? 12 : 6);
            const scoreEnough = best.score >= (hasRepeatedText ? 82 : 62);

            if (scoreEnough && clearWinner) {
                this.applyMatch(comment, fileContent, best.index, best.text);
                if (best.text !== selectedText) comment.selectedTextHash = await generateHash(best.text);
            } else {
                comment.isOrphaned = true;
            }
        }

        const claims = new Map<string, number[]>();
        fileComments.forEach((c, i) => {
            if (c.isOrphaned) return;
            const key = String(c.absoluteFrom) + '/' + String(c.absoluteTo);
            const group = claims.get(key) ?? [];
            group.push(i);
            claims.set(key, group);
        });
        for (const group of claims.values()) {
            if (group.length < 2) continue;
            for (const i of group) {
                const target = fileComments[i];
                if (verified.has(target) && !snapshots[i].isOrphaned) continue;
                const original = snapshots[i];
                for (const key of Object.keys(target) as (keyof Comment)[]) if (!(key in original)) delete target[key];
                Object.assign(target, original, { isOrphaned: true });
            }
        }
    }

    /** Only visible wording contributes. Ordinal and old distance never break a tie. */
    private evidence(content: string, comment: Comment, index: number) {
        const normalize = (s: string) => s.normalize('NFKC').replace(/[^\p{L}\p{N}\u2e80-\u2eff]/gu, '');
        const left = (s: string) => normalize(s.split('\n').pop()!).split('').reverse().join('');
        const right = (s: string) => {
            const lines = s.split('\n');
            const first = normalize(lines[0]);
            if (first) return first;
            const next = lines.slice(1).find(line => line.trim()) ?? '';
            return /^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s)/.test(next) ? '' : normalize(next);
        };
        const compare = (a: string, b: string) => {
            let adjacent = 0;
            while (adjacent < a.length && a[adjacent] === b[adjacent]) adjacent++;
            // A distinctive run can survive edits to the immediate neighbour.
            let run = 0;
            for (let i = 0; i < Math.min(14, a.length); i++) {
                for (let j = 0; j < Math.min(14, b.length); j++) {
                    let length = 0;
                    while (i+length < a.length && a[i+length] === b[j+length]) length++;
                    run = Math.max(run, length);
                }
            }
            return Math.max(adjacent, run >= 8 ? run - 2 : 0);
        };
        const end = index + comment.selectedText.length;
        const before = compare(left(comment.contextBefore || ''), left(content.slice(Math.max(0,index-90), index)));
        const after = compare(right(comment.contextAfter || ''), right(content.slice(end,end+90)));
        // When the entire sentence repeats, require evidence on BOTH sides
        // outside that sentence. Never identify an item by a sibling alone.
        const flank = (saved: string, current: string, preceding: boolean) => {
            const outside = (s: string) => {
                const lines = s.split('\n');
                if (preceding) lines.pop(); else lines.shift();
                if (preceding) lines.reverse();
                const boundary = lines.findIndex(line => /^#{1,6}\s/.test(line));
                return normalize((boundary < 0 ? lines : lines.slice(0,boundary)).join(''));
            };
            const a = outside(saved), b = outside(current);
            for (let i = 0; i + 8 <= a.length; i++) if (b.includes(a.slice(i,i+8))) return true;
            return false;
        };
        const flanked = before + after >= 7 &&
            flank(comment.contextBefore || '', content.slice(Math.max(0,index-120),index), true) &&
            flank(comment.contextAfter || '', content.slice(end,end+120), false);
        return { index, before, after, flanked, strength: before + after };
    }

    private resolveRepeated(content: string, comment: Comment, matches: number[]): number | undefined {
        const range = comment.headingPath?.length ? this.findHeadingRange(content, comment.headingPath) : null;
        const scoped = range ? matches.filter(i => i >= range.start && i < range.end) : [];
        const local = matches.filter(i => this.matchesLocalContext(content, i, comment));
        const ranked = matches.map(i => this.evidence(content, comment, i)).sort((a,b) => b.strength-a.strength);
        const best = ranked[0], second = ranked[1];
        const distinct = best.strength >= 7 && best.strength - (second?.strength ?? 0) >= 4;
        if (local.length === 1) {
            if (distinct && best.index !== local[0]) return undefined;
            return local[0];
        }
        if (distinct && local.length === 0) return best.index;
        const supported = ranked.filter(item => item.flanked && item.strength === best.strength);
        if (supported.length === 1 && (!local.length || local.includes(supported[0].index))) return supported[0].index;
        if (scoped.length === 1 && matches.length > 1 && (!local.length || local.includes(scoped[0]))) {
            if (best.strength >= 4 && !ranked.some(r => r.index === scoped[0] && r.strength === best.strength)) return undefined;
            return scoped[0];
        }
        return undefined;
    }

    repairCandidates(content: string, comment: Comment) {
        const occupied = new Set(this.getCommentsForFile(comment.filePath)
            .filter(c => c !== comment && !c.isOrphaned && c.selectedText === comment.selectedText)
            .map(c => c.absoluteFrom));
        const scope = this.getSearchScope(content, comment);
        return this.occurrenceIndexes(content, comment.selectedText).map((index, ordinal) => {
            const item = this.evidence(content, comment, index);
            const section = index >= scope.start && index < scope.end && (scope.start > 0 || scope.end < content.length);
            return { ...item, ordinal, section, occupied: occupied.has(index) };
        }).sort((a,b) => b.strength-a.strength || Number(b.flanked)-Number(a.flanked) || Number(b.section)-Number(a.section) || a.index-b.index);
    }

    private findWhitespaceMatches(content: string, text: string): Array<{ index: number; text: string }> {
        if (!text.trim() || !/\s/u.test(text)) return [];
        const pattern = text.split(/(\s+)/u)
            .map(part => /^\s+$/u.test(part) ? '\\s+' : this.escapeRegExp(part)).join('');
        // Lookahead retains overlapping occurrences so uniqueness cannot be
        // inferred merely because a previous match consumed the next one.
        const regex = new RegExp(`(?=(${pattern}))`, 'gu');
        const matches: Array<{ index: number; text: string }> = [];
        for (const match of content.matchAll(regex)) {
            matches.push({ index: match.index, text: match[1] });
            if (matches.length === 2) break;
        }
        return matches;
    }

    /**
     * Compare the same-line prefix and the first nonempty following line. Full
     * stored snippets often span neighbouring branches, so requiring the entire
     * snippet would reject a legitimate move. A list/heading marker alone is not
     * identity evidence; at least one side must contain actual letters/numbers.
     * If both sides contain evidence, both must agree. Ambiguity stays orphaned.
     */
    private matchesLocalContext(content: string, index: number, comment: Comment): boolean {
        const meaningful = (text: string) => /[\p{L}\p{N}]/u.test(text);
        const before = (comment.contextBefore || '').split('\n').pop()!.trim();
        const afterLines = (comment.contextAfter || '').split('\n');
        const afterIndex = afterLines.findIndex(line => line.trim());
        const after = afterIndex >= 0 ? afterLines[afterIndex].trim() : '';
        // The next heading/list item may be a different branch. Its label must
        // not become a substitute identity for an otherwise ambiguous node.
        const followingStructure = afterIndex > 0 && /^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s)/.test(after);
        const hasBefore = meaningful(before), hasAfter = meaningful(after) && !followingStructure;
        if (!hasBefore && !hasAfter) return false;

        const beforeNow = content.slice(content.lastIndexOf('\n', index - 1) + 1, index).trim();
        if (hasBefore && !beforeNow.endsWith(before)) return false;
        if (hasAfter) {
            const afterNow = content.slice(index + comment.selectedText.length, index + comment.selectedText.length + 160).split('\n').find(line => line.trim())?.trim() || '';
            // The saved 50-character window may end partway through a long line.
            const clipped = (comment.contextAfter?.length || 0) >= 50 && afterIndex === afterLines.length - 1;
            if (clipped ? !afterNow.startsWith(after) : afterNow !== after) return false;
        }
        return true;
    }

    private isOffsetMatch(content: string, comment: Comment): boolean {
        if (typeof comment.absoluteFrom !== "number" || typeof comment.absoluteTo !== "number") return false;
        if (comment.absoluteFrom < 0 || comment.absoluteTo > content.length || comment.absoluteFrom >= comment.absoluteTo) return false;
        return content.slice(comment.absoluteFrom, comment.absoluteTo) === comment.selectedText;
    }

    private applyMatch(comment: Comment, content: string, index: number, text: string, fingerprint = sourceFingerprint(content)): void {
        const newStart = this.getPositionFromIndex(content, index);
        const newEnd = this.getPositionFromIndex(content, index + text.length);
        comment.startLine = newStart.line;
        comment.startChar = newStart.ch;
        comment.endLine = newEnd.line;
        comment.endChar = newEnd.ch;
        comment.absoluteFrom = index;
        comment.absoluteTo = index + text.length;
        comment.selectedText = text;
        comment.isOrphaned = false;
        comment.anchorSourceFingerprint=fingerprint;
        // Refresh every anchor after a successful match so future edits do not
        // compare against stale context and orphan the comment again.
        comment.contextBefore = content.slice(Math.max(0, index - 50), index);
        comment.contextAfter = content.slice(index + text.length, Math.min(content.length, index + text.length + 50));
        comment.occurrenceIndex = this.getOccurrenceIndex(content, text, index);
        comment.occurrenceCount = this.countOccurrences(content, text);
        comment.headingPath = this.getHeadingPath(content, newStart.line);

    }

    private occurrenceIndexes(content: string, text: string): number[] {
        const indexes: number[] = [];
        if (!text) return indexes;
        let cursor = 0;
        while (cursor <= content.length - text.length) {
            const index = content.indexOf(text, cursor);
            if (index < 0) break;
            indexes.push(index);
            cursor = index + 1;
        }
        return indexes;
    }

    async repairOrphanedComments(content: string, filePath: string): Promise<OrphanRepairResult> {
        const result = { repaired: 0, remaining: 0, byOffset: 0, byUnique: 0, byScope: 0, byContext: 0 };
        const version = sourceFingerprint(content);
        const pending = this.getCommentsForFile(filePath).filter(c => c.isOrphaned).map(c => ({
            target: c, original: { ...c }
        }));
        await this.updateCommentCoordinatesForFile(content, filePath, true);
        for (const {target, original} of pending) {
            if (target.isOrphaned) { result.remaining++; continue; }
            result.repaired++;
            if (original.anchorSourceFingerprint === version && this.isOffsetMatch(content, original)) result.byOffset++;
            else if (target.occurrenceCount === 1) result.byUnique++;
            else if (this.evidence(content, original, target.absoluteFrom!).strength) result.byContext++;
            else result.byScope++;
        }
        return result;
    }

    private collectCandidates(content: string, comment: Comment, scope: { start: number; end: number }): Array<{ index: number; text: string; source: "exact" | "context" }> {
        const candidates = new Map<number, { index: number; text: string; source: "exact" | "context" }>();
        const selectedText = comment.selectedText || "";

        // 1. 精确文本候选：优先且最安全。
        let searchPos = scope.start;
        while (selectedText && searchPos <= scope.end) {
            const found = content.indexOf(selectedText, searchPos);
            if (found === -1 || found + selectedText.length > scope.end) break;
            candidates.set(found, { index: found, text: selectedText, source: "exact" });
            searchPos = found + 1;
        }

        // 2. 上下文候选：用于选中文本轻微变化后的恢复，但限制最大跨度避免跨段误吸。
        if (comment.contextBefore && comment.contextAfter) {
            const beforeSnippet = comment.contextBefore.slice(-40);
            const afterSnippet = comment.contextAfter.slice(0, 40);
            if (beforeSnippet && afterSnippet) {
                const escapedBefore = this.escapeRegExp(beforeSnippet);
                const escapedAfter = this.escapeRegExp(afterSnippet);
                const maxMiddle = Math.max(selectedText.length + 120, 160);
                const regex = new RegExp(`${escapedBefore}([\\s\\S]{0,${maxMiddle}}?)${escapedAfter}`, "g");
                const scopedText = content.slice(scope.start, scope.end);
                for (const match of scopedText.matchAll(regex)) {
                    if (match.index === undefined || match[1] === undefined) continue;
                    const whole = match[0];
                    const middle = match[1];
                    const localMiddleStart = match.index + whole.indexOf(middle);
                    const index = scope.start + localMiddleStart;
                    if (!candidates.has(index)) {
                        candidates.set(index, { index, text: middle, source: "context" });
                    }
                }
            }
        }

        return [...candidates.values()];
    }

    private scoreCandidate(content: string, index: number, text: string, comment: Comment, estimatedOldIndex: number): number {
        let score = 0;
        const selectedText = comment.selectedText || "";

        if (text === selectedText) score += 55;
        else score += this.similarity(text, selectedText) * 35;

        const beforeNow = content.slice(Math.max(0, index - 60), index);
        const afterNow = content.slice(index + text.length, Math.min(content.length, index + text.length + 60));

        if (comment.contextBefore) {
            score += this.similarity(comment.contextBefore.slice(-60), beforeNow) * 28;
        }
        if (comment.contextAfter) {
            score += this.similarity(comment.contextAfter.slice(0, 60), afterNow) * 28;
        }

        if (comment.headingPath?.length) {
            const position = this.getPositionFromIndex(content, index);
            const currentHeadingPath = this.getHeadingPath(content, position.line);
            if (this.sameStringArray(currentHeadingPath, comment.headingPath)) score += 20;
            else score += this.headingPathSimilarity(currentHeadingPath, comment.headingPath) * 10;
        }

        if (typeof comment.occurrenceIndex === "number" && selectedText) {
            const occurrence = this.getOccurrenceIndex(content, selectedText, index);
            if (occurrence === comment.occurrenceIndex) score += 16;
            else if (occurrence >= 0) score += Math.max(0, 8 - Math.abs(occurrence - comment.occurrenceIndex) * 3);
        }

        const distance = Math.abs(index - estimatedOldIndex);
        score += Math.max(0, 18 - distance / 120);

        return score;
    }

    private getSearchScope(content: string, comment: Comment): { start: number; end: number } {
        if (!comment.headingPath?.length) return { start: 0, end: content.length };

        const range = this.findHeadingRange(content, comment.headingPath);
        return range || { start: 0, end: content.length };
    }

    private findHeadingRange(content: string, headingPath: string[]): { start: number; end: number } | null {
        const lines = content.split("\n");
        let offset = 0;
        const stack: {level: number; title: string}[] = [];
        let found: {start: number; end: number} | null = null;
        let level = 0;
        for (const line of lines) {
            const match = line.match(/^(#{1,6})\s+(.*)$/);
            if (match) {
                const depth = match[1].length;
                if (found && depth <= level && found.end === content.length) found.end = offset;
                while (stack.length && stack[stack.length-1].level >= depth) stack.pop();
                stack.push({level: depth, title: match[2].trim()});
                if (this.sameStringArray(stack.map(h => h.title), headingPath)) {
                    if (found) return null;
                    found = {start: offset, end: content.length};
                    level = depth;
                }
            }
            offset += line.length + 1;
        }
        return found;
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

    countOccurrences(content: string, selectedText: string): number {
        if (!selectedText) return 0;
        let count = 0;
        let searchPos = 0;
        while (true) {
            const found = content.indexOf(selectedText, searchPos);
            if (found === -1) break;
            count++;
            searchPos = found + 1;
        }
        return count;
    }

    private similarity(a: string, b: string): number {
        if (a === b) return 1;
        if (!a || !b) return 0;
        const bigrams = (text: string) => {
            const normalized = text.replace(/\s+/g, " ").trim();
            const set = new Set<string>();
            for (let i = 0; i < normalized.length - 1; i++) set.add(normalized.slice(i, i + 2));
            if (set.size === 0 && normalized) set.add(normalized);
            return set;
        };
        const aSet = bigrams(a);
        const bSet = bigrams(b);
        if (aSet.size === 0 || bSet.size === 0) return 0;
        let intersection = 0;
        aSet.forEach(item => { if (bSet.has(item)) intersection++; });
        return (2 * intersection) / (aSet.size + bSet.size);
    }

    private headingPathSimilarity(a: string[], b: string[]): number {
        if (this.sameStringArray(a, b)) return 1;
        const max = Math.max(a.length, b.length);
        if (max === 0) return 0;
        let same = 0;
        for (let i = 0; i < Math.min(a.length, b.length); i++) {
            if (a[i] === b[i]) same++;
        }
        return same / max;
    }

    private sameStringArray(a: string[], b: string[]): boolean {
        return a.length === b.length && a.every((item, index) => item === b[index]);
    }

    private escapeRegExp(str: string): string {
        return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }

}
