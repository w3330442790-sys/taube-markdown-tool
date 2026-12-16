import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createRequire } from 'node:module';

async function loadView(wrapper=false) {
 const result=await build({entryPoints:[wrapper?'vendor/personal-mindmap/vendor/gogoga/src/view.ts':'vendor/personal-mindmap/src/obsidian/view.ts'],bundle:true,write:false,platform:'node',format:'cjs',plugins:[{name:'host-test-shim',setup(build){
 build.onResolve({filter:/^obsidian$/},()=>({path:'obsidian',namespace:'shim'}));
 build.onLoad({filter:/.*/,namespace:'shim'},()=>({contents:`
 export class Notice { static messages=[]; constructor(message){Notice.messages.push(message);} }
 export class Scope { register(){} }
 export class TextFileView { constructor(leaf){this.leaf=leaf;this.app=leaf.app;this.file=leaf.file;this.scope={};this.data='';this.contentEl={};} async onClose(){} async onUnloadFile(){} setEphemeralState(){} }
 export class WorkspaceLeaf {} export class Modal {} export class Component { load(){} unload(){} }
 export class FuzzySuggestModal {} export const Platform={isDesktopApp:false};
 export class TFile {} export const MarkdownRenderer={render(){}};export function finishRenderMath(){} export function renderMath(){} export const moment={locale(){return 'en';}};
 `}));
 build.onResolve({filter:/^(react|react-dom\/client)$/},args=>({path:args.path,namespace:'react-shim'}));
 build.onLoad({filter:/.*/,namespace:'react-shim'},()=>({contents:'export function createElement(){};export function createRoot(){return {render(){},unmount(){}}}'}));
 build.onResolve({filter:/webview\/src\/(App|RichTopic)$/},args=>({path:args.path,namespace:'app-shim'}));
 build.onLoad({filter:/.*/,namespace:'app-shim'},()=>({contents:'export function App(){};export function registerRichRenderer(){return ()=>{}}'}));
 }}]});
 const mod={exports:{}};
 new Function('require','module','exports',result.outputFiles[0].text)(createRequire(import.meta.url),mod,mod.exports);
 const Base=wrapper?(mod.exports as any).MindMapView:(mod.exports as any).WmindView;
 return class extends Base {
  constructor(...args:any[]){super(...args);}
  mount(){this.root={unmount(){}};}
  receive(message:unknown){return this.onMessage(message);}
  get local(){return this.lastText;}
  get conflicted(){return this.conflict;}
  get doc(){return this.currentDoc;}
  events:any[]=[];
  emit(message:unknown){this.events.push(message);}
 };
}
const valid=(text:string,version=1)=>JSON.stringify({version,root:{id:'root',text}});
test('remounting the Markdown mindmap discards old header actions',async()=>{
 const View=await loadView(true);
 const view:any=new View({app:{scope:{}}},{});
 const buttons=new Set<object>();
 view.addAction=()=>{
  const action={classList:{add(){}},ownerDocument:{createElement:()=>({})},appendChild(){},remove(){buttons.delete(action);}};
  buttons.add(action);
  return action;
 };
 for(let repeat=0;repeat<5;repeat++){
  view.addMarkdownActions();
  assert.equal(buttons.size,2);
  view.clear();
  assert.equal(buttons.size,0);
 }
});
async function fixture(source=valid('A'),options:{echo?:boolean; external?:string; markdown?:boolean; wrapper?:boolean}={}) {
 const View=await loadView(options.wrapper);let disk=source;
 const copies:{path:string;text:string}[]=[];
 let view:any;
 const file=options.markdown?{path:'note.md',basename:'note',extension:'md'}:{path:'map.wmind',basename:'map',extension:'wmind'};
 const app={scope:{},vault:{async process(_file:unknown,transform:(disk:string)=>string){disk=transform(options.external??disk);if(options.echo)view.setViewData(disk,false);},async create(path:string,text:string){copies.push({path,text});return {path};}},fileManager:{async getAvailablePathForAttachment(name:string){return name;}}};
 const maps=new Map<string,any>();
 const plugin={markdownMaps:{get(path:string){return maps.get(path);},async set(path:string,record:unknown){maps.set(path,structuredClone(record));}},rootRule(){return {};},isLocked(){return false;},getViewport(){},rememberViewport(){},setLocked(){}};
 view=new View({app,file},plugin);view.setViewData(source,true);
 return {view,copies,maps,disk:()=>disk};
}

test('Markdown mindmap text edits synchronize without new markers, whitespace or source-only changes',async()=>{
 for(const nl of ['\n','\r\n']) {
  const source=['---','custom: kept','---','# Root','','* First','  annotated paragraph','* Second','  other paragraph',''].join(nl);
  const {view,disk}=await fixture(source,{markdown:true});
  const doc=structuredClone(view.doc);doc.root.children[0].text='Changed';doc.root.children[0].style={fill:'#ff0000'};
  await view.receive({type:'edit',text:JSON.stringify(doc)});
  assert.equal(disk(),source.replace('* First','* Changed'));
  assert.equal(view.doc.root.children[0].text,'Changed');
  assert.deepEqual(view.doc.root.children[0].style,{fill:'#ff0000'});
  view.clear();view.setViewData(disk(),true);
  assert.equal(view.doc.root.children[0].text,'Changed');
  assert.deepEqual(view.doc.root.children[0].style,{fill:'#ff0000'});
  const external=disk().replace('* Changed','* Manually edited');
  view.setViewData(external,false);assert.equal(view.doc.root.children[0].text,'Manually edited');
 }
});

test('inline red and bold plus a graph-only link survive save, view switch and reopen',async()=>{
 const source='# Root\n- 前文重点后文\n- 另一节点\n';
 const {view,disk,maps}=await fixture(source,{markdown:true,wrapper:true,echo:true});
 const edited=structuredClone(view.doc);
 const [first,second]=edited.root.children;
 first.text='前文**<span style="color:#dc2626">重点</span>**后文';
 edited.relationships=[{id:'relation01',from:first.id,to:second.id,text:'联系'}];
 const edit=view.receive({type:'edit',text:JSON.stringify(edited)});
 await view.onUnloadFile(view.file);
 await edit;
 assert.equal(disk(),source.replace('前文重点后文',first.text));
 assert.deepEqual(maps.get('note.md').doc.relationships,edited.relationships);
 view.clear();
 view.setViewData(disk(),true);
 await view.receive({type:'ready'});
 assert.equal(view.doc.root.children[0].text,first.text);
 assert.deepEqual(view.doc.relationships,edited.relationships);
});

test('ready repairs old managed quote gaps once and later edits preserve the repaired source',async()=>{
 const source='# Root\n正文\n\n> 引用\n';
 const {view,disk,maps}=await fixture(source,{markdown:true});
 maps.set('note.md',{source,doc:structuredClone(view.doc)});
 view.setViewData(source,true);
 await view.receive({type:'ready'});
 assert.equal(disk(),'# Root\n正文\n> 引用\n');
 assert.equal(maps.get('note.md').legacySource,source);
 assert.equal(maps.get('note.md').quoteGapRepair,1);
 const next=structuredClone(view.doc);next.root.note=next.root.note.replace('正文','修改正文');
 await view.receive({type:'edit',text:JSON.stringify(next)});
 assert.equal(disk(),'# Root\n修改正文\n> 引用\n');
 const userSource='# Root\n修改正文\n\n> 引用\n';
 view.setViewData(userSource,false);
 await view.receive({type:'ready'});
 assert.equal(view.local,userSource,'later user-authored formatting is not repeatedly cleaned');
});

test('closing immediately after an edit flushes the queued Markdown update before unloading',async()=>{
 const source='# Root\n- A\n';const {view,disk}=await fixture(source,{markdown:true});
 const doc=structuredClone(view.doc);doc.root.children[0].text='B';
 const edit=view.receive({type:'edit',text:JSON.stringify(doc)});
 await view.onUnloadFile(view.file);await edit;
 assert.equal(disk(),'# Root\n- B\n');
});

test('failed metadata saves keep source intact, retry, and preserve full graph on close',async()=>{
 const source='# Root\n- A\n';const {view,disk,copies,maps}=await fixture(source,{markdown:true});
 const store=view.fusionPlugin.markdownMaps,write=store.set.bind(store);
 store.set=async()=>{throw Error('disk');};
 const doc=structuredClone(view.doc);doc.root.children[0].style={fill:'red'};
 await view.receive({type:'edit',text:JSON.stringify(doc)});
 assert.equal(disk(),source);assert.equal(view.doc.root.children[0].style.fill,'red');
 await view.refreshFromSettings();assert.equal(view.doc.root.children[0].style.fill,'red');
 await view.onUnloadFile(view.file);assert.equal(copies.length,1);
 assert.match(copies[0].path,/\.wmind$/);assert.equal(JSON.parse(copies[0].text).root.children[0].style.fill,'red');
 store.set=write;await view.save();assert.equal(maps.get('note.md').doc.root.children[0].style.fill,'red');
});

test('external source refresh cannot discard a pending graph-only edit after metadata failure',async()=>{
 const source='# Root\n- A\n';const {view,copies}=await fixture(source,{markdown:true});
 view.fusionPlugin.markdownMaps.set=async()=>{throw Error('disk');};
 const doc=structuredClone(view.doc);doc.root.children[0].style={fill:'red'};
 await view.receive({type:'edit',text:JSON.stringify(doc)});
 view.setViewData(source+'- B\n',false);
 assert.equal(view.doc.root.children[0].style.fill,'red');
 await view.onUnloadFile(view.file);
 assert.equal(JSON.parse(copies[0].text).root.children[0].style.fill,'red');
});

test('queued edits from an old file cannot write into a new file in the same pane',async()=>{
 const {view,disk}=await fixture(valid('A'));
 const task=view.receive({type:'edit',text:valid('old edit')});
 view.clear();view.file={path:'other.wmind',extension:'wmind',basename:'other'};view.setViewData(valid('other'),true);
 await task;assert.equal(view.doc.root.text,'other');assert.equal(disk(),valid('A'));
});

test('own Vault.process echoes do not create a conflict or rewind queued edits',async()=>{
 const {view,disk}=await fixture(valid('A'),{echo:true});
 await view.receive({type:'edit',text:valid('B')});
 assert.equal(view.conflicted,false);
 assert.equal(disk(),valid('B'));
 await view.receive({type:'edit',text:valid('C')});
 assert.equal(disk(),valid('C'));
});

test('future-version and invalid source remain unwritable even for a forged edit',async()=>{
 for(const source of [valid('future',999),'broken json']) {
  const {view,disk}=await fixture(source);
  await view.receive({type:'edit',text:valid('replacement')});
  assert.equal(disk(),source);
  assert.equal(view.local,source);
 }
});

test('conflicts preserve external disk and automatically create local recovery before unload',async()=>{
 const {view,copies,disk}=await fixture(valid('A'),{external:valid('external')});
 await view.receive({type:'edit',text:valid('local')});
 assert.equal(view.conflicted,true);
 assert.equal(copies.length,1);
 assert.equal(copies[0].text,valid('local'));
 await view.onUnloadFile(view.file);
 assert.equal(copies.length,1);
});

test('older queued self echoes cannot conflict with a newer local snapshot',async()=>{
 const {view,disk}=await fixture(valid('A'),{echo:true});
 await Promise.all([view.receive({type:'edit',text:valid('B')}),view.receive({type:'edit',text:valid('C')})]);
 assert.equal(view.conflicted,false);
 assert.equal(disk(),valid('C'));
 assert.equal(view.local,valid('C'));
});

test('source navigation handles hidden and floating siblings using source lines',async()=>{
 const {view}=await fixture();
 view.file={path:'note.md',basename:'note',extension:'md'};
 view.setViewData('# Root\n\n- Secret %%hide%%\n- Free %%float x=20 y=30%%\n- Visible\n',true);
 const visible=view.doc.root.children.find((node:any)=>node.text==='Visible');
 view.selected=[visible.id];
 assert.equal(view.selectedPath(),'1');
 view.selectPath('0');
 assert.equal(view.events.at(-1).ids[0],view.doc.floating[0].id);
});

test('heading and block subpaths resolve topic IDs rather than numeric tree paths',async()=>{
 const {view}=await fixture();
 view.file={path:'note.md',basename:'note',extension:'md'};
 view.setViewData('# Root\n\n## Heading\n\n- Linked ^known\n',true);
 const heading=view.doc.root.children[0], list=heading.children[0];
 view.revealSubpath('#Heading');assert.equal(view.events.at(-1).ids[0],heading.id);
 view.revealSubpath('#^known');assert.equal(view.events.at(-1).ids[0],list.id);
});


test('copying a list-topic link persists a real Obsidian block ID',async()=>{
 let copied='';
 const original=Object.getOwnPropertyDescriptor(globalThis,'navigator');
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{clipboard:{async writeText(text:string){copied=text;}}}});
 try {
  const {view,disk}=await fixture('# Root\n\n- List topic\n',{markdown:true,wrapper:true});
  view.selected=[view.doc.root.children[0].id];
  await view.copySelectedNodeLink();
  const block=view.doc.root.children[0].blockId;
  assert.ok(block);
  assert.match(disk(),new RegExp('\\^'+block));
  assert.equal(copied,`[[note#^${block}]]`);
 } finally {if(original)Object.defineProperty(globalThis,'navigator',original);}
});

test('deferred autosave cannot discard dirty local edits on an external refresh',async()=>{
 const {view,copies}=await fixture(valid('A'));
 view.fusionPlugin.settings={saveImmediately:false};view.requestSave=()=>{};
 await view.receive({type:'edit',text:valid('local')});
 view.setViewData(valid('external'),false);
 assert.equal(view.local,valid('local'));
 assert.equal(view.conflicted,true);
 await view.onUnloadFile(view.file);
 assert.equal(copies[0].text,valid('local'));
});

test('Markdown opening anchor waits for canvas readiness and aligns the owning topic',async()=>{
 const source='# Root\n\n- Parent\n  - Child\n    child explanation\n- Other\n';
 const {view,disk}=await fixture(source,{markdown:true,wrapper:true});
 view.revealLine(4,'note.md');
 assert.equal(view.events.some((event:any)=>event.type==='select'),false);
 await view.receive({type:'ready'});
 const child=view.doc.root.children[0].children[0];
 assert.deepEqual(view.events.filter((event:any)=>event.type==='select'),[{type:'select',ids:[child.id],align:'center'}]);
 assert.equal(disk(),source);
});

test('cross-document navigation expands only the current target after the canvas is ready', async () => {
 const {view}=await fixture('# Root\n\n## 分支\n\n- Linked ^known\n',{markdown:true,wrapper:true});
 const heading=view.doc.root.children[0], linked=heading.children[0];
 let current=true;
 view.revealLinkedSubpath('#^known','note.md',()=>current);
 assert.equal(view.events.some(event=>event.type==='select'),false);
 current=false;
 await view.receive({type:'ready'});
 assert.equal(view.events.some(event=>event.type==='select'),false);
 view.revealLinkedSubpath('#'+encodeURIComponent('分支'),'note.md',()=>true);
 assert.deepEqual(view.events.at(-1),{type:'select',ids:[heading.id],align:'center'});
 view.revealLinkedSubpath('#^known','note.md',()=>true);
 assert.deepEqual(view.events.at(-1),{type:'select',ids:[linked.id],align:'center'});
 const count=view.events.length;
 view.revealLinkedSubpath('#^unknown','note.md',()=>true);
 view.revealLinkedSubpath('#^known','elsewhere.md',()=>true);
 assert.equal(view.events.length,count);
});
