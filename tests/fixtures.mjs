import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { handleCourt } from '../plugins/agent-arbiter/hooks/controls.js';
const exec=promisify(execFile);
// Writes these choices into the project's preferences the moment a record of this kind reaches the ledger, as
// another session can: whatever the plugin read of them before then no longer holds.
export function switchedAt($,ctx,kind,choices) {
 const write=$.fs.write,path=`${ctx.archiveRoot.replace(/\/+$/,'')}/projects/${ctx.projectId}/preferences.json`;let done=false;
 $.fs.write=async(file,text,options)=>{
  const answer=await write(file,text,options);
  if(!done && String(text).includes(kind)){
   done=true;await fs.writeFile(path,JSON.stringify({...JSON.parse(await fs.readFile(path,'utf8')),...choices}));
   // This choice is kept beside the others and counts from there.
   if('autoReviews' in choices)await fs.writeFile(path.replace('preferences.json','auto-reviews.json'),JSON.stringify({autoReviews:choices.autoReviews}));
  }
  return answer;
 };
 return ()=>done;
}
export async function world(t) {
 const root=await fs.mkdtemp(join(tmpdir(),'court-phase2-'));t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:20,retryDelay:20}));
 // version: as the engine gives it, from the name's own size and times.
 const versionOf=async p=>{try{const s=await fs.lstat(p,{bigint:true});return Number(s.mtimeNs%(2n**40n))*1000+Number(s.size%1000n)+1}catch(e){if(e.code==='ENOENT')return 0;throw e}};
 const stat=async p=>{const s=await fs.lstat(p);const link=s.isSymbolicLink(),to=link?await fs.stat(p).catch(()=>null):s;
  // A link is what it leads to; one that leads nowhere has no real path, and is no error.
  return {kind:to?to.isDirectory()?'dir':'file':'other',isLink:link,...(to && {realPath:await fs.realpath(p)}),mtimeMs:s.mtimeMs,size:Number(s.size),version:await versionOf(p)}};
 const $={plugin:{root},clock:{sleep:ms=>new Promise(resolve=>setTimeout(resolve,ms))},settings:{read:async()=>({})},tool:{list:async()=>[]},session:{root:async()=>root,cwd:async()=>root,id:async()=>'s',repo:async()=>null,surfaces:async()=>['terminal']},env:{get:async k=>k==='CLAUDE_CONFIG_DIR'?root:undefined},ui:{ask:async(_question,options)=>options.includes('Allow once')?'Allow once':'Allow'},fs:{
  stat, read:p=>fs.readFile(p,'utf8'),write:async(p,s,options)=>{await fs.mkdir(dirname(p),{recursive:true});
   if(options?.ifVersion===undefined){await fs.writeFile(p,s);return;}
   if((await fs.lstat(p).then(x=>x.isSymbolicLink(),()=>false)))throw new Error('a link is not followed');
   const version=await versionOf(p);
   if(version!==options.ifVersion)return {isSet:false,version};
   await fs.writeFile(p,s);return {isSet:true,version:await versionOf(p)}},
  exists:async p=>{try{await fs.lstat(p);return true}catch(e){if(e.code==='ENOENT')return false;throw e}},
  list:async p=>{
   const entries=await Promise.all((await fs.readdir(p)).map(async name=>{
    const path=join(p,name);
    try{return {name,...await stat(path)};}
    catch(error){
     // A writer can remove its private part between readdir and lstat.
     if(error.code==='ENOENT' && !await $.fs.exists(path))return null;
     throw error;
    }
   }));
   return entries.filter(Boolean);
  }},
  process:{run:async argv=>{try{return {exitCode:0,...await exec(argv[0],argv.slice(1))}}catch(e){if(typeof e.code!=='number')throw e;return{exitCode:e.code}}}}};
 // As the engine tells it: the reason ends the message, and there is no code to read.
 for(const [name,op] of Object.entries($.fs))$.fs[name]=async(path,...rest)=>{
  try{return await op(path,...rest);}
  catch(error){throw error?.syscall?new Error(`agent-arbiter: $.fs.${name}(${path}) failed: ${error.code}`):error;}
 };
 const command=(args,kind='composer')=>handleCourt($,{args,origin:{kind}});
 await command('mode observe');
 return {$,root,command};
}
