"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const {ServiceFailure}=require("./recovery.js");
const {same,cited}=require("./references.js");
const {entity,interpret}=require("./interpret.js");
const {localReply}=require("./store-meaning.js");

const instruction=prompt("unified");
const materialsInstruction=prompt("materials");
const invitationInstruction=prompt("invitation");

// 后缀共用同一条产生式。只能从原文取连续片段，不能用句内零散的字拼出新的业务值。
function spans(name,text) {
  const rules=[],starts=[];
  // 避免极长的无分隔输入生成深层递归。分块只限制可选摘录，原始终稿未裁剪。
  for (const word of text.match(/[\p{L}\p{N}＋+]{1,40}/gu)||[]) {
    const letters=Array.from(word);
    for (let i=0;i<letters.length;i++) {
      const n=rules.length;
      starts.push(name+n);
      rules.push(name+n+" ::= "+JSON.stringify(letters[i])+(i+1<letters.length?" "+name+(n+1)+"?":""));
    }
  }
  if (!starts.length) return name+' ::= "-"';
  return [name+" ::= "+starts.join(" | "),...rules].join("\n");
}

const labels={时间:"预约时间",交期:"提车时间"};
function grammar(fields,input,mission) {
  const material=input.资料?.length?' ("#" [1-9] [0-9]?)?':"";
  const attr=mission?' | "选中:属性"':"";
  return [
    'root ::= "回答" | "等" | "半句" | "质疑:关注记录" | event (";" more){0,3}',
    'event ::= '+(mission?'"离题" | "顾虑" | "缓邀" | ':"")+'more | "拒回电" | "已购" | "否认:意向" | "纠正:用车条件" | ("纠正:" | "撤销:") topic'+
      ' | ("接受:" | "拒绝:") ("试驾" | "回电" | "到店") | ("选中:类别" | "选中:车系"'+attr+') "=" val'+
      ' | ("纠正:类别" | "纠正:车系"'+(mission?' | "纠正:属性"':"")+' | "质疑:" topic) "=" val "/" old | "排除=" old',
    'more ::= "提问:" topic'+material+' | "澄清:" topic | ("城市" | "区域") "=" val | "不限区域"',
    'topic ::= '+fields.map(f=>JSON.stringify(labels[f]||f)).join(" | "),
    spans("val",input.客户本句),
    'old ::= "-" | agent',
    spans("agent",input.坐席)
  ].join("\n");
}

function context({data,previous,focus,options}) {
  const {历史,未完事项}=data.背景;
  const input={之前客户:历史.filter(t=>t[0]==="客户").slice(-4).map(t=>t[1])};
  // 近端原话已经包含的新信息不重复注入，避免把同一个条件当成两次独立确认。
  const earlier=未完事项.filter(([,f,q])=>!input.之前客户.includes(q));
  const persisted=Object.fromEntries(Object.entries(focus).filter(([,v])=>!input.之前客户.some(t=>t.includes(v))));
  if (Object.keys(persisted).length) input.客户条件=persisted;
  if (earlier.length) input.未答=earlier.map(([n,f,q])=>[n,f,q.slice(0,26)]);
  if (options.length) input.资料=options.map((o,i)=>[i+1,o.field,o.kind,o.question]);
  input.坐席=previous?.text||"";
  input.客户本句=data.客户本句;
  return input;
}

// 只补回同一个名称紧邻的数字和字母后缀，不拼写客户没说过的产品，也不把谐音转成型号。
function complete(text,word) {
  if (!cited(text,word) || !/^[\p{L}\p{N}＋+]+$/u.test(word)) return;
  const index=text.indexOf(word);
  const tail=text.slice(index+word.length).match(/^[\p{N}a-zA-Z＋+一二三四五六七八九十零〇]+/u);
  const value=word+(tail?.[0]||"");
  if (cited(text,value)) return value;
}

function createReader({generate,fields,options,mission}) {
  async function read(request) {
    const {data,previous,ledger}=request;
    const focus={...ledger.focus};
    if (ledger.stopped) focus.停止推介=true;
    // 只展示有权限的题目。候选过多时不以截断后的片面信息选择价格或政策。
    const available=options(ledger);
    const cards=available.length<=12 && JSON.stringify(available).length<=1800 ? available : [];
    const input=context({data,previous,focus,options:cards});
    let system=cards.length?instruction+"\n"+materialsInstruction:instruction;
    // 只提供上一句确实完整播过的动作。销售目标和业绩权重不参与识别客户说了什么。
    const heard=request.adjacent && previous?.receipt==="done" && mission?.heard(previous.id);
    // 开场及承接本岗位的主动提问时补充交流意图。没有动作凭据的历史播报照旧只读语义，
    // 不能假设对方正在回答本岗位的提问或邀约。
    if (mission && (!previous || heard)) system+="\n"+mission.instruction;
    if (heard==="邀约") {
      input.刚才邀请的服务=mission.goal;
      system+=invitationInstruction.replaceAll("{{goal}}",()=>mission.goal);
    }
    const raw=await generate("unified",system,input,grammar(fields,input,mission));
    try {
      let plan=parse(raw,request,cards);
      // 整句话能完全由现有地名解析或唯一已审核问句解释时，禁止另造问题。复合句不适用。
      const place=localReply(request.text,{job:{topic:"store"}},{expect:"city"});
      const exact=available.filter(m=>m.question===request.text);
      const protective=mission && (plan.info.stopped || plan.info.offer || plan.info.withdrawVisit ||
        plan.decoded.some(a=>["拒回电","等","半句"].includes(a.op)));
      if (!protective && place?.city && cited(request.text,place.city))
        plan=parse("城市="+place.city,request,[]);
      else if (!protective && exact.length===1) {
        const situation=plan.info.situation;
        plan=parse("提问:"+exact[0].field+"#1",request,exact);
        if (situation) plan.info.situation=situation;
      }
      if (heard==="问顾虑") plan.info.answeringConcern=true;
      return plan;
    }
    catch (cause) {throw new ServiceFailure("unified",cause);}
  }

  // 语义只提议。正式任务仍由原有会话队列统一落账。对不完整的引用保留原话并禁止对外确认。
  function parse(raw,request,cards) {
    const {text,source,previous,customer,adjacent,pending,ledger,refused,facts}=request;
    if (typeof raw!=="string" || !raw.trim() || raw.length>350) throw Error("话轮结果为空或超长");
    const events=raw.trim().split(";");
    if (events.length>4 || events.slice(1).some(t=>!/^(?:提问:|澄清:|城市=|区域=|不限区域$)/u.test(t)) ||
        events.length>1 && ["回答","等","半句","质疑:关注记录"].includes(events[0]))
      throw Error("话轮动作超限或冲突");
    const decoded=[],recognized=[],values=[];
    const info={unified:true,questions:0,clarify:[],answers:[],focus:{...ledger.focus}};
    const openQuestions=pending.filter(t=>!t.verify && t.reason!=="confirmInterest");
    const local=interpret(text);
    const known=facts.find(f=>f.field==="车型");
    const ask=(field,clarify=false)=>{
      info.questions++;
      // 先改款型、再补充类别、最后问版本，第三句仍然可以承接尚未解决的第一项。
      if (openQuestions.some(q=>q.field===field && (q.source===customer?.source ||
          q.reason==="correction" && q.condition && facts.some(f=>f.field===field &&
            f.version===q.condition.version && !f.provisional && f.want)))) info.followUp=true;
      if (clarify) info.clarify.push(field);
      decoded.push({op:"提问",field,...(field==="时间"?{about:["试驾"]}:{})});
    };
    const check=()=>decoded.push({op:"待核"});
    const claim=(field,value,old)=>{
      if (!previous || info.reading) return check();
      // 坐席还在询问预约时间，没有断言预约成立。反问只能作为待确认的时间修订。
      if (field==="时间" && adjacent && previous.receipt==="done" && /[?？]\s*$/u.test(previous.text) &&
          cited(text,value) && cited(previous.text,old)) {
        recognized.push({field,quote:text});
        info.preference=field;
        return check();
      }
      const reading={field,side:"事实",quote:text,playback:previous.id,receipt:previous.receipt};
      if (value && cited(text,value)) reading.candidate=value;
      if (adjacent && previous.receipt==="done") {
        const prior=complete(previous.text,old);
        if (prior) reading.prior=prior;
        const related=pending.filter(t=>t.source===customer?.source && t.field===field);
        if (related.length===1 && prior) reading.link=related[0].id;
      }
      info.reading=reading;
    };
    function selection(slot,word,old,change) {
      const value=complete(text,word);
      if (!value || info.selection) return check();
      if (same(value,local.city)) {
        decoded.push({op:"城市",field:"地点",quote:value});
        return;
      }
      if (/[?？]/u.test(text)) {
        // 问句里的候选名称既可能是提问，也可能是在反问，不能写成客户的确定选择。
        ask("车型",true);
        return;
      }
      if (info.reading || value.length<2) return check();
      const literal=value.replace(/[+]/g,"\\+");
      if (!entity(text,new RegExp(literal,"gu"),true).value) {
        // 复用已有实体否定校验，不能把模型抽出的被否定片段覆盖客户原先选定的对象。
        const continued=known?.excluded.some(e=>previous && cited(previous.text,e.value));
        if (continued) {
          recognized.push({field:"车型",quote:text});
          info.preference="车型";
        }
        return check();
      }
      const alreadyOffered=previous && same(complete(previous.text,value),value);
      const prior=previous && complete(previous.text,old);
      // 同一句旧条件不能凭新的模型标签变成车名。只报一个片段、上文被截断或新旧同名时，
      // 仍缺少推翻既有车系的依据。保留原话待核，旧的限定报价同时失效。
      const repeatsCondition=same(info.focus.用车条件,text) && !change;
      const uncertainChange=info.focus.车系 && !same(info.focus.车系,value) &&
        (!change || previous?.receipt!=="done" || same(value,prior)) && !cited(text,info.focus.车系);
      if (mission && slot==="车系" && (repeatsCondition || uncertainChange)) {
        info.scopeUnclear=true;
        if (change) recognized.push({field:"车型",quote:text});
        return check();
      }
      // 将改口绑定到客户先前的那条条件，不能让后来补充的大类挤掉中间点名的具体对象。
      const revises=ledger.selections?.findLast(item=>same(item.value,prior));
      if (slot!=="属性" && revises && !same(info.focus.车系,prior) && revises.source<source && info.focus.车系)
        slot="类别";
      const former=info.focus[slot];
      const repeated=known?.want && same(known.want,value) && known.excluded.some(e=>previous && cited(previous.text,e.value));
      const correcting=(change && !alreadyOffered && previous) || repeated;
      // 上句未播完就抢进来的孤立片段可能只是复述。没有独立表达或既有选择佐证，先等下个终稿。
      if (correcting && adjacent && previous.receipt!=="done" && !same(value,known?.want) &&
          same(text.replace(/[\p{P}\s]/gu,""),value)) return check();
      info.selection={slot,value,source};
      info.focus[slot]=value;
      if (!correcting) return;
      const reject=previous?.receipt==="done" && adjacent && prior;
      info.preference="车型";
      if (slot==="类别" || slot==="属性") {
        info.reading={field:"车型",side:"需求",quote:text,value,prior:former||reject||undefined};
        return;
      }
      decoded.push({op:"纠正",field:"车型",quote:value});
      recognized.push({field:"车型",quote:value});
      values.push({field:"车型",want:value,reject:reject && !same(reject,value)?reject:null,source,
        evidence:reject?{role:"坐席",playback:previous.id}:{role:"客户",source}});
    }
    for (const token of events) {
      if (mission && ["顾虑","离题","缓邀"].includes(token)) {info.situation=token;continue;}
      if (token==="回答") continue;
      if (["等","半句","不限区域","拒回电"].includes(token)) {decoded.push({op:token});continue;}
      if (token==="已购" || token==="否认:意向") {
        info.stopped=true;
        info.preference="意向";
        decoded.push({op:"纠正",field:"意向",quote:text});
        continue;
      }
      if (token==="质疑:关注记录") {
        claim("意向");
        ask("来源");
        info.recordDispute=true;
        continue;
      }
      if (token==="纠正:用车条件") {
        info.reading={field:"用车条件",side:"需求",quote:text,value:text};
        info.focus.用车条件=text;
        continue;
      }
      const part=/^([^:=#]+)(?::([^=#]+))?(?:=([^=/#]+)(?:\/([^=/#]+))?)?(?:#([1-9]\d?))?$/u.exec(token);
      if (!part) throw Error("话轮格式无效");
      const [,op,name,word,old,index]=part;
      const field=name && (fields.find(f=>labels[f]===name)||name);
      if (op==="城市" || op==="区域") {
        if (!field && !old && !index && cited(text,word) && /^[\p{Script=Han}]{1,12}$/u.test(word))
          decoded.push({op,field:"地点",quote:word});
        else check();
      } else if (op==="排除" && word && !field && !index && !old) {
        if (!cited(text,word) && !known) {check();continue;}
        const excluded=known?.excluded.find(e=>same(e.value,word));
        const reject=excluded?.value || (previous?.receipt==="done" && adjacent && complete(previous.text,word));
        if (!reject) {check();continue;}
        decoded.push({op:"纠正",field:"车型",quote:text});
        recognized.push({field:"车型",quote:text});
        values.push({field:"车型",want:null,reject,source,evidence:excluded?.evidence||{role:"坐席",playback:previous.id}});
        if (same(info.focus.车系,reject)) delete info.focus.车系;
      } else if (["选中","纠正"].includes(op) && (["类别","车系"].includes(field) ||
          mission && field==="属性") && word && !index) {
        selection(field,word,old,op==="纠正");
      } else if (["接受","拒绝"].includes(op) && ["试驾","回电","到店"].includes(field) && !word && !index) {
        info.offer={service:field,answer:op==="接受"?"愿意":"拒绝",playback:adjacent?previous?.id:undefined};
        if (op==="拒绝" && field==="回电") decoded.push({op:"拒回电"});
      } else if (!fields.includes(field)) throw Error("未知业务主题");
      else if (op==="质疑" && word && old && !index) claim(field,word,old);
      else if (word || index && op!=="提问") throw Error("话轮意外携带参数");
      else if (op==="提问" || op==="澄清") {
        ask(field,op==="澄清");
        const card=cards[Number(index)-1];
        if (card && card.field===field)
          info.answers.push({id:card.id,kind:card.kind,field,position:info.questions-1});
      } else if (op==="纠正" || op==="撤销") {
        if (mission && op==="撤销" && ["试驾","门店","意向"].includes(field)) info.withdrawVisit=true;
        // 不凭一条模型输出执行撤销，或把整段含否定的文字写成有效条件。
        recognized.push({field,quote:text});
        info.preference=field;
        check();
      } else throw Error("未知话轮动作");
    }
    if (local.city && !decoded.some(a=>a.op==="城市") && cited(text,local.city) &&
        (pending.some(t=>t.topic==="store") || ledger.interest.some(i=>i.answer==="愿意" && i.withdrawnAt==null))) {
      decoded.push({op:"城市",field:"地点",quote:local.city});
    }
    if (info.offer?.answer==="愿意" &&
        (refused || ledger.stopped || info.stopped || info.questions || decoded.some(a=>a.op==="拒回电") ||
        !adjacent || previous.receipt!=="done"))
      info.offer.answer="待核";
    if (mission) {
      // 上一段已经收尾、或无法确认收尾播到哪里，本轮只承接客户问题。
      info.closing=adjacent && previous.receipt!=="interrupted" && interpret(previous.text).goodbye;
      info.recheck=local.changes?.includes("retractLast") || info.preference==="意向";
      info.uncertainConsent=local.hold || local.goodbye || local.uncertain || local.review || info.recheck ||
        local.changes?.length || local.topics.length || local.extra?.length || /[?？]/u.test(text);
    }
    // 销售刚问过问题时，陈述句可能只是在回答。标点只作辅助信号，不据此删除问题、
    // 阻断匹配到的企业资料或取消已有咨询。没有独立证据时先不推销。
    info.possibleAnswer=Boolean(info.questions && adjacent && /[?？]\s*$/u.test(previous.text) &&
      !/[?？]/u.test(text) && !info.answers.length && !local.topics.length && !local.extra?.length &&
      (mission || !info.followUp && !info.selection));
    info.visit=info.stopped || ledger.stopped || refused || info.offer?.answer==="拒绝"?"不邀":
      info.questions || info.reading?.side==="事实"?"咨询":"其他";
    return {decoded,values,recognized,info};
  }

  function commit({info,ledger,result}) {
    if (info.scopeUnclear || ["类别","属性"].includes(info.selection?.slot) ||
        result.recognized.some(r=>["配置","地点","门店"].includes(r.field)))
      ledger.scopeChanged=true;
    if (!result.review) {
      ledger.focus=info.focus;
      if (info.selection) (ledger.selections??=[]).push(info.selection);
    }
    if (info.stopped) ledger.stopped=true;
    result.single={answers:info.answers,clarify:info.clarify,followUp:!!info.followUp,recordDispute:!!info.recordDispute,
      stopped:!!info.stopped,choice:info.selection,possibleAnswer:info.possibleAnswer,
      ...(mission?{situation:info.situation,answeringConcern:!!info.answeringConcern,closing:!!info.closing}:{})};
  }
  return {read,commit};
}
module.exports={createReader,instruction,grammar,context};
