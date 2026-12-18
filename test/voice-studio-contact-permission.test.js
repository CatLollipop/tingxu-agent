"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {openStudio}=require("../src/agent/decision");
const {loadScenarios,defaults}=require("../src/studio/settings");
const {directContact,contactQuestion,sameContactAudio,sameConsentAudio}=require("../src/agent/contact-scope");

const phone="顾问电话";
const wechat="门店微信";
const wechatAction="微信资料";
const salesAction="顾问联系";
const channels=new Map([[phone,salesAction],[wechat,wechatAction]]);
const known=(permission,more)=>({action:"keep",permission,certainty:"明确",...more});
const reply=(text="明白了。",more)=>({action:"reply",text,items:[],marks:[],pending:"暂无",...more});
const end=marks=>({action:"end",items:[],marks:marks??[]});
function fixture(rows,withReferences) {
  const scenarios=loadScenarios(null),outbound=scenarios.find(s=>s.id==="outbound");
  const brain=openStudio({scenarios,missionMode:"ledger",generate(stage) {
    const model=rows[stage].shift();
    if (model instanceof Error) throw model;
    if (!model) throw new Error("没有冻结的模型返回 "+stage);
    return model;
  }},{...outbound,scenarioId:outbound.id,behavior:defaults,
    materials:withReferences?{...outbound.materials,references:withReferences}:outbound.materials});
  brain.played(brain.opening,"done","opening");
  return {brain,rights:()=>brain.work().ledger.授权与拒绝};
}

test("门店微信原话可以绑定到微信渠道，拟答把它归到普通顾问联系时不扩大范围",async()=>{
  const speech="暂时定不了时间，请让门店顾问先加我的微信。";
  const literal="请让门店顾问先加我的微信";
  const {brain,rights}=fixture({dialogue:[reply("顾问马上加您。当前接听号码能加到微信吗？",
    {action:"confirm",scope:salesAction,marks:[["授权",literal]]})],
  plan:[known(speech,{scope:wechatAction})]});
  const result=await brain.decide(speech);
  assert.equal(result.text,"当前接听号码能加到微信吗？");
  assert.equal(result.ending,false);
  assert.deepEqual(rights().map(({scope,status,source})=>[scope,status,source]),[[wechat,"有依据",speech]]);
});

test("愿意等电话回接实际完播的销售主体，拟答漏标或许诺也不影响精确台账",async()=>{
  const speech="行，那我就等他回电。";
  const lastReply="哪个时间对您方便？我请销售稍后联系您。谢谢。";
  const {brain,rights}=fixture({dialogue:[reply("那您等电话就好。")],plan:[known(speech)]});
  brain.played(lastReply,"done","reply");
  const result=await brain.decide(speech);
  assert.equal(result.ending,true);
  assert.equal(result.text,defaults.closing);
  assert.deepEqual(rights().map(({scope,status,source})=>[scope,status,source]),[[phone,"有依据",speech]]);
});

test("不把答应到店、号码可用、复听反向或未播明的代词当联系许可",async()=>{
  const examples=[
    {speech:"可以，星期五我到店。"},
    {speech:"可以，这个号码能接电话。"},
    {speech:"好，我等他电话。",receipt:"interrupted"},
    {speech:"好，我等他电话。",prior:"我不会让销售联系您。"},
    {speech:"好，我等他电话。",prior:"原本打算让销售联系您。现在还是不联系了。"},
    {speech:"请让门店加我微信吧。",other:"不请门店加我微信吧。"},
  ];
  for (const {speech,receipt,prior,other} of examples) {
    const {brain,rights}=fixture({dialogue:[reply()],plan:[known(speech)]});
    if (receipt || prior) brain.played(prior??"我请销售随后电话联系您。",receipt??"done","reply");
    const hearing=other?Promise.resolve({available:true,differences:[{正式片段:speech,复听片段:other}]}):undefined;
    const result=await brain.decide(speech,{hearing});
    assert.equal(result.ending,false,speech);
    assert.deepEqual(rights(),[],speech);
  }
});

test("自行到店和时间确认都不能让拟答直接挂断，明确结束仍当轮收口",async()=>{
  const attending="行，就这家，我周五自己过去";
  const time="那就下周三下午";
  const stop="没有其他事了，就到这里吧";
  const {brain,rights}=fixture({dialogue:[end([["答允"]]),end([["条件",time]]),reply()],
    plan:[known(attending),{action:"keep",certainty:"明确",basis:time},
      {action:"stop",quote:stop}]});
  brain.played("这家门店的地址对您方便吗？","done","reply");
  assert.equal((await brain.decide(attending)).ending,false);
  assert.equal((await brain.decide(time)).ending,false);
  assert.deepEqual(rights(),[]);
  assert.equal((await brain.decide(stop)).ending,true);
});

test("明确答允历史实播的单一渠道问句时，保留用途和原声范围",async()=>{
  const speech="嗯，好，可以。";
  for (const [question,expected] of [
    ["我请门店工作人员把试驾说明发到您的微信，您看可以吗？",wechat],
    ["您方便让顾问给您打电话说明旧车估价吗？",phone],
    ["我请顾问帮您说明旧车估价，您看可以吗？",undefined],
    ["这个号码能收到微信吗？",undefined],
    ["您方便让顾问确认一下这个号码能加您的微信吗？",undefined],
    ["我请顾问给您打电话，再加您微信，可以吗？",undefined],
  ]) {
    const {brain,rights}=fixture({dialogue:[reply(undefined,{marks:[["答允"]],pending:"接住客户刚才的答复"})],
      plan:[known("好的啊。",{playedPermission:question})]});
    brain.played(question,"done","reply");
    await brain.decide(speech);
    assert.deepEqual(rights().map(({scope,source,subject})=>[scope,source,subject]),
      expected?[[expected,speech,question]]:[],question);
  }
});

test("独立决策按本句原话和准确渠道确认时，不要求再抄一遍已核实的单问",async()=>{
  const question="我请顾问把价目表发到您微信，您看可以吗？";
  const speech="好，可以。";
  for (const [scope,expected] of [[wechatAction,1],[salesAction,0]]) {
    const {brain,rights}=fixture({dialogue:[end([["答允"]])],plan:[known(speech,{scope})]});
    brain.played(question,"done","reply");
    await brain.decide(speech);
    assert.equal(rights().length,expected);
    if (expected) assert.equal(rights()[0].subject,question);
  }
});

test("上一轮分两句实播微信征询和资料用途，当前承接发送只记该资料",async()=>{
  const question="要不我先加您微信？";
  const spoken="行，您先看看。"+question+"稍后有保养说明就发给您看看。";
  const speech="嗯，行，你发给我看看。";
  const confirmation="您现在接电话的号码能加到微信吗？";
  const cases=[
    {played:spoken,voice:speech,allowed:true},
    {played:spoken,voice:speech,other:"嗯，不用发了。"},
    {played:spoken,voice:speech,receipt:"interrupted"},
    {played:spoken,voice:"嗯，行。"},
    {played:spoken,voice:"嗯，行，你发试驾券给我看看。"},
    {played:question+"我给您打个电话，再把保养说明发给您。",voice:speech},
    {played:question+"稍后有保养说明就发给您看看。还有新品我也会发。",voice:speech},
    {played:spoken,voice:speech,scope:salesAction},
    {played:"本号能加微信吗？我会发保养说明。",voice:speech},
  ];
  for (const {played,voice,allowed,other,receipt="done",scope=wechatAction} of cases) {
    const draft=()=>reply("好的，"+confirmation,{action:"confirm",scope,marks:[["答允",voice]]});
    const {brain,rights}=fixture({dialogue:[draft(),draft()],plan:[known(voice,{scope,playedPermission:question})]});
    brain.played(played,receipt,"reply");
    const hearing=other?Promise.resolve({available:true,differences:[{正式片段:voice,复听片段:other}]}):undefined;
    const result=await brain.decide(voice,{hearing});
    assert.deepEqual(rights().map(({scope,purpose,source,subject})=>[scope,purpose,source,subject]),
      allowed?[[wechat,"保养说明",voice,played]]:[],played+voice);
    if (allowed) assert.equal(result.text,"好，微信只用来发保养说明。"+confirmation);
    else assert.equal(result.text.includes(confirmation),false,played+voice);
  }
});

test("同一句把微信限定为客户需要的资料，简短答允也保留用途",async()=>{
  const speech="好的，可以。";
  for (const topic of ["配件价目表","电子发票"]) {
    const question="方便让门店顾问加您微信，只发"+topic+"吗？";
    const {brain,rights}=fixture({dialogue:[reply(undefined,{marks:[["答允"]],pending:"当前许可范围"})],
      plan:[known(speech,{playedPermission:question})]});
    brain.played(question,"done","reply");
    const result=await brain.decide(speech);
    assert.equal(result.text,"好，微信只用来发"+topic+"。");
    assert.deepEqual(rights().map(({scope,purpose})=>[scope,purpose]),[[wechat,topic]]);
  }
});

test("普通应声的复听杂音不会让拟稿替客户要求结束",async()=>{
  const speech="嗯，我明白了。";
  const {brain}=fixture({dialogue:[end()],
    plan:[{action:"keep",basis:speech,certainty:"明确"}]});
  const result=await brain.decide(speech,{hearing:Promise.resolve({available:true,
    differences:[{正式片段:speech,复听片段:"背景说话，嗯，我明白了"}]})});
  assert.equal(result.ending,false);
  assert.equal(result.text,"明白您的意思了。");
});

test("独立决策故障时，核实纯告别后仍收口，问句和未完事项留在本通",async()=>{
  for (const [speech,ending] of [["好的，谢谢，再见。",true],["再见之前还有个问题。",false],
    ["我们是现在挂电话吗？",false]]) {
    const {brain,rights}=fixture({dialogue:[end()],plan:[]});
    const result=await brain.decide(speech);
    assert.equal(result.ending,ending,speech);
    assert.deepEqual(rights(),[]);
  }
});

test("拒绝已播单项提议只确认该项，明确拒接后续电话仍当轮结束",async()=>{
  for (const [question,ending] of [["您想安排一次现场体验吗？",false],["您还有别的问题吗？",true],
    ["方便让门店顾问给您打电话帮您核实吗？",true]]) {
    const {brain}=fixture({dialogue:[end([["答拒"]])],plan:[{action:"stop",quote:"不用。"}]});
    brain.played(question,"done","reply");
    assert.equal((await brain.decide("不用。")).ending,ending,question);
  }
  const speech="已经买好了，你就不要再打了。";
  const {brain}=fixture({dialogue:[end()],plan:[{action:"stop",quote:speech}]});
  const result=await brain.decide(speech,{hearing:Promise.resolve({available:true,differences:[
    {正式片段:speech,复听片段:"啊，已经买好了，你不要再打了。"}
  ]})});
  assert.equal(result.ending,true);
});

test("拒绝回电并请本通查另一件事时，拒绝落在电话，仍可澄清当前问题",async()=>{
  const declined="先不用回了";
  const need="麻烦查一下维修进度";
  const speech=declined+"，"+need+"。";
  const question="您方便说下是哪张维修单吗？";
  const {brain,rights}=fixture({
    dialogue:[reply(question,{action:"clarify",items:["待:维修进度"],pending:"需要确定哪张维修单"}),end()],
    plan:[{action:"answerEnd",certainty:"明确",quote:declined,declined,need,basis:need,help:"查询维修进度"},
      {action:"stop",certainty:"明确",quote:"今天先不聊了。"}],
  });
  brain.played("我请门店顾问稍后给您回电。","done","reply");
  brain.played("您看这个号码可以联系到您吗？","done","reply");
  brain.played("另外我再请顾问给您回电。","interrupted","reply");
  const result=await brain.decide(speech,{overlap:true});
  assert.equal(result.ending,false);
  assert.equal(result.text,question);
  assert.deepEqual(rights().map(({type,scope,subject})=>[type,scope,subject]),[["拒绝",phone,declined]]);
  assert.equal(brain.work().tasks.at(-1).status,"待答");
  brain.played(result.text,"done","reply");
  assert.equal((await brain.decide("今天先不聊了。")).ending,true);
});

test("同轮有渠道拒绝时，不播拟稿的再次邀约，独立告别仍可当轮收口",async()=>{
  const declined="别再给我打电话";
  const need="请说一下维修进度";
  const ask="门店顾问能帮您查维修进度，您愿意让顾问给您打个电话吗？";
  const actionEvidence=[salesAction,"个人核算",need];
  const {brain,rights}=fixture({
    dialogue:[reply(ask,{action:"offer",ask,items:["待:维修进度"],scope:salesAction,basis:need,actionEvidence}),end()],
    plan:[{action:salesAction,certainty:"明确",basis:need,need,declined,help:"查询维修进度",actionEvidence},
      {action:"stop",certainty:"明确",quote:"我先挂电话了。",declined}],
  });
  const result=await brain.decide(declined+"，"+need+"。");
  assert.equal(result.ending,false);
  assert.doesNotMatch(result.text,/打电话|微信|再见/u);
  assert.equal(rights()[0].scope,phone);
  assert.equal((await brain.decide(declined+"，我先挂电话了。")).ending,true);
});

test("电话拒绝和继续请求的识别冲突时不误挂机，也不登记未经核对的限制",async()=>{
  const declined="不用打电话了";
  const need="帮我查一下维修进度";
  const speech=declined+"，"+need+"。";
  for (const other of ["请打电话，帮我查一下维修进度。","不用打电话了，别查维修进度。"]) {
    const {brain,rights}=fixture({dialogue:[end()],plan:[
      {action:"answerEnd",certainty:"明确",quote:declined,declined,need,basis:need}]});
    const hearing=Promise.resolve({available:true,differences:[{正式片段:speech,复听片段:other}]});
    assert.equal((await brain.decide(speech,{hearing})).ending,false,other);
    assert.deepEqual(rights(),[],other);
  }
});

test("两路都听到明确挂断时，告别前后的语气差不触发额外确认",async()=>{
  const speech="嗯，今天就先到这儿。好，我先挂电话了，嗯。";
  const closing=quote=>({action:"stop",quote});
  for (const [other,ending] of [
    ["唉，今天就先到这儿。哈，我先挂电话了啊。",true],
    ["今天就先到这儿？等等，先别挂电话。",false],
  ]) {
    const {brain,rights}=fixture({dialogue:[end()],plan:[closing("好，我先挂电话了，嗯。")]});
    const result=await brain.decide(speech,{hearing:Promise.resolve({available:true,differences:[
      {正式片段:speech,复听片段:other}
    ]})});
    assert.equal(result.ending,ending,other);
    assert.deepEqual(rights(),[]);
  }
});

test("撤回电话时保留先前主动给予的微信渠道授权",async()=>{
  const wechatUtterance="麻烦门店先加我的微信吧。";
  const callUtterance="我愿意等门店顾问的电话。";
  const decline="不用让销售再打电话";
  const {brain,rights}=fixture({dialogue:[reply(),reply(),end([["拒绝",decline]])],
    plan:[known(wechatUtterance),known(callUtterance),{action:"stop",quote:decline,declined:decline,certainty:"明确"}]});
  await brain.decide(wechatUtterance);
  await brain.decide(callUtterance);
  assert.equal((await brain.decide(decline)).ending,true);
  assert.deepEqual(rights().map(({type,scope,status})=>[type,scope,status]),[
    ["授权",wechat,"有依据"],["授权",phone,"已更新"],["拒绝",phone,"有依据"]
  ]);
});

test("个人费用先说明核算条件，再征求电话许可，完播答允按电话入账",async()=>{
  const speech="按我的预算买下来要多少？";
  const evidence=[salesAction,"个人核算",speech];
  const question="门店顾问能帮您核算实际落地费用，您愿意让顾问给您打个电话吗？";
  for (const receipt of ["done","interrupted"]) {
    const {brain,rights}=fixture({dialogue:[reply("实际费用我现在还没有办法直接报给您。",{actionEvidence:evidence}),
      receipt==="done"?end([["答允"]]):reply()],
    plan:[{action:salesAction,certainty:"明确",basis:speech,actionEvidence:evidence,help:"核算实际落地费用"},
      known("可以。")]});
    const first=await brain.decide(speech);
    assert.equal(first.text,"实际总费用要结合具体方案和当地适用的权益才能核算。"+question);
    assert.deepEqual(rights(),[]);
    brain.played(first.text,receipt,"reply");
    await brain.decide("可以。");
    assert.deepEqual(rights().map(({scope,subject,type})=>[scope,subject,type]),
      receipt==="done"?[[phone,question,"授权"]]:[]);
  }
});

test("购车演示岗位按业务选择微信资料的时机，明确拒绝全部联系仍拦住错误的征询",async()=>{
  const want="我还想收一份尺寸表";
  const ask="方便让门店顾问加您微信，只发车身尺寸表吗？";
  const evidence=[wechatAction,"资料需求",want];
  for (const [refusal,allowed,ending] of [["别给我打电话",true,false],["别加我微信",false,false],
    ["别再联系我",false,true],["",false,false]]) {
    const speech=refusal?refusal+"，"+want:want;
    const {brain,rights}=fixture({dialogue:[reply(ask,{action:"offer",basis:want,ask,scope:wechatAction,
      marks:refusal?[["拒绝",refusal]]:[],actionEvidence:evidence})],
      plan:[refusal?{action:wechatAction,certainty:"明确",declined:refusal,basis:want,need:want,
        actionEvidence:evidence,help:"车身尺寸表"}:{action:"keep",certainty:"明确",basis:want,need:want}]});
    const result=await brain.decide(speech);
    assert.equal(result.text.includes(ask),allowed,speech);
    assert.equal(result.ending,ending,speech);
    if (allowed) assert.deepEqual(rights().map(({type,scope})=>[type,scope]),[["拒绝",phone]]);
    assert.equal(rights().some(({type})=>type==="授权"),false);
  }
});

const offers={
  [salesAction]:"方便让门店顾问给您打电话吗？",
  [wechatAction]:"方便让门店顾问加您微信，只发电子使用说明吗？"
};
const channelReferences=action=>`## 决策提示
客户想了解电子使用说明时选${action}。
## 征询｜${salesAction}
${offers[salesAction]}
## 行动依据｜${salesAction}
说明：客户主动索要使用说明。
安排：客户想预约售后服务。
## 征询｜${wechatAction}
${offers[wechatAction]}
## 行动依据｜${wechatAction}
说明：客户主动索要使用说明。
## 联系许可范围
${phone}：${salesAction}
${wechat}：${wechatAction}`;

test("同样配置电话和微信，两路一致或仅渠道不同都按岗位选择，独立答疑原样保留",async()=>{
  const want="请发一份电子使用说明";
  for (const action of [wechatAction,salesAction]) {
    for (const draftAction of [wechatAction,salesAction]) {
      const ask=offers[draftAction];
      const answer="使用说明由售后人员提供。";
      const {brain,rights}=fixture({dialogue:[reply(answer+ask,{action:"offer",basis:want,ask,scope:draftAction,
        items:["答:资料来源"],actionEvidence:[draftAction,"说明",want]})],
        plan:[{action,certainty:"明确",basis:want,need:want,actionEvidence:[action,"说明","电子使用说明"]}]},
        channelReferences(action));
      const result=await brain.decide(want);
      assert.equal(result.text,answer+offers[action]);
      assert.equal(result.ending,false);
      assert.deepEqual(rights(),[]);
    }
  }
});

test("渠道分歧只在分类与原话一致且所选渠道未被拒绝时可换问",async()=>{
  const want="请发电子使用说明";
  const other="还要预约一次售后服务";
  const action=wechatAction;
  for (const [kind,words,ask,declined] of [
    ["安排",want,offers[salesAction],undefined],
    ["说明",other,offers[salesAction],undefined],
    ["说明",want,offers[wechatAction],undefined],
    ["说明",want,offers[salesAction],"微信就不用了"]
  ]) {
    const {brain,rights}=fixture({dialogue:[reply(ask,{action:"offer",basis:words,ask,scope:salesAction,
      actionEvidence:[salesAction,kind,words]})],
      plan:[{action,certainty:"明确",basis:want,need:want,declined,actionEvidence:[action,"说明",want]}]},
      channelReferences(action));
    const result=await brain.decide([want,other,declined].filter(Boolean).join("，")+"。");
    assert.ok(Object.values(offers).every(question=>!result.text.includes(question)),[kind,words,ask,declined].join(" / "));
    assert.equal(rights().some(({type})=>type==="授权"),false);
  }
});

test("岗位决策未完成时，两路识别一致也不能由拟答临时选择电话或微信",async()=>{
  const want="我想了解实际总价";
  for (const [action,ask] of [
    [salesAction,"方便让门店顾问给您打电话吗？"],
    [wechatAction,"方便让门店顾问加您微信，只发电子使用说明吗？"]
  ]) {
    const {brain,rights}=fixture({dialogue:[reply(ask,{action:"offer",basis:want,ask,scope:action})],
      plan:[new Error("未完成岗位决策")]});
    const result=await brain.decide(want,{hearing:Promise.resolve({available:true,differences:[]})});
    assert.equal(result.text.includes(ask),false);
    assert.equal(result.hearing,"error");
    assert.deepEqual(rights(),[]);
  }
});

test("只拒绝微信仍可按岗位选择电话，被客户明确拒绝的渠道不因另一诉求而重新征询",async()=>{
  const want="麻烦帮我算实际落地总价";
  const ask="门店顾问能帮您核算实际落地费用，您愿意让顾问给您打个电话吗？";
  const evidence=[salesAction,"个人核算",want];
  for (const [speech,declined,allowed] of [
    ["别加我微信，"+want+"。","别加我微信",true],
    ["别给我打电话，别加我微信，"+want+"。","别加我微信",false],
    ["电话和微信都不要，"+want+"。",undefined,false],
    ["别再联系我，"+want+"。","别再联系我",false],
    ["别给我打电话，"+want+"。","别给我打电话",false]
  ]) {
    const {brain,rights}=fixture({dialogue:[reply(ask,{action:"offer",basis:want,ask,scope:salesAction,
      marks:declined?[["拒绝",declined]]:[],actionEvidence:evidence})],
      plan:[{action:salesAction,certainty:"明确",declined,basis:want,need:want,
        actionEvidence:evidence,help:"核算实际落地费用"}]});
    const result=await brain.decide(speech);
    assert.equal(result.text.includes(ask),allowed,speech);
    if (allowed) assert.deepEqual(rights().map(({type,scope})=>[type,scope]),[["拒绝",wechat]]);
    assert.equal(rights().some(({type})=>type==="授权"),false,speech);
  }
});

test("只拒电话后明确同意收指定资料，台账只挂到已经播完的资料用途",async()=>{
  const refusal="别给我打电话";
  const want="我还想要保养周期表";
  const ask="方便让门店顾问加您微信，只发保养周期表吗？";
  const close="没有别的了，今天就到这里吧。";
  const evidence=[wechatAction,"资料需求",want];
  for (const receipt of ["done","interrupted"]) {
    const {brain,rights}=fixture({dialogue:[reply(ask,{action:"offer",basis:want,ask,scope:wechatAction,
      marks:[["拒绝",refusal]],actionEvidence:evidence}),receipt==="done"?end([["答允"]]):reply(),end()],
    plan:[{action:wechatAction,certainty:"明确",declined:refusal,basis:want,need:want,
      actionEvidence:evidence,help:"保养周期表"},known("好，可以。",{scope:wechatAction}),
      {action:"stop",certainty:"明确",quote:close}]});
    const proposal=await brain.decide(refusal+"，"+want);
    assert.equal(proposal.text,ask);
    assert.deepEqual(rights().filter(x=>x.type==="授权"),[]);
    brain.played(proposal.text,receipt,"reply");
    const accepted=await brain.decide("好，可以。");
    assert.deepEqual(rights().filter(x=>x.type==="授权").map(x=>[x.scope,x.subject,x.source,x.purpose]),
      receipt==="done"?[[wechat,ask,"好，可以。","保养周期表"]]:[]);
    assert.equal(rights().some(x=>x.type==="拒绝" && x.scope===phone && x.status==="有依据"),true);
    brain.played(accepted.text,"done","reply");
    assert.equal((await brain.decide(close)).ending,true);
    assert.deepEqual(rights().filter(x=>x.type==="授权").map(x=>x.purpose),receipt==="done"?["保养周期表"]:[]);
  }
});

test("已完整播出电话征询后，客户追问同一件事时不重复邀约",async()=>{
  const speech="按我现在的条件买下来要多少？";
  const evidence=[salesAction,"个人核算",speech];
  const ask="门店顾问能帮您核算实际落地费用，您愿意让顾问给您打个电话吗？";
  const draft=reply(ask,{action:"offer",ask,basis:speech,scope:salesAction,actionEvidence:evidence});
  const action={action:salesAction,certainty:"明确",basis:speech,actionEvidence:evidence,help:"核算实际落地费用"};
  const {brain,rights}=fixture({dialogue:[draft,draft],plan:[action,action]});
  const first=await brain.decide(speech);
  assert.ok(first.text.endsWith(ask));
  brain.played(first.text,"done","reply");
  const second=await brain.decide(speech);
  assert.doesNotMatch(second.text,/打个电话/);
  assert.deepEqual(brain.work().ledger.已问范围,[[salesAction,ask]]);
  assert.deepEqual(rights(),[]);
});

test("直接拒绝电话又请求加微信时分开记录，不重复征询",async()=>{
  const declined="别打电话";
  const speech=declined+"，麻烦门店加我的微信。";
  const {brain,rights}=fixture({dialogue:[reply("这个接听号码能加微信吗？",{action:"confirm",
    marks:[["拒绝",declined],["授权","麻烦门店加我的微信"]]})],
  plan:[known(speech,{declined,scope:wechatAction})]});
  const result=await brain.decide(speech);
  assert.doesNotMatch(result.text,/愿意|愿不愿/);
  assert.deepEqual(rights().map(({type,scope})=>[type,scope]),[["拒绝",phone],["授权",wechat]]);
});

test("只允许不改肯否与对象的识别标点差异",()=>{
  assert.equal(sameContactAudio([{正式片段:"好，我等销售电话。",复听片段:"好我等销售电话"}],"我等销售电话"),true);
  assert.equal(sameContactAudio([{正式片段:"我等销售电话。",复听片段:"我不等销售电话"}],"我等销售电话"),false);
  assert.equal(directContact(channels,"我本来愿等销售电话，算了。",[]),undefined);
  assert.equal(directContact(channels,"请让门店先加我微信，我再想想。",[]),undefined);
  assert.equal(contactQuestion("能用当前号码加微信发广告吗？"),undefined);
  assert.equal(sameConsentAudio([{正式片段:"嗯，可以。",复听片段:"可以没问题的"}],"嗯，可以。"),true);
  assert.equal(sameConsentAudio([{正式片段:"可以。",复听片段:"可以，还是不用了"}],"可以。"),false);
  assert.equal(sameConsentAudio([{正式片段:"可以。",复听片段:"嗯，知道了"}],"可以。"),false);
});

test("客户主动允许电话且另提出诉求时，保留已核对的答复，转写缺问号也不能提前收口",async()=>{
  const permission="请让门店顾问给我打电话";
  const need="我也想先了解家用充电需要哪些条件";
  const speech=permission+"，"+need+"。";
  const answer="可以先看家里有没有固定车位，以及物业是否提供安装条件。";
  const {brain,rights}=fixture({dialogue:[reply(answer,{items:["答:家用充电条件"],
    marks:[["授权",permission],["偏好",need]]})],
  plan:[known(permission,{need,answerBasis:need,scope:salesAction})]});
  const result=await brain.decide(speech);
  assert.equal(result.ending,false);
  assert.equal(result.text,answer);
  assert.deepEqual(rights().map(({scope,source,subject})=>[scope,source,subject]),[[phone,speech,permission]]);
  brain.played(result.text,"done","reply");
  assert.equal(brain.work().tasks.at(-1).status,"已答");
});

test("电话许可后的普通澄清与换渠道征询分开处理",async()=>{
  const permission="请让门店顾问给我打电话";
  const need="我还有个维修进度想问";
  const speech=permission+"，"+need+"。";
  const clarification="您方便说下是哪张维修单吗？";
  const extraOffer="方便让门店顾问加您微信吗？";
  for (const [action,text,expected] of [
    ["clarify",clarification,clarification],
    ["offer",extraOffer,"好，我们接着说您刚才问的事。"]
  ]) {
    const {brain,rights}=fixture({dialogue:[reply(text,{action,
      ...(action==="offer"?{ask:text,basis:need,scope:wechatAction}:{}),marks:[["授权",permission],["偏好",need]]})],
    plan:[known(permission,{need,scope:salesAction})]});
    const result=await brain.decide(speech);
    assert.equal(result.ending,false,text);
    assert.equal(result.text,expected);
    assert.deepEqual(rights().map(({scope})=>scope),[phone]);
    assert.equal(brain.work().tasks.at(-1).status,"待答");
  }
});
