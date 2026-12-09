const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),a=require('node:assert/strict');
const root=path.resolve(__dirname,'../..'),deps=path.join(root,'node_modules');
const {chromium}=require(process.env.PLAYWRIGHT_PATH||path.join(deps,'playwright'));
const out=path.join(root,'artifacts');fs.mkdirSync(out,{recursive:true});
const vendoredNames=['base','core','icons','legacy','plugin'];
const vendoredModules=vendoredNames.map(n=>JSON.stringify('./'+n+'.cjs')+':function(module,exports,require){\n'+fs.readFileSync(path.join(root,'vendor/excel-tool/src',n+'.cjs'),'utf8')+'\n}').join(',\n');
const vendoredBundle='// fused table tools test bundle\n(function(hostRequire){const modules={'+vendoredModules+'};const cache={};function load(id){if(!modules[id])return hostRequire(id);if(cache[id])return cache[id].exports;const m={exports:{}};cache[id]=m;modules[id](m,m.exports,load);return m.exports;}module.exports=load("./plugin.cjs");})(require);\n';
fs.writeFileSync(path.join(out,'excel-main.js'),vendoredBundle);
require(path.join(deps,'esbuild')).buildSync({stdin:{contents:'window.TestCM={state:require("@codemirror/state"),view:require("@codemirror/view"),commands:require("@codemirror/commands")};',resolveDir:root},nodePaths:[path.join(root,'node_modules')],bundle:true,platform:'browser',outfile:path.join(out,'fixture-cm.js')});
const server=http.createServer((req,res)=>{const file=path.resolve(root,'.'+decodeURIComponent(req.url.split('?')[0]));if(!file.startsWith(root+path.sep))return res.writeHead(403).end();fs.readFile(file,(e,body)=>{if(e)return res.writeHead(404).end();res.setHeader('Content-Type',file.endsWith('.html')?'text/html;charset=utf-8':file.endsWith('.css')?'text/css':'text/javascript');res.end(body)});});
const results=[],errors=[];let browser;
async function check(name,run){await run();results.push(name);console.log('PASS '+name)}
(async()=>{try{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
 const fixtureUrl='http://127.0.0.1:'+server.address().port+'/tests/excel-tool/fixture.html';
 const addReadingTable=()=>{const preview=document.createElement('div');preview.className='markdown-preview-view';preview.id='reading-fixture';preview.innerHTML='<table data-fixture-uid="reading"><thead><tr><th>名称</th><th>说明</th></tr></thead><tbody><tr><td>消渴</td><td>示例</td></tr></tbody></table>';document.querySelector('.workspace-leaf-content').prepend(preview);p.postProcess(preview,{sourcePath:'sample.md'});};
 const desktop=await browser.newContext({viewport:{width:1280,height:900}});
 try{
  const mousePage=await desktop.newPage();mousePage.setDefaultTimeout(6000);mousePage.on('pageerror',e=>errors.push(e.message));
  await mousePage.goto(fixtureUrl);await mousePage.waitForFunction(()=>window.ready);
  const bar=mousePage.locator('.tt-toolbar');
  await check('desktop uses the cell edge for tools and leaves a text click unobstructed',async()=>{
   const target=mousePage.locator('#existing tbody tr').first().locator('td').first();
   await target.evaluate(cell=>{cell.contentEditable='true';});
   await target.click();
   a.equal(await bar.isVisible(),false);
   a.equal(await target.evaluate(cell=>cell===document.activeElement),true);
   a.equal(await mousePage.evaluate(()=>!!p._sel),false);
   const box=await target.boundingBox();
   await target.click({position:{x:box.width/2,y:2}});
   a.equal(await bar.getByRole('button',{name:'对齐',exact:true}).isVisible(),true);
   await bar.getByRole('button',{name:'关闭',exact:true}).click();
  });
  await check('desktop mouse click opens reading tools and clicking outside closes them',async()=>{
   await mousePage.evaluate(addReadingTable);
   await mousePage.locator('#reading-fixture td').first().click();
   a.equal(await bar.getByRole('button',{name:'复制/导出',exact:true}).isVisible(),true);
   a.equal(await bar.getByRole('button',{name:'编辑表格',exact:true}).isVisible(),true);
   await mousePage.locator('h2').click();
   a.equal(await bar.isVisible(),false);
  });
  await check('switching to the native cell editor preserves ordinary and merged cell geometry',async()=>{
   const layouts=await mousePage.evaluate(()=>{
    const measure=cell=>{const {x,y,width,height}=cell.getBoundingClientRect();return [x,y,width,height];};
    return [['other',1,0],['existing',2,2]].map(([id,r,c])=>{
     const cell=document.getElementById(id).rows[r].cells[c],wrapper=document.createElement('div');
     wrapper.className='table-cell-wrapper';wrapper.innerHTML='<strong>渲染文字</strong><br>第二行<br>第三行<br>第四行';
     cell.replaceChildren(wrapper);
     const before=measure(cell),active=document.createElement('div');active.className='table-cell-wrapper';
     wrapper.style.display='none';cell.appendChild(active);
     const editorHost=document.createElement('div');editorHost.className='cm-s-obsidian mod-cm6';active.appendChild(editorHost);
     const cm=new TestCM.view.EditorView({doc:'**渲染文字**<br>第二行',parent:editorHost});
     const editing=measure(cell);cm.destroy();active.remove();wrapper.style.display='';
     return {before,editing,after:measure(cell)};
    });
   });
   for(const {before,editing,after} of layouts){a.deepEqual(editing,before);a.deepEqual(after,before);}
  });
  await check('opening a formatted header editor does not change the table layout key',async()=>{
   const keys=await mousePage.evaluate(()=>{
    const table=document.getElementById('other'),cell=table.rows[0].cells[1],rendered=document.createElement('div');
    rendered.className='table-cell-wrapper';rendered.innerHTML='<strong>标题</strong>';cell.replaceChildren(rendered);
    const before=p.baseTableId(table),active=document.createElement('div');active.className='table-cell-wrapper';
    rendered.style.display='none';cell.appendChild(active);
    const editorHost=document.createElement('div');editorHost.className='cm-s-obsidian mod-cm6';active.appendChild(editorHost);
    const cm=new TestCM.view.EditorView({doc:'**标题**',parent:editorHost});
    const after=p.baseTableId(table);cm.destroy();active.remove();rendered.style.display='';
    return [before,after];
   });
   a.equal(keys[1],keys[0]);
  });
  await check('native cell gutters cannot change plain text wrapping or create scrollbars',async()=>{
   const layout=await mousePage.evaluate(()=>{
    const style=document.createElement('style');
    style.textContent=`
     .fixture-native-cell { font:14px/20px monospace; white-space:break-spaces; padding:0; }
     .fixture-native-cell .table-cell-wrapper { padding:4px 8px; }
     .fixture-native-cell .cm-gutters { width:18px; margin-inline-end:24px; }
     .fixture-native-cell .cm-content,.fixture-native-cell .cm-line { padding:0; min-height:0; }
     .fixture-native-cell .cm-content.cm-lineWrapping { white-space:break-spaces; overflow-wrap:normal; word-break:normal; }
     .fixture-native-cell .cm-scroller { font:inherit; }
    `;
    document.head.appendChild(style);
    const table=document.getElementById('other'),cell=table.rows[1].cells[1];
    const content='Words wrap in several lines here.',rendered=document.createElement('div');
    cell.classList.add('fixture-native-cell');rendered.className='table-cell-wrapper';rendered.textContent=content;cell.replaceChildren(rendered);
    const measure=node=>{
     const origin=cell.getBoundingClientRect(),range=document.createRange();
     range.selectNodeContents(node);
     return [...range.getClientRects()].map(({x,y,width,height})=>[x-origin.x,y-origin.y,width,height].map(value=>Math.round(value*10)/10));
    };
    const before=measure(rendered.firstChild),active=document.createElement('div');active.className='table-cell-wrapper';
    rendered.style.display='none';cell.appendChild(active);
    const cm=new TestCM.view.EditorView({doc:content,parent:active,extensions:[TestCM.view.lineNumbers(),TestCM.view.EditorView.lineWrapping]});
    const editing=measure(active.querySelector('.cm-line').firstChild),scroller=cm.scrollDOM,gutters=active.querySelector('.cm-gutters');
    const result={before,editing,gutterDisplay:getComputedStyle(gutters).display,scrollbarWidth:getComputedStyle(scroller).scrollbarWidth,canScroll:getComputedStyle(scroller).overflowY};
    cm.destroy();active.remove();rendered.style.display='';cell.classList.remove('fixture-native-cell');style.remove();
    return result;
   });
   a.equal(layout.gutterDisplay,'none');
   a.equal(layout.scrollbarWidth,'none');
   a.equal(layout.canScroll,'auto');
   a.deepEqual(layout.editing,layout.before);
  });
  await check('mouse drag selects on the first adjacent cell hit from text or the cell edge',async()=>{
   const run=async edge=>{
    const table=mousePage.locator('#existing'),row=table.locator('tbody tr').first();
    await row.locator('td').nth(0).scrollIntoViewIfNeeded();
    const first=await row.locator('td').nth(0).boundingBox(),second=await row.locator('td').nth(1).boundingBox();
    const y=first.y+(edge?2:first.height/2);
    await mousePage.mouse.move(first.x+first.width/2,y);await mousePage.mouse.down();
    await mousePage.mouse.move(second.x+second.width/2,y);await mousePage.mouse.up();
    a.deepEqual(await mousePage.evaluate(()=>p._sel&&[p._sel.r1,p._sel.c1,p._sel.r2,p._sel.c2]),[1,0,1,1]);
   };
   await run(false);await run(true);
  });
  await check('right-click exposes basic actions and can insert a line break at the caret',async()=>{
   const target=mousePage.locator('#other tbody td').first();
   await target.evaluate(cell=>{
    p.clearMergeSelection();
    const wrapper=document.createElement('div');wrapper.className='table-cell-wrapper';cell.appendChild(wrapper);
    const cm=window.cellEditor=new TestCM.view.EditorView({doc:'甲乙',parent:wrapper});
    editor.editorComponent={tableCell:{cm,table:{tableEl:cell.closest('table')}}};
    cm.dispatch({selection:{anchor:1}});cm.focus();
   });
   await target.scrollIntoViewIfNeeded();
   const point=await mousePage.evaluate(()=>{
    const caret=cellEditor.coordsAtPos(1);
    return {x:caret.left,y:(caret.top+caret.bottom)/2};
   });
   await mousePage.mouse.click(point.x,point.y,{button:'right'});
   const menu=mousePage.locator('.menu:visible');
   for(const name of ['在单元格内换行','复制内容','粘贴','清空内容','在下方插入行','在右侧插入列','删除列'])
    a.equal(await menu.getByRole('button',{name,exact:true}).isVisible(),true,name);
   await menu.getByRole('button',{name:'在单元格内换行',exact:true}).click();
   a.deepEqual(await mousePage.evaluate(()=>[cellEditor.state.doc.toString(),cellEditor.state.selection.main.head]),['甲\n乙',2]);
   const touch=await mousePage.evaluate(()=>{
    const event=new InputEvent('beforeinput',{bubbles:true,cancelable:true,inputType:'insertLineBreak'});
    cellEditor.contentDOM.dispatchEvent(event);
    const result=[event.defaultPrevented,cellEditor.state.doc.toString()];
    cellEditor.destroy();delete editor.editorComponent;return result;
   });
   a.deepEqual(touch,[true,'甲\n\n乙']);
  });
  await check('the note editor preserves pasted Markdown and imports real tables',async()=>{
   const paste=types=>mousePage.evaluate(types=>{
    const cm=editor.cm;
    p.clearMergeSelection();
    cm.dispatch({changes:{from:0,to:cm.state.doc.length,insert:''},selection:{anchor:0}});
    cm.focus();
    const data=new DataTransfer();
    for(const [type,value] of Object.entries(types))data.setData(type,value);
    cm.contentDOM.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
    return p.stripTableIdentity(editor.getValue());
   },types);
   const markdown='# Heading\n- Parent\n\t- Child\n\t\t> Annotation\n- Next';
   a.equal(await paste({'text/plain':markdown}),markdown);
   const mixed='Intro\n\n| A | B |\n| --- | --- |\n| C | D |\n\nAfter';
   const tableHtml='<table><tr><th>A</th><th>B</th></tr><tr><td>C</td><td>D</td></tr></table>';
   a.equal(await paste({'text/plain':mixed,'text/html':'<p>Intro</p>'+tableHtml+'<p>After</p>'}),mixed);
   for(const types of [{'text/plain':'A\tB\nC\tD'},{'text/html':tableHtml},{'text/markdown':'| A | B |\n| --- | --- |\n| C | D |'}]){
    a.equal((await paste(types)).trim(),'| A | B |\n| --- | --- |\n| C | D |');
   }
  });
 }finally{await desktop.close();}
 const context=await browser.newContext({viewport:{width:1000,height:1100},hasTouch:true,isMobile:true});const page=await context.newPage();page.setDefaultTimeout(6000);page.on('pageerror',e=>errors.push(e.message));
 await page.goto(fixtureUrl);await page.waitForFunction(()=>window.ready);
 const cell=(r,c)=>page.locator('#existing tr').nth(r).locator('th,td').nth(c);
 const edge=async target=>{const b=await target.boundingBox();await page.touchscreen.tap(b.x+b.width/2,b.y+2);};
 const action=async(group,item)=>{await page.getByRole('button',{name:group,exact:true}).click();await page.getByRole('button',{name:item,exact:true}).click();await page.waitForTimeout(60);};
 await check('enabling plugin enhances already open tables without reopening note',async()=>{
  a.equal(await page.locator('#tables .tt-open').count(),2);
 });
 await check('a newly visible table does not reflow other mounted tables',async()=>{
  const touched=await page.evaluate(async()=>{
   const original=p.reflowTable;
   const reflowed=[];
   p.reflowTable=function(table){reflowed.push(table.id);return original.call(this,table);};
   const table=document.getElementById('other').cloneNode(true);
   table.id='newly-visible';delete table.dataset.tcr;
   const host=document.createElement('div');host.className='table-wrapper';host.appendChild(table);
   document.getElementById('tables').appendChild(host);
   await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
   const mounted=table.dataset.tcr;
   p.reflowTable=original;host.remove();
   return {mounted,reflowed};
  });
  a.equal(touched.mounted,'1');
  a.ok(!touched.reflowed.includes('existing')&&!touched.reflowed.includes('other'),JSON.stringify(touched));
 });
 await check('the cell edge opens a labeled toolbar without horizontal scrolling',async()=>{
  await cell(1,0).tap();a.equal(await page.locator('.tt-toolbar:visible').count(),0);
  await edge(cell(1,0));const b=await page.locator('.tt-toolbar').boundingBox(),c=await cell(1,0).boundingBox();
  a.ok(b.height>0&&b.x>=0,JSON.stringify({b,c}));
  const buttons=await page.locator('.tt-toolbar button').evaluateAll(bs=>bs.map(b=>({text:b.textContent,svg:!!b.querySelector('svg'),label:b.getAttribute('aria-label')})));
  a.ok(buttons.length>0&&buttons.every(b=>b.text.trim()===b.label&&b.svg),JSON.stringify(buttons));
  for(const name of ['合并单元格','拆分单元格','对齐','插入行列','清空与删除'])a.equal(await page.getByRole('button',{name,exact:true}).count(),1);
  a.equal(await page.locator('.tt-toolbar').evaluate(bar=>bar.scrollWidth<=bar.clientWidth),true);
  await page.getByRole('button',{name:'对齐',exact:true}).click();
  for(const name of ['左对齐','居中对齐','垂直居中'])a.equal(await page.getByRole('button',{name,exact:true}).isVisible(),true);
  await page.getByRole('button',{name:'居中对齐',exact:true}).click();
  await page.getByRole('button',{name:'关闭',exact:true}).click();
 });
 await check('bundled icons paint with missing host icons and conflicting mobile SVG styles',async()=>{
  await page.evaluate(()=>document.body.classList.add('is-mobile'));
  const reset=await page.addStyleTag({content:'.is-mobile button svg{display:none!important;visibility:hidden!important;opacity:0!important;stroke:transparent!important;stroke-width:0!important;fill:transparent!important;width:0!important;height:0!important}.is-mobile button svg path{stroke:none!important;fill:transparent!important}'});
  await edge(cell(1,0));
  for(const dark of [false,true]){
   await page.evaluate(dark=>document.body.classList.toggle('theme-dark',dark),dark);
   const icons=await page.locator('.tt-toolbar button svg,.tt-open svg').evaluateAll(svgs=>svgs.map(svg=>{const s=getComputedStyle(svg),p=getComputedStyle(svg.querySelector('path')),r=svg.getBoundingClientRect(),b=svg.getBBox();return {display:s.display,visibility:s.visibility,opacity:s.opacity,stroke:s.stroke,pathStroke:p.stroke,color:getComputedStyle(svg.parentElement).color,strokeWidth:parseFloat(s.strokeWidth),width:r.width,height:r.height,shape:b.width};}));
   a.ok(icons.length>=10&&icons.every(i=>i.display!=='none'&&i.visibility==='visible'&&i.opacity==='1'&&i.stroke===i.color&&i.pathStroke===i.color&&i.strokeWidth>0&&i.width===18&&i.height===18&&i.shape>0),JSON.stringify(icons));
  }
  await page.screenshot({path:path.join(out,'android-icons-dark.png'),fullPage:true});await page.evaluate(()=>document.body.classList.remove('theme-dark'));
  await page.screenshot({path:path.join(out,'android-icons-light.png'),fullPage:true});await reset.evaluate(el=>el.remove());
  await page.getByRole('button',{name:'关闭',exact:true}).click();
 });
 await check('Android reading view tap opens tools and offers editing',async()=>{
  await page.evaluate(addReadingTable);
  await page.locator('#reading-fixture td').first().tap();
  a.equal(await page.locator('.tt-toolbar:visible').count(),0);
  await edge(page.locator('#reading-fixture td').first());
  a.equal(await page.getByRole('button',{name:'复制/导出',exact:true}).isVisible(),true);
  await page.getByRole('button',{name:'编辑表格',exact:true}).tap();
  a.deepEqual(await page.evaluate(()=>window.requestedViewState),{mode:'source',source:false});
  await page.evaluate(()=>{p._activeCell=null;p.hideMergeToolbar();document.getElementById('reading-fixture').remove();});
 });
 await check('Android toolbar stays above the native bottom navigation',async()=>{
  await page.evaluate(()=>{const nav=document.createElement('div');nav.className='mobile-navbar';nav.id='android-nav';Object.assign(nav.style,{position:'fixed',left:'0',bottom:'0',width:'100%',height:'64px'});document.body.appendChild(nav);p.activateCell(document.getElementById('existing'),document.getElementById('existing').rows[1].cells[0]);});
  const bar=await page.locator('.tt-toolbar').boundingBox(),nav=await page.locator('#android-nav').boundingBox();a.ok(bar.y+bar.height<=nav.y,JSON.stringify({bar,nav}));
  await page.evaluate(()=>{document.getElementById('android-nav').remove();p._activeCell=null;p.hideMergeToolbar();});
 });
 await check('startup keeps all existing Markdown, tables and cell contents',async()=>{
  a.equal(await page.evaluate(()=>editor.getValue()===originalSource),true);a.equal(await page.evaluate(()=>writes.length),0);a.equal(await page.evaluate(()=>JSON.stringify(testGrids())===originalGrids),true);a.equal(await page.locator('#tables table').count(),2);
  a.equal(await cell(2,2).isVisible(),true);a.equal(await page.locator('#existing .tcr-merged-hidden').count(),3);
  a.deepEqual(await page.evaluate(()=>p.widths['sample.md'].uexisting),['200px','210px','220px','230px','240px','250px']);
  a.equal(await page.locator('.tt-fixed-header,.tt-fixed-first').count(),0);
 });
 await check('table tools entry remains reachable after horizontal scrolling',async()=>{
  await page.evaluate(()=>{document.getElementById('existing').parentElement.scrollLeft=400;});
  const entry=page.locator('#existing').locator('..').getByRole('button',{name:'打开此表格工具',exact:true});
  const appearance=await entry.evaluate(b=>{
   const host=b.parentElement.getBoundingClientRect(),rect=b.getBoundingClientRect(),css=getComputedStyle(b);
   return {withinHost:rect.left>=host.left&&rect.right<=host.right+1,rightAligned:host.right-rect.right<32,text:b.textContent,border:css.borderTopWidth};
  });
  a.deepEqual(appearance,{withinHost:true,rightAligned:true,text:'表格工具',border:'0px'});
  await entry.tap();a.equal(await page.locator('.tt-toolbar').isVisible(),true);
  await page.getByRole('button',{name:'关闭',exact:true}).tap();
  await page.evaluate(()=>{document.getElementById('existing').parentElement.scrollLeft=0;});
 });
 await check('normal touch edits without installing range-drag listeners or opening tools',async()=>{await cell(1,0).tap();a.equal(await page.evaluate(()=>!!p._drag),false);a.equal(await page.evaluate(()=>!!p._sel),false);a.equal(await page.locator('.tt-toolbar:visible').count(),0);await edge(cell(1,0));});
 await check('a touch swipe returning to its start does not select, and Escape exits range mode',async()=>{
  const state=await page.evaluate(()=>{
   const table=document.getElementById('existing'),cell=table.rows[1].cells[0],rect=cell.getBoundingClientRect();
   p.clearMergeSelection();p._touchRange={table,anchor:null};
   const pointer=(target,type,x)=>target.dispatchEvent(new PointerEvent(type,{bubbles:true,isPrimary:true,pointerId:19,pointerType:'touch',clientX:rect.left+x,clientY:rect.top+12}));
   pointer(cell,'pointerdown',30);pointer(window,'pointermove',65);pointer(window,'pointerup',30);
   const afterSwipe={range:!!p._sel,anchor:p._touchRange.anchor};
   document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
   return {afterSwipe,rangeMode:!!p._touchRange,listener:!!p._tapCleanup};
  });
  a.deepEqual(state,{afterSwipe:{range:false,anchor:null},rangeMode:false,listener:false});
  await edge(cell(1,0));
 });
 await check('icon toolbar touch targets are at least 40px',async()=>{const sizes=await page.locator('.tt-toolbar button').evaluateAll(bs=>bs.map(b=>[b.getBoundingClientRect().width,b.getBoundingClientRect().height]));a.ok(sizes.length&&sizes.every(([w,h])=>w>=40&&h>=40));});
 await check('customization persists hidden actions without removing commands or table data',async()=>{
  await action('更多','自定义工具栏');await page.getByRole('button',{name:'显示：居中对齐',exact:true}).click();
  await page.getByRole('button',{name:'对齐',exact:true}).click();
  a.equal(await page.getByRole('button',{name:'居中对齐',exact:true}).count(),0);
  await page.evaluate(()=>p._saveQueue);a.equal(await page.evaluate(()=>savedData.toolbarHidden.includes('居中对齐')),true);a.deepEqual(await page.evaluate(()=>savedData.future),{untouched:true});
  await action('更多','居中对齐');a.equal(await page.evaluate(()=>p.alignments['sample.md'].uexisting['1,0']),'center');
  await action('更多','自定义工具栏');await page.getByRole('button',{name:'恢复默认工具',exact:true}).click();
  await page.getByRole('button',{name:'对齐',exact:true}).click();
  a.equal(await page.getByRole('button',{name:'居中对齐',exact:true}).count(),1);
  await page.getByRole('button',{name:'居中对齐',exact:true}).click();
 });
 await check('horizontal and vertical alignment choices preserve each other',async()=>{
  await action('对齐','居中对齐');await action('对齐','垂直居中');
  a.deepEqual(await page.evaluate(()=>p.alignments['sample.md'].uexisting['1,0']),{horizontal:'center',vertical:'middle'});
 });
 await check('touch selects current whole row and column without modifier keys',async()=>{
  await action('选择行列','选择当前行');a.deepEqual(await page.evaluate(()=>({axis:p._sel.axis,indices:[...p._sel.indices],c2:p._sel.c2})),{axis:'row',indices:[1],c2:5});
  await page.getByRole('button',{name:'清空与删除',exact:true}).click();
  a.equal(await page.getByRole('button',{name:'删除列',exact:true}).count(),0);
  await page.getByRole('button',{name:'插入行列',exact:true}).click();
  a.equal(await page.getByRole('button',{name:'在右侧插入列',exact:true}).count(),0);
  await action('选择行列','选择当前列');a.deepEqual(await page.evaluate(()=>({axis:p._sel.axis,indices:[...p._sel.indices],r2:p._sel.r2})),{axis:'column',indices:[0],r2:29});
  await page.getByRole('button',{name:'清空与删除',exact:true}).click();
  a.equal(await page.getByRole('button',{name:'删除行',exact:true}).count(),0);
  await page.getByRole('button',{name:'插入行列',exact:true}).click();
  a.equal(await page.getByRole('button',{name:'在下方插入行',exact:true}).count(),0);
  await page.evaluate(()=>document.querySelector('.menu')?.fixtureMenu?.hide());
 });
 await check('two taps select multiple complete rows and columns',async()=>{
  await action('选择行列','点选多行');await cell(1,0).tap();await cell(3,0).tap();a.deepEqual(await page.evaluate(()=>[p._sel.axis,[...p._sel.indices]]),['row',[1,2,3]]);
  await action('选择行列','点选多列');await cell(1,0).tap();await cell(1,1).tap();a.deepEqual(await page.evaluate(()=>[p._sel.axis,[...p._sel.indices]]),['column',[0,1]]);
  await edge(cell(1,0));
 });
 await check('two taps select a range without Shift',async()=>{await page.getByRole('button',{name:'选择区域',exact:true}).tap();await cell(1,0).tap();await cell(1,1).tap();a.deepEqual(await page.evaluate(()=>[p._sel.r1,p._sel.c1,p._sel.r2,p._sel.c2]),[1,0,1,1]);a.equal(await page.evaluate(()=>!!p._touchRange),false);});
 await check('toolbar style action preserves range and applies to two cells',async()=>{await action('样式','浅黄底色');a.equal(await cell(1,0).getAttribute('data-tt-bg'),'yellow');a.equal(await cell(1,1).getAttribute('data-tt-bg'),'yellow');a.equal(await page.evaluate(()=>p._sel.cells.size),2);});
 await check('real CodeMirror undo and redo restore styles',async()=>{await action('更多','撤销');a.equal(await cell(1,0).getAttribute('data-tt-bg'),null);await edge(cell(1,0));await action('更多','重做');a.equal(await cell(1,0).getAttribute('data-tt-bg'),'yellow');});
 await check('mark coexists with background and clear styles retains text',async()=>{await edge(cell(1,0));const before=await cell(1,0).textContent();await action('样式','重点标记');a.equal(await cell(1,0).getAttribute('data-tt-marked'),'true');a.equal(await cell(1,0).getAttribute('data-tt-bg'),'yellow');await action('样式','清除样式');a.equal(await cell(1,0).textContent(),before);a.equal(await cell(1,0).getAttribute('data-tt-bg'),null);});
 await check('fit respects pane width and equalization respects whole-table selection',async()=>{await page.evaluate(()=>p.selectWhole(document.getElementById('existing')));await action('整理','适应屏幕');const widths=await page.evaluate(()=>p.widths['sample.md'].uexisting.map(parseFloat));a.ok(widths.every(w=>w>=64));a.ok(widths.reduce((a,b)=>a+b)<=950);await action('整理','平均列宽');const next=await page.evaluate(()=>p.widths['sample.md'].uexisting.map(parseFloat));a.equal(next.reduce((a,b)=>a+b),widths.reduce((a,b)=>a+b));a.ok(Math.max(...next)-Math.min(...next)<=1);});
 await check('cancelled column resize restores widths without persisting partial drag',async()=>{
  const state=await page.evaluate(()=>{const table=document.getElementById('existing'),before=JSON.stringify(p.widths['sample.md'].uexisting),handle=table.querySelector('.tcr-handle');handle.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:9,pointerType:'touch',button:0,clientX:200,clientY:200}));window.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,pointerId:9,pointerType:'touch',clientX:300,clientY:200}));window.dispatchEvent(new PointerEvent('pointercancel',{bubbles:true,pointerId:9,pointerType:'touch'}));return {before,after:JSON.stringify(p.widths['sample.md'].uexisting),resizing:!!table.dataset.tcrResizing}});a.equal(state.after,state.before);a.equal(state.resizing,false);
 });
 await check('dragging a column leaves the other table width and saved entry untouched',async()=>{
  const state=await page.evaluate(()=>{
   const table=document.getElementById('existing'),other=document.getElementById('other');
   const snapshot=()=>({target:p.currentWidths(table),other:p.currentWidths(other),saved:JSON.stringify(p.widths['sample.md'])});
   const before=snapshot(),handle=table.querySelector('.tcr-handle');
   const pointer=(target,type,x)=>target.dispatchEvent(new PointerEvent(type,{bubbles:true,pointerId:23,pointerType:'touch',button:0,clientX:x}));
   pointer(handle,'pointerdown',200);pointer(window,'pointermove',240);
   const during=snapshot();pointer(window,'pointerup',240);
   const after=snapshot();TestCM.commands.undo(editor.cm);
   return {before,during,after};
  });
  a.notDeepEqual(state.before.target,state.during.target);
  a.equal(state.during.saved,state.before.saved);
  a.deepEqual(state.during.other,state.before.other);
  a.deepEqual(state.after.other,state.before.other);
  const before=JSON.parse(state.before.saved),after=JSON.parse(state.after.saved);
  a.deepEqual(after.uother,before.uother);
  a.notDeepEqual(after.uexisting,before.uexisting);
 });
 await check('lost capture also cancels column drag safely',async()=>{
  const state=await page.evaluate(()=>{const table=document.getElementById('existing'),before=JSON.stringify(p.widths['sample.md'].uexisting),handle=table.querySelector('.tcr-handle');handle.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:10,pointerType:'touch',button:0,clientX:200}));window.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,pointerId:10,pointerType:'touch',clientX:290}));handle.dispatchEvent(new PointerEvent('lostpointercapture',{pointerId:10}));return {before,after:JSON.stringify(p.widths['sample.md'].uexisting),resizing:!!table.dataset.tcrResizing}});a.equal(state.after,state.before);a.equal(state.resizing,false);
 });
 await check('row resize uses saved merged-grid height and works during range mode',async()=>{
  const state=await page.evaluate(()=>{const table=document.getElementById('existing');p.setRowHeights('sample.md','uexisting',[null,'90px']);p.reflowTable(table);p._touchRange={table,anchor:null};const handle=table.rows[1].cells[0].querySelector('.tt-row-handle');const measure=()=>parseFloat(getComputedStyle(table).gridTemplateRows.split(' ')[1]);const before=measure();handle.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:20,pointerType:'touch',button:0,clientY:100}));window.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,pointerId:20,pointerType:'touch',clientY:120}));const after=measure(),saved=p.getRowHeights('sample.md','uexisting')[1];window.dispatchEvent(new PointerEvent('pointercancel',{bubbles:true,pointerId:20}));p._touchRange=null;return{before,after,saved,cancelled:measure(),cleanup:!!p._rowCleanup}});a.equal(state.after,state.before+20);a.equal(state.saved,'90px');a.equal(state.cancelled,state.before);a.equal(state.cleanup,false);
 });
 await check('touch toolbar actions preserve active embedded editor focus',async()=>{
  await page.evaluate(()=>p.refreshMergeToolbar());
  await page.evaluate(()=>{const input=document.createElement('input');input.id='focus-fixture';input.style.position='fixed';input.style.top='0';document.body.appendChild(input);input.focus({preventScroll:true});});
  await page.getByRole('button',{name:'选择区域',exact:true}).tap();a.equal(await page.evaluate(()=>document.activeElement.id),'focus-fixture');
  await page.getByRole('button',{name:'完成选择',exact:true}).tap();await page.evaluate(()=>document.getElementById('focus-fixture').remove());
 });
 await check('export reads active cell editor once rather than hidden rendered text',async()=>{
  const text=await page.evaluate(()=>{const cell=document.createElement('td');cell.innerHTML='<div class="table-cell-content" style="display:none">旧文本</div><div class="table-cell-wrapper"><div class="cm-content"><div class="cm-line">正在编辑的文本</div></div></div>';return p.cleanCellText(cell)});a.equal(text,'正在编辑的文本');
 });
 await check('export preserves active editor line breaks',async()=>{
  const text=await page.evaluate(()=>{const cell=document.createElement('td');cell.innerHTML='<div class="table-cell-wrapper"><div class="cm-content"><div class="cm-line">第一行</div><div class="cm-line">第二行</div></div></div>';return p.cleanCellText(cell)});a.equal(text,'第一行\n第二行');
 });
 await check('fixed header and first column stay pinned on both axes',async()=>{
  await action('固定','固定表头');await action('固定','固定首列');
  await page.evaluate(()=>{p.setWidths('sample.md','uexisting',Array(6).fill('220px'));p.reflowTable(document.getElementById('existing'));});
  await page.evaluate(()=>{const host=document.getElementById('existing').parentElement;host.scrollTop=220;host.scrollLeft=160;});await page.waitForTimeout(80);
  const rect=await page.evaluate(()=>{const t=document.getElementById('existing'),h=t.parentElement.getBoundingClientRect(),c=t.rows[0].cells[0].getBoundingClientRect();return {x:c.left-h.left,y:c.top-h.top}});a.ok(Math.abs(rect.x)<=3,JSON.stringify(rect));a.ok(Math.abs(rect.y)<=3,JSON.stringify(rect));
 });
 await check('other table layout is unchanged after edits',async()=>{a.deepEqual(await page.evaluate(()=>p.widths['sample.md'].uother),['120px','150px']);a.deepEqual(await page.evaluate(()=>p.tableOptions['sample.md'].uother||{}),{});});
 await check('reset clears row height but preserves contents styles and merges; undo restores height',async()=>{
  const state=await page.evaluate(()=>{const table=document.getElementById('other');p.clearMergeSelection();p.activateCell(table,table.rows[1].cells[0]);p.setRowHeights('sample.md','uother',[null,'95px']);p.reflowTable(table);p.setCellStyle('bg','green');const before=table.textContent;p.layoutAction('reset');return{height:table.rows[1].style.height,same:before===table.textContent,bg:table.rows[1].cells[0].dataset.ttBg}});
  a.equal(state.height,'');a.equal(state.same,true);a.equal(state.bg,'green');await action('更多','撤销');a.equal(await page.locator('#other tr').nth(1).evaluate(r=>r.style.height),'95px');await page.evaluate(()=>p.activateCell(document.getElementById('existing'),document.getElementById('existing').rows[1].cells[0]));
 });
 await check('reading view keeps existing merged content and stored layout',async()=>{
  const state=await page.evaluate(()=>{const source=document.getElementById('existing'),preview=document.createElement('div');preview.className='markdown-preview-view';const t=document.createElement('table');t.dataset.fixtureUid='existing';
   for(let r=0;r<source.rows.length;r++){const row=(r===0?t.createTHead():t.tBodies[0]||t.createTBody()).insertRow();for(let c=0;c<source.rows[r].cells.length;c++){const cell=r===0?document.createElement('th'):document.createElement('td');cell.textContent=(r===0&&c===0?p.encodeInvisibleUid('existing'):'')+p.cleanCellText(source.rows[r].cells[c]);row.appendChild(cell)}}
   preview.appendChild(t);document.body.appendChild(preview);p.postProcess(preview,{sourcePath:'sample.md'});const out={rows:t.rows.length,merged:t.rows[2].cells[2].textContent,hidden:t.querySelectorAll('.tcr-merged-hidden').length,widths:p.currentWidths(t),text:editor.getValue()};preview.remove();return out;});
  a.equal(state.rows,30);a.equal(state.merged,'已有合并内容');a.equal(state.hidden,3);a.deepEqual(state.widths,await page.evaluate(()=>p.widths['sample.md'].uexisting));a.equal(state.text,await page.evaluate(()=>originalSource));
 });
 await check('toolbar stays inside split-pane and simulated keyboard viewport',async()=>{
  await page.evaluate(()=>{document.querySelector('.workspace-leaf-content').style.width='520px';Object.defineProperty(window,'visualViewport',{configurable:true,value:{width:1000,height:560,offsetTop:0,offsetLeft:0,addEventListener(){},removeEventListener(){}}});const t=document.getElementById('existing');t.parentElement.scrollTop=0;t.parentElement.scrollLeft=0;p.clearMergeSelection();p.rememberToolbarAnchor(t,t.rows[1].cells[0]);p.activateCell(t,t.rows[1].cells[0]);p._ttViewport();});
  const toolbar=page.locator('.tt-toolbar'),b=await toolbar.boundingBox();
  a.ok(b.x>=0&&b.x+b.width<=550&&b.y+b.height<=560,JSON.stringify(b));
  a.equal(await toolbar.evaluate(bar=>bar.scrollWidth<=bar.clientWidth),true);
 });
 await check('HTML export preserves merge layout without changing the note',async()=>{
  await page.evaluate(()=>p.selectWhole(document.getElementById('existing')));const before=await page.evaluate(()=>editor.getValue());await action('复制/导出','导出 HTML');await action('复制/导出','导出 HTML');
  const files=await page.evaluate(()=>[...window.files.entries()].filter(([k])=>k.endsWith('.html')));a.equal(files.length,2);a.match(files[0][1],/rowspan="2" colspan="2"/);a.doesNotMatch(files[0][1],/tcr-handle|tt-row-handle|<script/);a.equal(await page.evaluate(()=>editor.getValue()),before);
 });
 await check('rich clipboard denial reports fallback without false success',async()=>{await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{write:async()=>{throw Error('denied')},writeText:async text=>window.copiedPlain=text}}));await action('复制/导出','复制到 Excel');a.match(await page.evaluate(()=>notices.at(-1)),/纯文本/);await action('复制/导出','复制纯文本');a.ok(await page.evaluate(()=>copiedPlain.includes('\t')));});
 await check('dark theme changes semantic cell colors',async()=>{await page.evaluate(()=>{document.body.classList.add('theme-dark');p.selectRect(document.getElementById('existing'),1,0,1,0,'sample.md','uexisting');p.setCellStyle('bg','blue')});a.equal(await cell(1,0).evaluate(c=>getComputedStyle(c).backgroundColor),'rgb(41, 66, 94)');});
 await check('merge menu supports both content choices, with native undo and redo',async()=>{
  await page.evaluate(()=>{
   window.beforeScratchSource=editor.getValue();window.beforeScratchMapping=p.tableSourceInfo;
   const lines=[p.buildRow([p.encodeInvisibleUid('scratch')+'A','B']),p.buildRow(['---','---']),p.buildRow(['甲','乙'])];
   editor.cm.dispatch({changes:{from:0,to:editor.cm.state.doc.length,insert:lines.join('\n')}});
   const host=document.createElement('div');host.id='scratch-host';host.className='cm-content';document.querySelector('.workspace-leaf-content').prepend(host);
   window.renderScratch=()=>{host.replaceChildren();const table=document.createElement('table');table.id='scratch';table.dataset.fixtureUid='scratch';const lines=editor.getValue().split('\n').filter(line=>p.isTableRowLine(line));const rows=lines.filter((_,i)=>i!==1).map(line=>p.splitRow(line));rows.forEach((cells,r)=>{const tr=(r===0?table.createTHead():table.tBodies[0]||table.createTBody()).insertRow();cells.forEach(text=>{const c=document.createElement(r===0?'th':'td');c.textContent=text;tr.appendChild(c);});});host.appendChild(table);p.enhance(table,{sourcePath:'sample.md'},true);return table;};
   const nativeMapping=Object.getPrototypeOf(Object.getPrototypeOf(p)).tableSourceInfo;
   p.tableSourceInfo=(ed,t)=>t.id==='scratch'?nativeMapping.call(p,ed,t):beforeScratchMapping(ed,t);
   const table=renderScratch();p.clearMergeSelection();p._toolbarAnchor=null;p.selectRect(table,1,0,1,1,'sample.md',p.tableId(table));
  });
  const before=await page.evaluate(()=>editor.getValue());
  const choose=async title=>{await page.getByRole('button',{name:'合并单元格',exact:true}).click();await page.getByRole('button',{name:title,exact:true}).click();};
  await choose('仅保留左上格内容');
  a.match(await page.evaluate(()=>editor.getValue()),/\| 甲 \|\s+\|/);
  a.doesNotMatch(await page.evaluate(()=>editor.getValue()),/乙/);
  await page.evaluate(()=>TestCM.commands.undo(editor.cm));
  a.equal(await page.evaluate(()=>editor.getValue()),before);
  await page.evaluate(()=>TestCM.commands.redo(editor.cm));
  a.doesNotMatch(await page.evaluate(()=>editor.getValue()),/乙/);
  await page.evaluate(()=>{TestCM.commands.undo(editor.cm);const table=renderScratch();p.selectRect(table,1,0,1,1,'sample.md',p.tableId(table));});
  await choose('保留全部内容');
  a.match(await page.evaluate(()=>editor.getValue()),/甲<br>乙/);a.equal(await page.evaluate(()=>p.merges['sample.md'].uscratch.length),1);
  await page.evaluate(()=>{const table=renderScratch();p.clearMergeSelection();p._toolbarAnchor=null;p.activateCell(table,table.rows[1].cells[0]);});
  a.equal(await page.getByRole('button',{name:'拆分单元格',exact:true}).isEnabled(),true);await page.getByRole('button',{name:'拆分单元格',exact:true}).click();
  a.equal(await page.evaluate(()=>p.merges['sample.md'].uscratch.length),0);a.equal(await page.locator('#scratch .tcr-merged-hidden').count(),0);a.match(await page.evaluate(()=>editor.getValue()),/甲<br>乙/);
 });
 await check('toolbar inserts and deletes rows and columns inside a Markdown list',async()=>{
  await page.evaluate(()=>{
   const lines=['- List item','','  '+p.buildRow([p.encodeInvisibleUid('scratch')+'A','B']),'  | :--- | ---: |','  | 甲 | 乙 |','  | 丙 | 丁 |','','After the list'];
   editor.cm.dispatch({changes:{from:0,to:editor.cm.state.doc.length,insert:lines.join('\n')}});
  });
  const select=async (r,c)=>page.evaluate(([row,col])=>{
   const table=renderScratch();p.clearMergeSelection();p._toolbarAnchor=null;p.activateCell(table,table.rows[row].cells[col]);
  },[r,c]);
  const button=name=>page.locator('.tt-toolbar').getByRole('button',{name,exact:true});
  const lines=()=>page.evaluate(()=>p.stripTableIdentity(editor.getValue()).split('\n'));
  const original=await lines();
  await select(1,0);await action('插入行列','在下方插入行');
  a.deepEqual(await lines(),[...original.slice(0,5),'  |  |  |',...original.slice(5)]);
  await select(1,0);await action('插入行列','在上方插入行');
  a.equal((await lines())[4],'  |  |  |');
  await select(2,0);await action('插入行列','在右侧插入列');
  a.equal((await lines())[5],'  | 甲 |  | 乙 |');
  await select(2,0);await action('插入行列','在左侧插入列');
  a.equal((await lines())[5],'  |  | 甲 |  | 乙 |');
  await select(1,0);await action('清空与删除','删除行');await page.getByRole('button',{name:'确认删除行',exact:true}).click();
  a.equal((await lines())[4],'  |  | 甲 |  | 乙 |');
  await select(1,0);
  await page.evaluate(()=>{window.testNativeTableMenu=true;document.body.style.setProperty('--layer-menu','65');});
  await action('清空与删除','删除列');
  const confirm=page.getByRole('button',{name:'确认删除列',exact:true});
  const menuLayers=await confirm.evaluate(item=>{
   const rect=item.getBoundingClientRect();
   return {
    clickable:item.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)),
    menu:Number(getComputedStyle(item.closest('.menu')).zIndex),
    toolbar:Number(getComputedStyle(document.querySelector('.tt-toolbar')).zIndex),
   };
  });
  a.ok(menuLayers.clickable&&menuLayers.menu>menuLayers.toolbar,JSON.stringify(menuLayers));
  await confirm.click();
  await page.evaluate(()=>{window.testNativeTableMenu=false;document.body.style.removeProperty('--layer-menu');});
  a.equal((await lines())[4],'  | 甲 |  | 乙 |');
  await select(1,0);await action('更多','撤销');
  a.equal((await lines())[4],'  |  | 甲 |  | 乙 |');
  await select(1,0);await action('更多','重做');
  a.equal((await lines())[4],'  | 甲 |  | 乙 |');
  a.equal((await lines())[3],'  | :--- | --- | ---: |');
 });
 await check('right-click line breaks and plain-text paste preserve list table structure',async()=>{
  const getLines=()=>page.evaluate(()=>p.stripTableIdentity(editor.getValue()).split('\n'));
  const open=async()=>{
   await page.evaluate(()=>{renderScratch();p.clearMergeSelection();});
   await page.locator('#scratch tbody tr').first().locator('td').first().click({button:'right'});
  };
  const before=await getLines();
  await open();
  await page.locator('.menu').getByRole('button',{name:'在单元格内换行',exact:true}).click();
  const withBreak=await getLines();
  a.equal(withBreak[4],'  | 甲<br> |  | 乙 |');
  a.deepEqual(withBreak.slice(0,4),before.slice(0,4));
  a.equal(withBreak.length,before.length);
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{readText:async()=> '新\t次'}}));
  await open();
  await page.locator('.menu').getByRole('button',{name:'粘贴',exact:true}).click();
  await page.waitForFunction(()=>editor.getValue().includes('  | 新 | 次 | 乙 |'));
  a.equal((await getLines())[3],before[3]);
 });
 await page.evaluate(()=>{document.getElementById('scratch-host').remove();p.tableSourceInfo=beforeScratchMapping;editor.cm.dispatch({changes:{from:0,to:editor.cm.state.doc.length,insert:beforeScratchSource}});p.clearMergeSelection();p._toolbarAnchor=null;p.scanEdit();p.activateCell(document.getElementById('existing'),document.getElementById('existing').rows[1].cells[0]);});
 await page.evaluate(()=>{document.querySelector('.workspace-leaf-content').style.width='';document.getElementById('existing').parentElement.scrollTop=0;document.getElementById('existing').parentElement.scrollLeft=0;Object.defineProperty(window,'visualViewport',{configurable:true,value:{width:1000,height:1100,offsetTop:0,offsetLeft:0,addEventListener(){},removeEventListener(){}}});p._ttViewport();});
 await page.screenshot({path:path.join(out,'android-table-dark.png'),fullPage:true});
 await page.evaluate(()=>document.body.classList.remove('theme-dark'));await page.screenshot({path:path.join(out,'android-table-light.png'),fullPage:true});
 await check('unload reveals original cells and removes added controls',async()=>{await page.evaluate(()=>p.onunload());a.equal(await page.locator('.tt-open,.tt-row-handle,.tt-toolbar').count(),0);a.equal(await page.locator('#tables table').count(),2);a.equal(await page.evaluate(()=>JSON.stringify(testGrids())===originalGrids),true);a.equal(await page.locator('.tcr-merged-hidden').count(),0);});
 a.deepEqual(errors,[]);fs.writeFileSync(path.join(out,'ui-results.json'),JSON.stringify({passed:results.length,results,errors},null,2));console.log('UI checks passed: '+results.length);
 }catch(e){fs.writeFileSync(path.join(out,'ui-results.json'),JSON.stringify({passed:results.length,results,errors,failure:e.stack},null,2));console.error(e);process.exitCode=1;}finally{await browser?.close();server.close();}})();
