"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);

// 只允许建议语义操作。模型没有销账、办理、同意营销和放音的操作码。
const subjects = {
  门店:"store", 地点:"location", 时间:"time", 营业:"hours", 车型:"vehicle", 配置:"spec",
  价格:"price", 优惠:"promotion", 金融:"finance", 库存:"stock", 交期:"delivery",
  试驾:"visit", 置换:"trade", 联系:"contact", 资料:"materials", 来源:"source",
  身份:"identity", 意向:"interest", 其他:"other"
};
const names = Object.keys(subjects);
// 跨主题引用必须是该项业务可以接受的条件。只约束任务关系，不从客户措辞猜目标。
const conditions = {
  时间:["试驾","联系","交期","营业","门店","资料","库存","优惠"],
  地点:["试驾","门店","交期","库存","价格","优惠","营业","联系"],
  车型:["配置","价格","优惠","金融","库存","交期","试驾","置换","门店"],
  配置:["价格","金融","库存","交期","试驾","置换"],
  联系:["试驾","资料"]
};
const subject = names.map(t => '"'+t+'"').join(" | ");
const grammar = [
  'root ::= action (";" action){0,5}',
  'action ::= "无" | "等" | "半句" | "待核" | "不限区域" | "拒回电" | ("提问:" | "撤销:") topic | ("纠正:" topic ("@" [1-9] [0-9]{0,4})? | "补充:" topic | "城市" | "区域") "=" quote',
  'topic ::= '+subject,
  'quote ::= [^;；=\\r\\n]{1,40}'
].join("\n");

const instruction=prompt("context");

// 独立核对只看同一份证据，不提示第一遍的结论，避免顺着候选猜。
const secondReading=prompt("verify");

function decode(raw, text) {
  if (typeof raw!=="string" || !raw.trim() || raw.length>350) throw Error("无效的对话操作");
  const parts=raw.trim().split(/[;；]/);
  if (parts.length>6) throw Error("同轮操作超限");
  const actions=[];
  for (const part of parts) {
    const bits=part.trim().split("=");
    const [head, quote]=bits;
    if (bits.length>2 || !head) throw Error("对话操作格式错误");
    if (["无","等","半句","待核","不限区域","拒回电"].includes(head) && bits.length===1) {
      if (head!=="无") actions.push({op:head});
      continue;
    }
    const place=head==="城市" || head==="区域";
    const op=place?head:head.slice(0,2);
    const [field,link,...rest]=(place?"地点":head.slice(3)).split("@");
    if ((!place && head[2]!==":") || rest.length || (link!==undefined && (op!=="纠正" || !/^[1-9][0-9]{0,4}$/.test(link))))
      throw Error("错误的任务引用");
    if (!Object.hasOwn(subjects,field) || !["提问","撤销","纠正","补充","城市","区域"].includes(op))
      throw Error("对话操作超出范围");
    if (["提问","撤销"].includes(op)) {
      if (bits.length!==1) throw Error("任务操作不能携带值");
      actions.push({op,field});
    } else if (!quote?.trim() || quote.length>40 || !text.includes(quote) ||
        (place && !/^[\u3400-\u9fff]{1,12}$/.test(quote))) {
      // 单个无证据条件不得污染其余独立问题。
      actions.push({op:"待核",field});
    } else actions.push({op,field,quote,...(link ? {target:Number(link)}:{})});
  }
  return actions;
}

// 完播只证明该条信息播完；行动承诺另需工具凭证。历史文本永远不能触发完播。
function createConversation({generate, maxChars=3300, crossCheck=true, grounded=false, responsibilities=false,
  unified=false, options=()=>[],mission}) {
  if (typeof generate!=="function" || !Number.isSafeInteger(maxChars) || maxChars<600)
    throw TypeError("需要上下文理解模型和有效的上下文长度");
  const turns=[], tasks=[], updates=[], observations=new Map(), fields=new Map(), incomplete=new Set();
  const duty=responsibilities || unified ? require("./responsibilities.js").createResponsibilities({generate}) : null;
  const single=unified ? require("./turn-reader.js").createReader({generate,fields:names,options,mission}) : null;
  const references=grounded || duty ? require("./references.js").createReferences({generate,conditions}) : null;
  let serial=0, closed=false, lastResult=null, lastRequest=null, chain=Promise.resolve(), lastPresented=null;
  function observe({id,text,receipt}) {
    if (closed || !text) return;
    if (!Number.isSafeInteger(id) || typeof text!=="string" ||
        !["done","interrupted","unknown"].includes(receipt)) throw Error("上文回执无效");
    const prior=observations.get(id);
    if (prior) {
      if (prior.text!==text) throw Error("同一播放编号内容冲突");
      if (prior.receipt==="unknown") prior.receipt=receipt;
      return;
    }
    const row={role:"坐席", text, receipt, id, targets:pending().map(t=>ticket(t.id))};
    turns.push(row);
    observations.set(id,row);
  }
  const pending=()=>tasks.filter(t=>t.status==="open");
  function input(text,history=turns) {
    // 一通电话的未完事项与最近条件独立于滑动窗口。历史过长时不截断当前原话。
    const context=[];
    const outstanding=pending().map(t=>[t.id,t.field,t.text.slice(0,64),t.revision?.quote||""]);
    const values=[...fields.values()].map(f=>[f.field,f.quote]);
    let left=maxChars-JSON.stringify([outstanding,values,text]).length;
    // 原始账本不裁剪。若待办本身超过预算，不能把省略的候选误当作不存在。
    if (left<0) return null;
    if (references) left-=JSON.stringify(references.snapshot().map(f=>f.excluded.map(e=>e.value))).length;
    if (left<0) return null;
    for(let i=history.length-1;i>=0;i--) {
      const t=history[i];
      const line=t.role==="坐席"?[t.role,t.receipt,t.text]:[t.role,t.text];
      left-=JSON.stringify(line).length;
      if (left<0) break;
      context.unshift(line);
    }
    return {背景:{历史:context,未完事项:outstanding,条件:values},客户本句:text};
  }
  function revise(actions,text,source,unconfirmed=[],recognized=[],previousAgent) {
    const result={source,asked:[],changes:[],withdrawn:[],review:false,hold:null,declined:false,location:{},
      unconfirmed,recognized};
    // 同轮含待核或互相矛盾的信号时，先保护旧条件和待办，仍可收下独立新问题。
    const open=pending();
    // 先校验整组再改动，错误的编号不能让排在前面的撤销偷偷生效。
    const stores=open.filter(t=>t.topic==="store" && !t.verify && t.reason!=="confirmInterest");
    const openVersions=new Map(stores.map(t=>[t.id,t.version]));
    const related=a=>{
      const direct=open.filter(t=>a.target ? t.id===a.target &&
        (t.field===a.field || conditions[a.field]?.includes(t.field)) : t.field===a.field);
      return !a.target && !direct.length && a.op==="纠正" && a.field==="地点" ? stores : direct;
    };
    const place=actions.find(a=>a.op==="纠正" && (a.field==="地点" || a.field==="门店"));
    const owner=place && related(place)[0];
    const foreign=owner && owner.topic!=="store";
    const provided=actions.some(a=>["城市","区域","不限区域"].includes(a.op));
    const requested=actions.some(a=>a.op==="提问" && a.field==="门店");
    result.review=actions.some(a=>a.op==="待核" || (a.target && !related(a).length) ||
      (a.op==="撤销" && (a.field==="其他" || related(a).length!==1 ||
        actions.some(b=>b.op!=="撤销" && (b.field===a.field || b.target===related(a)[0].id ||
          (b.op==="纠正" && related(b).includes(related(a)[0])))))) ||
      (["纠正","补充"].includes(a.op) && (a.field==="其他" || related(a).length>1)) ||
      (a.op==="不限区域" && actions.some(b=>b.op==="区域")) ||
      (a.quote && actions.some(b=>a.field===b.field && b.op===a.op && (a.target!==b.target || b.quote!==a.quote)))) ||
      (provided && stores.length>1 && !owner && !requested) ||
      (place && actions.some(b=>b.op==="纠正" && (b.field==="地点" || b.field==="门店") && related(b)[0]!==owner));
    const seen=new Set();
    for (const a of actions) {
      const {op,field,quote}=a;
      if (op==="待核") {result.review=true;continue;}
      if (op==="等" || op==="半句") {result.hold=op==="等"?"wait":"fragment";continue;}
      if (op==="拒回电") {result.declined=true;continue;}
      if (result.review && op!=="提问") continue;
      if (op==="不限区域") {result.location.any=true;continue;}
      if (op==="城市" || op==="区域") {
        const name=op==="城市"?"city":"district";
        result.location[name]=quote;
        continue;
      }
      const tag=op+field;
      if (seen.has(tag)) continue;
      seen.add(tag);
      const matches=related(a);
      if (op==="提问") {
        let task=matches.find(j=>j.text===text);
        if (references && matches.length===1 && actions.some(x=>x.op==="纠正" && x.field===field))
          task=matches[0];
        if (!task) {
          task={id:++serial,source,field,topic:subjects[field],text,status:"open",version:1};
          if (a.about) task.about=a.about;
          tasks.push(task);
        }
        result.asked.push(task.id);
      } else if (op==="撤销") {
        matches[0].status="withdrawn";
        matches[0].version++;
        result.withdrawn.push(matches[0].id);
        result.changes.push({field,op,source,taskId:matches[0].id});
      } else {
        const previous=fields.get(field);
        const change={field,op,source,quote,previous:previous?.source};
        fields.set(field,change);
        if (op==="纠正") {
          if (matches.length===1) {
            matches[0].version++;
            matches[0].revision={source,quote};
            change.taskId=matches[0].id;
          }
          // 没有旧客户条件时，保留对方可能在回应哪句坐席话的线索，不据此推断客户同意。
          const prev=references ? previousAgent : turns.findLast(t=>t.role==="坐席");
          if (!previous && prev) change.prior={id:prev.id,receipt:prev.receipt};
          result.changes.push(change);
        }
      }
    }
    if (result.review || foreign) result.location={};
    // 已播地址保留原记录。只对紧邻交付、没有其他门店候选的明确修订新开一项。
    let target=tasks.find(t=>result.asked.includes(t.id) && t.topic==="store") ||
      (foreign ? null : owner || (stores.length===1 ? stores[0] : null));
    if (!target && !owner && !stores.length && place && !result.review && provided &&
        lastPresented?.at===turns.length-1 && lastPresented.task.topic==="store") {
      target={id:++serial,source,field:"门店",topic:"store",text,status:"open",version:1,
        replaces:lastPresented.task.id};
      tasks.push(target);
      const correction=result.changes.find(x=>x.field===place.field);
      correction.taskId=target.id;
    }
    if (target?.status==="open") {
      result.storeId=target.id;
      result.priorVersion=openVersions.get(target.id);
    }
    if (result.review || (!foreign && (place || provided))) {
      for (const task of stores) if ((result.review || task===target) && task.status==="open" &&
          task.revision?.source!==source) task.version++;
    }
    // 对象已知和动作获准是两件事。例如客户改变意向，并不一定要撤销已交办的请求。
    // 此处只记录有原文证据的主题，不能拿复核线索生成执行业务的凭证。
    for (const change of result.changes) {
      if (!recognized.some(x=>x.field===change.field))
        recognized.push({field:change.field,quote:change.quote||text});
    }
    for (const item of recognized) {
      const applied=result.changes.find(x=>x.field===item.field);
      if (applied) {
        item.status="recorded";
        item.taskId=applied.taskId;
      } else item.status="review";
    }
    updates.push(result);
    lastResult=result;
    return result;
  }
  async function processTurn({text,source,retry=false,refused=false},history) {
    if (closed) return;
    if (retry && lastResult?.source===source) return lastResult;
    if (retry && lastRequest?.source!==source) throw Error("过期的恢复请求");
    if (single && retry && lastRequest.failure) throw lastRequest.failure;
    const data=retry ? lastRequest.data : input(text,history);
    if (!retry) {
      lastRequest={source,data,refused,previous:history?.findLast(t=>t.role==="坐席"),
        customer:history?.findLast(t=>t.role==="客户"),adjacent:history?.at(-1)?.role==="坐席"};
      if (!references) turns.push({role:"客户",text,source});
    }
    if (!data) return revise([{op:"待核"}],text,source);
    if (single) {
      const plan=await single.read({...lastRequest,source,text,pending:pending(),ledger:duty.ledger,
        facts:references.snapshot()}).catch(error=>{
          lastRequest.failure=error;
          throw error;
        });
      if (closed) return;
      return applyPlan({text,source,...plan});
    }
    const raw=await generate("context",instruction,data,grammar);
    if (closed) return;
    let decoded,info,values=[];
    const unconfirmed=[];
    const recognized=[];
    try {
      decoded=decode(raw,text);
      const changesTask=a=>["提问","纠正","撤销"].includes(a.op);
      const needsCheck=decoded.some(changesTask);
      if (duty || (crossCheck || references) && (needsCheck || references && decoded.some(a=>a.op==="待核"))) {
        let check=[];
        if (needsCheck) {
          let response=await generate("verify",secondReading,data,grammar);
          // 仅当两次都引用同一原话，编号也恰好指向同主题的未完任务，才纠正模型把编号放在引文之后的格式错误。
          if (duty && typeof response==="string") response=response.split(";").map(part=>{
            const match=/^纠正:([^@=]+)=([^@=]+)@([1-9][0-9]{0,4})$/.exec(part);
            if (!match) return part;
            const [,field,quote,id]=match;
            if (text.includes(quote+"@"+id) || !decoded.some(a=>a.field===field && a.op==="纠正" &&
                a.quote===quote && (!a.target || a.target===Number(id))) ||
                !pending().some(t=>t.field===field && t.id===Number(id))) return part;
            return "纠正:"+field+"@"+id+"="+quote;
          }).join(";");
          check=decode(response,text);
        }
        if (closed) return;
        if (duty) {
          info=await duty.read({...lastRequest,text,decoded,check,pending:pending()});
          if (closed) return;
          if (info.uncertainFields?.length) {
            // 仍留本轮原话供后续澄清。只拦下待核的咨询，不吞掉同一句里的拒绝或撤回。
            const doubtful=a=>a.op==="提问" && info.uncertainFields.includes(a.field);
            unconfirmed.push(...decoded.filter(doubtful));
            decoded=decoded.filter(a=>!doubtful(a));
          }
          if (info.replace) {
            const keep=a=>a.field!==info.replace || !["纠正","补充","提问"].includes(a.op);
            decoded=decoded.filter(keep);
            check=check.filter(keep);
            if (info.question) decoded.push({op:"提问",field:info.replace,verified:true});
            if (info.unclear) decoded.push({op:"待核"});
          }
        }
        const amendments=a=>a.op==="纠正" || a.op==="撤销";
        for (const a of decoded.filter(amendments)) {
          const other=check.find(b=>amendments(b) && b.field===a.field);
          const quote=a.quote||other?.quote;
          if (!other || !quote || a.field==="其他" || recognized.some(r=>r.field===a.field)) continue;
          recognized.push({field:a.field,quote});
        }
        if (references) {
          const resolution=await references.resolve({text,source,previous:lastRequest.previous,decoded,check,
            pending:pending(),recognized});
          if (closed) return;
          decoded=resolution.actions;
          values=resolution.values;
        }
        // 两种读法在主题、动作或明确目标上不一致时，留原文供复核，不执行争议改动。
        decoded=decoded.filter(a=>{
          if (!changesTask(a) || a.verified) return true;
          if (check.some(b=>a.op===b.op && a.field===b.field &&
              (b.target===undefined || a.target===b.target))) return true;
          unconfirmed.push(a);
          return false;
        });
        if (unconfirmed.some(a=>a.op!=="提问" || a.field==="门店") ||
            check.some(a=>a.op==="待核" || a.op==="撤销" && !decoded.some(b=>b.op===a.op && b.field===a.field)))
          decoded.push({op:"待核"});
      }
    }
    catch (error) {
      const {ServiceFailure}=require("./recovery.js");
      if (error instanceof ServiceFailure) throw error;
      throw new ServiceFailure("context",error);
    }
    return applyPlan({text,source,decoded,info,values,recognized,unconfirmed});
  }
  function applyPlan({text,source,decoded,info,values=[],recognized=[],unconfirmed=[]}) {
    incomplete.delete(source);
    const result=revise(decoded,text,source,unconfirmed,recognized,lastRequest.previous);
    if (references) bind(result,values,source,text);
    if (mission) mission.review(info,result,text,duty.ledger,tasks);
    duty?.commit({info,result,text,previous:lastRequest.previous,pending:pending(),add(field,reason) {
      const task={id:++serial,source,field,topic:subjects[field],text,status:"open",version:1,reason};
      tasks.push(task);
      return task;
    }});
    if (single) single.commit({info,result,ledger:duty.ledger});
    mission?.commit(duty.ledger,result);
    return result;
  }
  function bind(result,values,source,text) {
    result.values=[];
    for (const value of values) {
      const change=result.changes.find(x=>x.op==="纠正" && x.field===value.field);
      if (!change) continue;
      const fact=references.commit(value);
      result.values.push(value);
      // 否认旧值不等于提供新值。旧字段不能保存否定句或把它当成替代名称。
      if (fact.want && !fact.provisional) fields.set(value.field,{field:value.field,source:fact.chosenAt,quote:fact.want});
      else fields.delete(value.field);
      let task=tasks.find(t=>t.id===change.taskId) ||
        tasks.find(t=>result.asked.includes(t.id) && t.field===value.field);
      if (!task && fact.want && value.field==="车型") {
        // 被错误介绍的咨询要补答。重申同一目标沿用原编号，不能凭一条纠正顺带开预约。
        task={id:++serial,source,field:value.field,topic:subjects[value.field],text,status:"open",
          version:1,reason:"correction"};
        tasks.push(task);
      }
      if (task) {
        change.taskId=task.id;
        result.recognized.find(r=>r.field===value.field).taskId=task.id;
        task.condition={field:value.field,version:fact.version};
      }
      if (fact.provisional) result.review=true;
      if (task?.topic==="vehicle") result.next={kind:fact.want && !fact.provisional?"answerCorrected":"clarify",
        field:value.field,taskId:task.id,version:fact.version,value:fact.want,newChoice:fact.newChoice};
    }
  }
  // 同一通话顺序记账。客户再次开口只能使旧拟答失效，不能抹掉已收的正式问题。
  function accept(turn) {
    if (closed) return Promise.resolve();
    // 先锁存本机已识别的拒绝，模型失败、超时或排队时也不能继续追邀。
    if (turn.refused && mission) {
      mission.stop("客户拒绝");
      if (turn.refusedVisit && mission.goal==="到店") mission.invalidate(duty.ledger,tasks,turn.source);
    }
    if (!turn.retry) incomplete.add(turn.source);
    // 等待上一句推理时可能新增播报或补到完播回执，不能倒推客户在本句之前已听完。
    let history;
    if (references && !turn.retry) {
      history=turns.map(({role,text,source,id,receipt})=>({role,text,source,id,receipt}));
      turns.push({role:"客户",text:turn.text,source:turn.source});
    }
    const next=chain.then(()=>processTurn(turn,history));
    chain=next.catch(()=>{
      if (!closed) updates.push({source:turn.source,review:true,failed:true,asked:[],changes:[]});
    });
    return next;
  }
  function ticket(id) {
    const t=pending().find(x=>x.id===id);
    if (t) return {id,version:t.version};
  }
  function delivered(ref,value) {
    if (closed || !ref) return false;
    const task=pending().find(x=>x.id===ref.id && x.version===ref.version);
    if (!task || task.verify || task.reason==="confirmInterest") return false;
    if (task.condition && !references.allows(task.condition.field,value,task.condition.version)) return false;
    task.status="presented";
    lastPresented={task,at:turns.length};
    return true;
  }
  function receipt(guidance,id) {
    if (closed) return;
    if (mission && observations.get(id)?.receipt==="done") mission.receipt(guidance,id);
    const {answers,invitation,referral,unanswered}=guidance;
    const presented=answers.filter(a=>a.ticket && delivered(a.ticket)).map(a=>a.ticket.id);
    duty.ledger.responses.push({id,invitation,referral,presented,unanswered,materials:answers.map(a=>a.id)});
  }
  // 通后核对缺少绑定编号的历史播报。只标记“有答复证据”，保留原任务；
  // 既不代替实时完播回执，也不允许靠一句“我帮你安排”销掉执行型任务。
  async function auditReplies(inspect) {
    if (!closed) throw Error("通后核对不能在通话中执行");
    const evidence=new Map();
    for (const row of observations.values()) {
      if (row.receipt!=="done") continue;
      const candidates=row.targets.map(t=>tasks.find(x=>x.id===t.id && x.version===t.version &&
        x.status==="open" && !evidence.has(t.id))).filter(Boolean);
      if (!candidates.length) continue;
      const request={待核问题:candidates.map(t=>[t.id,t.field,t.text,t.revision?.quote||""]),实际完播:row.text};
      const reply=await inspect(request);
      for (const match of reply) {
        const task=candidates.find(t=>t.id===match.id);
        if (task && typeof match.quote==="string" && match.quote.trim().length>=2 && row.text.includes(match.quote))
          evidence.set(task.id,{id:task.id,playback:row.id,quote:match.quote});
      }
    }
    // 原话能证明播过这几个字，无法证明真正答对。不得把模型选择的片段当作销账依据。
    return structuredClone({evidence:[...evidence.values()],remaining:pending()});
  }
  function snapshot() {
    return structuredClone({pending:pending(),tasks,updates,fields:[...fields.values()],unprocessed:[...incomplete],
      ...(references?{facts:references.snapshot()}:{}),
      ...(duty?{ledger:mission?{...duty.ledger,mission:mission.snapshot()}:duty.ledger}:{})});
  }
  function close(){closed=true;}
  return {accept,observe,ticket,delivered,snapshot,close,auditReplies,
    ...(duty?{receipt}:{}),
    ...(references?{allows:references.allows}:{})};
}
module.exports={createConversation,decode,subjects,instruction,grammar};
