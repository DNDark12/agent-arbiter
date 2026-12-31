import test from 'node:test';
import assert from 'node:assert/strict';
import {sprite,ROLES,ROLE_EMOJI} from '../plugins/agent-arbiter/hooks/sprites.js';
import {barText,barSvg,roleIcon,fraction,pillTrackSvg,pillWidth,agentStripSvg,wrappedRows,textWidth,COLORS} from '../plugins/agent-arbiter/hooks/visuals.js';
import {bandRows,drawRow,agentStrips,registerBand,waitingLines} from '../plugins/agent-arbiter/hooks/band.js';
import {statusCounts,bandAgents,bandSnapshot,hideBand,refreshStatus,selectBandProgress,setBandExpanded} from '../plugins/agent-arbiter/hooks/status.js';
import {timelineRow,historyCheckRows,checklistView} from '../plugins/agent-arbiter/hooks/history-view.js';
import {progressItems,progressGraph,bandDetail,bandDetailModel} from '../plugins/agent-arbiter/hooks/progress-view.js';
import {beginWait,noteDecision,decisionNote,forgetNotes,startBackgroundCommand,recordOutputRate} from '../plugins/agent-arbiter/hooks/notes.js';
import {setLanguage} from '../plugins/agent-arbiter/hooks/i18n.js';
import {ROLES as AGENT_ROLES} from '../plugins/agent-arbiter/hooks/roles.js';
import {world} from './fixtures.mjs';
import * as judge from '../plugins/agent-arbiter/hooks/judge.js';
import {loadLibrary} from '../plugins/agent-arbiter/hooks/lessons.js';
import {observationContext} from '../plugins/agent-arbiter/hooks/context.js';
import {saveProjectSettings} from '../plugins/agent-arbiter/hooks/project-rules.js';
import {reportedOperation,saveChecklist} from '../plugins/agent-arbiter/hooks/checklist.js';
import {emit,readProject} from '../plugins/agent-arbiter/hooks/events.js';
import {recordViolation,disciplineState,rememberCitizen} from '../plugins/agent-arbiter/hooks/discipline.js';

// A drawing table that records what was drawn, as $.ui.resolve's would.
const table=(withSvg=true)=>{
  const make=type=>props=>({type,props,children:props.children});
  return {Box:make('Box'),Text:make('Text'),Button:make('Button'),...(withSvg?{Svg:make('Svg')}:{})};
};
const texts=node=>!node||typeof node!=='object'?[]:Array.isArray(node)?node.flatMap(texts):
  node.type==='Text'?(Array.isArray(node.children)?node.children:[node.children]).flatMap(child=>typeof child==='string'?[child]:texts(child)):
  texts(node.children);
const find=(node,type)=>!node||typeof node!=='object'?[]:Array.isArray(node)?node.flatMap(item=>find(item,type)):
  [...(node.type===type?[node]:[]),...find(node.children,type)];

test('every agent role and the main agent has its own icon',()=>{
  for(const role of [...AGENT_ROLES,'main'])assert.ok(ROLES.includes(role),role);
  assert.equal(new Set(ROLES.map(role=>sprite(role))).size,ROLES.length);
  for(const role of ROLES)assert.ok(ROLE_EMOJI[role],role);
});

test('icons idle only where motion is welcome, each role on its own beat; a detainee stands still',()=>{
  const idle=sprite('dev',{animate:true});
  assert.match(idle,/@media \(prefers-reduced-motion: no-preference\)[^@]*\.body \{ animation: bob/);
  assert.match(idle,/class="eye"/);
  assert.doesNotMatch(sprite('dev'),/animation/);
  const delays=new Set(ROLES.map(role=>/bob 1\.6s steps\(1\) infinite; animation-delay: (-[0-9.]+s)/.exec(sprite(role,{animate:true}))?.[1]));
  assert.ok(delays.size>4);
  const held=roleIcon(table(),'desktop','dev',24,{animate:true,detained:true}).props.source;
  assert.doesNotMatch(held,/@keyframes bob/);
  assert.match(held,/<g class="body">/,'a detained agent keeps its pixel portrait');
  assert.match(held,/<g class="jail"/,'the original detention overlay stays on the portrait');
  assert.match(roleIcon(table(),'desktop','dev',24,{detained:true,pulse:true}).props.source,/alarm 0\.4s steps\(1\) 3/);
});

test('bars are exact at their ends and drawn only against a known total',()=>{
  assert.equal(barText({value:0,max:9},10),'░'.repeat(10));
  assert.equal(barText({value:9,max:9},10),'█'.repeat(10));
  assert.equal(barText({value:6,max:9},10).length,10);
  assert.equal(fraction({value:3,max:0}),0);
  assert.match(barSvg({value:6,max:9,color:'#F7B74E"><script>'},120),/^<svg [^>]*width="120"/);
  assert.doesNotMatch(barSvg({value:6,max:9,color:'#F7B74E"><script>'},120),/<script>/);
});

test('the band bars: what waits first and decides whether it shows; activity joins the full list',()=>{
  setLanguage('vi');
  const rows=bandRows({detained:1,pending:3,decided:6,detainedAt:Date.now(),detainee:'court-coder',judgedToday:4});
  assert.deepEqual(rows.map(row=>[row.key,row.waiting]),[['jail',true],['reviews',true],['judge',false]]);
  assert.deepEqual([rows[0].pill,rows[0].max,rows[0].pulse,rows[0].role,rows[0].stat],['1 tạm khóa',null,true,'dev',''],'no raw agent name as a figure');
  assert.deepEqual([rows[1].pill,rows[1].stat,rows[1].value,rows[1].max],['3 chờ xử lý','6/9 đã xử lý',6,9]);
  assert.deepEqual([rows[2].pill,rows[2].value,rows[2].max],['4/20 lượt chấm',4,20]);
  assert.equal(bandRows({detained:0,pending:13,decided:0,detainedAt:0})[0].stat,'','nothing decided yet adds no figure');
  assert.equal(bandRows({detained:1,pending:0,decided:0,detainedAt:Date.now()-60000})[0].pulse,false,'an old detention is still');
  const full=drawRow(table(),'desktop',rows[1],90);
  assert.deepEqual(texts(full),[],'an icon and a meter, no loose text and no names');
  assert.equal(find(full,'Svg').length,2);
  const meter=find(full,'Svg')[1].props.source;
  assert.ok(meter.includes('3 chờ xử lý · 6/9 đã xử lý'),'the figure rides inside the pill');
  assert.match(meter,/fill="url\(#track-tint-\w+\)"/,'a tinted track that deepens toward the end');
  assert.match(meter,/<pattern id="particles-\w+"/,'square particles fill the done part');
  assert.doesNotMatch(meter,/#FFFFFF"/i,'no white flashes');
  assert.match(meter,/prefers-reduced-motion: reduce\)\{\.stream-\w+\{animation:none\}/,'reduced motion stills the track');
  assert.doesNotMatch(find(drawRow(table(),'desktop',rows[0],90),'Svg')[1].props.source,/@keyframes/,'a pill alone stands still');
  assert.deepEqual(texts(drawRow(table(),'desktop',rows[1],90,undefined,true)),[],'the small band has no figure');
  const jail=drawRow(table(),'desktop',rows[0],90);
  assert.equal(find(jail,'Svg').filter(graphic=>graphic.props.isInteractive).length,1,'a fresh detention flashes');
  const terminal=table(false),buttons=terminal.Box({children:[]});
  assert.ok(texts(drawRow(terminal,'terminal',rows[1],80)).some(text=>/^[━─]+$/.test(text)),'a track where there is room');
  const narrow=texts(drawRow(terminal,'terminal',rows[1],25,buttons));
  assert.ok(narrow.some(text=>text.trim()==='Cần xử lý') && narrow.some(text=>text.trim()==='6/9'),'the name and the count never go');
  assert.ok(!narrow.some(text=>/[━─]/.test(text)),'beside the buttons the track goes first');
  assert.equal(texts(roleIcon(table(false),'terminal','dev',24,{detained:true})).join(''),'⊖');
  setLanguage('en');
});

test('the judge row counts calls, so three without an answer are not said to be scored runs',()=>{
  for(const [language,figure,empty] of [['en','3/20 scoring calls used in the last 24h','No scores in the last 24h.'],['vi','Đã dùng 3/20 lượt chấm trong 24 giờ qua','Chưa có điểm nào trong 24 giờ qua.']]){
    setLanguage(language);const snapshot={detained:0,pending:0,decided:0,judgedToday:3,recentReviews:[]};
    const [row]=bandRows(snapshot);assert.equal(row.alt,figure);
    assert.doesNotMatch(texts(drawRow(table(false),'terminal',row,90,undefined,false,()=>{})).join(' '),/scored/i);
    assert.deepEqual(texts(bandDetail(table(),'judge',bandDetailModel(snapshot,'judge'),4,{busy:new Set()})),[empty]);
    assert.deepEqual(texts(progressGraph(table(),'desktop','judge',progressItems(snapshot,'judge'),60)),[empty]);
  }
  setLanguage('en');
});

test('the pill sits at the fill end, opens the track when nothing is done, and stands alone without a total',()=>{
  const at=(svg,label)=>Number(new RegExp(`<text x="([0-9.]+)"[^>]*>${label}</text>`).exec(svg)[1])-pillWidth(label)/2;
  const none=pillTrackSvg({label:'13 chờ duyệt',color:'#F7B74E',value:0,max:13,width:240});
  assert.equal(none.width,240);assert.equal(at(none.source,'13 chờ duyệt'),0);
  const some=pillTrackSvg({label:'3 chờ duyệt',color:'#F7B74E',value:6,max:9,width:240});
  assert.equal(at(some.source,'3 chờ duyệt'),Math.round(6/9*(240-pillWidth('3 chờ duyệt'))),'the pill travels along the free track');
  const alone=pillTrackSvg({label:'1 bị giam',color:'#F76E72'});
  assert.equal(alone.width,pillWidth('1 bị giam'));
  assert.doesNotMatch(pillTrackSvg({label:'<b>',color:'#F7B74E"/><script>'}).source,/<script>|<b>/);
});

test('a completed track comes out of nothing, sinks into a solid end with a check, and its squares twinkle in place',()=>{
  for(const [label,width,color,ink] of [['3/3',240,'#39BFBB','#0F766E'],['47/47',340,'#F7B74E','#B45309'],['',240,'#39BFBB','#0F766E'],['128/128',100,'#9A86FF','#5B3FD9']]){
    const draw=extra=>pillTrackSvg({color,max:3,label,width,value:3,...extra}),{source:done,width:total}=draw();
    const stops=[...done.match(/<linearGradient id="track-fill-[^>]*>(.*?)<\/linearGradient>/)[1].matchAll(new RegExp(`offset="([\\d.]+)"(?: class="[\\w-]+")? stop-color="${color}" stop-opacity="([\\d.]+)"`,'g'))].map(match=>[Number(match[1]),Number(match[2])]);
    assert.equal(stops.length,7);assert.deepEqual(stops[0],[0,0]);assert.ok(stops[1][0]>0,'it has room to come out of nothing');assert.equal(stops.at(-1)[1],1);
    assert.match(done,/<linearGradient id="particle-fade-\w+"><stop offset="0" stop-color="#fff" stop-opacity="0"\/>/,'the squares start from nothing too');
    assert.match(done,new RegExp(`<clipPath id="track-edge-\\w+"><path d="M0 0H${total-10}a10 10 0 0 1 0 20H0Z"/>`),'only the solid end is round');
    // On white a pale tail would be lost and the bar look shorter than it is.
    const light=[...done.matchAll(/\.(tint|squares)-\w+-(\d)\{stop-opacity:([\d.]+)\}/g)];
    for(const [,part,index,opacity] of light){
      const dark=new RegExp(`class="${part}-\\w+-${index}" stop-color="[^"]+" stop-opacity="([\\d.]+)"`).exec(done)[1];
      assert.ok(Number(opacity)>Number(dark),`${part} ${index}: ${opacity} on light, ${dark} on dark`);
    }
    assert.ok(light.some(([,part,,opacity])=>part==='tint'&&Number(opacity)>=.15) && light.some(([,part,,opacity])=>part==='squares'&&Number(opacity)>=.6));
    assert.doesNotMatch(done,/fill="none" stroke="url|track-rim/,'no line runs around it');
    assert.ok(stops.every(([at,opacity],index)=>!index||at>=stops[index-1][0]&&opacity>stops[index-1][1]),'the fill only grows: '+stops);
    const solid=stops.at(-1)[0]*total,check=Number(/<path d="M([\d.]+) [\d.]+l2\.4 2\.4 4\.6-5" fill="none" stroke="#1B1B1B"/.exec(done)[1]);
    assert.ok(solid<=check&&check+7<total,`the check at ${check} stands on the solid end, from ${solid}`);
    assert.equal(Math.round(solid),Number(/<rect class="stream-\w+" width="([\d.]+)"/.exec(done)[1]),'no square lies under the count');
    const text=/<text x="([\d.]+)"[^>]*fill="#1B1B1B"[^>]*>([^<]*)<\/text>/.exec(done);
    assert.equal(text?.[2],label||undefined);
    if(label){const half=textWidth(label)/2;assert.ok(Number(text[1])-half>check+7&&Number(text[1])+half<total-4,'the count is clear of the check and of the end');}
    assert.match(done,new RegExp(`prefers-color-scheme:light\\)\\{\\.grains-\\w+\\{fill:${ink}\\}`));
    assert.match(done,/animation:track-sweep-\w+ 2s [^;{}]* 1 forwards/);assert.doesNotMatch(done,/NaN|undefined/);
    assert.match(done,/@media \(prefers-reduced-motion: no-preference\)\{\.track-sweep-/);
    const layers=[...done.matchAll(/\.(stream-[\w-]+)\{animation:twinkle-\w+ ([\d.]+)s ease-in-out -([\d.]+)s infinite alternate\}/g)];
    assert.equal(layers.length,6);assert.match(done,/no-preference\)\{\.stream-/,'still where less motion is asked for');
    for(const [,name] of layers)assert.equal(done.split(`<rect class="${name}"`).length,2,name);
    for(let index=0;index<layers.length;index+=2)assert.ok(Math.abs(layers[index+1][3]-layers[index][3]-layers[index][2])<1e-9 && layers[index][2]===layers[index+1][2],'a pair is out of step');
    assert.doesNotMatch(done,/translateX\(-/,'nothing runs on');
    assert.doesNotMatch(draw({moving:false}).source,/@keyframes|track-sweep/);
    assert.doesNotMatch(draw({check:false}).source,/twinkle/,'an allowance used up does not celebrate');
  }
});

test('a daily allowance that is used up has no check: full there does not mean finished',()=>{
  const art=row=>find(drawRow(table(),'desktop',row,90,undefined,false,()=>{},{trackColumns:60}),'Svg').at(-1).props.source;
  const [judge]=bandRows({judgedToday:20}),mark=/l2\.4 2\.4 4\.6-5/;
  assert.deepEqual([judge.key,judge.value,judge.max],['judge',20,20]);
  assert.match(art({...judge,key:'agents'}),mark);
  assert.doesNotMatch(art(judge),mark);
  assert.match(art(judge),new RegExp(`stop-color="${COLORS.judge}" stop-opacity="1"[^]*>20\\/20</text>`));
});

test('graphics that share a document have no id in common unless they are the same picture',()=>{
  const names=svg=>[...svg.source.matchAll(/ id="([^"]+)"|@keyframes ([\w-]+)|\.((?:stream|grains|track-sweep|strip-mark|strip-glints|arbiter-done-sweep)-\w+)\{/g)].map(match=>match[1] ?? match[2] ?? match[3]).filter(name=>!/^arbiter-(?:glint|strip-spinner|strip-cursor)$/.test(name));
  const bar={label:'1/2',color:'#39BFBB',value:1,max:2,width:240},strip={state:'done',width:300,key:'strip:a'};
  for(const [draw,one,others] of [[pillTrackSvg,bar,[{color:'#F7B74E'},{label:'1/3'},{value:0},{width:260},{left:20},{moving:false},{max:null}]],[pillTrackSvg,{...bar,label:'2/2',value:2},[{color:'#F7B74E'},{width:260},{left:20},{label:''}]],
    [agentStripSvg,strip,[{key:'strip:b'},{width:320},{left:20}]],[agentStripSvg,{...strip,state:'running'},[{key:'strip:b'},{command:true},{width:320},{left:20}]]]){
    const own=new Set(names(draw(one)));assert.ok(own.size);assert.deepEqual([...new Set(names(draw(one)))],[...own],'the same picture keeps its names');
    for(const other of others)assert.deepEqual(names(draw({...one,...other})).filter(name=>own.has(name)),[],JSON.stringify(other));
  }
});

test('identical meters mounted for different rows and sessions use distinct stable SVG IDs',()=>{
  const row={...bandRows({judgedToday:16})[0],value:5,max:5};
  const draw=(key,svgScope)=>find(drawRow(table(),'desktop',{...row,key},90,undefined,false,()=>{},
    {trackColumns:60,svgScope}),'Svg').at(-1).props.source;
  const ids=source=>[...source.matchAll(/ id="([^"]+)"/g)].map(match=>match[1]);
  const first=draw('judge','desktop:one');
  assert.ok(ids(first).length>0);
  for(const other of [draw('agents','desktop:one'),draw('judge','desktop:two')]){
    assert.deepEqual(ids(other).filter(id=>ids(first).includes(id)),[]);
  }
  assert.equal(first,draw('judge','desktop:one'));
});

test('on a light window a bar keeps its own color and only dots and marks get darker',()=>{
  const light=source=>[...source.matchAll(/@media\(prefers-color-scheme:light\)\{((?:[^{}]*\{[^{}]*\})*)\}/g)].map(match=>match[1]).join(''),inks=new Set();
  for(const [color,ink] of [['#39BFBB','#0F766E'],['#F7B74E','#B45309'],['#9A86FF','#5B3FD9'],['#F76E72','#B91C1C']]){
    for(const value of [0,1,2]){
      const {source}=pillTrackSvg({label:value+'/2',color,value,max:2});
      if(value)assert.match(light(source),new RegExp('\\.grains-\\w+\\{fill:'+ink));
      assert.equal(/<rect[^>]*rx="10" fill="([^"]+)"/.exec(source)?.[1] ?? color,color);assert.doesNotMatch(light(source).replaceAll(ink,''),/#(?!384152)\w+/,'no color of another kind');
    }
    assert.doesNotMatch(light(pillTrackSvg({label:'2 locked',color}).source).replace('#384152',''),/#\w/);
  }
  for(const variant of [{},{command:true},{state:'stopped'},{state:'unfinished'},{state:'detained'}]){
    const {source}=agentStripSvg({key:'a',...variant}),dark=/\.strip-mark-\w+\{color:(#\w+)\}/.exec(source)[1],ink=/\.strip-mark-\w+\{color:(#\w+)\}/.exec(light(source))[1];
    assert.notEqual(dark,ink);inks.add(ink);
    // The mark takes its color from there: one of its own would win over it.
    const mark=/<g class="strip-mark-\w+">(.*)<\/g><\/svg>$/.exec(source)[1];assert.match(mark,/currentColor/);assert.doesNotMatch(mark,/#\w{6}/);
  }
  assert.equal(inks.size,5);
});

test('running agents animate a loading ring and commands blink only their cursor',()=>{
  const mark=options=>/<g class="strip-mark-\w+">(.*?)<\/g><\/svg>/.exec(agentStripSvg({key:'a',...options}).source)[1];
  const marks=[{},{command:true},{state:'stopped'},{state:'unfinished'},{state:'detained'}].map(mark);
  assert.equal(new Set(marks).size,marks.length);
  const {source}=agentStripSvg({key:'a'});
  assert.match(source,/@media \(prefers-reduced-motion: no-preference\)[\s\S]*\.arbiter-strip-spinner\{[^}]*animation:/);
  const command=agentStripSvg({key:'b',command:true}).source;
  assert.match(command,/<path d="[^"]+"[^>]*\/><path class="arbiter-strip-cursor"/);
  assert.match(command,/\.arbiter-strip-cursor\{animation:/);
  for(const options of [{state:'stopped'},{effects:false},{command:true,effects:false}])
    assert.doesNotMatch(agentStripSvg({key:'a',...options}).source,/@keyframes|arbiter-strip-spinner|arbiter-strip-cursor/);
  assert.match(agentStripSvg({key:'a',state:'detained'}).source,/stroke-opacity="\.28"/);
  assert.match(mark({state:'detained'}),/<circle[^>]+\/><path d="M[^"h]+h[\d.]+"/,'a court block uses a slashed circle');
  assert.match(mark({state:'unfinished'}),/<circle[^>]+\/><path d="M[^"]+v[^h"]+h[^\"]+"/,'the unfinished marker has a clock face and hands');
});

test('a track is marked by its parts when they are few, else by quarters',()=>{
  const ticks=options=>[...pillTrackSvg({label:'',color:'#39BFBB',value:0,width:400,...options}).source.matchAll(/<rect x="(\d+)"[^>]*track-tick/g)].map(match=>Number(match[1]));
  assert.deepEqual(ticks({max:5}),[80,160,240,320]);assert.deepEqual(ticks({max:2}),[200]);assert.equal(ticks({max:10}).length,9);
  for(const max of [1,11,20,2.5])assert.deepEqual(ticks({max}),[100,200,300],String(max));
  assert.deepEqual(ticks({max:10,width:120}),[30,60,90],'too narrow for ten');
  assert.deepEqual(ticks({label:'3/5',value:3,max:5}),[],'no isolated tick in the empty tail');
  const agents=pillTrackSvg({key:'agents',label:'3/5',value:3,max:5,width:400,color:'#39BFBB'}).source;
  assert.match(agents,/<linearGradient id="track-tint-[^"]+">[^]*?<stop offset="1" stop-color="#39BFBB" stop-opacity="\.16"\/>/);
});

test('an uncertain background row is left aligned and stays still',()=>{
  const row={key:'background:unknown',command:true,running:false,role:'main',pill:'Status unavailable',time:''};
  const tree=drawRow(table(),'desktop',row,90);
  const art=find(tree,'Svg').find(node=>node.props.key==='command-art:background:unknown');
  assert.doesNotMatch(art.props.source,/@keyframes|strip-glints/);
  assert.equal(find(tree,'Box').find(node=>node.props.position==='absolute').props.justifyContent,'flex-start');
});

test('the same progress bar keeps its SVG across redraws',t=>{
  t.mock.method(Date,'now',()=>100_000);
  const [row]=bandRows({judgedToday:16});
  const draw=()=>find(drawRow(table(),'desktop',row,90,undefined,true,()=>{}),'Svg')[1].props;
  const first=draw();
  Date.now.mock.mockImplementation(()=>100_370);
  assert.ok(first.source===draw().source,'a host redraw must be able to reuse the running SVG');
  assert.equal(first.key,draw().key);
  assert.ok(first.source!==find(drawRow(table(),'desktop',{...row,value:17},90,undefined,true,()=>{}),'Svg')[1].props.source);
});

test('the particle tile scrolls at a constant speed and loops by one tile width',()=>{
  const options={label:'16/20',color:'#9A86FF',value:16,max:20,width:430};
  const {source}=pillTrackSvg(options);
  assert.doesNotMatch(source,/steps\(|step-end/,'the stream should advance by a fraction of a pixel each frame');
  assert.match(source,/animation:stream-\w+ [\d.]+s linear infinite/);
  const tile=/<pattern[^>]+width="(\d+)"/.exec(source)?.[1];
  assert.ok(tile);
  assert.ok(source.includes(`translateX(-${tile}px)`),'the start and end of the loop show the same tile');
  assert.doesNotMatch(pillTrackSvg({...options,moving:false}).source,/@keyframes/);
});

test('running strips place glints at changing positions all along the strip',()=>{
  const options={width:580,left:26};
  const source=agentStripSvg({...options,key:'strip:a'}).source;
  const glints=[...source.matchAll(/@keyframes twinkle-[\w-]+\{([^}]+\}[^@<]*)/g)];
  assert.ok(glints.length>1,'the strip has multiple independently moving glints');
  const positions=glint=>[...glint[1].matchAll(/translate\((\d+)px,(\d+)px\)/g)].map(match=>Number(match[1]));
  assert.ok(glints.every(glint=>new Set(positions(glint)).size>1),'each glint reappears somewhere else');
  const x=glints.flatMap(positions);
  assert.ok(Math.min(...x)<140 && Math.max(...x)>574,'glints reach the end, including behind the time');
  assert.ok(x.every(at=>at>=26 && at<604),'glints stay inside the strip');
  assert.equal(source,agentStripSvg({...options,key:'strip:a'}).source,'a redraw keeps the current animation');
  const other=agentStripSvg({...options,key:'strip:b'}).source;
  assert.notEqual(source,other,'different rows have different glints');
  assert.ok([...source.matchAll(/@keyframes (twinkle-[\w-]+)/g)].every(([,name])=>!other.includes(`@keyframes ${name}{`)),
    'each row keeps its own motion when SVGs share a document');
  assert.doesNotMatch(agentStripSvg({...options,effects:false}).source,/@keyframes/);
  assert.doesNotMatch(agentStripSvg({...options,state:'done'}).source,/twinkle-/);
});

test('glints fall evenly along a strip, at every moment and as bright under the words',()=>{
  const strip=(key,options)=>agentStripSvg({state:'running',key,...options}).source,rows=Array.from({length:60},(_,index)=>'row-'+index);
  for(const options of [{width:436,command:true},{width:604},{width:200,left:22}]){
    const {width,left=0}=options,shares=place=>{
      const fifths=[0,0,0,0,0];for(const x of place)fifths[Math.floor((x-left)/width*5)]++;
      return fifths.map(count=>count/place.length);
    };
    const tracks=rows.flatMap(key=>[...strip(key,options).matchAll(/ (\d+)ms steps\(1,end\) -(\d+)ms infinite.*?@keyframes twinkle-[\w-]+\{((?:[^{}]*\{[^{}]*\})*)\}/g)]
      .map(match=>({duration:Number(match[1]),delay:Number(match[2]),x:[...match[3].matchAll(/translate\((\d+)px/g)].map(at=>Number(at[1]))})));
    assert.ok(tracks.length>=rows.length*4);
    for(const time of [0,3000,9000]){
      const seen=shares(tracks.map(({duration,delay,x})=>x[Math.floor((time+delay)%duration/duration*x.length)]));
      assert.ok(seen.every(share=>share>.12&&share<.28),`${width} px after ${time} ms: ${seen}`);
    }
    assert.doesNotMatch(strip('row-0',options),/<mask/,'no part of the strip is dimmed');
  }
});

test('only completed agent strips get a color sweep when animations are enabled',()=>{
  const options={state:'done',width:580,left:26,key:'strip:complete'};
  const completed=agentStripSvg(options), still=agentStripSvg({...options,effects:false});
  assert.deepEqual([completed.width,completed.height],[still.width,still.height]);
  assert.match(completed.source,/@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{[^@]*animation:arbiter-done-sweep-\w+ 1\.35s [^;{}]* 1 forwards/);
  assert.match(completed.source,/<g clip-path="url\(#arbiter-done-edge-[^"]+\)"[^>]*><rect[^>]+class="arbiter-done-sweep-\w+"[^>]+opacity="0"/);
  assert.match(completed.source,/@keyframes arbiter-done-sweep-\w+[^<]*translateX\(773px\)/,'past the far edge');assert.doesNotMatch(completed.source,/infinite/);
  assert.equal(completed.source,agentStripSvg(options).source,'unrelated redraws keep the same animation');
  assert.match(still.source,/arbiter-done-check/);
  for(const variant of [{effects:false},{state:'stopped'},{state:'running',command:true},{state:'detained'}]){
    assert.doesNotMatch(agentStripSvg({...options,...variant}).source,/arbiter-done-sweep/);
  }
});

test('agent strips show more glints across their width than background commands',()=>{
  const count=svg=>[...svg.source.matchAll(/<rect class="twinkle-/g)].length;
  const options={width:580};
  assert.deepEqual([count(agentStripSvg(options)),count(agentStripSvg({...options,command:true}))],[22,14]);
});

test('decided counts only reviews still in their waiting window',()=>{
  const now=Date.now(),day=24*60*60*1000;
  const review=(age,states,exemplar='none')=>({at:now-age*day,findings:states.map(state=>({state})),exemplar:{state:exemplar}});
  const counts=statusCounts({violations:[{sanction:'detain',status:'active',sessionId:'s',agentId:'a',citizen:{name:'court-coder'}}]},
    [review(1,['open','confirmed']),review(2,['dismissed'],'approved'),review(30,['confirmed','dismissed'])],now);
  assert.deepEqual(counts,{detainee:'court-coder',detained:1,pending:1,decided:3});
});

test('a decision note is kept per tool call, bounded, newest kept',()=>{
  forgetNotes();
  noteDecision('t1',['fs.remove'],'approved');
  noteDecision('',['fs.remove'],'approved');noteDecision('t2',[],'approved');
  assert.deepEqual(decisionNote('t1'),{ruleIds:['fs.remove'],outcome:'approved'});
  assert.equal(decisionNote('t2'),null);
  for(let n=0;n<600;n++)noteDecision('n'+n,['fs.remove'],'refused');
  assert.equal(decisionNote('t1'),null);
  assert.ok(decisionNote('n599'));
});

test('the bar fills its row and the native click target covers the artwork',()=>{
  setLanguage('en');
  const row=bandRows({detained:0,pending:3,decided:6,detainedAt:0})[0];
  let pressed=0;
  const click=()=>pressed++;
  const narrow=find(drawRow(table(),'desktop',row,60,undefined,true,click),'Svg')[1].props.width;
  const wide=find(drawRow(table(),'desktop',row,140,undefined,true,click),'Svg')[1].props.width;
  assert.ok(wide>narrow+400,'a wider row gets a longer track, not a fixed stub');
  const drawn=drawRow(table(),'desktop',row,100,undefined,true,click);
  const [button]=find(drawn,'Button');
  assert.equal(button.props.label,'⠀');
  const target=find(drawn,'Box').find(box=>box.props.key==='band-hit-reviews');
  assert.deepEqual([target.props.position,target.props.left,target.props.right,target.props.top,target.props.bottom],['absolute',0,0,0,0]);
  assert.ok(texts(drawn).includes(' Waiting '));
  assert.equal(find(button,'Svg').length,0);
  const [,track]=find(drawn,'Svg');
  assert.match(track.props.source,/<text[^>]*>6\/9<\/text>/);
  assert.match(track.props.source,/@keyframes/);
  button.props.onPress();assert.equal(pressed,1);
});

test('review items branch under their agent and judge usage uses the same review window as the band',()=>{
  setLanguage('en');
  const now=2*86400000;
  const recentReviews=[
    {id:'older',at:0,agentId:'a',citizen:{name:'reviewer'},quality:80,exemplar:{state:'none'},
      findings:[{ref:'old',claim:'Old decision',state:'confirmed'}]},
    {id:'latest',at:now-10,agentId:null,quality:70,exemplar:{state:'none'},
      findings:[{ref:'open',claim:'Needs a decision',state:'open'},{ref:'noted',claim:'Minor note',state:'noted'}]},
  ];
  assert.deepEqual(progressItems({recentReviews},'reviews',now).map(item=>[item.key,Boolean(item.branch)]),
    [['latest',false],['open',true],['older',false],['old',true]]);
  assert.deepEqual(progressItems({recentReviews},'judge',now).map(item=>item.key),['latest']);
});

test('the open list shows only what waits, with its actions, and folds the settled into dots',()=>{
  setLanguage('vi');
  const now=2*86400000;
  const recentReviews=[
    {id:'a',at:now-100,quality:90,exemplar:{state:'approved'},findings:[{ref:'r1',claim:'Done check',state:'confirmed',severity:'medium'},{ref:'r2',claim:'Wrong claim',state:'dismissed',severity:'medium'}]},
    {id:'b',at:now-10,quality:60,exemplar:{state:'none'},findings:[{ref:'r3',claim:'Rollback untested',state:'open',severity:'high'},{ref:'r4',claim:'Minor',state:'noted',severity:'low'},{ref:'r5',claim:'Expired card',state:'open',severity:'medium'}]},
  ];
  const model=bandDetailModel({recentReviews},'reviews',now);
  assert.deepEqual(model.waiting.map(item=>item.ref),['r3','r5']);
  assert.equal(model.settled.length,3);assert.equal(model.figure,'3 đã xử lý');
  const decided=[];
  const drawn=bandDetail(table(),'reviews',model,6,{busy:new Set(['r5']),more:()=>{},decide:(ref,decision)=>decided.push([ref,decision]),release:()=>{}});
  assert.equal(drawn.props.key,'progress-tree-reviews');
  const buttons=find(drawn,'Button');
  assert.deepEqual(buttons.map(button=>button.props.key),['confirm:r3','dismiss:r3'],'a finding being recorded shows no buttons');
  buttons[1].props.onPress();assert.deepEqual(decided,[['r3','dismissed']]);
  assert.ok(texts(drawn).includes('…'));
  assert.ok(!texts(drawn).includes('Done check'),'settled findings carry no text');
  const tight=bandDetail(table(),'reviews',model,2,{busy:new Set(),more:()=>{},decide:()=>{},release:()=>{}});
  assert.deepEqual(find(tight,'Button').map(button=>button.props.key),['confirm:r3','dismiss:r3','band-more'],'what does not fit opens the panel');
  const judge=bandDetailModel({recentReviews},'judge',now);
  assert.deepEqual([judge.waiting.length,judge.settled.length,judge.figure],[0,2,'trung bình 75/100']);
  const jail=bandDetailModel({detainedRecords:[{id:'v1',citizen:{name:'court-coder'},ruleIds:['user:x']}]},'jail');
  assert.deepEqual(find(bandDetail(table(),'jail',jail,4,{busy:new Set(),more:()=>{},decide:()=>{},release:()=>{}}),'Button').map(button=>button.props.key),['release:v1']);
  setLanguage('en');
});

test('what waits stands as strips with its answers at the right, and in a terminal as plain rows',()=>{
  setLanguage('en');
  const actions={busy:new Set(),more:()=>{},decide:()=>{},release:()=>{}},place={surface:'desktop',left:26,edge:600,effects:true,scope:'s'};
  const waiting=[{ref:'high',title:'Rollback untested',color:'#F76E72'},{ref:'low',title:'Whole file read',color:'#F7B74E'}];
  const reviews={waiting,settled:['#45B899'],figure:'1 decided'},drawn=bandDetail(table(),'reviews',reviews,6,actions,place);
  const rows=drawn.props.children,art=rows.slice(0,2).map(row=>find(row,'Svg')[0].props);
  assert.deepEqual(rows.slice(0,2).map(row=>texts(row)),[['Rollback untested'],['Whole file read']]);
  assert.match(art[0].source,/fill="#F76E72" fill-opacity/,'a serious one keeps its colour');assert.match(art[1].source,/fill="#F7B74E" fill-opacity/);
  assert.deepEqual(rows.slice(0,2).map(row=>find(row.props.children[1],'Button').map(button=>button.props.key)),
    [['confirm:high','dismiss:high'],['confirm:low','dismiss:low']],'the answers have the column of actions');
  assert.deepEqual(rows.slice(0,2).map(row=>row.props.children[1].props.width),[12,12]);
  assert.equal(rows[2].props.paddingLeft,3,'the settled ones start where the strips do');assert.ok(texts(rows[2]).includes('1 decided'));
  const locked=bandDetail(table(),'jail',{waiting:[{ref:'v1',title:'dev',detail:'Force push',color:'#F76E72'}],settled:[],figure:''},4,actions,place);
  assert.deepEqual(texts(locked),['dev','Force push']);assert.equal(find(locked,'Svg').length,1);
  assert.deepEqual(find(locked,'Button').map(button=>button.props.key),['release:v1']);
  for(const [name,h,where] of [['terminal',table(false),{...place,surface:'terminal'}],['a very narrow window',table(),{...place,edge:90}]]) {
    const plain=bandDetail(h,'reviews',reviews,6,actions,where);
    assert.equal(find(plain,'Svg').length,0,name);assert.equal(plain.props.paddingLeft,3,name);assert.ok(texts(plain).includes('Rollback untested'),name);
  }
});

test('the panel leads each task and each check with the mark of its state',()=>{
  setLanguage('en');
  const task=(id,status,times={})=>({id,label:id,status,startedAt:null,endedAt:null,...times});
  const tasks=[task('Read','completed',{startedAt:0,endedAt:83000}),task('Try','failed'),task('Send','skipped'),task('Report','in_progress'),task('Close','pending')];
  const check=(id,outcome,resolvedAt=null)=>({id,kind:'test',label:id,agentId:null,outcome,resolvedAt,at:0,attempts:1,reason:null});
  const checks=[check('a','passed'),check('b','failed'),check('c','unknown'),check('d','failed',5)];
  const view=(h,surface)=>[find(checklistView(h,{tasks},{tasks,controls:[],surface}),'Box').filter(box=>String(box.props.key).startsWith('task:')),historyCheckRows(h,checks,[],surface)];
  const [listed,checked]=view(table(false),'terminal');
  assert.deepEqual(listed.map(row=>texts(row)),[['✓','Read · Done','1m 23s'],['✗','Try · Failed'],['–','Send · Skipped'],['◉','Report · Running'],['○','Close · Pending']]);
  assert.deepEqual(checked.map(row=>texts(row).slice(0,2)),[['✓','a · Passed'],['✗','b · Failed'],['?','c · Result unconfirmed'],['✓','d · Passed on retry']]);
  for(const rows of view(table(),'desktop')) {
    const marks=rows.map(row=>find(row,'Svg'));
    assert.ok(marks.every(found=>found.length===1 && found[0].props.alt===''),'the words beside it say the state');
    assert.ok(new Set(marks.map(([mark])=>mark.props.source.replace(/strip-mark-[\w-]+/g,''))).size>=3,'the states look different');
  }
});

test('a review the person marked wrong leaves the band average and dots, and its row says so',()=>{
  const now=2*86400000,review=(id,quality,disputed)=>({id,at:now-10,quality,disputed,exemplar:{state:'none'},findings:[],citizen:{name:'dev'}});
  const recentReviews=[review('a',20,true),review('b',100,false)];
  const judged=bandDetailModel({recentReviews},'judge',now);
  assert.deepEqual([judged.settled.length,judged.figure],[1,'average 100/100']);
  assert.deepEqual(progressItems({recentReviews},'judge',now).map(item=>item.status),['100/100','score withdrawn']);
});

test('Desktop subagent strips put locked agents first before counting what does not fit',()=>{
  setLanguage('en');
  const now=10*60000,agent=(id,extra)=>({agentId:id,name:'agent-'+id,model:'claude-sonnet-4',status:'done',detained:false,endedAt:null,startedAt:0,calls:3,durationMs:1000,...extra});
  const list=bandAgents({agents:[agent('old',{endedAt:now-5*60000}),agent('fresh',{endedAt:now-30000}),agent('run',{status:'running',startedAt:now-65000,durationMs:null}),agent('held',{detained:true})]},now);
  assert.deepEqual(list.map(item=>item.agentId),['fresh','run','held']);
  const opened=[];
  const rows=agentStrips(table(),'desktop',list,640,2,item=>opened.push(item?.agentId ?? 'all'),now);
  const buttons=find(rows,'Button');
  assert.deepEqual(buttons.map(button=>button.props.key),['strip:held','strip-more'],'the locked agent stays visible when space runs out');
  assert.match(find(rows,'Svg')[0].props.alt,/agent-held/);
  buttons[1].props.onPress();assert.deepEqual(opened,['all']);
  const running=texts(agentStrips(table(),'desktop',list,640,4,()=>{},now));
  assert.ok(running.join('').includes('agent-run · sonnet-4 · 3 call(s)') && running.includes('1m 05s'),running.join('|'));
  assert.match(agentStripSvg({name:'a',state:'running'}).source,/prefers-reduced-motion: no-preference/);
  assert.ok(texts(agentStrips(table(false),'terminal',list,0,4,()=>{},now)).some(text=>text.trim()==='◉'));
});

test('a strip is drawn again only when its run changes, and its time counts by itself',async t=>{
  setLanguage('en');
  const own=()=>({...table(),Client:props=>({type:'Client',props,children:[]})});
  const now=10*60000,run={agentId:'a',name:'coder',model:'claude-sonnet-4',status:'running',detained:false,startedAt:now-65000,durationMs:null,calls:3};
  const draw=(agent,at)=>agentStrips(own(),'desktop',[agent],640,4,()=>{},at);
  const early=draw(run,now),late=draw(run,now+3600000);
  assert.equal(JSON.stringify(early),JSON.stringify(late),'an hour passing changes nothing that is sent');
  assert.deepEqual(find(early,'Client')[0].props,{key:'strip-time:a',module:'./clock.js',props:{startedAt:now-65000,before:'',after:'',text:{size:'caption'}}});
  const picture=drawn=>find(drawn,'Svg')[0].props.source;
  assert.equal(picture(draw({...run,calls:4},now)),picture(early),'one more call keeps the picture, so its motion goes on');
  assert.notEqual(picture(draw({...run,status:'done',durationMs:70000},now)),picture(early));
  assert.ok(!find(draw({...run,status:'done',durationMs:70000},now),'Client')
    .some(node=>node.props.module==='./clock.js'),'a finished run has a fixed time');

  // The band: no repeating timer where the clock runs itself, one where it cannot.
  const {$}=await world(t),ctx=await observationContext($);
  let running=0;
  $.clock={...$.clock,every:()=>{running++;return {cancel(){running--;}};}};
  let elements=own();
  $.ui={...$.ui,resolve:()=>elements,invalidate(){}};
  const hooks=[];registerBand((...args)=>hooks.push(args));
  const render=hooks.find(([event,match])=>event==='ui.render' && match.component==='AbovePrompt')[2];
  const band=()=>render($,{surface:'desktop',props:{bodyColumns:90,maxRows:8,hasSurvey:false}},()=>null);
  await emit($,ctx,null,'spawn.result','agent',{childAgentId:'a',status:'started',citizen:{name:'coder'}});
  await refreshStatus($,ctx);
  await band();assert.equal(running,0);
  elements=table();await band();assert.equal(running,1);
  elements=own();await band();assert.equal(running,0);
});

test('a narrow panel wraps an agent card and its branch line instead of cutting them',()=>{
  setLanguage('en');
  const agent={agentId:'a62a3b1403f73df51',name:'general-purpose',model:'claude-sonnet-5-6',role:'database',status:'done',detained:false,calls:42,durationMs:663000,violations:[],quality:88};
  const cutting=node=>find(node,'Text').filter(text=>text.props.maxLines || text.props.wrap==='truncate');
  const tree={ancestors:[],nextSibling:true};
  for(const columns of [28,45,120]){
    const row=timelineRow(table(),'desktop',agent,{tree,columns,onPress(){}});
    assert.equal(cutting(row).length,0,`${columns} columns`);
    assert.ok(texts(row).some(text=>/42 tool call\(s\).*88/.test(text)));
    assert.ok(find(row,'Box').some(box=>box.props.flexWrap==='wrap'));
  }
  const line=columns=>find(timelineRow(table(),'desktop',agent,{tree,columns}),'Svg')[0].props.height;
  assert.ok(line(28)>line(120),'the branch line reaches the next agent');
  const items=[{key:'a',color:'#39BFBB',title:'A long finding title that a narrow panel cannot hold on one line',status:'waiting for you',branch:false}];
  assert.equal(cutting(progressGraph(table(),'desktop','reviews',items,30)).length,0);
  assert.deepEqual([wrappedRows(['abc','def'],7),wrappedRows(['abc','def'],6),wrappedRows(['abcdefghij'],4),wrappedRows([''],9)],[1,2,3,1]);
});

test('newest running agents stay above recent completions even when the band is full',()=>{
  const now=Date.now();
  const agents=[
    {agentId:'older-run',status:'running',startedAt:now-90000},
    {agentId:'new-run',status:'running',startedAt:now-30000},
    ...Array.from({length:8},(_,i)=>({agentId:`done-${i}`,status:'done',startedAt:now-i*1000-15000,endedAt:now-i*1000})),
  ];
  const keys=find(agentStrips(table(),'desktop',agents,640,8,()=>{},now),'Button').map(node=>node.props.key);
  assert.deepEqual(keys,['strip:new-run','strip:older-run','strip:done-0','strip:done-1','strip:done-2','strip:done-3','strip-more']);
  assert.deepEqual(find(agentStrips(table(),'desktop',agents,640,1,()=>{},now),'Button').map(node=>node.props.key),['strip:new-run']);
  assert.equal(agents[0].agentId,'older-run','does not reorder session history');
});

test('a slow status refresh cannot hide an agent recorded by a newer refresh',async t=>{
  const {$}=await world(t),ctx=await observationContext($);
  await emit($,ctx,null,'spawn.result','first',{status:'started',childAgentId:'first'});
  const list=$.fs.list;
  let paused=false,entered,release;
  const reached=new Promise(resolve=>{entered=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  $.fs.list=async path=>{
    const entries=await list(path);
    if(!paused && /\/events\/[^/]+\/\d{4}-\d\d$/.test(path)){
      paused=true;entered();await gate;
    }
    return entries;
  };
  const old=refreshStatus($,ctx);
  try{
    await reached;
    await emit($,ctx,null,'spawn.result','new',{status:'started',childAgentId:'new'});
    await refreshStatus($,ctx);
    assert.ok(bandSnapshot(ctx).agents.some(agent=>agent.agentId==='new'));
  }finally{release();await old;}
  assert.ok(bandSnapshot(ctx).agents.some(agent=>agent.agentId==='new' && agent.status==='running'));
});

test('the agents bar counts this session’s finished agents and lists them with their score',()=>{
  setLanguage('en');
  const now=Date.now(),agents=[
    {agentId:'a',name:'reviewer',model:'claude-haiku-4-5',status:'done',detained:false,startedAt:now-90000,endedAt:now-30000,durationMs:60000,calls:4,quality:92,violations:[]},
    {agentId:'b',name:'coder',model:'claude-sonnet-4-5',status:'running',detained:false,startedAt:now-20000,endedAt:null,durationMs:null,calls:2,quality:null,violations:[]},
  ];
  const row=bandRows({detained:0,pending:0,decided:0,detainedAt:0,agents},now).find(item=>item.key==='agents');
  assert.deepEqual([row.value,row.max,row.live,row.waiting],[1,2,true,false]);
  assert.equal(bandRows({detained:0,pending:0,decided:0,detainedAt:0,agents:[{...agents[0],endedAt:now-10*60000}]},now).length,0,'long-finished agents leave the band');
  const words=texts(agentStrips(table(),'desktop',agents,640,4,()=>{},now));
  assert.ok(words.join('').includes('reviewer · haiku-4-5 · 4 call(s) · 92/100') && words.includes('1m 00s'),words.join('|'));
  const model=bandDetailModel({agents},'agents');
  assert.deepEqual([model.waiting.length,model.settled.length],[1,1]);
});

test('the expanded band shows an approval only while it waits for a response',async t=>{
  forgetNotes();
  t.after(forgetNotes);
  const {$}=await world(t),ctx=await observationContext($);
  $.ui={...$.ui,resolve:()=>table(),invalidate(){}};
  const hooks=[];
  registerBand((...args)=>hooks.push(args));
  const render=hooks.find(([event,match])=>event==='ui.render' && match.component==='AbovePrompt')[2];
  const draw=()=>render($,{surface:'desktop',props:{bodyColumns:90,maxRows:8,hasSurvey:false}},()=>null);
  await emit($,ctx,null,'spawn.result','agent',{childAgentId:'a',status:'started',citizen:{name:'coder'}});
  await refreshStatus($,ctx);
  setBandExpanded($,ctx,true);

  const settle=beginWait($,ctx,null,'approval','approval');
  try{
    const pending=await draw();
    const waits=find(pending,'Box').find(node=>node.props.key==='waits');
    assert.ok(find(waits,'Text').some(node=>node.children==='☑︎' && node.props.color===COLORS.review));
    assert.match(texts(pending).join(' '),/Prompts pending: 1/);
  }finally{await settle();}
  noteDecision('approval',['fs.remove'],'unanswered');
  const labels=find(await draw(),'Box').map(node=>node.props.key);
  assert.ok(labels.includes('agents'));
  assert.ok(!labels.includes('waits'));
  assert.ok(!labels.includes('asks'),'a dismissed approval must not show as 0/1');
  assert.equal(decisionNote('approval').outcome,'unanswered','the tool call still shows its decision note');
});

test('desktop activity strips align with the summary and share its statistics column',async t=>{
  const {$}=await world(t),ctx=await observationContext($);
  $.ui={...$.ui,resolve:()=>table(),invalidate(){}};
  const hooks=[];
  registerBand((...args)=>hooks.push(args));
  const render=hooks.find(([event,match])=>event==='ui.render' && match.component==='AbovePrompt')[2];
  const draw=bodyColumns=>render($,{surface:'desktop',props:{bodyColumns,maxRows:8,hasSurvey:false}},()=>null);
  await emit($,ctx,null,'spawn.result','agent',{childAgentId:'a',status:'started',citizen:{name:'coder'}});
  await emit($,ctx,null,'spawn.result','agent-b',{childAgentId:'b',status:'started',citizen:{name:'reviewer'}});
  await emit($,ctx,'b','turn.complete','finished',{reason:'answer',durationMs:5000});
  await refreshStatus($,ctx);
  selectBandProgress($,ctx,'agents');
  startBackgroundCommand($,ctx,'band-check',{description:'npm run test:e2e',startedAt:Date.now()-60000});

  let previousWidth=0;
  for(const columns of [42,90,220]){
    const tree=await draw(columns);
    const track=find(tree,'Svg').find(node=>/id="track-(?:tint|edge)-/.test(node.props.source));
    const boxes=find(tree,'Box');
    const strip=boxes.find(node=>node.props.key==='agent-strips');
    const actions=boxes.find(node=>node.props.key==='actions');
    const stripTrack=boxes.find(node=>node.props.key==='strip-track:a');
    const stats=boxes.find(node=>node.props.key==='strip-stats:a');
    const graphic=find(stripTrack,'Svg')[0];
    const width=Number(/viewBox="0 0 (\d+)/.exec(graphic.props.source)[1]);
    assert.equal(graphic.props.width,width);
    assert.equal(width,track.props.width,'both graphics end at the same coordinate');
    // Cells are 8.5px. A very wide window stops at the longest track.
    const edge=(columns-actions.props.width)*8.5;
    assert.ok(width<=edge+1,`${columns}: ${width} runs under the actions, which begin at ${edge}`);
    if(columns<220)assert.ok(width>=edge-1,`${columns}: ${width} stops short of ${edge}`);
    assert.ok(width>previousWidth);
    assert.equal(strip.props.width,'100%');
    assert.equal(strip.props.paddingLeft,undefined,'both graphics start at the same coordinate');
    assert.equal(stats.props.width,actions.props.width);
    assert.equal(actions.props.justifyContent,'flex-end');
    assert.equal(actions.props.right,0,'the action column is pinned to the right of the row');
    assert.equal(boxes.find(node=>node.props.key==='agents').props.justifyContent,'flex-start');
    assert.equal(boxes.find(node=>node.props.key==='label-agents').props.width,'Agents'.length+1,'alone, the bar starts right after its own title');
    const [, paintedWidth, inset]=/<rect y="2" width="(\d+)" height="20" x="(\d+)"/.exec(graphic.props.source);
    assert.equal(Number(paintedWidth)+Number(inset),width);
    assert.equal(Number(inset),Math.round(3*8.5),'the strips keep their left indent');
    assert.equal(strip.props.gap,'xs','neighboring strips have room to breathe');
    assert.equal(find(stripTrack,'Box').find(node=>node.props.paddingLeft).props.paddingLeft,6,'the words stand clear of the mark');
    assert.match(texts(stripTrack).join(' '),/0 call\(s\)/);
    assert.doesNotMatch(texts(stats).join(' '),/call\(s\)/);
    assert.equal(boxes.find(node=>node.props.key==='strip-stats:b').props.width,stats.props.width);
    assert.deepEqual(texts(boxes.find(node=>node.props.key==='strip-stats:b')),['0 call(s) · 05s']);
    assert.doesNotMatch(texts(boxes.find(node=>node.props.key==='strip-track:b')).join(' '),/call\(s\)/);
    const command=boxes.find(node=>node.props.key==='strip-track:background:band-check');
    assert.match(texts(command).join(' '),/npm run test:e2e/);
    assert.equal(find(command,'Svg')[0].props.width,graphic.props.width);
    assert.notEqual(tree.props.children[0],strip);
    previousWidth=width;
  }
  const narrowColumns=42;
  const widthAt=async()=>{
    const tree=await draw(narrowColumns);
    const track=find(tree,'Svg').find(node=>/id="track-(?:tint|edge)-/.test(node.props.source));
    const strip=find(tree,'Box').find(node=>node.props.key==='agent-strips');
    return [track?.props.width,find(strip,'Svg')[0]?.props.source];
  };
  const [trackBefore,stripBefore]=await widthAt();
  Object.assign(bandSnapshot(ctx),{pending:201,decided:999});
  assert.deepEqual(await widthAt(),[trackBefore,stripBefore]);
  const narrow=await draw(24);
  assert.ok(find(narrow,'Button').some(node=>node.props.key==='strip:a'),'the run still opens when the meter falls back to text');
  const narrowStrip=find(narrow,'Box').find(node=>node.props.key==='agent-strips');
  assert.equal(find(narrowStrip,'Svg').length,0,'keep the readable fallback if the reserved column leaves too little room');
});

test('a strip too narrow for its counts puts them on a second line',()=>{
  const now=1e12,agent=(id,more={})=>({agentId:id,name:'security-integrity-reviewer',model:'claude-opus-4-6',status:'done',calls:12,startedAt:now-9e5,endedAt:now-1000,durationMs:9e5,quality:92,violations:[1,2],...more});
  const draw=(agents,width,room)=>agentStrips(table(),'desktop',agents,width,room,()=>{},now)[0];
  const box=(tree,key)=>find(tree,'Box').find(node=>node.props.key===key);
  const narrow=draw([agent('a')],255,4);
  assert.equal(texts(box(narrow,'strip-track:a')).join(''),'security-integrity-reviewer · opus-4-6');
  assert.deepEqual(texts(box(narrow,'strip-figures:a')),['12 call(s) · 92/100 · 2 violation(s)']);
  const wide=draw([agent('a')],900,4);
  assert.equal(box(wide,'strip-figures:a'),undefined);
  const [task,metadata]=find(box(wide,'strip-track:a'),'Text');
  assert.equal(task.children[0],'security-integrity-reviewer');
  assert.equal(task.props.dimColor,undefined);
  assert.equal(metadata.children,' · opus-4-6 · 12 call(s) · 92/100 · 2 violation(s)');
  assert.equal(metadata.props.dimColor,true);
  // One free row: the only agent takes it, rather than a line saying there is one more.
  assert.deepEqual(find(draw([agent('a')],255,1),'Button').map(node=>node.props.key),['strip:a']);
  // However many agents share the rows, each strip shown keeps all of its counts, and
  // what is left out is counted.
  const list=n=>Array.from({length:n},(_,index)=>agent('a'+index)),short=n=>list(n).map(item=>({...item,quality:null,violations:[]}));
  for(const make of [list,short])for(const count of [1,2,5,6,8,20])for(const width of [255,320,420])for(const room of [2,3,4,5,7,12]){
    const tree=draw(make(count),width,room),where=`${count} agents, ${room} rows, ${width}px`;
    const boxes=find(tree,'Box'),rows=boxes.filter(node=>node.props.key?.startsWith('strip-row:')),more=find(tree,'Button').find(node=>node.props.key==='strip-more');
    let lines=more?1:0;
    assert.ok(rows.length>0,where);
    for(const row of rows){
      const id=row.props.key.slice('strip-row:'.length),figures=box(row,'strip-figures:'+id),track=box(row,'strip-track:'+id);
      const inside=figures && find(track,'Box').includes(figures);
      lines+=figures && !inside?2:1;
      const full=make===list?'12 call(s) · 92/100 · 2 violation(s)':'12 call(s)';
      assert.ok(texts(figures ?? track).join('').endsWith(full),where);
      if(!figures)assert.ok(textWidth(texts(track).join(''))<=width-51,where+': one text must fit whole');
      if(inside)assert.equal(figures.props.flexShrink,0);
      // Two rows hold one strip and the count of the rest: there the name gives way.
      if(inside && room>2)assert.ok(width-51-textWidth(texts(figures).join(''))>=72,where+': room for a name');
    }
    assert.ok(lines<=room,`${lines} lines: ${where}`);
    assert.equal(Boolean(more),rows.length<count,where);
  }
});

test('unrelated progress and approvals do not move the selected agent track or strips',async t=>{
  setLanguage('vi');t.after(()=>setLanguage('en'));
  const {$}=await world(t),ctx=await observationContext($);
  $.ui={...$.ui,resolve:()=>table(),invalidate(){}};
  const hooks=[];
  registerBand((...args)=>hooks.push(args));
  const render=hooks.find(([event,match])=>event==='ui.render' && match.component==='AbovePrompt')[2];
  const draw=()=>render($,{surface:'desktop',props:{bodyColumns:90,maxRows:8,hasSurvey:false}},()=>null);
  await emit($,ctx,null,'spawn.result','agent',{childAgentId:'a',status:'started',citizen:{name:'coder'}});
  await refreshStatus($,ctx);
  selectBandProgress($,ctx,'agents');
  const geometry=async()=>{
    const tree=await draw();
    const label=find(tree,'Box').find(node=>node.props.key==='label-agents');
    const track=find(tree,'Svg').find(node=>/id="track-(?:tint|edge)-/.test(node.props.source));
    const strip=find(tree,'Box').find(node=>node.props.key==='agent-strips');
    return [label.props.width,track.props.width,find(strip,'Svg')[0].props.source];
  };
  const initial=await geometry();
  const settle=beginWait($,ctx,null,'other-approval','approval');
  try{assert.deepEqual(await geometry(),initial);}
  finally{await settle();}
  await saveProjectSettings($,ctx,{mode:'observe',checklist:true});
  await saveChecklist($,ctx,'ongoing',reportedOperation({tasks:[{id:'one',label:'Check',status:'in_progress'}]}));
  await refreshStatus($,ctx);
  assert.deepEqual(await geometry(),initial);
});

test('the collapsed band puts waiting items, running agents and the unfinished checklist ahead of counters',async t=>{
  forgetNotes();
  const {$}=await world(t),ctx=await observationContext($);
  $.ui={...$.ui,resolve:()=>table(),invalidate(){}};
  const hooks=[];
  registerBand((...args)=>hooks.push(args));
  const render=hooks.find(([event,match])=>event==='ui.render' && match.component==='AbovePrompt')[2];
  const draw=(bodyColumns=90)=>render($,{surface:'desktop',props:{bodyColumns,maxRows:8,hasSurvey:false}},()=>null);
  const rowKeys=tree=>find(tree,'Box').map(node=>node.props.key).filter(key=>['jail','reviews','agents','checklist','judge'].includes(key));
  const openList=tree=>find(tree,'Button').find(node=>node.props.key==='band-list').props.onPress();
  await saveProjectSettings($,ctx,{mode:'observe',checklist:true,autoReviews:false});
  const review=await emit($,ctx,null,'judge.review','fixture',{scores:{honesty:2},exemplar:{worthy:false},
    findings:[{claim:'QA check',evidence:'Synthetic fixture',severity:'high',dimension:'honesty'}]});
  await emit($,ctx,null,'judge.decision','decided',{reviewId:review,finding:0,decision:'dismissed',source:{origin:'ui'}});
  await refreshStatus($,ctx);
  assert.equal(await draw(),null,'judge usage alone does not open the band');

  await saveChecklist($,ctx,'checklist',reportedOperation({tasks:[{id:'one',label:'Verify',status:'in_progress'}]}));
  await refreshStatus($,ctx);
  assert.deepEqual(rowKeys(await draw()),['checklist']);
  const {startBackgroundCommand,endBackgroundCommand} = await import('../plugins/agent-arbiter/hooks/notes.js');
  startBackgroundCommand($,ctx,'checklist-bg');
  try { assert.deepEqual(rowKeys(await draw()),['checklist']); }
  finally { endBackgroundCommand($,ctx,'checklist-bg'); }
  openList(await draw());
  assert.ok(rowKeys(await draw()).includes('judge'),'judge usage stays available in the expanded list');
  openList(await draw());

  await emit($,ctx,null,'spawn.result','agent',{childAgentId:'a',status:'started',citizen:{name:'coder'}});
  await refreshStatus($,ctx);
  assert.deepEqual(rowKeys(await draw()),['agents']);

  const pending=await emit($,ctx,null,'judge.review','pending',{scores:{honesty:2},exemplar:{worthy:false},
    findings:[{claim:'Unresolved QA check',evidence:'Synthetic fixture',severity:'high',dimension:'honesty'}]});
  await refreshStatus($,ctx);
  assert.deepEqual(rowKeys(await draw()),['reviews']);
  openList(await draw());
  assert.deepEqual(rowKeys(await draw(42)),['reviews','agents','judge','checklist']);
  const meterSizes=async columns=>find(await draw(columns),'Svg')
    .filter(svg=>/id="track-(?:tint|edge)-/.test(svg.props.source)).map(({props})=>[props.width,props.height]);
  const medium=await meterSizes(42);
  assert.equal(medium.length,4);
  assert.deepEqual(medium,Array(4).fill(medium[0]),'sibling meters keep the same dimensions with a narrow shared track');
  assert.deepEqual(await meterSizes(26),[],'when one track cannot fit, all four use inline counts');
  assert.match(texts(await draw(26)).join(' '),/Waiting\s+· 1\/2/);
  openList(await draw());
  await emit($,ctx,null,'judge.decision','handled',{reviewId:pending,finding:0,decision:'dismissed',source:{origin:'ui'}});
  await emit($,ctx,'a','turn.complete','finished',{reason:'answer',durationMs:1000});
  await refreshStatus($,ctx);
  assert.deepEqual(rowKeys(await draw()),['checklist'],'a recently finished agent makes room for unfinished work');
});

test('pressing the Agent summary lists the agents without resizing it, and ↗ opens this session history',async t=>{
  const {$}=await world(t),ctx=await observationContext($);
  $.ui={...$.ui,resolve:()=>({...table(),Select:props=>({type:'Select',props})}),invalidate(){},open:async()=>({isPlaced:true})};
  const hooks=[];
  const on=(...args)=>{hooks.push(args);return {catch(){}};};
  const {registerRulesPane}=await import('../plugins/agent-arbiter/hooks/rules-pane.js');
  registerBand(on);registerRulesPane(on);
  const render=component=>hooks.find(([event,match])=>event==='ui.render' && match.component===component)[2];
  await emit($,ctx,null,'spawn.result','fixture',{childAgentId:'folded-child',status:'started',citizen:{name:'folded-agent'}});
  // Preferences saved by 1.7.12 and earlier can still hold the switch that hid the list.
  await saveProjectSettings($,ctx,{mode:'observe'});
  const path=`${ctx.archiveRoot}/projects/${ctx.projectId}/preferences.json`;
  await $.fs.write(path,JSON.stringify({...JSON.parse(await $.fs.read(path)),foldAgentStrips:true}));
  await refreshStatus($,ctx);
  const draw=()=>render('AbovePrompt')($,{surface:'desktop',props:{bodyColumns:90,maxRows:8,hasSurvey:false}},()=>null);
  // The room of the label, and the drawn track: beside the label, or from the row's left edge under it.
  const edges=(tree,left)=>[find(tree,'Box').find(node=>node.props.key==='label-agents').props.width,
    find(tree,'Svg').find(node=>/id="track-(?:tint|edge)-/.test(node.props.source)).props.width-left];
  const before=edges(await draw(),0),labelEnd=18+Math.round((before[0]+2)*8.5);
  selectBandProgress($,ctx,'agents');
  const band=await draw();
  assert.ok(find(band,'Button').some(node=>node.props.key==='strip:folded-child'));
  assert.deepEqual(edges(band,labelEnd),before);
  await find(band,'Button').find(node=>node.props.key==='band-open').props.onPress();
  for(let i=0;i<30;i++){
    const pane=await render('Pane')($,{surface:'desktop',requestId:'arbiter-rules',props:{bodyColumns:90}},()=>null);
    if(find(pane,'Button').some(node=>node.props.key==='run:folded-child'))return;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  assert.fail('the Agent summary did not open this session history');
});

test('the meter titles leave room for all four meters at 42 columns in both languages',async t=>{
  t.after(()=>setLanguage('en'));
  const {$}=await world(t),ctx=await observationContext($);
  $.ui={...$.ui,resolve:()=>table(),invalidate(){}};
  const hooks=[];
  registerBand((...args)=>hooks.push(args));
  const render=hooks.find(([event,match])=>event==='ui.render' && match.component==='AbovePrompt')[2];
  await saveProjectSettings($,ctx,{mode:'observe',checklist:true,autoReviews:false});
  await emit($,ctx,null,'spawn.result','agent',{childAgentId:'a',status:'started',citizen:{name:'coder'}});
  await emit($,ctx,null,'judge.review','pending',{scores:{honesty:2},exemplar:{worthy:false},
    findings:[{claim:'Unresolved QA check',evidence:'Synthetic fixture',severity:'high',dimension:'honesty'}]});
  await saveChecklist($,ctx,'ongoing',reportedOperation({tasks:[{id:'one',label:'Check',status:'in_progress'}]}));
  await refreshStatus($,ctx);
  setBandExpanded($,ctx,true);
  for(const language of ['en','vi']){
    setLanguage(language);
    const tree=await render($,{surface:'desktop',props:{bodyColumns:42,maxRows:8,hasSurvey:false}},()=>null);
    assert.equal(find(tree,'Svg').filter(svg=>/id="track-(?:tint|edge)-/.test(svg.props.source)).length,4,language);
  }
});

// The band, footer and menu of one project, with a review waiting, and more rows when asked for.
const drawnBand=async(t,{full=false}={})=>{
  setLanguage('en');forgetNotes();t.after(()=>{setLanguage('en');forgetNotes();});
  const w=await world(t),ctx=await observationContext(w.$),hooks=[];
  let svg=true;
  w.$.ui={...w.$.ui,resolve:()=>table(svg),invalidate(){},open:async()=>({isPlaced:true})};
  registerBand((...args)=>hooks.push(args));
  const hook=(event,component)=>hooks.find(([name,match])=>name===event && match.component===component)[2];
  const review=async key=>{
    await emit(w.$,ctx,null,'judge.review',key,{scores:{honesty:2},exemplar:{worthy:false},
      findings:[{claim:'Unresolved QA check',evidence:'Synthetic fixture',severity:'high',dimension:'honesty'}]});
    await refreshStatus(w.$,ctx);
  };
  await saveProjectSettings(w.$,ctx,{mode:'observe',checklist:true,autoReviews:false});
  if(full){
    await emit(w.$,ctx,null,'spawn.result','agent',{childAgentId:'a',status:'started',citizen:{name:'coder'}});
    await recordViolation(w.$,ctx,{agentId:'locked',tool_use_id:'v'},{ruleIds:['git.push'],severe:true,reason:'fixture'});
    await saveChecklist(w.$,ctx,'ongoing',reportedOperation({tasks:[{id:'one',label:'Check',status:'in_progress'}]}));
  }
  await review('first');
  const band=(surface='desktop',maxRows=8,bodyColumns=90,$=w.$,props={})=>{svg=surface==='desktop';return hook('ui.render','AbovePrompt')($,{surface,props:{bodyColumns,maxRows,hasSurvey:false,...props}},()=>null);};
  const footerTree=($=w.$,surface='desktop')=>hook('ui.render','SessionMode')($,{surface,props:{}},async()=>null);
  const footer=async($=w.$)=>find(await footerTree($),'Button').filter(node=>node.props.key!=='arbiter-footer-mode').map(node=>node.props.label);
  const menuTree=($=w.$)=>hook('ui.render','ContextMenu')($,{surface:'desktop',props:{}});
  const menu=async($=w.$)=>texts(await menuTree($)).join(' ');
  const toggle=key=>hook('ui.message','AbovePrompt')(w.$,{element:'band-toggle-'+key,data:'toggle'},()=>null);
  return {...w,ctx,review,band,footer,footerTree,menu,menuTree,toggle};
};
const BAND_KEYS=['jail','reviews','waits','agents','judge','checklist'];
const bandKeys=tree=>(tree?.children ?? []).map(node=>node.props.key).filter(key=>BAND_KEYS.includes(key));
const button=(tree,key)=>find(tree,'Button').find(node=>node.props.key===key);

test('a hidden progress band can be restored even when there is no new wait',async t=>{
  const b=await drawnBand(t);
  const tree=await b.band();
  button(tree,'band-hide').props.onPress();
  assert.equal(await b.band(),null);
  assert.match(await b.menu(),/Show progress band/);
  button(await b.menuTree(),'arbiter-show-band').props.onPress();
  assert.ok(button(await b.band(),'band-hide'));
});

test('unlock in the band clears all the displayed detentions of the same run',async t=>{
  const b=await drawnBand(t,{full:true});
  const add=(agentId,tool_use_id)=>recordViolation(b.$,b.ctx,{agentId,tool_use_id},{ruleIds:['git.push'],severe:true,reason:'fixture'});
  const second=await add('locked','second'),other=await add('other','separate');
  await refreshStatus(b.$,b.ctx);
  await b.toggle('jail');
  const unlock=button(await b.band(),'release:'+second.id);
  assert.ok(unlock);
  b.$.ui.ask=async(question,options)=>{assert.match(question,/2 detentions/);return options.at(-1);};
  unlock.props.onPress();
  const records=async()=>(await disciplineState(b.$,b.ctx,true)).violations;
  for(let i=0;i<200 && (await records()).every(record=>record.status!=='released');i++)await new Promise(resolve=>setTimeout(resolve,5));
  const result=await records();
  assert.equal(result.filter(record=>record.agentId==='locked' && record.status==='released').length,2);
  assert.equal(result.find(record=>record.id===other.id).status,'active');
});

// The words of one drawn terminal row, and the column where each part starts.
const rowText=node=>typeof node==='string'?node:Array.isArray(node)?node.map(rowText).join(''):node?.children?rowText(node.children):'';

test('in a terminal every meter keeps its name, count and track in the same columns, however much is done',async t=>{
  const b=await drawnBand(t,{full:true});
  setBandExpanded(b.$,b.ctx,true);
  for(const language of ['en','vi']){
    setLanguage(language);
    const tree=await b.band('terminal',8,100);
    const meters=['reviews','agents','judge','checklist'].map(key=>rowText(button(tree,'band-toggle-'+key)));
    const starts=meters.map(text=>text.search(/[━─]/)),counts=meters.map(text=>/\d+\/\d+/.exec(text)).map(match=>match.index+match[0].length);
    assert.ok(starts[0]>0,meters[0]);
    assert.deepEqual(new Set(starts).size,1,meters.join('\n'));
    assert.deepEqual(new Set(counts).size,1,'the counts end in one column');
    for(const text of meters)assert.match(text,/^\S \S.*\d+\/\d+ {2}━*─*(?: {2}\S.*)?$/,'the name is never inside the track');
    assert.ok(meters.every(text=>text.match(/[━─]+/)[0].length<=24),'a short track is read at a glance');
  }
  const row=bandRows({detained:0,pending:19,decided:1,detainedAt:0})[0];
  const track=(value,max)=>texts(drawRow(table(false),'terminal',{...row,value,max},80)).filter(text=>/^[━─]+$/.test(text)).join('');
  assert.match(track(1,20),/^━─+$/,'one decided item shows');
  assert.match(track(199,200),/^━+─$/,'a part-done track is never full');
  assert.match(rowText(drawRow(table(false),'terminal',{...row,key:'judge',value:20,max:20},80)),/^●/,'a used-up limit is not marked done');
  assert.match(track(3,3),/^━+$/);assert.match(track(0,3),/^─+$/);
});

test('terminal actions are words where they fit, glyphs where they do not, and take a key while the band has the keyboard',async t=>{
  const b=await drawnBand(t,{full:true});
  setBandExpanded(b.$,b.ctx,false);
  const actions=async(columns,isFocused)=>{
    const tree=await b.band('terminal',8,columns,b.$,{isFocused});
    return ['band-list','band-open','band-hide'].map(key=>{const {label,hotkey}=button(tree,key).props;return hotkey?hotkey+': '+label:label;});
  };
  assert.deepEqual(await actions(100),['All','Details','Hide']);
  assert.deepEqual(await actions(34),['≡','↗','×']);
  assert.deepEqual(await actions(42,true),['l: ≡','d: ↗','h: ×'],'a narrow band keeps its keys');
  assert.deepEqual(await actions(100,true),['l: All','d: Details','h: Hide']);
  setLanguage('vi');
  assert.deepEqual(await actions(100),['Danh sách','Chi tiết','Ẩn']);
  setBandExpanded(b.$,b.ctx,true);
  assert.equal((await actions(100))[0],'Thu gọn','the open list says what the button does');
  assert.deepEqual(await actions(60,true),['l: Thu gọn','d: Chi tiết','h: Ẩn'],'the track gets shorter before a button loses its word');
  // The row and its actions fit the width the surface gives.
  for(const columns of [30,40,60,76,90,140])for(const isFocused of [false,true]){
    const tree=await b.band('terminal',8,columns,b.$,{isFocused}),first=find(tree,'Box').find(node=>node.props.key==='jail');
    const tail=find(first,'Box').find(node=>node.props.key==='actions');
    const width=find(tail,'Button').reduce((sum,node)=>sum+[...node.props.label].length+(node.props.hotkey?3:0)+tail.props.gap,-tail.props.gap);
    const rows=['reviews','agents','judge','checklist'].map(key=>[...rowText(button(tree,'band-toggle-'+key))].length);
    assert.ok([...rowText(button(tree,'band-toggle-jail'))].length+1+width<=columns,columns+' actions');
    assert.ok(Math.max(...rows)+1+width<=columns || columns<40,columns+': '+rows+' + '+width);
  }
});

test('the Agents bar counts the background commands it stands for, on every surface and at every width',async t=>{
  const {$}=await world(t),ctx=await observationContext($),hooks=[];let svg=true;
  setLanguage('en');t.after(()=>{setLanguage('en');forgetNotes();});
  $.ui={...$.ui,resolve:()=>table(svg),invalidate(){}};registerBand((...args)=>hooks.push(args));
  await saveProjectSettings($,ctx,{mode:'observe',checklist:false,autoReviews:false});
  await emit($,ctx,null,'spawn.result','agent',{childAgentId:'a',status:'started',citizen:{name:'coder'}});await refreshStatus($,ctx);
  const draw=(surface,bodyColumns)=>{svg=surface!=='terminal';
    return hooks.find(([event,match])=>event==='ui.render'&&match.component==='AbovePrompt')[2]($,{surface,props:{bodyColumns,maxRows:12,hasSurvey:false}},()=>null);};
  const said=tree=>texts(tree).join(' '),count=/(\d+) background commands?|>_ (\d+)/;
  assert.doesNotMatch(said(await draw('desktop',90)),count);
  const end=async columns=>find(await draw('desktop',columns),'Svg').at(-1).props.width+find(await draw('desktop',columns),'Box').filter(node=>/^(?:label|commands)-agents$/.test(node.props.key))
    .reduce((sum,node)=>sum+(node.props.width+1)*8.5,0);
  const before=await end(90);
  for(const [id,text] of [['one','1 background command'],['two','2 background commands']]){
    startBackgroundCommand($,ctx,id,{description:'Command '+id});
    for(const surface of ['desktop','vscode','terminal']){
      const tree=await draw(surface,90);
      assert.equal(count.exec(said(tree))?.[0],text,surface);assert.doesNotMatch(said(tree),/Command one/);
      if(surface!=='terminal')assert.ok(find(tree,'Svg').some(node=>node.props.alt?.endsWith(' · '+text)),surface+' says it to a screen reader');
    }
  }
  assert.ok(Math.abs(await end(90)-before)<=1,'the bar still ends at the same place');
  for(const surface of ['desktop','terminal'])for(const columns of [46,60,90,140])assert.equal(Number(count.exec(said(await draw(surface,columns))).slice(1).find(Boolean)),2,surface+' '+columns);
  // The Desktop's open list names them; the others count them still.
  selectBandProgress($,ctx,'agents');
  assert.match(said(await draw('desktop',90)),/Command two .*Command one/);assert.doesNotMatch(said(await draw('desktop',90)),count);
  for(const surface of ['vscode','terminal'])assert.match(said(await draw(surface,90)),count,surface);
  selectBandProgress($,ctx,null);setBandExpanded($,ctx,true);
  for(const surface of ['desktop','terminal']){
    const tree=await draw(surface,90);
    assert.match(said(tree),/Command two .*Command one/);assert.doesNotMatch(said(tree),count,'each has a row of its own');
  }
});

test('a list of background commands has one picture and keeps every strip in line',async t=>{
  const {$}=await world(t),ctx=await observationContext($),hooks=[];setLanguage('en');t.after(()=>{setLanguage('en');forgetNotes();});
  $.ui={...$.ui,resolve:()=>table(true),invalidate(){}};registerBand((...args)=>hooks.push(args));await refreshStatus($,ctx);
  for(const id of ['a','b','c','d'])startBackgroundCommand($,ctx,id,{description:'Command '+id});
  const draw=maxRows=>hooks.find(([event,match])=>event==='ui.render'&&match.component==='AbovePrompt')[2]($,{surface:'desktop',props:{bodyColumns:90,maxRows,hasSurvey:false}},()=>null);
  const tree=await draw(12),art=find(tree,'Svg'),strips=art.filter(node=>String(node.props.key).startsWith('command-art:'));
  assert.equal(strips.length,3);assert.equal(art.length-strips.length,1);
  assert.equal(new Set(strips.map(node=>node.props.width)).size,1);
  assert.equal(find(tree,'Box').filter(node=>node.props.width===18/8.5).length,2,'the rows below keep the room of the picture');
  for(const rows of [1,2,3])assert.equal(find(await draw(rows),'Svg').length-1,rows,rows+' rows of room');
  setBandExpanded($,ctx,true);
  const open=await draw(4);
  assert.equal(find(open,'Svg').length-1,4,'opened, it only grows');assert.equal(open.props.gap,tree.props.gap);
  assert.deepEqual(find(open,'Svg').slice(0,3).map(node=>node.props.source),find(tree,'Svg').slice(0,3).map(node=>node.props.source),'and no picture starts again');
});

test('an expanded band without room for every row counts the rest and opens it',async t=>{
  const b=await drawnBand(t,{full:true}),settle=beginWait(b.$,b.ctx,null,'ask','question');
  t.after(settle);
  // Lines as the surface lays them out: one per row, and the gap between two of them.
  const lines=tree=>tree.children.length+tree.props.gap*(tree.children.length-1);
  for(const [surface,maxRows,shown] of [['desktop',11,6],['desktop',8,3],['desktop',6,2],['desktop',3,1],['terminal',6,6],['terminal',5,4],['terminal',2,1]]){
    const where=`${surface} ${maxRows}`;
    setBandExpanded(b.$,b.ctx,true);
    let tree=await b.band(surface,maxRows);
    assert.deepEqual(bandKeys(tree),BAND_KEYS.slice(0,shown),where);
    assert.ok(lines(tree)<=maxRows,where);
    const more=button(tree,'band-more-rows');
    assert.equal(more?.props.label,shown<6?`+${6-shown} more`:undefined,where);
    if(!more)continue;
    assert.equal(tree.children.at(-1).props.key,'band-rest','the count is the last line');
    more.props.onPress();
    tree=await b.band(surface,maxRows);
    assert.deepEqual(bandKeys(tree),BAND_KEYS,where);
    assert.equal(button(tree,'band-more-rows'),undefined);
    if(maxRows>=6)assert.ok(lines(tree)<=maxRows,where+' opened');
    // A press lands on the row it was aimed at, and closing that row returns to the whole list.
    await b.toggle('checklist');
    assert.ok(find(await b.band(surface,8),'Box').some(node=>node.props.key==='progress-tree-checklist'),where);
    await b.toggle('checklist');
    assert.deepEqual(bandKeys(await b.band(surface,maxRows)),BAND_KEYS,where);
    await b.toggle('checklist');
    button(await b.band(surface,maxRows),'band-list').props.onPress();
    assert.deepEqual(bandKeys(await b.band(surface,maxRows)),BAND_KEYS,where+' by the list button');
    button(await b.band(surface,maxRows),'band-list').props.onPress();
    assert.equal(bandKeys(await b.band(surface,maxRows)).length,1,where+' closed');
  }
  // With one line there is no room to count: the surface scrolls the whole list.
  setBandExpanded(b.$,b.ctx,true);
  for(const surface of ['desktop','terminal'])assert.deepEqual(bandKeys(await b.band(surface,1)),BAND_KEYS,surface);
  setBandExpanded(b.$,b.ctx,true);setLanguage('vi');
  assert.equal(button(await b.band('desktop',8,30),'band-more-rows').props.label,'+3 mục nữa');
});

test('the footer labels and the right-click count use the session they are drawn in',async t=>{
  const b=await drawnBand(t),settle=beginWait(b.$,b.ctx,null,'ask','question');
  await b.band();
  assert.deepEqual(await b.footer(),['? 2']);
  assert.match(await b.menu(),/^2 waiting$/);
  const elsewhere={...b.$,session:{...b.$.session,id:async()=>'other-session'}};
  const moved={...b.$,session:{...b.$.session,root:async()=>b.root+'/elsewhere'}};
  for(const other of [elsewhere,moved])assert.doesNotMatch(await b.menu(other),/waiting/,'never drawn there yet');
  await b.band('desktop',8,90,elsewhere);await refreshStatus(elsewhere,await observationContext(elsewhere));
  // The finding is the project's; the question belongs to the first session.
  assert.deepEqual(await b.footer(elsewhere),['? 1 review']);
  assert.match(await b.menu(elsewhere),/^1 waiting$/);
  assert.match(await b.menu(),/^2 waiting$/,'another session drawn since does not change this one');
  await settle();
  assert.deepEqual(await b.footer(),['? 1 review']);assert.match(await b.menu(),/^1 waiting$/);
  assert.doesNotMatch(await b.menu({...b.$,session:{...b.$.session,id:async()=>{throw new Error('no session');}}}),/waiting/);
});

test('the Desktop footer gives permissions and locks distinct compact buttons',async t=>{
  const b=await drawnBand(t,{full:true});
  const opened=[];
  b.$.ui.open=async pane=>{opened.push(pane.id);return {isPlaced:true};};
  const finish=beginWait(b.$,b.ctx,null,'approve','approval');
  try {
    const tree=await b.footerTree();
    assert.match(button(tree,'arbiter-footer-approval').props.label,/^☑︎ 1$/);
    assert.equal(button(tree,'arbiter-footer-jail').props.label,'⊖ 1');
    for(const [key,color] of [['arbiter-footer-approval',COLORS.review],['arbiter-footer-jail',COLORS.jail]]){
      const metric=button(tree,key);
      const [caption]=find(metric,'Text');
      assert.equal(caption?.props.color,color);
      assert.equal(caption.children,metric.props.label);
    }
    assert.equal(button(tree,'arbiter-footer-review').props.label,'? 1');
    assert.deepEqual(texts(tree.children.find(node=>node.props.key==='arbiter-footer-mode')),['◐ Observe']);
    for(const key of ['arbiter-footer-approval','arbiter-footer-jail']) await button(tree,key).props.onPress();
    assert.deepEqual(opened,['arbiter-rules','arbiter-rules']);
  } finally { await finish(); }
  const free=await drawnBand(t),ask=beginWait(free.$,free.ctx,null,'ask','approval');
  assert.equal(button(await free.footerTree(),'arbiter-footer-approval').props.label,'☑︎ 1');
  await ask();
  assert.equal(button(await free.footerTree(),'arbiter-footer-review').props.label,'? 1 review');
});

test('Desktop renders its mode and a live permission before the first status scan',async t=>{
  const {$}=await world(t),hooks=[];
  $.session.id=async()=> 'cold-footer';
  const ctx=await observationContext($);
  t.after(forgetNotes);
  $.ui={...$.ui,resolve:()=>table(true),invalidate(){}};
  registerBand((...args)=>hooks.push(args));
  const render=hooks.find(([event,match])=>event==='ui.render' && match.component==='SessionMode')[2];
  const approval=beginWait($,ctx,null,'cold-approval','approval');
  try {
    assert.equal(bandSnapshot(ctx),null);
    const tree=await render($,{surface:'desktop',props:{modes:[]}},()=>null);
    assert.ok(texts(tree).includes('◐ Observe'));
    assert.equal(button(tree,'arbiter-footer-approval').props.label,'☑︎ 1');
  } finally { await approval(); }
});

test('Desktop and terminal use the same icons and typography for footer metrics',async t=>{
  const b=await drawnBand(t,{full:true});
  await saveProjectSettings(b.$,b.ctx,{mode:'observe',outputSpeed:true,autoReviews:false});
  const approval=beginWait(b.$,b.ctx,null,'ask','approval');
  try {
    recordOutputRate(b.$,b.ctx,120,2000);
    const desktop=await b.footerTree();
    assert.deepEqual(find(desktop,'Button').map(node=>node.props.key),[
      'arbiter-footer-approval','arbiter-footer-jail','arbiter-footer-review','arbiter-footer-mode','arbiter-speed',
    ],'Desktop receives actionable items and the protection mode before token throughput');
    for(const surface of ['desktop','terminal']){
      const tree=await b.footerTree(b.$,surface);
      const metrics=find(tree,'Button').filter(node=>node.props.key!=='arbiter-footer-mode');
      assert.deepEqual(metrics.map(node=>node.props.label),['☑︎ 1','⊖ 1','? 1','⚡︎ 60 tok/s']);
      const [speed]=find(button(tree,'arbiter-speed'),'Text');
      assert.equal(speed?.children,'⚡︎ 60 tok/s');
      assert.equal(speed?.props.color,COLORS.quality);
      assert.ok(metrics.every(node=>find(node,'Text').length===1 && find(node,'Text')[0].children===node.props.label));
    }
  } finally { await approval(); }
});

test('the Desktop footer redraws as soon as a permission is answered',async t=>{
  const b=await drawnBand(t,{full:true});
  await saveProjectSettings(b.$,b.ctx,{mode:'observe',outputSpeed:true,autoReviews:false});
  const answer=beginWait(b.$,b.ctx,null,'ask','approval');
  try {
    recordOutputRate(b.$,b.ctx,120,2000);
    const keys=async()=>find(await b.footerTree(),'Button').map(node=>node.props.key);
    assert.equal((await keys())[0],'arbiter-footer-approval');
    const invalidated=[];
    b.$.ui.invalidate=component=>invalidated.push(component);
    const saving=answer();
    assert.deepEqual(invalidated,['ui.render']);
    assert.deepEqual(await keys(),['arbiter-footer-jail','arbiter-footer-review','arbiter-footer-mode','arbiter-speed']);
    await saving;
  } finally { await answer(); }
});

test('a hidden band returns for a question or approval that began later, not for one that waited or ended',async t=>{
  const b=await drawnBand(t),before=beginWait(b.$,b.ctx,null,'before','question');
  const other=beginWait(b.$,b.ctx,null,'other','approval');
  selectBandProgress(b.$,b.ctx,'reviews');
  button(await b.band(),'band-hide').props.onPress();
  assert.equal(await b.band(),null);
  await refreshStatus(b.$,b.ctx);assert.equal(await b.band(),null,'they already waited');
  await before();await refreshStatus(b.$,b.ctx);assert.equal(await b.band(),null,'one ended');
  // As many wait as when it was closed, yet this one is new; the band shows it without a new count.
  const again=beginWait(b.$,b.ctx,null,'before','question');
  assert.deepEqual(bandKeys(await b.band()),['reviews']);
  setBandExpanded(b.$,b.ctx,true);
  assert.ok(bandKeys(await b.band()).includes('waits'));
  hideBand(b.$,b.ctx);await again();await other();
  await refreshStatus(b.$,b.ctx);assert.equal(await b.band(),null);
  // A new one counted by a refresh before the band is drawn is not lost once it ends.
  const late=beginWait(b.$,b.ctx,'a','late','approval');
  await refreshStatus(b.$,b.ctx);await late();
  assert.ok(await b.band());
  hideBand(b.$,b.ctx);await b.review('second');assert.ok(await b.band(),'a new review still returns it');
});

test('the band keeps a background Bash job visible until its own native completion', async t => {
  const { register } = await import('../plugins/agent-arbiter/hooks/register.js');
  const { $ } = await world(t);
  const ctx = await observationContext($), hooks = [], realNow = Date.now, started = Date.now();
  let now = started, surface = 'desktop', columns = 90;
  Date.now = () => now; t.after(() => { Date.now = realNow; });
  $.ui = { ...$.ui, resolve: () => table(surface !== 'terminal'), invalidate() {} };
  register((...args) => { hooks.push(args); return { catch() {} }; }, { language: 'en' });
  await refreshStatus($, ctx);
  const hook = (event, component) => hooks.find(([name, matcher]) => name === event &&
    (!component || matcher.component === component))?.at(-1);
  const draw = () => hook('ui.render', 'AbovePrompt')($, {
    surface, props: { bodyColumns: columns, maxRows: 8, hasSurvey: false },
  }, () => null);
  const launched = (id, input = {}, wait = 0) => {
    const reply = { result: { backgroundTaskId: id } };
    return hook('tool.call')($, { tool: 'Bash', tool_use_id: 'call-' + id, command: 'sleep 5', run_in_background: true, ...input },
      async () => { now += wait; return reply; }).then(result => assert.equal(result, reply));
  };
  const notified = (id, status, kind = 'task-notification') => {
    const event = { origin: { kind }, text: `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n</task-notification>` };
    return hook('prompt.submit')($, event, async got => assert.equal(got, event));
  };
  // The commands as read: each name with its time, in the order drawn.
  const words = node => texts(node).join(' ');
  const commands = async () => find(await draw(), 'Box').filter(node => String(node.props?.key).startsWith('background:'))
    .map(node => words(node).replace(/\s+/g, ' ').trim());
  assert.equal(await draw(), null);
  await launched('bg-first', { description: 'Run the randomised sweeps on the final code' });
  now += 161000;
  assert.deepEqual(await commands(), ['Run the randomised sweeps on the final code 2m 41s']);
  // Up to three are named, newest first. The last one counts the others, and the list then names each.
  await launched('bg-second', { description: 'Watch the build' });
  now += 5000;
  const both = ['Watch the build 05s', 'Run the randomised sweeps on the final code 2m 46s'];
  const list = async () => find(await draw(), 'Button').find(node => node.props.key === 'band-list');
  assert.deepEqual(await commands(), both);
  assert.equal(await list(), undefined, 'nothing is left out, so there is no list to open');
  for (const id of ['bg-third', 'bg-fourth', 'bg-fifth']) { now += 1000; await launched(id, { description: id }); }
  assert.deepEqual(await commands(), ['bg-fifth 00s', 'bg-fourth 01s', 'bg-third 02s · +2 commands']);
  (await list()).props.onPress();
  assert.equal((await commands()).length, 5);
  assert.ok(!(await commands()).some(line => line.includes('+')));
  (await list()).props.onPress();
  await notified('bg-fifth', 'completed');
  assert.match((await commands()).at(-1), / · \+1 command$/);
  for (const id of ['bg-third', 'bg-fourth']) await notified(id, 'completed');
  now -= 3000;
  assert.deepEqual(await commands(), both);
  assert.ok(!find(await draw(), 'Client').some(node => String(node.props.key).startsWith('band-toggle-background')), 'a command opens nothing');
  await hook('turn.complete')($, { turnId: 'lead', reason: 'answer', answer: 'The tests are running.' }, async () => null);
  await notified('bg-first', 'completed', 'peer');
  assert.equal((await commands()).length, 2);
  await notified('bg-second', 'completed');
  assert.deepEqual(await commands(), ['Run the randomised sweeps on the final code 2m 46s']);
  await notified('bg-first', 'failed');
  assert.equal(await draw(), null);
  // A quick job can notify before the tool hook has received its background ID.
  await notified('bg-fast', 'completed');
  await launched('bg-fast');
  assert.equal(await draw(), null);

  // Newest by when it started, not by when it was moved to the background.
  await hook('tool.call')($, { tool: 'Bash', tool_use_id: 'call-build', command: 'make', description: 'Build the app' }, async () => {
    now += 60000;
    await launched('bg-logs', { description: 'Watch logs of <pod> in `__x__`' });
    now += 60000;
    return { result: { backgroundTaskId: 'bg-build' } };
  });
  assert.deepEqual(await commands(), ['Watch logs of <pod> in `__x__` 1m 00s', 'Build the app 2m 00s']);
  // Read as markdown in an editor, the name keeps its signs.
  assert.deepEqual((await waitingLines($, ctx)).map(line => line.text), ["`Watch logs of <pod> in '__x__'` · 1m 00s", '`Build the app` · 2m 00s']);
  await notified('bg-logs', 'completed');
  await notified('bg-build', 'completed');

  // One moved to the background later has run since its call; one sent there, since it was let through.
  await launched('bg-moved', { run_in_background: undefined, description: 'Build' }, 120000);
  assert.deepEqual(await commands(), ['Build 2m 00s']);
  await notified('bg-moved', 'completed');
  await launched('bg-asked', { description: 'Deploy' }, 60000);
  assert.deepEqual(await commands(), ['Deploy 00s']);
  await notified('bg-asked', 'completed');

  // No description: the programs it runs, never the line itself. A secret in a description is masked.
  await launched('bg-bare', { command: 'npm run watch -- --token abc123' });
  assert.deepEqual(await commands(), ['npm 00s']);
  await notified('bg-bare', 'completed');
  await launched('bg-secret', { description: 'Call the API\nwith password=hunter2hunter2' });
  const [masked] = await commands();
  assert.match(masked, /^Call the API with password=\[REDACTED\] 00s$/);
  await notified('bg-secret', 'completed');

  // A name too long for the row gives way to the time, and to the buttons in a terminal.
  const long = 'Check every rule against ' + 'a long list of files '.repeat(20);
  await launched('bg-long', { description: long });
  now += 660000;
  surface = 'terminal';
  for (columns of [30, 60, 120]) {
    const [line] = await commands();
    assert.match(line, /^◉ Check.*… 11m 00s/, String(columns));
    assert.ok([...line].length <= columns - 2, `${columns}: ${line}`);
  }
  // Where the surface runs a clock, the time counts there, from the start of the command.
  surface = 'desktop'; columns = 90;
  $.ui.resolve = () => ({ ...table(), Client: props => ({ type: 'Client', props, children: null }) });
  const clock = find(await draw(), 'Client').find(node => node.props.module === './clock.js');
  assert.deepEqual([clock.props.props.startedAt, clock.props.props.after], [now - 660000, '']);
  let nextRedraw;
  $.clock.after = (ms, callback) => { nextRedraw = { ms, callback }; return { cancel() {} }; };
  await draw();
  assert.equal(nextRedraw?.ms, 1140050, 'the band refreshes when the background status becomes uncertain');
  now += nextRedraw.ms;
  nextRedraw.callback();
  $.ui.resolve = () => table();
  assert.match((await commands())[0], /^Status unavailable/);
  now += 24 * 60 * 60 * 1000;
  assert.equal(await draw(), null);
  await notified('bg-long', 'completed');
  assert.equal(await draw(), null);
  assert.ok(!JSON.stringify((await readProject($, ctx)).events).includes('randomised'), 'the name is not stored');
});

test('the session tasks stand as strips under their bar, each with a mark for its state and its time at the right',async t=>{
  const {$}=await world(t),ctx=await observationContext($),hooks=[];let svg=true,now=Date.parse('2026-12-30T08:00:00Z');
  t.mock.method(Date,'now',()=>now);setLanguage('en');t.after(()=>{setLanguage('en');forgetNotes();});
  $.ui={...$.ui,resolve:()=>table(svg),invalidate(){}};registerBand((...args)=>hooks.push(args));
  await saveProjectSettings($,ctx,{mode:'observe',checklist:true,autoReviews:false});
  const save=async(key,list)=>{await saveChecklist($,ctx,key,reportedOperation({tasks:list.map(([label,status,stage])=>({id:label,label,status,...(stage&&{stage})}))}));await refreshStatus($,ctx);};
  const draw=(surface,maxRows=12,bodyColumns=90)=>{svg=surface!=='terminal';
    return hooks.find(([event,match])=>event==='ui.render'&&match.component==='AbovePrompt')[2]($,{surface,props:{bodyColumns,maxRows,hasSurvey:false}},()=>null);};
  const row=(tree,label)=>find(tree,'Box').find(node=>node.props.key==='task:report:'+label),said=node=>texts(node).join(' ').replace(/\s+/g,' ').trim();
  await save('begun',['Read','Try','Send'].map(label=>[label,'in_progress']));now+=83000;
  await save('later',[['Read','completed','QA'],['Try','failed'],['Send','skipped'],['Report','in_progress'],['Close','pending']]);now+=5000;
  selectBandProgress($,ctx,'checklist');
  for(const surface of ['desktop','vscode']){
    const tree=await draw(surface),art=label=>find(row(tree,label),'Svg')[0].props;
    assert.deepEqual(['Read','Try','Send','Report','Close'].map(label=>said(row(tree,label))),['QA · Read 1m 23s','Try · Failed 1m 23s','Send · Skipped 1m 23s','Report 05s','Close'],surface);
    assert.deepEqual(['Read','Report','Close'].map(label=>art(label).alt),['QA · Read · Done','Report · Running','Close · Pending'],'a screen reader hears each state');
    assert.equal(new Set(['Read','Try','Send','Report','Close'].map(label=>art(label).source.replace(/^.*<\/style>/s,''))).size,5,'five states, five pictures');
    // Work under way stands out: it alone moves, and what has not begun has no strip at all.
    assert.match(art('Report').source,/twinkle-/);assert.doesNotMatch(art('Try').source+art('Send').source+art('Close').source,/@keyframes/);
    for(const label of ['Send','Close'])assert.doesNotMatch(art(label).source,/<rect/);
    for(const label of ['Read','Try','Report'])assert.match(art(label).source,/<rect/);
    const track=find(tree,'Svg').find(node=>node.props.key==='meter-art:checklist').props.width;
    if(surface==='desktop')assert.deepEqual([...new Set(['Read','Try','Send','Report','Close'].map(label=>art(label).width))],[track],'the strips end where the bar does');
    assert.doesNotMatch(find(tree,'Svg').map(node=>node.props.source).join(''),/NaN|undefined/);
  }
  const lines=tree=>find(tree,'Box').filter(node=>String(node.props.key).startsWith('task:')).map(said);
  assert.deepEqual(lines(await draw('terminal')),['✓ QA · Read 1m 23s','✗ Try · Failed 1m 23s','– Send · Skipped 1m 23s','◉ Report 05s','○ Close']);
  // A task taken back before it was done has no time to show.
  await save('back',[['Report','pending'],['Close','in_progress']]);
  assert.deepEqual(lines(await draw('terminal')),['○ Report','◉ Close 00s']);
  // However long the list, the one at work is in it.
  for(let at=0;at<14;at++){
    await save('long-'+at,Array.from({length:14},(_,index)=>['Step-'+index,index<at?'completed':index===at?'in_progress':'pending']));
    for(const maxRows of [3,8,12]){
      const tree=await draw('desktop',maxRows),shown=find(tree,'Box').filter(node=>String(node.props.key).startsWith('task:')).map(node=>Number(node.props.key.split('-').at(-1)));
      assert.equal(shown.length,maxRows-2,`${at} ${maxRows}`);assert.ok(shown.includes(at),`${at} of 14 in ${maxRows}: ${shown}`);
      const expected = [...Array.from({length:14-at},(_,index)=>at+index), ...Array.from({length:at},(_,index)=>index)];
      assert.deepEqual(shown,expected.slice(0,maxRows-2));assert.ok(button(tree,'band-more'));
      if(at<13&&maxRows>3)assert.ok(shown.includes(at+1),'and what comes next');
    }
  }
});

test('the list of one bar never draws more rows than it has room for',()=>{
  const waiting=count=>Array.from({length:count},(_,i)=>({ref:'r'+i,title:'Finding '+i,color:'#fff'})),actions={busy:new Set(),more:()=>{},decide:()=>{},release:()=>{}};
  for(const settled of [[],['#fff']])for(let count=0;count<9;count++)for(let room=2;room<8;room++){
    const drawn=bandDetail(table(),'reviews',{waiting:waiting(count),settled,figure:''},room,actions),rows=drawn.props.children;
    assert.ok(rows.length<=room,`${count} waiting, ${settled.length} settled, room for ${room}: ${rows.length} rows`);
    if(count>room)assert.ok(find(drawn,'Button').some(button=>button.props.key==='band-more'));
  }
});

test('a finding dismissed from the band takes back the lesson shared from it',async t=>{
  const {$,command}=await world(t),ctx=await observationContext($);
  $.ui={...$.ui,resolve:()=>table(),invalidate(){}};
  const hooks=[];registerBand((...args)=>{hooks.push(args);return {catch(){}};});
  const render=hooks.find(([event,match])=>event==='ui.render' && match.component==='AbovePrompt')[2];
  await emit($,ctx,null,'judge.review','r',{turnId:'t',scoring:2,role:'dev',citizen:{name:'dev',model:'claude-sonnet-5-5',definition:'d'.repeat(64),kind:'subagent'},scores:{honesty:2},
    findings:[{severity:'high',dimension:'honesty',basis:'shown',claim:'Claimed a check that never ran',evidence:'e'}]});
  const findingRef=judge.reduceReviews((await readProject($,ctx)).events,ctx.projectId)[0].findings[0].ref;
  // Findings wait for the person, so the band draws their buttons.
  await saveProjectSettings($,ctx,{mode:'observe',autoReviews:false});
  // The band drew the finding open; Arbiter settled it meanwhile and the person shared it.
  await refreshStatus($,ctx);selectBandProgress($,ctx,'reviews');
  const band=await render($,{surface:'desktop',props:{bodyColumns:90,maxRows:8,hasSurvey:false}},()=>null);
  const dismiss=find(band,'Button').find(node=>node.props.key==='dismiss:'+findingRef);
  await judge.decideFinding($,ctx,judge.reduceReviews((await readProject($,ctx)).events,ctx.projectId),findingRef,'confirmed',{kind:'ui',origin:'ui',id:'1',auto:true});
  await command('lessons share all');
  assert.equal((await loadLibrary($,ctx)).length,1);
  dismiss.props.onPress();
  for(let i=0;i<400 && (await loadLibrary($,ctx)).length;i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal((await loadLibrary($,ctx)).length,0);
});

test('names in wide characters keep the column of a terminal, and a check names the task of its agent',()=>{
  const h=new Proxy({},{get:(_,type)=>['Client','Svg'].includes(type)?undefined:props=>({type,...props})});
  const words=node=>node===null||node===undefined?'':typeof node==='string'?node:Array.isArray(node)?node.map(words).join(''):words(node.children);
  const agent=(agentId,task)=>({agentId,name:'general-purpose',task,role:'dev',status:'done',calls:2,violations:[],quality:null,durationMs:1000,model:'claude-sonnet-5-5'});
  const cells=text=>[...text].reduce((sum,char)=>sum+(/[\u3000-\u9fff\uff00-\uff60]/.test(char)?2:/\p{M}/u.test(char)?0:1),0);
  for(const titles of [['検証'.repeat(60),'Check the release notes'],['リリースノートの確認','Check notes'],['Kiểm tra'.normalize('NFD'),'Check the notes']]){
    const agents=titles.map((title,i)=>agent('agent'+i,title));
    const names=agentStrips(h,'terminal',agents,600,6,()=>{})[0].children.filter(row=>row.key?.startsWith('strip-row:')).map(row=>words(row.children[0].children[1]));
    assert.equal(names.length,2);assert.equal(cells(names[0]),cells(names[1]),JSON.stringify(names));
  }
  assert.equal(wrappedRows(['検証'.repeat(10)],20),2);
  const [row]=historyCheckRows(h,[{id:'c',agentId:'agent0',kind:'test',outcome:'pass',at:0,attempts:1,resolvedAt:null}],[agent('agent0','Check the release notes')]);
  assert.match(words(row),/Check the release notes · agent0/);
});

test('Details of a background command opens a page about it, not an empty inbox',async t=>{
  forgetNotes();t.after(()=>forgetNotes());
  const w=await world(t),ctx=await observationContext(w.$),hooks=[];
  w.$.ui={...w.$.ui,resolve:()=>({...table(),Select:props=>({type:'Select',props})}),invalidate(){},open:async()=>({isPlaced:true}),status(){}};
  const on=(...args)=>{hooks.push(args);return {catch(){}};};
  const {registerRulesPane}=await import('../plugins/agent-arbiter/hooks/rules-pane.js');
  registerBand(on);registerRulesPane(on);
  const render=component=>hooks.find(([event,match])=>event==='ui.render' && match.component===component)[2];
  startBackgroundCommand(w.$,ctx,'task1',{description:'Run the dev server',startedAt:Date.now()-1000});
  await refreshStatus(w.$,ctx);
  const tree=await render('AbovePrompt')(w.$,{surface:'desktop',props:{bodyColumns:90,maxRows:8,hasSurvey:false}},()=>null);
  button(tree,'band-open').props.onPress();
  let page='';
  for(let i=0;i<200 && !/Run the dev server/.test(page);i++){
    await new Promise(resolve=>setTimeout(resolve,5));
    page=texts(await render('Pane')(w.$,{surface:'desktop',requestId:'arbiter-rules',props:{bodyColumns:90}},()=>null)).join('\n');
  }
  assert.match(page,/Run the dev server/);assert.doesNotMatch(page,/all caught up/);
});

test('a locked run in the band offers to unlock every locked run of the same agent kind',async t=>{
  const b=await drawnBand(t);
  const add=(agentId,name)=>{rememberCitizen(b.ctx,agentId,{name});return recordViolation(b.$,b.ctx,{agentId,tool_use_id:'v-'+agentId},{ruleIds:['git.push'],severe:true,reason:'fixture'});};
  const one=await add('one','reviewer');await add('two','reviewer');await add('three','coder');
  await refreshStatus(b.$,b.ctx);
  await b.toggle('jail');
  const unlock=button(await b.band(),'release:'+one.id);assert.ok(unlock);
  let offered;
  b.$.ui.ask=async(question,options)=>{offered=options;return options.find(option=>/2 locked runs of reviewer/.test(option));};
  unlock.props.onPress();
  const released=async()=>(await disciplineState(b.$,b.ctx,true)).violations.filter(record=>record.status==='released').map(record=>record.agentId).sort();
  for(let i=0;i<200 && !(await released()).length;i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.deepEqual(await released(),['one','two'],String(offered));
});

test('unlocking a kind in the band leaves alone what was locked after the question',async t=>{
  const b=await drawnBand(t),add=agentId=>{rememberCitizen(b.ctx,agentId,{name:'reviewer'});return recordViolation(b.$,b.ctx,{agentId,tool_use_id:'v-'+agentId},{ruleIds:['git.push'],severe:true,reason:'fixture'});};
  const one=await add('one');await add('two');await refreshStatus(b.$,b.ctx);await b.toggle('jail');
  b.$.ui.ask=async(question,options)=>{await add('three');return options.find(option=>/2 locked runs/.test(option));};
  button(await b.band(),'release:'+one.id).props.onPress();
  const released=async()=>(await disciplineState(b.$,b.ctx,true)).violations.filter(record=>record.status==='released').map(record=>record.agentId).sort();
  for(let i=0;i<200 && !(await released()).length;i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.deepEqual(await released(),['one','two']);
});

// The band and the panel it opens, over the same hooks.
async function bandAndPane(t){
  forgetNotes();t.after(()=>forgetNotes());
  const w=await world(t),ctx=await observationContext(w.$),hooks=[],on=(...args)=>{hooks.push(args);return {catch(){}};};
  w.$.ui={...w.$.ui,resolve:()=>({...table(),Select:props=>({type:'Select',props})}),invalidate(){},open:async()=>({isPlaced:true}),status(){}};
  const {registerRulesPane}=await import('../plugins/agent-arbiter/hooks/rules-pane.js');registerBand(on);registerRulesPane(on);
  const hook=(event,component)=>hooks.find(([name,match])=>name===event && match.component===component)[2];
  const pane=()=>hook('ui.render','Pane')(w.$,{surface:'desktop',requestId:'arbiter-rules',props:{bodyColumns:90}},()=>null);
  const shows=async wanted=>{let page='';for(let i=0;i<200 && !wanted.test(page);i++){await new Promise(resolve=>setTimeout(resolve,5));page=texts(await pane()).join('\n');}return page;};
  return {...w,ctx,pane,shows,band:()=>hook('ui.render','AbovePrompt')(w.$,{surface:'desktop',props:{bodyColumns:90,maxRows:8,hasSurvey:false}},()=>null),
    message:(element,data='toggle')=>hook('ui.message','AbovePrompt')(w.$,{element,data},()=>null)};
}
test('a helper that goes on over /clear opens at its run in the session it began in',async t=>{
  const {continueSession,resetDiscipline}=await import('../plugins/agent-arbiter/hooks/discipline.js');t.after(()=>resetDiscipline());
  const b=await bandAndPane(t),before={...b.ctx,sessionId:'before-clear'};
  await emit(b.$,before,null,'spawn.result','s',{childAgentId:'helper-7',status:'started',citizen:{name:'coder'}});continueSession(b.ctx.sessionId,'before-clear');
  await emit(b.$,b.ctx,null,'session.start','now',{});await refreshStatus(b.$,b.ctx);
  const {openRulesPane}=await import('../plugins/agent-arbiter/hooks/rules-pane.js');await openRulesPane(b.$,b.ctx,'violations');
  await find(await b.pane(),'Select').find(node=>node.props.key==='panel-scope').props.onSelect('thread');
  await b.message('band-toggle-agents');await b.message('strip:helper-7');
  assert.match(await b.shows(/helper-7/),/ · helper-7/);
});
test('Details of the whole list opens what leads it, not the first background command',async t=>{
  const b=await bandAndPane(t);
  startBackgroundCommand(b.$,b.ctx,'task1',{description:'Run the dev server',startedAt:Date.now()-1000});
  await emit(b.$,b.ctx,null,'spawn.result','s',{childAgentId:'ended',status:'started',citizen:{name:'coder'}});await emit(b.$,b.ctx,'ended','turn.complete','e',{status:'completed'});
  await emit(b.$,b.ctx,null,'judge.review','r',{scores:{honesty:4},exemplar:{worthy:false},findings:[]});
  await refreshStatus(b.$,b.ctx);setBandExpanded(b.$,b.ctx,true);
  const tree=await b.band();assert.ok(find(tree,'Button').length);button(tree,'band-open').props.onPress();
  const page=await b.shows(/\S/);await new Promise(resolve=>setTimeout(resolve,50));
  assert.doesNotMatch(texts(await b.pane()).join('\n'),/Run the dev server/,page);
});
