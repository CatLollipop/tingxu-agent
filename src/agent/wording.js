"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const {heardRequest}=require("./intent");
const {ReferenceConfigError}=require("../studio/reference-config-error");
const generated=Symbol("已按岗位模板生成");
const referenceSource=Symbol("本轮实际采用的话术");
const reservedOfferNames=new Set(["keep","active","apology","stop","answerEnd","status","verify","error","allow"]);

function offerQuestionProblem(text) {
  if (!/^[^?？。！!；;<>]{3,47}[?？]$/u.test(text)) {
    if (!text || text.startsWith("## "))
      return {code:"missing_offer_question",reason:"还没有填写问句。请在标题的下一行写一句征求客户同意的话。",atHeading:true};
    if (!/[?？]$/u.test(text))
      return {code:"offer_question_mark",reason:"的问句缺少末尾问号。请写成一句明确征求客户同意的问话，并以问号结尾。"};
    if (/[?？。！!；;<>]/u.test(text.slice(0,-1)))
      return {code:"offer_question_format",reason:"的问句格式有误。只能写一个问句，末尾问号前不要出现其他问号、句号、叹号、分号或尖括号。"};
    return {code:"offer_question_length",reason:"的问句长度有误。请写 4 至 48 个字符，含末尾问号。"};
  }
  if (/[{}]/u.test(text.replace(prompt("slot"),"")))
    return {code:"offer_question_slot",reason:"的问句变量有误。若需代入客户的事项，只能使用一次 "+prompt("slot")+"。"};
}

// 每个岗位在参考话术里给操作命名。模型只能选择操作和具体事项，不能改变问句中的主体与渠道。
function formsOf(examples) {
  const lines=examples.split(/\r?\n/u),forms=new Map();
  const locations=new Map();
  const heading=prompt("heading");
  for (let i=0;i<lines.length;i++) {
    if (!lines[i].startsWith(heading)) continue;
    const name=lines[i].slice(heading.length).trim();
    const template=lines[i+1]?.trim()??"";
    if (!/^[\p{L}\p{N}]{1,16}$/u.test(name))
      throw new ReferenceConfigError("的征询名称格式有误。请在全角竖线「｜」后填写 1 至 16 个文字或数字。","征询",i+1,
        {code:"offer_name_format",name});
    if (reservedOfferNames.has(name))
      throw new ReferenceConfigError("占用了系统保留的征询名称。请换一个名称。","征询",i+1,
        {code:"offer_name_reserved",name});
    if (forms.has(name))
      throw new ReferenceConfigError("请为同一个征询名称只保留一条问句。","征询",i+1,
        {code:"duplicate_offer",name,firstLine:locations.get(name)});
    const problem=offerQuestionProblem(template);
    if (problem)
      throw new ReferenceConfigError(problem.reason,"征询",problem.atHeading?i+1:i+2,{code:problem.code,name});
    forms.set(name,template);
    locations.set(name,i+1);
  }
  return forms;
}

// 仅在岗位声明了行动依据时启用额外核对，旧岗位仍只使用征询模板。
function criteriaOf(examples,forms) {
  const rules=new Map();
  const heading=prompt("criteriaHeading");
  const locations=new Map();
  let active;
  for (const [i,line] of examples.split(/\r?\n/u).entries()) {
    if (line.startsWith("## ")) {
      active=undefined;
      if (!line.startsWith(heading)) continue;
      const name=line.slice(heading.length).trim();
      if (!forms.has(name)) {
        const message=name?"缺少同名征询。请补上「## 征询｜"+name+"」，或改用已有征询的名称。":
          "没有填写征询名称。请在全角竖线「｜」后填写已有征询的名称。";
        throw new ReferenceConfigError(message,"行动依据",i+1,{code:"missing_offer",name});
      }
      if (rules.has(name))
        throw new ReferenceConfigError("请把两处的分类合并到同一段。","行动依据",i+1,
          {code:"duplicate_criteria",name,firstLine:locations.get(name)});
      active=new Map();
      rules.set(name,active);
      locations.set(name,i+1);
    } else if (active && line.trim()) {
      const match=/^\s*([\p{L}\p{N}]{1,16})[:：]\s*(\S.+)$/u.exec(line);
      if (!match || active.has(match[1]))
        throw new ReferenceConfigError("请核对行动依据中的分类和说明。","行动依据",i+1);
      active.set(match[1],match[2].trim());
    }
  }
  for (const [name,rule] of rules) {
    if (!rule.size) throw new ReferenceConfigError("行动依据至少需要一项分类。","行动依据",locations.get(name));
  }
  return rules;
}

// 岗位可为具体行动依据声明一个可播的说明。在没有可独立保留的答疑时才补上。
function offerNotesOf(references,criteria) {
  const notes=new Map();
  const heading=prompt("offerNoteHeading");
  let active;
  for (const [i,line] of references.split(/\r?\n/u).entries()) {
    if (line.startsWith("## ")) {
      active=undefined;
      if (!line.startsWith(heading)) continue;
      const action=line.slice(heading.length).trim();
      if (!criteria.has(action) || notes.has(action))
        throw new ReferenceConfigError("请核对征询说明对应的操作。","征询说明",i+1);
      active=action;
      notes.set(action,new Map());
    } else if (active && line.trim()) {
      const match=/^\s*([\p{L}\p{N}]{1,16})[:：]\s*([^?？<>{}\p{Cc}]{4,79}。)$/u.exec(line.trim());
      const choices=notes.get(active);
      if (!match || !criteria.get(active).has(match[1]) || choices.has(match[1]))
        throw new ReferenceConfigError("请核对征询说明的行动分类和可播陈述。","征询说明",i+1);
      choices.set(match[1],match[2]);
    }
  }
  return notes;
}

// 只读取运营为单项答疑准备的可播陈述。运行时按模型已选答题主题精确匹配。
function verifiedRepliesOf(references,name) {
  const lines=references.split(/\r?\n/u),replies=new Map();
  const heading=prompt("answerHeading");
  for (let i=0;i<lines.length;i++) {
    if (!lines[i].startsWith(heading)) continue;
    const topic=lines[i].slice(heading.length).trim();
    const text=lines[i+1]?.trim().replaceAll(prompt("nameSlot"),name)??"";
    const invalidTopic=!topic || topic.length>40 || replies.has(topic);
    if (invalidTopic ||
        !/^[^<>?？{}\p{Cc}]{4,119}。$/u.test(text) || /[吗么]。$/u.test(text))
      throw new ReferenceConfigError("请核对参考话术中的核对答复名称和可播陈述。","核对答复",
        invalidTopic || !text || text.startsWith("## ")?i+1:i+2);
    replies.set(topic,text);
  }
  return replies;
}

// 话术中的答疑和操作必须各自成句。只用真实答疑记录支持的完整前句，不能把旧问句拼进新渠道。
function independentAnswer(source) {
  if (source.action!=="reply" || source.warning || !(source.groundedAnswer || source.items?.some(([,state])=>state==="答") ||
      source.answered?.length)) return "";
  const text=source.text.trim();
  if (!/[？?]/u.test(text)) return source.ask || source.needsReview?"":text;
  const prefix=text.replace(/[^。！!？?]*[？?]$/u,"").trim();
  return /[。！!]$/u.test(prefix) && !/[？?]/u.test(prefix)?prefix:"";
}

// 普通答疑的末句即使用句号，也可能另起一个选择话题。只处理独立陈述之后的直接引导，
// 同题资料、条件和多项答复仍保留原文。
function answerWithoutRedirect(source,answered="") {
  if (source.action!=="reply" || source.move || source.warning || source.ask || source.needsReview ||
      source.actionEvidence || source.marks?.length || source.withdrawn?.length || source.answered?.length ||
      source.items?.length!==1 || source.items[0][1]!=="答") return "";
  const answer=answered||independentAnswer(source);
  const turnElsewhere=/^(.{5,}[^\p{P}\s])[，,。]\s*([^。！？!?，,；;]+)。$/u.exec(answer);
  const offersGeneralTopic=/^(?:(?:我|我们)(?:这边)?(?:也|还)?)?(?:能|可以)(?:先|再|接着)?(?:给|跟)[您你](?:说|讲|介绍|说明)的是.{0,16}(?:公开信息|基本情况|一般信息|其他内容|相关情况)$/u;
  if (turnElsewhere && offersGeneralTopic.test(turnElsewhere[2])) return turnElsewhere[1]+"。";
  if (/[？?]/u.test(source.text)) return source.pending==="暂无"?answer:"";
  if (source.style?.floor!=="交还") return "";
  const parts=/^([^？?\n]+[。！!])\s*([^。！!？?\n]+)[。！!]$/u.exec(answer);
  if (!parts) return "";
  const tail=parts[2];
  const choosesTopic=/^(?:请问[，,]\s*)?[您你](?:现在|这边|还|更|先)*(?:是)?(?:想|愿意|要)(?:先|再|接着)?(?:了解|看看?|听|问|比较)(?:一下)?(?:哪|什么|[^，,]{1,16}的(?:哪(?:些)?方面|什么内容))/u;
  const offersDiscussion=/[，,]\s*(?:我|我们)(?:这边)?(?:也|都)?(?:能|可以)(?:再|直接)?[^，,。！？!?]{2,25}$/u;
  return choosesTopic.test(tail) && offersDiscussion.test(tail)?parts[1]:"";
}

// 事项里重复了模板的主体或动作，会变成「让客服协助您，请客服协助」。
// 只在完整末问的插槽边界可定位时借用另一稿的事项，主体和渠道仍取自决策选中的模板。
function helpFor(step,template,source,forms) {
  const [before,after]=template.split(prompt("slot"));
  const fits=value=>typeof value==="string" && /^[\p{L}]{2,16}$/u.test(value) &&
    !Array.from(value).some((_,i)=>i>=2 && (before+step.action).includes(value.slice(i-2,i+1)));
  const question=heardRequest(source),scope=scopeOf(source,forms);
  if (question && source.basis===step.basis && (!scope || scope===step.action) && question.endsWith(after)) {
    const suffix=before.split(/[，,]/u).at(-1);
    const offset=question.lastIndexOf(suffix);
    if (offset>=0 && suffix.length>=2) {
      const value=question.slice(offset+suffix.length,question.length-after.length);
      if (fits(value) && (scope || !fits(step.help))) return value;
    }
  }
  if (fits(step.help)) return step.help;
}

// 正文不等于已答事项。客户原话指向同一事项时，可复用已定稿的承接和帮助说明。
function offerTransition(source,step) {
  if (source.action!=="reply" || source.warning || source.needsReview ||
      source.move && source.move!=="offer") return "";
  const cited=source.actionEvidence?.[2]??source.basis;
  const chosen=step.actionEvidence?.[2]??step.basis;
  if (typeof cited!=="string" || typeof chosen!=="string" || !cited || !chosen ||
      !(chosen.includes(cited) || cited.includes(chosen))) return "";
  const text=source.text.trim();
  const ask=heardRequest(source);
  if (source.ask && (!ask || !text.endsWith(ask))) return "";
  const prefix=ask?text.slice(0,-ask.length).trimEnd():text;
  // 无清楚句界时不靠猜测拆出前置条件，避免将条件变成对另一项动作的无条件承诺。
  return /[。！!]$/u.test(prefix) && !/[？?]/u.test(prefix)?prefix:"";
}

const externalWork=/(?:已(?:经|替|为|给|帮)?|承诺|保证|一定会|马上|稍后|随后|(?:我方|我们?|这边)(?:先|就)?(?:会|将|让|安排|替您|帮您)|(?:^|[，,。！!；;])\s*(?:会|将))[^，,。！？?!；;]{0,16}(?:联系|回电|来电|打(?:个)?电话|加(?:您|你)?(?:的|个)?微信|发(?:送|给)|寄(?:送|给)|办理|安排|登记|提交|预约|申请|转交|转达|下单)/u;
const contactInstruction=/(?:^|[，,。！!；;])\s*(?:那|您|你|请|放心|就|先|耐心|留意|等|等着|等待)*(?:等|等着|等待|留意)(?:一下|一会儿|后续|顾问|销售|门店|客服|工作人员|的|回)*(?:电话|来电|回电)(?:就好|就行|就可以|即可|吧|了)?(?:[。！!，,；;]|$)/u;
const contactModes=[/电话|回电|来电/u,/微信/u,/短信/u,/邮箱|邮件/u];
const bareLimitation=/^[^。！？]{0,35}(?:我(?:们|这边)?|这边)(?:现在|目前|暂时|这会儿|还|直接|确实)*(?:没(?:有)?办法|无法|没法|不能|不便)[^。！？]{1,24}。$/u;

function claimsExternalWork(text) {
  return externalWork.test(text) || contactInstruction.test(text);
}

function reusableTransition(prefix,question) {
  // 问法是唯一的许可来源。只保留前面连续安全的陈述，避免跳过中间条件再拼接后文。
  for (const part of prefix.matchAll(/[^。！!]+(?:[。！!]|$)/gu)) {
    const sentence=part[0];
    if (claimsExternalWork(sentence) ||
        question!==undefined && contactModes.some(mode=>mode.test(sentence) && !mode.test(question)))
      return prefix.slice(0,part.index).trimEnd();
  }
  return prefix;
}

function renderOffer(step,forms,source,validate,note) {
  const template=forms.get(step.action);
  if (!template) return;
  const dynamic=template.includes(prompt("slot"));
  const help=dynamic && helpFor(step,template,source,forms);
  if (dynamic && !help) return;
  const question=template.replace(prompt("slot"),()=>help);
  const answer=independentAnswer(source);
  const bridge=answer||offerTransition(source,step);
  // 运营提供了具体的衔接解释时，优先于单纯说自己答不了的陈述。
  const prefix=bridge && !(note && !answer && bareLimitation.test(bridge))?reusableTransition(bridge,question):"";
  const original=(prefix || !note) && question===source.ask && source.text===prefix+question &&
    source.basis===step.basis;
  if (original && !validate(source)) return source;
  function candidate(lead,kept) {
    const plan={action:"reply",move:"offer",basis:step.basis,ask:question,[generated]:step.action,
      [referenceSource]:{label:"常用接法 · 征询｜"+step.action,text:template,field:"references"},
      text:lead+question,pending:prompt("progress"),progress:step.basis,info:prompt("progress"),
      items:kept?source.items:source.items?.map(([name])=>[name,"待"]),answered:kept?source.answered:[],
      withdrawn:source.withdrawn,sources:kept?source.sources:undefined,customerQuote:kept?source.customerQuote:undefined,
      marks:source.marks,style:source.style && {...source.style,pause:0}};
    if (heardRequest(plan) && !validate(plan)) return plan;
  }
  const full=prefix && candidate(prefix,prefix===bridge);
  if (full) return full;
  // 组合完仍需复核，避免保留的正文和新问法合起来超长或改变依据。
  if (!note && (!bridge || prefix) && (source.items?.some(([,state])=>state==="答") || source.answered?.length)) return;
  return candidate(note||"",false);
}
// 仅由渲染器生成的问句，或唯一匹配的完整模板，可以将同意挂到命名操作。
// 业务模型自报的名称不是许可。自由问句只保存原话，以免把另一项授权借过来。
function scopeOf(plan,forms) {
  const question=heardRequest(plan);
  if (!question) return;
  if (plan[generated]) return plan[generated];
  const fixed=[...forms].filter(([,template])=>{
    const [before,after]=template.split(prompt("slot"));
    if (after===undefined) return template===question;
    return question.startsWith(before) && question.endsWith(after) &&
      /^[\p{L}]{2,16}$/u.test(question.slice(before.length,question.length-after.length));
  });
  if (fixed.length===1) return fixed[0][0];
}

function noRepeat(source,reason=prompt("blocked")) {
  const answer=independentAnswer(source);
  const prefix=source.ask?reusableTransition(answer):answer;
  const complete=prefix && prefix===answer;
  const marks=Array.isArray(source.marks?.[0])?source.marks:[source.marks];
  return {action:"reply",text:prefix||prompt("acknowledge"),reason,
    marks:marks.filter(m=>m?.length && !["答允","授权"].includes(m[0])),
    items:complete?source.items:source.items?.map(([name])=>[name,"待"]),
    answered:complete?source.answered:[],withdrawn:source.withdrawn,unresolved:source.unresolved,
    pending:reason,progress:reason,info:reason};
}
module.exports={formsOf,criteriaOf,offerNotesOf,verifiedRepliesOf,scopeOf,renderOffer,noRepeat,independentAnswer,
  answerWithoutRedirect,claimsExternalWork,referenceSource};
