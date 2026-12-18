"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {conversationThread}=require("../src/agent/thread");
const {openStudio}=require("../src/agent/decision");
const {defaults,loadScenarios}=require("../src/studio/settings");

function setup(...plans) {
  const inputs=[],scenarios=loadScenarios(null);
  const brain=openStudio({scenarios,async generate(_stage,_prompt,input) {
    inputs.push(structuredClone(input));
    assert.ok(plans.length,"不应多调用模型");
    return {action:"reply",text:"还需要了解什么？",progress:"咨询",pending:"尚待答复",...plans.shift()};
  }},{...scenarios.find(item=>item.id==="custom"),scenarioId:"custom",behavior:defaults,brief:{opening:"您好，您想了解什么课程？",goal:"按需介绍课程",style:"简洁"}});
  brain.played(brain.opening,"done","opening");
  return {brain,inputs};
}

test("问题交叉时只清理已播完的回答。没听完的解答和未解决的原问继续保留",async()=>{
  const {brain,inputs}=setup(
    {text:"您孩子多大？",unresolved:true,marks:[["排除","游泳"]]},
    {text:"室内攀岩不用带鞋。",answered:[1]},
    {text:"可以租鞋。",answered:[2,2,"1",200]},
    {text:"可以报攀岩。",answered:[1]},
    {text:"好的。"});
  const question="游泳不考虑了。孩子能报攀岩吗？";
  const a=await brain.decide(question);
  brain.played(a.text,"done","reply");
  const b=await brain.decide("先问下，需要带鞋吗？");
  brain.played(b.text,"interrupted","reply");
  const c=await brain.decide("能租吗？",{overlap:true});
  brain.played(c.text,"done","reply");
  const d=await brain.decide("孩子上初中了。");
  brain.played(d.text,"done","reply");
  await brain.decide("明白了。");
  assert.deepEqual(inputs[2].客户仍在等,[[1,question],[2,"先问下，需要带鞋吗？"]]);
  assert.deepEqual(inputs[3].客户仍在等,[[1,question]]);
  assert.equal(inputs[4].客户仍在等,undefined);
  assert.deepEqual(inputs[4].历史表态,[[1,"排除","游泳"]]);
  assert.deepEqual(inputs[4].最近客户原话,[[2,"先问下，需要带鞋吗？"],[3,"能租吗？"],[4,"孩子上初中了。"]]);
  assert.equal(inputs[4].通话[1][1],question);
});

test("预判的撤销、回答、重选都不生效。正式补全半句话才更新立场和待答",async()=>{
  const {brain,inputs}=setup({unresolved:true,marks:[["暂缓","夜课"]]},
    {withdrawn:[1],marks:[["重选","夜课"]]},
    {action:"fragment",answered:[1],withdrawn:[1]},
    {text:"夜课可以试听。",withdrawn:[1],marks:[["重选","夜课"]]}, {});
  const a=await brain.decide("夜课太晚，周末有什么班？");
  brain.played(a.text,"done","reply");
  const draft=await brain.prepare("也可以上夜课。");
  assert.ok(draft);
  const b=await brain.decide("那个，我的意思是……",{draft});
  assert.equal(b.hold,"fragment");
  const c=await brain.decide("周末不用查了，我还是想试听夜课。");
  brain.played(c.text,"done","reply");
  await brain.decide("谢谢。");
  assert.deepEqual(inputs[3].客户仍在等,[[1,"夜课太晚，周末有什么班？"]]);
  assert.deepEqual(inputs[3].历史表态,[[1,"暂缓","夜课"]]);
  assert.equal(inputs[3].续说.前段数,1);
  assert.equal(inputs[4].客户仍在等,undefined);
  assert.deepEqual(inputs[4].历史表态,[[1,"暂缓","夜课"],[3,"重选","夜课"]]);
});

test("有声音但没听清时，保留问题、撤销预测，后续短答不能沿用弱声前的征询",async()=>{
  const {brain,inputs}=setup({text:"可以让老师联系您吗？",ask:"让老师联系您",unresolved:true},
    {action:"end",marks:[["答允"]]}, {action:"end",marks:[["答允"]]},
    {text:"您指的是可以请老师联系您吗？",ask:"请老师联系您"});
  const a=await brain.decide("还有名额吗？");
  brain.played(a.text,"done","reply");
  const draft=await brain.prepare("行。");
  assert.equal(inputs[1].已播征询,"让老师联系您");
  brain.missed();
  brain.missed();
  const out=await brain.decide("行。",{draft});
  assert.ok(!out.ending && !out.prepared);
  assert.equal(inputs[2].已播征询,undefined);
  assert.deepEqual(inputs[2].客户仍在等,[[1,"还有名额吗？"]]);
  assert.deepEqual(inputs[2].最近客户原话,[[1,"还有名额吗？"]]);
  assert.equal(inputs[2].通话.filter(([kind])=>kind==="未听清").length,1);
  assert.ok(inputs[3].重拟要求);
  assert.equal(brain.progress().positions,undefined);
});

test("非对应回执、重拟失败和非法编号不能清除待答，另一通从空状态开始",()=>{
  const t=conversationThread(),other=conversationThread();
  t.commit(1,"几点？",{action:"reply",text:"哪个班？",unresolved:true});
  t.played("哪个班？","done","reply");
  for (const [receiptText,kind,patch] of [
    ["没有听清。","reply",{}],["白天。","reminder",{}],["白天。","reply",{warning:"不合格",withdrawn:[1]}],
    ["白天。","reply",{answered:["1",-2,null],withdrawn:"1"}]]) {
    t.commit(2,"周末。",{action:"reply",text:"白天。",answered:[1],...patch});
    t.played(receiptText,"done",kind);
    assert.deepEqual(t.context([]).客户仍在等,[[1,"几点？"]]);
  }
  assert.equal(other.context([]).客户仍在等,undefined);
});

test("结束时只记客户亲口拒绝的事项，不把未提到的服务和渠道一并拒绝",async()=>{
  const {brain,inputs}=setup({action:"end",marks:[["拒绝","课程及今后全部联系"]]},
    {action:"end",marks:[["拒绝","我不打算报课了。"]]});
  const r=await brain.decide("我不打算报课了。");
  assert.ok(r.ending);
  const [event]=brain.progress().positions;
  assert.match(inputs[1].重拟要求,/拒绝范围/);
  assert.equal(event.type,"拒绝");
  assert.equal(event.subject,"我不打算报课了。");
  const multi=setup({action:"end",marks:[["拒绝","订票"],["拒绝","短信"]]});
  await multi.brain.decide("票不用帮我订，也不要发短信。");
  assert.deepEqual(multi.brain.progress().positions.map(e=>e.subject),["订票","短信"]);
});

test("预判所报数字无依据时只保留原因，正式原句匹配才用，改口或上下文变化都放弃",async()=>{
  for (const mode of ["一致","改口","打断","已播提醒","没听清"]) {
    const {brain,inputs}=setup({text:"学费是948元。"}, {text:"方便确认下要了解哪个班吗？"});
    const draft=await brain.prepare("能告诉我学费吗？");
    assert.equal(draft,null);
    if (mode==="已播提醒") brain.played("还在吗？","done","reminder");
    if (mode==="没听清") brain.missed();
    const response=await brain.decide(mode==="改口"?"不用报学费。":"能告诉我学费吗？",{overlap:mode==="打断"});
    assert.equal(!!inputs[1].重拟要求,mode==="一致",mode);
    assert.doesNotMatch(JSON.stringify(inputs[1]),/948/);
    assert.equal(response.prepared,false);
    assert.equal(inputs.length,2);
  }
});

test("计划向客户申请许可时，要在真正要播放的话里问出来",async()=>{
  const {brain,inputs}=setup({text:"需要的话可以让教练联系您。",ask:"让教练联系您"},
    {text:"方便让教练联系您吗？",ask:"让教练联系您"},{action:"end",marks:[["答允"]]});
  const first=await brain.decide("我需要教练分析下动作。");
  assert.match(inputs[1].重拟要求,/实际问句/);
  assert.equal(first.text,"方便让教练联系您吗？");
  brain.played(first.text,"done","reply");
  await brain.decide("行。");
  assert.equal(inputs[2].已播征询,"让教练联系您");
  assert.equal(brain.progress().positions[0].subject,"让教练联系您");
});

test("正式稿同文带预判原因时，仍核查证据和限制重拟次数",async()=>{
  const bad={text:"全套收费957元。"};
  const {brain,inputs}=setup(bad,bad);
  await brain.prepare("多少钱？");
  const result=await brain.decide("多少钱？");
  assert.equal(inputs.length,2);
  for (const input of inputs.slice(1))assert.match(input.重拟要求,/不再报数/);
  assert.ok(result.warning);
  assert.doesNotMatch(result.text,/957/);
  assert.equal(brain.progress().positions,undefined);
});

test("刚刚播完的内容与未完成的意图分开，未播完和提醒都不能假装答过",async()=>{
  const {brain,inputs}=setup({text:"东门可以租装备。"},{text:"柜台在入口处。"},{},{});
  const a=await brain.decide("哪里可以租装备？");
  brain.played(a.text,"done","reply");
  const b=await brain.decide("东门哪边？");
  assert.equal(inputs[1].最近客户发言后我方已播,a.text);
  brain.played(b.text,"interrupted","reply");
  await brain.decide("没听清。");
  assert.equal(inputs[2].最近客户发言后我方已播,undefined);
  brain.played("您还听得见吗？","done","reminder");
  await brain.decide("在呢。");
  assert.equal(inputs[3].最近客户发言后我方已播,undefined);
});

test("漏听之后不能用三字短答绕过已播凭证，需重新问清再接收授权",async()=>{
  const {brain,inputs}=setup({action:"end",marks:[["授权","可以的"]]},
    {text:"您同意让老师联系您吗？",ask:"让老师联系您"},{action:"end",marks:[["答允"]]});
  brain.missed();
  const q=await brain.decide("可以的。");
  assert.match(inputs[1].重拟要求,/没听清/);
  assert.equal(brain.progress().positions,undefined);
  brain.played(q.text,"done","reply");
  await brain.decide("行。");
  assert.equal(brain.progress().positions[0].subject,"让老师联系您");
});

test("模型把条件误判成拒绝，不能给虚构的拒绝贴上原话就结束",async()=>{
  const {brain}=setup({action:"end",marks:[["拒绝","报名"]]},{text:"周日可以吗？",marks:[["偏好","周末"]]});
  const answer=await brain.decide("只想周末上。");
  assert.ok(!answer.ending);
  assert.deepEqual(brain.progress().positions.map(p=>p.type),["偏好"]);
});

test("客户插问发生在收到开播回执之前，保留原问，不能视为已完整回答",async()=>{
  const {brain,inputs}=setup({text:"初中生周末可以上课。",progress:"已告知上课时间"},{});
  const r=await brain.decide("初中生什么时候能上？");
  brain.unplayed(r.text);
  await brain.decide("先告诉我地点。",{overlap:true});
  assert.equal(inputs[1].最近客户发言后我方已播,undefined);
  assert.deepEqual(inputs[1].客户仍在等,[[1,"初中生什么时候能上？"]]);
  assert.ok(!JSON.stringify(inputs[1].通话).includes(r.text));
  assert.doesNotMatch(inputs[1].上轮进展.intent,/已告知/);
});

test("同句三个诉求各自挂账，插问后取消一项、答完另一项，保留原话和回执",async()=>{
  const {brain,inputs}=setup(
    {text:"可以借装备。",items:[["集合地点","待"],["上课时间","待"],["借装备","答"]]},
    {action:"clarify",text:"请问是成人班吗？",withdrawn:["1.1"]},
    {text:"成人班周末上课。",answered:["1.2"]},{});
  const first="在哪集合，什么时候上课，需要买装备吗？";
  const a=await brain.decide(first);
  assert.ok(brain.tasks().every(row=>row.status==="待答" && row.words===first));
  brain.played(a.text,"done","reply");
  const b=await brain.decide("地方我自己找，时间呢？");
  assert.deepEqual(inputs[1].本轮动作.可处理的旧编号,["1.1","1.2"]);
  assert.deepEqual(inputs[1].已处理诉求,[["1.3","借装备","已答"]]);
  brain.played(b.text,"done","reply");
  const c=await brain.decide("是的。");
  assert.deepEqual(inputs[2].客户仍在等,[["1.2","上课时间"]]);
  assert.equal(brain.tasks().find(row=>row.id==="1.2").status,"待答");
  brain.played(c.text,"done","reply");
  await brain.decide("谢谢。");
  assert.equal(inputs[3].客户仍在等,undefined);
  assert.deepEqual(inputs[3].已处理诉求,[["1.3","借装备","已答"],["1.1","集合地点","撤销"],["1.2","上课时间","已答"]]);
  assert.equal(inputs.length,4);
});

test("改口、预判、未开播和交叠都不能越过逐项回执",async()=>{
  const {brain,inputs}=setup(
    {text:"预约周末可以，退费要问前台。",items:[["改期","答"],["退费","待"]]},
    {text:"可以退费。",answered:["1.2"],withdrawn:["1.1"]},
    {action:"offer",ask:"请前台联系您",text:"方便请前台联系您吗？",items:[["退费","待"]]},
    {text:"还可以改期。",answered:["1.1"]},{});
  const a=await brain.decide("可以改期和退费吗？");
  brain.unplayed(a.text);
  const draft=await brain.prepare("不改期了，可以退吗？");
  assert.deepEqual(brain.tasks().map(t=>t.status),["待答","待答"]);
  const b=await brain.decide("退费得问谁？",{draft});
  brain.played(b.text,"interrupted","reply");
  assert.deepEqual(brain.tasks().map(t=>t.id),["1.1","1.2"]);
  const c=await brain.decide("能改期吗？",{overlap:true});
  assert.equal(inputs[3].已播征询,undefined);
  assert.equal(inputs[3].本轮动作.允许用答允答拒,false);
  assert.deepEqual(inputs[3].客户仍在等,[["1.1","改期"],["1.2","退费"]]);
  brain.played(c.text,"done","reply");
  await brain.decide("还有呢？");
  assert.deepEqual(inputs[4].客户仍在等,[["1.2","退费"]]);
});

test("不接受相互矛盾的答复和撤销，不用猜测编号删除事项",async()=>{
  const {brain,inputs}=setup(
    {items:[["维修进度","待"],["更换配件","待"]]},
    {answered:["1.1"],withdrawn:["1.1"]},
    {answered:["1.2","1.2",1,"1.3"],text:"配件已经更换。"}, {});
  const a=await brain.decide("进度怎么样，换了配件吗？");
  brain.played(a.text,"done","reply");
  const b=await brain.decide("配件呢？");
  assert.match(inputs[2].重拟要求,/不能同时/);
  brain.played(b.text,"done","reply");
  await brain.decide("进度如何？");
  assert.deepEqual(inputs[3].客户仍在等,[["1.1","维修进度"]]);
});

test("收口时的补答以整条告别播完为准，普通告别不能标成已答",async()=>{
  for (const [action,receipt,status] of [["answerEnd","done","已答"],["answerEnd","interrupted","待答"],["end","done","待答"]]) {
    const {brain}=setup({items:[["服务地点","待"]]},
      {action,text:"就在大厅。",answered:["1.1"]});
    const a=await brain.decide("服务点在哪里？");
    brain.played(a.text,"done","reply");
    const b=await brain.decide("就回答我这个，其他不用了。");
    assert.equal(b.ending,true);
    assert.equal(brain.tasks().find(t=>t.id==="1.1").status,"待答");
    brain.played(b.text,receipt,"closing");
    assert.equal(brain.tasks().find(t=>t.id==="1.1").status,status);
  }
});

test("预判分项格式无效时，同文终稿直接纠错，再次失败仍拦截",async()=>{
  const bad={items:[["问题","答"],["问题","待"]],text:"不应被播放。"};
  const {brain,inputs}=setup(bad,bad);
  assert.equal(await brain.prepare("需要查什么？"),null);
  const r=await brain.decide("需要查什么？");
  assert.equal(inputs.length,2);
  assert.match(inputs[1].重拟要求,/items/);
  assert.ok(r.warning);
  assert.doesNotMatch(r.text,/不应被播放/);
  assert.deepEqual(brain.tasks(),[]);
});

test("失败的预判不能污染改口、交叠或变更过上下文的正式稿",async()=>{
  for(const how of ["改口","交叠","上下文"]){
    const {brain,inputs}=setup({items:"不合格"}, {action:"confirm",text:"还是原地址吗？"});
    assert.equal(await brain.prepare("改到下周。"),null);
    if(how==="上下文")brain.missed();
    const r=await brain.decide(how==="改口"?"不改了。":"改到下周。",{overlap:how==="交叠"});
    assert.equal(r.text,"还是原地址吗？");
    assert.equal(inputs.length,2);
    assert.equal(inputs[1].重拟要求,undefined);
  }
});

test("明确取消一项后要求等候，尊重撤销，沉默期间不核销其他答复",async()=>{
  const {brain,inputs}=setup(
    {items:[["收费标准","待"],["课程时段","待"]]},
    {action:"wait",waitQuote:"您等我查下课程",withdrawn:["1.1"],answered:["1.2"],items:[["报名手续","答"]]},
    {text:"需要先确认课程。"});
  const a=await brain.decide("想问费用和上课时间。");
  brain.played(a.text,"done","reply");
  const b=await brain.decide("费用不用说了，报名还要带什么，您等我查下课程。");
  assert.equal(b.hold,"wait");
  await brain.decide("好了。");
  assert.deepEqual(inputs[2].客户仍在等,[["1.2","课程时段"],["2.1","报名手续"]]);
  assert.deepEqual(inputs[2].已处理诉求,[["1.1","收费标准","撤销"]]);
});

test("上个问题得到答复又有新问题，分项清楚就不触发结束复核",async()=>{
  const {brain,inputs}=setup(
    {text:"您想了解哪个班？",pending:"确认课程"},
    {text:"书法班周末在东馆集合。",pending:"暂无",items:[["上课时间","答"],["集合地点","答"]]});
  const a=await brain.decide("咨询一下课程。");
  brain.played(a.text,"done","reply");
  const b=await brain.decide("书法班什么时候上课，在哪里集合？");
  brain.played(b.text,"done","reply");
  assert.equal(inputs.length,2);
  assert.deepEqual(brain.tasks().map(t=>t.status),["已答","已答"]);
});

test("同一声肯定只能答复澄清或确认，不能因为模型多填了摘要就算授权",async()=>{
  for(const action of ["clarify","confirm","offer"]){
    const {brain,inputs}=setup(
      {action,text:action==="offer"?"可以请老师联系您吗？":"您是问老师联系您的时间吗？",ask:"老师联系您"},
      {action:"end",marks:[["答允"]]});
    const a=await brain.decide("我想问下联系时间。");
    brain.played(a.text,"done","reply");
    await brain.decide("对。");
    assert.equal(inputs[1].已播征询,action==="offer"?"老师联系您":undefined);
    assert.equal(brain.progress().positions.at(-1).type,action==="offer"?"授权":"答允");
  }
});

test("只补充条件时旧分项的补答被打断，条件留在原话，不生成新的诉求",async()=>{
  const {brain,inputs}=setup(
    {text:"平日班还是周末班？",items:[["收费标准","待"],["报名手续","待"]]},
    {text:"周末班目前免费。",answered:["1.1"]},{});
  const a=await brain.decide("费用和报名手续想问一下。");
  brain.played(a.text,"done","reply");
  const b=await brain.decide("周末班。");
  brain.played(b.text,"interrupted","reply");
  await brain.decide("您继续。");
  assert.deepEqual(inputs[2].客户仍在等,[["1.1","收费标准"],["1.2","报名手续"]]);
  assert.deepEqual(inputs[2].最近客户原话.at(-1),[2,"周末班。"]);
});

test("同一旧项已按编号撤销，重复主题明细不多调模型，也不能撤掉新问题",async()=>{
  const {brain,inputs}=setup({items:[["运费","待"],["上门时间","待"]]},
    {action:"wait",waitQuote:"稍等",withdrawn:["1.1"],items:[["运费","撤"],["自提要求","待"]]}, {});
  const a=await brain.decide("运费和送货时间怎么算？");
  brain.played(a.text,"done","reply");
  const b=await brain.decide("送货费用不用查了，时间晚点再说，自提需要什么？稍等。");
  assert.equal(b.hold,"wait");
  assert.equal(inputs.length,2);
  assert.notEqual(inputs[1].核对,inputs[0].核对);
  await brain.decide("可以继续了。");
  assert.deepEqual(inputs[2].客户仍在等,[["1.2","上门时间"],["2.1","自提要求"]]);
  assert.deepEqual(inputs[2].已处理诉求,[["1.1","运费","撤销"]]);
});

test("暂缓或相似名称不能替代撤销编号，冲突仍需重拟",async()=>{
  for(const patch of [{withdrawn:[]},{withdrawn:["1.2"]},{withdrawn:["1.1"],answered:["1.1"]}]){
    const {brain,inputs}=setup({items:[["退货运费","待"],["发货运费","待"]]},
      {items:[["退货运费","撤"]],...patch},{marks:[["暂缓","退货运费"]]}, {});
    const a=await brain.decide("来回运费谁付？");
    brain.played(a.text,"done","reply");
    const b=await brain.decide("退货那边先放一放。");
    assert.ok(inputs[2].重拟要求);
    brain.played(b.text,"done","reply");
    await brain.decide("接着说。");
    assert.deepEqual(inputs[3].客户仍在等,[["1.1","退货运费"],["1.2","发货运费"]]);
  }
});

test("未结问题、条件确认和征询即使缺摘要也不做下一问推理，许可必须有凭证",async()=>{
  for(const [action,items,expected] of [["reply",undefined,1],["reply",[["退票时限","待"]],0],["offer",undefined,0],["confirm",undefined,0]]){
    const scenarios=loadScenarios(null),scenario=scenarios.find(row=>row.id==="custom");
    const requests=[];
    const brain=openStudio({scenarios,questionPlans:true,planningMode:"semantic",async generate(stage,_,input){
      requests.push(stage);
      if (stage==="question") return {options:[]};
      if (input.客户本句==="可以。") {
        assert.equal(input.已播征询,undefined);
        return {action:"end",marks:[["答允"]]};
      }
      return {action,text:"您愿意让售票处联系您吗？",items};
    }},{...scenario,scenarioId:scenario.id,behavior:defaults});
    brain.played(brain.opening,"done","opening");
    const r=await brain.decide("我有个退票问题。");
    brain.ask(r.text);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(requests.filter(x=>x==="question").length,expected);
    brain.played(r.text,"done","reply");
    await brain.decide("可以。");
    assert.equal(brain.progress().positions[0].type,"答允");
  }
});

test("需要协助的依据须来自客户，不能引用我方提议，完成征询也不能登记为授权",async()=>{
  const ask="方便请老师联系您安排试听吗？";
  const offer={action:"offer",ask,text:ask,items:[],sources:[]};
  const {brain,inputs}=setup({...offer,basis:"想了解什么课程"},{action:"clarify",text:"您希望先了解哪方面？"},
    {...offer,basis:"想试听"},{action:"end",marks:[["答允"]]});
  const a=await brain.decide("先看看。");
  assert.match(inputs[1].重拟要求,/客户原话/);
  assert.ok(!a.needsAnswer);
  brain.played(a.text,"done","reply");
  const b=await brain.decide("我想试听。");
  assert.equal(b.text,ask);
  assert.equal(inputs.length,3);
  assert.equal(brain.progress().positions,undefined);
  brain.played(b.text,"done","reply");
  await brain.decide("行。");
  assert.equal(brain.progress().positions[0].subject,ask);
});

test("多报了客户的代号时只省掉独立复述，一次请求保留原征询和待办",async()=>{
  const ask="方便请老师跟您确认试听时间吗？";
  const {brain,inputs}=setup({action:"offer",basis:"想试听",items:["待:试听安排"],
    ask,text:"您关注的是第12期。"+ask},{action:"end",marks:[["答允"]]});
  const a=await brain.decide("想试听第12期。");
  assert.equal(a.text,ask);
  assert.equal(inputs.length,1);
  assert.equal(a.needsAnswer,true);
  brain.played(a.text,"done","reply");
  assert.equal(brain.tasks()[0].status,"待答");
  await brain.decide("好。");
  assert.equal(inputs[1].已播征询,ask);
});

test("数值补救只接受正文，不让补稿重选动作、完成待办或增加客户许可",async()=>{
  const ask="可以请老师为您核实减免资格吗？";
  const first={action:"offer",basis:"核实一下",ask,text:"学费减免900元。"+ask,
    marks:[["条件","只在周末"]],items:["答:减免金额"]};
  for (const patch of [{text:"具体减免还需确认。"+ask,marks:[["授权","确认减免"]],answered:[1]},
      {action:"end",text:ask},{text:"可以请老师给您办理报名吗？"},{text:"费用880元。"+ask}]) {
    // 局部修正只返回 text，覆盖测试桩默认的 reply 动作。
    const {brain,inputs}=setup(first,{action:undefined,...patch});
    const a=await brain.decide("我只在周末有时间，想核实一下能减免多少。");
    assert.equal(inputs.length,2);
    assert.equal(inputs[1].局部修正.动作,"offer");
    assert.equal(inputs[1].局部修正.保留末问,ask);
    assert.doesNotMatch(JSON.stringify(inputs[1]),/900元/);
    assert.equal(a.ending,false);
    assert.doesNotMatch(a.text,/900|880|报名/);
    if (patch.answered) {
      assert.equal(a.text,patch.text);
      brain.played(a.text,"done","reply");
      assert.equal(brain.tasks()[0].status,"待答");
      assert.deepEqual(brain.progress().positions.map(x=>x.type),["条件"]);
    } else {
      assert.ok(a.warning);
      assert.equal(brain.progress().positions,undefined);
    }
  }
});

test("预判的修正仅绑定同一终稿，被打断或改口后旧征询不能复用",async()=>{
  const ask="要请教练联系您核实场次吗？";
  for (const mode of ["同文","改口","插话"]) {
    const {brain,inputs}=setup({action:"offer",basis:"想报名",text:"这个班还有32个名额。"+ask,ask},
      mode==="同文"?{action:"offer",text:ask}:{action:"end"});
    await brain.prepare("想报名。");
    const a=await brain.decide(mode==="改口"?"暂时不报名了。":"想报名。",{overlap:mode==="插话"});
    assert.equal(!!inputs[1].局部修正,mode==="同文");
    assert.equal(a.ending,mode!=="同文");
    assert.equal(inputs.length,2);
  }
});

test("问后附加的我方陈述不可当成已问的许可，确认条件后还得单独问",async()=>{
  const ask="能请管理员用这个邮箱给您发预约凭证吗？";
  const {brain,inputs}=setup({text:"那就让管理员发邮件了。",marks:[["确认","邮箱可用"]]},
    {action:"offer",ask,basis:"预约凭证",text:ask,marks:[["确认","邮箱可用"]]},
    {action:"end",marks:[["答允"]]});
  brain.played("您需要预约凭证吗？","done","reply");
  // 在先前真实话轮记录需求，随后我方问可达性并追加单方陈述。
  brain.missed({unprocessed:"我需要预约凭证。"});
  brain.played("知道了。邮箱还能用吗？我会让管理员发邮件。","done","reply");
  const a=await brain.decide("能用。");
  assert.equal(inputs[0].本轮动作.问后陈述.实际提问,"邮箱还能用吗？");
  assert.equal(inputs[0].本轮动作.允许用答允答拒,false);
  assert.deepEqual(brain.progress().positions.map(x=>x.type),["确认"]);
  assert.equal(a.text,ask);
  brain.played(a.text,"done","reply");
  await brain.decide("好的。");
  assert.equal(brain.progress().positions.at(-1).subject,ask);
});

test("逐字确认一个普通条件时，接住该事实并丢弃拟答中的附加安排",async()=>{
  const {brain,inputs}=setup({text:"那就让管理员给您寄出去了。",marks:[["确认","我住在城南"]]});
  brain.played("您住在哪个城区？我可以让管理员给您寄资料。","done","reply");
  const reply=await brain.decide("我住在城南。");
  assert.equal(reply.text,"好的，我知道了。");
  assert.equal(reply.warning,undefined);
  assert.equal(inputs.length,1);
  assert.deepEqual(brain.progress().positions.map(x=>x.type),["确认"]);
});

test("听辨未决的同包字段不能登记表态、结清或撤销旧项，原话留给下一次核实",async()=>{
  const line="借用要押金吗，到哪儿还？";
  const {brain,inputs}=setup({items:["待:押金","待:归还点"]},
    {action:"verify",text:"您是想改还书地点吗？",items:["答:已经还了"],answered:["1.1"],withdrawn:["1.2"],
      ask:"改还书地点",marks:[["授权","请改去南站"]],progress:"已同意",pending:"暂无"},
    {action:"offer",basis:"请改去南站",text:"能请工作人员帮您办理吗？"},
    {action:"clarify",text:"您方便去哪个地方归还呢？"});
  brain.played((await brain.decide(line)).text,"done","reply");
  const a=await brain.decide("请改去南站。",{revisions:[{临时片段:"不改去南站",正式片段:"请改去南站。"}]});
  assert.equal(a.needsAnswer,true);
  assert.equal(brain.progress().positions,undefined);
  assert.deepEqual(brain.tasks().map(x=>x.status),["待答","待答"]);
  brain.played(a.text,"done","reply");
  assert.equal((await brain.decide("我不确定。")).text,"您方便去哪个地方归还呢？");
  assert.deepEqual(inputs[2].含义未核实轮次,[2]);
  assert.equal(inputs[2].已播征询,undefined);
  assert.deepEqual(inputs[2].待答来源,[[1,line]]);
  assert.ok(!JSON.stringify(inputs[2]).includes("不改去南站"));
  assert.match(inputs[3].重拟要求,/征询缺乏客户原话/);
});

test("拒绝后遇到插话，不凭此前的诉求重开征询，主动提出新要求则可接回",async()=>{
  const ask="需要请老师联系您确认补课时间吗？";
  const {brain,inputs}=setup({items:["待:报名费"]},
    {action:"end",marks:[["拒绝","不报了"]]},
    {action:"offer",basis:"报名费",text:"可以请老师联系您确认报名费吗？"},
    {action:"end"},
    {action:"offer",basis:"想补课",text:ask,ask},
    {action:"end",marks:[["答允"]]});
  brain.played((await brain.decide("先问下报名费。")).text,"done","reply");
  const a=await brain.decide("算了，不报了。");
  brain.played(a.text,"interrupted","closing");
  const b=await brain.decide("嗯。",{overlap:true});
  assert.equal(b.ending,true);
  assert.equal(inputs[2].拟收口客户轮,2);
  assert.match(inputs[3].重拟要求,/客户原话/);
  brain.played(b.text,"interrupted","closing");
  const c=await brain.decide("等等，我还想补课。");
  assert.equal(c.text,ask);
  brain.played(c.text,"done","reply");
  await brain.decide("行。");
  assert.equal(inputs.at(-1).拟收口客户轮,undefined);
  assert.equal(brain.progress().positions.at(-1).subject,ask);
});

test("不同轮的待答来源按原话去重，核实问题不许陈述为既定事实",async()=>{
  const {brain,inputs}=setup({items:["待:租金","待:押金"]},{items:["待:开票"]},
    {action:"verify",text:"您取消申请了。",withdrawn:["1.1"]},
    {action:"verify",text:"您是要取消哪一项？"});
  brain.played((await brain.decide("我想了解租金和押金。")).text,"done","reply");
  brain.played((await brain.decide("还能开票吗？")).text,"done","reply");
  assert.equal((await brain.decide("取消。")).text,"您是要取消哪一项？");
  assert.deepEqual(inputs[2].待答来源,[[1,"我想了解租金和押金。"],[2,"还能开票吗？"]]);
  assert.match(inputs[3].重拟要求,/verify/);
  assert.equal(brain.tasks().filter(r=>r.status==="待答").length,3);
});

test("分项协议并存多个待办时，征询须能定位客户原话，征询完播仍不等于已答",async()=>{
  const ask="方便请教务联系您一并核实能否转班和补差价吗？";
  const offer={action:"offer",items:[],sources:[],text:ask,ask};
  const {brain,inputs}=setup({items:["待:转班名额","待:补差价"]},offer,{...offer,basis:"想转到周末班"},
    {action:"end",marks:[["答允"]]});
  const a=await brain.decide("想转到周末班，有名额吗，还要补差价吗？");
  brain.played(a.text,"done","reply");
  const b=await brain.decide("这周就想转。");
  assert.equal(b.text,ask);
  assert.match(inputs[2].重拟要求,/征询缺乏客户原话/);
  brain.played(b.text,"done","reply");
  await brain.decide("行。");
  assert.equal(inputs[3].已播征询,ask);
  assert.deepEqual(brain.tasks().map(x=>x.status),["待答","待答"]);
});

test("识别有修订时丢弃同文预判的旧数字补救和旧授权决定",async()=>{
  const ask="方便请图书馆给您发通知吗？";
  for (const text of ["现在收取640元。"+ask,ask]) {
    const {brain,inputs}=setup({action:"offer",ask,basis:"想收",text},
      {action:"verify",text:"您现在还需要通知吗？"});
    const draft=await brain.prepare("我想收。");
    const out=await brain.decide("我想收。",{draft,revisions:[{临时片段:"我不想收",正式片段:"我想收。"}]});
    assert.equal(inputs.length,2);
    assert.equal(inputs[1].重拟要求,undefined);
    assert.equal(inputs[1].局部修正,undefined);
    assert.equal(out.prepared,false);
    assert.equal(out.text,"您现在还需要通知吗？");
    assert.equal(brain.progress().positions,undefined);
  }
});
