"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const {withSupplement}=require("../studio/prompt-modules");
const {applyHearing}=require("./hearing");
const {workMemory}=require("./work-memory");
const {formsOf,criteriaOf,offerNotesOf,renderOffer,noRepeat,scopeOf,independentAnswer,answerWithoutRedirect,claimsExternalWork}=require("./wording");
const {configuredContactScopes,directContact,contactConsent,materialConsent,playedContactOffer,declinedContact,allContactRefusal,
  contextualPhoneRefusal,contactQuestion,clearAssent,sameContactAudio,sameConsentAudio}=require("./contact-scope");
const {heardRequest,lastQuestion}=require("./intent");
const contactPermission=Symbol("已核对的联系渠道");
const scopeKey=({turn,type,subject})=>JSON.stringify([turn,type,subject]);
const concise=(value,max=48)=>typeof value==="string" && value.trim()===value &&
  /[\p{L}\p{N}]/u.test(value) && value.length<=max && !/[<>\p{C}]/u.test(value);
const quote=(value,text)=>concise(value) && text.includes(value);
const uncertain=step=>["推断","未知","冲突"].includes(step.certainty);
const asMarks=plan=>Array.isArray(plan.marks?.[0])?plan.marks:plan.marks?.length?[plan.marks]:[];
const isOffer=p=>!!(p.ask || p.needsReview || p.move==="offer");
const clauses=text=>(text??"").normalize("NFKC").split(/[\p{P}\n]+/u)
  .map(part=>part.replace(/\s+/gu,"")).filter(Boolean);

// 复核超时时，纯告别仍可结束本通。含问句、后续事项或否定的发言不从这里收口。
function explicitFarewell(text) {
  if (/[?？]/u.test(text)) return false;
  const parts=clauses(text);
  const farewell=/^(?:那|好(?:的|了)?|谢谢(?:您|你)?|嗯|啊)*(?:再见|拜拜|(?:我)?(?:先)?挂(?:电话)?(?:了|吧)|(?:就)?先聊到这(?:里|儿))(?:啊|吧|啦)?$/u;
  return parts.length>0 && farewell.test(parts.at(-1)) &&
    parts.slice(0,-1).every(part=>/^(?:嗯|啊|好(?:的|了)?|谢谢(?:您|你)?)$/u.test(part));
}

// 整通结束须有独立依据。对电话等单项的否定不能代替告别。
function explicitCloseClause(text) {
  return allContactRefusal(text) || clauses(text).some(part=>
    explicitFarewell(part) || /^(?:今天|这次|这会儿|现在|暂时|我们|我|那就|那|先)*(?:不(?:想|用|要|准备|和你|跟你|和您|跟您)?(?:再|继续)?(?:聊(?:天|下去)?|说(?:下去|话)?)(?:了|吧|啊)?|(?:就)?到这(?:里|儿)(?:吧|了)?|没有(?:别的|其他|其它)问题(?:了)?|(?:不|别|不用|不要)再(?:跟我|给我)?联系(?:我|了)?)(?:谢谢)?$/u.test(part));
}

// 客户把两个渠道放在一起拒绝时，不能被拆成对单个渠道的许可或补位机会。
function refusesBothChannels(text) {
  return text.normalize("NFKC").split(/[，,。！!；;]/u).some(part=>
    /^(?:请|麻烦|以后|今后|暂时)*(?:电话(?:和|与|、|或|跟)微信|微信(?:和|与|、|或|跟)电话)(?:都|也|一律)?(?:别|不要|不用|不必|不接受)(?:再|联系|打扰|打|加|我|了|吧|谢谢)*$/u.test(part.trim()));
}

function distinctNeed(text,declined,values) {
  const other=text.split(declined);
  const cited=values.flat().find(value=>other.some(part=>quote(value,part)) && !explicitCloseClause(value) &&
    !/^(?:(?:那|就|先|也|暂时|[您你])*)(?:不用|别|不要|不必|不想)(?:再|继续)?(?:问|查|算|发|说|看|办)/u.test(value));
  if (cited) return cited;
  // 兼容旧决策只有收口引文，未单列需求的情况，限另一完整分句明确发起请求。
  return text.split(/[，,。！!；;、]/u).map(part=>part.trim()).find(part=>
    concise(part) && other.some(rest=>quote(part,rest)) &&
    /^(?:(?:那|不过|但是|但|还是|麻烦|请|劳烦|[您你]|先|再|帮我|给我))+(?:问|查|看看|核实|确认|算|说明|介绍|说下|说一下|发)[^。！!]{2,}$/u.test(part));
}

// 只共享一小段字样不足以证明肯否相同。收口依据必须在同一原声片段的两路结果中都是完整分句。
function sharedUtterance(excerpt,differences) {
  if (!concise(excerpt)) return false;
  const cited=clauses(excerpt);
  if (!cited.length) return false;
  const contains=text=>{
    const parts=clauses(text);
    return parts.some((_,i)=>cited.every((part,j)=>part===parts[i+j]));
  };
  return differences.some(part=>contains(part.正式片段)) &&
    differences.every(part=>!contains(part.正式片段) || contains(part.复听片段));
}

// 行动所依赖的文本整段只出现在一路识别时，不从该分歧推定客户提出了新请求。
// 共享原话仅用于排除完全不同的说法，具体事项和肯否仍需本轮业务决策核对。
function actionQuoteConsistent(words,differences) {
  if (!words) return true;
  const value=clauses(words).join("");
  const spans=Array.from(value,(_,i)=>value.slice(i,i+3)).filter(s=>s.length===3);
  return differences.every(({正式片段,复听片段})=>{
    const primary=clauses(正式片段).join(""),local=clauses(复听片段).join("");
    if (!primary || !value.includes(primary) && !primary.includes(value)) return true;
    return !!local && (local.includes(value) || spans.some(span=>primary.includes(span) && local.includes(span)));
  });
}

// 只用于收口。比较整段，保留问号、否定、对象和补充诉求。
function equivalentForClosing(differences) {
  const speech=text=>text.normalize("NFKC").replace(/[\p{P}\s]/gu,"")
    .replace(/^[嗯呃额啊哦唔唉哎]+/u,"").replace(/^那(?=[没不就可好算])/u,"")
    .replace(/(?<=[您你])就(?=不要|不用|别)/gu,"")
    .replace(/(?:好的?|嗯|哈|啊|哎|唉)*(再见|拜拜|(?:我)?(?:先)?挂(?:电话)?(?:了|吧))[啊嗯呃哦哈呀唔]*$/u,"$1")
    .replace(/(?:谢谢[您你]?|多谢)$/u,"").replace(/[啊呀]$/u,"").replace(/了$/u,"");
  return differences.length>0 && differences.every(({正式片段,复听片段})=>{
    if (typeof 正式片段!=="string" || typeof 复听片段!=="string" || /[?？]/u.test(正式片段+复听片段)) return false;
    const a=speech(正式片段);
    return a.length>=2 && a===speech(复听片段);
  });
}

function dialogueGuidance(role) {
  const refs=role.参考话术.split(/\r?\n/u);
  const i=refs.findIndex(line=>line.trim()===prompt("heading"));
  return i<0?role:Object.freeze({...role,参考话术:refs.slice(0,i).join("\n").trim()});
}

function changesFor(plan,step) {
  if (plan.warning || plan.action==="fragment" || plan.move==="verify" &&
      (step.action!=="verify" || step.hearingConflict)) return;
  if (uncertain(step)) return Object.fromEntries(Object.entries(step.delta??{}).filter(([key,value])=>
    /^F\d+$/u.test(key) && value===null));
  return step.delta;
}

// 原话必须属于仍可引用的客户轮。收尾前、听辨存疑或已撤销的旧记录不能单独推动新动作。
function supported(value,input,step={}) {
  if (quote(value,input.客户本句)) return true;
  const boundary=input.拟收口客户轮??input.历史收口边界??0;
  const excluded=input.独立记录?.需求?.filter(item=>item.status!=="有效" || item.id===step.replace ||
    item.id===step.cancel && quote(step.cancelQuote,input.客户本句))??[];
  return input.通话.filter(([who])=>who==="客户").some(([,text],i)=>i+1>boundary &&
    !input.含义未核实轮次?.includes(i+1) && quote(value,text) &&
    !excluded.some(item=>item.turn===i+1 && (item.quote.includes(value) || value.includes(item.quote))));
}

// 决策超时和主稿就绪两件事都发生后才停止核对。待核的明确行动最多多等 500 毫秒，
// 时间都从同一次决策发起时起算。客户打断仍可即时撤销。
function decisionDeadline(drafting,allowExtra) {
  const deadline=AbortSignal.timeout(1750);
  if (!drafting || drafting.aborted) return deadline;
  const extra=allowExtra?AbortSignal.timeout(2250):deadline;
  const budget=new AbortController();
  function expire() {
    if (drafting.aborted && (drafting.reason===true?extra:deadline).aborted) budget.abort();
  }
  deadline.addEventListener("abort",expire,{once:true});
  if (extra!==deadline) extra.addEventListener("abort",expire,{once:true});
  drafting.addEventListener("abort",expire,{once:true});
  return budget.signal;
}

// 许可只取自已完成问答核验的 positions。scope 仅供分组和防重，不具备授权能力。
function mandate(thread,guidance,replay) {
  const forms=formsOf(guidance.参考话术);
  const contactScopes=configuredContactScopes(guidance.参考话术,forms);
  const criteria=criteriaOf(guidance.参考话术,forms);
  const offerNotes=offerNotesOf(guidance.参考话术,criteria);
  const actionChannels=new Map();
  for (const [channel,action] of contactScopes) {
    const channels=actionChannels.get(action)??[];
    channels.push(channel);
    actionChannels.set(action,channels);
  }
  const actionCriteria=criteria.size?Object.fromEntries([...criteria].map(([name,list])=>[name,Object.fromEntries(list)])):undefined;
  const hints=guidance.参考话术.split(prompt("heading"))[1]?.split(/\n## /u)[0]?.trim();
  const memory=workMemory(thread,replay?.memory);
  const needs=new Map(replay?.needs),asked=new Map(replay?.asked),scopes=new Map(replay?.scopes);
  let pendingAsk=replay?.pendingAsk,judgment=replay?.judgment,verifiedStop=replay?.verifiedStop;
  const closingVerified=turn=>verifiedStop && turn>=verifiedStop;
  function classification(value,text,fromDraft=false) {
    if (!Array.isArray(value) || value.length!==3) return;
    const [name,kind,words]=value;
    // 行动应有本轮原话支持。已有的历史需求只用于解释本轮的对象。
    if (!quote(words,text) || words.length<3) return;
    if (criteria.get(name)?.has(kind)) return {name,kind,words};
    // 拟答偶尔把分类名也填到操作栏。全岗位仅有一个操作使用该分类时才恢复。
    if (!fromDraft || name!==kind) return;
    const matches=[...criteria].filter(([,list])=>list.has(kind));
    if (matches.length===1) return {name:matches[0][0],kind,words};
  }
  function refusalChannel(words,askedQuestion) {
    const named=declinedContact(contactScopes,words);
    if (named || !askedQuestion || typeof words!=="string") return named;
    if (/^(?:嗯[，,]?)?(?:不用(?:了)?|不需要(?:了)?|不方便|别(?:了)?)[。！!，,]?$/u.test(words.trim()))
      return playedContactOffer(contactScopes,askedQuestion)?.channel;
  }
  function verifiedAllRefusal(step,input) {
    return contactScopes.size>0 && !step.hearingConflict && quote(step.declined,input.客户本句) &&
      allContactRefusal(step.declined);
  }
  function differentChannel(action,declined) {
    const channels=actionChannels.get(action);
    return !!declined && channels?.length===1 && channels[0]!==declined;
  }
  function declinedOnlyLastQuestion(input,original) {
    if (!contactScopes.size || !asMarks(original).some(([kind])=>kind==="答拒") ||
        !/^(?:(?:嗯|哦)[，,]?)?(?:暂时|先)?(?:不用|不需要|不必)(?:了)?[。！!]?$/u.test(input.客户本句.trim())) return false;
    const spoken=lastQuestion(input);
    if (!spoken || input.与我方重叠 || input.续说) return false;
    const last=spoken.trim().split(/[。！!；;]/u).at(-1);
    return !/(?:继续聊|继续说|今天先到|(?:还有|还想|还要)(?:没有|没有别的|别的|其他|什么)?(?:想|要)?(?:问|了解|说|补充|问题))/u.test(last) &&
      playedContactOffer(contactScopes,spoken)?.channel!=="顾问电话";
  }
  function independentAction(source,step,input,words) {
    const selfService=[step.selfService,source.selfService].filter(value=>quote(value,input.客户本句));
    return selfService.every(value=>input.客户本句.split(value).some(part=>quote(words,part)));
  }
  function canChooseContactChannel(source,step,input,draftAction) {
    if (!isOffer(source) || source.warning || step.needsDraftOffer || step.declined || step.hearingConflict ||
        step.unboundPermission || step.playedPermission ||
        input.与我方重叠 || input.续说?.曾重叠 || input.拟收口客户轮 || input.已播征询 ||
        input.本轮动作?.上次征询待核 ||
        asMarks(source).some(([kind])=>["授权","答允","拒绝","答拒","撤回"].includes(kind))) return false;
    const draftChannels=actionChannels.get(draftAction);
    if (draftChannels?.length!==1 || !differentChannel(step.action,draftChannels[0])) return false;
    const spokenChannel=playedContactOffer(contactScopes,heardRequest(source))?.channel;
    const selectedChannel=playedContactOffer(contactScopes,forms.get(step.action))?.channel;
    if (selectedChannel && selectedChannel===draftChannels[0]) return false;
    return spokenChannel?spokenChannel===draftChannels[0]:scopeOf(source,forms)===draftAction;
  }
  function qualifiedAction(source,step,input) {
    if (!criteria.has(step.action) || step.certainty!=="明确" || step.permission || step.gap ||
        step.actionQuoteConsistent===false) return false;
    const a=classification(step.actionEvidence,input.客户本句),b=classification(source.actionEvidence,input.客户本句,true);
    if (a?.name!==step.action || !quote(step.basis,input.客户本句) ||
        !(step.basis.includes(a.words) || a.words.includes(step.basis))) return false;
    // 客户自行处理的表态不能充当求助依据。另有明确请求时，两段原话须能分开定位。
    if (!independentAction(source,step,input,a.words)) return false;
    // 主稿只在答疑时可以省略行动字段。若它已给出另一项判断、发出征询或主动核实，仍核对两份依据。
    if (source.actionEvidence===undefined && !source.warning && source.action==="reply" &&
        !isOffer(source) && !["verify","confirm"].includes(source.move) && !step.needsDraftOffer) return true;
    if (step.needsDraftOffer && !isOffer(source)) return false;
    if (!b || a.kind!==b.kind || !(a.words.includes(b.words) || b.words.includes(a.words))) return false;
    // 两路各自确认同一件事时，按独立岗位决策选择联系渠道，仍使用该渠道已配置的问句。
    return b.name===step.action || canChooseContactChannel(source,step,input,b.name);
  }
  function waitsForAction(draft,input) {
    if (!criteria.size || !draft || draft.warning || input.与我方重叠 || input.拟收口客户轮) return false;
    if (contactScopes.size && draft.action==="end") return true;
    const marks=asMarks(draft);
    if (marks.some(([kind])=>["拒绝","撤回","答拒"].includes(kind))) return false;
    if (input.本轮动作?.可核实微信资料 || directContact(contactScopes,input.客户本句,input.通话) ||
        contactConsent(contactScopes,input.客户本句,lastQuestion(input))) return true;
    if (!input.已播征询 && forms.has(draft.scope) && !isOffer(draft) &&
        marks.some(([kind,words])=>kind==="授权" && quote(words,input.客户本句))) return true;
    if (draft.action!=="reply" || ["verify","confirm"].includes(draft.move) || input.已播征询 ||
        input.本轮动作?.上次征询待核 || marks.some(([kind])=>["授权","答允"].includes(kind))) return false;
    const proof=classification(draft.actionEvidence,input.客户本句,true);
    return !!(proof && !asked.has(proof.name) &&
      !input.独立记录?.授权与拒绝?.some(right=>right.scope===proof.name && right.status==="有依据"));
  }
  function ledger(positions) {
    const rights=[],limits=[];
    for (const p of positions) {
      const scope=scopes.get(scopeKey(p));
      const item={turn:p.turn,type:p.type,subject:p.subject,source:p.source,scope,...(p.purpose?{purpose:p.purpose}:{})};
      if (["授权","拒绝","撤回"].includes(p.type)) {
        // 范围不明的拒绝或撤回可令旧许可待核。新授权不能改写其他渠道或已经终止的许可。
        for (const r of rights) {
          if ((r.type!=="授权" && !contactScopes.has(r.scope)) || r.turn>=p.turn || r.status==="已更新") continue;
          if (scope && scope===r.scope) r.status="已更新";
          else if (r.type==="授权" && p.type!=="授权" && (!scope || !r.scope)) r.status="待核";
        }
        rights.push({...item,status:scope?"有依据":"范围待核"});
      } else if (["暂缓","排除","条件","偏好","重选","纠正需求","纠正事实","确认"].includes(p.type)) limits.push(item);
    }
    return {...(judgment?{本轮判断:{...judgment}}:{}),
      需求:[...needs.values()].map(r=>({...r})),限制与确认:limits,授权与拒绝:rights,
      已问范围:[...asked].map(([scope,text])=>[scope,text])};
  }
  function project(view,positions) {
    const state=ledger(positions);
    return {...memory.project(view),独立记录:Object.fromEntries(Object.entries(state).filter(([,v])=>!Array.isArray(v) || v.length))};
  }
  function commit(plan,turn,text,positions,heardScope,step) {
    const delta=changesFor(plan,step);
    memory.commit({...plan,delta},turn,text);
    pendingAsk=undefined;
    if (plan.action==="fragment") return;
    // 判断只描述它的依据，不能当作新增事实、外部回执或授权。缺少客资时保留未知。
    const gap=plan.permissionGap??step.gap;
    judgment={turn,certainty:plan.warning?"未知":plan.move==="verify" || plan.permissionGap?"冲突":step.certainty??"未知",
      ...(step.evidence?{basis:step.evidence}:{}),...(gap?{gap}:{})};
    if (!plan.warning && plan.action==="end" && step.verifiedStop) verifiedStop=turn;
    if (!plan.warning && plan.action==="reply" && plan.move!=="verify") verifiedStop=undefined;
    if (plan.warning || plan.move==="verify") return;
    const {replace,cancel,cancelQuote}=step;
    const scope=scopeOf(plan,forms);
    // 模型的解释不能当引文。任务确有本轮来源时可以直接保留完整原话。
    if (plan.ask) pendingAsk={scope,text:plan.text};
    const bound=positions.filter(p=>p.turn===turn && ["授权","拒绝","撤回"].includes(p.type));
    const declined=quote(step.declined,text)?step.declinedChannel??declinedContact(contactScopes,step.declined):undefined;
    for (const entry of bound) {
      if (entry.type==="授权" && plan[contactPermission] &&
          (quote(entry.subject,text) || plan.playedContact && entry.question===plan.playedContact ||
            plan.playedMaterial && entry.subject===plan.playedMaterial.played && entry.purpose===plan.playedMaterial.purpose))
        scopes.set(scopeKey(entry),plan[contactPermission]);
      else if (["拒绝","撤回"].includes(entry.type) && declined && quote(entry.subject,step.declined))
        scopes.set(scopeKey(entry),declined);
      else if (entry.question && heardScope) {
        const channel=playedContactOffer(contactScopes,entry.subject)?.channel;
        if (channel && contactScopes.get(channel)===heardScope) scopes.set(scopeKey(entry),channel);
      }
    }
    if (bound.length===1) {
      const entry=bound[0];
      // 客户主动请求时没有完播问句可供绑定。仅在两个判断都将同一段正式原话指向同一个岗位操作时归类。
      const channelNamed=contactScopes.size && /微信|电话|回电|来电/u.test(entry.subject);
      const direct=entry.type==="授权" && !plan.ask && !channelNamed && forms.has(step.scope) &&
        plan.scope===step.scope && step.permission?.includes(entry.subject) && quote(entry.subject,text);
      const topic=entry.question?heardScope:direct?step.scope:plan.ask?undefined:scope;
      if (topic && !scopes.has(scopeKey(entry))) scopes.set(scopeKey(entry),topic);
    }
    if (uncertain(step) || step.action==="error") return;
    const incoming=Array.isArray(step.need)?step.need:[step.need];
    const quotes=[...new Set(incoming.filter(q=>quote(q,text)))].slice(0,8);
    if (!quotes.length && step.need===undefined && !replace && !bound.length && !plan.permissionGap &&
        (plan.items?.length || quote(plan.basis,text)) && concise(text)) quotes.push(text);
    if (needs.get(cancel)?.status==="有效" && cancel!==replace && quote(cancelQuote,text))
      needs.set(cancel,{...needs.get(cancel),status:"已取消",until:turn,reason:cancelQuote});
    // 多项并列需求独立编号。不能用不完整的替代内容批量覆盖旧记录。
    if (replace && (quotes.length!==1 || needs.get(replace)?.status!=="有效")) return;
    for (const [i,need] of quotes.entries()) {
      if ([...needs.values()].some(n=>n.status==="有效" && n.quote===need)) continue;
      if (replace) needs.set(replace,{...needs.get(replace),status:"已修订",until:turn});
      const id="N"+turn+(i?"."+(i+1):"");
      needs.set(id,{id,turn,quote:need,status:"有效"});
    }
  }
  function played(text,heard) {
    if (pendingAsk && pendingAsk.text===text && heard?.ask) {
      heard.scope=pendingAsk.scope;
      asked.set(pendingAsk.scope??heard.ask,heard.ask);
    }
    pendingAsk=undefined;
  }
  function playedMaterial(input) {
    if (input.与我方重叠 || input.续说 || input.拟收口客户轮) return;
    const prior=input.通话.at(-1);
    if (prior?.[0]==="我方") return materialConsent(contactScopes,input.客户本句,prior[1]);
  }
  async function choose(services,view,hearing,signal,drafting) {
    const evidence=await hearing;
    signal?.throwIfAborted();
    const differences=evidence?.available===true?evidence.differences??[]:[];
    const disagreement=differences.length>0;
    const equivalentClose=equivalentForClosing(differences);
    // 拟答的本轮动作、参考回答和已生成的待办摘要会暗示另一套 JSON 动作，不送入决策请求。
    const {工作目标,工作边界,应答要求}=guidance;
    const {通话,客户本句,与我方重叠,识别修订,拟收口客户轮,历史收口边界,含义未核实轮次,独立记录,工作记忆,客户仍在等,已播征询}=view;
    const material=view.本轮动作?.可核实微信资料;
    const channelConsent=material || !与我方重叠 && !拟收口客户轮 &&
      contactConsent(contactScopes,客户本句,view.本轮动作?.可绑定短答的单问);
    const input={工作目标,工作边界,可选操作:[...forms.keys()],行动依据:actionCriteria,
      通话,独立记录,工作记忆,客户仍在等,已播征询,拟收口客户轮,历史收口边界,含义未核实轮次,与我方重叠,识别修订,
      复听差异:evidence?.available?evidence.differences:undefined,客户本句,
      ...(channelConsent?{可核实渠道征询:channelConsent.question}:{}),...(material?{可核实微信资料:material}:{}),
      岗位决策:hints||{应答要求,核对:prompt("review")},...(已播征询?{许可核对:prompt("checkPermission")}:{})};
    const timeout=decisionDeadline(drafting,criteria.size>0);
    let result;
    try {
      const instructions=withSupplement(prompt("protocol")+(actionCriteria?"\n"+prompt("classifiedPlan"):""),
        services.promptSnapshot,"decision");
      result=await services.generate("plan","",input,signal?AbortSignal.any([signal,timeout]):timeout,null,instructions);
      timeout.throwIfAborted();
    } catch (error) {
      signal?.throwIfAborted();
      // 只有复听与终稿相符且没有重叠、改稿时，才允许独立核验已生成的征询，不补造新操作。
      return {action:"error",hearingConflict:disagreement,equivalentClose,
        agreed:evidence?.available===true && !disagreement && !与我方重叠 && !识别修订?.length};
    }
    signal?.throwIfAborted();
    if (!result || typeof result.action!=="string") return {action:"error",hearingConflict:disagreement,equivalentClose};
    const {need,delta,cancel,cancelQuote,replace,basis,help}=result;
    // 有时把字段名 permission 同时填进 action。按不新增操作处理，不能据此登记许可。
    const action=result.action==="permission" && !forms.has(result.action) && quote(result.permission,客户本句)?
      "keep":result.action;
    const excerpt=result.quote||basis||result.permission;
    // 收口和澄清可以忽略识别停顿标点，不能略掉否定、对象、条件。新增操作仍严格逐字核对。
    const compact=s=>s.replace(/[，。！？、\s]/gu,"");
    const cited=concise(excerpt) && quote(compact(excerpt),compact(view.客户本句));
    if (action!=="keep" && !(action==="allow" && !forms.size) && !forms.has(action) &&
        (!["stop","status","apology","verify","active","answerEnd"].includes(action)
        || !cited)) {
      // 模型引用的是上文，不能登记新的拒绝。仅在对话确已进入核实后的收口时允许沿用原意图。
      if (action==="stop" && disagreement && closingVerified(拟收口客户轮) && result.certainty==="明确" &&
          !need && !replace && !cancel && 通话.some(([who,text])=>who==="客户" && quote(excerpt,text)))
        return {action:"keep",certainty:"明确",hearingConflict:true};
      return {action:"error",hearingConflict:disagreement,equivalentClose};
    }
    const fullPermission=result.permission===客户本句;
    const supportedChannel=channelConsent && (!material || fullPermission &&
      (result.scope===undefined || result.scope===contactScopes.get(material.channel))) && (result.playedPermission===channelConsent.question ||
      result.playedPermission===undefined && quote(result.permission,客户本句) &&
      result.scope===contactScopes.get(channelConsent.channel));
    const playedPermission=supportedChannel?channelConsent.question:undefined;
    const evidenceQuote=playedPermission?客户本句:supported(excerpt,view)?excerpt:cited?客户本句.slice(0,48):undefined;
    const certainty=result.certainty===undefined?undefined:["明确","推断","冲突"].includes(result.certainty) &&
      evidenceQuote?result.certainty:"未知";
    const mayCloseFromCurrent=(["stop","status","apology","answerEnd"].includes(action) ||
      action==="keep" && quote(result.permission,客户本句)) && certainty==="明确";
    const closesSame=action==="stop"?equivalentClose:sharedUtterance(excerpt,differences);
    const hearingConflict=disagreement && (action==="verify" || !mayCloseFromCurrent || !cited || !closesSame);
    const refused=quote(result.declined,客户本句)?result.declined:
      (["stop","answerEnd"].includes(action) && cited || action==="keep" && (need || result.answerBasis)) &&
      clauses(客户本句).find(part=>quote(part,客户本句) &&
        (declinedContact(contactScopes,part) || contextualPhoneRefusal(contactScopes,part,通话)));
    const declined=refused||undefined;
    const declinedChannel=declined && (refusalChannel(declined,已播征询) || contextualPhoneRefusal(contactScopes,declined,通话));
    const remaining=declinedChannel && !explicitCloseClause(客户本句) &&
      distinctNeed(客户本句,declined,[need,result.answerBasis,basis]);
    const scopedConflict=!!remaining && disagreement &&
      !(sharedUtterance(declined,differences) && sharedUtterance(remaining,differences));
    const scopedContinuation=remaining && !["推断","冲突"].includes(certainty) && !scopedConflict?remaining:undefined;
    const classified=classification(result.actionEvidence,客户本句);
    const proof=action==="keep" && certainty==="明确" && !result.permission && !result.declined && !result.gap && classified;
    // 决策已经确认原话符合岗位依据、但选择保留答疑时，只在拟答也用同一份证据征询的情况下合并。
    return {action:proof?.name??action,need:scopedContinuation?need??remaining:need,delta,cancel,cancelQuote,replace,basis:proof?.words??basis,help,certainty,
      hearingConflict,equivalentClose,evidence:evidenceQuote,needsDraftOffer:!!proof,scopedContinuation,scopedConflict,
      actionEvidence:result.actionEvidence,
      actionQuoteConsistent:actionQuoteConsistent(classified?.words,differences),
      selfService:quote(result.selfService,客户本句)?result.selfService:undefined,
      verifiedStop:action==="stop" && evidence?.available===true && certainty==="明确" && cited && (!hearingConflict || equivalentClose),
      gap:concise(result.gap,24)?result.gap:undefined,
      answerBasis:(!certainty || certainty==="明确") && quote(result.answerBasis,客户本句)?result.answerBasis:undefined,
      // 单独摘录答疑原话，可用来收束本轮答复，不能代替动作或授权依据。
      focusBasis:action==="keep" && result.certainty==="明确" && quote(result.answerBasis,客户本句),
      permission:quote(result.permission,客户本句)?result.permission:undefined,
      unboundPermission:concise(result.permission) && !quote(result.permission,客户本句),
      playedPermission,
      playedContactAudio:!!channelConsent && (sameConsentAudio(differences,客户本句) ||
        material && sameContactAudio(differences,客户本句)),
      directContactAudio:sameContactAudio(differences,result.permission),
      scope:action==="keep" && certainty==="明确" && forms.has(result.scope)?result.scope:undefined,
      declined,declinedChannel};
  }
  // 允许保留已经核过的独立答疑，操作陈述不能从无回执的拟答中穿过。
  function withoutPromise(source,step,input,closing,validate) {
    if (!source.closingReply && source.action!=="reply" || source.warning || source.move==="verify") return source;
    const text=source.closingReply?source.text.slice(0,-closing.length):source.text;
    const marks=asMarks(source);
    const granted=marks.some(([kind])=>kind==="授权" || kind==="答允" && input.已播征询);
    // 记录客户的偏好或限制时，只要独立决策确认本句是在求解且主稿引用真实资料，就保留答疑。
    // 已有征询、许可或条件确认的轮次继续核对外部办理，不把这些分支当成资料答疑放行。
    const statedConcern=isOffer(source) && step.action==="keep" && !uncertain(step) &&
      quote(step.basis,input.客户本句) && step.basis===source.basis && !Object.keys(step.delta??{}).length &&
      marks.some(([kind,words])=>["条件","偏好"].includes(kind) && quote(words,step.basis));
    const facts=(step.answerBasis || statedConcern) && source.citedAnswer && !step.permission && !step.declined && !granted &&
      !input.已播征询 && !input.本轮动作?.上次征询待核 && !source.closingReply &&
      !["confirm","verify"].includes(source.move) && !marks.some(([kind])=>["答允","答拒","拒绝","撤回"].includes(kind));
    if (facts && independentAnswer({...source,groundedAnswer:true})) return {...source,groundedAnswer:true};
    if (isOffer(source)) return source;
    // 表态标记与外部动作承诺分别核对。客户同意、正文用句号或模型漏填已答均不能改变收口动作。
    if (!claimsExternalWork(text)) return source;
    const sentences=text.match(/[^。！？!?]+[。！？!?]?/gu)??[];
    const firstClaim=sentences.findIndex(claimsExternalWork);
    const kept=sentences.slice(0,Math.max(0,firstClaim)).join("").trim();
    const question=sentences.at(-1)?.trim()??"";
    const canKeepQuestion=["confirm","clarify"].includes(source.move) &&
      /^[^？?]+[？?]$/u.test(question) && !claimsExternalWork(question);
    const ending=source.closingReply || !canKeepQuestion && granted &&
      clearAssent(input.客户本句) && quote(step.permission,input.客户本句);
    const note=prompt("noReceipt");
    const partial={...source,action:ending?(kept?"answerEnd":"end"):"reply",ask:undefined,needsReview:false,
      move:canKeepQuestion?source.move:undefined,text:kept+(canKeepQuestion?question:""),reason:note,
      style:source.style && {...source.style,pause:0},
      // 截断后无法证明原稿声称已答的事项确已交付。
      items:source.items?.map(([topic])=>[topic,"待"]),answered:[]};
    if (partial.text && !validate(partial)) return ending?{...partial,action:"end",text:kept+closing}:partial;
    return {action:ending?"end":"reply",text:ending?closing:prompt("acknowledge"),
      move:undefined,reason:note,progress:note,info:note,pending:ending?"暂无":source.pending,
      items:partial.items,scope:source.scope,marks};
  }

  function keepScopedRequest(original,step,input,validate) {
    const marks=asMarks(original).filter(([kind,words])=>["条件","确认","偏好"].includes(kind) &&
      quote(words,input.客户本句));
    marks.push(["拒绝",step.declined]);
    // 只保留本通可提供的普通答疑或必要澄清。拟答即使想转介，也不能覆盖已核实的拒绝。
    const safe=original.action==="reply" && !original.warning && !isOffer(original) &&
      !["confirm","verify"].includes(original.move) &&
      !/(?:再见|拜拜|先不打扰|先挂|就到这|(?:顾问|销售|门店|我)(?:这边|会|稍后|来|再|给|让|请|安排|帮|您|你|的){0,10}(?:打(?:个)?电话|回电|电话联系|联系[您你]|加[您你]微信)|(?:方便|愿意|可以|要不要|能不能)[^。！？?!]{0,20}(?:电话|回电|加(?:您|你)?微信))/u.test(original.text);
    const reason=prompt("scopedContinuation");
    const topic=concise(step.help,24)?step.help:step.scopedContinuation;
    const items=original.items??[];
    const previous=new Set(input.客户仍在等?.map(([,name])=>name));
    const current=items.some(([name])=>!previous.has(name) || name.includes(topic) || topic.includes(name));
    const tracked=current?items:[[topic,"待"],...items.slice(0,7)];
    const plan=safe?{...original,marks,reason,items:tracked}:undefined;
    if (plan && !validate(plan)) return plan;
    return {action:"reply",text:prompt("continueRequest"),marks,reason,progress:step.scopedContinuation,
      pending:step.scopedContinuation,items:[[topic,"待"]],info:reason};
  }

  // 确认普通事实与许可分开。只有实播征询或双方都能指认的开场许可问题才核对简答授权。
  function accepts(plan,input,step) {
    return asMarks(plan).some(([kind,words])=>kind==="授权" || kind==="答允" &&
      (input.已播征询 || input.开场单问 && step.permission && quote(words,input.开场单问)));
  }
  function verifiedContact(original,step,input,closing,validate) {
    if (!contactScopes.size || step.action!=="keep" || step.certainty!=="明确" || step.gap ||
        input.与我方重叠 || input.拟收口客户轮 || ["fragment","wait"].includes(original.action) ||
        original.move==="verify") return;
    const material=input.本轮动作?.可核实微信资料;
    const played=!input.续说 && step.playedPermission && step.playedContactAudio &&
      (!material || !original.scope || original.scope===contactScopes.get(material.channel)) &&
      asMarks(original).some(([kind])=>kind==="答允") && !asMarks(original).some(([kind])=>kind==="答拒") &&
      (material || contactConsent(contactScopes,input.客户本句,lastQuestion(input)));
    const matched=played && played.question===step.playedPermission?played:undefined;
    const direct=quote(step.permission,input.客户本句) && (step.directContactAudio??!step.hearingConflict)?
      directContact(contactScopes,step.permission,input.通话):undefined;
    const channel=matched?.channel??direct;
    if (!channel) return;
    // 对实播征询的简答直接保留本轮原声，不能借模型回引的一条旧肯定作这次许可的证据。
    const speech=matched?input.客户本句:step.permission;
    const denied=quote(step.declined,input.客户本句)?declinedContact(contactScopes,step.declined):undefined;
    const marks=asMarks(original).filter(([kind,words])=>
      ["拒绝","撤回","条件","偏好"].includes(kind) && quote(words,input.客户本句) &&
      (!speech.includes(words) || ["拒绝","撤回"].includes(kind) && denied && denied!==channel &&
        quote(words,step.declined) && declinedContact(contactScopes,words)===denied));
    if (marks.some(([kind,words])=>["拒绝","撤回"].includes(kind) &&
        declinedContact(contactScopes,words)===channel)) return;
    if (declinedContact(contactScopes,step.declined)===channel) return;
    // 许可和本轮新增诉求分别核对。转写没有问号时，仍允许用另一段正式原话确认客户还要继续聊。
    const remaining=!step.hearingConflict && distinctNeed(input.客户本句,speech,
      [step.answerBasis,step.need,step.basis]);
    const customerAsked=/[?？]/u.test(input.客户本句);
    const question=!remaining && channel==="门店微信" && original.move==="confirm" && contactQuestion(original.text);
    const answer=(remaining || customerAsked) && independentAnswer(original);
    const directAnswer=answer && !claimsExternalWork(answer)?answer:"";
    const clarification=remaining && original.action==="reply" && original.move==="clarify" &&
      !original.warning && !isOffer(original) && /^[^。！!?？]+[?？]$/u.test(original.text) && original.text;
    const ending=channel==="顾问电话" && !remaining && !directAnswer && !customerAsked;
    const acceptedMaterial=matched===material?material:undefined;
    const acknowledgement=acceptedMaterial?
      prompt("materialAcknowledged").replace("{{资料}}",acceptedMaterial.purpose):"";
    const followUp=directAnswer||clarification||(remaining && prompt("continueRequest"));
    const text=ending?closing:acknowledgement+(question||followUp||(!acknowledgement?prompt("acknowledge"):""));
    const plan={action:ending?"end":"reply",text,move:question?"confirm":!directAnswer && clarification?"clarify":undefined,
      marks:[...marks,matched?["答允"]:["授权",speech]],[contactPermission]:channel,
      ...(acceptedMaterial?{playedMaterial:acceptedMaterial}:matched?{playedContact:matched.played}:{}),
      ...(directAnswer?{items:original.items,answered:original.answered,sources:original.sources,
        customerQuote:original.customerQuote}:remaining?{items:[[remaining.slice(0,40),"待"]]}:{}),
      ...(remaining?{reason:"许可已核对，继续处理客户同轮提出的诉求"}:{}),progress:speech,
      pending:question || directAnswer?original.pending:ending?"暂无":remaining||speech,info:speech};
    if (!validate(plan)) return plan;
  }
  function resolve(draftReply,step,closing,input,validate) {
    if (step.scopedConflict) return applyHearing(draftReply,{action:"verify"},closing);
    // 刚拒绝的是上一问里的单项提议时，可以接住拒绝，避免把一句“不用”当成全通结束。
    if (step.action==="stop" && !step.hearingConflict && declinedOnlyLastQuestion(input,draftReply))
      return {action:"reply",text:prompt("acknowledge"),marks:[["答拒"]],progress:"只拒绝上一项提议",
        pending:"等待客户接话",info:"仅拒绝所问事项"};
    if (contactScopes.size && draftReply.action==="end" && step.action==="error" && !input.续说 &&
        (!step.hearingConflict || step.equivalentClose) && explicitFarewell(input.客户本句))
      return applyHearing(draftReply,{action:"stop"},closing);
    const contact=verifiedContact(draftReply,step,input,closing,validate);
    if (contact) return contact;
    if (input.本轮动作?.可核实微信资料 && !["stop","answerEnd","apology"].includes(step.action) &&
        (draftReply.move==="confirm" || asMarks(draftReply).some(([kind])=>["答允","授权"].includes(kind)))) {
      // 未核对的资料请求可以留待复核，不能带着拟答去确认号码或登记渠道许可。
      return applyHearing(draftReply,{action:"verify"},closing);
    }
    const qualified=qualifiedAction(draftReply,step,input);
    // 答允、答拒的引文只能来自真实单问或本次回答。模板和口头示例不是播放回执。
    const bound=asMarks(draftReply).filter(([kind,words])=>!["答允","答拒"].includes(kind) ||
      words===undefined || quote(words,input.客户本句) ||
      quote(words,input.本轮动作?.可绑定短答的单问||""));
    const unbound=bound.length!==asMarks(draftReply).length;
    const factOnly=input.开场单问 && !step.permission && bound.some(([kind,words])=>
      kind==="答允" && quote(words,input.开场单问));
    // 双方都识别为待征询的请求时，拟答中的直接授权标记不能把请求升级为已获许可。
    const ownRequest=qualified && !input.已播征询 && bound.some(([kind])=>kind==="授权");
    const acceptedMarks=ownRequest?bound.filter(([kind])=>kind!=="授权"):bound;
    const original=unbound || factOnly || ownRequest?{...draftReply,
      marks:factOnly?acceptedMarks.map(m=>m[0]==="答允"?["答允"]:m):acceptedMarks,
      ...(unbound?{progress:prompt("unbound"),reason:prompt("unbound")}:{})}:draftReply;
    let plan=select(original,step,closing,input,validate,qualified);
    if (step.scopedContinuation && !(differentChannel(step.action,step.declinedChannel) && qualified && isOffer(plan) &&
        scopeOf(plan,forms)===step.action)) return keepScopedRequest(original,step,input,validate);
    if (contactScopes.size && plan.action==="end" &&
        !(["stop","apology","status","answerEnd"].includes(step.action) && !uncertain(step)) &&
        !verifiedAllRefusal(step,input) &&
        !closingVerified(input.拟收口客户轮) &&
        !(input.已播征询 && !step.hearingConflict && step.certainty==="明确" &&
          quote(step.permission,input.客户本句) && accepts(plan,input,step))) {
      // 拟答的“暂无待办”或普通条件确认不能结束通话。只保留能独立核实的正文。
      const reason=prompt("closeWithoutEvidence");
      const text=plan.closingReply?
        independentAnswer({...plan,action:"reply",text:plan.text.slice(0,-closing.length)}):undefined;
      plan={...plan,action:"reply",closingReply:false,text:text||prompt("acknowledge"),move:undefined,
        ask:undefined,needsReview:false,reason,pending:reason,
        marks:asMarks(plan).filter(([kind])=>["条件","偏好","暂缓"].includes(kind)),
        items:text?plan.items:[],answered:text?plan.answered:[]};
    }
    if (criteria.size && plan.action==="end") {
      // 收口只结束当前交谈。范围明确的原话或实际播出的征询才支持更新既有拒绝与撤回记录。
      const marks=asMarks(plan);
      const scoped=marks.filter(([kind,words])=>{
        if (kind==="答拒") return !!input.已播征询;
        if (!["拒绝","撤回"].includes(kind)) return true;
        return quote(step.declined,input.客户本句) && quote(words,step.declined);
      });
      if (scoped.length!==marks.length) plan={...plan,marks:scoped};
    }
    // 任一路漏了授权，另一份判断不能补签。保留事实条件和客户原话，供评审核对具体缺项。
    if (!["stop","apology","status","error"].includes(step.action) &&
        (unbound || step.permission || accepts(original,input,step)) && !accepts(plan,input,step)) {
      const gap=prompt("permissionGap");
      return {...plan,permissionGap:gap,reason:gap,progress:gap};
    }
    return plan;
  }
  // 两路各自提出判断。只有本处可决定最终动作，授权仍由 intent 核对原话和实际播放凭证。
  function select(original,step,closing,input,validate,qualified) {
    const {action}=step;
    const scope=scopeOf(original,forms);
    const rights=input.独立记录?.授权与拒绝??[];
    const blocked=name=>!!name && (asked.has(name) || rights.some(r=>
      (r.scope===name || contactScopes.get(r.scope)===name) && r.status==="有依据"));
    const priorUnknown=[...asked.keys()].some(name=>!forms.has(name));
    const repeated=blocked(scope) || [...asked.values()].includes(original.ask);
    const marks=asMarks(original);
    const has=(...types)=>marks.some(m=>types.includes(m[0]));
    const approval=accepts(original,input,step);
    const deniedHere=quote(step.declined,input.客户本句)?
      step.declinedChannel??refusalChannel(step.declined,input.已播征询):undefined;
    const selectedChannels=actionChannels.get(action)??(!forms.has(action)?actionChannels.get(scope):undefined)??[];
    const currentDenials=new Set(clauses(input.客户本句).map(text=>declinedContact(contactScopes,text)).filter(Boolean));
    if (deniedHere) currentDenials.add(deniedHere);
    const deniedSelection=selectedChannels.some(channel=>currentDenials.has(channel));
    const refusal=has("拒绝","撤回","答拒") || !!step.declined || deniedSelection;
    const optionalNote=offerNotes.get(action)?.get(step.actionEvidence?.[1]);
    const stop=type=>({...applyHearing(original,{action:type},closing),
      marks:marks.filter(([kind])=>["拒绝","撤回","答拒","条件","确认","偏好","暂缓"].includes(kind))});
    const contactProposal=selectedChannels.length>0 || actionChannels.has(scope);
    const declinedEveryChannel=contactScopes.size>1 &&
      (currentDenials.size===contactScopes.size || refusesBothChannels(input.客户本句));
    if (contactProposal && !step.hearingConflict &&
        (verifiedAllRefusal(step,input) || allContactRefusal(input.客户本句) || declinedEveryChannel)) {
      const answer=step.answerBasis && independentAnswer(original);
      const stopped=stop("stop");
      if (answer && answer.length<=80)
        return {...stopped,text:answer+closing,closingReply:true,items:original.items,answered:original.answered};
      return stopped;
    }
    // 已经听清的拒绝仍然有效。补充若出现新请求、撤回或被明确判为需要核实，继续交由本轮判断。
    if (closingVerified(input.拟收口客户轮) && step.hearingConflict &&
        original.action==="end" && ["keep","stop"].includes(action) &&
        !approval && !step.permission && !step.need && !step.replace && !step.cancel &&
        step.certainty==="明确") return applyHearing(original,{action:"stop"},closing);
    const closingAction=original.action==="end" || ["stop","apology","status","answerEnd"].includes(action);
    const unresolvedEnd=step.hearingConflict && closingAction && (!step.equivalentClose || action==="verify");
    const verifyEnd=()=>({...applyHearing(original,{action:"verify"},closing),text:prompt("verifyEnd")});
    const noCloseIntent=contactScopes.size && action==="keep" && step.certainty!=="冲突" &&
      quote(step.evidence,input.客户本句) && !refusal && !approval && !step.permission;
    if (unresolvedEnd && action!=="error" && !noCloseIntent) return verifyEnd();
    if (contactScopes.size && step.hearingConflict && step.unboundPermission && action==="keep" && !refusal &&
        !input.拟收口客户轮) return applyHearing(original,{action:"verify"},closing);
    if (step.hearingConflict && approval && action!=="error" && action!=="stop")
      return applyHearing(original,{action:"verify"},closing);
    // 澄清听辨分歧时，不把仅主路听出的渠道或动作放进选项，引导客户认可一个原本没提出的要求。
    if (step.hearingConflict && original.move==="verify" && uncertain(step))
      return applyHearing(original,{action:"verify"},closing);
    if (action==="error") {
      // 故障不能让客户重复一条已被两路识别共同确认的请求。仅复用已过校验的本句单问。
      if (original.action==="fragment" || original.action==="wait") return original;
      // 未完成岗位决策时，不由拟答临时选择任何已配置的联系渠道。
      if (step.agreed && !marks.length && !original.warning && !input.已播征询 &&
          !input.本轮动作?.上次征询待核 && !input.拟收口客户轮 && !rights.length && !asked.size &&
          scope && !actionChannels.has(scope) && !repeated && original.ask===original.text &&
          quote(original.basis,input.客户本句)) return original;
      if (!original.warning && original.action==="reply" && !isOffer(original) && !marks.length &&
          original.move!=="confirm" && independentAnswer(original))
        return {...original,withdrawn:[],reason:prompt("answerOnly")};
      const safe=unresolvedEnd?verifyEnd():applyHearing(original,step,closing);
      return {...safe,info:"业务判断未完成",progress:"本轮需人工核对",
        warning:prompt("unavailable"),...(safe.move==="verify" && !unresolvedEnd?{text:prompt("retry")}:{})};
    }
    // 一致许可必须指向同一段客户原话。旧协议只保留已播单问的明确简答。
    const authorized=approval && !uncertain(step) && marks.every(([kind,words])=>
      kind==="授权"?step.permission?.includes(words):kind!=="答允" ||
      (!hints && step.certainty===undefined || !!step.permission));
    if (["stop","apology","status"].includes(action)) {
      if (action==="stop" && original.action==="end" && !original.closingReply && !approval) return original;
      return stop(action);
    }
    if (approval && !authorized) {
      if (refusal || original.action==="end") return stop("stop");
      if (isOffer(original)) return noRepeat(original,prompt("noPermission"));
      return applyHearing(original,{action:"verify"},closing);
    }
    const source=withoutPromise(original,step,input,closing,validate);
    if (action==="answerEnd") {
      if (approval) return stop("stop");
      if (source.action==="end") return source;
      const text=independentAnswer(source);
      if (text && text.length<=80) return {...source,text:text+closing,action:"end",closingReply:true,
        ask:undefined,needsReview:false,move:undefined,pending:"暂无"};
      return stop("stop");
    }
    if (source.action==="wait" || source.action==="fragment") return source;
    // 识别之外的细节即使待核，已有拒绝证据的收口仍可保留。
    if (source.action==="end" && refusal && action==="verify") return source;
    if (action==="verify") return source.move==="verify"?source:applyHearing(source,step,closing);
    if (source.move==="verify") return source;
    if (source.warning) {
      // 废稿的文字和副作用一律不用，只渲染已有两份原话证据的岗位征询。
      if (qualified && !approval && !refusal && !input.与我方重叠 && !input.已播征询 &&
          !input.本轮动作?.上次征询待核 && !input.拟收口客户轮 && !priorUnknown && !blocked(action)) {
        const ask=renderOffer(step,forms,{action:"reply",text:""},validate,optionalNote);
        if (ask) return {...ask,reason:prompt("offerOnly")};
      }
      return source;
    }
    if (action==="active" && !approval && !refusal && source.action==="end" && !source.closingReply)
      return applyHearing(source,step,closing);
    const offer=isOffer(source);
    const skip=reason=>offer?noRepeat(source,reason):source;
    const proposed=forms.has(action);
    if (criteria.size && (offer || proposed) &&
        !independentAction(source,step,input,qualified?step.actionEvidence[2]:undefined)) return skip(prompt("noDecision"));
    if (criteria.has(action) && !qualified) return skip(prompt("noDecision"));
    if (action==="keep" && !offer && !approval && !refusal && source.move!=="confirm" && !step.gap) {
      const currentQuestion=!uncertain(step) && !step.hearingConflict && quote(step.basis,input.客户本句) &&
        /^[^？?]+[？?]$/u.test(input.客户本句.trim());
      const answered=step.answerBasis && /[？?]/u.test(source.text)?independentAnswer(source):"";
      const canFocus=(step.answerBasis || step.focusBasis || currentQuestion) && !step.permission && !step.actionEvidence &&
        !step.hearingConflict && !input.已播征询 && !input.本轮动作?.上次征询待核 && !input.拟收口客户轮;
      const answer=(canFocus && answerWithoutRedirect(source,answered))||answered;
      if (answer) return {...source,action:"reply",move:undefined,text:answer,reason:prompt("answerEnough"),
        style:source.style && {...source.style,floor:"交还",pause:0}};
    }
    // 普通补问服从依据明确、没有缺项的业务动作。真有影响结果的缺项时仍保留澄清。
    if (source.move==="clarify" && (!proposed || step.certainty!=="明确" || step.gap)) return source;
    // 只拒一项且仍有独立诉求，必须能逐字回查本句两段不同证据，才可征询另一种方式。
    // 不能仅凭拒绝后还有一句话推断出现新需求。至少一份判断必须独立摘出需求或偏好。
    const need=[step.basis,...(Array.isArray(step.need)?step.need:[step.need])];
    if (scope===action) need.push(source.basis,...marks.filter(([kind])=>kind==="偏好").map(([,s])=>s));
    const separate=step.declined && input.客户本句.split(step.declined);
    const channelChange=differentChannel(action,deniedHere) && !deniedSelection && !step.hearingConflict;
    const boundRefusal=channelChange && input.已播征询 &&
      playedContactOffer(contactScopes,input.已播征询)?.channel===deniedHere;
    const refusalMarks=marks.filter(([kind])=>kind==="拒绝" || boundRefusal && kind==="答拒");
    const alternative=proposed && (!contactScopes.size || channelChange) && !has("撤回") &&
      (!has("答拒") || boundRefusal) && separate &&
      need.some(q=>separate.some(part=>quote(q,part)) && !step.declined.includes(q)) &&
      refusalMarks.length===1 && (refusalMarks[0][0]==="答拒" || step.declined.includes(refusalMarks[0][1]));
    if (refusal && !alternative && offer && !independentAnswer(source)) return stop("stop");
    if (refusal && !alternative || approval || has("纠正事实") || has("纠正需求") && !qualified || uncertain(step) ||
        input.本轮动作?.上次征询待核 || input.已播征询 && !alternative) return skip(prompt("noPermission"));
    if (source.closingReply || source.move==="confirm") return source;
    if (priorUnknown || (proposed?blocked(action):repeated || !scope && asked.size)) return skip();
    // 未配置独立决策段的旧岗位允许原样复用唯一可核验的固定末问，不能借 keep 打开任意渠道。
    if (action==="keep" && !hints && step.certainty===undefined && scope && forms.get(scope)===source.ask &&
        supported(source.basis,input)) return source;
    if ((!proposed && action!=="allow") || !supported(step.basis,input,step)) return skip(prompt("noDecision"));
    if (action==="allow") return source.ask && source.basis===step.basis?source:skip(prompt("noDecision"));
    // 同一模板、同一段客户依据都已核实，可以保留原答的具体事项和独立答疑。
    // 引文长短可不同，但必须逐字包含对方的摘录，避免把同一渠道的另一项帮助带进来。
    if (scope===action && !alternative && supported(source.basis,input,step) &&
        (source.basis.includes(step.basis) || step.basis.includes(source.basis)) &&
        source.text===source.ask && !optionalNote && !validate(source)) return source;
    // 渠道冲突时仅更换末问，独立答疑仍按播放回执结清。
    if (source.ask && !scope && !hints && !step.certainty && source.scope===action &&
        source.basis===step.basis && (source.text===source.ask || independentAnswer(source))) return source;
    const draft=alternative?{...source,marks:marks.map(m=>m===refusalMarks[0]?["拒绝",step.declined]:m)}:source;
    return renderOffer(step,forms,draft,validate,optionalNote)??skip(prompt("noDecision"));
  }
  function trace(source,step,plan) {
    const name=p=>scopeOf(p,forms)??(isOffer(p)?"征询":p.closingReply?"answerEnd":
      ["verify","clarify","confirm"].includes(p.move)?p.move:p.action);
    const reason=step.action==="error"?"决策核对未完成，仅保留可验证的内容":
      source===plan?"沿用已核验的答复":plan.reason??"按岗位决策调整为"+step.action;
    return {proposed:name(source),selected:name(plan),reason};
  }
  return {...memory,project,commit,played,playedMaterial,choose,resolve,ledger,changesFor,trace,waitsForAction,instruction:prompt("dialogue"),reviewFor:null,
    captureReplay:()=>({memory:memory.captureReplay(),needs,asked,scopes,pendingAsk,judgment,verifiedStop}),
    context:({includeForms=true}={})=>({...(includeForms && forms.size?{征询末问:Object.fromEntries(forms)}:{}),
      ...(actionCriteria?{行动依据:actionCriteria,行动依据格式:prompt("classifiedDraft")}:{})}),
    clear(){pendingAsk=undefined;memory.clear();}};
}
module.exports={mandate,dialogueGuidance};
