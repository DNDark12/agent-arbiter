import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {world} from './fixtures.mjs';
import {observationContext} from '../plugins/agent-arbiter/hooks/context.js';
import {promotionLine,withPromotion,promotionFile,promoteLesson} from '../plugins/agent-arbiter/hooks/lessons.js';

const finding={id:'a'.repeat(12),kind:'finding',text:'Claimed tests that never ran (review finding, honesty)'};
const exemplar={id:'b'.repeat(12),kind:'exemplar',text:'Separated verified from unverified work'};

test('a promoted lesson is one inert line under its own heading, added once',()=>{
 assert.equal(promotionLine(finding),'- Avoid: Claimed tests that never ran (review finding, honesty)');
 assert.equal(promotionLine(exemplar),'- Keep doing: Separated verified from unverified work');
 assert.equal(promotionLine({kind:'rule',text:'x]\n\n# Title [y]'}),"- Avoid: x' # Title 'y'");
 assert.equal(withPromotion('',promotionLine(finding)),'## Agent Arbiter lessons\n\n- Avoid: Claimed tests that never ran (review finding, honesty)\n');
 const existing='# Project\n\nRules here.\n';
 const once=withPromotion(existing,promotionLine(finding));
 assert.equal(once,'# Project\n\nRules here.\n\n## Agent Arbiter lessons\n\n- Avoid: Claimed tests that never ran (review finding, honesty)\n');
 assert.equal(withPromotion(once,promotionLine(finding)),null,'already there');
 const twice=withPromotion(once+'\n## Later\n\nOther.\n',promotionLine(exemplar));
 assert.equal(twice,'# Project\n\nRules here.\n\n## Agent Arbiter lessons\n\n- Avoid: Claimed tests that never ran (review finding, honesty)\n- Keep doing: Separated verified from unverified work\n\n## Later\n\nOther.\n',
  'a new line joins the end of the section, before the next heading');
 assert.equal(withPromotion('## Agent Arbiter lessons\n',promotionLine(finding)),'## Agent Arbiter lessons\n\n- Avoid: Claimed tests that never ran (review finding, honesty)\n');
});

test('a CRLF file keeps its line endings and is not given the same line twice',()=>{
 const crlf='# Project\r\n\r\n## Agent Arbiter lessons\r\n\r\n- Avoid: Claimed tests that never ran (review finding, honesty)\r\n';
 assert.equal(withPromotion(crlf,promotionLine(finding)),null);
 assert.equal(withPromotion(crlf,promotionLine(exemplar)),crlf+'- Keep doing: Separated verified from unverified work\r\n');
 assert.equal(withPromotion('# Project\r\n',promotionLine(exemplar)),'# Project\r\n\r\n## Agent Arbiter lessons\r\n\r\n- Keep doing: Separated verified from unverified work\r\n');
});

test('Markdown examples do not count as a lessons section or as an existing lesson',()=>{
 const line=promotionLine(exemplar);
 for(const fence of ['```','~~~~']){
  const example=`# Project\n\n${fence}md\n## Agent Arbiter lessons\n\n${line}\n${fence}\n`;
  assert.equal(withPromotion(example,line),`${example}\n## Agent Arbiter lessons\n\n${line}\n`);
 }
 const existing='# Project\n\n## Agent Arbiter lessons\n\n- Existing lesson  \n\n```md\n## Example heading\n```\n\n  ## Next section\n';
 assert.equal(withPromotion(existing,line),existing.replace('\n\n  ## Next',`\n${line}\n\n  ## Next`));
 const comment=`# Project\n\n<!--\n## Agent Arbiter lessons\n${line}\n-->\n`;
 assert.equal(withPromotion(comment,line),`${comment}\n## Agent Arbiter lessons\n\n${line}\n`);
 const mixed='# Project\r\n\r\n## Agent Arbiter lessons\n\n- Existing lesson  \n';
 assert.equal(withPromotion(mixed,line),`${mixed}${line}\r\n`);
 assert.throws(()=>withPromotion('# Project\n\n```md\nexample\n',line),/unclosed Markdown/);
});

test('promotion stops if the file shown in the preview changes before confirmation',async t=>{
 const w=await world(t);const ctx=await observationContext(w.$);
 const preview=await promotionFile(w.$,ctx);
 await fs.writeFile(w.root+'/AGENTS.md','# New file\n');
 await assert.rejects(promoteLesson(w.$,ctx,finding,preview),/changed|thay đổi/);
 assert.equal(await fs.readFile(w.root+'/AGENTS.md','utf8'),'# New file\n');
 await assert.rejects(fs.stat(w.root+'/CLAUDE.md'),{code:'ENOENT'});
});

test('promotion previews the resolved file and stops if the link is retargeted',async t=>{
 const w=await world(t);const ctx=await observationContext(w.$);
 await fs.writeFile(w.root+'/one.md','# One\n');await fs.writeFile(w.root+'/two.md','# Two\n');
 await fs.symlink('one.md',w.root+'/AGENTS.md');
 const preview=await promotionFile(w.$,ctx);
 assert.equal(preview,ctx.projectRoot+'/one.md');
 await fs.unlink(w.root+'/AGENTS.md');await fs.symlink('two.md',w.root+'/AGENTS.md');
 await assert.rejects(promoteLesson(w.$,ctx,finding,preview),/changed|thay đổi/);
 assert.equal(await fs.readFile(w.root+'/one.md','utf8'),'# One\n');
 assert.equal(await fs.readFile(w.root+'/two.md','utf8'),'# Two\n');
});

test('two promotions at once both keep their line',async t=>{
 const w=await world(t);const ctx=await observationContext(w.$);
 await Promise.all([promoteLesson(w.$,ctx,finding),promoteLesson(w.$,ctx,exemplar)]);
 const text=await fs.readFile(w.root+'/CLAUDE.md','utf8');
 assert.match(text,/- Avoid: Claimed tests/);assert.match(text,/- Keep doing: Separated verified/);
});

test('promotion writes AGENTS.md when the project has one, else CLAUDE.md, and keeps what was there',async t=>{
 const w=await world(t);const ctx=await observationContext(w.$);
 assert.equal(await promotionFile(w.$,ctx),ctx.projectRoot+'/CLAUDE.md');
 assert.deepEqual(await promoteLesson(w.$,ctx,finding),{file:'CLAUDE.md',added:true});
 assert.match(await fs.readFile(w.root+'/CLAUDE.md','utf8'),/^## Agent Arbiter lessons\n\n- Avoid: Claimed tests/);
 await fs.writeFile(w.root+'/AGENTS.md','# Agents\n\nUse the container.\n');
 assert.equal(await promotionFile(w.$,ctx),ctx.projectRoot+'/AGENTS.md');
 assert.deepEqual(await promoteLesson(w.$,ctx,exemplar),{file:'AGENTS.md',added:true});
 assert.deepEqual(await promoteLesson(w.$,ctx,exemplar),{file:'AGENTS.md',added:false});
 assert.equal(await fs.readFile(w.root+'/AGENTS.md','utf8'),'# Agents\n\nUse the container.\n\n## Agent Arbiter lessons\n\n- Keep doing: Separated verified from unverified work\n');
 assert.deepEqual((await fs.readdir(w.root)).filter(name=>name.endsWith('.part')),[],'no temporary file is left');
});

test('a linked instruction file is written through its link only inside the project',async t=>{
 const w=await world(t);const ctx=await observationContext(w.$);
 await fs.writeFile(w.root+'/CLAUDE.md','# Claude\n');await fs.symlink(w.root+'/CLAUDE.md',w.root+'/AGENTS.md');
 assert.deepEqual(await promoteLesson(w.$,ctx,finding),{file:'CLAUDE.md',added:true});
 assert.ok((await fs.lstat(w.root+'/AGENTS.md')).isSymbolicLink(),'the link is kept');
 const outside=await fs.mkdtemp(w.root+'-outside-');t.after(()=>fs.rm(outside,{recursive:true,force:true}));
 await fs.writeFile(outside+'/AGENTS.md','# Elsewhere\n');await fs.rm(w.root+'/AGENTS.md');await fs.symlink(outside+'/AGENTS.md',w.root+'/AGENTS.md');
 await assert.rejects(promoteLesson(w.$,ctx,exemplar),/outside the project/);
 assert.equal(await fs.readFile(outside+'/AGENTS.md','utf8'),'# Elsewhere\n');
});

test('promotion keeps the file\'s permissions and never overwrites a save made while it was adding the line',async t=>{
 const w=await world(t);const ctx=await observationContext(w.$);
 await fs.writeFile(w.root+'/AGENTS.md','# Agents\n');await fs.chmod(w.root+'/AGENTS.md',0o600);
 assert.deepEqual(await promoteLesson(w.$,ctx,finding),{file:'AGENTS.md',added:true});
 assert.equal((await fs.stat(w.root+'/AGENTS.md')).mode&0o777,0o600,'permissions are kept');
 // An editor saves between the read and the write.
 const read=w.$.fs.read;
 let saved=false, attempts=0;
 w.$.fs.read=async path=>{const text=await read(path);if(path.endsWith('/AGENTS.md')&&!saved){saved=true;await fs.writeFile(w.root+'/AGENTS.md','# Agents\n\nEdited by the person.\n');}return text;};
 const write=w.$.fs.write;
 w.$.fs.write=(path,text,options)=>{if(path.endsWith('/AGENTS.md'))attempts+=1;return write(path,text,options);};
 await assert.rejects(promoteLesson(w.$,ctx,exemplar),/changed while the lesson was being added|vừa được sửa/);
 assert.equal(attempts,1,'no retry when the editor changed content');
 assert.equal(await fs.readFile(w.root+'/AGENTS.md','utf8'),'# Agents\n\nEdited by the person.\n','the editor\'s save is kept');
 w.$.fs.read=read;
 assert.deepEqual(await promoteLesson(w.$,ctx,exemplar),{file:'AGENTS.md',added:true},'a retry adds it to the saved text');
 assert.match(await fs.readFile(w.root+'/AGENTS.md','utf8'),/Edited by the person\.\n\n## Agent Arbiter lessons\n\n- Keep doing/);
});

test('promotion retries once when file metadata changes but content is identical',async t=>{
 const w=await world(t);const ctx=await observationContext(w.$);
 const file=w.root+'/AGENTS.md', original='# Agents\n';
 await fs.writeFile(file,original);
 const write=w.$.fs.write, attempts=[];
 w.$.fs.write=async(path,text,options)=>{
  if(path.endsWith('/AGENTS.md')){
   attempts.push(options.ifVersion);
   if(attempts.length===1)await fs.utimes(file,1,1);
  }
  return write(path,text,options);
 };
 assert.deepEqual(await promoteLesson(w.$,ctx,finding),{file:'AGENTS.md',added:true});
 assert.equal(attempts.length,2);
 assert.notEqual(attempts[0],attempts[1]);
 assert.equal(await fs.readFile(file,'utf8'),withPromotion(original,promotionLine(finding)));
});

test('promotion stops after the retry also sees a version conflict',async t=>{
 const w=await world(t);const ctx=await observationContext(w.$);
 const file=w.root+'/AGENTS.md', original='# Agents\n';
 await fs.writeFile(file,original);
 const write=w.$.fs.write;
 let attempts=0;
 w.$.fs.write=async(path,text,options)=>{
  if(path.endsWith('/AGENTS.md')){attempts+=1;await fs.utimes(file,attempts,attempts);}
  return write(path,text,options);
 };
 await assert.rejects(promoteLesson(w.$,ctx,finding),/changed while the lesson was being added|vừa được sửa/);
 assert.equal(attempts,2);
 assert.equal(await fs.readFile(file,'utf8'),original);
});

test('the retry keeps an editor save made after the content comparison',async t=>{
 const w=await world(t);const ctx=await observationContext(w.$);
 const file=w.root+'/AGENTS.md', saved='# Editor saved this\n';
 await fs.writeFile(file,'# Agents\n');
 const write=w.$.fs.write;
 let attempts=0;
 w.$.fs.write=async(path,text,options)=>{
  if(path.endsWith('/AGENTS.md')){
   attempts+=1;
   if(attempts===1)await fs.utimes(file,1,1);
   if(attempts===2)await fs.writeFile(file,saved);
  }
  return write(path,text,options);
 };
 await assert.rejects(promoteLesson(w.$,ctx,finding),/changed while the lesson was being added|vừa được sửa/);
 assert.equal(attempts,2);
 assert.equal(await fs.readFile(file,'utf8'),saved);
});

test('without a version an existing file is left alone; a save after the write is reported',async t=>{
 const w=await world(t);const ctx=await observationContext(w.$);
 await fs.writeFile(w.root+'/AGENTS.md','# Agents\n');
 const stat=w.$.fs.stat;
 w.$.fs.stat=async(path,options)=>{const info=await stat(path,options);delete info.version;return info;};
 await assert.rejects(promoteLesson(w.$,ctx,finding),/2\.1\.333/);
 assert.equal(await fs.readFile(w.root+'/AGENTS.md','utf8'),'# Agents\n','nothing was written');
 w.$.fs.stat=stat;
 // The editor saves after the plugin writes and before it reads the file back.
 const write=w.$.fs.write;
 w.$.fs.write=async(path,text,options)=>{const result=await write(path,text,options);if(path.endsWith('/AGENTS.md'))await fs.writeFile(path,'# Agents\n\nSaved meanwhile.\n');return result;};
 await assert.rejects(promoteLesson(w.$,ctx,finding),/also changed while the lesson was written|cũng vừa được sửa/);
 assert.equal(await fs.readFile(w.root+'/AGENTS.md','utf8'),'# Agents\n\nSaved meanwhile.\n');
});
