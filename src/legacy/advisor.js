"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);

const {LabError}=require("../services/config");
const {factLine}=require("../services/profile");
const {interpret}=require("../replay/interpret");
const {subjects}=require("../replay/conversation");
const canonical=s=>s.normalize("NFKC").toLowerCase().replace(/\s+/gu,"");
const phrase=s=>canonical(s).replace(/[\p{P}]/gu,"");
const noncall=/门店不少|门店很多|肯定有车|还有库存|有现车|现车充足|实车(?:已经|已)?到了|(?:我|帮您).{0,4}(?:约个|约好|安排|预约)|已(?:经)?(?:为您|给您|帮您)?(?:约好|预约|登记|安排|通知|提交|记录在系统)|(?:安排|让|通知|叫).{0,6}(?:销售|顾问|专员).{0,6}(?:找您|加您|联系|回电|打电话)|加.{0,3}微信|(?:给我|留|提供|告诉我).{0,6}(?:号码|电话|住址)|(?:我|稍后|会).{0,5}(?:回电|给您发|联系您|上门试驾)|保证|一定有|[有备]现车[。，！]|https?:|[<>@{}]|[0-9]{7,}/iu;
const propose=/到店(?:看|体验|感受|坐|试)|(?:来|进|过来)(?:我们|附近|一下|趟)?(?:店|门店)|(?:安排|方便|有空|愿意|要不要|欢迎|要不).{0,12}(?:试驾|试乘|试一|坐坐|看实车|到店|门店)|(?:到店|进店|试驾).{0,15}[吗呢呀？?]/u;
const tones=new Set(["自然","温和","轻快","认真"]);
const goals={visit:prompt("visit"),drive:prompt("drive"),answer:prompt("answer")};
const eventFields=new Set([...Object.keys(subjects),"预约时间","提车时间"]);

// 固定的岗位与资料保持在请求前缀，每通的声音、待办和历史单独传入。模型只提议，不写业务状态。
function advisorPrompt(profile,mode) {
  const text=prompt("protocol").replaceAll("{{目标}}",()=>goals[mode]).replaceAll("{{品牌}}",()=>profile.tenant);
  return [profile.salesPolicy,text].join("\n\n");
}
function validEvents(events) {
  if (typeof events!=="string" || !events || events.length>180) return false;
  const parts=events.split(";");
  return parts.length<=4 && parts.every((part,i)=>{
    if (/^(?:提问|澄清):/.test(part)) return eventFields.has(part.split(":")[1]) && part.split(":").length===2;
    if (/^(?:城市|区域)=[\p{Script=Han}]{1,12}$/u.test(part)) return true;
    if (i) return false;
    if (["回答","等","半句","质疑:关注记录"].includes(part)) return parts.length===1;
    return /^(?:顾虑|缓邀|离题|已购|否认:意向|拒回电|撤销:试驾|(?:接受|拒绝):(?:到店|试驾|回电)|选中:(?:车系|类别|属性)=[^;=/#]+|纠正:车系=[^;=/#]+\/[^;=/#]+)$/u.test(part);
  });
}

// 识别完整目录名，长名称包含短名称时只取具体版本。疑似换车、比较或没有明确对象时仍给完整目录。
function mentions(profile,text) {
  const line=canonical(text);
  return profile.products.filter(p=>line.includes(canonical(p.name)))
    .filter((p,_,all)=>!all.some(q=>q!==p && canonical(q.name).includes(canonical(p.name))));
}
function overlap(text,prior) {
  const normalize=s=>phrase(s).replace(/[零一二三四五六七八九]/gu,ch=>"零一二三四五六七八九".indexOf(ch));
  const a=normalize(text),b=normalize(prior);
  let matched=0;
  for (let i=2;i<a.length;i++) if (b.includes(a.slice(i-2,i+1))) matched++;
  return matched;
}
// 版本表按列核对。只识别目录里实际存在的版本标签，长标签优先，避免把加号版本当成基础版。
function versionConflict(product,line) {
  const versions=product.text.split("\n").map(row=>row.split("|")).filter(c=>c.length===3 && c[0]!=="版本")
    .map(([name,price,features])=>({name:canonical(name).replace(/版本?$/u,""),facts:canonical(price+"|"+features)}))
    .filter(v=>v.name.length>=2).sort((a,b)=>b.name.length-a.name.length);
  if (versions.length<2) return false;
  let current;
  const value=canonical(line);
  for (let i=0;i<value.length;i++) {
    const label=versions.find(v=>value.startsWith(v.name,i));
    if (label) {current=label;i+=label.name.length-1;continue;}
    if (value[i]!=="【") continue;
    const end=value.indexOf("】",i);
    if (end<0) break;
    const fact=value.slice(i+1,end);
    const version=versions.find(v=>v.name===fact.replace(/版本?$/u,""));
    if (version) current=version;
    else if (current && !current.facts.includes(fact) && versions.some(v=>v.facts.includes(fact))) return true;
    i=end;
  }
  return false;
}
// 先给顾问当前要用的产品知识。客户问商务条件时才取政策表，防止找不到参数时拿优惠充数。
function adviseInput(profile,mode,input) {
  const prior=input.通话.findLast(t=>t[0]==="听序")?.[1]||"";
  const named=mentions(profile,input.客户本句);
  const priorNames=input.通话.map(([_,line])=>mentions(profile,line)).findLast(list=>list.length);
  const target=named.length?named:priorNames;
  const current=target?.length===1?target[0]:null;
  const changing=current && named.length && priorNames?.some(p=>p.id!==current.id);
  // 复述产品说明可能是质疑，重复邀约原话则可能是在明确答应。将两段证据隔开。
  const explained=input.刚才邀请的服务?
    (input.邀请原话 && prior.endsWith(input.邀请原话)?prior.slice(0,-input.邀请原话.length):""):prior;
  const repeated=overlap(input.客户本句,explained)>=3 && overlap(input.客户本句,input.邀请原话||"")<3;
  const brief=phrase(input.客户本句).length<=2;
  const discussed=input.通话.filter(([who])=>who==="听序").length>1;
  const bareName=named.length===1 && !/[?？]/u.test(input.客户本句) &&
    canonical(input.客户本句).replace(canonical(named[0].name),"").replace(/[\p{P}版]/gu,"").length===0;
  const commercial=interpret(input.客户本句).topics.includes("price") ||
    /利息|金融|首付|贷款|置换|优惠|补贴|活动|权益|折扣|保养|质保|赠送|预算|多少钱|便宜/u.test(input.客户本句);
  const category=current?.text.split("|")[0].match(/[（(]([^）)]+)[）)]/u)?.[1];
  const introduced=category && input.通话.some(([role,line])=>role==="听序" &&
    canonical(line).includes(canonical(current.name)) && canonical(line).includes(canonical(category)));
  // 客户已经听过定位时，从本轮资料拿掉这段摘要，防止每次追问都从车型分类重新讲起。
  const detail=introduced?current.text.replace(/[（(][^）)]+[）)]/u,""):current?.text;
  const catalog=(current?profile.catalogText.split("\n")[0]+"\n["+current.id+"] "+detail:profile.catalogText);
  const guide=[];
  if (introduced) guide.push(prompt("introduced"));
  if (current) guide.push(prompt("current"));
  if (input.客户此前关注.length) guide.push(prompt("context").replaceAll("{{关注}}",()=>input.客户此前关注.join("、")));
  if (changing) guide.push(prompt("changing"));
  if (repeated) guide.push(prompt("repeated"));
  else if (overlap(input.客户本句,explained)>0) guide.push(prompt("overlap"));
  if (discussed) guide.push(prompt("discussed"));
  const allow=input.本轮允许邀请 && !bareName && !repeated && !brief;
  if (allow)
    guide.push(prompt("invite").replaceAll("{{目标}}",()=>goals[mode])
      .replaceAll("{{服务}}",mode==="drive"?"试驾":"进店"));
  else guide.push(prompt("noInvite"));
  if (!input.刚才邀请的服务) guide.push(input.邀约状态==="已完整播出"?
    prompt("heardThenQuestion"):
    prompt("notHeard"));
  if (brief) guide.push(prompt("brief"));
  if (input.刚才邀请的服务) guide.push(prompt("invited"));
  if (input.邀约状态==="已完整播出") guide.push(prompt("heard"));
  guide.push(prompt("end"));
  if (bareName) guide.push(prompt("bareName"));
  const selected=commercial?catalog:catalog.split("\n").map(row=>{
    const columns=row.split("|");
    if (columns.length>=8) return columns[0];
    if (columns.length===3) return columns[0]+" "+columns[2];
    return /^(通用权益|全系通用)/u.test(row)?"":row;
  }).filter(Boolean).join("\n");
  const {客户本句,通话,...rest}=input;
  return {本轮资料:selected,...rest,通话,已介绍定位:introduced||undefined,仅点名车型:bareName?current.name:undefined,复述上轮:repeated,本轮允许邀请:allow,本轮提醒:guide.join(""),客户本句};
}
function checkPlan(raw,profile,mode,input) {
  const fail=message=>{throw new LabError(message);};
  if (typeof raw?.reply!=="string" || !["交流","邀约","收尾"].includes(raw.move))
    fail(prompt("invalidReply"));
  let events=String(raw.events||"").trim().replaceAll("；",";").replaceAll("：",":").replace(/^回答;/,"").replace(/#\d+(?=;|$)/gu,"");
  if (["收尾","交流","邀约","补充","确认","推荐","拒绝邀约","结束"].includes(events)) events=events==="拒绝邀约"?"拒绝:"+input.目标:"回答";
  if (/^纠正:车系=[^;/]+$/u.test(events)) events+="/-";
  if (input.仅点名车型 && /^提问:(?:配置|车型)$/u.test(events)) events="选中:车系="+input.仅点名车型;
  if (mode!=="answer" && typeof raw.refusal==="string" && raw.refusal.trim().length>=2 &&
      input.客户本句.includes(raw.refusal) && /^(?:回答$|提问:|接受:)/u.test(events)) {
    const questions=events.split(";").filter(e=>e.startsWith("提问:"));
    events=["拒绝:"+(mode==="visit"?"到店":"试驾"),...questions].join(";");
  }
  if (events==="回答" && /身份|机器人|人工|AI/iu.test(raw.cue+" "+input.客户本句) &&
      /智能顾问|机器人|人工智能|AI/iu.test(raw.reply)) events="提问:身份";
  if (input.复述上轮 && !input.刚才邀请的服务 && events.startsWith("接受:")) events="回答";
  if (!validEvents(events)) fail(prompt("invalidEvents"));
  const hold=["半句","等"].includes(events);
  if (raw.move==="收尾" && !hold && !events.includes("提问:") && !events.startsWith("接受:")) {
    return {events,move:"收尾",cue:"结束沟通",invite:"",reply:"好的，谢谢您接听，再见。",tone:"温和"};
  }
  const product=profile.products.find(p=>p.id===raw.product);
  let text=raw.reply.trim(),invite=typeof raw.invite==="string"?raw.invite.trim():"";
  const canInvite=mode!=="answer" && input.本轮允许邀请 && raw.move!=="收尾" && (raw.move==="邀约" || invite) && !hold &&
    !/^(?:拒|撤|已购|否认|质疑|缓邀|接受|提问:身份)/u.test(events);
  if (!canInvite) invite="";
  else if (raw.invite==null) {
    text="";
    invite=mode==="drive"?"您想来试驾一下吗？":"您想来店里看看实车吗？";
  }
  if (hold) text="";
  // 一段独立的重复推介不应拖累前面的有效答复。保留完整答句，含有请求或承诺的混合句仍需重拟。
  if (events.startsWith("拒绝:") && events.includes(";提问:")) {
    text=text.split(/(?<=[。！!？?])/u).filter(s=>!/[?？]/u.test(s)).join("");
    if (!text) fail(prompt("closeQuestion"));
  }
  const sentences=text.split(/(?<=[。！!？?])/u);
  const category=product?.text.split("|")[0].match(/[（(]([^）)]+)[）)]/u)?.[1];
  if (input.已介绍定位 && category && sentences.length>1 &&
      phrase(sentences[0]).replace(/^(?:嗯|好|哦|好的)/u,"")===phrase(product.name+"是"+category))
    text=sentences.slice(1).join("");
  if (sentences.length>1 && phrase(sentences[0]).length>=10 && !events.startsWith("接受:") && (invite || !canInvite) &&
      sentences.slice(1).every(s=>propose.test(s)) && !propose.test(sentences[0]))
    text=sentences[0];
  if (events.startsWith("接受:") && !input.刚才邀请的服务 && input.邀约状态!=="已完整播出") {
    if (input.本轮允许邀请) fail(prompt("noOffer"));
    events="回答";
  }
  // 报价、配置等来自同一款车的已知片段。校验片段后再去除标记，不把整行促销拼进回答。
  const quotes=[];
  const unmark=line=>line.replace(/【([^【】]+)】/gu,(_,value)=>{
    if (!product || !canonical(product.text).includes(canonical(value)) || value.length<2)
      fail(prompt("invalidQuote"));
    quotes.push(value);
    return value;
  });
  const clean=unmark(text);
  const evidence=quotes.slice();
  if (product && (versionConflict(product,text) || versionConflict(product,invite)))
    fail(prompt("version"));
  const unquoted=canonical((text+"。"+invite).replace(/【[^【】]+】/gu,"")).replaceAll(canonical(product?.name||" "),"");
  invite=unmark(invite);
  if (noncall.test(clean.replace(/(?:没|是否)有现车/gu,"")+invite) || /[【】\n]/u.test(clean+invite)) fail(prompt("unsupported"));
  if (raw.product && !product) fail(prompt("unknownProduct"));
  if (product) {
    const spoken=mentions(profile,clean+invite);
    if (spoken.some(p=>p.id!==product.id) ||
        input.本轮资料 && !input.本轮资料.includes("["+product.id+"] "))
      fail(prompt("mixedProduct"));
  }
  const source=canonical(product?.text||"");
  if (/标配|全系(?:都|均|有|配)/u.test(unquoted))
    fail(prompt("standard"));
  // 邀请中提到的配置也要核对，不能靠漏标车型或在前文说一句不确定就带出其他车的配置。
  const catalog=canonical(profile.catalogText);
  for (const fragment of unquoted.match(/[\p{Script=Han}]{4,}/gu)||[]) {
    for (let j=0;j<=fragment.length-4;j++) {
      const word=fragment.slice(j,j+4);
      if (!source.includes(word) && catalog.includes(word))
        fail(prompt("configuration"));
    }
  }
  const numbers=unquoted.match(/\d+(?:\.\d+)?(?:万元|万|元|公里|毫米|米|伏|度|%|折|寸|英寸)|[一二三四五六七八九十百千万]+(?:万元|千元|公里|毫米)/gu)||[];
  if (numbers.some(n=>!source.includes(n)))
    fail(prompt("evidence"));
  if (propose.test(clean) && !(events.startsWith("接受:") && input.刚才邀请的服务))
    fail(prompt("separate"));
  if (invite && (!(mode==="drive"?/试驾/u:/来店|进店|到店|门店|店里|展厅|看实车/u).test(invite) ||
      mode==="visit" && /试驾/u.test(invite) || !/(?:要不|方便|愿意|[吗呢呀么吧？?])/u.test(invite)))
    fail(prompt("wrongService"));
  // 超长先精简邀约，保留完整的产品说明和限制，避免为十几个字重跑模型或裁掉条件。
  if (invite && clean.length+invite.length>80) {
    const short=mode==="visit"?"您愿意到店看看吗？":"您想来试驾一下吗？";
    invite=clean.length+short.length<=80?short:"";
  }
  if (!hold && (!clean && !invite || clean.length+invite.length>80)) fail(prompt("tooLong"));
  const prior=input.通话.findLast(r=>r[0]==="听序")?.[1]||"";
  if (input.复述上轮 && /^(?:对|是的|没错|确实是|您说得对|嗯，您说的)/u.test(clean))
    fail(prompt("missingReason"));
  if (clean && phrase(clean).length>=15 && overlap(clean,prior)/phrase(clean).length>0.54)
    fail(prompt("repeatReason"));
  if (clean && input.通话.some(([role,line])=>role==="听序" && phrase(line)===phrase(clean+invite)))
    fail(prompt("repeatReply"));
  const questions=line=>line.match(/[^。！？!?]*[？?]/gu)?.map(phrase).filter(q=>q.length>=7)||[];
  const recent=input.通话.filter(r=>r[0]==="听序").slice(-5).flatMap(r=>questions(r[1]));
  if (questions(clean).some(q=>recent.includes(q)))
    fail(prompt("repeatQuestion"));
  if (raw.move==="收尾" && !events.startsWith("接受:") && /[?？]$/u.test(clean)) fail(prompt("endQuestion"));
  const details=product?.text.split("\n").map(row=>row.split("|").length>=8?row.split("|").slice(1).join("|"):row).join("\n");
  const recommendation=!!product && (evidence.some(q=>canonical(details).includes(canonical(q))) || overlap(clean,details)>=5);
  if (events==="提问:车型" && product && !recommendation && !/[?？]|缺少|没有|核实|无法确认/u.test(clean))
    fail(prompt("missingDetail"));
  return {events,move:invite?"邀约":raw.move==="收尾"?"收尾":"交流",product:product?.id||0,
    field:raw.invite===undefined?raw.field:undefined,reply:clean,invite,evidence,recommendation,tone:tones.has(raw.tone)?raw.tone:"自然",
    cue:input.复述上轮?"客户复述，核对理解":typeof raw.cue==="string"?raw.cue.slice(0,16):"",
    focus:typeof raw.focus==="string" && input.客户本句.includes(raw.focus)?raw.focus.slice(0,18):""};
}

// 只有终稿校验有效时才交由岗位决定是否邀请。校验失败允许一次带原因的重拟，不拿固定的反问顶替。
async function proposeTurn(services,mode,brief,input,signal,preview=false) {
  input=adviseInput(services.profile,mode,input);
  const ask=payload=>services.generate("advisor","",payload,signal,null,brief);
  const raw=await ask(input);
  try {return checkPlan(raw,services.profile,mode,input);}
  catch (err) {
    if (!(err instanceof LabError) || preview || signal.aborted) throw err;
    const retry=await ask({...input,上次未发送的答复:raw?.reply?.slice?.(0,85),
      重拟要求:err.message+" "+prompt("retry")});
    try {return checkPlan(retry,services.profile,mode,input);}
    catch (invalid) {
      if (!(invalid instanceof LabError)) throw invalid;
      // 不读出无依据的内容。保留问题待核并说明本轮为什么不能给出确定答案。
      const closing=raw?.move==="收尾" || retry?.move==="收尾";
      const events=[raw?.events,retry?.events].find(e=>validEvents(e) && !e.startsWith("接受:"))||"回答";
      return {events,move:closing?"收尾":"交流",invite:"",product:0,tone:"认真",cue:"内容待核",
        warning:invalid.message,reply:closing?"好的，感谢您接听，再见。":"刚才这点我没有足够的依据，得请门店销售核实。"};
    }
  }
}

function renderTurn({plan,input,profile,decision,invited,conversation,ending}) {
  const {events}=plan;
  const identity=events.includes("提问:身份");
  const fact=plan.field && events==="提问:"+plan.field?factLine(profile,plan,input):"";
  let text=identity?"我是"+profile.tenant+"的AI智能顾问听序。"+(ending?"抱歉打扰您了。":/抱歉|不好意思/u.test(plan.reply)?"刚才没答好，抱歉。":""):
    fact||plan.reply;
  if (!identity && !fact && /我是.{0,10}顾问/u.test(text) && !/AI|智能/u.test(text)) text="您好，您最近主要打算怎么用车呀？";
  if (invited && !identity) text+=plan.invite;
  if (!text) return;
  const answers=[];
  const pending=conversation.snapshot().pending;
  // 选车常要先问用途。只在紧接着的一轮补答上个单独的推荐请求，不能清掉报价、核实或纠错。
  const prior=pending.filter(t=>t.source===decision.source-1 && t.field==="车型" && !t.reason && !t.condition && !t.verify);
  const continued=!decision.asked.length && events==="回答" && plan.recommendation && prior.length===1 &&
    pending.filter(t=>t.source===decision.source-1).length===1;
  if ((decision.asked.length===1 || continued) && !decision.review && (identity || fact || plan.recommendation) &&
      !decision.unconfirmed.length && !decision.changes.length) {
    const ticket=conversation.ticket(continued?prior[0].id:decision.asked[0]);
    const task=pending.find(t=>t.id===ticket?.id);
    const column={价格:2,优惠:3,置换:4,金融:6}[task?.field];
    const cell=profile.rows?.[plan.product-1]?.[column];
    const unresolved=/核实|确认不了|说不准|不确定|没有依据|没写|不了解|查不到|不清楚/u.test(text);
    const supported=column?cell && plan.evidence?.some(q=>canonical(cell).includes(canonical(q))) &&
      !(task.field==="价格" && /落地|到手|办完|成交/u.test(input)):["车型","配置"].includes(task?.field);
    if (task && (identity?task.field==="身份":fact?task.field===plan.field:!unresolved && supported))
      answers.push({id:identity?"identity":"profile-"+plan.product,ticket});
  }
  return {kind:"guide",text,job:{guidance:{answers,invitation:invited,referral:invited,
    unanswered:decision.asked.filter(id=>!answers.some(a=>a.ticket.id===id))}}};
}
module.exports={advisorPrompt,proposeTurn,renderTurn,checkPlan};
