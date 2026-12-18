"use strict";
// 每个进程只承载一通。模型提供方由进程外的本机桥接器承担，密钥不进入决策内核。
const { createStoreGuide } = require("../src/replay/store-guide.js");
const { createAgent } = require("../src/replay/agent.js");
const {createVoiceStage} = require("../src/replay/voice-stage.js");
const { readFile } = require("node:fs/promises");
const { createInterface } = require("node:readline");
const { createHash } = require("node:crypto");

function directory(file, trace) {
  let snapshot;
  return async city => {
    if (!snapshot) snapshot = readFile(file).then(bytes => {
      const rows = JSON.parse(bytes);
      const ids = new Set();
      if (!Array.isArray(rows)) throw Error("目录需要数组");
      for (const r of rows) {
        if (["id","name","city","district","address"].some(key => typeof r[key] !== "string" ||
            !r[key].trim() || r[key].length > 90 || /[\n\r{}<>]/.test(r[key])) || ids.has(r.id))
          throw Error("目录记录无效或编号重复");
        ids.add(r.id);
      }
      trace("directory", {sha256:createHash("sha256").update(bytes).digest("hex"), count:rows.length});
      return rows;
    }).catch(err => {
      // 第一次预读若失败，正式查询仍可重试。已成功载入的快照不自动更新。
      snapshot = undefined;
      throw err;
    });
    return (await snapshot).filter(row => row.city === city);
  };
}
function openGuide(file, send, prepare = true, preview = prepare, planning = preview, options = {}) {
  const prompts = new Map();
  const voice = preview && planning && options.profile ? createVoiceStage(send,options.profile) : null;
  let next = 0, sent = 0;
  const trace = (name, data) => send({type:"trace", name, data});
  const skill = createStoreGuide({
    prepare, preview, planning, voice, fast:Boolean(preview && planning && options.fast),
    timeoutMs:options.timeoutMs, recover:options.recover, context:options.context, grounded:options.grounded,
    responsibilities:options.responsibilities,unified:options.unified,materials:options.materials,scope:options.scope,
    mission:options.mission,
    lookup:directory(file, trace), trace,
    generate(purpose, system, input, signal, grammar) {
      return new Promise((resolve, reject) => {
        const id = ++next;
        prompts.set(id, {resolve, reject});
        signal.addEventListener("abort", () => prompts.delete(id), {once:true});
        send({type:"model", id, purpose, system, input,...(grammar?{grammar}:{})});
      });
    }
  });
  const {dispatch, state, conversation} = createAgent({skill});
  function summary() {
    if (!conversation) return {};
    const {pending,unprocessed,facts,ledger}=conversation.snapshot();
    return {unprocessed,openTasks:pending.map(({id,topic,version,source,condition})=>({
      id,topic,version,source,...(condition?{condition}:{})})),
      ...(ledger?.mission?{mission:ledger.mission}:{}),
      ...(ledger?{verification:ledger.claims.map(c=>({id:c.taskId,source:c.source,playback:c.playback})),
        responses:ledger.responses,preferences:ledger.preferences.length,interest:ledger.interest.length}:{}),
      ...(facts?{references:facts.map(({field,version,want,excluded,provisional})=>({
        field,version,provisional,selected:Boolean(want && !provisional),exclusions:excluded.length}))}:{})};
  }
  const notify = e=>send({type:"state",event:e.type,speechId:e.speechId,id:state.current?.id,
    phase:state.current?.phase,pending:state.pending,delivered:state.delivered,
    unresolved:state.unresolved.map(({text,...item})=>item),
    ...summary(),
    changes:state.changes, reviews:state.reviews, facts:state.facts, recovery:state.recovery && {speechId:state.recovery.speechId,
      attempts:state.recovery.attempts,notified:Boolean(state.recovery.notified)},ended:state.ended});
  async function receive(e) {
    if (e.type === "result") {
      const request = prompts.get(e.id);
      if (!request && Number.isSafeInteger(e.id) && e.id>0 && e.id<=next)
        return trace("ignoredResult",{id:e.id});
      if (!request) throw Error("未知的模型请求");
      prompts.delete(e.id);
      if (e.error) request.reject(Error("模型调用失败"));
      else request.resolve(e.text);
      return;
    }
    if (["sound","partial","final","quiet"].includes(e.type) && !Number.isSafeInteger(e.speechId))
      throw Error("声音事件必须有段编号");
    const prior=state.current;
    const action=dispatch(e);
    if (action && typeof action.then==="function") {
      // final 可能没有伴随本地开口。旧音必须在异步理解前失效。
      if (prior && state.current!==prior) notify({type:"revoke",speechId:e.speechId});
      await action;
    }
    // 等待模型时更新的声音段可能已经完成。只允许原始终稿发送自己的播放编号。
    if ((e.type === "final" || e.type === "retry") && state.current?.phase === "ready" &&
        state.current.speechId === e.speechId && state.current.id > sent) {
      sent = state.current.id;
      const staged=voice?.finish(e.speechId,state.current);
      send({type:"speak", id:state.current.id, speechId:e.speechId, kind:state.current.kind, text:state.current.text,...staged});
    } else if (e.type==="final") {
      voice?.finish(e.speechId,null);
    }
    notify(e);
  }
  receive.permits = (id,phase)=>Number.isSafeInteger(id) && !state.ended && !state.sounding &&
    state.current?.id===id && state.current.phase===phase && id===sent;
  return receive;
}
module.exports = { openGuide, directory };
if (require.main === module) {
  if (!process.argv[2]) throw Error("请提供本机已核对的门店目录路径");
  const send = e => process.stdout.write(JSON.stringify(e) + "\n");
  const prepare = !process.argv.includes("--cold");
  const file=process.argv.find(arg=>arg.startsWith("--materials="))?.slice("--materials=".length);
  const config=file?JSON.parse(require("node:fs").readFileSync(file,"utf8")):{};
  const roles=process.argv.slice(3).filter(arg=>arg==="--mission" || arg.startsWith("--mission="));
  if (roles.length>1 || roles.some(arg=>!arg.slice("--mission=".length))) throw TypeError("需要唯一的 --mission=岗位文件");
  const mission=roles.length?JSON.parse(require("node:fs").readFileSync(roles[0].slice("--mission=".length),"utf8")):undefined;
  if (file && !Array.isArray(config?.materials)) throw TypeError("企业资料需要 materials 数组");
  const profile=process.argv.find(arg=>arg.startsWith("--stage-audio="))?.slice("--stage-audio=".length);
  const receive = openGuide(process.argv[2], send, prepare, prepare && !process.argv.includes("--no-preview"),
    !process.argv.includes("--no-plan"),{fast:process.argv.includes("--fast-turns"),profile,
    context:process.argv.includes("--context"),grounded:process.argv.includes("--grounded"),
    responsibilities:Boolean(file || process.argv.includes("--responsibilities")),
    unified:process.argv.includes("--unified"),
    materials:config.materials,scope:config.scope,mission});
  createInterface({input:process.stdin}).on("line", line => {
    Promise.resolve().then(() => receive(JSON.parse(line))).catch(e => {
      send({type:"error", message:e.message});
      process.exitCode = 1;
    });
  });
}
