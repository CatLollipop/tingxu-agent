"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const yieldConflict=prompt("yieldConflict");

// 模型只能选交流状态、说话方式和语义边界。任意数字、音色、控制标签不能直通合成。
// 未提供或格式异常沿用音色默认设置，表达字段损坏不重跑业务判断。
function voiceStyle(tuple,action) {
  if (!["reply","clarify","verify","offer","confirm","answerEnd","end","reuse"].includes(action) ||
      !Array.isArray(tuple) || tuple.length!==3) return;
  const [state,requested,at]=tuple;
  if (!["平常","犹豫","顾虑","纠正","积极","匆忙","不耐","未知"].includes(state) ||
      !["自然","温和","认真","轻快","利落"].includes(requested) || (!["交还","引导","转问","致歉"].includes(at) && (!Number.isInteger(at) || at<0 || at>3))) return;
  // 只消解明显相冲的表演指令，不按声强强制设定情绪，也不影响决定的业务动作。
  const tone=requested==="轻快"?
    ({纠正:"认真",不耐:"认真",匆忙:"利落",顾虑:"温和",犹豫:"温和"}[state]??requested):requested;
  const brief=state==="匆忙" || state==="不耐" || tone==="利落";
  // 交还和直接引导都自然说完这句话。交还不产生 wait，不延长静默，也不跳过正常校验。
  const floor=typeof at==="string"?at:undefined;
  const pause=(floor && floor!=="转问") || brief || ["end","answerEnd","verify","confirm","reuse"].includes(action)?0:at;
  return {state,tone,pause,...(floor?{floor}:{})};
}

// 业务动作决定能否发问。普通答复和纯致歉里的额外问句不得直接播出。
function checkTurn(plan) {
  if (plan?.action!=="reply" || !plan.voice || typeof plan.text!=="string") return;
  const style=voiceStyle(plan.voice,plan.move||plan.action);
  if (!style?.floor) return;
  if (plan.move || plan.ask) return;
  const answers=plan.items?.some(([,state])=>state==="答") || plan.answered?.length;
  if (style.floor==="致歉" && (/[?？]/u.test(plan.text) || !answers && /[。；！!]\s*\S/u.test(plan.text)))
    return prompt("apologyConflict");
  // 引导和转问都需要给客户留下一个问题。二者仅句式不同，按正文确定节奏，不重跑。
  if (style.floor==="交还" && /[?？]|[吗么][。！!]?$/u.test(plan.text.trim())) return yieldConflict;
}

// 只接收模型已经选定的独立主句。话权冲突不能丢失用户条件、证据、权限或待答。
// 只允许交还时去掉独立可选末问，或纯致歉时仅保留一条完整的致歉句。
function primaryReply(plan,input) {
  const waiting=input.客户仍在等??[];
  const answersOwnItem=waiting.length===1 && plan.items?.length===1 && plan.items[0][0]===waiting[0][1];
  const clearQuestion=plan.items?.length===1 && /^[^?？]+[?？]$/u.test(input.客户本句?.trim()??"");
  if (plan.action!=="reply" || plan.move || plan.ask || plan.basis || plan.actionEvidence || plan.marks?.length ||
      plan.answered?.some(id=>!answersOwnItem || waiting[0][0]!==id) || plan.withdrawn?.length || plan.sources?.length ||
      plan.items?.length>1 || plan.items?.some(([,state])=>state!=="答") || waiting.length && !answersOwnItem || input.已播征询 || input.续说 ||
      input.与我方重叠 && !clearQuestion || input.含义未核实轮次?.length || plan.delta || plan.aim) return;
  const floor=voiceStyle(plan.voice,"reply")?.floor;
  if (!["交还","致歉"].includes(floor)) return;
  const parts=/^((?:[^。；？！!?\n]{5,64}。){1,2})\s*([^。；？！!?\n]+[。？?])$/u.exec(plan.text.trim());
  if (!parts || /[“”「」『』"（）()《》\d]/u.test(parts[1])) return;
  if (/^(?:但|不过|除非|如果|否则)/u.test(parts[2].trim())) return;
  if (floor!=="致歉" && !/[？?]$/u.test(parts[2])) return;
  if (floor==="致歉" && (parts[1].length>20 || /。.*。/u.test(parts[1]) || plan.items?.length)) return;
  return {...plan,text:parts[1]};
}

// 根据完整、即将播出的正文安排停顿。只看语义标点，不从客户的词汇猜测业务意图。
// 预合成和最终播放共用这个函数，避免重拟后的文字接手错误节拍。
function cadence(style,action,text) {
  if (!style?.floor || !["reply","clarify","offer"].includes(action) || !text) return style;
  const question=/^[^?？]+[?？]$/u.test(text.trim());
  const boundary=question?/[。；][^。；]+[?？]$/u.test(text.trim()):/^[^。；?？!！]+[。；][^。；?？!！]+。?$/u.test(text.trim());
  const floor=question?(boundary?"转问":"引导"):style.floor==="致歉"?"致歉":"交还";
  const brief=style.tone==="利落" || ["匆忙","不耐"].includes(style.state);
  // 一整句较长的解释中，两侧都有充分内容且只有一个逗号时，允许自然换气。
  const breath=!brief && action==="reply" && floor==="交还" &&
    /^[\p{Script=Han}]{8,}，[\p{Script=Han}]{8,}。$/u.test(text);
  const pause=breath?1:brief || !boundary?0:question?"转问":"分句";
  return {...style,floor,pause};
}

// 文字线索只提示模型留意交流语言。产品名、外语引文和明确要求使用另一种语言都交给语义判断。
function languageCue(text) {
  if (/\p{Script=Han}/u.test(text)) return;
  const words=text.match(/(?<![\p{L}\d])\p{Script=Latin}+(?:['’]\p{Script=Latin}+)*(?![\p{L}\d])/gu);
  if (!words || words.length<3 || !words.some(w=>w.length>2)) return;
  return prompt("language");
}

// 补稿可以更正未经证实的事实或金额，不允许补稿改变原决策的声音或恢复被删去的断点。
function repairedVoice(plan) {
  const style=voiceStyle(plan.voice,plan.move||plan.action);
  if (style) return {...style,pause:0};
}

// 只统计本通正式发言的近况，不在预判、重拟或模型请求时累计。跨话筒绝对音量不可比。
function dialogueExpression(recent=[]) {
  function context(conversation=[]) {
    // 只回顾已播完的短起句。略过开场、未播完和客户的填充音，避免模仿客户或生硬地轮换口头禅。
    const starts=[];
    for (let i=conversation.length-1,seen=0;i>0 && seen<2;i--) {
      const [who,text]=conversation[i];
      if (who!=="我方") continue;
      seen++;
      const start=/^([\p{Script=Han}]{1,4})[，。！]/u.exec(text)?.[1];
      if (start) starts.unshift(start);
    }
    // 提醒模型别连续盘问。被截断的末问可能没听全，不把它和此前的问题串起来。
    let questions=0;
    for (let i=conversation.length-1;i>=0 && questions<3;i--) {
      const [who,text]=conversation[i];
      if (who==="客户") continue;
      if (who!=="我方" || !/[？?]\s*$/u.test(text)) break;
      questions++;
    }
    if (!recent.length && !starts.length && questions<2) return;
    return {...(recent.length?{近期声学观测:recent.slice()}:{}),
      ...(starts.length?{我方近期短起句:starts}:{}),...(questions>=2?{我方最近三轮连续提问数:questions}:{})};
  }
  function observe(turn,metrics) {
    if (!metrics || !Number.isFinite(metrics.durationMs)) return;
    const {durationMs,pauseMs,energyDb,pitchTrend}=metrics;
    recent.push({客户轮:turn,durationMs,pauseMs,energyDb,pitchTrend});
    if (recent.length>3) recent.shift();
  }
  // 客户下一句简答不能同时绑定两件事。不要自动剪掉前半段，那里可能有条件或否定。
  function ambiguousOffer(plan) {
    if (plan?.move==="offer" && /[?？].*[?？]/u.test(plan.text)) return prompt("multiple");
  }
  return {primaryReply,checkTurn,yieldConflict,cadence,languageCue,ambiguousOffer,instructions:prompt("protocol"),field:prompt("field"),offerField:prompt("offerField"),review:prompt("review"),context,observe,voiceStyle,repairedVoice,captureReplay:()=>recent};
}
module.exports={dialogueExpression};
