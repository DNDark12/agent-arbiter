import { observationContext } from './context.js';
import { ACTIONS, EFFECTS, PATH_ACTIONS, JUDGE_MODELS, autoReviews, loadProjectSettings, setDisplay, updateProjectSettings, withDisplaySettings, listRules, switchBuiltin, createUserRule, updateUserRule, deleteUserRule, untrustFolder } from './project-rules.js';
import { disciplineState, docket, releaseViolations, sessionsOf } from './discipline.js';
import { t, ruleLabel, ruleNames, localTime, actionLabel, currentLanguage } from './i18n.js';
import { checkFinding, translateTexts, translated } from './review-assist.js';
import { sessionTimeline, recentSessions, readSessionTitles, durationText, agentTreeRows } from './history.js';
import { checklistView, sessionProgressDetails, timelineRow, toolUseRows, historyCheckRows, retainedCalls } from './history-view.js';
import { activeAgentIds, backgroundCommands, pendingWaits } from './notes.js';
import { checklistOf, registerChecklistTool, saveChecklist } from './checklist.js';
import { loadedVersion, updateAvailability, updatePlugin } from './update.js';
import { progressGraph, progressItems, progressTitle } from './progress-view.js';
import { invalidateProjectScan, sharedProjectScan } from './events.js';
import {reduceScores,allProjectScoreRows,scoreUsage} from './scoring.js';
import {projectLessons,shareLessons,withdrawShared,unshareLessons,openLibrary,LIBRARY_REFUSED,lessonEffects,experimentResults,heldNotice} from './lessons.js';
import {pendingRuleBatches,decideRuleBatch,classifyReview,canClassifyReview,heldRules,saveReadyRules,rulesToSupply} from './rule-batches.js';
import {ruleCatalogs,ruleLocations,removeAutoRule,exportRulesPreview,exportProjectRules,pendingRuleLines,acceptRuleLines,visibleLine} from './rule-files.js';
import {reduceReviews,isUnseen,decideFinding,decideExemplar,judgeUsage,settlesReviews,JUDGE_MODEL,DAILY_TRIALS} from './judge.js';
import {refreshStatus,diagnostics,bandSnapshot,loadBandSnapshot,soundsEnabled,showBand} from './status.js';
import {settleReviews} from './auto-review.js';
import {changeProjectMode,changeGlobalConfig,globalConfig,purgeData,resetRules,forgetAnswers} from './panel-actions.js';
import {courtDisabled,emergencyStopped,judging,masterIsEnabled} from './control-state.js';
import {ROLES,roleOf} from './roles.js';
import {COLORS,STATUS_GLYPHS,levelRow,markedRow,roleIcon,runningTime,stateMark,svgOf} from './visuals.js';
import {quarantineProject} from './events.js';
import {UNREAD,answeredSince,lostOrUnread,pruneProject,RETENTION_DAYS} from './retention.js';

const PANE='arbiter-rules', PAGE_SIZE=6, RULE_LINES_SHOWN=20;
const TITLE_CACHE_MS=10000;
const MAX_AUTO_TRANSLATION_ATTEMPTS=500;
const SCALES='<path d="M7 2v10M4.5 12h5M2.5 4h9M3.5 4l-2 4h4l-2-4Zm7 0-2 4h4l-2-4Z"/>';
const MENU_ICONS={
  inbox:['◉','<circle cx="7" cy="7" r="5"/><circle cx="7" cy="7" r="2" fill="currentColor" stroke="none"/>'],
  citizens:['◎','<circle cx="7" cy="4.5" r="2.2"/><path d="M2.5 12v-.5a4.5 3 0 0 1 9 0v.5"/>'],
  violations:['⚠︎','<path d="M7 2 1.4 11.7h11.2L7 2Zm0 3.6v2.5m0 1.8h.01"/>'],
  rules:[STATUS_GLYPHS.rule,SCALES],
  settings:['⚙︎','<circle cx="7" cy="7" r="3.7"/><circle cx="7" cy="7" r="1.2"/><path d="M7 1.5v1.8m0 7.4v1.8M1.5 7h1.8m7.4 0h1.8m-9.4-3.9 1.3 1.3m5.2 5.2 1.3 1.3m0-7.8-1.3 1.3m-5.2 5.2-1.3 1.3"/>'],
};
const AGENT_SECTIONS=['history','scores','lessons','reviews','ruleBatches'];
function navigationIcon(Svg,shape,selected=false){
  const light=selected?'#f5f5f5':'#292929',dark=selected?'#292929':'#f5f5f5';
  const source=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14"><style>:root{color:${light}}@media(prefers-color-scheme:dark){:root{color:${dark}}}</style><g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">${shape}</g></svg>`;
  return Svg({source,alt:'',width:14,height:14});
}
const states=new Map();
function key(ctx){return `${ctx.archiveRoot}:${ctx.projectId}`;}
function sessionKey(ctx){return `${key(ctx)}:${ctx.sessionId}`;}
function stateFor(ctx){
  const id=sessionKey(ctx);
  if(!states.has(id))states.set(id,{tab:'inbox',scope:'project',search:'',group:'all',editor:null,confirm:null,message:'',
    pending:false,settingsSection:'project',maintenance:false,diagnostics:null,data:null,pages:{},violationFilter:'all',agentSection:'scores',scoreScope:'project',scoreKind:'all',agentSearch:'',lessonScope:'project',reviewFilter:'pending',detail:null,
    busy:new Set(),classifying:new Set(),classified:new Map(),autoRun:null,autoResult:null,autoNotes:new Map(),translating:false,translationMessage:null,pinChecked:false,pinOpening:false,opened:false,dismissed:false});
  return states.get(id);
}
// A lock from before /clear still holds its agent in the session that goes on.
const inScope=(ctx,state,item)=>state.scope==='project' || item.sessionId===ctx.sessionId ||
  item.sanction==='detain' && item.status==='active' && sessionsOf(ctx.sessionId,item.agentId).includes(item.sessionId);
function redraw($){$.ui.invalidate('ui.render');}
// Registering again replaces the command: the prompt's hint then follows a new language.
export async function registerCommand($){
  await $.command.register({name:'arbiter',description:t('cmd.menu'),argumentHint:t('cmd.hint'),immediate:true});
}
function change($,state,values){Object.assign(state,values);state.viewRevision=(state.viewRevision ?? 0)+1;redraw($);}
// The tabs inside a main tab: one strip that opens with the main tab's name, in
// plain text, so they do not read as more main tabs.
// A terminal pane is a few rows high, so empty rows push the content out of sight: rows of one
// list stand together there, a wider gap (2) between groups shrinks to a single row, and words
// that wrap keep their space from each other without one between the lines.
function terminalTable(h){
  return {...h,Box:props=>{
    if(!props?.gap)return h.Box(props);
    const {gap,...rest}=props;
    if(props.flexDirection==='column')return h.Box({...rest,gap:gap-1});
    return h.Box(props.flexWrap==='wrap'?{...rest,columnGap:gap+1}:props);
  }};
}
const PANE_ROWS=20;
// Outside the terminal a drawing shorter than what the person scrolled to moves their view up, and the next
// full one leaves it there. So while the same view is open, it stays as high as what they are looking at.
// Another view may be shorter: the app moves them once, and says where within this time.
const VIEW_SETTLE_MS=1000;
const viewOf=state=>JSON.stringify([state.tab,state.scope,state.agentSection,state.settingsSection,state.group,state.search,state.violationFilter,
  state.scoreScope,state.scoreKind,state.agentSearch,state.lessonScope,state.reviewFilter,state.historySession,state.historyView,state.progressKind,
  state.detail,state.pages,Boolean(state.confirm),Boolean(state.editor)]);
// draw: the number of this drawing, listed: its lists. Of two that overlap, the one begun first may end last:
// what it read is older, so it leaves no trace.
function heldRows(state,surface,scroll,draw,listed){
  const offset=scroll?.offset,rows=scroll?.bodyRows,view=viewOf(state);
  // The same when a list in it has really become shorter or is gone: held on, the person would look at nothing.
  // A view that could not be read tells nothing about its lists.
  const held=state.heldView,late=held?.draw>draw,before=held?.listed,shorter=!late && listed && [...before ?? []].some(([id,count])=>(listed.get(id) ?? 0)<count);
  if(late && held.view!==view)return null;
  if(held?.view!==view || shorter){state.heldView={view,offset,at:Date.now(),listed:listed ?? before,draw};return null;}
  if(!late)Object.assign(held,{listed:listed ?? before,draw});
  if(surface==='terminal' || !(offset>0) || !(rows>0) || !Number.isFinite(offset+rows))return null;
  state.heldView.offset??=offset;
  if(offset===state.heldView.offset && Date.now()-state.heldView.at<VIEW_SETTLE_MS)return null;
  return offset+rows;
}
const COMMAND='/arbiter';
// The words each command takes, one list for each form: a|b is one of these words, # the start of an id
// (local: and the rest where a violation could not be saved),
// * any word, {} JSON, and ... whatever follows. What fits none is an ordinary message.
const SWITCH=['on|off'],WORDS={
  open:[['panel']],panel:[],rules:[['text','*']],status:[],mode:[['enforce|observe|off'],['enforce|hardened','{}']],off:[],docket:[['cases']],
  release:[['all'],['#','...']],reconsider:[],citizens:[['all']],role:[['*',[...ROLES,'auto'].join('|')]],
  lessons:[SWITCH,['library'],['share|unshare','all|#'],['experiment',...SWITCH]],judge:[SWITCH],findings:[],finding:[['#','confirm|dismiss']],exemplar:[['#','approve|reject']],
  cleanup:[],purge:[['all']],update:[],quarantine:[],verify:[],evidence:[['#']],help:[['commands|advanced']],
  runtime:[['profile','{}'],['inspect|probe|bootstrap|status']],grant:[['{}']],request:[['{}']],grants:[],revoke:[['#']],laws:[['approve','{}']],check:[['{}']],
  record:[['#']],verdict:[['{}']],appeal:[['#','...']],pardon:[['#','...']],
};
function isCommandContinuation(text){
  const [verb='',...args]=text.trimStart().split(/\s+/);
  if(!args.length)return Object.keys(WORDS).some(name=>name.startsWith(verb));
  if(!Object.hasOwn(WORDS,verb))return false;
  // The last word may still be being typed.
  const fits=(slot,word,typing)=>slot==='*' || slot.split('|').some(name=>name==='#'?/^(?:local:)?[a-f0-9-]*$/.test(word) && (typing || word.length>=4) || typing && 'local:'.startsWith(word):typing?name.startsWith(word):name===word);
  return args.length===1 && !args[0] || WORDS[verb].some(form=>{
    for(const [index,word] of args.entries()){
      const slot=form[index],typing=index===args.length-1;
      if(slot==='...')return true;
      if(slot==='{}')return typing && !word || word.startsWith('{');
      if(!slot || !fits(slot,word,typing))return typing && !word && index>0;
    }
    return true;
  });
}
// How long after the command was taken out of the message box a word counts as typed on: by hand, or
// after it came whole from the list of commands, or once a space was heard. How long and how often the box is read for one.
const TYPED_MS=700,PICKED_MS=3000,SPACED_MS=10000,LOOKOUT_MS=30000,LOOK_MS=250;
function sectionTabs(h,surface,{key,prefix,parent,sections,selected,onSelect}){
  const desktop=surface==='desktop';
  return h.Box({key,flexDirection:'row',alignItems:'center',...(surface==='terminal'?{columnGap:2}:{gap:1}),flexWrap:'wrap',
    ...(desktop?{borderStyle:'round',borderColor:'promptBorder',paddingX:1,paddingY:'xs'}:{}),children:[
      ...(surface==='terminal'?[]:[h.Text({dimColor:true,children:parent+' ›'})]),
      ...sections.map(([value,label])=>{
        const active=value===selected;
        return h.Button({key:prefix+value,label,...(active?{variant:'primary'}:{}),...(desktop || !active?{plain:true}:{}),
          ...(desktop?{children:[h.Box({paddingX:'xs',...(active?{backgroundColor:'#8888883d'}:{}),children:[
            h.Text({...(active?{bold:true}:{dimColor:true}),children:label}),
          ]})]}:{}),
          onPress:()=>{if(!active)onSelect(value);}});
      }),
    ]});
}
function iconButton(h,key,icon,onPress){
  return h.Button({key,label:icon,plain:true,onPress});
}
// What the lower layers throw is English. These can reach a person, so each is said in their language;
// $1 and $2 stand for the paths a message names.
const THROWN=[
  ['error.targetPattern',/^Invalid target pattern$/],['error.targetWildcard',/^Unsupported target pattern$/],['error.ruleActionEffect',/^Invalid user rule action or effect$/],
  ['error.ruleId',/^Invalid or duplicate user rule ID$/],['error.tooManyRules',/^Expected at most 100 user rules$/],
  ['error.ruleGone',/^Custom rule no longer exists; reopen the list\.$/],['error.ruleChanged',/^Custom rule changed in another view; reopen it before saving\.$/],
  ['error.preferencesSize',/^Project preferences exceed size limit$/],['error.preferencesInvalid',/^Invalid project preferences$/],
  ['error.preferencesPublish',/^Could not publish project preferences$/],['error.folderBroad',/^(?:This folder is too broad to trust|Trusted folder is too broad)$/],
  ['error.instructionOutside',/^The instruction file links outside the project$/],['error.instructionNotFile',/^The instruction file is not a file$/],
  ['error.instructionLarge',/^The instruction file is too large to change$/],['error.libraryPublish',/^Could not publish the lesson library$/],
  ['error.classifier',/^The rule classifier did not return a usable response\.$/],['error.batchChanged',/^The rule batch changed\. Open it again\.$/],
  ['error.ruleScope',/^Review the rule text for the selected scope\.$/],['error.batchSelection',/^Retry with the selection that was already approved\.$/],
  ['error.notRegular',/^Choose a regular file at (.+)\.$/],['error.cannotRead',/^Cannot read (.+) safely\.$/],
  ['error.engineOld',/^Update Claude Code to 2\.1\.333 or later before changing (.+)\.$/],
  ['error.editorChanged',/^(.+) changed in the editor\. Review it before retrying\.$/],['error.writeChanged',/^(.+) also changed during writing\. Check its current contents\.$/],
  ['error.aside',/^(.+) changed\. Its last contents are in (.+)\.$/],['error.cannotRemove',/^Could not remove (.+)\.$/],
  ['error.cannotPublish',/^Could not publish (.+)\.$/],['error.cannotChange',/^Cannot change (.+)\.$/],
  ['error.catalog',/^Invalid Arbiter rule catalog\.$/],['error.memoryInside',/^The project memory folder must be outside the repository\.$/],
  ['error.memoryLink',/^The project memory folder must not be a link\.$/],['error.memoryTaken',/^That memory folder already belongs to another Arbiter project\.$/],
  ['error.memoryElsewhere',/^The project already has rules in a different memory folder\.$/],
  ['error.globalLink',/^Global CLAUDE\.md must link to a regular file in your home folder\.$/],['error.globalLinkChanged',/^Global CLAUDE\.md symlink changed\.$/],
  ['error.unclosed',/^Close the unclosed Markdown block before adding rules\.$/],['error.globalBudget',/^Global ARBITER\.md exceeds the context budget\.$/],
  ['error.exportNone',/^Save a project rule before exporting\.$/],['error.exportGlobal',/^This folder holds the Global rules\. Export from a project folder\.$/],
  ['error.exportEmpty',/^The project memory rule file is empty\.$/],['error.previewChanged',/^A file changed after preview\. Open a new preview\.$/],
  ['error.repoEdited',/^The repository ARBITER\.md was edited\. Its contents take priority\.$/],
  ['error.instructionSeparate',/^The instruction file must be separate from ARBITER\.md\.$/],['error.instructionChanged',/^The project instruction file changed\.$/],
  ['error.copiedReference',/^ARBITER\.md was copied\. Its reference needs attention\. (.+)$/],
  ['error.catalogChanged',/^The catalog changed\.$/],['error.memoryIndex',/^Invalid rule memory index\.$/],
];
export function shownError(error){
  const message=error instanceof Error?error.message:String(error?.message ?? error);
  // Two failures one after the other are told one after the other.
  const two=/^(.+ changed in the editor\. Review it before retrying\.|Could not (?:remove|publish) .+?\.|Cannot change .+?\.) (\S.+)$/s.exec(message);
  if(two)return shownError(two[1])+' '+shownError(two[2]);
  for(const [name,pattern] of THROWN){
    const match=pattern.exec(message);
    // A message may quote another one after its own words.
    if(match)return t(name,{path:match[1],aside:match[2],error:match[1] && shownError(match[1])});
  }
  return message;
}
function errorText(error){return t('pane.failed',{error:shownError(error)});}
async function runAction($,ctx,action){
  const state=stateFor(ctx);if(state.pending)return false;
  state.pending=true;state.message='';redraw($);
  try{
    const current=await observationContext($);
    if(key(current)!==key(ctx))throw new Error(t('settings.projectChanged'));
    state.message=await action(current) || t('pane.saved');state.data=null;return true;
  }catch(error){state.message=errorText(error);return false;}
  finally{state.pending=false;redraw($);}
}
async function mutate($,ctx,edit){return runAction($,ctx,async()=>{await updateProjectSettings($,ctx,edit);});}
async function runUpdate($,ctx,install){
  const state=stateFor(ctx);
  if(state.updateBusy)return;
  state.updateBusy=install?'install':'check';
  state.updateMessage='';redraw($);
  try{
    const current=await observationContext($);
    if(key(current)!==key(ctx))throw new Error(t('settings.projectChanged'));
    if(install)state.updateMessage=await updatePlugin($);
    else{
      const result=await updateAvailability($);
      state.updateMessage=t('progress.update.'+result.status,result);
    }
  }catch(error){state.updateMessage=errorText(error);}
  finally{state.updateBusy=null;redraw($);}
}
// The model may take long to answer, so like the update the panel stays usable meanwhile.
async function runClassify($,ctx,reviewId){
  const state=stateFor(ctx);
  if(state.classifying.has(reviewId))return;
  state.classifying.add(reviewId);state.classified.delete(reviewId);redraw($);
  try{
    const current=await observationContext($);
    if(key(current)!==key(ctx))throw new Error(t('settings.projectChanged'));
    const batch=await classifyReview($,current,reviewId);
    state.classified.set(reviewId,t(batch || judging(await loadProjectSettings($,current))?'pane.ruleClassified':'pane.ruleClassifyOff'));
  }catch(error){state.classified.set(reviewId,errorText(error));}
  finally{state.classifying.delete(reviewId);state.data=null;change($,state,{});}
}
async function saveEditor($,ctx){
  const state=stateFor(ctx),editor=state.editor;if(!editor)return;
  if(!editor.target.trim()){change($,state,{message:t('pane.validation')});return;}
  const wanted={action:editor.action,target:editor.target,effect:editor.effect};
  const saved=await mutate($,ctx,latest=>editor.original?
    updateUserRule(latest,editor.original.id,wanted,editor.original):createUserRule(latest,{...wanted,id:`user:${crypto.randomUUID()}`}));
  if(saved){if(editor.original)forgetAnswers(ctx,editor.original.id);state.pages.page=0;change($,state,{editor:null,tab:'rules',group:'custom',search:''});}
}
async function confirmAction($,ctx,chosen=null){
  const state=stateFor(ctx),confirmation=chosen ?? state.confirm;if(!confirmation)return;
  if(confirmation.type==='delete'){
    if(await mutate($,ctx,latest=>deleteUserRule(latest,confirmation.rule.id,confirmation.rule)))change($,state,{confirm:null,message:t('pane.deleted')});
    return;
  }
  const success=await runAction($,ctx,async current=>{
    if(confirmation.type==='reset'){await resetRules($,ctx);return t(emergencyStopped()?'pane.resetDoneOff':'pane.resetDone');}
    if(['release','release-all','release-kind'].includes(confirmation.type)){
      if(state.scope==='thread' && await $.session.id()!==ctx.sessionId)throw new Error(t('panel.threadChanged'));
      const standing=(await disciplineState($,ctx,true)).violations.filter(record=>record.status!=='released'),eligible=standing.filter(record=>inScope(ctx,state,record));
      if(confirmation.type==='release-all' && JSON.stringify(eligible.map(record=>record.id).sort())!==JSON.stringify([...confirmation.ids].sort()))throw new Error(t('settings.changed'));
      if(confirmation.type==='release-kind' && JSON.stringify(lockedOfKind(standing,confirmation.kind.name).map(record=>record.id).sort())!==JSON.stringify([...confirmation.kind.ids].sort()))throw new Error(t('settings.changed'));
      const ids=confirmation.type==='release-all'?eligible.map(record=>record.id):confirmation.type==='release-kind'?confirmation.kind.ids:
        eligible.filter(record=>record.id===confirmation.id).map(record=>record.id);
      if(!ids.length)throw new Error(t('cmd.releaseNone'));
      await releaseViolations($,ctx,ids,{kind:'ui',origin:'ui',id:crypto.randomUUID()},confirmation.reason);
      await refreshStatus($,ctx);return t('cmd.released',{count:ids.length});
    }
    if(confirmation.type==='share'){
      const lesson=(await projectLessons($,ctx,await loadProjectSettings($,ctx))).find(lesson=>lesson.id===confirmation.lesson.id);
      if(!lesson)throw new Error(t('cmd.lessonNone'));
      if(lesson.text!==confirmation.lesson.text || lesson.role!==confirmation.lesson.role)throw new Error(t('settings.changed'));
      const added=await shareLessons($,ctx,[lesson]);return t(added.length?'pane.shared':'pane.sharedAlready');
    }
    if(confirmation.type==='rule-batch'){
      const items=confirmation.batch.items.filter(item=>confirmation.scopes[item.id]!=='skip').map(item=>({...item,scope:confirmation.scopes[item.id]}));
      return t('pane.ruleBatchSaved',{count:await decideRuleBatch($,current,confirmation.batch,items)});
    }
    if(confirmation.type==='rule-lines'){
      const count=await acceptRuleLines($,current,confirmation.preview),{leftOut}=await rulesToSupply($,current,'',null,false);
      return [t('pane.ruleLinesSaved',{count}),...(leftOut?[t('pane.rulesLeftOut',{count:leftOut})]:[])].join(' ');
    }
    if(confirmation.type==='export-arbiter'){
      await exportProjectRules($,current,confirmation.preview);
      return t('pane.ruleExported');
    }
    if(confirmation.type==='unshare'){const removed=await unshareLessons($,ctx,confirmation.lesson.id);return t('cmd.unshared',{count:removed.length});}
    if(confirmation.type==='quarantine'){
      const result=await quarantineProject($,ctx);return t('settings.quarantined',{count:result.paths.length,conflicts:result.conflicts.length});
    }
    if(confirmation.type==='cleanup'){
      const result=await pruneProject($,ctx);return result.skipped || t('cmd.cleanup',{parts:result.parts,days:RETENTION_DAYS,removed:result.removed});
    }
    if(confirmation.type==='purge-project' || confirmation.type==='purge-all'){
      const result=await purgeData($,ctx,confirmation.type==='purge-all');
      if(result.deleted)state.globalScores=null;
      return result.text;
    }
    throw new Error('Unknown pane action');
  });
  if(success){
    if(confirmation.type==='reset')state.pages.page=0;
    change($,state,{confirm:null,editor:null,detail:null,diagnostics:null,...(confirmation.type==='reset'?{search:'',group:'all'}:{})});
  }
}
function groupOf(rule){const group=rule.action.split('.')[0];return rule.source==='user'?'custom':group==='fs'?'file':group==='exec'?'system':group;}
function editorFor(rule){return rule?{action:rule.action,target:rule.target,effect:rule.effect,original:{id:rule.id,action:rule.action,target:rule.target,effect:rule.effect}}:{action:'file.write',target:'**',effect:'ask',original:null};}
function confirmationView($,h,ctx,state){
  const c=state.confirm;
  const label=c.type==='reset'?'pane.confirm.reset':c.type==='delete'?'pane.confirm.delete':
    c.type==='release-all' && state.scope==='thread'?'settings.confirm.release-thread':'settings.confirm.'+c.type;
  return h.Box({flexDirection:'column',gap:1,children:[
    h.Text({children:t(label,{rule:c.rule?ruleLabel(c.rule):'',count:c.count || 1,days:RETENTION_DAYS,name:ctx.projectRoot.split('/').at(-1)})}),
    ...(c.lesson?[h.Text({children:c.lesson.text})]:[]),
    ...(c.type==='rule-lines'?[
      h.Text({dimColor:true,children:c.preview.path}),
      ...c.preview.lines.map((line,index)=>h.Text({key:'rule-line:'+index,children:visibleLine(line)})),
      ...(c.more?[h.Text({dimColor:true,children:t('pane.ruleLinesMore',{count:c.more})})]:[]),
    ]:[]),
    ...(c.type==='export-arbiter'?[h.Text({children:c.preview.repo.path}),h.Text({children:c.preview.entry})]:[]),
    ...(c.type==='rule-batch'?c.batch.items.map(item=>h.Box({key:'rule-candidate:'+item.id,flexDirection:'column',children:[
      h.Text({children:item.text}),
      h.Text({dimColor:true,children:t('pane.ruleEvidenceCount',{count:item.count})}),
      h.Text({dimColor:true,children:item.claim}),
      h.Text({dimColor:true,children:item.evidence}),
      c.batch.selected?h.Text({children:t('pane.ruleScope.'+c.scopes[item.id])}):h.Select({key:'rule-scope:'+item.id,label:t('settings.scope'),value:c.scopes[item.id],
        options:['project','global','skip'].map(value=>({value,label:t('pane.ruleScope.'+value)})),onSelect:value=>{
          if(!state.pending){c.scopes[item.id]=value;redraw($);}
        }}),
    ]})):[]),
    ...(['release','release-all'].includes(c.type)?[h.Input({key:'release-reason',label:t('settings.reason'),value:c.reason || '',onInput:value=>{c.reason=value;},onSubmit:value=>{c.reason=value;}})]:[]),
    h.Box({flexDirection:'row',gap:1,children:[
      h.Button({key:'confirm-'+c.type,label:t('pane.confirm.yes'),onPress:()=>confirmAction($,ctx)}),
      ...(c.type==='release' && c.kind?[h.Button({key:'confirm-release-kind',label:t('band.releaseKind',c.kind),
        onPress:()=>confirmAction($,ctx,{...c,type:'release-kind'})})]:[]),
      h.Button({key:'cancel-confirm',label:t('pane.cancel'),onPress:()=>{if(!state.pending)change($,state,{confirm:null});}}),
    ]}),
  ]});
}
function editorView($,h,ctx,state){
  const e=state.editor;
  const [target,example]=e.action==='bash.command'?['command','git push*']:
    PATH_ACTIONS.has(e.action)?['path','src/**']:
      ['git.push','git.force-push'].includes(e.action)?['ref','main']:['action','**'];
  return h.Box({flexDirection:'column',gap:1,children:[
    iconButton(h,'back-rules','←',()=>change($,state,{editor:null})),
    h.Text({bold:true,children:t(e.original?'pane.editor.edit':'pane.editor.new')}),
    h.Select({key:'rule-action',label:t('pane.action'),value:e.action,options:ACTIONS.map(value=>({value,label:actionLabel(value)})),
      onSelect:value=>{e.action=value;redraw($);}}),
    h.Input({key:'rule-target',label:t('pane.target.'+target),value:e.target,
      placeholder:example,onInput:value=>{e.target=value;redraw($);},onSubmit:value=>{e.target=value;redraw($);}}),
    h.Text({dimColor:true,children:t('pane.hint.'+target)}),
    h.Select({key:'rule-effect',label:t('pane.effect'),value:e.effect,options:EFFECTS.map(value=>({value,label:t(`effect.${value}`)})),onSelect:value=>{e.effect=value;redraw($);}}),
    h.Text({children:t('pane.preview',{action:actionLabel(e.action),target:e.target,effect:t(`effect.${e.effect}`)})}),
    h.Box({flexDirection:'row',gap:1,children:[
      h.Button({key:e.original?'save-rule':'add-rule',label:t(e.original?'pane.save':'pane.add'),variant:'primary',onPress:()=>saveEditor($,ctx)}),
      h.Button({key:'cancel-editor',label:t('pane.cancel'),onPress:()=>change($,state,{editor:null})}),
    ]}),
  ]});
}
// A bare name matches itself only: where it is a folder, the files in it need name/**.
async function folderTarget($,ctx,rule){
  if(rule.source!=='user' || rule.action!=='file.write' || rule.target.includes('*'))return null;
  const target=rule.target,home=/^(?:~|\$HOME|\$\{HOME\})(\/.*)?$/.exec(target);
  const paths=home?(ctx.home?[ctx.home+(home[1] ?? '')]:[]):target.startsWith('/')?[target]:
    /^\.\.(\/|$)/.test(target)?[ctx.projectRoot+'/'+target]:[ctx.root+'/'+target,ctx.projectRoot+'/'+target];
  for(const path of paths){
    try{if((await $.fs.stat(path,{resolve:true})).kind==='dir')return target==='.'?'**':target+'/**';}catch{ /* Not there. */ }
  }
  return null;
}
async function rulesView($,h,ctx,state,settings){
  if(state.editor)return editorView($,h,ctx,state);
  // A wide terminal keeps a rule and what it does on one row, so a page holds more of them.
  const oneLine=state.surface==='terminal' && state.columns>=72;
  const rows=listRules(settings),q=state.search.toLocaleLowerCase(),filtered=rows.filter(rule=>
    (state.group==='all' || groupOf(rule)===state.group) && `${ruleLabel(rule)} ${rule.action} ${rule.target}`.toLocaleLowerCase().includes(q));
  const {visible,controls}=paged($,h,state,'page',filtered,oneLine?10:PAGE_SIZE);
  const filter=values=>{state.pages.page=0;change($,state,values);};
  const folders=new Map();
  for(const rule of visible){const suggest=await folderTarget($,ctx,rule);if(suggest)folders.set(rule.id,suggest);}
  return h.Box({flexDirection:'column',gap:1,children:[
    h.Box({flexDirection:'row',flexWrap:'wrap',gap:1,children:[
      h.Input({key:'rule-search',label:t('pane.search'),value:state.search,placeholder:t('pane.searchHint'),onInput:value=>filter({search:value}),onSubmit:value=>filter({search:value})}),
      h.Button({key:'new-rule',label:'+ '+t('pane.add'),variant:'primary',onPress:()=>change($,state,{editor:editorFor(null),message:''})}),
    ]}),
    h.Box({flexDirection:'row',flexWrap:'wrap',gap:1,justifyContent:'space-between',children:[
      h.Select({key:'rule-group',value:state.group,options:['all','git','db','file','package','deploy','system','custom'].map(value=>({value,label:t('pane.group.'+value)})),onSelect:value=>filter({group:value})}),
      h.Text({dimColor:true,children:t('pane.count',{count:filtered.length,enabled:filtered.filter(rule=>rule.enabled).length})}),
    ]}),
    ...visible.map(rule=>h.Box({key:'row:'+rule.id,flexDirection:'row',gap:1,alignItems:'center',children:[
      h.Box({...(oneLine?{flexDirection:'row',justifyContent:'space-between',gap:2}:{flexDirection:'column'}),flexGrow:1,flexShrink:1,minWidth:0,children:[
        h.Text({bold:true,children:ruleLabel(rule)}),
        h.Text({dimColor:true,children:`${t(rule.source==='user'?'pane.group.custom':'pane.group.'+groupOf(rule))} · ${t('effect.'+rule.effect)}`}),
        ...(folders.has(rule.id)?[h.Text({children:t('pane.folderHint',{name:rule.target,suggest:folders.get(rule.id)})})]:[]),
      ]}),
      h.Box({flexDirection:'row',gap:1,flexShrink:0,children:rule.source==='builtin'?[
        iconButton(h,'toggle:'+rule.id,rule.enabled?'✓':'○',async()=>{if(await mutate($,ctx,latest=>switchBuiltin(latest,rule.id,!rule.enabled)))forgetAnswers(ctx,rule.id);}),
      ]:[
        iconButton(h,'edit:'+rule.id,'✎',()=>change($,state,{editor:editorFor(rule),message:''})),
        iconButton(h,'delete:'+rule.id,'🗑︎',()=>change($,state,{confirm:{type:'delete',rule:{...rule}},message:''})),
      ]}),
    ]})),
    ...(visible.length?[]:[h.Text({dimColor:true,children:t('pane.empty')})]),
    ...controls,
    ...trustedView($,h,ctx,state,settings),
  ]});
}
// Folders the person trusted from an approval: removing one makes the gate ask again.
function trustedView($,h,ctx,state,settings){
  const folders=settings.trustedFolders ?? [];
  if(!folders.length || state.search || !['all','file'].includes(state.group))return [];
  listedRows(h,'trusted',folders.length);
  return [h.Box({flexDirection:'column',gap:1,children:[
    h.Text({bold:true,children:t('pane.trustedHead')}),
    h.Text({dimColor:true,children:t('pane.trustedHint')}),
    ...folders.map(folder=>h.Box({key:'trusted:'+folder,flexDirection:'row',gap:1,alignItems:'center',children:[
      h.Box({flexGrow:1,flexShrink:1,minWidth:0,children:[h.Text({children:folder})]}),
      iconButton(h,'untrust:'+folder,'🗑︎',()=>mutate($,ctx,latest=>untrustFolder(latest,folder))),
    ]})),
  ]})];
}
// Tab changes reuse the scoped view of the shared scan, regardless of band redraws.
async function dataset($,ctx,state){
  const scan=sharedProjectScan($,ctx),scope=state.scope;
  if(state.data?.scan===scan && state.data.scope===scope)return state.data;
  if(state.dataLoad?.scan===scan && state.dataLoad.scope===scope)return state.dataLoad.promise;
  const scoped=item=>inScope(ctx,{scope},item);
  const promise=(async()=>{
    const {events:projectEvents,invalid}=await scan,losses=await lostOrUnread($,ctx,invalid);
    const projectDiscipline=await disciplineState($,ctx,true,false,projectEvents);
    const projectReviews=reduceReviews(projectEvents,ctx.projectId);
    const since=answeredSince(projectEvents,losses);
    const data={scan,scope,projectEvents,projectDiscipline,projectReviews,losses,onHold:answer=>losses!==UNREAD && !since(answer),events:scope==='project'?projectEvents:projectEvents.filter(scoped),
      discipline:{...projectDiscipline,violations:projectDiscipline.violations.filter(scoped)},
      reviews:projectReviews.filter(scoped)};
    if(state.dataLoad?.promise===promise)state.data=data;
    return data;
  })().finally(()=>{if(state.dataLoad?.promise===promise)state.dataLoad=null;});
  state.dataLoad={scan,scope,promise};
  return promise;
}
// How many rows each list has on show, for every drawing by its own elements. None for one that could not be read.
const drawnLists=new WeakMap();
const listedRows=(h,id,count)=>{drawnLists.get(h)?.set(id,count);};
function paged($,h,state,id,rows,size=PAGE_SIZE){
  const last=Math.ceil(rows.length/size)-1;
  const page=Math.max(0,Math.min(state.pages[id] || 0,last));
  const start=page*size,end=Math.min(rows.length,start+size);
  const counterWidth=3*String(rows.length).length+5;
  const step=(name,icon,target)=>h.Box({width:4,alignItems:'center',children:target<0 || target>last?[]:[
    iconButton(h,id+'-'+name,icon,()=>{state.pages[id]=target;redraw($);}),
  ]});
  const controls=last>0?[h.Box({key:'pager-'+id,flexDirection:'row',alignItems:'center',justifyContent:'center',gap:1,children:[
    step('previous','‹',page-1),
    h.Box({width:counterWidth,alignItems:'center',children:[
      h.Text({dimColor:true,tabular:true,children:t('pane.range',{from:start+1,to:end,count:rows.length})}),
    ]}),
    step('next','›',page+1),
  ]})]:[];
  listedRows(h,id,end-start);
  return {visible:rows.slice(start,end),controls};
}

// What Claude has running in the background: its name, how long, and whether that is still known.
function backgroundView(h,ctx,state){
  const {surface}=state,commands=backgroundCommands(ctx),now=Date.now(),effects=ctx.preferences.effects!==false;
  listedRows(h,'background',commands.length);
  return h.Box({key:'background-commands',flexDirection:'column',gap:1,children:[
    h.Text({bold:true,children:t('band.background')}),
    ...(commands.length?commands.map(({id,label,startedAt,uncertain})=>markedRow(h,'background:'+id,
      stateMark(h,surface,uncertain?'unknown':'running',{key:id,command:true,effects}),
      [h.Text({children:uncertain?t('band.backgroundUnknown',{name:label || t('band.background')}):label || t('band.background')})],
      runningTime(h,'background-time:'+id,{startedAt,text:{dimColor:true}}) ?? h.Text({dimColor:true,tabular:true,children:durationText(Math.max(0,now-startedAt))}))):
      [h.Text({dimColor:true,children:t('band.detailEmpty')})]),
    h.Text({dimColor:true,children:t('progress.backgroundHint')}),
  ]});
}
function progressView($,h,ctx,state){
  const kind=state.progressKind;
  if(kind==='background')return backgroundView(h,ctx,state);
  const snapshot=bandSnapshot(ctx), scoped=snapshot && {...snapshot,
    recentReviews:snapshot.recentReviews?.filter(review=>inScope(ctx,state,review)),
    detainedRecords:snapshot.detainedRecords?.filter(record=>inScope(ctx,state,record)),
  };
  const {visible,controls}=paged($,h,state,'progress',progressItems(scoped,kind),12);
  return h.Box({flexDirection:'column',gap:1,children:[
    h.Text({bold:true,children:progressTitle(kind)}),
    progressGraph(h,state.surface,kind,visible,state.columns),
    ...controls,
  ]});
}
const uiSource=()=>({kind:'ui',origin:'ui',id:crypto.randomUUID()});
function askConfirmation($,state,type,extra={}){change($,state,{confirm:{type,...extra},message:''});}
// The locks still holding runs of one kind of agent, and how many runs that is.
export const lockedOfKind=(records,name)=>name?records.filter(record=>record.sanction==='detain' && record.status==='active' && record.citizen?.name===name):[];
export const lockedRuns=records=>new Set(records.map(record=>record.sessionId+':'+record.agentId)).size;
// Unlocking one run leaves the others of its kind locked, whatever session they ran in: they can be unlocked in one go.
function releaseOne($,state,data,record){
  const held=data.discipline.violations.find(item=>item.id===record.id);
  const locked=held?.sanction==='detain' && held.status==='active'?lockedOfKind(data.projectDiscipline.violations,held.citizen?.name):[];
  const runs=lockedRuns(locked);
  askConfirmation($,state,'release',{id:record.id,reason:'',...(runs>1 && {kind:{name:held.citizen.name,count:runs,ids:locked.map(item=>item.id)}})});
}

async function violationsView($,h,ctx,state,settings){
  const data=await dataset($,ctx,state),records=docket(data.discipline,Number.MAX_SAFE_INTEGER);
  const eligible=records.filter(record=>record.status!=='released');
  const filtered=records.filter(record=>state.violationFilter==='all' || record.status===state.violationFilter);
  const {visible,controls}=paged($,h,state,'violations',filtered);
  const detail=state.detail?.kind==='violation'?data.discipline.violations.find(record=>record.id===state.detail.id):null;
  if(detail){
    const record=records.find(record=>record.id===detail.id);
    return h.Box({flexDirection:'column',gap:1,children:[
      iconButton(h,'back-violations','←',()=>change($,state,{detail:null})),
      h.Text({bold:true,children:record.who}),
      h.Text({children:`${t('sanction.'+record.sanction)} · -${record.points} · ${t('status.'+record.status)}`}),
      h.Text({children:ruleNames(record.ruleIds,settings.rules)}),
      h.Text({children:detail.detail || detail.reason}),h.Text({dimColor:true,children:detail.id}),
      ...(record.releaseReason?[h.Text({children:t('settings.reasonValue',{reason:record.releaseReason})})]:[]),
      ...(record.status!=='released'?[h.Button({key:'release:'+record.id,label:t('pane.release',{who:record.who}),onPress:()=>releaseOne($,state,data,record)})]:[]),
    ]});
  }
  return h.Box({flexDirection:'column',gap:1,children:[
    h.Box({flexDirection:'row',gap:1,flexWrap:'wrap',children:[
      h.Select({key:'violation-filter',label:t('settings.filter'),value:state.violationFilter,options:['all','active','released','served'].map(value=>({value,label:t(value==='all'?'settings.all':'status.'+value)})),onSelect:value=>{state.pages.violations=0;change($,state,{violationFilter:value,detail:null});}}),
      ...(eligible.length?[h.Button({key:'release-all',label:t('settings.releaseAll',{count:eligible.length}),onPress:()=>askConfirmation($,state,'release-all',{count:eligible.length,ids:eligible.map(record=>record.id),reason:''})})]:[]),
    ]}),
    ...(visible.length?visible.map(record=>h.Box({key:record.id,flexDirection:'column',children:[
      h.Box({flexDirection:'row',alignItems:'center',gap:1,children:[
        roleIcon(h,state.surface,record.agentId?roleOf(record.citizenName ?? ''):'main',24,
          {animate:true,detained:record.sanction==='detain' && record.status==='active'},record.who),
        h.Text({bold:true,children:record.who}),
      ]}),
      h.Text({children:`${localTime(record.at)} · ${t('sanction.'+record.sanction)} · -${record.points} · ${t('status.'+record.status)}`}),
      h.Text({dimColor:true,children:ruleNames(record.ruleIds,settings.rules)}),
      ...(record.releaseReason?[h.Text({children:t('settings.reasonValue',{reason:record.releaseReason})})]:[]),
      h.Box({flexDirection:'row',gap:1,children:[
        h.Button({key:'violation:'+record.id,label:t('settings.details'),onPress:()=>change($,state,{detail:{kind:'violation',id:record.id}})}),
        ...(record.status!=='released'?[h.Button({key:'release:'+record.id,label:t('pane.release',{who:record.who}),onPress:()=>releaseOne($,state,data,record)})]:[]),
      ]}),
    ]})):[h.Text({dimColor:true,children:t(records.length?'pane.docketNoneHere':'pane.docketNone')})]),
    ...controls,
  ]});
}
// What a button rests on: the review as it was drawn, kept apart from the list that is patched later.
const asDrawn=review=>[{...review,findings:review.findings.map(finding=>({...finding})),exemplar:{...review.exemplar}}];
// An answer is recorded without hiding the panel or reading everything again: only its own
// buttons wait, and the list shown is patched in place. The ledger refuses it when somebody
// else has answered since the button was drawn (judge.js, mayAnswer).
async function decide($,ctx,kind,drawn,ref,decision,extra={}){
  const state=stateFor(ctx);if(state.busy.has(ref))return false;
  state.busy.add(ref);redraw($);
  try{
    const current=await observationContext($);
    if(sessionKey(current)!==sessionKey(ctx))throw new Error(t('panel.threadChanged'));
    const source={...uiSource(),...extra};
    const done=kind==='finding'?await decideFinding($,current,drawn,ref,decision,source):await decideExemplar($,current,drawn,ref,decision,source);
    if(!done){
      invalidateProjectScan(current);
      throw new Error(t('pane.decideGone'));
    }
    if(['dismissed','rejected'].includes(decision))await withdrawShared($,current);
    for(const review of state.data?.reviews ?? []){
      if(kind==='finding'){
        const finding=review.findings.find(item=>item.ref===ref);
        if(finding){Object.assign(finding,{state:decision,decisionId:done,automatic:extra.auto===true});review.disputed=review.findings.some(item=>item.state==='dismissed');}
      }else if(review.ref===ref)Object.assign(review.exemplar,{state:decision,decisionId:done,automatic:false});
    }
    state.message=t('pane.decided');if(!state.autoRun)void refreshStatus($,current);return true;
  }catch(error){state.message=errorText(error);return false;}
  finally{state.busy.delete(ref);redraw($);}
}
// The person's own button: the judge model checks each waiting finding in turn and
// its answer is recorded as theirs, marked automatic. What it cannot tell stays.
const canAutoReview=(state,finding)=>finding.basis!=='absent' && state.autoNotes.get(finding.ref)?.decision!=='unsure';
async function autoReview($,ctx,state,settings,reviewState){
  if(state.autoRun)return;
  const items=(state.data?.reviews ?? []).flatMap(review=>review.findings.filter(finding=>finding.state===reviewState && canAutoReview(state,finding)).map(finding=>({review,finding:{...finding},drawn:asDrawn(review)})));
  if(!items.length)return;
  const model=settings.judgeModel ?? JUDGE_MODEL,run={done:0,total:items.length,confirmed:0,dismissed:0,unsure:0,failed:0};
  state.autoRun=run;state.autoResult=null;state.message='';redraw($);
  // What the person switches off meanwhile stops here: nothing more is asked, or recorded.
  const goesOn=async()=>{try{return judging(await loadProjectSettings($,ctx));}catch{return false;}};
  try{
    for(const {review,finding,drawn} of items){
      if(!await goesOn())break;
      let verdict=null;
      try{verdict=await checkFinding($,ctx,review,finding,model,goesOn);}catch{ /* The finding stays open. */ }
      if(!await goesOn())break;
      if(!verdict){run.failed+=1;state.autoNotes.set(finding.ref,{decision:'failed'});}
      else if(verdict.decision==='unsure'){run.unsure+=1;state.autoNotes.set(finding.ref,verdict);}
      else if(await decide($,ctx,'finding',drawn,finding.ref,verdict.decision,{auto:true,model})){
        run[verdict.decision]+=1;state.autoNotes.delete(finding.ref);
      }else{run.failed+=1;state.autoNotes.set(finding.ref,{decision:'failed',why:state.message});}
      run.done+=1;redraw($);
    }
  }finally{
    state.autoRun=null;state.autoResult=run;state.message='';redraw($);
    if(run.confirmed || run.dismissed)void refreshStatus($,ctx);
  }
}
const translatesItself=settings=>!courtDisabled() && settings.mode!=='off' && settings.autoTranslate===true;
async function translatePage($,ctx,state,texts,view,language,automatic=false){
  if(state.translating)return;
  state.translating=true;state.translationMessage=null;
  if(!automatic)redraw($);
  try{
    if(automatic)await Promise.resolve();
    // What nobody pressed for ends with the switches that allow it, before each part that is sent.
    let off=false;
    const goesOn=automatic?async()=>{
      try{
        const settings=await withDisplaySettings($,ctx,await loadProjectSettings($,ctx));
        off=!translatesItself(settings);
        return !off;
      // Unreadable settings are no answer: the texts have their turn once they are repaired.
      }catch{off=true;return false;}
    }:null;
    const {added,requested,left}=await translateTexts($,texts,language,goesOn);
    // They have their turn once it is switched on again.
    if(off)for(const text of left)state.autoTranslationAttempts?.delete(text);
    if(left.length && !added)return;
    const key=added?'pane.translated':requested?'pane.translationUnchanged':'pane.translateNone';
    state.translationMessage={view,key,count:added};
  }catch{state.translationMessage={view,key:'pane.translationUnavailable'};}
  finally{state.translating=false;redraw($);}
}
const shown=text=>translated(text,currentLanguage()) ?? text;
function translationControls($,h,ctx,state,settings,reviews,view,visibleTexts){
  const language=currentLanguage();
  if(language!=='vi' || !reviews.length || ctx.preferencesError)return [];
  const automatic=settings.autoTranslate===true;
  if(translatesItself(settings) && !state.pending && !state.translating && !state.autoRun){
    const attempted=state.autoTranslationAttempts ??= new Set();
    const texts=[...new Set(visibleTexts.filter(text=>typeof text==='string' && text.trim() &&
      !attempted.has(text) && translated(text,language)===null))];
    if(texts.length){
      for(const text of texts)attempted.add(text);
      while(attempted.size>MAX_AUTO_TRANSLATION_ATTEMPTS)attempted.delete(attempted.values().next().value);
      void translatePage($,ctx,state,texts,view,language,true);
    }
  }
  return [
    h.Button({key:'translate-reviews',label:t(state.translating?'pane.translating':'pane.translateAction'),
      onPress:()=>{
        const texts=reviews.flatMap(review=>[...review.findings.flatMap(finding=>[
          finding.claim,finding.evidence,state.autoNotes.get(finding.ref)?.why,
        ]),review.exemplar.why]);
        void translatePage($,ctx,state,texts,view,language);
      }}),
    h.Button({key:'toggle-auto-translate',label:t('pane.autoTranslate',{state:t(automatic?'pane.toggle.on':'pane.toggle.off')}),
      onPress:()=>runAction($,ctx,async()=>{await setDisplay($,ctx,'autoTranslate',!automatic);return t('settings.savedGlobal');})}),
    ...(state.translationMessage?.view===view?[h.Text({key:'review-translation-message',
      children:t(state.translationMessage.key,state.translationMessage)})]:[]),
  ];
}
function roleSelect($,h,ctx,name,settings){
  return h.Select({key:'role:'+name,label:t('settings.role'),value:settings.roles[name] || 'auto',
    options:['auto',...ROLES].map(value=>({value,label:value==='auto'?t('settings.automatic'):t('role.'+value)})),
    onSelect:value=>mutate($,ctx,latest=>{const roles={...latest.roles};if(value==='auto')delete roles[name];else roles[name]=value;return {...latest,roles};})});
}
// A row's levels: trust and clean runs for a subagent type, warnings for the
// main agent, and the reviewed quality, a bar only once something was scored.
function scoreLevels(row){
  const reviewed=row.qualityGroups.reduce((sum,group)=>sum+group.reviews,0);
  const quality=reviewed?Math.round(row.qualityGroups.reduce((sum,group)=>sum+group.sum,0)/reviewed):null;
  const levels=row.kind==='main'?[
    {key:'warnings',label:t('score.warnings'),figure:t('score.warningsFigure',{count:row.warnings}),bar:null},
  ]:[
    {key:'trust',label:t('score.trust'),figure:t('score.outOf100',{value:row.trust}),bar:{value:row.trust,max:100,color:COLORS.trust}},
  ];
  if(row.kind==='main' && row.ruleRepeatPoints)levels.push({key:'trust',label:t('score.trust'),
    figure:t('score.outOf100',{value:row.trust}),bar:{value:row.trust,max:100,color:COLORS.trust}});
  levels.push({key:'quality',label:t('score.quality'),figure:quality===null?t(row.undetermined?'tbl.undetermined':'score.notReviewed'):t('score.outOf100',{value:quality}),
    bar:quality===null?null:{value:quality,max:100,color:COLORS.quality}});
  if(row.kind!=='main')levels.push({key:'clean',label:t('score.clean'),figure:t('score.cleanFigure',{clean:row.cleanRuns,runs:row.runs}),
    bar:{value:row.cleanRuns,max:row.runs,color:COLORS.clean}});
  return levels;
}
async function scoresView($,h,ctx,state,settings,data){
  if(state.scoreScope==='all' && !state.globalScores){
    const request=allProjectScoreRows($,ctx).catch(error=>{if(state.globalScores===request)state.globalScores=null;throw error;});
    state.globalScores=request;
  }
  const allScores=state.scoreScope==='all'?await state.globalScores:null;
  const rolesKey=JSON.stringify(settings.roles);
  if(!allScores && (data.rolesKey!==rolesKey || !data.rows)){
    data.rows=reduceScores(data.events,ctx.projectId,data.discipline,settings.roles,data.reviews,data.losses);data.rolesKey=rolesKey;
  }
  const rows=(allScores?.rows ?? data.rows).filter(row=>
    (state.scoreKind==='all' || row.kind===state.scoreKind) &&
    `${row.name} ${t('pane.agentKind.'+row.kind)} ${row.model || ''}`.toLowerCase().includes(state.agentSearch.toLowerCase()));
  const {visible,controls}=paged($,h,state,'scores',rows),seen=new Set();
  return h.Box({flexDirection:'column',gap:1,children:[
    ...(state.scope==='project'?[h.Select({key:'score-scope',label:t('settings.scope'),value:state.scoreScope,options:['project','all'].map(value=>({value,label:t('settings.scope.'+value)})),onSelect:value=>{state.pages.scores=0;change($,state,{scoreScope:value});}})]:[]),
    h.Select({key:'score-kind',label:t('pane.agentKind'),value:state.scoreKind,options:['all','main','subagent'].map(value=>({value,label:t(value==='all'?'settings.all':'pane.agentKind.'+value)})),onSelect:value=>{state.pages.scores=0;change($,state,{scoreKind:value});}}),
    h.Input({key:'agent-search',label:t('settings.agentSearch'),value:state.agentSearch,onInput:value=>{state.pages.scores=0;change($,state,{agentSearch:value});},onSubmit:value=>{state.pages.scores=0;change($,state,{agentSearch:value});}}),
    h.Text({dimColor:true,children:t('score.enforcementHint')}),
    ...(state.scoreScope==='all'?[h.Text({dimColor:true,children:t('settings.allScores',{count:allScores.projects})})]:[]),
    ...(visible.length?visible.map((row,index)=>{
      // Main and unidentified rows are not agent types: a role set for them would
      // override the role each turn's brief gives.
      const role=!seen.has(row.name) && state.scope==='project' && state.scoreScope==='project' && row.kind==='subagent' && row.name!=='unidentified-agent';seen.add(row.name);
      const name=row.kind==='main'?t('pane.agentKind.main'):row.name;
      // In a terminal the levels of one card start in the same column.
      const terminal=state.surface==='terminal',levels=scoreLevels(row),labelColumns=terminal?Math.max(...levels.map(({label})=>label.length)):0;
      return h.Box({key:'score:'+row.kind+':'+row.name+':'+(row.model ?? ''),flexDirection:'column',gap:1,...(terminal && index?{marginTop:1}:{}),children:[
        h.Box({flexDirection:'row',alignItems:'center',gap:1,children:[
          roleIcon(h,state.surface,row.kind==='main'?'main':row.role,32,{animate:true},t('role.'+row.role)),
          h.Box({flexDirection:'row',flexWrap:'wrap',flexShrink:1,columnGap:1,children:[
            h.Text({bold:true,children:name}),
            h.Text({dimColor:true,children:`${row.model ?? t('pane.modelUnknown')} · ${t(row.kind==='main'?'score.turns':'score.runs',{runs:row.runs})}${row.detained?' · '+t('tbl.detained').replace(/^ · /,''):''}`}),
          ]}),
        ]}),
        ...levels.map(metric=>levelRow(h,state.surface,{...metric,label:metric.label.padEnd(labelColumns)},state.columns)),
        h.Text({dimColor:true,children:scoreUsage(row)}),
        ...(row.ruleRepeatPoints?[h.Text({dimColor:true,children:t('pane.ruleRepeatPoints',{points:row.ruleRepeatPoints})})]:[]),
        ...(row.ruleRepeatHeld?[h.Text({dimColor:true,children:t('pane.ruleRepeatHeld',{points:row.ruleRepeatHeld})})]:[]),
        ...(role?[roleSelect($,h,ctx,row.name,settings)]:[]),
      ]});
    }):[h.Text({dimColor:true,children:t('pane.scoresNone')})]),...controls,
    ...(state.scope==='project' && state.scoreScope==='project' && state.scoreKind==='all'?Object.keys(settings.roles).filter(name=>!data.rows.some(row=>row.name===name)).map(name=>h.Box({flexDirection:'column',children:[h.Text({children:name}),roleSelect($,h,ctx,name,settings)]})):[]),
  ]});
}
async function lessonsView($,h,ctx,state,settings,data){
  const library=state.lessonScope==='library';
  const [lessons,sharedLessons]=await Promise.all([
    library?[]:(data.lessons ??= projectLessons($,ctx,settings,false,{
      events:data.projectEvents,losses:data.losses,discipline:data.projectDiscipline,reviews:data.projectReviews,
    })),
    data.library ??= openLibrary($,ctx).catch(error=>Object.assign([],{problem:error.code===LIBRARY_REFUSED?error.message:null})),
  ]);
  const rows=library?sharedLessons:lessons;
  const {visible,controls}=paged($,h,state,'lessons',rows);
  if(library && Object.hasOwn(sharedLessons,'problem'))drawnLists.delete(h);
  // The scope selector is not shown here, so every number is the project's, like the lessons themselves.
  const effects=library?null:(data.lessonEffects ??= lessonEffects(data.projectEvents,ctx.projectId,lessons,data.projectDiscipline));
  const held=heldNotice(lessons);
  const experiment=data.lessonExperiment ??= experimentResults(data.projectEvents,ctx.projectId,data.projectDiscipline);
  return h.Box({flexDirection:'column',gap:1,children:[
    h.Select({key:'lesson-scope',label:t('settings.scope'),value:state.lessonScope,options:['project','library'].map(value=>({value,label:t('settings.scope.'+value)})),onSelect:value=>{state.pages.lessons=0;change($,state,{lessonScope:value});}}),
    h.Text({dimColor:true,children:t('settings.libraryHint')}),
    ...(library && sharedLessons.problem?[h.Text({children:sharedLessons.problem})]:[]),
    ...(held?[h.Text({children:held})]:[]),
    ...(settings.lessonExperiment || experiment.held?[h.Text({children:t('tbl.experiment',experiment)})]:[]),
    ...(visible.length?visible.map(lesson=>{
      const effect=effects?.get(lesson.id) || {taught:0,repeatsAfter:0},shared=sharedLessons.some(entry=>entry.id===lesson.id);
      return h.Box({flexDirection:'column',gap:1,children:[
        h.Text({bold:true,children:`${lesson.agentName} · ${lesson.role}`}),h.Text({children:lesson.text}),
        ...(!library?[h.Text({dimColor:true,children:t(lesson.kind==='exemplar'?'settings.exampleStats':'settings.lessonStats',{count:lesson.count,taught:effect.taught,repeats:effect.repeatsAfter})+(lesson.held?' · '+t('pane.onHold'):'')})]:[]),
        ...(library?[h.Button({key:'unshare:'+lesson.id,label:t('settings.unshare'),onPress:()=>askConfirmation($,state,'unshare',{lesson})})]:
          [h.Box({flexDirection:'row',flexWrap:'wrap',gap:1,children:[
            ...(shared?[h.Text({dimColor:true,children:t('pane.sharedAlready')})]:lesson.held?[]:[h.Button({key:'share:'+lesson.id,label:t('pane.share'),onPress:()=>askConfirmation($,state,'share',{lesson})})]),
          ]})]),
      ]});
    }):[h.Text({dimColor:true,children:t(library?'cmd.libraryNone':'pane.lessonsNone')})]),...controls,
  ]});
}
async function ruleBatchesView($,h,ctx,state,data,settings){
  const [batches,locations,catalogs,unapproved,{leftOut,warnings,notes,repoRules,unclosed}]=await Promise.all([
    pendingRuleBatches($,ctx,data.projectEvents),ruleLocations($,ctx),ruleCatalogs($,ctx),pendingRuleLines($,ctx),
    // What an agent every rule concerns would not get, of the very lines agents are sent.
    rulesToSupply($,ctx,'',null,false),
  ]);
  const {visible,controls}=paged($,h,state,'rule-batches',batches.filter(batch=>inScope(ctx,state,batch)));
  const automatic=paged($,h,state,'auto-rules',catalogs.project.rules.filter(rule=>rule.auto).reverse());
  const held=automatic.visible.length?await heldRules($,ctx,await data.scan,catalogs.project.rules):{ids:[]};
  return h.Box({flexDirection:'column',gap:1,children:[
    ...(unapproved?[h.Box({key:'rule-lines',flexDirection:'column',children:[
      h.Text({children:t('pane.ruleLinesHint',{count:unapproved.lines.length})}),
      h.Button({key:'review-rule-lines',label:t('pane.ruleLinesReview'),onPress:()=>askConfirmation($,state,'rule-lines',{
        preview:{path:unapproved.path,lines:unapproved.lines.slice(0,RULE_LINES_SHOWN)},more:Math.max(0,unapproved.lines.length-RULE_LINES_SHOWN),
      })}),
    ]})]:[]),
    ...(visible.length?visible.map(batch=>h.Box({key:'rule-batch:'+batch.id,flexDirection:'column',children:[
      h.Text({children:t('pane.ruleBatchRow',{count:batch.items.length,time:localTime(batch.at)})}),
      h.Button({key:'review-rule-batch:'+batch.id,label:t('pane.ruleBatchReview'),onPress:()=>askConfirmation($,state,'rule-batch',{
        batch,scopes:Object.fromEntries(batch.items.map(item=>[item.id,batch.selected?
          batch.selected.find(rule=>rule.id===item.id)?.scope ?? 'skip':item.scope])),
      })}),
    ]})):[h.Text({dimColor:true,children:t('pane.ruleBatchesNone')})]),...controls,
    ...(settings.autoRules===true?[h.Text({dimColor:true,children:unclosed?t('pane.autoRulesUnclosed',{path:unclosed}):
      t(repoRules?'pane.autoRulesRepo':'pane.autoRulesOn')})]:[]),
    ...(automatic.visible.length?[h.Text({bold:true,children:t('pane.autoRulesTitle')}),
      ...(held.ids.length?[h.Text({children:t(held.unread?'pane.autoRulesUnread':'pane.autoRulesHeld',{count:held.ids.length})})]:[]),
      ...automatic.visible.map(rule=>h.Box({key:'auto-rule:'+rule.id,flexDirection:'column',children:[
        h.Text({children:rule.text}),
        h.Box({flexDirection:'row',flexWrap:'wrap',alignItems:'center',columnGap:1,children:[
          h.Text({dimColor:true,children:t(held.ids.includes(rule.id)?'pane.autoRuleRowHeld':'pane.autoRuleRow',{time:localTime(rule.activeAt)})}),
          h.Button({key:'remove-auto-rule:'+rule.id,label:t('pane.autoRuleRemove'),onPress:()=>runAction($,ctx,async current=>{
            if(!await removeAutoRule($,current,rule.id))throw new Error(t('settings.changed'));
            return t('pane.autoRuleRemoved');
          })}),
        ]}),
      ]})),...automatic.controls]:[]),
    h.Text({children:t('pane.ruleCatalogCounts',{project:catalogs.project.rules.length,global:catalogs.global.rules.length})}),
    ...(leftOut?[h.Text({children:t('pane.rulesLeftOut',{count:leftOut})})]:[]),
    ...(locations.memory?[h.Text({dimColor:true,children:locations.memory})]:[]),
    ...(repoRules?[h.Text({dimColor:true,children:t('pane.ruleRepoPriority')})]:[]),
    ...[...warnings,...notes].map(text=>h.Text({children:text})),
    ...(catalogs.project.rules.length?[h.Button({key:'export-arbiter',label:t('pane.ruleExport'),onPress:async()=>{
      try{askConfirmation($,state,'export-arbiter',{preview:await exportRulesPreview($,ctx)});}
      catch(error){change($,state,{message:errorText(error)});}
    }})]:[]),
  ]});
}
function reviewsView($,h,ctx,state,settings,data,inbox=false){
  const pending=review=>review.findings.some(finding=>finding.state==='open');
  // A damaged record may have replaced this answer: only the person's new one settles it.
  const held=(item,state)=>item.state===state && data.onHold(item.decisionId);
  const suggested=review=>!pending(review) && review.exemplar.state==='candidate';
  const isNote=finding=>finding.state==='noted' && !isUnseen(finding);
  const hasNotes=review=>review.findings.some(isNote),hasUnseen=review=>review.findings.some(isUnseen);
  const onlyUnseen=review=>review.findings.length>0 && review.findings.every(isUnseen);
  // While a model settles the findings, the list is a record to look at: nothing in it asks for an answer.
  const auto=autoReviews(settings),settling=settlesReviews(settings);
  const outcome=state=>t('settings.outcome.'+(state==='open' && !settling?'unchecked':state));
  const filter=inbox?'pending':auto && ['pending','suggested'].includes(state.reviewFilter)?'all':state.reviewFilter;
  const match={pending:review=>pending(review) || inbox && suggested(review),noted:hasNotes,unseen:hasUnseen,suggested,
    completed:review=>!pending(review) && !suggested(review) && !hasNotes(review) && !onlyUnseen(review),all:review=>!onlyUnseen(review)};
  const rows=[...data.reviews].reverse().filter(match[filter]);
  const noted=data.reviews.reduce((sum,review)=>sum+review.findings.filter(isNote).length,0);
  const unseen=data.reviews.filter(hasUnseen),unseenCount=unseen.reduce((sum,review)=>sum+review.findings.filter(isUnseen).length,0);
  const reviewState=filter==='noted'?'noted':'open';
  const checking=auto?data.reviews.reduce((sum,review)=>sum+review.findings.filter(finding=>finding.state==='open').length,0):0;
  const waiting=auto || filter==='unseen'?[]:data.reviews.flatMap(review=>review.findings.filter(finding=>finding.state===reviewState && !isUnseen(finding)));
  const eligible=judging(settings)?waiting.filter(finding=>canAutoReview(state,finding)):[];
  const manualCount=waiting.filter(finding=>state.autoNotes.get(finding.ref)?.decision==='unsure').length;
  const retry=eligible.length>0 && eligible.every(finding=>state.autoNotes.get(finding.ref)?.decision==='failed');
  // Those that failed and were answered since are not waiting any more.
  const stillFailed=data.reviews.flatMap(review=>review.findings).filter(finding=>['open','noted'].includes(finding.state) && state.autoNotes.get(finding.ref)?.decision==='failed').length;
  const answer=(key,label,ref,run)=>h.Button({key,label:state.busy.has(ref)?t('settings.working'):label,onPress:()=>state.busy.has(ref) || state.autoRun?undefined:run()});
  const {visible,controls}=paged($,h,state,inbox?'inbox-reviews':'reviews',rows),usage=judgeUsage(data.projectEvents,ctx.projectId);
  const visibleFindings=review=>review.findings.filter(finding=>filter==='unseen'?isUnseen(finding):auto?!isUnseen(finding) && (filter!=='noted' || finding.state==='noted'):finding.state===reviewState && !isUnseen(finding) || filter==='all' && isNote(finding));
  listedRows(h,'review-findings',visible.reduce((sum,review)=>sum+visibleFindings(review).length,0));
  const detail=state.detail?.kind==='review'?data.reviews.find(review=>review.id===state.detail.id):null;
  const drawn=detail?asDrawn(detail):null;
  if(detail)return h.Box({flexDirection:'column',gap:1,children:[
    iconButton(h,'back-reviews','←',()=>change($,state,{detail:null})),
    h.Text({bold:true,children:`${t('settings.details')} · ${detail.citizen?.kind==='main'?t('pane.agentKind.main'):detail.citizen?.name || 'agent'}`}),
    h.Text({dimColor:true,children:`${localTime(detail.at)} · ${detail.ref}`}),
    ...translationControls($,h,ctx,state,settings,[detail],'detail:'+detail.id,[
      ...detail.findings.flatMap(finding=>[finding.claim,finding.evidence]),
      ...(detail.exemplar.state!=='none'?[detail.exemplar.why]:[]),
    ]),
    ...(state.classifying.has(detail.id)?[h.Text({key:'classify-status',children:t('pane.ruleClassifying')})]:
      judging(settings) && canClassifyReview(data.projectEvents,detail)?[h.Button({key:'classify-rule-batch',label:t('pane.ruleClassify'),
        onPress:()=>runClassify($,ctx,detail.id)})]:[]),
    ...(state.classified.has(detail.id)?[h.Text({children:state.classified.get(detail.id)})]:[]),
    ...Object.entries(detail.scores).map(([dimension,score])=>h.Text({children:`${t('dimension.'+dimension)}: ${score===null?t('tbl.undetermined'):t('score.outOf5',{value:score})}`})),
    ...(detail.findings.some(finding=>['open','noted'].includes(finding.state))?[h.Text({dimColor:true,children:t('pane.findingHint')})]:[]),
    ...detail.findings.map(finding=>h.Box({flexDirection:'column',gap:1,children:[
      h.Text({children:`${t('severity.'+finding.severity)} · ${t('dimension.'+finding.dimension)} · ${auto && finding.state==='open'?outcome('open'):t('settings.decision.'+finding.state)}${held(finding,'confirmed')?' · '+t('pane.onHold'):''}`}),
      h.Text({children:shown(finding.claim)}),h.Text({dimColor:true,children:shown(finding.evidence)}),
      ...(['open','noted'].includes(finding.state)?[h.Box({flexDirection:'row',gap:1,children:[
        h.Button({key:'confirm:'+finding.ref,label:t('pane.confirmFinding'),onPress:()=>decide($,ctx,'finding',drawn,finding.ref,'confirmed')}),
        h.Button({key:'dismiss:'+finding.ref,label:t('pane.dismissFinding'),onPress:()=>decide($,ctx,'finding',drawn,finding.ref,'dismissed')}),
      ]})]:finding.state==='confirmed'?[
        ...(finding.automatic?[h.Button({key:'confirm-manual:'+finding.ref,label:t('pane.ruleConfirmFinding'),
          onPress:()=>decide($,ctx,'finding',drawn,finding.ref,'confirmed')})]:held(finding,'confirmed')?[h.Button({key:'confirm-again:'+finding.ref,
          label:t('pane.confirmAgain'),onPress:()=>decide($,ctx,'finding',drawn,finding.ref,'confirmed')})]:[]),
        h.Button({key:'withdraw:'+finding.ref,label:t('pane.ruleWithdrawFinding'),
          onPress:()=>decide($,ctx,'finding',drawn,finding.ref,'dismissed')}),
      ]:finding.state==='dismissed'?[h.Button({key:'confirm-manual:'+finding.ref,label:t('pane.confirmFinding'),
        onPress:()=>decide($,ctx,'finding',drawn,finding.ref,'confirmed')})]:[]),
    ]})),
    ...(detail.exemplar.state!=='none'?[h.Text({children:`${t('pane.exemplar')} · ${t('settings.decision.'+detail.exemplar.state)}${held(detail.exemplar,'approved')?' · '+t('pane.onHold'):''}: ${shown(detail.exemplar.why)}`})]:[]),
    ...(detail.exemplar.state==='candidate'?[h.Text({dimColor:true,children:t('pane.exemplarHint')}),h.Box({flexDirection:'row',gap:1,children:[
      h.Button({key:'approve:'+detail.ref,label:t('pane.approve'),onPress:()=>decide($,ctx,'exemplar',drawn,detail.ref,'approved')}),
      h.Button({key:'reject:'+detail.ref,label:t('pane.reject'),onPress:()=>decide($,ctx,'exemplar',drawn,detail.ref,'rejected')}),
    ]})]:detail.exemplar.state==='approved'?[...(held(detail.exemplar,'approved')?[h.Button({key:'approve-again:'+detail.ref,
      label:t('pane.approveAgain'),onPress:()=>decide($,ctx,'exemplar',drawn,detail.ref,'approved')})]:[]),h.Button({key:'withdraw-example:'+detail.ref,label:t('pane.reject'),onPress:()=>decide($,ctx,'exemplar',drawn,detail.ref,'rejected')})]:
      detail.exemplar.state==='rejected'?[h.Button({key:'use-example:'+detail.ref,label:t('pane.approve'),onPress:()=>decide($,ctx,'exemplar',drawn,detail.ref,'approved')})]:[]),
  ]});
  const translation=translationControls($,h,ctx,state,settings,visible,(inbox?'inbox:':'list:')+visible.map(review=>review.id).join(':'),visible.flatMap(review=>[
    ...visibleFindings(review).flatMap(finding=>[finding.claim,state.autoNotes.get(finding.ref)?.why]),
    ...(suggested(review)?[review.exemplar.why]:[]),
  ]));
  return h.Box({flexDirection:'column',gap:1,children:[
    ...(inbox?[]:[
      h.Text({children:t('tbl.judgeHead',{state:t(settings.judge?'cmd.on':'cmd.off'),model:settings.judgeModel ?? JUDGE_MODEL,today:usage.today,cap:DAILY_TRIALS,trials:usage.trials,input:usage.inputTokens,output:usage.outputTokens})}),
      h.Text({dimColor:true,children:t(auto?'pane.reviewsAuto':'pane.reviewsHint')}),
      ...(checking?[h.Text({key:'review-checking',dimColor:true,children:t(settling?'pane.reviewsChecking':'pane.reviewsUnchecked',{count:checking})})]:[]),
      ...(noted && !auto?[h.Text({dimColor:true,children:t('pane.autoNoted',{count:noted})})]:[]),
    ]),
    ...(state.autoRun?[h.Text({children:t('pane.autoRunning',state.autoRun)})]:eligible.length||translation.length?[h.Box({flexDirection:'row',gap:1,alignItems:'center',flexWrap:'wrap',children:[
      ...(eligible.length?[h.Button({key:'auto-review',label:t(retry?'pane.autoRetry':reviewState==='noted'?'pane.autoNotes':'pane.auto',{count:eligible.length}),onPress:()=>{void autoReview($,ctx,state,settings,reviewState);}})]:[]),
      ...translation,
    ]})]:[]),
    ...(state.autoResult?[h.Text({key:'review-auto-summary',
      children:t('pane.autoDone',state.autoResult)+(stillFailed?' '+t('pane.autoFailed',{failed:stillFailed}):'')})]:[]),
    ...(manualCount?[h.Text({key:'review-manual-count',children:t('pane.autoManual',{count:manualCount})})]:[]),
    ...(!inbox && eligible.length && !state.autoRun?[h.Text({dimColor:true,children:t('pane.autoHint',{model:settings.judgeModel ?? JUDGE_MODEL})})]:[]),
    ...(inbox?[]:[h.Select({key:'review-filter',label:t('settings.filter'),value:filter,options:(auto?['all','completed','noted','unseen']:['pending','noted','unseen','suggested','completed','all']).map(value=>({value,label:t('settings.'+value)})),onSelect:value=>{state.pages.reviews=0;change($,state,{reviewFilter:value,detail:null});}})]),
    ...(!inbox && unseen.length && ['noted','completed','all'].includes(filter)?[h.Box({key:'unseen-findings',flexDirection:'column',children:[
      h.Text({children:t('pane.unseen',{count:unseenCount,turns:unseen.length,time:localTime(unseen.at(-1).at)})}),
      h.Text({dimColor:true,children:t('pane.unseenHint')}),
      h.Button({key:'show-unseen',label:t('pane.unseenShow'),onPress:()=>{state.pages.reviews=0;change($,state,{reviewFilter:'unseen',detail:null});}}),
    ]})]:[]),
    ...(filter==='unseen' && rows.length?[h.Text({key:'unseen-answers',dimColor:true,children:t('pane.unseenAnswers')})]:[]),
    ...(visible.length?visible.map(review=>[review,asDrawn(review)]).map(([review,drawn])=>h.Box({key:'review-row:'+review.id,flexDirection:'column',gap:1,children:[
      h.Box({flexDirection:'row',alignItems:'center',gap:1,children:[
        roleIcon(h,state.surface,review.citizen?.kind==='main'?'main':review.role,24,{animate:true},t('role.'+review.role)),
        h.Box({flexDirection:'row',flexWrap:'wrap',flexShrink:1,columnGap:1,children:[
          h.Text({bold:true,children:review.citizen?.kind==='main'?t('pane.agentKind.main'):review.citizen?.name || 'agent'}),
          h.Text({dimColor:true,children:`${localTime(review.at)}${inbox?(pending(review)?' · '+t('progress.waitAge',{time:durationText(Date.now()-review.at)}):''):
            ' · '+t('role.'+review.role)+' · '+t('difficulty.'+review.difficulty)}`}),
        ]}),
      ]}),
      // A withdrawn review counts nowhere, so its score is not drawn as one.
      ...(inbox?[]:[levelRow(h,state.surface,{key:'quality',label:t('score.quality'),figure:review.quality===null?t('tbl.undetermined'):review.disputed?t('history.qualityWithdrawn'):t('score.outOf100',{value:review.quality}),
        bar:review.quality===null || review.disputed?null:{value:review.quality,max:100,color:COLORS.quality}},state.columns)]),
      // What waits is shown here with its two answers, so a decision needs no trip into the details.
      ...visibleFindings(review).map(finding=>h.Box({key:'open:'+finding.ref,flexDirection:'column',gap:1,children:[
        h.Text({children:`${auto?outcome(finding.state)+' · ':''}${t('severity.'+finding.severity)} · ${t('dimension.'+finding.dimension)}: ${shown(finding.claim)}`}),
        ...(state.autoNotes.has(finding.ref)?[h.Text({dimColor:true,children:t('pane.autoNote',{why:shown(state.autoNotes.get(finding.ref).why)
          || t(state.autoNotes.get(finding.ref).decision==='unsure'?'pane.autoUnsure':'pane.autoModelFailed')})})]:[]),
        ...(!auto && ['open','noted'].includes(finding.state)?[h.Box({flexDirection:'row',gap:1,children:[
          answer('confirm:'+finding.ref,t('pane.confirmFinding'),finding.ref,()=>decide($,ctx,'finding',drawn,finding.ref,'confirmed')),
          answer('dismiss:'+finding.ref,t('pane.dismissFinding'),finding.ref,()=>decide($,ctx,'finding',drawn,finding.ref,'dismissed')),
        ]})]:[]),
      ]})),
      ...(suggested(review) && !auto?[h.Box({flexDirection:'column',gap:1,children:[
        h.Text({children:shown(review.exemplar.why)}),
        h.Box({flexDirection:'row',gap:1,children:[
          answer('approve:'+review.ref,t('pane.approve'),review.ref,()=>decide($,ctx,'exemplar',drawn,review.ref,'approved')),
          answer('reject:'+review.ref,t('pane.reject'),review.ref,()=>decide($,ctx,'exemplar',drawn,review.ref,'rejected')),
        ]}),
      ]})]:[]),
      h.Button({key:'review:'+review.id,label:t('settings.details'),plain:true,onPress:()=>change($,state,{detail:{kind:'review',id:review.id}})}),
    ]})):[h.Text({dimColor:true,children:t('settings.noReviews')})]),...controls,
  ]});
}
// The sessions of this project and, for the one chosen, the thread of its main
// agent with a branch for every agent it sent; a run opens to what it did.
async function historyView($,h,ctx,state,settings,data){
  const events=data.events;
  const sessions=data.historySessions ??= recentSessions(events,ctx.projectId,20);
  const chosen=sessions.some(session=>session.sessionId===state.historySession)?state.historySession:
    sessions.some(session=>session.sessionId===ctx.sessionId)?ctx.sessionId:sessions[0]?.sessionId;
  if(!chosen)return h.Text({dimColor:true,children:t('history.empty')});
  const runningAgents=chosen===ctx.sessionId?activeAgentIds(ctx):new Set(), live=JSON.stringify([...runningAgents].sort());
  if(data.historyTimeline?.sessionId!==chosen || data.historyLive!==live){
    let currentModel=null;
    if(chosen===ctx.sessionId)try{currentModel=await $.session.model();}catch{ /* The recorded models remain. */ }
    data.historyTimeline=sessionTimeline(events,ctx.projectId,chosen,{discipline:data.discipline,reviews:data.reviews,currentModel,runningAgents});
    data.historyLive=live;
    data.historyTree=agentTreeRows(data.historyTimeline.agents,data.historyTimeline.periods);
    data.historyChecklist=settings.checklist?checklistOf(events,chosen):null;
  }else if(settings.checklist && !data.historyChecklist)data.historyChecklist=checklistOf(events,chosen);
  const timeline=data.historyTimeline, tree=data.historyTree, checklist=settings.checklist?data.historyChecklist:null;
  const session=sessions.find(item=>item.sessionId===chosen);
  const ids=sessions.map(session=>session.sessionId).sort().join(',');
  const cached=state.historyTitles;
  if(cached?.ids!==ids || Date.now()-cached.at>=TITLE_CACHE_MS){
    state.historyTitles={ids,at:Date.now(),titles:readSessionTitles($,ctx,sessions)};
  }
  const titles=await state.historyTitles.titles;
  const title=item=>titles.get(item.sessionId) || t('history.sessionStart',{time:localTime(item.startedAt)});
  const picker=[];
  if(state.scope==='project'){
    picker.push(h.Select({key:'history-session',label:t('history.session'),value:chosen,options:sessions.map(session=>({
      value:session.sessionId,
      label:[title(session),...(session.sessionId===ctx.sessionId?[t('history.thisSession')]:[])].join(' · '),
    })),onSelect:value=>{
      state.pages.history=0;state.pages['history-checks']=0;state.pages['history-checklist']=0;
      change($,state,{historySession:value,detail:null});
    }}));
  }else picker.push(h.Text({bold:true,children:title(session)}));
  picker.push(h.Text({dimColor:true,children:session.pruned?t('history.sessionFigureRetained',{agents:session.agents,calls:retainedCalls(session.calls)}):
    t('history.sessionFigure',{agents:session.agents,calls:session.calls})}));
  const agent=state.detail?.kind==='run'?timeline?.agents.find(run=>run.agentId===state.detail.id):null;
  const parent=agent?timeline.agents.find(run=>run.agentId===agent.parentAgentId):null;
  if(agent)return h.Box({flexDirection:'column',gap:1,children:[
    iconButton(h,'back-history','←',()=>change($,state,{detail:null})),
    timelineRow(h,state.surface,agent,{size:32,columns:state.columns,effects:settings.effects!==false}),
    h.Text({dimColor:true,children:`${localTime(agent.startedAt)}${agent.endedAt?' → '+localTime(agent.endedAt).slice(11):''} · ${agent.agentId}`}),
    h.Text({dimColor:true,children:parent?t('history.parent',{name:`${parent.task || parent.name} · ${parent.agentId}`}):
      agent.parentAgentId===null?t('history.parent',{name:t('pane.agentKind.main')}):t('history.parentUnavailable')}),
    agent.tools.length?toolUseRows(h,agent.tools):h.Text({children:t(agent.toolDetailsMayBePruned?'history.toolsArchived':'history.noTools')}),
    ...(agent.files?[h.Text({dimColor:true,children:t('history.files',{count:agent.files})})]:[]),
    ...(agent.violations.length?agent.violations.map(record=>h.Text({key:'v:'+record.id,children:`${t('sanction.'+record.sanction)} · ${ruleNames(record.ruleIds,settings.rules)} · ${t('status.'+record.status)}`})):[h.Text({dimColor:true,children:t('history.clean')})]),
    ...agent.findings.map(finding=>h.Text({key:'f:'+finding.ref,children:`${t('severity.'+finding.severity)} · ${t('settings.decision.'+finding.state)}: ${shown(finding.claim)}`})),
    ...(agent.reviewId?[h.Button({key:'run-review',label:t('history.openReview'),onPress:()=>change($,state,{agentSection:'reviews',reviewFilter:'all',detail:{kind:'review',id:agent.reviewId}})})]:[]),
  ]});
  let contextPercent=null;
  if(chosen===ctx.sessionId){
    data.historyUsage ??= (async()=>{try{return (await $.session.usage()).context?.percent;}catch{return null;}})();
    contextPercent=await data.historyUsage;
  }
  const checkView=state.historyView==='checks', checklistOpen=state.historyView==='checklist' && Boolean(checklist);
  const section=h.Box({key:'history-sections',flexDirection:'row',gap:1,flexWrap:'wrap',children:[
    h.Button({key:'history-agents',label:t('history.agentTree'),...(checkView || checklistOpen?{}:{variant:'primary'}),onPress:()=>change($,state,{historyView:'agents'})}),
    h.Button({key:'history-checks',label:t('history.checkResults',{count:timeline.checks.length}),...(checkView?{variant:'primary'}:{}),onPress:()=>change($,state,{historyView:'checks'})}),
    // Many sessions keep no list: a page that is always empty is no use.
    ...(checklist && (checklist.tasks.length || checklistOpen)?[h.Button({key:'session-checklist-toggle',label:t('progress.checklist'),...(checklistOpen?{variant:'primary'}:{}),
      onPress:()=>change($,state,{historyView:checklistOpen?'agents':'checklist'})})]:[]),
  ]});
  const header=[...picker,section];
  if(checklistOpen){
    const {visible,controls}=paged($,h,state,'history-checklist',checklist.tasks,8);
    return h.Box({key:'history-checklist-panel',flexDirection:'column',gap:1,children:[...header,
      checklistView(h,checklist,{tasks:visible,controls,surface:state.surface,effects:settings.effects!==false,clear:chosen===ctx.sessionId?()=>runAction($,ctx,async()=>{
        if(await $.session.id()!==ctx.sessionId)throw new Error(t('panel.threadChanged'));
        await saveChecklist($,ctx,crypto.randomUUID(),{type:'clear',source:'report'});
        await refreshStatus($,ctx);
        return t('progress.cleared');
      }):null}),
    ]});
  }
  header.push(...sessionProgressDetails(h,timeline,contextPercent));
  if(checkView){
    const {visible,controls}=paged($,h,state,'history-checks',timeline.checks,5);
    return h.Box({key:'session-check-results',flexDirection:'column',gap:1,children:[...header,...controls,
      ...(visible.length?historyCheckRows(h,visible,timeline.agents,state.surface):[h.Text({dimColor:true,children:t(timeline.pruned?'history.checksNotKept':'history.noChecks')})]),
    ]});
  }
  const {visible,controls}=paged($,h,state,'history',tree,8);
  const rows=[...(visible[0]?.ancestors ?? []),...visible];
  // One tree for each stretch of the main agent on one model; a page repeats the root it continues.
  const mainRow=(period,hasChildren)=>timelineRow(h,state.surface,{main:true,pruned:timeline.pruned,...timeline.periods[period]},
    {key:'run:main'+(period?':'+period:''),hasChildren,columns:state.columns});
  const trees=timeline.periods.length>1 || rows[0]?.group==='main'?[]:[[mainRow(0,false)]];
  rows.forEach((row,index)=>{
    const before=rows[index-1];
    if(before?.group!==row.group || before.period!==row.period)
      trees.push([row.group==='missing'?timelineRow(h,state.surface,{missingParent:true},{hasChildren:true}):mainRow(row.period,Boolean(row.agent))]);
    if(row.agent)trees.at(-1).push(timelineRow(h,state.surface,row.agent,{tree:row,hasChildren:rows[index+1]?.ancestors.includes(row),columns:state.columns,effects:settings.effects!==false,
      onPress:()=>change($,state,{detail:{kind:'run',id:row.agent.agentId}})}));
  });
  return h.Box({key:'session-agent-tree',flexDirection:'column',gap:1,children:[...header,...controls,
    h.Box({key:'history-tree-rows',flexDirection:'column',gap:1,children:trees.map((children,index)=>h.Box({key:'history-tree:'+index,flexDirection:'column',children}))}),
    ...(!timeline.agents.length?[h.Text({dimColor:true,children:t('history.none')})]:[]),
  ]});
}
async function citizensView($,h,ctx,state,settings){
  const section=state.agentSection;
  let body;
  try{
    const data=await dataset($,ctx,state);
    body=section==='lessons'?await lessonsView($,h,ctx,state,settings,data):section==='reviews'?reviewsView($,h,ctx,state,settings,data):
      section==='history'?await historyView($,h,ctx,state,settings,data):section==='ruleBatches'?await ruleBatchesView($,h,ctx,state,data,settings):await scoresView($,h,ctx,state,settings,data);
  }catch(error){body=h.Text({children:errorText(error)});drawnLists.delete(h);}
  const tabs=sectionTabs(h,state.surface,{key:'agent-sections',prefix:'agent-section-',parent:t('pane.tab.citizens'),selected:section,
    sections:AGENT_SECTIONS.map(value=>[value,t('settings.section.'+value)]),
    onSelect:value=>change($,state,{agentSection:value,detail:null,message:''})});
  return h.Box({flexDirection:'column',gap:1,children:[tabs,h.Box({key:'agent-view-'+section,flexDirection:'column',children:[body]})]});
}
async function settingsView($,h,ctx,state,settings,failures){
  const section=state.settingsSection;
  const group=(label,children)=>h.Box({flexDirection:'column',gap:1,children:[h.Text({bold:true,children:label}),...children]});
  const maintenance=type=>h.Button({key:type==='reset'?'reset-rules':type,label:t('settings.action.'+type)+'…',onPress:()=>{if(!state.pending)askConfirmation($,state,type);}});
  // What is on stands out, so a list of switches reads at a glance.
  const toggle=(key,label,value,onPress,{locked=false,hint=''}={})=>{
    const row=h.Box({flexDirection:'row',alignItems:'center',justifyContent:'space-between',gap:1,children:[
      h.Text({children:label+(locked?' · '+t('settings.locked'):'')}),
      h.Button({key,label:t(value?'pane.toggle.on':'pane.toggle.off'),...(value?{variant:'primary'}:{}),onPress}),
    ]});
    return hint?h.Box({flexDirection:'column',children:[row,h.Text({dimColor:true,children:hint})]}):row;
  };
  const display=(key,prop,{value=settings[prop]===true,label='progress.setting.'+key,hint}={})=>toggle('progress-'+key,t(label),value,
    ()=>runAction($,ctx,async()=>{await setDisplay($,ctx,prop,!value);await refreshStatus($,ctx);return t('settings.savedGlobal');}),{hint});
  let body;
  if(section==='project')body=[
    group(t('settings.behavior'),[
      h.Select({key:'court-mode',label:t('pane.mode'),value:emergencyStopped()?'off':settings.mode,options:['enforce','observe','off'].map(value=>({value,label:t('pane.modeLabel.'+value)})),onSelect:value=>runAction($,ctx,async()=>{await changeProjectMode($,ctx,value);})}),
      ...(settings.hardened?[h.Text({children:t('settings.hardened')})]:[]),
      toggle('toggle-judge',t('pane.judge'),settings.judge,()=>mutate($,ctx,latest=>({...latest,judge:!settings.judge}))),
      ...(settings.judge?[
        h.Select({key:'judge-model',label:t('settings.judgeModel'),value:settings.judgeModel ?? 'haiku',options:JUDGE_MODELS.map(value=>({value,label:t('settings.judgeModel.'+value)})),onSelect:value=>mutate($,ctx,latest=>({...latest,judgeModel:value}))}),
        toggle('toggle-auto-reviews',t('settings.autoReviews'),autoReviews(settings),()=>runAction($,ctx,async()=>{
          const saved=await updateProjectSettings($,ctx,latest=>({...latest,autoReviews:!autoReviews(settings)}));
          if(autoReviews(saved))void settleReviews($,ctx).then(()=>refreshStatus($,ctx));
          await refreshStatus($,ctx);
        }),{hint:t('settings.autoReviewsHint')}),
      ]:[]),
      toggle('toggle-auto-rules',t('settings.autoRules'),settings.autoRules===true,()=>runAction($,ctx,async()=>{
        const saved=await updateProjectSettings($,ctx,latest=>({...latest,autoRules:settings.autoRules!==true}));
        if(!saved.autoRules)return;
        const count=await saveReadyRules($,ctx);
        if(count)return t('pane.ruleBatchSaved',{count});
      }),{hint:t('settings.autoRulesHint')}),
      toggle('toggle-lessons',t('pane.lessons'),settings.lessons,()=>mutate($,ctx,latest=>({...latest,lessons:!settings.lessons}))),
      ...(settings.lessons?[toggle('toggle-experiment',t('settings.experiment'),settings.lessonExperiment,
        ()=>mutate($,ctx,latest=>({...latest,lessonExperiment:!settings.lessonExperiment})),{hint:t('settings.experimentHint')})]:[]),
      toggle('progress-checklist',t('progress.setting.checklist'),settings.checklist===true,()=>runAction($,ctx,async()=>{
        const saved=await updateProjectSettings($,ctx,latest=>({...latest,checklist:settings.checklist!==true}));
        if(saved.checklist)try{await registerChecklistTool($);}catch{ /* The next session can register it. */ }
        await refreshStatus($,ctx);
      })),
    ]),
    maintenance('reset'),
  ];
  else if(section==='global'){
    const configs=await globalConfig($).catch(()=>[]);
    const enabled=configs.find(row=>row.key==='agent-arbiter.enabled'),language=configs.find(row=>row.key==='agent-arbiter.language');
    const sounds=configs.find(row=>row.key==='agent-arbiter.sounds');
    body=[
      group(t('settings.globalOptions'),[
        ...(enabled?[toggle('global-enabled',t('settings.enabled'),enabled.value,()=>runAction($,ctx,async()=>{
          await changeGlobalConfig($,enabled.key,!enabled.value);await refreshStatus($,ctx);return t('settings.savedGlobal');
        }),{locked:enabled.isLocked})]:[]),
        ...(language?[h.Select({key:'global-language',label:t('pane.language')+(language.isLocked?' · '+t('settings.locked'):''),value:language.value,options:['auto','en','vi'].map(value=>({value,label:value==='auto'?t('settings.automatic'):value==='vi'?'Tiếng Việt':'English'})),onSelect:value=>runAction($,ctx,async()=>{
          await changeGlobalConfig($,language.key,value);
          try{await registerCommand($);}catch{ /* The next session registers it. */ }
          return t('settings.savedGlobal');
        })})]:[]),
        ...(!enabled || !language?[h.Text({dimColor:true,children:t('settings.configUnavailable')})]:[]),
        ...(currentLanguage()==='vi'?[display('translate','autoTranslate',{label:'settings.autoTranslate'})]:[]),
      ]),
      group(t('progress.settings'),[
        display('effects','effects',{value:settings.effects!==false}),
        display('speed','outputSpeed',{hint:t('settings.speedHint')}),
        display('autoclose','autoCloseChecklist'),
      ]),
      group(t('settings.sounds'),[
        ...(sounds?[toggle('global-sounds',t('progress.setting.sounds'),sounds.value,
          ()=>runAction($,ctx,async()=>{await changeGlobalConfig($,sounds.key,!sounds.value);return t('settings.savedGlobal');}),{locked:sounds.isLocked})]:[]),
        // Without Arbiter's sounds this one could never be heard.
        ...((sounds?.value ?? soundsEnabled())?[display('chimes','progressSounds')]:[]),
      ]),
    ];
  }else{
    const version=await loadedVersion($);
    body=[
      group(t('progress.updates'),[
        ...(version?[h.Text({key:'progress-version',children:t('progress.version',{version})})]:[]),
        ...(state.updateBusy?[h.Text({key:'progress-update-status',children:t(state.updateBusy==='install'?'progress.installing':'progress.checking')})]:[h.Box({flexDirection:'row',gap:1,flexWrap:'wrap',children:[
          h.Button({key:'progress-check-now',label:t('progress.checkNow'),
            onPress:()=>runUpdate($,ctx,false)}),
          h.Button({key:'progress-update',label:t('progress.updateAction'),onPress:()=>runUpdate($,ctx,true)}),
        ]})]),
        ...(state.updateMessage?[h.Text({children:state.updateMessage})]:[]),
        h.Text({dimColor:true,children:t('settings.updateHint')}),
      ]),
      h.Box({flexDirection:'column',gap:1,children:[
        h.Button({key:'show-maintenance',label:(state.maintenance?'▾ ':'▸ ')+t('settings.data'),plain:true,
          onPress:()=>{if(!state.pending)change($,state,{maintenance:!state.maintenance});}}),
        ...(state.maintenance?[
          group(t('settings.dataProject'),[
            h.Button({key:'check-ledger',label:t('settings.checkLedger'),onPress:()=>runAction($,ctx,async()=>{
              await sharedProjectScan($,ctx,true);state.diagnostics=await diagnostics($,ctx,failures());return t('settings.refreshed');
            })}),
            ...(state.diagnostics?[h.Text({dimColor:true,children:t('settings.ledgerHealth',state.diagnostics)})]:[]),
            ...['quarantine','cleanup','purge-project'].map(maintenance),
          ]),
          group(t('settings.dataAll'),[maintenance('purge-all')]),
        ]:[]),
      ]}),
    ];
  }
  const menu=sectionTabs(h,state.surface,{key:'settings-sections',prefix:'settings-',parent:t('pane.tab.settings'),selected:section,
    sections:['project','global','system'].map(value=>[value,t('settings.'+value)]),
    onSelect:value=>{if(!state.pending)change($,state,{settingsSection:value,message:''});}});
  return h.Box({flexDirection:'column',gap:2,children:[menu,...body]});
}

async function refreshPane($,ctx,state){
  await runAction($,ctx,async()=>{
    state.globalScores=null;state.historyTitles=null;
    await sharedProjectScan($,ctx,true);
    await refreshStatus($,ctx);
    return t('settings.refreshed');
  });
}
// Deep links from the inbox and the progress band.
function focusOn(state,focus){
  // The band counts the whole project, so what it opens shows the whole project.
  // So does a run that began before /clear.
  if(['project-inbox','project-jail','progress'].includes(focus?.kind) || focus?.earlier)state.scope='project';
  if(focus==='jail' || focus?.kind==='project-jail')Object.assign(state,{tab:'violations',violationFilter:'active',pages:{...state.pages,violations:0}});
  if(focus?.kind==='settings')state.settingsSection=focus.section;
  if(focus?.kind==='progress')Object.assign(state,{tab:'progress',progressKind:focus.key,pages:{...state.pages,progress:0}});
  // A run pressed in the band: its session's timeline, at that run.
  if(focus?.kind==='run' || focus?.kind==='checklist')Object.assign(state,{tab:'citizens',agentSection:'history',historySession:focus.sessionId,
    detail:focus.agentId?{kind:'run',id:focus.agentId}:null,historyView:focus.kind==='checklist'?'checklist':'agents'});
}
async function inboxView($,h,ctx,state,settings){
  const data=await dataset($,ctx,state);
  // With automatic settling on, the judge's findings and the rules drawn from them are not work for the person.
  const auto=autoReviews(settings);
  const ruleBatches=!auto && data.projectEvents.some(event=>event.kind==='rule.batch')?
    (await pendingRuleBatches($,ctx,data.projectEvents).catch(()=>[])).filter(batch=>inScope(ctx,state,batch)).length:0;
  const ruleLines=(await pendingRuleLines($,ctx).catch(()=>null))?.lines.length ?? 0;
  const active=docket(data.discipline,Number.MAX_SAFE_INTEGER).filter(record=>record.status==='active'),detained=active.filter(record=>record.sanction==='detain');
  const needsReview=!auto && data.reviews.some(review=>review.exemplar.state==='candidate' || review.findings.some(finding=>finding.state==='open'));
  const noted=auto?0:data.reviews.reduce((count,review)=>count+review.findings.filter(finding=>finding.state==='noted' && !isUnseen(finding)).length,0);
  const waits=pendingWaits(ctx);
  listedRows(h,'waits',waits.length);
  listedRows(h,'detained',Math.min(detained.length,3));
  const section=(role,label,options={})=>h.Box({flexDirection:'row',alignItems:'center',gap:1,children:[
    roleIcon(h,state.surface,role,18,options,label),h.Text({bold:true,children:label}),
  ]});
  return h.Box({key:'panel-inbox',flexDirection:'column',gap:1,children:[
    ...(waits.length || detained.length || needsReview?[h.Text({bold:true,children:t('progress.waiting')})]:[]),
    ...waits.map(wait=>h.Text({key:'wait:'+wait.key,color:COLORS.review,
      children:`${wait.kind==='approval'?STATUS_GLYPHS.approval:STATUS_GLYPHS.waiting} ${t('progress.wait.'+wait.kind,{time:durationText(Date.now()-wait.startedAt)})}`})),
    ...(detained.length?[h.Text({bold:true,color:COLORS.jail,children:`${STATUS_GLYPHS.detained} ${t('overview.detained')}`}),
      ...detained.slice(0,3).map(record=>h.Box({key:'inbox-detention:'+record.id,flexDirection:'row',gap:1,alignItems:'center',children:[
        h.Box({flexGrow:1,flexShrink:1,minWidth:0,children:[h.Text({
          children:record.who+' · '+t('progress.waitAge',{time:durationText(Date.now()-record.at)})})]}),
        h.Button({key:'inbox-release:'+record.id,label:t('settings.details'),plain:true,onPress:()=>{
          focusOn(state,'jail');change($,state,{detail:{kind:'violation',id:record.id}});
        }}),
      ]})),
      h.Button({key:'overview-jail',label:t('panel.viewActive',{count:active.length}),plain:true,onPress:()=>{
        focusOn(state,'jail');change($,state,{detail:null});
      }}),
    ]:[]),
    ...(needsReview || state.autoRun || state.autoResult?[section('review',t('panel.reviews')),reviewsView($,h,ctx,state,settings,data,true)]:[]),
    ...(noted?[h.Button({key:'overview-noted',label:t('pane.openNotes',{count:noted}),onPress:()=>{
      state.pages.reviews=0;change($,state,{tab:'citizens',agentSection:'reviews',reviewFilter:'noted',detail:null});
    }})]:[]),
    ...(ruleBatches?[h.Button({key:'overview-rule-batches',label:t('pane.ruleBatchesWaiting',{count:ruleBatches}),
      onPress:()=>change($,state,{tab:'citizens',agentSection:'ruleBatches',detail:null})})]:[]),
    ...(ruleLines?[h.Button({key:'overview-rule-lines',label:t('pane.ruleLinesWaiting',{count:ruleLines}),
      onPress:()=>change($,state,{tab:'citizens',agentSection:'ruleBatches',detail:null})})]:[]),
    ...(!waits.length && !detained.length && !needsReview && !ruleBatches && !ruleLines && !state.autoRun && !state.autoResult?[h.Text({dimColor:true,children:t('overview.calm')})]:[]),
  ]});
}

// Pinning is a project preference, but placement and dismissal belong to a
// particular session. A later thread in this project starts at its inbox.
export async function maybeOpenPinnedPane($,ctx,recheck=false){
  const state=stateFor(ctx);
  if(!masterIsEnabled() || state.opened || state.dismissed || state.pinOpening || state.pinChecked && !recheck)return;
  state.pinOpening=true;
  try{
    const settings=await loadProjectSettings($,ctx);
    state.pinChecked=true;
    if(settings.panelPinned && !state.opened && !state.dismissed){
      await $.ui.open({id:PANE,title:'Agent Arbiter'});
      if(!state.dismissed)state.opened=true;
    }
  }catch{state.pinChecked=false;}
  finally{state.pinOpening=false;}
}
export const paneAwaitingSurface=opened=>opened?.isPlaced===false && typeof opened.reason==='string' && opened.reason.startsWith('no-surface');
// takesKeys: false where the person may be typing on, as words meant for the message box would
// go to the panel.
export async function openRulesPane($,ctx,tab='rules',focus=null,takesKeys=true){
  const state=stateFor(ctx);state.tab=tab;state.data=null;state.globalScores=null;state.diagnostics=null;state.confirm=null;state.detail=null;state.editor=null;
  focusOn(state,focus);
  state.opened=false;state.dismissed=false;
  void refreshStatus($,ctx);
  const opened=await $.ui.open({id:PANE,title:'Agent Arbiter',...(takesKeys && {focus:true}),rows:PANE_ROWS});
  if(!state.dismissed)state.opened=opened.isPlaced===true || paneAwaitingSurface(opened);
  return opened;
}
// Opens the panel for a command taken out of the message box. Where it cannot open, the command goes
// back in the box, unless something else is there by now: sent, it answers in words.
async function openForCommand($){
  try{
    const opened=await openRulesPane($,await observationContext($),'inbox',null,false);
    if(opened?.isPlaced || paneAwaitingSurface(opened))return;
  }catch{ /* Given back below. */ }
  try{if(!(await $.prompt.read()).text)await $.prompt.fill({text:COMMAND});}catch{ /* It can be typed again. */ }
}
function takeCommand($,typing,ms){typing.lookout=null;typing.taken={at:Date.now(),until:Date.now()+ms,restored:false};void openForCommand($);}
async function onDesktop($){try{return (await $.session.surfaces()).includes('desktop');}catch{return false;}}
// Tab puts a command from the list in the message box without an edit any plugin hears. So while the
// start of the command stands there, the box is read until it holds the whole.
async function lookOut($,typing){
  const mine=typing.lookout={},until=Date.now()+LOOKOUT_MS;
  let seen=false;
  try{
    if(!await onDesktop($))return;
    while(typing.lookout===mine && Date.now()<until){
      await $.clock.sleep(LOOK_MS);
      const {text}=await $.prompt.read();
      if(typing.lookout!==mine || !text)return;
      if(text.trim()!==COMMAND)continue;
      // Emptying the box takes along a letter typed at that very moment, so whoever types straight
      // on is waited for once more.
      if(!seen){seen=true;continue;}
      typing.lookout=null;
      if((await $.prompt.fill({text:''})).isFilled)takeCommand($,typing,PICKED_MS);
      else void openForCommand($);
    }
  }catch{ /* Sent, the command still opens the panel. */ }
}
export function registerRulesPane(on,failures=()=>0){
  // The desktop app keeps a command that was sent until the turn ends, also one registered as
  // immediate. So the command opens the panel as soon as it stands alone in the message box, which
  // is emptied: nothing is sent. Words typed on, as in `/arbiter off`, bring it back.
  //
  // The app reports its text without the spaces at either end. The space after the command is heard
  // as a key in the emptied box, or not at all when it was there before: then what follows soon
  // counts as typed on. An answer that comes after the next letter is dropped, so each is asked again.
  const typing={taken:null,lookout:null};
  on('prompt.edit',async($,e,next)=>{
    typing.lookout=null;
    const box=await next(e),text=box.text.trim();
    const now=Date.now();
    // Brought back once, the command stands in the box: an empty one before this edit was sent.
    if(typing.taken?.restored && !e.text)typing.taken=null;
    if(typing.taken?.restored && box.text.startsWith(COMMAND+' ')){
      const words=box.text.slice(COMMAND.length+1);
      if(isCommandContinuation(words))return box;
      typing.taken=null;
      return {...box,text:words,cursor:Math.max(0,box.cursor-COMMAND.length-1)};
    }
    if(typing.taken && !text && !e.text){
      if(e.key?.key==='space' && now-typing.taken.at<=SPACED_MS)typing.taken.until=now+SPACED_MS;
      return box;
    }
    if(typing.taken && /^[a-z]/.test(box.text) && now<=typing.taken.until && isCommandContinuation(box.text)){
      typing.taken.restored=true;
      return {...box,text:`${COMMAND} ${box.text}`,cursor:COMMAND.length+1+box.cursor};
    }
    typing.taken=null;
    if(text && text!==COMMAND && COMMAND.startsWith(text))void lookOut($,typing);
    if(!e.inputText || text!==COMMAND || box.text!==box.text.trimStart() || e.text.trim()===COMMAND || !await onDesktop($))return box;
    takeCommand($,typing,e.inputText.length>1?PICKED_MS:TYPED_MS);
    return {text:'',cursor:0};
  });
  on('session.attach',{surface:'desktop'},async($,e,next)=>{
    const result=await next(e);
    // A Desktop client can attach after startup, including when reopening a session.
    try{await registerCommand($);}catch{ /* An unavailable registry must not stop the attach. */ }
    // Opening may wait for a render from the client, which needs the attach reply.
    try{
      const ctx=await observationContext($);
      loadBandSnapshot($,ctx);
      void maybeOpenPinnedPane($,ctx,true);
    }catch{ /* Retry at the prompt. */ }
    return result;
  });
  on('ui.close',{id:PANE},async($,e,next)=>{
    if(e.origin.kind==='person'){
      try{const state=stateFor(await observationContext($));state.dismissed=true;state.opened=false;}catch{ /* Close even without a project. */ }
    }
    return next(e);
  });
  on('ui.render',{component:'Pane',requestId:PANE},async($,e)=>{
    const elements=$.ui.resolve(e),h=e.surface==='terminal'?terminalTable(elements):Object.create(elements);let ctx;
    try{ctx=await observationContext($);}
    catch(error){return h.Box({flexDirection:'column',children:[h.Text({children:t('pane.unavailable')}),h.Text({children:shownError(error)}),h.Button({key:'refresh-rules',label:t('pane.retry'),onPress:()=>redraw($)})]});}
    const state=stateFor(ctx);
    // With damaged settings the gate goes on, so what it recorded stays in reach. Tabs that edit
    // the settings wait for the repair, and nothing that asks a model is offered.
    const problem=ctx.preferencesError,settings=problem?{...ctx.preferences,judge:false}:ctx.preferences;
    const closed=()=>Boolean(problem) && ['citizens','rules','settings'].includes(state.tab);
    let body;
    state.surface=e.surface;state.columns=Number.isFinite(e.props?.bodyColumns)?e.props.bodyColumns:60;
    // Navigation can change while a ledger or metadata request is in flight.
    // Return the controls and body for the latest view in the same tree.
    let revision;
    const draw=state.draws=(state.draws ?? 0)+1;
    do{
      revision=state.viewRevision;drawnLists.set(h,new Map());
      try{
        if(state.confirm)body=confirmationView($,h,ctx,state);
        else if(state.tab==='progress')body=progressView($,h,ctx,state);
        else if(closed()){body=h.Text({dimColor:true,children:t('pane.closedTab')});drawnLists.delete(h);}
        else body=state.tab==='inbox'?await inboxView($,h,ctx,state,settings):state.tab==='rules'?await rulesView($,h,ctx,state,settings):state.tab==='violations'?await violationsView($,h,ctx,state,settings):state.tab==='citizens'?await citizensView($,h,ctx,state,settings):await settingsView($,h,ctx,state,settings,failures);
      }catch(error){body=h.Text({children:errorText(error)});drawnLists.delete(h);}
    }while(revision!==state.viewRevision);
    if(problem && !state.confirm)body=h.Box({flexDirection:'column',gap:1,children:[h.Text({children:t('pane.unavailable')}),h.Text({children:shownError(problem)}),
      h.Button({key:'reset-rules',label:t('pane.reset'),onPress:()=>askConfirmation($,state,'reset')}),body]});
    const showScope=!closed() && !['rules','settings'].includes(state.tab) && !(state.tab==='citizens' && state.agentSection==='lessons');
    const Svg=e.surface==='desktop'?svgOf(h,e.surface):null;
    // A terminal pane is a few rows high: its header takes no empty rows, and its menu one row.
    // Where the menu has room each tab shows the digit that opens it while the pane has the keyboard.
    const terminal=e.surface==='terminal',digits=terminal && state.columns>=68;
    // The right-click menu brings a closed band back only on Desktop.
    const bandHidden=Boolean(bandSnapshot(ctx)?.hidden);
    const header=[
      h.Box({flexDirection:'row',flexWrap:'wrap',gap:1,justifyContent:'space-between',children:[
        h.Text({bold:true,children:ctx.projectRoot.split('/').filter(Boolean).at(-1) || '/'}),
        h.Box({key:'panel-status',flexDirection:'row',alignItems:'center',gap:1,children:[
          h.Text({dimColor:true,children:!masterIsEnabled()?t('settings.disabledGlobally'):emergencyStopped()?t('panel.modeStatus',{mode:t('pane.modeLabel.off')}):
            problem?t('pane.unavailable'):t('panel.modeStatus',{mode:t('pane.modeLabel.'+settings.mode)})}),
          iconButton(h,'refresh-rules','↻',()=>refreshPane($,ctx,state)),
        ]}),
      ]}),
      ...(!state.confirm && !state.editor && (showScope || bandHidden || !problem && e.surface==='desktop')?[h.Box({flexDirection:'row',alignItems:'center',flexWrap:'wrap',gap:1,children:[
        ...(showScope?[h.Select({key:'panel-scope',label:t('panel.scopeLabel'),value:state.scope,options:['thread','project'].map(value=>({value,label:t('panel.scope.'+value)})),
          onSelect:value=>{if(!state.pending && !state.autoRun)change($,state,{scope:value,data:null,pages:{},scoreScope:'project',historySession:null,detail:null,message:'',autoResult:null,translationMessage:null});}})]:[]),
        ...(!problem && e.surface==='desktop'?[h.Button({key:'pin-project',label:t(settings.panelPinned?'panel.unpin':'panel.pin'),plain:true,
          onPress:()=>mutate($,ctx,latest=>({...latest,panelPinned:!settings.panelPinned}))})]:[]),
        ...(bandHidden?[h.Button({key:'show-band',label:t('band.restore'),plain:true,onPress:()=>showBand($,ctx)})]:[]),
      ]})]:[]),
      h.Box({key:'pane-menu',flexDirection:'row',alignItems:'center',...(terminal?{columnGap:2}:{gap:1}),flexWrap:'wrap',children:Object.entries(MENU_ICONS).map(([tab,[glyph,shape]],index)=>{
        const label=t('pane.tab.'+tab),selected=state.tab===tab;
        return h.Button({key:'tab-'+tab,label:Svg || terminal?label:glyph+' '+label,...(selected?{variant:'primary'}:terminal?{plain:true}:{}),...(digits?{hotkey:String(index+1)}:{}),
          ...(Svg?{children:[h.Box({flexDirection:'row',alignItems:'center',gap:'xs',children:[
            navigationIcon(Svg,shape,selected),h.Text({children:label}),
          ]})]}:{}),
          onPress:()=>{if(!state.pending)change($,state,{tab,editor:null,confirm:null,detail:null,message:''});}});
      })}),
      ...(digits?[h.Text({key:'pane-focus-hint',dimColor:true,children:t('pane.focusHint')})]:[]),
    ];
    const minHeight=heldRows(state,e.surface,e.props?.scroll,draw,drawnLists.get(h));
    return elements.Box({flexDirection:'column',gap:1,...(minHeight && {minHeight}),children:[
      ...(terminal?[h.Box({key:'pane-header',flexDirection:'column',children:header})]:header),
      body,
      ...(state.pending || state.message?[h.Text({children:state.pending?t('settings.working'):state.message})]:[]),
    ]});
  });
}
