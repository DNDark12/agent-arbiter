export async function transcriptCoverage($, agentId) {
  try {
    const messages = await $.session.messages(agentId ? { agentId } : {});
    if (!Array.isArray(messages)) return { status: 'unavailable', complete: false, count: null };
    return { status: messages.length >= 4096 ? 'possibly-truncated' : 'available', complete: false, count: messages.length };
  } catch { return { status: 'unavailable', complete: false, count: null }; }
}

// Never execute Git against an untrusted worktree from the privileged hook host:
// status/diff can start clean filters or fsmonitor outside the agent sandbox.
export async function gitSnapshot($,root){
  return {status:'partial',head:await gitHead($,root),statusHash:null,diffHash:null,
    reason:'host-git-execution-disabled',untrackedContentsCaptured:false,attribution:'workspace-only'};
}

async function gitDirectory($,root){
  const path=root+'/.git',stat=await $.fs.stat(path,{resolve:true});
  if(stat.kind==='dir') return stat.realPath || path;
  if(stat.kind!=='file') return null;
  const match=(await $.fs.read(path)).trim().match(/^gitdir: ([^\0\r\n]+)$/);
  if(!match) return null;
  const directory=match[1].startsWith('/')?match[1]:root+'/'+match[1];
  const resolved=await $.fs.stat(directory,{resolve:true});
  return resolved.kind==='dir'?resolved.realPath:null;
}

// The repository's shared Git directory for the checkout's own one.
async function commonDirectory($,directory){
  if(!await $.fs.exists(directory+'/commondir'))return directory;
  const relative=(await $.fs.read(directory+'/commondir')).trim();
  if(!relative || /[\0\r\n]/.test(relative))return null;
  const path=relative.startsWith('/')?relative:directory+'/'+relative;
  return (await $.fs.stat(path,{resolve:true})).realPath || null;
}

// Every checkout of the repository at root: the main one and its linked
// worktrees, as real paths. A worktree counts only when its own .git file
// points back at its entry, so an entry written inside the project cannot
// claim a folder elsewhere. [] when unknown.
export async function worktreeRoots($,root){
  try{
    const directory=await gitDirectory($,root);if(!directory)return [];
    const common=await commonDirectory($,directory);if(!common)return [];
    const roots=new Set();
    if(common.endsWith('/.git'))roots.add(common.slice(0,-5));
    if(!await $.fs.exists(common+'/worktrees'))return [...roots];
    for(const entry of await $.fs.list(common+'/worktrees')){
      if(entry.kind!=='dir' || entry.isLink)continue;
      try{
        const gitFile=(await $.fs.read(`${common}/worktrees/${entry.name}/gitdir`)).trim();
        if(!gitFile.startsWith('/') || /[\0\r\n]/.test(gitFile) || !gitFile.endsWith('/.git'))continue;
        const back=(await $.fs.read(gitFile)).trim().match(/^gitdir: ([^\0\r\n]+)$/);
        const linked=back && (await $.fs.stat(back[1],{resolve:true})).realPath;
        if(linked!==(await $.fs.stat(`${common}/worktrees/${entry.name}`,{resolve:true})).realPath)continue;
        const checkout=await $.fs.stat(gitFile.slice(0,-5),{resolve:true});
        if(checkout.kind==='dir')roots.add(checkout.realPath || gitFile.slice(0,-5));
      }catch{ /* An unreadable entry is not a checkout. */ }
    }
    return [...roots];
  }catch{return [];}
}

export async function gitHead($,root){
  const hash=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  try{
    const directory=await gitDirectory($,root);if(!directory)return null;
    const head=(await $.fs.read(directory+'/HEAD')).trim();
    if(hash.test(head))return head;
    const match=head.match(/^ref: (refs\/[A-Za-z0-9_./-]+)$/);
    if(!match || match[1].includes('..') || match[1].includes('//'))return null;
    const common=await commonDirectory($,directory);if(!common)return null;
    for(const base of [...new Set([directory,common])]){
      if(await $.fs.exists(base+'/'+match[1])){
        const value=(await $.fs.read(base+'/'+match[1])).trim();if(hash.test(value))return value;
      }
      if(await $.fs.exists(base+'/packed-refs')){
        for(const line of (await $.fs.read(base+'/packed-refs')).split('\n')){
          const [value,ref]=line.split(' ');if(ref===match[1] && hash.test(value))return value;
        }
      }
    }
  }catch{ /* Missing metadata stays unknown. */ }
  return null;
}

// Whether git checkout takes this name for a branch, tag or commit of the repository the folder lies
// in, read from Git's own files. true also when they cannot tell. Only for a name that is there as a file:
// Git then refuses a branch that one remote has, and takes the file when several have it.
export async function namesCommit($,folder,name){
  // main~2, main^, main@{1}: the name before it decides. An abbreviated hash is not looked up.
  const base=name.replace(/(?:[~^:]|@\{)[^]*$/,'');
  if(!base || base==='@' || /^[a-f0-9]{4,64}$|-g[a-f0-9]{4,}$/i.test(base))return true;
  try{
    let root=folder;
    while(!await $.fs.exists(root+'/.git')){if(!root)return true;root=root.slice(0,root.lastIndexOf('/'));}
    const directory=await gitDirectory($,root),common=directory && await commonDirectory($,directory);
    if(!common || await $.fs.exists(common+'/reftable'))return true;
    // Not a name Git allows: ./key, .env, secrets/
    if(/(?:^|\/)(?:\.|\/|$)/.test(base))return false;
    const refs=['','refs/','refs/tags/','refs/heads/','refs/remotes/'].map(prefix=>prefix+base).concat('refs/remotes/'+base+'/HEAD');
    for(const path of new Set([directory,common].flatMap(place=>refs.map(ref=>place+'/'+ref))))if(await isRefFile($,path))return true;
    const remotes=new Set();
    if(await $.fs.exists(common+'/refs/remotes'))for(const remote of await $.fs.list(common+'/refs/remotes'))
      if(remote.kind==='dir' && await isRefFile($,`${common}/refs/remotes/${remote.name}/${base}`))remotes.add(remote.name);
    if(await $.fs.exists(common+'/packed-refs'))for(const line of (await $.fs.read(common+'/packed-refs')).split('\n')){
      const ref=line.slice(line.indexOf(' ')+1),[,remote,name]=/^refs\/remotes\/([^/]+)\/(.+)$/.exec(ref) ?? [];
      if(refs.includes(ref))return true;
      if(name===base)remotes.add(remote);
    }
    return remotes.size===1;
  }catch{return true;}
}

export async function namesTag($,folder,name){
  if(!/^[\w./-]+$/.test(name) || name.split('/').some(part=>!part || part==='.' || part==='..'))return false;
  try{
    const root=await repositoryRoot($,folder),directory=root!==null && await gitDirectory($,root);
    const common=directory && await commonDirectory($,directory);
    if(!common)return false;
    const ref='refs/tags/'+name;
    if(await isRefFile($,common+'/'+ref))return true;
    if(!await $.fs.exists(common+'/packed-refs'))return false;
    return (await $.fs.read(common+'/packed-refs')).split(/\r?\n/).some(line=>line.slice(line.indexOf(' ')+1)===ref);
  }catch{return false;}
}
// The branch checked out in the repository a folder lies in; null when that cannot be read, or there is none.
// The top folder of the repository this folder is in; null when there is none.
export async function repositoryRoot($,folder){
  let root=folder;
  while(!await $.fs.exists(root+'/.git')){if(!root)return null;root=root.slice(0,root.lastIndexOf('/'));}
  return root;
}
export async function currentBranch($,folder){
  try{
    const root=await repositoryRoot($,folder);
    if(root===null)return null;
    const directory=await gitDirectory($,root);
    const name=directory && /^ref: refs\/heads\/(\S+)\s*$/.exec(await $.fs.read(directory+'/HEAD'))?.[1];
    // What stands there where Git keeps its branches in a table.
    return name && name!=='.invalid'?name:null;
  }catch{return null;}
}
// Whether both folders lie in checkouts of one repository; false when that cannot be told.
export async function sameRepository($,left,right){
  try{
    const common=async folder=>{const root=await repositoryRoot($,folder),directory=root!==null && await gitDirectory($,root);return directory && await commonDirectory($,directory);};
    const [one,other]=[await common(left),await common(right)];
    return Boolean(one) && one===other;
  }catch{return false;}
}
// The settings in a Git configuration file: [section, name, value]. null where a line is not understood.
function configEntries(text){
  const found=[];
  let section='';
  for(const line of text.split(/\r?\n/)){
    let rest=line,head;
    while((head=/^\s*\[\s*([\w-]+)(?:\.[^\]\s"]*)?(?:\s+"(?:[^"\\]|\\.)*")?\s*\]/.exec(rest))){section=head[1].toLowerCase();rest=rest.slice(head[0].length);}
    if(/^\s*(?:[#;]|$)/.test(rest))continue;
    const [,name,raw='']=/^\s*([a-zA-Z][\w-]*)\s*(?:=\s*(.*))?$/.exec(rest) ?? [];
    if(!name)return null;
    // A comment ends the value, unless it stands in quotes.
    let value='',quoted=false;
    for(let at=0;at<raw.length;at++){
      if(raw[at]==='\\'){if(at===raw.length-1)return null;value+=raw[++at];}
      else if(raw[at]==='"')quoted=!quoted;
      else if(!quoted && /[#;]/.test(raw[at]))break;
      else value+=raw[at];
    }
    if(quoted)return null;
    found.push([section,name.toLowerCase(),value.trim()]);
  }
  return found;
}
// Whether Git sends this branch to the branch of the same name: no configuration file sets another way. false
// also where one of them cannot be read, or the folder is not there yet.
const GIT_CONFIGS=['/etc/gitconfig','/opt/homebrew/etc/gitconfig','/usr/local/etc/gitconfig','/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig',
  '/Applications/Xcode.app/Contents/Developer/usr/share/git-core/gitconfig'];
export async function pushesByName($,folder,home,branch){
  try{
    // The engine takes each name only as it is written at the call.
    const moved=await Promise.all([$.env.get('GIT_CONFIG_GLOBAL'),$.env.get('GIT_CONFIG_SYSTEM'),$.env.get('GIT_CONFIG_COUNT'),$.env.get('GIT_CONFIG_PARAMETERS'),$.env.get('GIT_DIR'),$.env.get('XDG_CONFIG_HOME')]);
    if(moved.some(Boolean))return false;
    const root=await repositoryRoot($,folder),directory=root!==null && await gitDirectory($,root),common=directory && await commonDirectory($,directory);
    if(!common || !home?.startsWith('/') || !await $.fs.exists(folder) || !await $.fs.exists(common+'/config'))return false;
    // Branches kept in a table, and the files of old in which a remote has its own list of what goes where.
    if(await $.fs.exists(common+'/reftable') || await $.fs.exists(common+'/remotes') || await $.fs.exists(common+'/branches') && (await $.fs.list(common+'/branches')).length)return false;
    // The name can stand for another branch.
    const ref=`${common}/refs/heads/${branch}`;
    if(await $.fs.exists(ref) && !/^[a-f0-9]{40}/.test(await $.fs.read(ref)))return false;
    const queue=[common+'/config',directory+'/config.worktree',home+'/.gitconfig',home+'/.config/git/config',...GIT_CONFIGS];
    // Files that others include are read too, whatever their condition.
    for(let at=0;at<queue.length;at++){
      if(at>40)return false;
      if(!await $.fs.exists(queue[at]))continue;
      const entries=configEntries(await $.fs.read(queue[at]));
      if(!entries)return false;
      for(const [section,name,value] of entries){
        if(section==='push' && name==='recursesubmodules' && !/^(?:check|no|false)$/i.test(value))return false;
        if(section==='remote' && ['push','mirror'].includes(name) || section==='push' && name==='default' && !/^(?:simple|current|nothing)$/i.test(value))return false;
        if(/^include/.test(section) && name==='path')
          if(/^[~%][^/]/.test(value))return false;
          else queue.push(value.startsWith('~/')?home+value.slice(1):value.startsWith('/')?value:queue[at].slice(0,queue[at].lastIndexOf('/')+1)+value);
      }
    }
    return true;
  }catch{return false;}
}
// The paths Git tracks in the repository of this folder, as one text to look in; null when that cannot be read.
export async function trackedPaths($,folder){
  try{
    const root=await repositoryRoot($,folder);
    const directory=root!==null && await gitDirectory($,root);
    if(!directory)return null;
    const text=await $.fs.read(directory+'/index');
    // From version 4 on the names are shortened, and a split index holds only some.
    return /^DIRC\0\0\0[\x02\x03]/.test(text) && !(await $.fs.list(directory)).some(entry=>entry.name.startsWith('sharedindex.'))?{root,text}:null;
  }catch{return null;}
}
async function isRefFile($,path){
  try{if(!await $.fs.exists(path))return false;}
  catch(error){
    // Below a branch with the first part of this name there can be no other.
    for(let parent=path;(parent=parent.slice(0,parent.lastIndexOf('/')));){
      let kind;
      try{({kind}=await $.fs.stat(parent,{resolve:true}));}catch{continue;}
      if(kind==='dir')throw error;
      return false;
    }
  }
  if((await $.fs.stat(path,{resolve:true})).kind==='dir')return false;
  return /^(?:ref: |[a-f0-9]{40})/.test(await $.fs.read(path));
}
