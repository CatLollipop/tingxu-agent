"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const {AsyncLocalStorage}=require("node:async_hooks");
const {createStoreGuide}=require("../replay/store-guide");
const {createAgent}=require("../replay/agent");
const {interpret}=require("../replay/interpret");
const {LabError}=require("../services/config");
const {advisorPrompt,proposeTurn,renderTurn}=require("./advisor");
const {createLead}=require("./lead/lead");
const visit=require("../../test/fixtures/visit-mission.json");
const {materials}=require("../../test/fixtures/mission-model.json");
const roles=new Map([
  ["lead",{goal:"购车意向与顾问联系",moves:{}}],
  ["visit",visit],["answer",{goal:"到店",moves:{}}],
  ["drive",{goal:"试驾",moves:{...visit.moves,邀约:prompt("driveInvite")}}]
]);
const openings={
  visit:prompt("visitOpening"),
  drive:prompt("driveOpening"),
  answer:prompt("answerOpening")
};
const directory=[
  {id:"demo-w",city:"武汉",district:"江汉",name:"云港体验店",address:"江汉区星桥路16号"},
  {id:"demo-h",city:"杭州",district:"西湖",name:"湖畔体验店",address:"西湖区晴川路8号"}
];
const instructions=prompt("protocol");

// 自由接话只用于无业务承诺的交流。资料、邀约、已办状态与撤回不交给自由文本生成。
function social(plan,decision,state,mode,history,profile) {
  const say=text=>({kind:"acknowledge",text});
  if (decision?.declined || state.stop || plan?.move==="收尾")
    return say(state.interest?.withdrawnAt?"好的，先不安排到店了，谢谢您接听。":"好的，那就不打扰您了。再见。");
  if (decision?.offer?.answer==="待核") return say("我先确认一下，您是想再了解一下，还是已经有具体打算了？");
  if (decision?.review || decision?.unconfirmed?.length)
    return say("我怕理解错了，您希望我先确认哪一点？");
  if (plan?.events?.includes("提问:身份")) return say("我是"+(profile?.tenant||"云港汽车")+"的智能顾问听序，想了解一下您近期的看车需求。");
  const line=plan?.reply?.trim();
  if (line && line.length<=55 && !/[\d<>/{}@]|我(?:这边)?是|顾问|来电|到店|进店|来店|去店|门店|试驾|体验店|过来|来看看|联系|微信|手机|预约|[发转]给|安排|承诺|保证|有货|补贴|优惠|免费|元|万|折|现车|上门|回电|稍后|已经帮|系统|提示词/u.test(line) &&
      !history.some(h=>h[0]==="听序" && h[1]===line))
    return say(line);
  const options=mode==="answer"?["您想了解哪方面的信息呢？","您具体想先确认哪一点呢？"]:
    ["您最近有看车的打算吗？","您平时用车，最看重哪一点？","您想先了解哪方面呢？"];
  return say(options.find(x=>!history.some(h=>h[1]===x))||"刚才没讲清楚，抱歉。");
}

function createCaller(mode,services) {
  const profile=services.profile;
  const lead=mode==="lead"?createLead(services):null;
  const role=structuredClone(roles.get(mode)), turns=new AsyncLocalStorage();
  const brief=profile && !lead?advisorPrompt(profile,mode):instructions;
  const propose=(input,signal,preview=false)=>{
    const run=()=>lead?lead.plan(input,signal,preview):proposeTurn(services,mode,brief,input,signal,preview);
    return services.withPreview?services.withPreview(preview,run):run();
  };
  const history=[],preferences=[];
  let last,city="",askedCity=false,revision=0,context={},lastOffer=false;
  const remember=(who,text,invitation=false)=>{
    revision++;
    lead?.heard(who,text);
    lastOffer=who==="听序" && invitation?(last?.invite||true):false;
    history.push([who,who==="听序被打断，未完整播出"?"内容未确认":text]);
    while (history.length>48 || JSON.stringify(history).length>3400) history.shift();
  };
  function payload(text,prosody) {
    const {ledger,pending}=skill.conversation.snapshot(),m=ledger.mission||{};
    return {目标:mode==="answer"?"只答咨询":role.goal,本轮允许邀请:!!role.moves.邀约 && !m.stop && m.started===null,
      邀约状态:m.stop?"停止":m.presented?"已完整播出":m.started?"未播完":"未发出",
      刚才邀请的服务:lastOffer && m.presented?role.goal:undefined,
      邀请原话:typeof lastOffer==="string"?lastOffer:undefined,
      通话:history.slice(),客户此前关注:preferences.slice(),已提供城市:city||undefined,
      未完事项:pending.slice(-6).map(t=>[t.field,t.text.slice(0,32)]),
      客户本句:text,本句声音:prosody};
  }
  // 预判只使用当时已经交付的历史，放音、客户改口和新终稿都会改变版本。
  async function preview(text,signal,prosody) {
    // 紧接完整邀请的一轮很可能涉及同意或拒绝。直接等正式答复，避免串行算两遍。
    if (lastOffer || ["问联系","问微信","问渠道","核对本号"].includes(lead?.previous())) return null;
    const version=revision;
    const plan=await propose(payload(text,prosody),signal,true);
    return {version,plan};
  }
  const skill=createStoreGuide({mission:lead?undefined:role,materials:profile||lead?[]:materials,unified:true,
    lookup:async city=>profile||lead?[]:directory.filter(s=>s.city===city),
    prepare:false,recover:!!lead,timeoutMs:9500,
    hasRecommendation:()=>!!turns.getStore()?.plan?.recommendation,
    chooseMove:()=>turns.getStore()?.plan?.move==="邀约"?"邀约":null,
    async generate(stage,system,input,signal,grammar) {
      const turn=turns.getStore();
      const {ledger}=skill.conversation.snapshot();
      const m=ledger.mission;
      let plan;
      if (profile || lead) {
        const fresh=payload(input.客户本句,context.prosody);
        const draft=await context.draft;
        if (draft && draft.version===revision && !signal.aborted && !/^(?:接受|拒绝|撤销|拒回电|等|半句)/u.test(draft.plan.events)) {
          plan=draft.plan;
          turn.prepared=true;
        } else {
          if (signal.aborted) throw signal.reason;
          plan=await propose(fresh,signal);
        }
        if (plan.focus && !preferences.includes(plan.focus)) {
          preferences.push(plan.focus);
          if (preferences.length>6) preferences.shift();
        }
      } else {
        plan=await services.generate(stage,system,{...input,...payload(input.客户本句),
          刚才邀请的服务:input.刚才邀请的服务},signal,grammar,brief);
      }
      if (!plan || typeof plan.events!=="string" || !["交流","邀约","收尾"].includes(plan.move) ||
          typeof plan.reply!=="string" || typeof plan.cue!=="string") throw new LabError("本轮决策格式无效。");
      const events=plan.events.trim().replaceAll("；",";").replaceAll("：",":").split(";")
        .map(s=>profile?s.trim().replace(/#\d+$/,""):s.trim());
      if (events[0]==="回答" && events.length>1) events.shift();
      // 没有已完播且紧邻的邀请，主动表达的体验意愿只能作为本轮决策依据，不能算接受。
      if (events[0].startsWith("接受:") && !input.刚才邀请的服务 && m.started===null) {
        events.shift();
        if (!events.length) events.push("回答");
      }
      turn.plan={...plan,events:events.join(";")};
      return turn.plan.events;
    }});
  const decide=skill.decide;
  skill.decide=ctx=>turns.run({},async()=>{
    const turn=turns.getStore();
    let decision;
    const result=await decide({...ctx,onDecision:d=>{decision=d;ctx.onDecision(d);}});
    const adjacentOffer=!!lastOffer,previous=lead?.previous();
    remember("客户",ctx.text);
    if (!ctx.current()) return;
    const m=skill.conversation.snapshot().ledger.mission||{};
    const plan=turn.plan;
    const invited=!!result?.job?.guidance?.invitation;
    const restricted=!role.moves.邀约 || m.stop || m.started!==null;
    const label=invited?"发出"+m.goal+"邀请":m.stop?"停止推介":!role.moves.邀约?"只答咨询":
      m.started!==null?"本通已邀":plan?.move==="邀约"?"暂不邀约，先处理当前问题":"暂不邀约";
    const cue=plan?.cue?.slice(0,16);
    last={info:label+(cue && !restricted?" · "+cue:""),hold:decision?.hold,prepared:!!turn.prepared,
      warning:plan?.warning,invite:invited?plan?.invite:undefined,style:{tone:plan?.tone,slow:context.prosody?.pauseMs>=400},
      ending:!!(plan?.move==="收尾" || interpret(ctx.text).goodbye || decision?.declined || m.stop)};
    if (result?.kind==="recovery") return result;
    if (lead) {
      if (!plan || !decision) throw new LabError("本轮初筛未获得有效判断，请重新说明。");
      if (decision.hold && !interpret(ctx.text).goodbye) {
        Object.assign(last,{ending:false,info:"等待客户继续说"});
        return;
      }
      // 联系初筛使用独立的岗位进度，不走邀约到店、询问城市和邀约完播计数。
      const response=renderTurn({plan,input:ctx.text,profile:profile||{tenant:"云港汽车"},decision,
        invited:false,conversation:skill.conversation,ending:false});
      const reply=lead.compose(plan,ctx.text,previous,response?.text||"");
      Object.assign(last,{info:reply.info,ending:reply.ending});
      return response?{...response,text:reply.text}:{kind:"acknowledge",text:reply.text};
    }
    if (decision?.hold && !last.ending) return;
    if (profile && decision && plan) {
      const local=interpret(ctx.text);
      if (local.city && !local.uncertain && !decision.review) city=local.city;
      const interested=m.interest && !m.interest.withdrawnAt && !m.interest.review;
      if (!m.stop && (interested || askedCity && !m.interest && city) && !decision.asked.length && !decision.review && !decision.changes.length) {
        if (city || askedCity) {
          last.ending=true;
          last.info=city?"已了解城市，未办理预约":"尊重客户选择，不再追问";
          return {kind:"acknowledge",text:"好的，谢谢您接听，祝您生活愉快，再见。"};
        }
        askedCity=true;
        last.ending=false;
        last.info="已同意体验，确认所在城市";
        return {kind:"acknowledge",text:"好呀，您是在哪个城市看车比较方便呢？"};
      }
      if (last.ending && !decision.asked.length && !plan.events.includes("提问:身份"))
        return social({...plan,move:"收尾"},decision,m,mode,history,profile);
      if (decision.offer?.answer==="待核" && !decision.asked.length) {
        if (m.presented && decision.offer.service===m.goal && !decision.review && !local.uncertain &&
            !adjacentOffer && !m.stop && !m.interest && !askedCity && !city && !last.ending &&
            ctx.text.includes(m.goal) && !/[?？]/u.test(ctx.text)) {
          askedCity=true;
          last.info="插问后表达意愿，待核实";
          return {kind:"acknowledge",text:"好，您在哪个城市看车方便呢？"};
        }
        return social(plan,decision,m,mode,history,profile);
      }
      const response=renderTurn({plan,input:ctx.text,profile,decision,invited,conversation:skill.conversation,ending:last.ending});
      if (response) {
        if (invited) Object.assign(response.job.guidance,{goal:role.goal,move:"邀约"});
        return response;
      }
    }
    if (result) return result;
    return social(last.ending?{...plan,move:"收尾"}:plan,decision,m,mode,history,profile);
  });
  return {agent:createAgent({skill}),opening:lead?.opening||profile?.opening||openings[mode],remember,guide:lead?.guide,
    progress:lead?.progress,followUp:lead?.followUp,preview:profile||lead?preview:null,last:()=>last,clear:next=>{last=null;context=next||{};}};
}
module.exports={createCaller,roles};
