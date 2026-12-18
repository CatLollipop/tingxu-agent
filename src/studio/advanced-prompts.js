"use strict";
const {randomUUID}=require("node:crypto");
const {closeSync,fsyncSync,linkSync,mkdirSync,openSync,readdirSync,readFileSync,unlinkSync,writeFileSync}=require("node:fs");
const {join}=require("node:path");

const ruleLimit=3000;
const trialLifetime=30*60*1000;
const defaultVersion=Object.freeze({id:"default",version:"default",rules:Object.freeze({})});

function failure(statusCode,message) {
  return Object.assign(new Error(message),{statusCode});
}

// 每个岗位以不可变的版本事件记录变更。先写私有临时文件，再用唯一代数发布，
// 不覆盖既有记录。多个本机进程同时保存时，只有一个能提交同一代变更。
function createAdvancedPrompts({directory,roleIds,moduleIds}) {
  const roles=new Set(roleIds),modules=new Set(moduleIds);
  if (!directory || !roles.size || !modules.size || [...roles,...modules].some(id=>
    typeof id!=="string" || !/^[a-z][a-z0-9-]{0,47}$/.test(id))) throw new Error("高级提示词配置无效。");
  const trials=new Map();
  const caches=new Map();

  function roleDirectory(roleId) {
    if (!roles.has(roleId)) throw failure(404,"没有找到这个岗位。");
    return join(directory,roleId);
  }

  function canonicalRules(input) {
    if (!input || typeof input!=="object" || Array.isArray(input) || Object.keys(input).some(key=>!modules.has(key)))
      throw failure(400,"只能编辑已开放的模块。");
    const result={};
    for (const key of modules) {
      if (!Object.hasOwn(input,key)) continue;
      const text=input[key];
      if (typeof text!=="string" || text.length>ruleLimit ||
          /[\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(text))
        throw failure(400,"每个模块填写不超过 "+ruleLimit+" 字的文本。");
      if (text.trim()) result[key]=text.trim();
    }
    return Object.freeze(result);
  }

  function brokenState() {
    return failure(500,"高级提示词历史无法读取，请检查本机版本文件。");
  }

  function apply(state,event) {
    if (event.schema!==1 || event.generation!==state.generation+1 || !Number.isSafeInteger(event.at))
      throw brokenState();
    if (event.action==="save") {
      if (event.id!=="v"+event.generation) throw brokenState();
      state.draft=Object.freeze({id:event.id,version:event.id,rules:canonicalRules(event.rules)});
      state.trialReady=false;
    } else if (event.action==="discard") {
      if (!state.draft || state.draft.id!==event.id) throw brokenState();
      state.draft=null;
      state.trialReady=false;
    } else if (event.action==="trial") {
      if (!state.draft || state.draft.id!==event.draftId || state.active.id!==event.activeId) throw brokenState();
      state.trialReady=true;
    } else if (["activate","rollback","correction"].includes(event.action)) {
      if (state.active.id!==event.from) throw brokenState();
      if (event.action==="activate") {
        if (!state.trialReady || state.draft?.id!==event.id) throw brokenState();
        state.versions.set(event.id,state.draft);
      }
      if (event.action==="correction") {
        if (event.id!=="v"+event.generation || !modules.has(event.moduleId)) throw brokenState();
        const id=event.id,rule=event.rules[event.moduleId];
        const rules=canonicalRules({...state.active.rules,[event.moduleId]:rule});
        state.versions.set(id,Object.freeze({id,version:id,rules}));
        if (state.draft) {
          // 保留手工草稿的其他改动，让它从已启用的纠正版本继续编辑。
          const rebased=canonicalRules({...state.draft.rules,[event.moduleId]:rule});
          state.draft=JSON.stringify(rebased)===JSON.stringify(rules)?null:
            Object.freeze({id:id+".1",version:id+".1",rules:rebased});
        }
      }
      const next=state.versions.get(event.id);
      if (!next) throw brokenState();
      state.history.unshift(Object.freeze({id:event.id,version:event.id,activatedAt:event.at,
        action:event.action,from:event.from}));
      state.active=next;
      if (event.action==="activate") state.draft=null;
      state.trialReady=false;
    } else throw brokenState();
    state.generation=event.generation;
  }

  function load(roleId) {
    const path=roleDirectory(roleId);
    let files;
    try {files=readdirSync(path);}
    catch (err) {
      if (err.code!=="ENOENT") throw brokenState();
      files=[];
    }
    const generations=files.filter(name=>/^[1-9][0-9]*\.json$/.test(name)).map(name=>Number.parseInt(name,10));
    const highest=generations.reduce((current,value)=>Math.max(current,value),0);
    if (!Number.isSafeInteger(highest) || highest!==generations.length) throw brokenState();
    let state=caches.get(roleId);
    if (!state || state.generation>highest) state={generation:0,active:defaultVersion,draft:null,trialReady:false,
      versions:new Map([["default",defaultVersion]]),
      history:[Object.freeze({id:"default",version:"default",activatedAt:null,action:"default",from:null})]};
    while (state.generation<highest) {
      const next=state.generation+1;
      try {
        const event=JSON.parse(readFileSync(join(path,next+".json"),"utf8"));
        if (event.generation!==next) throw brokenState();
        apply(state,event);
      } catch {throw brokenState();}
    }
    caches.set(roleId,state);
    return state;
  }

  function view(state) {
    return {generation:state.generation,active:state.active,draft:state.draft,trialReady:state.trialReady,
      history:state.history.slice()};
  }

  function match(roleId,generation) {
    const state=load(roleId);
    if (!Number.isSafeInteger(generation) || state.generation!==generation)
      throw failure(409,"这个岗位的版本已变化，请刷新后重试。");
    return state;
  }

  function append(roleId,state,change) {
    const path=roleDirectory(roleId);
    const event={...change,schema:1,generation:state.generation+1,at:Date.now()};
    mkdirSync(path,{recursive:true,mode:0o700});
    const staging=join(path,"."+randomUUID()+".tmp");
    let fd;
    try {
      fd=openSync(staging,"wx",0o600);
      writeFileSync(fd,JSON.stringify(event)+"\n");
      fsyncSync(fd);
      closeSync(fd);
      fd=undefined;
      linkSync(staging,join(path,event.generation+".json"));
    } catch (err) {
      if (err.code==="EEXIST") throw failure(409,"这个岗位的版本已变化，请刷新后重试。");
      throw failure(500,"高级提示词写入失败，请检查本机存储。");
    } finally {
      if (fd!==undefined) closeSync(fd);
      try {unlinkSync(staging);}
      catch (err) {if (err.code!=="ENOENT") console.error("未能移除高级提示词的本机临时文件。");}
    }
    apply(state,event);
    return view(state);
  }

  function expireTrials(now) {
    for (const [id,ticket] of trials) if (ticket.expires<=now) trials.delete(id);
  }

  function save(roleId,{generation,rules}={}) {
    const state=match(roleId,generation);
    const next=canonicalRules(rules);
    if (JSON.stringify(state.draft?.rules)===JSON.stringify(next)) return view(state);
    if (JSON.stringify(state.active.rules)===JSON.stringify(next)) {
      if (!state.draft) throw failure(400,"没有需要保存的规则修改。");
      return append(roleId,state,{action:"discard",id:state.draft.id});
    }
    return append(roleId,state,{action:"save",id:"v"+(generation+1),rules:next});
  }

  function beginTrial(roleId,{generation}={}) {
    const state=match(roleId,generation);
    if (!state.draft) throw failure(409,"请先保存需要对照的草稿。");
    const now=Date.now();
    expireTrials(now);
    if (trials.size>=64) throw failure(429,"试跑任务较多，请稍后再试。");
    const trialId=randomUUID(),activeId=state.active.id,draftId=state.draft.id;
    trials.set(trialId,{roleId,generation,activeId,draftId,expires:now+trialLifetime});
    return {trialId,generation,activeId,draftId,active:state.active,draft:state.draft};
  }

  function finishTrial(roleId,{trialId,generation,activeId,draftId}={}) {
    expireTrials(Date.now());
    const ticket=trials.get(trialId);
    if (!ticket || ticket.roleId!==roleId || ticket.generation!==generation ||
        ticket.activeId!==activeId || ticket.draftId!==draftId)
      throw failure(409,"试跑记录已失效，请重新对照。");
    trials.delete(trialId);
    const state=match(roleId,generation);
    if (!state.draft || state.active.id!==activeId || state.draft.id!==draftId)
      throw failure(409,"对照使用的版本已变化，请重新试跑。");
    return append(roleId,state,{action:"trial",activeId,draftId});
  }

  function cancelTrial(trialId) {trials.delete(trialId);}

  function activate(roleId,{generation,confirmed}={}) {
    const state=match(roleId,generation);
    if (confirmed!==true) throw failure(400,"请确认是否启用此版本。");
    if (!state.draft || !state.trialReady) throw failure(409,"请先完成当前草稿的双版对照。");
    return append(roleId,state,{action:"activate",id:state.draft.id,from:state.active.id});
  }

  function rollback(roleId,{generation,versionId,confirmed}={}) {
    const state=match(roleId,generation);
    if (confirmed!==true) throw failure(400,"请确认是否回退此岗位。");
    if (!state.versions.has(versionId)) throw failure(404,"此岗位没有这个已启用版本。");
    if (versionId===state.active.id) return view(state);
    return append(roleId,state,{action:"rollback",id:versionId,from:state.active.id});
  }

  // 内部调用由话轮纠正的两组试跑凭据保护。同一模块的两处修改需要人工合并。
  function applyCorrection(roleId,{generation,moduleId,after}) {
    const state=match(roleId,generation);
    const rules=canonicalRules({[moduleId]:after});
    if (!rules[moduleId] || rules[moduleId]===state.active.rules[moduleId]) throw failure(400,"没有可启用的规则改动。");
    if (state.draft && state.draft.rules[moduleId]!==state.active.rules[moduleId] && state.draft.rules[moduleId]!==rules[moduleId])
      throw failure(409,"这个模块已有另一份手工草稿，请先合并或处理草稿后再启用纠正建议。");
    return append(roleId,state,{action:"correction",id:"v"+(generation+1),from:state.active.id,moduleId,rules});
  }

  return {read:roleId=>view(load(roleId)),snapshot:roleId=>load(roleId).active,save,
    beginTrial,finishTrial,cancelTrial,activate,rollback,applyCorrection};
}

module.exports={createAdvancedPrompts,ruleLimit};
