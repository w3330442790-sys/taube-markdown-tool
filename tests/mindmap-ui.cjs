const {chromium}=require('playwright');
const http=require('node:http'),fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../artifacts/harness');
fs.mkdirSync(root,{recursive:true});
const fixture={version:1,root:{id:'root',text:'融合 Mindmap 验证',children:[
  {id:'branch',text:'学习分支',children:[{id:'high',text:'考点 ==关键答案== 与 **加粗**'},{id:'answer',text:'隐藏答案',markers:['🙈'],note:'答案备注',labels:['答案标签'],children:[{id:'detail',text:'解析内容'}]}]},
  {id:'edit',text:'苹果、香蕉，梨'}, {id:'task',text:'[ ] 待完成事项'},
  {id:'image',text:'![样例](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF1kAAAAASUVORK5CYII=)'},
  {id:'notes',text:'备注示例',note:'**备注正文**',callout:'可见标注'},
  {id:'question',text:'一道选择题',children:[{id:'correct',text:'[x] 正确选项',children:[{id:'explain',text:'解题思路'}]},{id:'wrong',text:'[ ] 干扰选项'}]}
]},relationships:[{id:'rel1',from:'branch',to:'edit',text:'关联'}]};
const results=[],errors=[];
const server=http.createServer((req,res)=>{
 const url=new URL(req.url,'http://localhost');const f=path.resolve(root,'.'+decodeURIComponent(url.pathname==='/'?'/index.html':url.pathname));
 if(!f.startsWith(root+path.sep))return res.writeHead(403).end();
 fs.readFile(f,(e,b)=>{if(e)return res.writeHead(404).end();res.setHeader('Content-Type',f.endsWith('.html')?'text/html':f.endsWith('.css')?'text/css':f.endsWith('.js')?'text/javascript':'application/octet-stream');res.end(b);});
});
async function command(page,c){await page.evaluate(c=>window.postMessage({type:'command',command:c},'*'),c);await page.waitForTimeout(100);}
async function check(name,fn){await fn();results.push(name);console.log('PASS '+name);}
(async()=>{
 await require('esbuild').build({entryPoints:[path.resolve(__dirname,'mindmap-ui-entry.tsx')],bundle:true,outfile:path.join(root,'app.js'),format:'iife',jsx:'automatic',loader:{'.woff2':'dataurl'},define:{'process.env.NODE_ENV':'"production"'},logLevel:'silent'});
 fs.writeFileSync(path.join(root,'index.html'),'<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>');
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const browser=await chromium.launch({executablePath:process.env.BROWSER_PATH||'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',headless:true});
 try{
 const page=await browser.newPage({viewport:{width:1450,height:980},hasTouch:true});
 page.setDefaultTimeout(8000);
 page.on('pageerror',e=>errors.push(e.message));
 await page.addInitScript(fixture=>{
   window.__testDoc=fixture;window.__testMessages=[];
   window.__testHost={editorSettings:{toolbarPosition:new URLSearchParams(location.search).get('toolbar')||'top'},post(m){window.__testMessages.push(m);if(m.type==='ready')setTimeout(()=>window.postMessage({type:'init',text:JSON.stringify(window.__testDoc),lang:'zh-CN',fileName:'测试脑图',host:'obsidian'},'*'),0);else if(m.type==='edit')window.__testDoc=JSON.parse(m.text);},onViewState(state){window.__testViewState=state;},subscribe(handler){const listener=event=>handler(event.data);window.addEventListener('message',listener);return()=>window.removeEventListener('message',listener);},listLinkTargets(query){return ['测试笔记','参考资料','临床复习'].filter(name=>name.includes(query));},saveBinary:async(name)=>'attachments/'+name,editNote(text,onCommit,readOnly){window.__noteReadOnly=readOnly;if(!readOnly)onCommit('**弹窗编辑的备注**');},pickNote:async()=>'参考资料'};
 },fixture);
 await page.goto(`http://127.0.0.1:${server.address().port}/`);
 await page.locator('[data-id="root"]').first().waitFor();
 await check('Markdown marks update the canvas without editing its document',async()=>{
   const source=await page.evaluate(()=>JSON.stringify(window.__testDoc));
   const labels=page.locator('[data-id="edit"] .wm-rich-topic');
   await page.evaluate(()=>window.postMessage({type:'textMarks',topics:[{
     id:'edit',text:'苹果、香蕉，梨',marks:[{from:0,to:2,text:'苹果',format:'text-color',color:'#dc2626'},{from:3,to:5,text:'香蕉',format:'bold'}],
   }]},'*'));
   await labels.locator('span[style*="220, 38, 38"]').filter({hasText:'苹果'}).waitFor({state:'attached'});
   assert.equal(await labels.locator('strong').textContent(),'香蕉');
   await page.evaluate(()=>window.postMessage({type:'textMarks',topics:[]},'*'));
   await labels.waitFor({state:'detached'});
   assert.equal(await page.evaluate(()=>JSON.stringify(window.__testDoc)),source);
 });
 await check('tablet primary search and cloze stay visible without dragging the long toolbar',async()=>{
   await page.setViewportSize({width:768,height:1024});
   for(let n=0;n<7;n++)await command(page,'zoomOut');
   await command(page,'collapseAll');
   const sourceBeforeSearch=await page.evaluate(()=>JSON.stringify(window.__testDoc));
   for(const label of ['查找','隐藏挖孔内容']){
     const button=page.locator('.wm-toolbar-primary').getByTitle(label,{exact:true});
     assert.equal(await button.count(),1);const b=await button.boundingBox();assert.ok(b.x>=0&&b.x+b.width<=768&&b.height>=40);
   }
   await page.locator('.wm-toolbar').evaluate(el=>el.scrollLeft=el.scrollWidth);
   await page.locator('.wm-toolbar-primary').getByRole('button',{name:'查找',exact:true}).tap();
   await page.getByLabel('查找脑图节点').fill('答案');
   await page.locator('.wm-search-result').nth(1).waitFor();
   const result=page.locator('.wm-search-result').last();const id=await result.getAttribute('data-topic-id');await result.tap();
   await page.waitForFunction(id=>window.__testViewState.selection.includes(id),id);
   await page.waitForFunction(()=>window.__testViewState.viewport.k>=0.8);
   assert.equal(await page.evaluate(()=>JSON.stringify(window.__testDoc)),sourceBeforeSearch,'search expansion must not write the document');
   assert.ok((await page.locator('.wm-search').boundingBox()).width<=752);
   await page.getByTitle('关闭 (Esc)',{exact:true}).click();
   await command(page,'collapseAll');
   assert.equal(await page.locator('.wm-topic[data-id="high"]').count(),0,'explicit folding must override temporary search expansion');
   await page.locator('.wm-toolbar').evaluate(el=>el.scrollLeft=0);
   await page.setViewportSize({width:1450,height:980});await command(page,'fit');
   await command(page,'expandAll');
 });

 await check('Markdown handoff centers a collapsed descendant without writing the map',async()=>{
   await command(page,'collapseAll');
   await command(page,'zoomOut');
   const zoomBefore=await page.evaluate(()=>window.__testViewState.viewport.k);
   const before=await page.evaluate(()=>JSON.stringify(window.__testDoc));
   await page.evaluate(()=>window.postMessage({type:'select',ids:['detail'],align:'center'},'*'));
   const node=page.locator('.wm-topic[data-id="detail"]');
   await node.waitFor();
   await page.waitForFunction(()=>{
     const target=document.querySelector('.wm-topic[data-id="detail"]')?.getBoundingClientRect();
     const canvas=document.querySelector('.wm-canvas')?.getBoundingClientRect();
     return target&&canvas&&Math.abs(target.x+target.width/2-canvas.x-canvas.width/2)<8
       &&Math.abs(target.y+target.height/2-canvas.y-canvas.height/2)<8;
   });
   assert.equal(await page.evaluate(()=>window.__testViewState.selection[0]),'detail');
   assert.equal(await page.evaluate(()=>window.__testViewState.viewport.k),zoomBefore);
   assert.equal(await page.evaluate(()=>JSON.stringify(window.__testDoc)),before);
   await command(page,'expandAll');
 });
 await check('loads original primary canvas and rich nodes',async()=>{const count=node=>1+(node.children??[]).reduce((sum,c)=>sum+count(c),0);assert.equal(await page.locator('.wm-topic[data-kind="topic"]').count(),count(fixture.root));assert.ok(await page.locator('strong').count());assert.equal(await page.locator('.wm-rich-topic img').count(),1);});
 const touchSession=await page.context().newCDPSession(page);
 async function swipe(x,y,dx,dy=0){
   await touchSession.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
   for(let i=1;i<=6;i++)await touchSession.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+dx*i/6,y:y+dy*i/6}]});
   await touchSession.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
   await page.waitForTimeout(80);
 }
 await check('tablet canvas opts out of host sidebar swipes',async()=>{
   await page.setViewportSize({width:1280,height:800});await command(page,'fit');
   // Model the host recognizer at document capture: stopping bubbling is too late.
   await page.evaluate(()=>{window.__sidebarSwipes=0;document.addEventListener('touchstart',event=>{if(!event.target.closest('[data-ignore-swipe]'))window.__sidebarSwipes++;},true);});
   const box=await page.locator('.wm-canvas').boundingBox();
   const before=await page.evaluate(()=>window.__testViewState.viewport);
   await swipe(box.x+box.width/2,box.y+box.height-40,80);
   assert.equal(await page.evaluate(()=>window.__sidebarSwipes),0);
   assert.ok((await page.evaluate(()=>window.__testViewState.viewport.x))>before.x+60);
   await swipe(box.x+box.width/2,box.y+box.height-40,-80);
 });
 await check('tablet reading mode pans from topics without editing the document',async()=>{
   await command(page,'toggleLock');
   const source=await page.evaluate(()=>JSON.stringify(window.__testDoc));
   const before=await page.evaluate(()=>window.__testViewState.viewport);
   const box=await page.locator('.wm-topic[data-id="edit"]').boundingBox();
   await swipe(box.x+box.width/2,box.y+box.height/2,90,25);
   const after=await page.evaluate(()=>window.__testViewState.viewport);
   assert.ok(after.x>before.x+70,'dragging a locked topic should pan the canvas');
   assert.ok(after.y>before.y+15);
   assert.equal(await page.evaluate(()=>JSON.stringify(window.__testDoc)),source);
   assert.equal(await page.evaluate(()=>window.__sidebarSwipes),0);
   const canvas=await page.locator('.wm-canvas').boundingBox();
   const x=canvas.x+canvas.width/2,y=canvas.y+canvas.height-80;
   await touchSession.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{id:1,x:x-40,y},{id:2,x:x+40,y}]});
   await touchSession.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{id:1,x:x-80,y},{id:2,x:x+80,y}]});
   await touchSession.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
   await page.waitForFunction(k=>window.__testViewState.viewport.k>k*1.5,after.k);
   assert.equal(await page.evaluate(()=>JSON.stringify(window.__testDoc)),source);
   assert.equal(await page.evaluate(()=>window.__sidebarSwipes),0);
   await command(page,'toggleLock');await page.setViewportSize({width:1450,height:980});await command(page,'fit');
 });
 await check('cloze button masks highlights in the primary canvas',async()=>{
   const tb=page.locator('.wm-toolbar-shell');
   const cloze=tb.getByRole('button',{name:'挖孔',exact:true});
   assert.equal(await cloze.count(),1);
   await cloze.click();
   const hidden=page.locator('.wm-topic[data-id="high"] span[style*="visibility: hidden"]');
   assert.ok((await hidden.count())>0);
   await cloze.click();
   assert.equal(await hidden.count(),0);
 });
 await check('Weilanx toolbar preserves actions and exposes theme style menu',async()=>{
   const tb=page.locator('.wm-toolbar');
   for(const title of ['主题 (Enter)','子主题 (Tab)','联系线','概括','外框','结构','主题风格','导出','大纲','格式']) assert.equal(await tb.locator(`button[title="${title}"]`).count(),1);
   assert.ok((await tb.boundingBox()).y<80);
   const before=await page.evaluate(()=>window.__testDoc.theme);
   await tb.getByRole('button',{name:'主题风格',exact:true}).click();
   const cards=tb.locator('.wm-theme-group .wm-theme-grid button');assert.equal(await cards.count(),8);
   const more=tb.locator('.wm-theme-more');assert.equal(await more.getAttribute('open'),null);
   await more.locator('summary').click();await more.getByRole('button',{name:'经典',exact:true}).waitFor();
   await more.locator('summary').click();
   await cards.nth(1).click();assert.notEqual(await page.evaluate(()=>window.__testDoc.theme),before);
   await command(page,'undo');
 });
 await check('whole-map shape panel updates all topics in one undo step',async()=>{
   await page.evaluate(()=>window.postMessage({type:'select',ids:['root']},'*'));
   if(!await page.getByLabel('形状应用范围').count())await page.locator('.wm-toolbar button[title="格式"]').click();
   await page.getByLabel('形状应用范围').selectOption('all');
   const before=await page.evaluate(()=>JSON.stringify(window.__testDoc));
   await page.getByRole('button',{name:'整张导图: 椭圆',exact:true}).click();
   assert.equal(await page.evaluate(()=>window.__testDoc.nodeShape),'ellipse');
   assert.ok(await page.evaluate(()=>{const visit=n=>n.style?.shape==='ellipse'&&(n.children??[]).every(visit);return visit(window.__testDoc.root);}));
   await command(page,'undo');assert.equal(await page.evaluate(()=>JSON.stringify(window.__testDoc)),before);
   await command(page,'redo');assert.equal(await page.evaluate(()=>window.__testDoc.nodeShape),'ellipse');
   await page.getByRole('button',{name:'恢复主题默认形状',exact:true}).click();assert.equal(await page.evaluate(()=>window.__testDoc.nodeShape),undefined);
   await command(page,'undo');await command(page,'undo');
   await page.getByRole('button',{name:'画布',exact:true}).click();
   await page.getByRole('button',{name:'整张导图: 胶囊',exact:true}).click();assert.equal(await page.evaluate(()=>window.__testDoc.nodeShape),'capsule');
   await command(page,'undo');
 });
 await check('primary editor adds child and supports undo/redo',async()=>{
   await page.evaluate(()=>window.postMessage({type:'select',ids:['edit']},'*'));await command(page,'addChild');
   await page.keyboard.type('新增节点');await page.keyboard.press('Enter');
   await page.waitForFunction(()=>window.__testDoc.root.children.find(n=>n.id==='edit').children?.[0]?.text==='新增节点');
   await command(page,'undo');assert.notEqual(await page.evaluate(()=>window.__testDoc.root.children.find(n=>n.id==='edit').children[0].text),'新增节点');
   await command(page,'undo');assert.ok(!(await page.evaluate(()=>window.__testDoc.root.children.find(n=>n.id==='edit').children?.length)));
   await command(page,'redo');await command(page,'redo');assert.equal(await page.evaluate(()=>window.__testDoc.root.children.find(n=>n.id==='edit').children[0].text),'新增节点');
 });
 await check('study mode masks answers without source mutation',async()=>{
   const before=await page.evaluate(()=>JSON.stringify(window.__testDoc));
   await command(page,'toggleStudy');
   assert.ok(await page.locator('[data-id="answer"] [data-kind="reveal"]').count());
   assert.equal(await page.locator('[data-id="high"] mark > span').evaluate(e=>getComputedStyle(e).visibility),'hidden');
   assert.equal(await page.evaluate(()=>JSON.stringify(window.__testDoc)),before);
   assert.match(await page.locator('.wm-topic[data-id="correct"]').textContent(),/\[ \] 正确选项/);assert.equal(await page.locator('[data-id="explain"]').count(),0);
   await page.locator('[data-id="question"] [data-kind="reveal"]').click();
   assert.equal(await page.locator('[data-id="explain"]').count(),1);assert.equal(await page.evaluate(()=>JSON.stringify(window.__testDoc)),before);
   await command(page,'toggleStudy');
 });
 await check('locked view can fold branches without saving their collapse state',async()=>{
   await page.evaluate(()=>window.postMessage({type:'select',ids:['branch']},'*'));const before=await page.evaluate(()=>JSON.stringify(window.__testDoc));
   await command(page,'toggleLock');await command(page,'fold');assert.equal(await page.locator('.wm-topic[data-id="high"]').count(),0);
   await command(page,'fold');assert.equal(await page.locator('.wm-topic[data-id="high"]').count(),1);assert.equal(await page.evaluate(()=>JSON.stringify(window.__testDoc)),before);await command(page,'toggleLock');
 });
 await check('lock prevents edits and undo',async()=>{
   const before=await page.evaluate(()=>JSON.stringify(window.__testDoc));await command(page,'toggleLock');await command(page,'deleteNode');await command(page,'undo');
   assert.equal(await page.evaluate(()=>JSON.stringify(window.__testDoc)),before);await command(page,'toggleLock');
 });
 await check('focus branch projects view without deleting other branches',async()=>{
   await page.evaluate(()=>window.postMessage({type:'select',ids:['branch']},'*'));await command(page,'focusBranch');
   assert.equal(await page.locator('.wm-topic[data-id="edit"]').count(),0);assert.equal(await page.evaluate(()=>window.__testDoc.root.children.length),fixture.root.children.length);
   await command(page,'exitFocus');assert.equal(await page.locator('.wm-topic[data-id="edit"]').count(),1);
 });
 await check('SVG export emits real exported document',async()=>{
   await command(page,'exportSvg');await page.waitForFunction(()=>window.__testMessages.some(m=>m.type==='export'&&m.format==='svg'));
   const exported=await page.evaluate(()=>window.__testMessages.filter(m=>m.type==='export'&&m.format==='svg').at(-1));
   assert.match(exported.data,/<svg/);assert.match(exported.data,/data:image\/png;base64/);
 });
 await check('PNG export emits a raster image rather than only an SVG wrapper',async()=>{
   await command(page,'export');await page.waitForFunction(()=>window.__testMessages.some(m=>m.type==='export'&&m.format==='png'));
   const png=await page.evaluate(()=>window.__testMessages.filter(m=>m.type==='export'&&m.format==='png').at(-1).data);assert.ok(png.startsWith('iVBORw0KGgo'));
 });
 await check('mindmap PDF covers the same bounds regardless of viewport zoom',async()=>{
   const getPdf=async count=>{
     await command(page,'exportPdf');
     await page.waitForFunction(count=>window.__testMessages.filter(m=>m.type==='export'&&m.format==='pdf').length===count,count);
     const data=await page.evaluate(()=>window.__testMessages.filter(m=>m.type==='export'&&m.format==='pdf').at(-1).data);
     return Buffer.from(data,'base64').toString('latin1');
   };
   const first=await getPdf(1);
   await command(page,'zoomIn');await command(page,'zoomIn');
   const zoomed=await getPdf(2);
   assert.match(zoomed,/^%PDF-1\.4/);
   assert.equal(zoomed.match(/\/MediaBox \[[^\]]+\]/)?.[0],first.match(/\/MediaBox \[[^\]]+\]/)?.[0]);
   await command(page,'fit');
 });
 await check('node images open a full-size preview',async()=>{
   await page.locator('.wm-topic[data-id="image"] img').dblclick();await page.locator('dialog.wm-image-lightbox').waitFor();await page.keyboard.press('Escape');await page.waitForFunction(()=>!document.querySelector('dialog.wm-image-lightbox'));
 });
 await check('docked outline can be toggled beside the canvas',async()=>{
   await command(page,'toggleOutline');await page.getByLabel('大纲面板',{exact:true}).waitFor();assert.ok(await page.locator('.wm-canvas').isVisible());await command(page,'toggleOutline');assert.equal(await page.getByLabel('大纲面板',{exact:true}).count(),0);
 });
 await check('outline selection opens the toolbar without right-click and applies the default red',async()=>{
   await command(page,'toggleOutline');await page.getByLabel('大纲面板',{exact:true}).waitFor();
   const index=await page.locator('textarea.wm-otext').evaluateAll((nodes,needle)=>nodes.findIndex(node=>node.value.includes(needle)),'苹果');
   assert.ok(index>=0);
   const editor=page.locator('textarea.wm-otext').nth(index);
   await editor.click();
   await editor.press('Home');await editor.press('Shift+ArrowRight');await editor.press('Shift+ArrowRight');
   const bar=page.getByRole('toolbar',{name:'选中文字格式'});await bar.waitFor();
   await bar.getByRole('button',{name:'应用上次颜色',exact:true}).click();
   await page.waitForFunction(()=>window.__testDoc.root.children.find(n=>n.id==='edit').textColors?.[0]?.color==='#dc2626');
   assert.equal(await editor.inputValue(),'苹果、香蕉，梨');
   assert.equal(await page.evaluate(()=>window.__testDoc.root.children.find(n=>n.id==='edit').text),'苹果、香蕉，梨');
   assert.equal(await bar.locator('.wm-topic-format-quick-color span').evaluate(el=>getComputedStyle(el).color),'rgb(220, 38, 38)');
   await page.keyboard.press('Escape');
   await bar.waitFor({state:'hidden'});
   await editor.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   assert.equal(await bar.count(),0);
   await page.locator('textarea.wm-otext').first().click();
   const color=await page.locator('.wm-outline span[style*="color"]').first().evaluate(el=>getComputedStyle(el).color);
   assert.equal(color,'rgb(220, 38, 38)');
   await command(page,'toggleOutline');
 });
 await check('double-click selects the entire canvas node and opens formatting without a right-click',async()=>{
   await page.locator('.wm-topic[data-id="edit"]').dblclick();
   const editor=page.getByLabel('topic text');
   await page.getByRole('toolbar',{name:'选中文字格式'}).waitFor();
   assert.ok(await editor.evaluate(el=>el.selectionStart===0&&el.selectionEnd===el.value.length&&el.value.length>0));
   await editor.press('ArrowRight');
   await page.getByRole('toolbar',{name:'选中文字格式'}).waitFor({state:'hidden'});
   await editor.press('Escape');
 });
 await check('display-only note cards resize and fold without mutating content',async()=>{
   const before=await page.evaluate(()=>JSON.stringify(window.__testDoc));await command(page,'toggleNotes');
   const handle=page.locator('.wm-topic[data-id="notes"] [data-kind="note-resize"]');await handle.scrollIntoViewIfNeeded();const box=await handle.boundingBox();
   await page.mouse.move(box.x+6,box.y+6);await page.mouse.down();await page.mouse.move(box.x+50,box.y+45,{steps:6});await page.mouse.up();
   await page.waitForFunction(()=>window.__testViewState.noteCards.notes?.w>320);
   await page.locator('.wm-topic[data-id="notes"] [data-kind="note-collapse"]').click();assert.equal(await page.locator('.wm-topic[data-id="notes"] [data-kind="note-card"]').count(),0);
   await page.locator('.wm-topic[data-id="notes"] [data-kind="note-icon"]').click();assert.equal(await page.locator('.wm-topic[data-id="notes"] [data-kind="note-card"]').count(),1);
   assert.equal(await page.evaluate(()=>JSON.stringify(window.__testDoc)),before);await command(page,'toggleNotes');
 });
 await check('hidden topics persist and can be shown then restored',async()=>{
   await page.locator('.wm-topic[data-id="task"]').click({button:'right'});await page.getByRole('button',{name:'隐藏分支',exact:true}).click();
   await page.waitForFunction(()=>window.__testDoc.root.children.find(n=>n.id==='task').hidden===true);assert.equal(await page.locator('.wm-topic[data-id="task"]').count(),0);
   await page.getByRole('button',{name:'显示隐藏节点',exact:true}).click();assert.equal(await page.locator('.wm-topic[data-id="task"]').getAttribute('opacity'),'0.45');
   await page.locator('.wm-topic[data-id="task"]').click({button:'right'});await page.getByRole('button',{name:'取消隐藏分支',exact:true}).click();await page.waitForFunction(()=>!window.__testDoc.root.children.find(n=>n.id==='task').hidden);
 });
 await check('Markdown link completion inserts a chosen vault note',async()=>{
   await page.evaluate(()=>window.postMessage({type:'select',ids:['edit']},'*'));await command(page,'editNode');
   const editor=page.getByLabel('topic text');await editor.fill('链接到 [[测');
   await page.getByRole('listbox',{name:'链接到笔记'}).waitFor();await editor.press('Enter');await editor.press('Enter');
   await page.waitForFunction(()=>window.__testDoc.root.children.find(n=>n.id==='edit').text==='链接到 [[测试笔记]]');
 });
 await check('floating canvas toolbar layers styles on selected text only and keeps graph links',async()=>{
   await page.evaluate(()=>window.postMessage({type:'select',ids:['edit']},'*'));await command(page,'editNode');
   const editor=page.getByLabel('topic text');
   await editor.fill('前文重点后文');
   await editor.press('Home');
   await editor.press('ArrowRight');await editor.press('ArrowRight');
   await editor.press('Shift+ArrowRight');await editor.press('Shift+ArrowRight');
   assert.deepEqual(await editor.evaluate(el=>[el.selectionStart,el.selectionEnd]),[2,4]);
   const bar=page.getByRole('toolbar',{name:'选中文字格式'});
   const bounds=await bar.boundingBox(),stage=await page.locator('.wm-stage').boundingBox();
   assert.ok(bounds.x>=stage.x&&bounds.y>=stage.y&&bounds.x+bounds.width<=stage.x+stage.width);
   const links=await page.evaluate(()=>window.__testDoc.relationships);
   await bar.getByRole('button',{name:'加粗',exact:true}).click();
   await page.waitForFunction(()=>document.querySelector('[aria-label="topic text"]').selectionStart===4);
   await bar.getByRole('button',{name:'斜体',exact:true}).click();
   await page.waitForFunction(()=>document.querySelector('[aria-label="topic text"]').selectionStart===8);
   await bar.getByRole('button',{name:'下划线',exact:true}).click();
   await page.waitForFunction(()=>document.querySelector('[aria-label="topic text"]').selectionStart===11);
   await bar.getByRole('button',{name:'文字颜色',exact:true}).click();
   await bar.getByRole('button',{name:'标蓝',exact:true}).click();
   assert.equal(await page.evaluate(()=>localStorage.getItem('wmind-last-inline-color')),'blue');
   await editor.press('Enter');
   const topic=page.locator('.wm-topic[data-id="edit"]');
   const styled=topic.locator('strong em u span').getByText('重点',{exact:true});
   await styled.waitFor();
   assert.match(await styled.getAttribute('style'),/rgb\(37, 99, 235\)/);
   assert.equal(await topic.locator('strong').textContent(),'重点');
   assert.equal(await topic.locator('.wm-rich-topic').textContent(),'前文重点后文');
   assert.deepEqual(await page.evaluate(()=>window.__testDoc.relationships),links);
   await topic.dblclick();
   await editor.fill('前文颜色后文');
   await editor.press('Home');
   await editor.press('ArrowRight');await editor.press('ArrowRight');
   await editor.press('Shift+ArrowRight');await editor.press('Shift+ArrowRight');
   const quickColor=bar.getByRole('button',{name:'应用上次颜色',exact:true});
   assert.equal(await quickColor.locator('span').evaluate(el=>getComputedStyle(el).borderBottomColor),'rgb(37, 99, 235)');
   await quickColor.click();
   await quickColor.click();
   assert.equal(await bar.getByRole('group',{name:'文字颜色'}).count(),0);
   await editor.press('Enter');
   const recolored=topic.locator('span[style*="color"]').getByText('颜色',{exact:true});
   await recolored.waitFor();
   assert.match(await recolored.getAttribute('style'),/rgb\(37, 99, 235\)/);
 });
 await check('note popover callback writes the selected note and notebook picker creates a link',async()=>{
   await page.locator('[data-id="notes"] [data-kind="note-icon"]').click();
   await page.waitForFunction(()=>window.__testDoc.root.children.find(n=>n.id==='notes').note==='**弹窗编辑的备注**');
   await command(page,'linkNote');await page.waitForFunction(()=>window.__testDoc.root.children.find(n=>n.id==='notes').link==='[[参考资料]]');
 });
 await check('pasted image saves attachment and appends Markdown to the selected note',async()=>{
   await page.evaluate(()=>{window.postMessage({type:'select',ids:['notes']},'*');});await page.waitForTimeout(60);
   await page.getByLabel('topic text').focus();
   await page.evaluate(()=>{const transfer=new DataTransfer();transfer.items.add(new File([new Uint8Array([1,2,3])],'paste.png',{type:'image/png'}));document.querySelector('[aria-label="topic text"]').dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,cancelable:true}));});
   await page.waitForFunction(()=>window.__testDoc.root.children.find(n=>n.id==='notes').note.includes('![[attachments/paste.png]]'));
   await page.locator('.wm-topic[data-id="notes"] [data-kind="note-card"]').waitFor({state:'attached'});
 });
 await check('inserting a table targets the chosen node and opens its note card',async()=>{
   await command(page,'flush');
   const target=page.locator('.wm-topic[data-id="detail"]');
   await target.click({button:'right'});
   await page.locator('.wm-ctx').getByRole('button',{name:'插入表格',exact:true}).click();
   await page.waitForFunction(()=>window.__testDoc.root.children[0].children[1].children[0].note.includes('| --- | --- |'));
   const card=target.locator('[data-kind="note-card"]');
   await card.waitFor({state:'attached'});
   assert.match(await card.locator('.wm-rich-topic').textContent(),/列 1/);
 });
 await check('autosave synchronization keeps typing active and flush commits before pane teardown',async()=>{
   await page.evaluate(()=>window.postMessage({type:'select',ids:['edit']},'*'));await command(page,'editNode');const editor=page.getByLabel('topic text');await editor.fill('尚未按回车的内容');await command(page,'syncPending');
   await page.waitForFunction(()=>window.__testDoc.root.children.find(n=>n.id==='edit').text==='尚未按回车的内容');assert.ok(await editor.evaluate(el=>el.classList.contains('wm-editing')));
   await command(page,'flush');assert.ok(!(await editor.evaluate(el=>el.classList.contains('wm-editing'))));
 });
 await check('summary context menu can convert a bracket into an editable branch',async()=>{
  await page.evaluate(()=>window.postMessage({type:'select',ids:['edit','task']},'*'));await command(page,'summary');
  await page.getByLabel('topic text').fill('总括');await page.getByLabel('topic text').press('Enter');
  await page.waitForFunction(()=>window.__testDoc.root.summaries.at(-1).text==='总括');
  const summaryId=await page.evaluate(()=>window.__testDoc.root.summaries.at(-1).id);
  const summary=page.locator(`.wm-topic[data-id="${summaryId}"]`);await summary.click({button:'right'});
  await page.locator('.wm-ctx').getByRole('button',{name:'概括转分支（可继续分点）',exact:true}).click();
  await page.waitForFunction(()=>window.__testDoc.root.children.some(n=>n.text==='总括'&&n.children?.some(c=>c.id==='edit')));
  await page.getByLabel('topic text').press('Enter');
  await command(page,'addChild');
  // addChild focuses the new inline editor on the next animation frame; typing
  // before that frame lands is a CI-only race.
  await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='topic text');
  await page.keyboard.type('复习分点');await page.keyboard.press('Enter');
  await page.waitForFunction(()=>window.__testDoc.root.children.some(n=>n.text==='总括'&&n.children?.some(c=>c.text==='复习分点')));
 });
 await check('relationship label opens an inline text editor',async()=>{
  const relId=await page.evaluate(()=>window.__testDoc.relationships[0].id);
  await page.locator(`[data-kind="rel"][data-id="${relId}"]`).first().dispatchEvent('dblclick',{bubbles:true,cancelable:true,button:0});
  const editor=page.getByLabel('topic text');await editor.waitFor();await editor.fill('促进');await editor.press('Enter');
  await page.waitForFunction(()=>window.__testDoc.relationships[0].text==='促进');
  assert.equal(await page.locator('.wm-relation-label,[data-kind="rel"] text').filter({hasText:'促进'}).count(),1);
 });
 await page.screenshot({path:path.resolve(__dirname,'../artifacts/primary-canvas.png'),fullPage:true});
 await check('primary tools remain reachable in every toolbar position and narrow tablet splits',async()=>{
   for(const position of ['top','bottom','left','right']){
     await page.setViewportSize({width:390,height:844});
     await page.goto(`http://127.0.0.1:${server.address().port}/?toolbar=${position}`);
     await page.locator('.wm-toolbar-primary').waitFor();
     const bounds=await page.locator('.wm-toolbar-shell').boundingBox();assert.ok(bounds.x>=0&&bounds.x+bounds.width<=391);
     await page.locator('.wm-toolbar-primary').getByRole('button',{name:'查找',exact:true}).tap();
     await page.getByLabel('查找脑图节点').fill('答案');
     await page.locator('.wm-search-result').first().waitFor();
     const search=await page.locator('.wm-search').boundingBox();assert.ok(search.x>=0&&search.x+search.width<=390,JSON.stringify({position,search,root:await page.locator(".wm-root").boundingBox(),canvas:await page.locator(".wm-canvas").boundingBox()}));
     if(position==='top'){
       await page.setViewportSize({width:768,height:1024});
       await page.screenshot({path:path.resolve(__dirname,'../artifacts/tablet-mindmap-search.png'),fullPage:false});
     }
   }
 });

 await check('reading widths reflow long plain and rich nodes without changing note content',async()=>{
   await page.setViewportSize({width:1450,height:980});
   await page.goto(`http://127.0.0.1:${server.address().port}/`);
   const source=await page.evaluate(()=>{
     const doc={version:1,look:'hand',root:{id:'root',text:'课堂复习',children:[
       {id:'reading-long',text:'春生夏长，秋收冬藏。阴阳相合，气血调畅，体健而神安。'.repeat(7)},
       {id:'reading-rich',text:'**长文重点**与段落中的其他说明，保留原有格式与文字内容。'.repeat(7)},
       {id:'reading-sized',width:200,text:'自定宽度，保持它的原有尺寸。'.repeat(8)},
       {id:'reading-short',text:'短标题'}
     ]}};
     window.__testDoc=doc;
     window.postMessage({type:'update',text:JSON.stringify(doc)},'*');
     return JSON.stringify(doc);
   });
   const long=page.locator('.wm-topic[data-id="reading-long"]');
   const rich=page.locator('.wm-topic[data-id="reading-rich"] .wm-rich-topic');
   const short=page.locator('.wm-topic[data-id="reading-short"]');
   const manual=page.locator('.wm-topic[data-id="reading-sized"]');
   await long.waitFor();
   assert.equal(await long.locator('tspan').first().getAttribute('text-anchor'),'start');
   assert.equal(await short.locator('tspan').first().getAttribute('text-anchor'),'middle');
   assert.equal(await rich.evaluate(el=>getComputedStyle(el).textAlign),'left');
   assert.doesNotMatch(await long.locator('text').first().getAttribute('font-family'),/Excalifont|Xiaolai/);
   const width=node=>node.evaluate(el=>el.getBBox().width);
   const narrowWidth=await width(long),manualWidth=await width(manual),shortWidth=await width(short);
   const lineCount=await long.locator('tspan').count();
   await page.locator('.wm-toolbar').getByTitle('设置',{exact:true}).click();
   await page.getByRole('button',{name:'宽松',exact:true}).click();
   await page.waitForFunction(({width,lines})=>{
     const node=document.querySelector('.wm-topic[data-id="reading-long"]');
     return node?.getBBox().width>width+100&&node.querySelectorAll('tspan').length<lines;
   },{width:narrowWidth,lines:lineCount});
   assert.equal(await width(manual),manualWidth);
   assert.equal(await width(short),shortWidth);
   assert.equal(await page.evaluate(()=>JSON.stringify(window.__testDoc)),source);
 });

 await check('sidebar and floating color controls share the same live text selection',async()=>{
   await page.getByTitle('设置',{exact:true}).click();
   const node=page.locator('.wm-topic[data-id="reading-short"]');
   await page.evaluate(()=>window.postMessage({type:'select',ids:['reading-short'],align:'center'},'*'));
   await node.dblclick();
   const edit=page.getByLabel('topic text');
   await page.waitForFunction(()=>{
     const field=document.querySelector('textarea[aria-label="topic text"]');
     return field===document.activeElement&&field.selectionStart===0&&field.selectionEnd===3;
   });
   await edit.press('Home');await edit.press('Shift+ArrowRight');
   assert.deepEqual(await edit.evaluate(field=>[field.selectionStart,field.selectionEnd]),[0,1]);
   const panel=page.locator('.wm-panel');
   if(!await panel.isVisible())await page.locator('.wm-toolbar').getByTitle('格式',{exact:true}).click();
   const floating=page.getByRole('toolbar',{name:'选中文字格式'});
   await floating.getByRole('button',{name:'文字颜色',exact:true}).click();
   await floating.getByRole('button',{name:'标蓝',exact:true}).click();
   const sidebar=panel.locator('[data-wm-text-color]');
   assert.equal(await sidebar.getByTitle('#2563eb',{exact:true}).getAttribute('aria-pressed'),'true');
   await sidebar.getByTitle('#15803d',{exact:true}).click();
   const ink=await floating.getByRole('button',{name:'应用上次颜色'}).locator('span').evaluate(el=>getComputedStyle(el).color);
   assert.equal(ink,'rgb(21, 128, 61)');
   assert.equal(await edit.inputValue(),'短标题');
   await edit.press('Enter');
   assert.equal(await node.locator('.wm-rich-topic span[style*="color"]').textContent(),'短');
 });
 assert.deepEqual(errors,[]);
 fs.writeFileSync(path.resolve(__dirname,'../artifacts/ui-results.json'),JSON.stringify({results,errors},null,2));
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>server.close());
