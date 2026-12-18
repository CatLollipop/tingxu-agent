"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const {anticipationKey:key}=require("./anticipate");
const {indexEvidence,citedSections,checkEvidence,groundedPriceSentence,comparisonCandidates,questionOnly,unverifiedNumber,instructions:evidenceRules}=require("./evidence");
const {questionPlanner}=require("./question");
const {mission}=require("./mission");
const {LabError}=require("../services/config");
const {instructions:stances,unverifiedRefusal,priorOffer,lastQuestion,reconcile,checkIntent,applyIntent,claimRequest,heardRequest}=require("./intent");
const {conversationThread,normalizeTasks,checkItems,instructions:items,carry}=require("./thread");
const {inspectHearing,applyHearing}=require("./hearing");
const {snapshotOf}=require("../studio/settings");
const {pinPromptSnapshot,withSupplement}=require("../studio/prompt-modules");
const {verifiedRepliesOf,referenceSource}=require("./wording");

// 所有岗位共用这份协议。岗位目标、能回答的事实、推进时机和完成条件只读本通运营稿。
const protocol=[prompt("protocol"),items,stances,evidenceRules].join("\n");
const choiceProtocol=protocol+"\n"+prompt("choices");
const factOnly=prompt("factOnly");
const factualAcknowledgement=Symbol("已核对的事实承接");

// 先约束可执行动作和可引用的证据，同一条流式请求中再让模型选动作、写答复。
// 旧协议的 reply 仍可接收。播放层只关心是否说话、是否收口。
function actionContext(input,heard,task) {
  const question=!input.与我方重叠 && !input.续说?.曾重叠 && lastQuestion(input);
  const material=task?.playedMaterial?.(input);
  // 已经播完也不代表整段都是一个征询。把问后的单方陈述拆出来，
  // 只作理解提示，不改变短答绑定、权限或原始通话记录。
  const last=input.通话.at(-1-(input.续说?.前段数??0));
  const parts=last?.[0]==="我方" && !input.与我方重叠 && !input.续说?.曾重叠 &&
    /^([^?？]+[?？])([^?？]+)$/u.exec(last[1].trim());
  const split=parts && {实际提问:parts[1].split(/[。！!；;]/u).at(-1).trim(),我方陈述:parts[2].trim(),说明:prompt("statement")};
  return {
    ...(split?{问后陈述:split}:{}),
    ...(material?{可核实微信资料:material}:{}),
    可选:["reply","clarify","verify","offer","confirm","fragment","wait","end","answerEnd"],
    可绑定短答的单问:question||null,
    允许用答允答拒:!!question,
    简答依据:!question?"不绑定":heard?.ask?"仅限本次已播征询":
      input.开场单问?"只答末问，核实意向不构成许可":"只确认所问内容，不授予其他权限",
    ...(question && heard?.needsReview?{上次征询待核:true}:{}),
    可处理的旧编号:input.客户仍在等?.map(([id])=>id)
  };
}

function normalizeMove(result) {
  // 听辨未决时只发出核实问题。模型同包给出的推测表态、撤销、结清和自报进度一概不落账。
  if (result?.action==="verify") return {action:"reply",move:"verify",text:result.text,
    sources:[],items:[],progress:"本句含义待核实，沿用此前已确认条件",pending:"听清本次分歧"};
  if (!["offer","clarify","confirm"].includes(result?.action)) return result;
  // 核实条件和澄清含义即使带有操作字样，也不能据此登记许可问题。
  return {...result,move:result.action,action:"reply",ask:result.action==="offer"?result.ask:undefined};
}

// 新版征询用客户原话作依据，不能把我方此前的推荐当成客户的意愿。
// 这是需求线索，不是办理凭证。旧版和离线候选没有 basis，仍走完播校验。
function offerEvidence(plan,input) {
  if (!claimRequest(plan)) return;
  // 旧协议的候选没有 sources 和 basis。新的分项协议要求多项待办明确指出本次征询依据。
  const sensitive=input.含义未核实轮次 || input.拟收口客户轮 || input.历史收口边界 ||
    (input.客户仍在等?.length>1 && plan.sources!==undefined);
  if (plan.basis===undefined && !sensitive) return;
  const quote=label(plan.basis,48,"");
  const lines=input.通话.filter(([who])=>who==="客户");
  if (!/[\p{L}\p{N}]/u.test(quote) || (!input.客户本句.includes(quote) &&
      !lines.some(([,s],i)=>i+1>(input.拟收口客户轮??input.历史收口边界??0) && !input.含义未核实轮次?.includes(i+1) && s.includes(quote)))) return prompt("basisInvalid");
}

function validate(plan,input,index) {
  const issue=plan && checkIntent(plan,input);
  if (issue) return issue;
  const itemIssue=plan && plan.action!=="fragment" && checkItems(plan,input);
  if (itemIssue) return itemIssue;
  if (!plan || !["reply","end","answerEnd","wait","fragment"].includes(plan.action)) return prompt("invalidAction");
  // 长等待会停掉主动交接，只有客户本句里确实存在模型摘录的请等原话才能进入。
  if (plan.action==="wait" && !(typeof plan.waitQuote==="string" && /[\p{L}\p{N}]/u.test(plan.waitQuote)
      && input.客户本句.includes(plan.waitQuote.trim()))) return prompt("waitProof");
  if (["end","wait","fragment"].includes(plan.action)) return;
  if (typeof plan.text!=="string" || plan.text.length>160 || /[\p{Cc}\p{Cs}<>]/u.test(plan.text))
    return prompt("textSize");
  if (!plan.text.trim()) return prompt("missingText");
  if (plan.move==="verify" && !/^[^?？]+[?？]$/u.test(plan.text.trim())) return prompt("verifyQuestion");
  if (plan.action==="answerEnd" && plan.text.length>80) return prompt("closingSize");
  if (plan.action==="answerEnd" && /[?？]/u.test(plan.text)) return prompt("closingQuestion");
  // 问号出现在前半句，末尾却宣布会执行，不能视为一次已完成的征询。
  if (plan.action==="reply" && (["offer","confirm"].includes(plan.move) ||
      (typeof plan.ask==="string" && plan.ask.trim())) && !/[?？]$/u.test(plan.text.trim()))
    return prompt("ask");
  // 本句只核实一项事实，既没回答咨询也没有问下一步，却复述问后的安排。
  // 对这类易把可达性升级为授权的冲突复核一次，绝不据此主动创建一个征询。
  const marks=Array.isArray(plan.marks?.[0])?plan.marks:[plan.marks];
  if (input.本轮动作?.问后陈述 && plan.action==="reply" && !plan[factualAcknowledgement] && !plan.items?.length &&
      !plan.answered?.length && !/[?？]/u.test(plan.text) && marks.some(m=>m?.[0]==="确认") &&
      !marks.some(m=>m?.[0]==="授权") && input.客户本句.trim().length<=10)
    return factOnly;
  return offerEvidence(plan,input) || checkEvidence(plan,input,index);
}

// 原稿可能把确认条件和附加安排混在一起。只接住可逐字核实的确认，不沿用原稿的其他内容。
function confirmedReply(plan,input) {
  const marks=Array.isArray(plan.marks?.[0])?plan.marks:[plan.marks];
  const words=marks[0]?.[1];
  const literal=value=>value.trim().replace(/[。！!，,]$/u,"");
  if (plan.move || plan.ask || plan.basis || plan.delta || plan.withdrawn?.length ||
      input.已播征询 || input.与我方重叠 || input.续说 || marks.length!==1 ||
      marks[0]?.[0]!=="确认" || typeof words!=="string" || !literal(words) ||
      /[?？]/u.test(input.客户本句) || literal(words)!==literal(input.客户本句)) return;
  return {action:"reply",text:prompt("confirmation"),items:[],marks,[factualAcknowledgement]:true,
    progress:words,pending:input.上轮进展.pending};
}

function verifiedReply(plan,catalog,input) {
  if (plan.action!=="reply" || plan.move || plan.ask || plan.basis || plan.actionEvidence || plan.delta ||
      plan.marks?.length || plan.withdrawn?.length || plan.items?.length!==1 ||
      plan.items[0][1]!=="答" || input.已播征询 || input.拟收口客户轮) return;
  const topic=plan.items[0][0],text=catalog.get(topic);
  if (plan.answered?.some(id=>!input.客户仍在等?.some(([known,label])=>known===id && label===topic))) return;
  if (text) return {action:"reply",text,items:[[topic,"答"]],marks:[],progress:topic,pending:"暂无",
    [referenceSource]:{label:"常用接法 · 核对答复｜"+topic,text,field:"references"}};
}

const questionMoves=new Set(["offer","confirm","clarify"]);
const plainAcknowledgement=text=>/^[嗯唔哦]{1,2}[。.．]?$/u.test(text.trim());
const asksForResponse=text=>/[?？]|[吗么呢][。.！!]?\s*$|(?:能不能|可不可以|方不方便|愿不愿意|请[您你]|麻烦[您你])/u.test(text);

// 正文缺少数值依据或末问与交还话权冲突时，只修正正文。
// 不向第二次请求复制错误数字、未经批准的承诺或整份旧稿。
function textRepair(plan,input,index,expression) {
  const move=plan.move||plan.action;
  const asking=claimRequest(plan);
  // 数字和话权同时冲突时，不能把本应交还的末问锁进补稿。明确的征询、核实及条件确认不走这里。
  if (expression?.checkTurn(plan)) {
    const topics=plan.items?.filter(([,state])=>state==="答").map(([topic])=>topic);
    return {plan,info:{动作:move,是否问句:false,...(topics?.length?{答复事项:topics}:{})}};
  }
  const question=plan.text.trim().split(/[。！!；;]/u).at(-1).trim();
  const keep=/^[^?？]+[?？]$/u.test(plan.text.trim()) && /^[^?？]+[?？]$/u.test(question) && !checkEvidence({...plan,text:question},input,index);
  // 只有问句完全核实过才锁定其原文。无法保留的旧征询不能绑定到改写后的提问。
  const action=asking?"offer":move;
  const info={动作:action,是否问句:questionMoves.has(action)||/[?？]$/u.test(plan.text.trim()),...(keep?{保留末问:question}:{}),
    ...(asking && plan.basis?{需求依据:plan.basis}:{})};
  return {plan,info};
}

function repairRejection({plan,info,trigger},result,rule,reason,verdict="model") {
  // 记录实际导致拒绝的第一项。只传校验用字段，避免把返回里的其他内部数据带入对话。
  const actual={};
  for (const field of ["text","action","ask"]) {
    const value=result?.[field];
    if (typeof value==="string") {
      actual[field]=value.slice(0,1024);
      if (field==="text" && value.length>1024) actual.textTruncated=true;
    } else if (field!=="text" && value!==undefined) actual[field]="（非文本值）";
  }
  if (typeof result?.text!=="string") actual.textStatus=result?.text===undefined?"missing":"invalid";
  else if (!result.text.trim()) actual.textStatus="empty";
  return {rule,reason,trigger,verdict,required:{action:info.动作,question:info.是否问句,
    retainedQuestion:info.保留末问,answeredTopics:info.答复事项,need:info.需求依据,originalText:plan.text},actual};
}

function applyRepair(repair,result,input) {
  const {plan,info}=repair;
  const reject=(rule,reason,verdict)=>({rejection:repairRejection(repair,result,rule,reason,verdict)});
  if (typeof result?.text!=="string" || !result.text.trim())
    return reject("repair_text", "补稿未提供可用的正文 text。");
  let text=result.text.trim();
  const retained=info.保留末问;
  if (retained && !text.endsWith(retained)) {
    // 仅把 ASCII / 全角问号视为同一排版。旧问句的文字和条件必须逐字保留。
    const alternate=retained.slice(0,-1)+(retained.endsWith("？")?"?":"？");
    if (!text.endsWith(alternate))
      return reject("repair_retained_question", "补稿没有在末尾逐字保留已核验的问句。", "review");
    text=text.slice(0,-alternate.length)+retained;
  }
  if (result.action!==undefined && result.action!==info.动作)
    return reject("repair_action", "补稿回传的动作与锁定的原动作不同。");
  if (info.是否问句 && !/^[^?？]+[?？]$/u.test(text))
    return reject("repair_question_shape", "当前动作要求以一个问句结尾，补稿未满足单一末问的格式。", "review");
  // 旧快答协议允许一条独立澄清替换答不出的内容。它不能用来给陈述追加第二句或追问纯附和。
  const legacyClarification=result.action==="reply" && !/[?？]/u.test(plan.text) &&
    /^[^。！!；;?？]+[?？]$/u.test(text) && !plainAcknowledgement(input.客户本句);
  if (!info.是否问句 && /[?？]/u.test(text) && !legacyClarification) {
    const clearQuestion=/^[^?？]+[?？]$/u.test(text) && !/[“”‘’"'「」『』]/u.test(text);
    return reject("repair_statement_question", "这次正文修正只允许陈述，补稿正文出现了问号。",clearQuestion?"model":"review");
  }
  if (info.动作!=="offer" && result.ask)
    return reject("repair_unexpected_ask", "原动作没有征询许可，补稿却额外返回了征询字段 ask。");
  // 不让修正模型改变客户的原有表态、撤销事项或动作。未经证实的旧答复
  // 不得仅因改了措辞就结清，后续仍能接回。缺少原话的判断不从坏稿沿用。
  const marks=Array.isArray(plan.marks?.[0])?plan.marks:plan.marks?.length?[plan.marks]:[];
  const verified=marks.filter(([kind,quote])=>["答允","答拒","授权"].includes(kind) ||
    (typeof quote==="string" && input.客户本句.includes(quote)));
  const ask=info.动作==="offer" && info.保留末问?plan.ask:undefined;
  return {plan:{...plan,text,marks:verified,ask,move:info.动作==="offer"?"offer":plan.move,
    items:plan.items?.map(([name])=>[name,"待"]),answered:[]}};
}

function keepRepairStatement(repair,result,input,index,verifiedReplies) {
  const {plan,info}=repair;
  if (info.动作!=="reply" || info.是否问句 || info.保留末问 || result.ask || plan.move || plan.ask ||
      plan.marks?.length || plan.withdrawn?.length || plan.actionEvidence || plan.basis || plan.scope || plan.delta ||
      plan.unresolved || plan.pending && plan.pending!=="暂无" ||
      input.已播征询 || input.本轮动作?.上次征询待核 || input.与我方重叠 || input.续说 || input.拟收口客户轮 ||
      input.识别修订?.length || plainAcknowledgement(input.客户本句)) return;
  const items=plan.items??[],waiting=input.客户仍在等??[];
  const topic=items[0]?.[1]==="答"?items[0][0]:undefined;
  if (items.length>1 || items.length && !topic || waiting.length>1 || waiting.some(([,name])=>name!==topic) ||
      plan.answered?.length || !topic && !/[?？]$/u.test(input.客户本句.trim())) return;

  // 只去掉一条独立末问。问句夹着条件、引文或多个问题时，不猜哪些文字可保留。
  const parts=/^([^。！？!?；;“”‘’「」『』"'\r\n]{4,120}。)\s*([^。！？!?；;“”‘’「」『』"'\r\n]+)[？?]$/u.exec(result.text.trim());
  if (!parts || /^(?:但|不过|除非|如果|否则|前提|只要|还需|还得)/u.test(parts[2].trim())) return;
  const statement=parts[1];
  // 岗位资料只支持独立答疑，不能充当「已办理」或未来操作承诺的回执。
  if (/[0-9０-９]|(?:已经|已为|已替|都已|已给|已帮|保证|肯定能|一定会)|(?:我|这边|我们)(?:会|将|来|让|请|帮|替|给)[^。]{0,16}(?:办理|安排|联系|回电|添加|加微信|发送|预约|申请|登记|提交)/u.test(statement)) return;
  const {issue,sections}=citedSections(plan.sources??[],index);
  const backed=topic && verifiedReplies.get(topic)===statement || !issue &&
    [index.sections[0],...sections].some(section=>section.lines.some(line=>line.trim()===statement)) &&
    (topic || plan.text.includes(statement));
  if (!backed) return;
  return applyRepair(repair,{...result,text:statement},input).plan;
}

function keepDocumentedPrice(repair,input,index) {
  const {plan,info}=repair;
  if (info.动作!=="reply" || info.是否问句 || info.保留末问 || plan.move || plan.ask || plan.basis || plan.scope ||
      plan.items?.length>1 || plan.items?.some(([,state])=>state!=="答") || plan.marks?.length || plan.answered?.length ||
      plan.withdrawn?.length || plan.unresolved || plan.actionEvidence ||
      plan.pending && plan.pending!=="暂无" || input.已播征询 || input.与我方重叠 || input.续说 || input.拟收口客户轮 ||
      input.客户仍在等?.length || input.识别修订?.length || plainAcknowledgement(input.客户本句)) return;

  // 失败稿的介绍和问句都不复用。只有唯一一个资料标题和对应价格片段能回退为只读答疑。
  const prices=plan.text.split(/[。；！!？?]/u)
    .map(sentence=>groundedPriceSentence(sentence,index,undefined,{onlyKeepQuote:true})).filter(Boolean);
  if (prices.length!==1) return;
  const {title,quote}=prices[0];
  if (plan.sources?.length && !plan.sources.includes(title)) return;
  return {action:"reply",text:title+"这款，"+quote+"，是资料里的参考价。",sources:[title],
    items:[],marks:[],progress:"已提供公开参考价",pending:"暂无",info:"保留可核验参考价"};
}

// 展示用的摘要缺失不影响已经验证的语音，下一轮仍带上实际通话记录。
function label(value,limit,fallback) {
  return typeof value==="string" && value.trim() && value.length<=limit &&
    !/[\p{Cc}\p{Cs}<>]/u.test(value)?value.trim():fallback;
}

// 只有正在处理真实发言的快答模型能选候选。只取备选问句及其待问项，客户进展必须重新填写。
function selectQuestion(result,choices) {
  if (!choices || result?.action!=="reuse" || !Number.isInteger(result.choice) ||
      !label(result.progress,100,"") || Object.keys(result).some(k=>!["progress","action","choice","pending","info","ask"].includes(k))) return;
  const selected=choices[result.choice-1];
  if (selected) return {...selected.plan,ask:result.ask,progress:result.progress,semantic:true};
}

function openStudio(services,dial) {
  const promptSnapshot=pinPromptSnapshot(services.promptSnapshot);
  if (promptSnapshot) services={...services,promptSnapshot};
  const initial=services.replayState?structuredClone(services.replayState):undefined;
  const {name,opening,behavior,guidance:configuredRole}=snapshotOf(services.scenarios,dial);
  const index=indexEvidence(configuredRole.业务资料);
  const role=index.knowledge===configuredRole.业务资料?configuredRole:
    Object.freeze({...configuredRole,业务资料:index.knowledge});
  // 岗位中的决策段只发给决策员。候选答复、预测、旧模式继续使用同一份原有话术。
  const guidance=require("./mandate").dialogueGuidance(role);
  const verifiedReplies=verifiedRepliesOf(role.参考话术,name);
  const conversation=initial?.conversation??[];
  const thread=conversationThread(initial?.thread);
  let lastAction=initial?.lastAction,heard=initial?.heard,continuation=initial?.continuation,openingReceipt=initial?.openingReceipt;
  // 防止换个理由重复征询。只记完播原文的位置，不参与授权、短答绑定和预判命中。
  let lastOfferAt=initial?.lastOfferAt,closingTurn=initial?.closingTurn,lastClosedAt=initial?.lastClosedAt;
  const uncertainTurns=new Set(initial?.uncertainTurns);
  let positions=initial?.positions??[];
  // 内部只按固定说话方和完播状态认定上一问。对外附加本通称呼，不改客户原话或引述。
  function forModel(input) {
    return {...input,通话:input.通话.map(([who,text])=>[who.replace(/^我方/u,"我方·"+name),text])};
  }
  // 只有实际播完的征询才能传给下一轮。意向、提问和授权是不同的状态。
  function context() {
    const previous=conversation.length-(continuation?.前段数??0);
    const view=thread.context(conversation);
    return {通话:conversation.slice(),上轮进展:progress,续说:continuation,
      ...(task?.project?task.project(view,positions):view),
      ...(uncertainTurns.size?{含义未核实轮次:[...uncertainTurns]}:{}),
      ...(closingTurn?{拟收口客户轮:closingTurn}:lastClosedAt?{历史收口边界:lastClosedAt}:{}),
      最近客户发言后我方已播:conversation.at(-1)?.[0]==="我方" && conversation.length>1?
        conversation.at(-1)[1]:undefined,
      历史表态:positions.length?positions.map(x=>[x.turn,x.type,x.subject]):undefined,
      开场单问:previous===1 && !continuation?.曾重叠 && conversation[0][0]==="我方" && /^[^?？]+[?？]$/u.test(conversation[0][1])?conversation[0][1]:undefined,
      已播征询:heard?.ask};
  }
  let version=initial?.version??0,progress=initial?.progress??{intent:"尚未确认",pending:"暂无"};
  let awaitingReceipt=initial?.awaitingReceipt??false;
  // 预判保留在本通私有内存，只有同一上下文的正式终稿可以提交。
  const previews=new WeakMap();
  // 同一轮同一句临时稿若已证明候选不可用，正式请求直接生成完整答复，不重复试错。
  const declined=new WeakMap();
  // 只给同一上下文、完全相同的正式原句保留修正依据，禁止直接提交失败稿。
  let rejectedDraft;
  const question=services.questionPlans?questionPlanner(services,initial?.question):null;
  const task=mission(services,thread,role,initial?.task);
  const expression=services.expressive?require("./expression").dialogueExpression(initial?.expression):null;
  const work=task?.snapshot?()=>({...task.snapshot(),...(task.ledger?{ledger:task.ledger(positions)}:{})}):undefined;
  const currentProgress=()=>({...progress,...(positions.length?{positions:positions.map(row=>({...row}))}:{})});
  // 评审在客户正式发言进入 decide 之前取快照。不能带入预判、未播提议或被打断的拟答摘要。
  function assessmentContext() {
    const history=conversation.map(([who,text])=>[who,who==="我方（被打断）"?"未完整播出":text]);
    const state=work?.(),summary=currentProgress();
    if (awaitingReceipt) {
      if (state) delete state.decision;
      summary.intent="上一答复尚无完整播放回执";
      summary.pending="以客户原话和待办为准";
    }
    return structuredClone({guidance:role,history,work:state,progress:summary});
  }
  // 纠正只重跑目标轮。从同一个决策前快照分出两版，保留授权、待答和实播状态。
  function captureReplay() {
    return structuredClone({conversation,thread:thread.captureReplay(),lastAction,heard,continuation,openingReceipt,
      lastOfferAt,closingTurn,lastClosedAt,uncertainTurns,positions,version,progress,awaitingReceipt,
      question:question?.captureReplay(),task:task?.captureReplay(),expression:expression?.captureReplay()});
  }
  // 普通轮与存在候选的轮次共用同一个系统前缀，避免在首个语义选择时整段岗位资料重新计入未命中。
  const instructions=withSupplement((question?.semantic?choiceProtocol:protocol)
    .replaceAll("{{voice}}",expression?.field??"").replaceAll("{{offerVoice}}",expression?.offerField??"")+
    (task?.instruction?"\n"+task.instruction:"")+"\n"+prompt("priority")+
    (expression?"\n"+expression.instructions:""),promptSnapshot,"reply");
  const repairInstructions=withSupplement(prompt("patch"),promptSnapshot,"reply");
  function ask(text) {
    // 未结问题、征询和最后的条件确认都要看实际回答。即使模型漏填征询摘要，
    // 也不能预测一个同意或拒绝，更不能据此补造操作许可。
    if (closingTurn || task?.hasDoubt?.() || lastAction?.move==="verify" || thread.hasOpen() || lastAction?.ask || lastAction?.needsReview || ["offer","confirm"].includes(lastAction?.move)) return;
    question?.ask(text,version,forModel({工作指导:guidance,...context(),正在提问:text}));
  }
  const stable={工作指导:guidance,本轮提醒:prompt("focus"),日期索引:index.dates.length?index.dates:undefined};
  // 长资料末尾重申运营定义的简短答复条件。两处来自同一份快照，不另维护业务副本。
  if (guidance.应答要求 && guidance.业务资料 && guidance.应答要求.length<=600)
    stable.答复前核对=guidance.应答要求;
  const chapters=index.sections.map(entry=>entry.title).filter(Boolean);
  if (chapters.length) stable.有效章节名=chapters;

  async function generate(text,{signal,prosody,overlap=false,preview=false,onReplyText,choices,interim=false,openingOverlap=false,revisions,onStyle,requestIds,related}) {
    const snapshot=version;
    const taskContext=task?.choose?task.context({includeForms:!overlap}):!overlap?task?.context():undefined;
    const input={...stable,...context(),...expression?.context(conversation),...taskContext,
      客户本句:text,与我方重叠:!!overlap,声学观测:prosody};
    const comparisons=comparisonCandidates(index.comparisons,text);
    if (comparisons.length) input.本品牌车型对照候选=comparisons;
    const language=expression?.languageCue(text);
    if (revisions?.length) input.识别修订=revisions;
    if (overlap) {
      delete input.已播征询;
      delete input.开场单问;
    }
    if (overlap || conversation.at(-1)?.[0]==="我方（被打断）") {
      // 未听完的提问不能作为同意的依据，也不要让更早的我方建议盖过客户刚刚提出的事。
      input.交接要求={
        最近客户发言:conversation.filter(([role])=>role==="客户").slice(-2).map(([,value])=>value),
        解释:prompt(conversation.at(-1)?.[0]==="我方"?"overlapDone":"interrupted")
      };
    }
    // 完整脚本只说明我方说过什么。客户在开场中起声时，不能用结尾的问题解释其短答。
    const openingTurn=openingReceipt==="done" && (openingOverlap || conversation.length===1);
    if (openingTurn) input.开场交接=prompt(overlap?"openingOverlap":"openingDone");
    input.本轮动作=actionContext(input,heard,task);
    if (lastOfferAt!==undefined) input.本轮动作.仅防重的历史征询=conversation[lastOfferAt][1];
    let repair;
    if (!revisions?.length && !preview && !overlap && rejectedDraft?.version===version && rejectedDraft.text===text) {
      input.重拟要求=rejectedDraft.hint;
      repair=rejectedDraft.repair;
      if (related && rejectedDraft.requestIds) related.push(...rejectedDraft.requestIds);
    }
    const repairing=!!input.重拟要求;
    const request=()=>{
      // 风格与本次请求一同作废。重拟不能继承未通过的正文停顿。
      let style;
      const options={onReplyText,interim};
      if (expression && repair && onReplyText) {
        // 局部改写只替换文字。复用原有合规语气，原句的停顿位置随原句一起失效。
        const style=expression.repairedVoice(repair.plan);
        if (style && !signal?.aborted) onStyle?.(style);
        options.onReplyText=(value,more)=>{
          if (expression.checkTurn({...repair.plan,text:value})) return;
          onReplyText(value,more,style);
        };
      } else if (expression && onReplyText) {
        let move,voice;
        options.onVoice=(tuple,action)=>{
          move=action;voice=tuple;
          style=expression.voiceStyle(tuple,action);
          if (style && !signal?.aborted) onStyle?.(style);
        };
        // 旧模型可能迟给或漏给语气。等完整校验后直接合成，避免先做一遍默认音色。
        options.onReplyText=(value,more)=>{
          if (!style) return;
          // 预热照常进行。等正文完整才判断两句之间是否该停，不等进展、授权等尾字段。
          if (more && style.floor && ["reply","clarify","offer"].includes(move)) return;
          if (expression.checkTurn({action:move,voice,text:value})) return;
          onReplyText(value,more,expression.cadence(style,move,value));
        };
      }
      const frame=forModel(input);
      // 陈述补稿只回答客户的问题。旧客服的话可能带入错型号、客资推测或外部办理承诺。
      // 需要保留许可问题的补稿继续看完整实播记录，避免丢掉已经核实的问答。
      if (repair?.info.动作==="reply" && repair.info.是否问句===false) {
        frame.通话=frame.通话.map(entry=>entry[0].startsWith("我方")?[entry[0],prompt("omittedSpeech")]:entry);
        frame.工作指导={...frame.工作指导,示范:"",参考话术:""};
        delete frame.最近客户发言后我方已播;
        delete frame.本轮动作;
        frame.上轮进展={pending:"以客户原话与待答为准"};
      }
      return services.generate("dialogue","",frame,signal,null,repair?repairInstructions:instructions,options);
    };
    const repetition=/([\p{Script=Han}]{2,8})(?:[，、,。\s]*\1)+/u.test(text.slice(-100));
    const repeatedIntro=openingTurn && overlap;
    let reviewRefusal=false;
    for (let attempt=0;attempt<2;attempt++) {
      if (!repairing && attempt===0 && choices)
        input.可选问句=choices.map(({answers,plan},i)=>({编号:i+1,假设短答:answers,下一问:plan.text}));
      else delete input.可选问句;
      input.核对=prompt("review");
      if (input.客户仍在等?.length) input.核对+="\n"+carry;
      if (lastOfferAt!==undefined) input.核对+="\n"+priorOffer;
      if (!overlap && !input.续说 && conversation.length>1) input.核对+="\n"+prompt("handoff");
      if (conversation.at(-1)?.[0]==="我方（被打断）") input.核对+="\n"+prompt("resumeInterrupted");
      if (closingTurn) input.核对+="\n"+prompt("afterEnd");
      else if (lastClosedAt) input.核对+="\n"+prompt("boundary");
      if (revisions?.length) input.核对=prompt("revised")+"\n"+input.核对;
      if (task?.review) input.核对+="\n"+task.review;
      // 定位连续重复的短语只为提示模型检查断句。原文保留，不据此改变客户立场或动作。
      if (repetition) input.核对+="\n"+prompt("repetition");
      if (repeatedIntro) input.核对+="\n"+prompt("openingPriority");
      if (expression && !repair) input.核对+="\n"+expression.review;
      if (language) input.核对+="\n"+language;
      if (task?.reviewFor) input.核对+="\n"+task.reviewFor(input);
      signal?.throwIfAborted();
      if (repair) {
        input.局部修正=repair.info;
        input.核对=prompt("patch");
      }
      if (!repair && !index.hasNumbers) input.核对+="\n"+prompt("noData");
      if (input.重拟要求) input.核对+="\n"+input.重拟要求;
      const result=await (services.withPreview?services.withPreview(preview,request):request());
      signal?.throwIfAborted();
      // voice 不能改变候选动作和许可。复用问句只接受本轮给出的合法语气。
      const reuseVoice=expression && result?.action==="reuse" && expression.voiceStyle(result.voice,"reuse");
      let candidate=result;
      if (reuseVoice) {
        candidate={...result};
        delete candidate.voice;
      }
      const selected=selectQuestion(candidate,!repairing && attempt===0?choices:null);
      const patched=repair && applyRepair(repair,result,input);
      const rejection=patched?.rejection;
      const statement=rejection?.rule==="repair_statement_question" && keepRepairStatement(repair,result,input,index,verifiedReplies);
      let repairOutcome=statement?{...rejection,recovery:{kind:"kept_statement",text:statement.text}}:undefined;
      let plan=repair?patched.plan??statement:selected??reconcile(normalizeTasks(normalizeMove(task?.normalize?.(result,text,input)??result),input.客户仍在等),input);
      let problem=rejection && !statement?prompt("patchInvalid"):task?.conflict?.(plan,input) || validate(plan,input,index);
      if (!repair && problem===factOnly) {
        const confirmation=confirmedReply(plan,input);
        if (confirmation && !validate(confirmation,input,index)) {
          plan=confirmation;
          problem=undefined;
        }
      }
      if (!repair && problem===unverifiedNumber) {
        const shorter=questionOnly(plan,input,index);
        if (shorter && !validate(shorter,input,index)) {
          plan=shorter;
          problem=undefined;
        }
      }
      // 原稿先完整通过事实和权限校验。只保留独立主句时再次核验，不能凭截短去绕过原有校验。
      if (!problem && expression) {
        problem=expression.ambiguousOffer(plan);
        if (!problem && !selected) problem=expression.checkTurn(plan);
      }
      const repairCanKeepPrice=repair && (repair.trigger===unverifiedNumber || repair.trigger===expression?.yieldConflict);
      if (repairCanKeepPrice && (!problem || problem===unverifiedNumber)) {
        const price=keepDocumentedPrice(repair,input,index);
        const alreadyQuoted=!problem && plan.text.split(/[。；！!？?]/u).some(sentence=>
          groundedPriceSentence(sentence,index,undefined,{onlyKeepQuote:true}));
        if (price && !alreadyQuoted && !task?.conflict?.(price,input) && !validate(price,input,index)) {
          const rule=problem?"repair_number_evidence":"repair_price_omitted";
          const reason=problem||"重拟省掉了原稿的报价，已单独保留资料中可核验的公开参考价。";
          repairOutcome={...repairRejection(repair,result,rule,reason,"review"),
            recovery:{kind:"kept_verified_price",text:price.text}};
          plan=price;
          problem=undefined;
        }
      }
      if (problem && !repair && !selected && !task?.normalize && plan?.action==="reply") {
        const speechConflict=expression?.checkTurn(plan);
        const canUsePrimary=speechConflict && (problem===speechConflict ||
          problem===unverifiedNumber && speechConflict===expression?.yieldConflict);
        const primary=canUsePrimary && expression.primaryReply(plan,input);
        const canUseConfigured=problem===unverifiedNumber || problem===expression?.yieldConflict;
        const shorter=primary && !validate(primary,input,index)?primary:
          canUseConfigured && verifiedReply(plan,verifiedReplies,input);
        if (shorter && !validate(shorter,input,index) && !expression?.checkTurn(shorter)) {
          plan=shorter;
          problem=undefined;
        }
      }
      if (!problem) {
        const {text,action,progress,pending,info}=plan;
        // 由实际文字核验摘录。尝试征询和客户授权是两件事，待核状态不接受模型自报。
        const ask=heardRequest(plan);
        const style=repair?expression?.repairedVoice(repair.plan):
          expression?.cadence(expression.voiceStyle(result.voice,result.action),result.action,text);
        // 正文核对可能删掉冗余的引语。此时原语义断点已经不对应，禁止错位停顿。
        if (style && text!==result.text) style.pause=0;
        const change={...(style?{style}:{}),...(repairOutcome?{repairRejected:repairOutcome}:{}),
          ...(plan[referenceSource]?{[referenceSource]:plan[referenceSource]}:{}),
          ...(task?.normalize?{purpose:plan.purpose??(plan.move==="offer"?plan.basis:undefined),delta:plan.move==="verify"?result.delta:plan.delta,
            blocked:plan.move==="verify"?result.blocked:plan.blocked}:task?.project?{delta:plan.move==="verify"?result.delta:plan.delta}:{}),
          ...(task?.choose?{basis:plan.basis,sources:plan.sources,customerQuote:plan.customerQuote,scope:plan.scope,
            actionEvidence:plan.actionEvidence,selfService:plan.selfService,
            citedAnswer:plan.sources?.length>0 && citedSections(plan.sources,index).sections?.length>0}:{}),
          move:plan.move,aim:plan.aim,items:plan.items,marks:plan.marks,ask,needsReview:claimRequest(plan) && !ask,
          unresolved:plan.unresolved,answered:plan.answered,withdrawn:plan.withdrawn};
        // 刚才问过缺项，回复里既无待办又没有下一问时，可能把确认完毕错当成继续说话。
        // 正常的资料答疑也可能没有待办，不能看到“暂无”就擅自结束。仅对这个冲突复核一次。
        if (!repair && !repairing && attempt===0 && action==="reply" && !plan.answered?.length && !plan.items?.length &&
            !plan[factualAcknowledgement] &&
            pending==="暂无" && !overlap && !/[?？]/u.test(text) &&
            input.上轮进展.pending!=="暂无" && input.通话.at(-1)?.[0]==="我方" && /[?？]$/u.test(input.通话.at(-1)[1])) {
          const hint=prompt("reviewEnd");
          if (preview) {
            if (snapshot===version) rejectedDraft={version:snapshot,text:input.客户本句,hint,requestIds};
            return null;
          }
          input.重拟要求=hint;
          continue;
        }
        // 单纯告别直接使用本通运营配置。模型的摘要保留作记录，不重复读给客户。
        if (action==="end" || action==="answerEnd") {
          const prefix=action==="answerEnd"?text.trim():"";
          return {...change,action:"end",closingReply:action==="answerEnd",text:prefix+behavior.closing,progress:label(progress,100,"进展待核对"),
            pending:"暂无",info:prefix?"答复并结束":"简短结束"};
        }
        return {...change,text:action==="reply"?text:"",action,semantic:!!selected,progress:label(progress,100,"进展待核对"),
          pending:label(pending,80,"待核对"),info:label(info,24,change.ask?"征询"+change.ask:label(pending,40,"本轮对话"))};
      }
      if (attempt===0 && !repairing) {
        // 上一稿的数字没有可靠依据时，重拟负责继续解决客户的事，不能靠重说同一个数字过关。
        const evidence=typeof plan?.text==="string" && checkEvidence(plan,input,index);
        const hint=problem===prompt("waitProof")?problem:problem+" "+prompt(evidence?"retryEvidence":"retry");
        if ((problem===unverifiedNumber && plan.move!=="verify") ||
            (problem===expression?.yieldConflict && !task?.normalize)) repair={...textRepair(plan,input,index,expression),trigger:problem};
        if (preview) {
          if (snapshot===version) rejectedDraft={version,text:input.客户本句,hint,repair,requestIds};
          return null;
        }
        reviewRefusal=plan?.action==="end" && problem===unverifiedRefusal;
        input.重拟要求=hint;
      } else {
        // 两次独立拟答都选择结束，唯一分歧是拒绝摘录。终止本通，不写入推测的拒绝范围。
        if (reviewRefusal && plan?.action==="end" && problem===unverifiedRefusal)
          return {action:"end",text:behavior.closing,progress:"本通结束，拒绝范围待核",
            pending:"不推定后续限制",info:"拒绝摘录未核实",warning:problem};
        // 两次拟答都不能播出时只做交流修复。不把未核实的结果写为进展或丢掉客户原话。
        const closing=(repair?.plan??plan)?.action==="answerEnd";
        const fallback=problem===prompt("waitProof")?"resume":"fallback";
        const repairRejected=repair && (patched.rejection??repairRejection(repair,result,
          problem===unverifiedNumber?"repair_number_evidence":"repair_post_validation",problem,"review"));
        return {action:closing?"end":"reply",text:closing?behavior.closing:prompt(fallback),
          actionEvidence:(repair?.plan??plan)?.actionEvidence,
          ...(repairRejected?{repairRejected}:{}),
          progress:"本轮待复核",pending:"核实客户刚才的诉求",info:"拟答未通过核对",warning:problem};
      }
    }
  }
  async function prepare(text,signal,prosody,onReplyText,interim=false,onStyle) {
    if (question?.match(text,version)) return null;
    const stamp=version,token={};
    const {choices,ticket}=question?.inspect(text,stamp)??{};
    const requestIds=[];
    const run=()=>generate(text,{signal,prosody,preview:true,onReplyText,choices,interim,onStyle,requestIds});
    const plan=await (services.withPromptRequests?services.withPromptRequests(requestIds,run):run());
    if (!plan && choices) declined.set(ticket,key(text));
    if (!plan || stamp!==version || !key(text)) return null;
    previews.set(token,{stamp,text:key(text),plan,offered:!!choices,ticket,requestIds});
    return token;
  }
  async function decide(text,{signal,prosody,draft,revisions,hearing,overlap=false,openingOverlap=false,onReplyText,onStyle}={}) {
    overlap=overlap || openingOverlap;
    signal?.throwIfAborted();
    const stamp=version,candidate=previews.get(draft);
    const predictable=!overlap && !revisions?.length;
    const {planReady,planCached,choices:available,ticket,requestIds:questionRequests}=(predictable && question?.inspect(text,version))||{};
    const choices=available && declined.get(ticket)!==key(text)?available:undefined;
    const reuse=predictable && candidate?.stamp===version && candidate.text===key(text) &&
      (!candidate.plan.semantic || (choices && candidate.ticket===ticket));
    const option=predictable && !reuse && question?.match(text,version);
    const exact=!!option && !validate(option,{客户本句:text,通话:conversation,工作指导:guidance},index);
    question?.clear();
    // 第二路和原拟答并行。复听只拿判断交谈所需的上下文，不带资料、候选和旧模型猜测。
    const frame=task?.choose && {...context(),工作指导:guidance,客户本句:text,与我方重叠:overlap,识别修订:revisions};
    if (frame) {
      if (overlap) delete frame.已播征询;
      frame.本轮动作=actionContext(frame,heard,task);
    }
    const drafting=frame?new AbortController():undefined;
    const review=frame?task.choose(services,forModel(frame),hearing,signal,drafting.signal).catch(()=>({action:"error"})):
      hearing && inspectHearing(services,forModel({通话:conversation.slice(),客户本句:text,
      与我方重叠:overlap,拟收口客户轮:closingTurn,识别修订:revisions,工作目标:guidance.工作目标}),
      hearing,signal).catch(()=>({action:"error"}));
    let original;
    const related=reuse?[...candidate.requestIds]:[];
    try {
      original=exact?option:reuse?candidate.plan:await generate(text,
        {signal,prosody,overlap,onReplyText,choices,openingOverlap,revisions,onStyle,related});
    } finally {
      // 只结束两路并行的窗口。有本轮行动证据的拟答可使用决策的短时宽限。
      drafting?.abort(task?.waitsForAction?.(original,frame));
    }
    const check=review && await review;
    signal?.throwIfAborted();
    const invalid=check?.action==="error";
    const last=conversation.at(-1);
    // 只在重拟失败且上一句确定为普通完播陈述时接住纯附和。疑问、许可、续说或复听冲突仍由原链路处理。
    const canAcknowledge=original.warning && original.repairRejected && plainAcknowledgement(text) && !overlap &&
      !revisions?.length && prosody?.pitchTrend!=="上扬" && !continuation && !closingTurn && !awaitingReceipt &&
      !thread.hasOpen() && progress.pending==="暂无" && last?.[0]==="我方" && heard &&
      !heard.move && !heard.ask && !heard.needsReview && !asksForResponse(last[1]) &&
      (!check || ["keep","active"].includes(check.action) && !check.hearingConflict && !check.permission && !check.declined);
    const hearingEvidence=canAcknowledge && hearing && await hearing;
    signal?.throwIfAborted();
    const acknowledged=!!canAcknowledge && (!hearing || hearingEvidence?.available && !hearingEvidence.differences?.length);
    const plan=acknowledged?{action:"reply",text:prompt("confirmation"),progress:progress.intent,
      pending:progress.pending,info:"简短承接，交还话头"}:
      frame?task.resolve(original,check,behavior.closing,frame,p=>validate(p,frame,index)):
        applyHearing(original,check,behavior.closing);
    const planned=original===plan && (exact || !!plan.semantic);
    const prepared=original===plan && (reuse || planned);
    signal?.throwIfAborted();
    if (stamp!==version) throw new LabError("本轮通话上下文已改变，已弃用过期回复。");
    if (planned) question.hit();
    // 预判只产生拟稿。正式终稿与上下文通过核对后才写入本通事实，保留客户原句与对应提问。
    const turn=conversation.filter(([role])=>role==="客户").length+1;
    rejectedDraft=undefined;
    expression?.observe(turn,prosody);
    const heardScope=heard?.scope;
    positions=applyIntent(positions,plan,{...context(),客户本句:text,与我方重叠:overlap,
      ...(plan.playedContact?{已播征询:plan.playedContact}:{}),
      ...(plan.playedMaterial?{已核对微信资料:plan.playedMaterial}:{})},turn);
    if (plan.action==="fragment") {
      continuation={前段数:(continuation?.前段数??0)+1,曾重叠:!!(overlap||continuation?.曾重叠),
        说明:prompt("continue")};
      if (overlap) heard=undefined;
    } else {
      heard=undefined;
      continuation=undefined;
    }
    if (plan.move==="verify") uncertainTurns.add(turn);
    // 结束语可被打断。只保留本通的收口意图，不能把它当成客户永久拒绝。
    // 后续客户重新开口可解除收尾意图，但单独答完新问题不能复活边界前的旧征询理由。
    if (plan.action==="end" && !plan.warning) lastClosedAt=closingTurn=turn;
    else if (plan.action==="reply" && !plan.warning && plan.move!=="verify") closingTurn=undefined;
    let delivery=plan.closingReply?{...plan,action:"answerEnd"}:plan;
    // 本轮恢复暂缓事项也能直接作答。与落账使用同一份已核验的变化。
    if (frame) delivery={...delivery,delta:task.changesFor(plan,check)};
    thread.commit(turn,text,task?.forThread?.(delivery,turn,text)??delivery);
    conversation.push(["客户",text]);
    const facts=positions.filter(x=>x.turn===turn).map(x=>x.type+"·"+x.subject);
    // 半句只进逐字记录，不让模型对未完成发言的猜测覆盖已确认条件和待办。
    if (plan.action!=="fragment") {
      awaitingReceipt=!!plan.text;
      progress={intent:[plan.progress.trim(),...facts].filter(Boolean).join(" / "),pending:plan.pending.trim()};
    }
    version++;
    const {action,info}=plan;
    lastAction={text:plan.text.trim(),info,move:plan.move,ask:heardRequest(plan),needsReview:plan.needsReview};
    if (!acknowledged) {
      if (frame) task.commit(plan,turn,text,positions,heardScope,check);
      else task?.commit(plan,turn,text,()=>forModel({工作指导:guidance,...context()}));
    }
    const rejected=original.repairRejected;
    const recovery=acknowledged?{kind:"acknowledged",text:plan.text}:
      rejected?.recovery && rejected.recovery.text===plan.text?rejected.recovery:undefined;
    const trace={...(frame?{decisionTrace:task.trace(original,check,plan)}:{}),
      ...(rejected?{repairRejected:recovery || rejected.recovery?{...rejected,recovery}:rejected}:{})};
    if (action==="wait" || action==="fragment") return {hold:action,info,prepared,...trace};
    // 引用本轮实际采用的预判和重拟依据。缓存的空历史规划不会借用上一通的请求编号。
    if ((exact || original.semantic) && questionRequests) related.push(...questionRequests);
    const source=plan[referenceSource];
    const origin=plan.warning || acknowledged || source || original.text!==plan.text?"program":
      exact?"question":reuse?"preview":"model";
    const explanation=services.withPromptRequests?{related,origin,...(source?{source}:{}),
      ...(planned && planCached?{cached:true}:{})}:undefined;
    // 播音中起声也可能是对征询或核实问题的真实回答。此标志只控制让话，不授予权限。
    const needsAnswer=action==="reply" && (lastAction.ask || lastAction.needsReview ||
      ["offer","confirm","verify"].includes(lastAction.move));
    return {text:plan.text.trim(),ending:action==="end",info,prepared,planned,planReady,planCached,...trace,
      ...(explanation?{explanation}:{}),
      ...(needsAnswer?{needsAnswer:true}:{}),...(plan.style?{style:plan.style}:{}),
      semantic:!!plan.semantic,...(review?{hearing:invalid?"error":original===plan?"keep":check.action}:{}),offered:reuse?candidate.offered:!!choices,...(plan.warning?{warning:plan.warning}:{})};
  }
  function unplayed(text) {
    if (lastAction?.text!==text) return;
    task?.clear();
    // 合成尚未开播或上一项决策在排队期间被替换。不能把这条答案算进已播记录。
    thread.played(text,"interrupted","reply");
    lastAction=null;
    question?.clear();
    heard=undefined;
    awaitingReceipt=false;
    progress={intent:"上一答复未播出，按客户原话核对",pending:"确认原问题是否还需回答"};
    version++;
  }
  function missed({unprocessed,unplayedDecision=false}={}) {
    task?.clear();
    if (unprocessed || unplayedDecision) {
      // 这段有效终稿和后来的弱声要一起留待复核。旧决策尚未开口，不采用其授权。
      if (unprocessed) conversation.push(["客户",unprocessed]);
      const turn=conversation.filter(([who])=>who==="客户").length;
      if (conversation.at(-1)?.[0]==="客户") thread.retain(turn,conversation.at(-1)[1]);
      if (unplayedDecision)
        positions=positions.filter(x=>x.turn!==turn || !["授权","答允"].includes(x.type));
      lastAction=null;
      awaitingReceipt=false;
      progress={intent:"客户补充未听清",pending:"核实最后的要求，暂不采用本轮许可"};
    }
    // 听到疑似发言却没有正式稿时，不能让后续单字沿用可能已经失效的许可问句。
    // 保留前面的客户原话及未完成事项，不向历史注入猜测的文字。
    question?.clear();
    heard=undefined;
    continuation=undefined;
    if (conversation.at(-1)?.[0]!=="未听清")
      conversation.push(["未听清",prompt("unknown")]);
    version++;
  }
  function played(text,receipt,kind) {
    if (kind==="opening") openingReceipt=receipt;
    if (receipt!=="done" || kind==="closing" || kind==="reminder") task?.clear();
    // 无法确认客户听到哪几个字时，不把整句或其中的问题当成已说完。
    continuation=undefined;
    thread.played(text,receipt,kind);
    question?.played(text,receipt,version);
    const intended=lastAction?.text===text && kind==="reply"?lastAction.info:"";
    // 只有对应整句确已播完，才允许下一轮回查原文。摘要失配不自动推定许可。
    heard=receipt==="done" && kind==="reply" && lastAction?.text===text?
      {ask:lastAction.ask,needsReview:lastAction.needsReview,move:lastAction.move}:undefined;
    task?.played?.(text,heard);
    if ((heard?.ask || heard?.needsReview) && /^[^?？]+[?？]$/u.test(text.trim())) {
      lastOfferAt=conversation.length;
    }
    if (receipt==="done" && ["reply","closing"].includes(kind) && lastAction?.text===text) awaitingReceipt=false;
    lastAction=null;
    conversation.push(receipt==="done"?[kind==="reminder"?"我方（无响应提醒）":"我方",text]:
      ["我方（被打断）",(intended?"原本想"+intended+"。":"")+"未完整播出，不能据此认定客户已回答"]);
    if (kind==="reply" && receipt==="done" && /[?？]/u.test(text) && progress.pending==="暂无")
      progress={...progress,pending:"等待客户回应"};
    version++;
  }
  return {name,opening,behavior,promptSnapshot,ask,missed,unplayed,tasks:thread.snapshot,discardQuestion:question?.clear,
    ...(work?{work}:{}),assessmentContext,captureReplay,replan:question?.replan,
    cancelStrategy:task?.clear,prepare,decide,played,progress:currentProgress};
}
module.exports={openStudio};
