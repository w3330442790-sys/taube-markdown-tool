import {setAllTopicShapes} from "../../src/core/shape";
import { useEffect, useRef, useState, type ReactNode } from "react";
import * as ops from "../../src/core/ops";
import { getTopic, countDescendants } from "../../src/core/query";
import { getTheme, THEMES, resolveAll, type ThemeDef, type ResolvedStyle } from "../../src/core/theme";
import { MARKER_CATEGORIES, markerDef } from "../../src/core/markers";
import { edgePath } from "../../src/core/layout/geometry";
import { rootStructure } from "../../src/core/layout";
import { docFillStyle, docLook, docTheme, cleanStyle } from "../../src/core/doc";
import { FILL_STYLES, LOOKS, type FillStyle, type LineStyle, type TextAlign, type Look, type MindDoc, type Shape, type Structure, type Style } from "../../src/core/types";
import type { Actions } from "./App";
import type { Scene } from "./scene";
import { Icon } from "./icons";
import { langIsZh, t } from "./i18n";
import { shapePath } from "./TopicNode";
import { Rough } from "./rough";

const SWATCHES = [
  "#F0604D", "#F5A623", "#F8D74A", "#3DB47A", "#2FB8AC", "#2F9BEA", "#7C63F2", "#E3578F", "#8E8C99", "#1F2D3D",
  "#FDE2DE", "#FDEBC8", "#FFF6C9", "#D7F0E2", "#D3F1EE", "#D6EAFB", "#E5E0FD", "#FBDDE9", "#EEEEF0", "#FFFFFF",
];
const SHAPES: Shape[] = ["rounded", "rect", "capsule", "ellipse", "underline", "none"];
const FONT_SIZES = [10, 12, 13, 14, 16, 18, 20, 24, 28, 32, 40, 48];
const LINE_STYLES: LineStyle[] = ["curve", "straight", "elbow"];

function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="wm-sec">
      <div className="wm-sec-title">
        <span>{title}</span>
        {action}
      </div>
      {children}
    </section>
  );
}

/** 颜色选择:色块 + 自定义 + 无 / 默认 */
function Colors({ value, onChange, allowNone }: { value: string | undefined; onChange: (v: string | undefined) => void; allowNone?: boolean }) {
  return (
    <div className="wm-colors">
      <button className={"wm-chip wm-chip-text" + (value === undefined ? " wm-active" : "")} onClick={() => onChange(undefined)} title={t("default")}>
        {t("default")}
      </button>
      {allowNone && (
        <button className={"wm-swatch wm-swatch-none" + (value === "none" ? " wm-active" : "")} onClick={() => onChange("none")} title={t("none")} />
      )}
      {SWATCHES.map((c) => (
        <button key={c} className={"wm-swatch" + (value?.toUpperCase() === c ? " wm-active" : "")} style={{ background: c }} onClick={() => onChange(c)} title={c} />
      ))}
      <label className="wm-swatch wm-swatch-custom" title="#RRGGBB">
        <input type="color" value={value && value.startsWith("#") ? value : "#888888"} onChange={(e) => onChange(e.target.value.toUpperCase())} />
      </label>
    </div>
  );
}

function Seg<T extends string | number>({ value, options, onChange }: { value: T | undefined; options: { v: T; label: ReactNode; title?: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="wm-seg wm-seg-full">
      {options.map((o) => (
        <button key={String(o.v)} className={value === o.v ? "wm-active" : ""} onClick={() => onChange(o.v)} title={o.title}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function StructureIcon({ s }: { s: Structure }) {
  const p = { fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round" } as const;
  return (
    <svg width="44" height="30" viewBox="0 0 44 30">
      {s === "map" && (
        <>
          <rect x="16" y="12" width="12" height="6" rx="2" fill="currentColor" />
          <path d="M28 15C33 15 33 6 40 6M28 15C33 15 33 24 40 24M16 15C11 15 11 6 4 6M16 15C11 15 11 24 4 24" {...p} />
        </>
      )}
      {s === "logic" && (
        <>
          <rect x="3" y="12" width="12" height="6" rx="2" fill="currentColor" />
          <path d="M15 15C21 15 21 5 27 5H40M15 15H40M15 15C21 15 21 25 27 25H40" {...p} />
        </>
      )}
      {s === "org" && (
        <>
          <rect x="16" y="3" width="12" height="6" rx="2" fill="currentColor" />
          <path d="M22 9V15M8 15H36M8 15V21M22 15V21M36 15V21" {...p} />
          <rect x="4" y="21" width="8" height="5" rx="1.5" {...p} />
          <rect x="18" y="21" width="8" height="5" rx="1.5" {...p} />
          <rect x="32" y="21" width="8" height="5" rx="1.5" {...p} />
        </>
      )}
      {s === "tree" && (
        <>
          <rect x="4" y="2" width="12" height="6" rx="2" fill="currentColor" />
          <path d="M9 8V25M9 14H18M9 25H18" {...p} />
          <rect x="18" y="11" width="18" height="6" rx="1.5" {...p} />
          <rect x="18" y="22" width="18" height="6" rx="1.5" {...p} />
        </>
      )}
    </svg>
  );
}

function ThemeSwatch({id, dark, look}: {id:string; dark:boolean; look:Look}) {
  const nodes = ["top", "middle", "bottom"].map(id => ({id,text:id}));
  const {palette,styles} = resolveAll({version:1,theme:id,look,root:{id:"center",text:"Center",children:nodes}},dark);
  const positions = [
    {id:"center",x:9,y:23,w:30,h:16},
    ...nodes.map((node,i) => ({id:node.id,x:58,y:8+i*17,w:26,h:12})),
  ];
  return (
    <svg aria-hidden="true" className="wm-theme-preview" width="94" height="62" viewBox="0 0 94 62">
      <rect width="94" height="62" rx="7" fill={palette.background} />
      {positions.slice(1).map(({id:node,x,y,h}) => {
        const st = styles.get(node)!;
        const path = edgePath({from:"center",to:node,x1:39,y1:31,x2:x,y2:y+h/2,orient:"h",fromRoot:true},st.lineStyle,0,st.lineSharp);
        return <path key={node} d={path} fill="none" stroke={st.lineColor} strokeWidth={Math.min(2,st.lineWidth)} strokeDasharray={st.lineDashed?"3 2":undefined} />;
      })}
      {positions.map(({id:node,x,y,w,h}) => {
        const st=styles.get(node)!;
        const stroke=st.border==="none"?undefined:st.border;
        const fill=st.fill==="none"?undefined:st.fill;
        return <g key={node} transform={`translate(${x},${y})`}>
          {st.hand && st.shape!=="underline" && st.shape!=="none"
            ? <Rough id={`theme-${id}-${node}`} geo={{t:"shape",shape:st.shape,w,h}} style={{stroke:stroke??fill??st.textColor,fill,strokeWidth:1,fillStyle:st.fillStyle==="none"?undefined:st.fillStyle}} />
            : <path d={shapePath(st.shape,w,h,node==="center",st.radius)} fill={fill??"none"} stroke={stroke??"none"} strokeWidth={Math.min(2,st.borderWidth)} />}
          <path d={`M6 ${h/2}h${w-12}`} stroke={st.textColor} strokeWidth={st.bold?2:1.4} strokeLinecap="round" />
        </g>;
      })}
    </svg>
  );
}

const featuredThemes = [
  ["themesSimple",["paper","mono"]],
  ["themesLight",["mist","sand","botanical"]],
  ["themesDark",["slate","quiet-forest","copper"]],
] as const;

export function ThemePicker({a,onChoose}: {a:Actions;onChoose?:()=>void}) {
  const theme=docTheme(a.doc);
  const look=docLook(a.doc);
  const featured=new Set<string>(featuredThemes.flatMap(([,ids])=>[...ids]));
  const custom=THEMES.filter(item=>item.id.startsWith("custom-"));
  const older=THEMES.filter(item=>!featured.has(item.id)&&!item.id.startsWith("custom-"));
  const [showOlder,setShowOlder]=useState(false);
  const activeOlder=older.find(item=>item.id===theme);
  const cards=(themes:ThemeDef[])=><div className="wm-theme-grid">
    {themes.map(item=><button type="button" key={item.id} className={"wm-card"+(item.id===theme?" wm-active":"")}
      aria-pressed={item.id===theme} disabled={a.readOnly} onClick={()=>{
        if(item.id!==theme)a.apply(doc=>ops.setDocProp(doc,"theme",item.id));
        onChoose?.();
      }}>
      <ThemeSwatch id={item.id} dark={a.dark} look={look}/>
      <span>{langIsZh()?item.zh:item.en}</span>
    </button>)}
  </div>;
  return <div className="wm-theme-picker">
    {featuredThemes.map(([label,ids])=><section key={label} className="wm-theme-group">
      <div className="wm-settings-title">{t(label)}</div>
      {cards(ids.map(getTheme))}
    </section>)}
    {custom.length>0&&<section className="wm-theme-group">
      <div className="wm-settings-title">{t("themesCustom")}</div>
      {cards(custom)}
    </section>}
    <details className="wm-theme-more" open={showOlder} onToggle={event=>setShowOlder(event.currentTarget.open)}>
      <summary>{t("themesMore")}{activeOlder && <> · {langIsZh()?activeOlder.zh:activeOlder.en}</>}</summary>
      {showOlder&&cards(older)}
    </details>
  </div>;
}

function ShapeIcon({ shape }: { shape: Shape }) {
  if (shape === "underline")
    return (
      <svg width="30" height="18" viewBox="0 0 30 18">
        <path d="M3 15H27" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    );
  if (shape === "none")
    return (
      <svg width="30" height="18" viewBox="0 0 30 18">
        <text x="15" y="13" textAnchor="middle" fontSize="10" fill="currentColor">
          Aa
        </text>
      </svg>
    );
  return (
    <svg width="30" height="18" viewBox="-1 -1 30 18">
      <path d={shapePath(shape, 28, 16)} fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

/** 填充样式的小预览:用 rough.js 实际画一块 */
function FillIcon({ fs }: { fs: FillStyle }) {
  return (
    <svg width="30" height="18" viewBox="-2 -2 30 18">
      <Rough id={"fill-icon"} geo={{ t: "shape", shape: "rect", w: 26, h: 14 }} style={{ stroke: "currentColor", strokeWidth: 1, fill: fs === "none" ? undefined : "currentColor", fillStyle: fs === "none" ? undefined : fs }} />
    </svg>
  );
}

/** 填充样式选择:value 是当前生效的值,own 是节点 / 文档自己设置的值;再点一次自己设置的值即清除 */
function FillStylePicker({ value, own, onChange }: { value: FillStyle; own: FillStyle | undefined; onChange: (v: FillStyle | undefined) => void }) {
  return (
    <div className="wm-shapes wm-fills">
      {FILL_STYLES.map((fs) => (
        <button key={fs} className={"wm-shape" + (value === fs ? " wm-active" : "") + (own === fs ? " wm-own" : "")} title={t(`fillStyle.${fs}`)} onClick={() => onChange(own === fs ? undefined : fs)}>
          <FillIcon fs={fs} />
          <span>{t(`fillStyle.${fs}`)}</span>
        </button>
      ))}
    </div>
  );
}

function AlignIcon({ a }: { a: TextAlign }) {
  const rows = a === "left" ? [[2, 14], [2, 10], [2, 12]] : a === "right" ? [[2, 14], [6, 10], [4, 12]] : [[2, 14], [4, 10], [3, 12]];
  return (
    <svg width="16" height="14" viewBox="0 0 16 14">
      {rows.map(([x, w], i) => (
        <path key={i} d={`M${x} ${3 + i * 4}H${x + w - 2}`} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      ))}
    </svg>
  );
}

/** 失焦或回车时才提交的输入框,避免每个字符都进撤销栈 */
function Field({ value, placeholder, onCommit, multiline, focusKey }: { value: string; placeholder?: string; onCommit: (v: string) => void; multiline?: boolean; focusKey?: number }) {
  const [draft, setDraft] = useState(value);
  const ref = useRef<HTMLTextAreaElement & HTMLInputElement>(null);
  useEffect(() => setDraft(value), [value]);
  useEffect(() => {
    if (focusKey) ref.current?.focus();
  }, [focusKey]);
  const commit = () => {
    if (draft !== value) onCommit(draft);
  };
  const common = {
    ref,
    className: "wm-input",
    value: draft,
    placeholder,
    onChange: (e: React.ChangeEvent<HTMLTextAreaElement & HTMLInputElement>) => setDraft(e.target.value),
    onBlur: commit,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === "Enter" && (!multiline || e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        commit();
      }
      if (e.key === "Escape") setDraft(value);
    },
  };
  return multiline ? <textarea rows={4} {...common} /> : <input {...common} />;
}

type Kind = "topic" | "summary" | "boundary" | "rel";

function kindOf(doc: MindDoc, id: string): Kind | null {
  if (getTopic(doc, id)) return "topic";
  const r = ops.findRange(doc, id);
  if (r) return r.kind === "summaries" ? "summary" : "boundary";
  if (doc.relationships?.some((x) => x.id === id)) return "rel";
  return null;
}

export function FormatPanel({ actions: a, scene, focus, onClose }: { actions: Actions; scene: Scene; focus: { field: "note" | "link"; n: number } | null; onClose: () => void }) {
  const doc = a.doc;
  const ids = a.selection.filter((id) => kindOf(doc, id));
  const kind = ids.length ? kindOf(doc, ids[0]) : null;
  const [tab, setTab] = useState<"style" | "canvas">("style");
  // 选中对象变化时回到「样式」页
  const selKey = ids.join(",");
  useEffect(() => setTab("style"), [selKey]);
  const showStyle = !!kind && tab === "style";
  return (
    <aside className="wm-panel">
      <div className="wm-panel-head">
        <div className="wm-tabs">
          <button className={showStyle ? "wm-active" : ""} disabled={!kind} onClick={() => setTab("style")}>
            {t("style")}
          </button>
          <button className={!showStyle ? "wm-active" : ""} onClick={() => setTab("canvas")}>
            {t("canvas")}
          </button>
        </div>
        <button className="wm-icon-btn" onClick={onClose} title={t("hide")}>
          <Icon.close />
        </button>
      </div>
      <div className="wm-panel-body">
        {showStyle && kind === "topic" && <TopicStyle a={a} scene={scene} ids={ids.filter((id) => kindOf(doc, id) === "topic")} focus={focus} />}
        {showStyle && kind === "summary" && <RangeStyle a={a} id={ids[0]} summary />}
        {showStyle && kind === "boundary" && <RangeStyle a={a} id={ids[0]} />}
        {showStyle && kind === "rel" && <RelStyle a={a} id={ids[0]} />}
        {!showStyle && <CanvasTab a={a} />}
      </div>
    </aside>
  );
}

function TopicStyle({ a, scene, ids, focus }: { a: Actions; scene: Scene; ids: string[]; focus: { field: "note" | "link"; n: number } | null }) {
  const doc = a.doc;
  const first = getTopic(doc, ids[0])!;
  const own = cleanStyle(first.style);
  const rs: ResolvedStyle | undefined = scene.styles.get(first.id);
  const set = (patch: Style) => a.apply((d) => ops.setStyle(d, ids, patch));
  const [shapeScope,setShapeScope]=useState("selected");
  const [labelDraft, setLabelDraft] = useState("");
  const isRoot = ids.length === 1 && ids[0] === doc.root.id;
  const branchStructure = first.structure;
  const ro = a.readOnly;
  const one = ids.length === 1;
  return (
    <fieldset disabled={ro} className="wm-fieldset">
      {ids.length > 1 && <div className="wm-sel-count">{t("selectionTitle", ids.length)}</div>}
      {!isRoot && (
        <Section title={t("structure")}>
          <select
            className="wm-select"
            value={branchStructure ?? ""}
            onChange={(e) => a.apply((d) => ops.updateTopic(d, ids, { structure: (e.target.value || undefined) as Structure | undefined }))}
          >
            <option value="">{t("structure.inherit")}</option>
            <option value="logic">{t("structure.logic")}</option>
            <option value="org">{t("structure.org")}</option>
            <option value="tree">{t("structure.tree")}</option>
          </select>
        </Section>
      )}
      <Section title={t("shape")}>
        <select className="wm-select" aria-label={t("shapeScope")} value={shapeScope} onChange={e=>setShapeScope(e.target.value)}><option value="selected">{t("selectedTopics")}</option><option value="all">{t("wholeMap")}</option></select>
        {shapeScope === "all" ? <WholeMapShapes a={a}/> : <div className="wm-shapes">
          {SHAPES.map((s) => (
            <button key={s} className={"wm-shape" + (rs?.shape === s ? " wm-active" : "") + (own.shape === s ? " wm-own" : "")} title={t(`shape.${s}`)} onClick={() => set({ shape: own.shape === s ? undefined : s })}>
              <ShapeIcon shape={s} />
            </button>
          ))}
        </div>}
      </Section>
      <Section title={t("fill")}>
        <Colors value={own.fill as string | undefined} onChange={(v) => set({ fill: v })} allowNone />
      </Section>
      {rs?.hand && (
        <Section title={t("fillStyle")}>
          <FillStylePicker value={rs.fillStyle} own={own.fillStyle as FillStyle | undefined} onChange={(v) => set({ fillStyle: v })} />
        </Section>
      )}
      <Section title={t("border")}>
        <Colors value={own.border as string | undefined} onChange={(v) => set({ border: v, borderWidth: v && v !== "none" && !rs?.borderWidth ? 1.5 : own.borderWidth })} allowNone />
        <div className="wm-row">
          <span className="wm-row-label">{t("width")}</span>
          <select className="wm-select" value={own.borderWidth ?? ""} onChange={(e) => set({ borderWidth: e.target.value === "" ? undefined : Number(e.target.value) })}>
            <option value="">{t("default")}</option>
            {[0, 1, 1.5, 2, 3, 4, 6].map((w) => (
              <option key={w} value={w}>
                {w}px
              </option>
            ))}
          </select>
        </div>
      </Section>
      <Section title={t("text")}>
        <div className="wm-row">
          <select className="wm-select" value={own.fontSize ?? ""} onChange={(e) => set({ fontSize: e.target.value === "" ? undefined : Number(e.target.value) })}>
            <option value="">
              {t("default")} ({rs?.fontSize})
            </option>
            {FONT_SIZES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <div className="wm-seg">
            <button className={rs?.bold ? "wm-active" : ""} onClick={() => set({ bold: !rs?.bold })} title="Bold">
              <b>B</b>
            </button>
            <button className={rs?.italic ? "wm-active" : ""} onClick={() => set({ italic: rs?.italic ? undefined : true })} title="Italic">
              <i>I</i>
            </button>
            <button className={rs?.strike ? "wm-active" : ""} onClick={() => set({ strike: rs?.strike ? undefined : true })} title="Strike">
              <s>S</s>
            </button>
          </div>
        </div>
        <div className="wm-row">
          <span className="wm-row-label">{t("align")}</span>
          <Seg<TextAlign>
            value={rs?.textAlign ?? "center"}
            options={(["left", "center", "right"] as TextAlign[]).map((al) => ({ v: al, label: <AlignIcon a={al} />, title: t(`align.${al}`) }))}
            onChange={(al) => set({ textAlign: al === "center" ? undefined : al })}
          />
        </div>
        <Colors value={own.textColor as string | undefined} onChange={(v) => set({ textColor: v })} />
      </Section>
      <Section title={t("line")}>
        <Colors value={own.lineColor as string | undefined} onChange={(v) => set({ lineColor: v })} />
        <div className="wm-row">
          <Seg<LineStyle> value={own.lineStyle as LineStyle | undefined} options={LINE_STYLES.map((s) => ({ v: s, label: t(`line.${s}`) }))} onChange={(v) => set({ lineStyle: own.lineStyle === v ? undefined : v })} />
        </div>
        <div className="wm-row">
          <span className="wm-row-label">{t("width")}</span>
          <select className="wm-select" value={own.lineWidth ?? ""} onChange={(e) => set({ lineWidth: e.target.value === "" ? undefined : Number(e.target.value) })}>
            <option value="">{t("default")}</option>
            {[1, 1.5, 2, 3, 4, 6, 8].map((w) => (
              <option key={w} value={w}>
                {w}px
              </option>
            ))}
          </select>
        </div>
      </Section>
      <button className="wm-btn wm-btn-block" onClick={() => a.apply((d) => ops.clearStyle(d, ids))}>
        {t("resetStyle")}
      </button>
      <Section title="表情与复习标记">
        {a.emojiGroups.map(g=><div key={g.name}><div>{g.name}{g.exclusive?" · 互斥":""}</div><div className="wm-markers">{g.emojis.map(emoji=><button key={emoji} className="wm-marker" title={emoji} onClick={()=>a.toggleEmoji(emoji)}>{emoji}</button>)}</div></div>)}
      </Section>
      <Section title="标注"><button className="wm-btn" disabled={!one} onClick={()=>a.feature("callout")}>编辑标注</button><button className="wm-btn" disabled={!one} onClick={()=>a.feature("calloutColor")}>标注颜色</button></Section>
      <Section title={t("marker")}>
        {MARKER_CATEGORIES.map((c) => (
          <div key={c.id} className="wm-marker-row">
            <span className="wm-row-label">{langIsZh() ? c.zh : c.en}</span>
            <div className="wm-markers">
              {c.markers.map((m) => {
                const on = ids.every((id) => getTopic(doc, id)?.markers?.includes(m.id));
                return (
                  <button key={m.id} className={"wm-marker" + (on ? " wm-active" : "")} title={m.id} onClick={() => a.apply((d) => ops.toggleMarker(d, ids, m.id))}>
                    <MarkerPreview id={m.id} />
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </Section>
      <Section title={t("label")}>
        <div className="wm-labels">
          {[...new Set(ids.flatMap((id) => getTopic(doc, id)?.labels ?? []))].map((l) => (
            <span key={l} className="wm-label-chip">
              {l}
              <button onClick={() => a.apply((d) => ops.removeLabel(d, ids, l))}>×</button>
            </span>
          ))}
        </div>
        <input
          className="wm-input"
          placeholder={t("addLabel")}
          value={labelDraft}
          onChange={(e) => setLabelDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && labelDraft.trim()) {
              a.apply((d) => ops.addLabel(d, ids, labelDraft));
              setLabelDraft("");
            }
          }}
        />
      </Section>
      {one && (
        <>
          <Section title={t("note")}>
            <Field multiline value={first.note ?? ""} placeholder={t("notePlaceholder")} focusKey={focus?.field === "note" ? focus.n : undefined} onCommit={(v) => a.apply((d) => ops.updateTopic(d, first.id, { note: v.trim() ? v : undefined }))} />
          </Section>
          <Section
            title={t("link")}
            action={
              first.link ? (
                <button className="wm-icon-btn" title={t("openLink")} onClick={() => a.openLink(first.id)}>
                  <Icon.open />
                </button>
              ) : undefined
            }
          >
            <Field value={first.link ?? ""} placeholder={t("linkPlaceholder")} onCommit={(v) => a.apply((d) => ops.updateTopic(d, first.id, { link: v.trim() ? v.trim() : undefined }))} />
          </Section>
        </>
      )}
    </fieldset>
  );
}

function MarkerPreview({ id }: { id: string }) {
  // 复用画布上的标记绘制
  return (
    <svg width="20" height="20" viewBox="0 0 20 20">
      <MarkerGlyph id={id} />
    </svg>
  );
}

function MarkerGlyph({ id }: { id: string }) {
  const d = markerDef(id)!;
  if (d.category === "task") {
    const p = d.progress ?? 0;
    const a = (p / 100) * Math.PI * 2;
    return (
      <g>
        <circle cx={10} cy={10} r={8.5} fill={p === 100 ? d.color : "#fff"} stroke={d.color} strokeWidth={1.5} />
        {p > 0 && p < 100 && <path d={`M10,10 L10,3 A7,7 0 ${p > 50 ? 1 : 0} 1 ${10 + 7 * Math.sin(a)},${10 - 7 * Math.cos(a)} Z`} fill={d.color} />}
        {p === 100 && <path d="M6,10.5 L9,13 L14,7" fill="none" stroke="#fff" strokeWidth={2} strokeLinecap="round" />}
      </g>
    );
  }
  if (d.category === "flag" || d.category === "star")
    return (
      <text x={10} y={10} dy="0.36em" textAnchor="middle" fontSize={18} fill={d.color}>
        {d.glyph}
      </text>
    );
  if (d.category === "smiley" || d.id === "symbol-idea")
    return (
      <text x={10} y={10} dy="0.36em" textAnchor="middle" fontSize={15}>
        {d.glyph}
      </text>
    );
  return (
    <g>
      <circle cx={10} cy={10} r={9} fill={d.color} />
      <text x={10} y={10} dy="0.36em" textAnchor="middle" fontSize={11} fontWeight={700} fill="#fff">
        {d.glyph}
      </text>
    </g>
  );
}

function RangeStyle({ a, id, summary }: { a: Actions; id: string; summary?: boolean }) {
  const f = ops.findRange(a.doc, id);
  if (!f) return null;
  const own = cleanStyle(f.range.style);
  const set = (patch: Style) => a.apply((d) => ops.setRangeStyle(d, id, patch));
  return (
    <fieldset disabled={a.readOnly} className="wm-fieldset">
      <Section title={summary ? t("summaryText") : t("boundaryText")}>
        <Field value={f.range.text ?? ""} onCommit={(v) => a.apply((d) => ops.updateRange(d, id, { text: v.trim() ? v : undefined }))} />
      </Section>
      <Section title={summary ? t("border") : t("color")}>
        <Colors value={own.border as string | undefined} onChange={(v) => set({ border: v })} allowNone={summary} />
      </Section>
      <Section title={t("fill")}>
        <Colors value={own.fill as string | undefined} onChange={(v) => set({ fill: v })} allowNone />
      </Section>
      {summary && <Section title="概括宽度"><input type="number" min={60} max={1200} value={typeof f.range.width==="number"?f.range.width:""} placeholder="自动" onChange={e=>{const width=Number(e.target.value);if(!e.target.value||width>=60&&width<=1200)a.apply(d=>ops.updateRange(d,id,{width:e.target.value?width:undefined}));}} /></Section>}
      {summary && (
        <Section title={t("text")}>
          <Colors value={own.textColor as string | undefined} onChange={(v) => set({ textColor: v })} />
        </Section>
      )}
      {summary && (
        <button className="wm-btn wm-btn-block" onClick={() => a.feature("summaryBranch", id)}>
          <Icon.subtopic /> 概括转分支（可继续分点）
        </button>
      )}
      <button className="wm-btn wm-btn-block wm-btn-danger" onClick={() => a.apply((d) => ops.removeRange(d, id), [f.owner.id])}>
        <Icon.trash /> {t("remove")}
      </button>
    </fieldset>
  );
}

function RelStyle({ a, id }: { a: Actions; id: string }) {
  const r = a.doc.relationships?.find((x) => x.id === id);
  if (!r) return null;
  const own = cleanStyle(r.style, true);
  const set = (patch: Style) => a.apply((d) => ops.setRelationshipStyle(d, id, patch));
  return (
    <fieldset disabled={a.readOnly} className="wm-fieldset">
      <Section title={t("relText")}>
        <Field value={r.text ?? ""} onCommit={(v) => a.apply((d) => ops.updateRelationship(d, id, { text: v.trim() ? v : undefined }))} />
      </Section>
      <Section title={t("color")}>
        <Colors value={own.lineColor as string | undefined} onChange={(v) => set({ lineColor: v })} />
      </Section>
      <Section title={t("lineStyle")}>
        <Seg<string>
          value={(own.lineStyle as string | undefined) ?? "dashed"}
          options={[
            { v: "dashed", label: t("line.dashed") },
            { v: "solid", label: t("line.solid") },
          ]}
          onChange={(v) => set({ lineStyle: v === "dashed" ? undefined : (v as "solid") })}
        />
        <div className="wm-row">
          <span className="wm-row-label">{t("width")}</span>
          <select className="wm-select" value={own.lineWidth ?? ""} onChange={(e) => set({ lineWidth: e.target.value === "" ? undefined : Number(e.target.value) })}>
            <option value="">{t("default")}</option>
            {[1, 1.5, 2, 3, 4].map((w) => (
              <option key={w} value={w}>
                {w}px
              </option>
            ))}
          </select>
        </div>
      </Section>
      <button className="wm-btn wm-btn-block" onClick={() => a.apply((d) => ops.updateRelationship(d, id, { controls: undefined }))}>
        {t("resetStyle")}
      </button>
      <button className="wm-btn wm-btn-block wm-btn-danger" onClick={() => a.apply((d) => ops.removeRelationship(d, id), [])}>
        <Icon.trash /> {t("remove")}
      </button>
    </fieldset>
  );
}

/** 画法切换:标准 / 手绘 */
export function LookSwitch({ a }: { a: Actions }) {
  const look = docLook(a.doc);
  return (
    <div className="wm-seg wm-seg-full wm-look">
      {LOOKS.map((l) => (
        <button key={l} className={l === look ? "wm-active" : ""} disabled={a.readOnly} onClick={() => l !== look && a.apply((d) => ops.setDocProp(d, "look", l === "standard" ? undefined : l))}>
          {t(`look.${l}`)}
        </button>
      ))}
    </div>
  );
}

function WholeMapShapes({a}:{a:Actions}) {
  return <><div className="wm-shapes">{SHAPES.map(shape=><button key={shape} className={"wm-shape"+(a.doc.nodeShape===shape?" wm-active":"")} title={t(`shape.${shape}`)} aria-label={`${t("wholeMap")}: ${t(`shape.${shape}`)}`} onClick={()=>a.apply(d=>setAllTopicShapes(d,shape))}><ShapeIcon shape={shape}/></button>)}</div><button className="wm-tb-btn" onClick={()=>a.apply(d=>setAllTopicShapes(d,undefined))}>{t("resetShapes")}</button></>;
}

function CanvasTab({ a }: { a: Actions }) {
  const doc = a.doc;
  const look = docLook(doc);
  const st = rootStructure(doc);
  const total = countDescendants(doc.root) + 1 + (doc.floating ?? []).reduce((n, f) => n + 1 + countDescendants(f), 0);
  return (
    <fieldset disabled={a.readOnly} className="wm-fieldset">
      <Section title={t("wholeMapShapes")}><WholeMapShapes a={a}/></Section>
      <Section title={t("look")}>
        <LookSwitch a={a} />
      </Section>
      {look === "hand" && (
        <Section title={t("fillStyleDefault")}>
          <FillStylePicker value={docFillStyle(doc)} own={doc.fillStyle} onChange={(v) => a.apply((d) => ops.setDocProp(d, "fillStyle", v === "hachure" ? undefined : v))} />
          <p className="wm-hint">{t("fillStyleHint")}</p>
        </Section>
      )}
      <Section title={t("theme")}><ThemePicker a={a} /></Section>
      <Section title={t("structure")}>
        <div className="wm-struct-grid wm-struct-grid-panel">
          {(["map", "logic", "org", "tree"] as Structure[]).map((s) => (
            <button key={s} className={"wm-card" + (s === st ? " wm-active" : "")} onClick={() => a.apply((d) => ops.setDocProp({ ...d, root: { ...d.root, structure: undefined } }, "structure", s))}>
              <StructureIcon s={s} />
              <span>{t(`structure.${s}`)}</span>
            </button>
          ))}
        </div>
      </Section>
      <div className="wm-row">
        <button className="wm-btn" onClick={() => a.apply((d) => ops.setAllCollapsed(d, false, 0))}>
          {t("expandAll")}
        </button>
        <button className="wm-btn" onClick={() => a.apply((d) => ops.setAllCollapsed(d, true, 1))}>
          {t("collapseAll")}
        </button>
      </div>
      <p className="wm-stats">{langIsZh() ? `共 ${total} 个主题` : `${total} topics`}</p>
    </fieldset>
  );
}
