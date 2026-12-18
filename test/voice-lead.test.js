"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {setImmediate:flush}=require("node:timers/promises");
const {session}=require("../src/session/session");

const products=[{id:1,name:"枫帆",text:"枫帆（旅行车）\n后排座椅可放平"}];
const profile={
  tenant:"示例车行",name:"意向初筛",opening:"您好，最近有在看车吗？",max:180,wait:10,
  products,catalogText:"[编号] 车型\n[1] "+products[0].text
};
const base={
  events:"回答",buy:"未知",wechat:"未知",phone:"未知",contact:"未知",sameNumber:"未知",
  scope:"未知",quote:"",next:"答疑",reply:"",ask:"",cue:"",product:0,tone:"自然"
};
const confirmNumber=/本号|这个号|这个手机|当前号|这个电话|接听.{0,8}号|尾号|手机号|现在.{0,6}号码/;
const wechatYes=/微信.{0,3}同意|同意.{0,3}微信/;
const wechatNo=/微信.{0,3}拒绝|拒绝.{0,3}微信/;
const phoneYes=/电话.{0,3}同意|同意.{0,3}电话/;

// 让同一个意向判断分别遇到完播和打断。仅替代模型与合成，授权状态由真实会话更新。
async function connect(t,scenario=profile) {
  const log=[];
  let plan;
  const {receive,close}=session("lead",{
    profile:scenario,meter:{estimatedYuan:()=>0},
    async generate(){return plan;},
    async speak(text,signal,emit){emit(Buffer.from([1,0]));}
  },event=>log.push(event));
  t.after(close);
  const last=type=>log.findLast(e=>e.type===type);
  async function play(msg,interrupt=false) {
    const prior=last("audio");
    receive(msg);
    await flush();
    assert.equal(last("error"),undefined);
    const audio=last("audio");
    assert.notEqual(audio,prior);
    assert.equal(last("tail").id,audio.id);
    receive({type:"play",id:audio.id});
    if (interrupt) receive({type:"abort",id:audio.id});
    // 已被打断时，迟到的完播回执也不应让下一句短答获得确认资格。
    receive({type:"done",id:audio.id});
    return {said:audio.text,...last("state")};
  }
  await play({type:"dial"});
  return (text,answer,interrupt=false)=>{
    plan={...base,...answer};
    return play({type:"text",text},interrupt);
  };
}

async function askWechat(say,interrupt=false) {
  const offer=await say("打算换车，别打电话，我还想继续了解。",{
    buy:"有意",buyQuote:"打算换车",phone:"拒绝",quote:"别打电话",next:"问微信",
    continueInterest:"继续咨询",continueQuote:"我还想继续了解"
  },interrupt);
  assert.match(offer.said,/微信/);
  assert.doesNotMatch(offer.said,confirmNumber);
  assert.doesNotMatch(offer.said,/到店|试驾/);
  assert.doesNotMatch(offer.intent,wechatYes);
  return offer;
}

test("仅拒电话仍想继续了解时可以征询微信，明确同意后再核对本号，口头确认不等于已办理",async t=>{
  const say=await connect(t);
  await askWechat(say);
  const consent=await say("可以加我微信。",{
    wechat:"同意",quote:"可以加我微信",next:"核对本号",ask:"微信是您现在接听的这个手机号吗？"
  });
  assert.match(consent.intent,wechatYes);
  assert.match(consent.said,confirmNumber);
  assert.equal(consent.ended,false);
  const end=await say("是的，就是这个号。",{
    sameNumber:"是",quote:"就是这个号",next:"结束",reply:"谢谢您接听，再见。"
  });
  assert.match(end.intent,wechatYes);
  assert.match(end.intent,/本号/);
  assert.doesNotMatch(end.said,/已加|已经|已登记|已通知|会联系/);
  assert.equal(end.ended,true);
});

for (const [name,interrupt,text] of [
  ["微信提议被打断后的泛泛肯定",true,"可以。"],
  ["微信提议完播后的单字附和",false,"嗯。"]
]) test(name+"即使模型误标同意也不能问本号",async t=>{
  const say=await connect(t);
  await askWechat(say,interrupt);
  const result=await say(text,{
    wechat:"同意",quote:text,next:"核对本号",ask:"您微信是这个手机号吗？"
  });
  assert.doesNotMatch(result.intent,wechatYes);
  assert.doesNotMatch(result.said,confirmNumber);
});

test("客户拒绝微信，模型提出核对本号也不执行",async t=>{
  const say=await connect(t);
  await askWechat(say);
  const result=await say("微信就不要加了。",{
    wechat:"拒绝",quote:"微信就不要加了",next:"核对本号",ask:"您微信是这个手机号吗？"
  });
  assert.match(result.intent,wechatNo);
  assert.doesNotMatch(result.said,confirmNumber);
  assert.doesNotMatch(result.said,/方便加|加您微信/);
});

test("同意电话沟通不代表开放微信渠道",async t=>{
  const say=await connect(t);
  const result=await say("别加微信，只能给我打电话。",{
    wechat:"拒绝",phone:"同意",contact:"同意",quote:"别加微信，只能给我打电话",
    next:"结束",reply:"好的，谢谢您接听。"
  });
  assert.match(result.intent,phoneYes);
  assert.match(result.intent,wechatNo);
  assert.doesNotMatch(result.said,confirmNumber);
  assert.doesNotMatch(result.said,/加您微信|会给您打电话/);
});

test("仅问配置时先给有依据的回答，不能由产品好奇推断联系许可",async t=>{
  const say=await connect(t);
  const result=await say("枫帆的后排能放平吗？",{
    events:"提问:配置",product:1,quote:"后排能放平吗",reply:"枫帆的【后排座椅可放平】。",
    next:"答疑",cue:"咨询后排"
  });
  assert.match(result.said,/后排座椅可放平/);
  assert.doesNotMatch(result.said,/微信|手机号|回电|到店|试驾/);
  assert.doesNotMatch(result.intent,wechatYes);
  assert.doesNotMatch(result.intent,phoneYes);
});

test("明确拒绝所有联系时直接道别，模型提议也不再追问",async t=>{
  const say=await connect(t);
  const result=await say("我不打算买车，别加微信也别打电话了。",{
    buy:"无意",wechat:"拒绝",phone:"拒绝",contact:"拒绝",quote:"别加微信也别打电话了",
    next:"问微信",ask:"让顾问加您微信好吗？"
  });
  assert.equal(result.ended,true);
  assert.doesNotMatch(result.said,/[?？]|加您微信|手机号|到店|试驾/);
  assert.doesNotMatch(result.intent,wechatYes);
  assert.doesNotMatch(result.intent,phoneYes);
});

test("答配置后只解释谁联系，单独记录加微信发资料的许可，不因拒电话提前结束",async t=>{
  const say=await connect(t);
  const ask=await say("准备换辆枫帆，后排能放平吗？",{
    events:["回答","提问:配置"],product:1,buy:"有意",buyQuote:"准备换辆枫帆",
    reply:"枫帆的【后排座椅可放平】。",next:"问微信",ask:"方便让门店顾问加您微信吗？"
  });
  assert.match(ask.said,/后排座椅可放平/);
  assert.doesNotMatch(ask.said,/微信|联系/);
  const who=await say("你是说能不能加我微信？",{
    events:["提问:联系"],wechat:"同意",quote:"加我微信",next:"核对本号",
    reply:"是门店顾问，您愿意才加。"
  });
  assert.doesNotMatch(who.intent,wechatYes);
  assert.doesNotMatch(who.said,confirmNumber);
  assert.equal(who.pending,"暂无");
  const accept=await say("加我微信只发资料，别给我打电话，可以吗？",{
    wechat:"同意",phone:"拒绝",scope:"资料",quote:"加我微信只发资料，别给我打电话",next:"核对本号"
  });
  assert.match(accept.intent,wechatYes);
  assert.match(accept.intent,/电话拒绝.*仅限资料/);
  assert.match(accept.said,confirmNumber);
  const end=await say("对，就是现在接电话的这个手机号。",{
    sameNumber:"是",contact:"拒绝",wechat:"拒绝",phone:"同意",quote:"现在接电话的这个手机号",next:"结束"
  });
  assert.match(end.intent,/微信同意.*电话拒绝.*微信本号已确认.*仅限资料/);
  assert.equal(end.ended,true);
});

test("拒收短信不抹掉微信许可，随后撤回不能保留旧授权",async t=>{
  const say=await connect(t);
  const consent=await say("别发短信，可以加我微信。",{
    wechat:"同意",quote:"可以加我微信",next:"核对本号"
  });
  assert.match(consent.intent,wechatYes);
  const revoke=await say("我刚才说的不算，别加了。",{next:"结束"});
  assert.doesNotMatch(revoke.intent,wechatYes);
  assert.doesNotMatch(revoke.intent,/微信本号已确认/);
  assert.equal(revoke.ended,true);
});

test("有意向但没问车时不讲卖点，允许顾问联系也不擅自选渠道",async t=>{
  const say=await connect(t);
  const offer=await say("我在考虑换车，想和销售联系。",{
    buy:"有意",buyQuote:"考虑换车",contact:"同意",quote:"想和销售联系",
    next:"问微信",reply:"枫帆的后排座椅可放平。"
  });
  assert.match(offer.intent,/购车有意.*顾问联系同意/);
  assert.doesNotMatch(offer.said,/放平|到店|试驾/);
  assert.match(offer.said,/微信.*电话/);
  const result=await say("电话就可以了。",{phone:"同意",quote:"电话就可以了",next:"结束"});
  assert.match(result.intent,phoneYes);
  assert.doesNotMatch(result.intent,wechatYes);
});

test("没同意添加不能仅凭引用了‘微信’就核号，来源不明的授权不入账",async t=>{
  const say=await connect(t);
  await askWechat(say);
  const question=await say("你是说能不能加我微信？",{
    events:"提问:身份",wechat:"同意",quote:"能不能加我微信",
    reply:"我们说的是由门店顾问加您微信。",next:"核对本号"
  });
  assert.match(question.said,/门店顾问/);
  assert.doesNotMatch(question.intent,wechatYes);
  const wrong=await say("你先说说看。",{wechat:"同意",quote:"可以加我微信",next:"核对本号"});
  assert.doesNotMatch(wrong.intent,wechatYes);
  assert.doesNotMatch(wrong.said,confirmNumber);
});

test("让听序接着说是交还话轮，即使模型建议回答后等待也要把话说出来",async t=>{
  const say=await connect(t);
  await askWechat(say);
  const result=await say("嗯，您接着说。",{
    events:"回答",next:"等待",reply:"主要是方便您有空的时候跟门店顾问聊。"
  });
  assert.match(result.said,/有空/);
  assert.doesNotMatch(result.intent,wechatYes);
});

test("目录只有带版本的车型时，不能把客户询问的车系套用任一版本的报价",async t=>{
  const say=await connect(t,{...profile,catalogText:"[1] 云帆 7（旅行车）|20 万元\n[2] 25 款云帆（旅行车）|15 万元",products:[
    {id:1,name:"云帆 7",text:"云帆 7（旅行车）|20 万元"},
    {id:2,name:"25 款云帆",text:"25 款云帆（旅行车）|15 万元"}
  ]});
  const result=await say("我帮朋友打听一下云帆，多少钱？",{
    events:"提问:价格",product:1,reply:"云帆 7 是【20 万元】。",next:"问微信"
  });
  assert.match(result.said,/云帆 7.*25 款云帆/);
  assert.doesNotMatch(result.said,/万元|微信/);
  assert.match(result.pending,/价格/);
  assert.equal(result.ended,false);
  const version=await say("二十五款云帆，那个多少钱？",{
    events:"提问:价格",product:2,reply:"25 款云帆是【15 万元】。",next:"答疑"
  });
  assert.match(version.said,/15 万元/);
  assert.doesNotMatch(version.said,/云帆 7/);
});

const request="我想下个月提车，能赶得上吗？";
const handoff={
  stage:"行动",stageQuote:"下个月提车",gap:"需门店",basis:"下个月提车",
  help:"核实下个月的交车排期",gain:"决定是否等车",next:"问联系",events:"提问:提车时间",
  reply:"具体交车时间还得核实。"
};
test("只说准备换车不推微信，回答后说明顾问的用处，许可后只补渠道",async t=>{
  const say=await connect(t);
  const start=await say("我最近打算换车。",{buy:"有意",buyQuote:"打算换车",next:"问微信",reply:"方便让顾问加您微信吗？"});
  assert.match(start.intent,/购车有意/);
  assert.doesNotMatch(start.said,/微信|电话|联系/);
  const offer=await say(request,handoff);
  assert.match(offer.said,/交车时间还得核实.*门店顾问联系.*核实下个月的交车排期/);
  assert.doesNotMatch(offer.said,/电话|微信/);
  const consent=await say("可以。",{target:"联系",contact:"同意",quote:"可以",next:"核对本号"});
  assert.match(consent.intent,/顾问联系同意/);
  assert.doesNotMatch(consent.intent,wechatYes);
  assert.match(consent.said,/微信.*电话/);
  const selected=await say("电话吧。",{target:"电话",contact:"同意",quote:"电话吧",next:"结束",reply:"门店顾问会联系您。"});
  assert.match(selected.intent,phoneYes);
  assert.equal(selected.ended,true);
  assert.doesNotMatch(selected.said,/会联系|已安排|微信|[？?]/);
});

for (const [name,cut,answer] of [["打断",true,"可以。"],["附和",false,"嗯。"],["答非所问",false,"周末吧。"]])
  test(name+"不能授权顾问联系，也不能靠模型自己夹带许可问句",async t=>{
    const say=await connect(t);
    const offer=await say(request,handoff,cut);
    assert.match(offer.said,/门店顾问联系/);
    const next=await say(answer,{contact:"同意",quote:answer,target:"联系",next:"问渠道",reply:"顾问用电话还是微信联系您？"});
    assert.doesNotMatch(next.intent,/同意/);
    assert.doesNotMatch(next.said,/微信|电话|联系/);
    assert.equal(next.ended,false);
  });

test("只能征询一次，重复的业务问题仍需回应",async t=>{
  const say=await connect(t);
  await say(request,handoff);
  const retry=await say("如果再晚些，下个月提车还能行吗？",{...handoff,reply:"还要看您选的版本和交付时间。"});
  assert.match(retry.said,/交付时间/);
  assert.doesNotMatch(retry.said,/顾问联系|微信/);
  assert.equal(retry.ended,false);
});

test("主动选择微信和反问分开，核号的不能仅是否定本号",async t=>{
  const say=await connect(t);
  const chosen=await say("我打算换车，用微信联系吧。",{events:["提问:联系"],target:"微信",
    wechat:"同意",contact:"同意",quote:"用微信联系吧",next:"核对本号",reply:"我帮您安排添加。"});
  assert.match(chosen.intent,wechatYes);
  assert.match(chosen.said,confirmNumber);
  const number=await say("不能。",{target:"微信",contact:"拒绝",wechat:"拒绝",quote:"不能",next:"结束"});
  assert.match(number.intent,/微信同意.*微信非本号/);
  assert.doesNotMatch(number.intent,/拒绝/);
  assert.equal(number.ended,true);
});

test("同一个不能接在征询联系之后，结束本次提议，不去问微信",async t=>{
  const say=await connect(t);
  await say(request,handoff);
  const no=await say("不能。",{target:"本号",sameNumber:"否",next:"核对本号"});
  assert.match(no.intent,/顾问联系拒绝/);
  assert.doesNotMatch(no.intent,/非本号/);
  assert.doesNotMatch(no.said,/微信|[？?]/);
  assert.equal(no.ended,true);
});

test("仅拒电话不猜微信，要求收材料才退一步，材料范围贯穿核号",async t=>{
  const say=await connect(t);
  const no=await say("不要再给我打电话。",{quote:"不要再给我打电话",contact:"拒绝",wechat:"拒绝",phone:"拒绝",next:"结束"});
  assert.match(no.intent,/微信未知.*电话拒绝/);
  assert.doesNotMatch(no.said,/微信/);
  assert.equal(no.ended,false);
  const offer=await say("但我还想收份配置单。",{continueInterest:"想收资料",continueQuote:"还想收份配置单",next:"答疑"});
  assert.match(offer.said,/微信.*资料/);
  const permit=await say("可以。",{target:"微信",wechat:"同意",quote:"可以"});
  assert.match(permit.said,confirmNumber);
  const confirmed=await say("是的。",{quote:"是的",sameNumber:"是"});
  assert.match(confirmed.intent,/微信同意.*电话拒绝.*微信本号已确认.*仅限资料/);
  assert.equal(confirmed.ended,true);
});

test("顾虑与拒绝品牌分开，不从不考虑本品牌推断拒绝所有联系",async t=>{
  const say=await connect(t);
  for (const [text,stance] of [["从没了解过。","暂不了解"],["这个方案超过我的预算了。","顾虑"]]) {
    const turn=await say(text,{stance,buy:"无意",buyQuote:text,stage:"退出",next:"结束",stop:"无购车计划",stopQuote:text});
    assert.doesNotMatch(turn.intent,/无意|拒绝/);
    assert.doesNotMatch(turn.said,/再见|微信/);
    assert.equal(turn.ended,false);
  }
  const end=await say("我决定不考虑你们这个牌子了。",{stage:"退出",stop:"谢绝本品牌",stopQuote:"不考虑你们这个牌子",next:"结束"});
  assert.doesNotMatch(end.intent,/电话拒绝|微信拒绝|购车无意/);
  assert.equal(end.ended,true);
});

test("无凭据的顾问帮助、顾问自己说过的事、来源不明的条件均不采纳",async t=>{
  const say=await connect(t);
  const answer=await say("我想了解下交付。",{...handoff,stageQuote:"交付",basis:"核实下个月的排期"});
  assert.doesNotMatch(answer.said,/顾问联系/);
  const stop=await say("我没听懂。",{stop:"无购车计划",stopQuote:"不买了",next:"结束"});
  assert.equal(stop.ended,false);
});

test("整通记忆按维度更新，改口留住其余限制，质疑答复不改变自己选择",async()=>{
  const {createLead}=require("../src/legacy/lead/lead");
  const requests=[];
  let fixture;
  const lead=createLead({profile,generate:async(_stage,_system,input)=>{requests.push(input);return fixture;}});
  async function turn(text,patch,preview=false) {
    fixture={...base,stage:"比较",stageQuote:text,...patch};
    const plan=await lead.plan({客户本句:text,通话:[]},new AbortController().signal,preview);
    if (!preview) lead.compose(plan,text,"",plan.reply);
  }
  await turn("我在苏州，预算十八万，要带老人，看甲款。",{facts:{车型:"甲款",预算:"十八万",用途:"带老人",地点:"苏州"}});
  await turn("改看乙款，不看甲款。",{stance:"纠正",facts:{车型:"乙款",排除:"甲款",地点:"杭州"}});
  await turn("怎么又变成丙款了？",{stance:"质疑答复",facts:{车型:"丙款"}});
  await turn("预算改成三十万。",{facts:{预算:"三十万"}},true);
  await turn("那交车呢？",{});
  assert.deepEqual(requests.at(-1).整通记忆.有效条件,{车型:"乙款",预算:"十八万",用途:"带老人",地点:"苏州",排除:"甲款"});
});

test("明确要求挂机不用模型，反问和别挂不误挂",async t=>{
  const say=await connect(t);
  assert.equal((await say("先别挂了，我有个问题。",{reply:"您请说。"})).ended,false);
  assert.equal((await say("挂了？",{reply:"还在听。"})).ended,false);
  assert.equal((await say("先挂了吧。",{next:"问微信"})).ended,true);
});

test("客户明确拒绝跟进仍主动发问，先回答再告别",async t=>{
  const say=await connect(t);
  const result=await say("别再联系我了，枫帆的后排可以放平吗？",{
    events:"提问:配置",product:1,reply:"枫帆的【后排座椅可放平】。",next:"问联系"
  });
  assert.match(result.said,/后排座椅可放平.*再见/);
  assert.match(result.intent,/顾问联系拒绝/);
  assert.doesNotMatch(result.said,/微信|联系您|[?？]/);
  assert.equal(result.ended,true);
});

test("模型漏填许可摘录时必须有完整本句证据和明确的渠道动作",async t=>{
  for (const [text,accept] of [["想换车，用微信联系吧。",true],["我手机里有微信。",false],
    ["为什么要用微信联系？",false],["我没说用微信联系。",false]]) {
    const say=await connect(t);
    const turn=await say(text,{stageQuote:text,target:"微信",wechat:"同意",next:"核对本号"});
    assert.equal(wechatYes.test(turn.intent),accept);
    assert.equal(confirmNumber.test(turn.said),accept);
  }
});

test("补充地点可承接刚才的业务原话，不能复用无关事实获得许可",async t=>{
  const say=await connect(t);
  const first=await say("我想找能看实车的店。",{stage:"行动",stageQuote:"想找能看实车的店",
    events:"提问:门店",reply:"您在哪个城市看车呢？",gap:"待澄清"});
  assert.doesNotMatch(first.said,/联系/);
  const next=await say("苏州。",{stage:"行动",stageQuote:"苏州",facts:{地点:"苏州"},gap:"需门店",
    basis:"想找能看实车的店。苏州。",help:"核实苏州哪里能看实车",gain:"避免白跑",next:"问联系"});
  assert.match(next.said,/门店顾问联系.*苏州.*实车/);
  assert.doesNotMatch(next.intent,/同意/);
  const approved=await say("好。",{contact:"同意",target:"联系",next:"问渠道"});
  assert.match(approved.pending,/待门店核实苏州哪里能看实车/);
  const closed=await say("电话吧。",{target:"电话",phone:"同意",quote:"电话吧",next:"结束"});
  assert.equal(closed.ended,true);
  assert.match(closed.pending,/待门店核实/);
});

test("问候和独立挂断不花模型调用，错放在事件字段里的答复不能夹带推销",async t=>{
  let attempts=0;
  const {createLead}=require("../src/legacy/lead/lead");
  const lead=createLead({profile,async generate(){attempts++;return {events:"让销售加您微信吗？",
    next:"答疑",stageQuote:"接着说",stage:"探索"};}});
  const plan=text=>lead.plan({客户本句:text,通话:[]},new AbortController().signal,false);
  assert.match((await plan("喂，你好。")).reply,/来电/);
  await plan("挂了吧。");
  assert.equal(attempts,0);
  const answer=await plan("接着说。");
  assert.equal(attempts,1);
  assert.doesNotMatch(answer.reply,/微信/);
});

test("回复重拟不能凭空增加本轮许可",async()=>{
  let attempt=0;
  const {createLead}=require("../src/legacy/lead/lead");
  const lead=createLead({profile,async generate(){
    return ++attempt===1?{...base,reply:"我会帮您安排联系。"}:
      {...base,target:"微信",wechat:"同意",quote:"加我微信",next:"核对本号"};
  }});
  const text="谁说要加我微信。";
  const answer=await lead.plan({客户本句:text,通话:[]},new AbortController().signal,false);
  const action=lead.compose(answer,text,"",answer.reply);
  assert.equal(attempt,2);
  assert.doesNotMatch(lead.progress(),/同意/);
  assert.doesNotMatch(action.text,confirmNumber);
});

test("只有总许可和渠道时要核对客户的实际动作，反问和仅提及微信不能授权",async t=>{
  for (const [text,quote,accepted] of [
    ["用微信联系吧。","用微信联系吧",true],
    ["可以让销售加我微信，就发个清单。","销售加我微信",true],
    ["有微信啊。","有微信",false],
    ["谁说要加我微信。","加我微信",false],
    ["不要加我的微信。","加我的微信",false]
  ]) {
    const say=await connect(t);
    const turn=await say(text,{target:"微信",contact:"同意",quote,next:"核对本号"});
    assert.equal(wechatYes.test(turn.intent),accepted,text);
    assert.equal(confirmNumber.test(turn.said),accepted,text);
    if (accepted) assert.match((await say("不能。",{next:"结束"})).intent,/微信同意.*微信非本号/);
  }
});

test("确认身份时保留答复，只移除未获依据的告别句",async t=>{
  const say=await connect(t);
  const r=await say("您是机器人吗？",{reply:"是的，我是AI顾问。没事的话就不打扰您了。"});
  assert.match(r.said,/AI顾问/);
  assert.doesNotMatch(r.said,/不打扰/);
  assert.equal(r.ended,false);
});

test("目录查询遗漏下一步动作时保留购车原话，不能顺带授予联系权限",async t=>{
  const say=await connect(t,{...profile,rows:[["枫帆（五座旅行车）","2024.01.09","13.5 万起"]]});
  const r=await say("我准备换车，五座的有哪些？",{events:"提问:车型",next:undefined,query:"按座位",
    queryQuote:"五座的有哪些",buy:"有意",buyQuote:"准备换车",contact:"同意",target:"联系"});
  assert.match(r.said,/枫帆/);
  assert.match(r.intent,/购车有意.*待确认/);
});

test("没有库存来源时不先肯定有车，顾问只核实客户提出的那件事",async t=>{
  const say=await connect(t);
  const turn=await say("周四苏州有现车吗？",{...handoff,events:"提问:库存",stageQuote:"周四苏州有现车",
    basis:"周四苏州有现车",help:"核实苏州周四的现车",gain:"不用白跑",
    reply:"这款是有的，不过当地库存看不到。"});
  assert.doesNotMatch(turn.said,/是有的|微信/);
  assert.match(turn.said,/查不到实时库存.*门店顾问联系.*苏州周四/);
});

test("客户说有顾虑时保留对限制条件的澄清，提问后有补充也不能丢",async t=>{
  const say=await connect(t);
  const r=await say("枫帆的车身太长了。",{stance:"顾虑",product:1,
    reply:"枫帆是旅行车。您那边车位有多长呢？我再帮您看看。"});
  assert.equal(r.said,"您那边车位有多长呢？");
  const model=await say("我说的是旅行版。",{stance:"纠正",reply:"您说的旅行版，是枫帆还是另一款？"});
  assert.match(model.said,/枫帆还是另一款/);
});
