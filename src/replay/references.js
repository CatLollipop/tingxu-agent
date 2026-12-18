"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const {ServiceFailure}=require("./recovery.js");

// 整通判断负责发现事项，局部读法只核对具体对象或两个主题的归属。
const previousPrompt=prompt("prior");
const subjectPrompt=prompt("subject");

const stancePrompt=prompt("stance");

const mentionPrompt=prompt("mention");

const stanceGrammar=['root ::= "无" | "否定" | "提问" | "选择=" span', 'span ::= [^;；：:＝.，。!?、 >|/\\r\\n=]{1,20}'].join('\n');
const mentionGrammar=['root ::= span', 'span ::= [^;；：:＝.，。!?、 >|/\\r\\n=]{1,20}'].join('\n');

// 判断相同必须覆盖整个值。仅用于比对，引用始终保留原始写法。
const key=value=>value.replace(/[！-～]/gu,c=>String.fromCharCode(c.charCodeAt(0)-0xfee0))
  .toLowerCase().replace(/\s+/gu,"");
const same=(left,right)=>Boolean(left && right && key(left)===key(right));
const span=/^[^;；：:＝.，。!?、 >|/\r\n=]{1,20}$/u;
const cited=(text,value)=>value && value!=="-" && value!=="无" && span.test(value) && text.includes(value);

const scopePrompt=prompt("scope");
const scopeGrammar='root ::= "无" | [12] (";" [12])?';
const originalPrompt=prompt("original");
const rejectedPrompt=prompt("rejected");
const comparisonPrompt=prompt("comparison");
const actionPrompt=prompt("action");

function createReferences({generate,conditions}) {
  const facts=new Map();

  async function inspect(stage,prompt,input,format,valid) {
    const result=await generate(stage,prompt,input,format);
    if (typeof result!=="string" || !valid(result.trim()))
      throw new ServiceFailure(stage,Error("模型输出不符合约定"));
    return result.trim();
  }

  // 只在两次完整理解都指向有关联的主题时解释分歧，不从局部模型增加其他任务。
  async function resolve({text,source,previous,decoded,check,pending,recognized}) {
    let actions=decoded.slice();
    const values=[];
    const proposals=[...decoded,...check];
    // 两次理解中的无效摘录只能触发复核。争议主题重新从已播原话提取。
    if (previous?.receipt==="done" && decoded.some(x=>["纠正","待核"].includes(x.op) &&
        ["联系","试驾"].includes(x.field)) && await polarity(text)==="否定") {
      const field=await inspect("action",actionPrompt,{坐席:previous.text},
        'root ::= "试驾" | "联系" | "无"',v=>["试驾","联系","无"].includes(v));
      if (field!=="无") {
        if (!recognized.some(x=>x.field===field)) recognized.push({field,quote:text,playback:previous.id});
        actions.push({op:"待核"});
      }
    }
    if (proposals.some(a=>a.op==="待核")) return {actions,values};

    // 只有动作与其属性才会合并。两个信息问题（如地点与店名）有可能要分别答。
    for (const a of decoded.filter(x=>x.op==="提问" && ["时间","地点"].includes(x.field))) {
      if (check.some(b=>b.field===a.field && b.op==="提问")) continue;
      const owners=check.filter(b=>b.op==="提问" && ["试驾","联系","资料"].includes(b.field) &&
        conditions[a.field]?.includes(b.field));
      if (owners.length!==1 || decoded.some(b=>b.field===owners[0].field)) continue;
      const fields=[owners[0].field,a.field];
      const choice=await inspect("scope",scopePrompt,{候选:fields.map((f,i)=>[i+1,f]),客户:text},scopeGrammar,
        v=>v==="无" || /^[12](;[12])?$/.test(v));
      if (choice==="2") {
        actions=actions.map(x=>x===a?{...a,about:[owners[0].field],verified:true}:x);
      }
    }

    if (!previous) return {actions,values};
    const fields=new Set(decoded.filter(a=>["纠正","提问"].includes(a.op) &&
      check.some(b=>b.field===a.field && ["纠正","补充","提问"].includes(b.op))).map(x=>x.field));
    for (const field of fields) {
      // 名称核验只处理产品咨询，不能把时间、地点或联系方式当作产品名。
      if (field!=="车型") continue;
      const sameTopic=proposals.filter(x=>x.field===field);
      if (sameTopic.some(x=>x.op==="撤销" || x.target) || sameTopic.every(x=>x.op==="提问")) continue;
      const corrections=[decoded,check].map(list=>list.find(x=>x.field===field && x.op==="纠正"));
      const value=await contrast(field,text,previous,source,pending,corrections);
      if (value) {
        values.push(value);
        actions=actions.filter(x=>x.field!==field || x.op==="提问" &&
          check.some(b=>b.op==="提问" && b.field===field));
        actions.push({op:"纠正",field,quote:value.want||text,verified:true});
      } else if (decoded.some(x=>x.op==="纠正" && x.field===field)) {
        // 两个主题标签一致仍不能把否定句写成新的名称。
        actions.push({op:"待核"});
      }
    }
    return {actions,values};
  }

  const polarity=text=>inspect("stance",stancePrompt,{客户:text},stanceGrammar,
    v=>["无","否定","提问"].includes(v) || v.startsWith("选择=") && span.test(v.slice(3)));
  const mention=(field,text)=>inspect("mention",mentionPrompt,{主题:field,坐席:text},mentionGrammar,v=>span.test(v));

  async function contrast(field,text,previous,source,pending,corrections) {
    const known=facts.get(field);
    const [stage,stance,old]=await Promise.all([
      inspect("prior",previousPrompt,{主题:field,原话:previous.text},
        'root ::= "多项" | "单项" | "未定" | "重问"',v=>["多项","单项","未定","重问"].includes(v)),
      polarity(text),mention(field,previous.text)
    ]);
    // 选择题里出现过的选项没有被坐席认定，客户作答时也不能排除另一项。
    if (stage==="多项" || stage==="未定" || stance==="提问") return;
    const repeat=known?.want && same(text.replace(/[\p{P}\s]+$/u,""),known.want);
    const want=stance.startsWith("选择=") ? stance.slice(3) : repeat ? known.want : null;
    if ((want && !cited(text,want)) || (!want && stance!=="否定")) return;

    // 上句只是请客户重说时，只能回指唯一未解决的原问题。绝不从其他主题找替代。
    let reject=old,evidence;
    if (stage==="重问") {
      const open=pending.filter(t=>t.field===field);
      if (!want || open.length!==1 || previous.receipt!=="done") return;
      const task=open[0];
      reject=known?.want || await inspect("original",originalPrompt,{主题:field,客户:task.text},
        mentionGrammar,v=>span.test(v));
      if (!known?.want && !cited(task.text,reject)) return;
      evidence={role:"客户",source:known?.chosenAt || task.source};
    } else {
      if (!cited(previous.text,reject) && want) {
        // 坐席可能把型号、类别和参数连说。只在双方原文中都找到同一被否定对象时才恢复。
        const denied=await inspect("rejected",rejectedPrompt,{主题:field,客户:text},
          mentionGrammar,v=>span.test(v));
        reject=cited(text,denied) && !want.includes(denied) ? denied : null;
      }
      const earlier=known?.excluded.find(e=>same(e.value,reject));
      if (!cited(previous.text,reject) || previous.receipt!=="done" && !earlier) {
        // 被打断的播报不能证明旧值。但客户的明确修正可先留作待核目标，禁止据此播报。
        if (!known && want && previous.receipt==="interrupted" && corrections.every(a=>a?.quote?.includes(want)))
          return {field,want,reject:null,source,provisional:true,evidence:{role:"客户",source}};
        return;
      }
      evidence=earlier?.evidence || {role:"坐席",playback:previous.id};
    }
    if (same(reject,want)) return;
    // 两次整通理解都未认定有纠正时，客户可能仅仅在回答。额外核实抽出的对象是否真是具体型号。
    if (stage==="单项" && !corrections.some(Boolean) && !known) {
      const focus=await inspect("subject",subjectPrompt,{主题:field,原话:previous.text},
        'root ::= "具体" | "未定" | "重问"',v=>["具体","未定","重问"].includes(v));
      if (focus!=="具体") return;
    }
    if (want && text.includes(reject) &&
        (text.replace(want,"").includes(reject) || text.replace(reject,"").includes(want))) {
      const mode=await inspect("comparison",comparisonPrompt,{客户:text},
        'root ::= "比较" | "更正" | "其他"',v=>["比较","更正","其他"].includes(v));
      if (mode!=="更正") return;
    }
    return {field,want,reject,evidence,source};
  }
  function commit(change) {
    const {field,want,reject,evidence,source}=change;
    const prior=facts.get(field);
    const excluded=(prior?.excluded||[]).filter(e=>!same(e.value,want));
    if (reject && !excluded.some(e=>same(e.value,reject))) excluded.push({value:reject,source,evidence});
    const current=want || (same(prior?.want,reject) || prior?.provisional ? null : prior?.want||null);
    const changed=!prior || (!same(current,prior.want) && current!==prior.want) || excluded.length!==prior.excluded.length ||
      prior.provisional!==Boolean(change.provisional) || Boolean(reject && !prior.excluded.some(e=>same(e.value,reject)));
    const fact={field,want:current,excluded,version:(prior?.version||0)+Number(changed),
      provisional:Boolean(change.provisional),newChoice:Boolean(want && !same(want,prior?.want)),
      chosenAt:want ? source : current ? prior.chosenAt : null,source};
    facts.set(field,fact);
    return fact;
  }
  function allows(field,value,version) {
    const f=facts.get(field);
    return Boolean(f && !f.provisional && f.version===version && typeof value==="string" && same(value,f.want) &&
      !f.excluded.some(e=>same(value,e.value)));
  }
  return {resolve,commit,allows,snapshot:()=>[...facts.values()]};
}
module.exports={createReferences,mentionPrompt,mentionGrammar,cited,same};
