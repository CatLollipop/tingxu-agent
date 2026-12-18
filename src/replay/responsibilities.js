"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const {ServiceFailure}=require("./recovery.js");
const {mentionPrompt,mentionGrammar,cited,same}=require("./references.js");

const sidePrompt=prompt("side");
const valuesPrompt=prompt("values");
const questionPrompt=prompt("question");
const rolePrompt=prompt("role");
const servicePrompt=prompt("service");
const consentPrompt=prompt("consent");
const evidencePrompt=prompt("evidence");

const ownerPrompt=prompt("owner");
const visitPrompt=prompt("visit");
const salesFields=["车型","配置","价格","优惠","置换","库存","交期","金融","试驾","营业","时间"];

// 读和写分离。读阶段只看终稿到达时的历史，模型失败、重试或挂断不能留下半笔修改。
function createResponsibilities({generate}) {
  const ledger={claims:[],preferences:[],interest:[],responses:[]};
  async function classify(stage,system,input,options) {
    const grammar="root ::= "+options.map(v=>JSON.stringify(v)).join(" | ");
    const raw=await generate(stage,system,input,grammar);
    if (typeof raw!=="string" || !options.includes(raw.trim()))
      throw new ServiceFailure(stage,Error("对话判断超出范围"));
    return raw.trim();
  }
  async function read({text,previous,customer,adjacent,decoded,check,pending,refused}) {
    const pair={坐席:previous?.text||"",客户:text};
    const info={};
    // 在按主题合并之前记录两次提问数量，防止同主题的半个答复被当作全部交付。
    const counts=[decoded,check].map(list=>list.filter(a=>a.op==="提问" && salesFields.includes(a.field)).length);
    info.questions=Math.max(...counts);
    const both=(op,field)=>[decoded,check].every(list=>list.some(x=>x.op===op && x.field===field));
    const personal=decoded.filter(a=>["纠正","撤销"].includes(a.op) &&
      check.some(b=>["纠正","撤销"].includes(b.op) && a.field===b.field));
    // 可以确定谁有权决定，不代表已经确定改成什么，更不能据此撤单。
    if (personal.length===1 && (personal[0].op==="撤销" || ["试驾","意向","联系"].includes(personal[0].field)))
      info.preference=personal[0].field;
    const fixes=decoded.filter(a=>a.op==="纠正" &&
      check.some(b=>b.field===a.field && ["纠正","提问"].includes(b.op)));
    if (previous && fixes.length===1) {
      const {field}=fixes[0];
      const side=await classify("side",sidePrompt,{上次客户:customer?.text||"",坐席:previous.text,客户本句:text},
        ["事实","条件","型号","问题","其他"]);
      if (both("纠正",field) && (side==="条件" || side==="型号")) info.preference=field;
      if (side==="事实") {
        const owner=await classify("owner",ownerPrompt,{坐席:previous.text},["客户","外部","不明"]);
        if (owner!=="客户") {
          // 存在异议时禁止把外部事实写入个人条件。未听完、跨轮或归属不明则只记核实线索。
          const reading=info.reading={field,side:"事实",quote:text,playback:previous.id,receipt:previous.receipt};
          const statements=[...decoded,...check].filter(a=>a.field===field && a.op==="纠正" && cited(text,a.quote));
          if (owner==="外部" && adjacent && previous.receipt==="done") {
            const prior=(await generate("mention",mentionPrompt,{主题:field,坐席:previous.text},mentionGrammar)).trim();
            if (cited(previous.text,prior)) reading.prior=prior;
            const targets=statements.filter(s=>s.target).map(s=>s.target);
            const tasks=pending.filter(t=>t.source===customer?.source && t.field===field && targets.every(id=>t.id===id));
            if (tasks.length===1 && await classify("evidence",evidencePrompt,
                {问题:tasks[0].text,坐席:previous.text},["回答","未答"])==="回答")
              reading.link=tasks[0].id;
          }
          if (statements.length===2 && same(statements[0].quote,statements[1].quote) &&
              !same(reading.prior,statements[0].quote)) reading.candidate=statements[0].quote;
          // 无法逐字摘取时，整句和播放编号仍可供核验。不能凭模型补写的片段对外回应。
          if (!reading.candidate && !reading.prior && !reading.link) info.unclear=true;
          info.replace=field;
        } else info.owner="客户";
      }
      if (!info.replace && !fixes[0].target && side==="条件" && field==="车型" && both("纠正",field)) {
        // 车型推荐依赖使用条件。条件的变化不构成购买另一个型号的意愿。
        const result=await generate("values",valuesPrompt,{客户:text},'root ::= span "/" span\n'+mentionGrammar.split("\n")[1]);
        const [prior,value,...extra]=result.trim().split("/");
        info.replace=field;
        if (!extra.length && cited(text,prior) && cited(text,value) && !same(prior,value))
          info.reading={side:"需求",field:"用车条件",quote:text,prior,value};
        else info.unclear=true;
      }
      if (!info.replace && !decoded.some(a=>a.op==="提问" && a.field===field) &&
          check.some(a=>a.op==="提问" && a.field===field)) {
        const question=(await generate("question",questionPrompt,{客户:text},'root ::= [^\\r\\n]{1,56}')).trim();
        if (question!=="无" && question.length>=3 && text.includes(question) && fixes[0].quote===question) {
          info.question=question;
          info.replace=field;
        }
      }
    }
    if (!info.replace && both("提问","车型"))
      info.role=await classify("role",rolePrompt,pair,["事实异议","需求修订","另选","推荐","询问","接受","其他"]);
    if (decoded.some(a=>a.op==="提问" && salesFields.includes(a.field)) || info.question || info.reading?.side==="事实")
      info.visit=await classify("visit",visitPrompt,pair,["不邀","咨询","其他"]);
    // 把只表达感受、报出一个选项和真正的问题分开。没有独立问题证据时先听，不启动邀约。
    if (info.visit && !info.reading && !info.question &&
        (info.visit==="其他" || check.some(a=>a.op==="补充" && both("提问",a.field)))) {
      const quote=(await generate("question",questionPrompt,{客户:text},'root ::= [^\\r\\n]{1,56}')).trim();
      if (quote==="无" || quote.length<3 || !text.includes(quote))
        info.uncertainFields=decoded.filter(a=>a.op==="提问" && salesFields.includes(a.field)).map(a=>a.field);
    }
    if (adjacent && previous?.receipt==="done") {
      const service=await classify("service",servicePrompt,{坐席:previous.text},["到店","试驾","回电","其他"]);
      if (service!=="其他") {
        const answer=await classify("consent",consentPrompt,pair,["愿意","拒绝","其他"]);
        const veto=refused || info.visit==="不邀" || decoded.some(a=>a.op==="拒回电") ||
          decoded.some(a=>["提问","撤销","纠正"].includes(a.op));
        info.offer={service,answer:answer==="愿意" && veto?"待核":answer,playback:previous.id};
      }
    }
    return info;
  }

  function commit({info,result,text,previous,pending,add}) {
    const {source}=result;
    const {reading,offer}=info;
    result.questionCount=info.questions;
    if (info.uncertainFields?.length) result.questionUnclear=true;
    if (info.visit) result.visit=info.visit;
    // 同一事实后来即使被口头改过，也只说明又说过，不能当作第三方已经查证。
    if (previous?.receipt==="done") for (const c of ledger.claims) {
      if (!c.mentionedAgain && c.candidate && previous.id!==c.playback && previous.text.includes(c.candidate))
        c.mentionedAgain=previous.id;
    }
    if (reading?.side==="事实") {
      let task=pending.find(t=>t.id===reading.link);
      if (!task) task=add(reading.field,"verification");
      else task.version++;
      task.verify=true;
      reading.taskId=task.id;
      ledger.claims.push({...reading,source});
      result.recognized.push({field:reading.field,quote:text,status:"review",taskId:task.id});
    } else if (reading) {
      ledger.preferences.push({...reading,source});
      result.recognized.push({field:reading.field,quote:text,status:"recorded"});
      result.changes.push({field:reading.field,quote:reading.value,op:"纠正",source});
    }
    if (reading) result.reading=reading;
    else {
      const field=result.values?.[0]?.field || info.preference ||
        (info.owner==="客户" && result.changes.find(c=>c.op==="纠正")?.field);
      if (field && result.recognized.some(r=>r.field===field))
        result.reading={side:"需求",field};
    }
    for (const task of pending.filter(t=>result.asked.includes(t.id) && t.field==="车型")) {
      if (info.question) task.question=info.question;
      if (info.role==="推荐") task.reason="recommend";
      if (info.role==="另选") {
        const parent=pending.findLast(t=>t.id!==task.id && t.reason==="recommend");
        if (parent) {
          parent.version++;
          parent.followUp=task.id;
          task.follows=parent.id;
        }
        task.reason="recommend";
        ledger.preferences.push({source,quote:text,taskId:task.id});
      }
    }
    if (offer) {
      result.offer=offer;
      const interest={...offer,source};
      if (offer.answer==="愿意" && !result.review && !result.hold && !result.declined && !result.unconfirmed.length) {
        const field=offer.service==="试驾"?"试驾":offer.service==="到店"?"门店":"联系";
        const related=pending.filter(t=>(!info.unified || !t.verify) && (t.field===field || t.about?.includes(field)));
        // 意向只产生需确认的工作。没有预订、派单或回访权限，不能启动查店队列。
        if (info.separateInterest || !related.length) interest.taskId=add(field,"confirmInterest").id;
        else if (related.length===1) interest.taskId=related[0].id;
        else interest.review=true;
      }
      ledger.interest.push(interest);
    }
    const interest=ledger.interest.findLast(i=>i.taskId && i.answer==="愿意" && i.withdrawnAt==null);
    if (interest && !info.freezeInterest && result.location.city && !result.review && !result.storeId)
      interest.candidateLocation={source,city:result.location.city};
  }
  return {read,commit,ledger};
}
module.exports={createResponsibilities,salesFields};
