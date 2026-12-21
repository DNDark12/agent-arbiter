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
