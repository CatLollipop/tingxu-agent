"use strict";
const {salesFields}=require("./responsibilities.js");
const {createMaterials}=require("./materials.js");

// 这里控制岗位权限，不根据客户措辞猜答案。只有销售需要落实的事项才引导到店。
const titles={库存:"现车情况",交期:"提车时间",价格:"具体价格",优惠:"适用的优惠",置换:"置换条件",
  金融:"贷款方案",试驾:"试驾安排",配置:"具体配置",时间:"试驾时间",营业:"营业时间",车型:"车型信息"};
const applies=t=>salesFields.includes(t.field) && (t.field!=="时间" || t.about?.includes("试驾"));
const changesScope=item=>["地点","门店","车型","配置"].includes(item.field);
function currentScope(ledger,confirmed) {
  if (ledger?.scopeChanged || (ledger?.focus?.车系 && ledger.focus.车系!==confirmed.vehicle)) return {};
  return confirmed;
}

function createSales({materials,scope,generate,conversation,catalog,mission,hasRecommendation}) {
  const lookup=catalog || createMaterials({materials,generate});
  const confirmed={...scope};
  const available=new Set(materials.filter(m=>m?.online===true &&
    ["车型","配置","价格","优惠","营业"].includes(m.field)).map(m=>m.field));
  function verified(unit,field,scope,decision,position,count) {
    if (decision.single.clarify.includes(field)) return null;
    const exact=lookup.options({scope}).filter(m=>m.question===unit && m.field===field);
    // 一句有多问时，编号不能从第一问借到第二问。切分不一致时仅允许逐题原文命中。
    const choice=exact.length===1?exact[0]:count===decision.questionCount &&
      decision.single.answers.find(a=>a.field===field && a.position===position);
    if (!choice) return null;
    return lookup.match({field,scope,text:unit,kind:choice.kind,id:choice.id});
  }
  let invited=false,blocked=false;
  function observe(result,refused) {
    if (refused || result.declined || result.visit==="不邀" || result.offer?.answer==="拒绝") blocked=true;
    if (result.offer && result.offer.service!=="回电") invited=true;
  }
  function start(job,id) {
    // 第一帧才消耗邀请机会。被打断也不追着问第二遍。
    if (mission) return mission.start(job.guidance,id);
    if (job?.guidance?.invitation) invited=true;
  }
  function guided(decision,parts,answers,unanswered) {
    // 业务原文和策略独立。资料完整时仍可以在答完后推进，未知事项不能靠邀约销账。
    const action=mission.action(decision,parts.length>0,unanswered);
    if (action) parts.push(action.text);
    if (!parts.length) return;
    const invitation=!!action?.invitation;
    return {kind:"guide",text:parts.join(""),job:{guidance:{answers,unanswered,invitation,referral:invitation,
      ...(action?{goal:action.goal,move:action.move}:{})}}};
  }
  async function reply({decision,state,text,current}) {
    const single=decision.single;
    if (single?.recordDispute) return {kind:"acknowledge",text:"抱歉，我这边无法核实这条记录，先不打扰您了。"};
    if (single?.stopped && !decision.asked.length) return {kind:"acknowledge",text:"明白了，那就不打扰您了。"};
    if (mission && decision.offer?.answer==="拒绝" && !decision.asked.length)
      return {kind:"acknowledge",text:"好，明白了。"};
    if (!mission && single && decision.offer?.answer==="待核" && !decision.asked.length && !blocked)
      return {kind:"acknowledge",text:"您刚才是想了解一下具体安排吗？"};
    if (single && !decision.asked.length && decision.offer?.answer==="愿意" && decision.offer.service!=="回电" &&
        !blocked && !decision.review && !decision.declined)
      return {kind:"acknowledge",text:mission?"明白，您有这个意向，目前还没有正式预约。":"您在哪个城市比较方便呢？"};
    const disputed=decision.reading?.side==="事实" ? decision.reading : null;
    const tasks=state.pending.filter(t=>applies(t) && (decision.asked.includes(t.id) || t.id===disputed?.taskId));
    const possible=decision.unconfirmed.filter(a=>a.op==="提问" && applies(a) && available.has(a.field));
    if (decision.review || decision.questionUnclear || decision.unconfirmed.some(a=>a.op!=="提问")) return;
    if (!tasks.length && !possible.length) {
      if (mission && !decision.asked.length) return guided(decision,[],[],[]);
      return;
    }
    const issue=tasks.find(t=>t.id===disputed?.taskId);
    const questions=tasks.filter(t=>t.id!==issue?.id && !t.verify);
    if (!questions.length && !issue && (!possible.length || decision.visit!=="咨询")) return;
    if (issue && !disputed.prior && !disputed.candidate) return;
    // 确认条件由业务在通话开始时传入。后续修订有歧义时不能沿用旧报价上下文。
    const invalid=state.updates.some(u=>u.recognized?.some(changesScope) ||
      u.location?.city && u.location.city!==confirmed.city || u.unconfirmed?.some(changesScope) && u.source!==decision.source) ||
      state.fields.some(f=>changesScope(f) && f.quote!==confirmed[{地点:"city",车型:"vehicle",配置:"variant"}[f.field]]);
    const fields=[...new Set([...questions,...possible].map(t=>t.field))].filter(f=>available.has(f));
    const answers=[],parts=[],unanswered=[];
    const clauses=text.split(/(?<=[?？])/u).map(s=>s.trim()).filter(Boolean);
    const missing=new Set();
    if (issue) {
      // 争议的依据是原先的问题，客户提出的候选没有证明力。
      parts.push("抱歉，刚才那句我没有可靠的资料能确认。");
      unanswered.push(issue.id);
    }
    if (questions.length || possible.length) {
      // 问号只是划分候选的边界。每段各自核对，不能用第一段的资料销掉同一句里的其他问题。
      const units=clauses.length<=4?clauses:[text];
      for (const [position,unit] of units.entries()) {
        const hits=[];
        if (clauses.length<=4 && !issue && current()) for (const field of fields) {
          if (!current()) return;
          const found=catalog ? verified(unit,field,invalid?{}:currentScope(state.ledger,confirmed),decision,position,units.length) :
            await lookup({field,text:unit,scope:invalid?{}:confirmed});
          if (found) hits.push({...found,field});
        }
        if (hits.length!==1) {missing.add(unit);continue;}
        const hit=hits[0];
        if (answers.some(a=>a.id===hit.id)) continue;
        parts.push(hit.answer);
        answers.push({id:hit.id,field:hit.field});
      }
      if (decision.questionCount>answers.length) missing.add(text);
      for (const task of questions) {
        const hit=answers.find(a=>a.field===task.field);
        if (hit && !missing.size && !possible.length && answers.length===questions.length &&
            answers.length===units.length && task.reason!=="confirmInterest" && !task.condition)
          hit.ticket=conversation.ticket(task.id);
        else unanswered.push(task.id);
      }
    }
    if (!current()) return;
    const needs=issue || missing.size || questions.some(q=>!answers.some(a=>a.field===q.field));
    if (single?.possibleAnswer && !issue && !answers.length && !single.clarify.length && !hasRecommendation?.()) return;
    if (single && needs && !issue && !blocked && !answers.length) {
      const focus=state.ledger.focus;
      // 先确定要比较什么、关心什么。问题仍留在待办，澄清不等于答过或同意到店。
      const broad=questions.some(q=>q.field==="车型") && !focus.用车条件 &&
        !focus.车系 && !focus.类别;
      const unspecified=!focus.车系 && !confirmed.vehicle && !single.followUp && questions.some(q=>["价格","优惠"].includes(q.field));
      // 对练顾问已给出有资料依据的推荐时，交由岗位继续判断邀约权限。
      if (single.clarify.length || (broad && !hasRecommendation?.()) || unspecified)
        return {kind:"acknowledge",text:broad?"您选车最看重哪方面呢？":"您想了解的是哪款车呢？"};
    }
    let invitation=false,referral=false;
    if (needs) {
      if (!issue) {
        const one=questions.length===1 && !answers.length && clauses.length===1;
        const label=one?titles[questions[0].field]:"您问的这些情况";
        parts.push((answers.length?"剩下的问题":label)+"我这边还没法确认。");
      }
      if (!mission && !blocked && !invited && (questions.length || issue) && !decision.declined) {
        referral=true;
        invitation=decision.visit==="咨询" || Boolean(issue) || questions.some(q=>q.about?.includes("试驾"));
        if (invitation) parts.push("您方便到店跟销售确认一下吗？");
        else parts.push("这得请门店销售核实。");
      }
    }
    if (!parts.length || !answers.length && !tasks.length) return;
    if (mission) return guided(decision,parts,answers,unanswered);
    return {kind:"guide",text:parts.join(""),job:{guidance:{answers,unanswered,invitation,referral}}};
  }
  return {reply,start,observe};
}
module.exports={createSales,currentScope};
