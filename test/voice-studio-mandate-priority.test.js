"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {openStudio}=require("../src/agent/decision");
const {loadScenarios,defaults}=require("../src/studio/settings");

const references=`## 决策提示
先尊重拒绝，主动改期选馆员联系，仍在比较选发送目录。
## 征询｜馆员联系
方便让馆员联系您，帮您{{事项}}吗？
## 征询｜发送目录
愿意让馆员发一份书目到您邮箱吗？`;
const catalog="愿意让馆员发一份书目到您邮箱吗？";
const visit="方便让馆员联系您，帮您调整参观时间吗？";
const known=(action,basis,more)=>({action,basis,certainty:"明确",...more});
const classifiedReferences=references+"\n## 行动依据｜馆员联系\n安排参观：客户主动需要本馆协助安排具体参观事项。\n确认场地：客户明确需要馆员核实专项活动可用场地。";
const offer=(ask,basis,extra)=>({action:"offer",text:ask,ask,basis,items:[],marks:[],...extra});
const reply=(text,extra)=>({action:"reply",text,items:[],marks:[],...extra});
const end={action:"end",items:[],marks:[]};
function fixture(rows,id="custom",settings={},materials={}) {
  const scenarios=loadScenarios(null);
  const role=scenarios.find(s=>s.id===id);
  const input=id==="custom"?{brief:{...role.brief,goal:"预约参观或提供目录",opening:"您好，您还想参观图书馆吗？"},
    materials:{...role.materials,references,...materials}}:{};
  const calls=[];
  const b=openStudio({scenarios,missionMode:"ledger",...settings,async generate(stage,_,context) {
    calls.push([stage,structuredClone(context)]);
    const x=rows[stage].shift();
    if (x instanceof Error) throw x;
    assert.ok(x,"不应再次请求 "+stage);
    return x;
  }},{...role,...input,scenarioId:id,behavior:defaults});
  b.played(b.opening,"done","opening");
  return {b,calls,async say(text,options) {
    const answer=await b.decide(text,options);
    if (answer.text) b.played(answer.text,"done",answer.ending?"closing":"reply");
    return answer;
  }};
}

test("轮前评审可独立克隆，保留决策段、缺失发言和实际历史，不带入拟稿或未播进展",async()=>{
  const {b,calls}=fixture({dialogue:[offer(visit,"改日期",{info:"未来动作",progress:"我方已预订"})],
    plan:[known("馆员联系","改日期",{help:"调整参观时间"})]});
  const before=b.assessmentContext();
  assert.match(before.guidance.参考话术,/决策提示/);
  const draft=await b.prepare("改日期");
  assert.deepEqual(before,b.assessmentContext());
  const decision=await b.decide("改日期",{draft});
  assert.equal(b.assessmentContext().history.at(-1)[0],"客户");
  assert.doesNotMatch(JSON.stringify(b.assessmentContext().progress),/未来动作|已预订/);
  b.played(decision.text,"interrupted","reply");
  b.missed();
  const after=b.assessmentContext();
  assert.deepEqual(after.history.map(([who])=>who),["我方","客户","我方（被打断）","未听清"]);
  assert.doesNotMatch(JSON.stringify(after.history),/未来动作/);
  after.work.ledger.已问范围.push(["伪造"]);
  after.history[0][1]="串稿";
  after.guidance.工作目标="串稿";
  assert.deepEqual(b.work().ledger.已问范围,[]);
  assert.equal(b.assessmentContext().history[0][1],b.opening);
  assert.equal(b.assessmentContext().guidance.工作目标,before.guidance.工作目标);
  assert.equal(calls.length,2);
  const {b:base}=fixture({},"custom",{missionMode:"baseline"});
  assert.equal(base.assessmentContext().work,undefined);
});

test("改期和观望分开，纠正征询渠道只换末问，已答问题按完播结清",async()=>{
  const basis="想改个时间参观";
  const {b,say,calls}=fixture({dialogue:[offer(catalog,basis,{text:"阅览室在西楼。"+catalog,items:["答:阅览室位置"]})],
    plan:[known("馆员联系",basis,{help:"调整参观时间",need:basis,delta:{限制:"周六没空"}})]});
  const result=await say("周六没空，想改个时间参观，阅览室在哪边？");
  assert.equal(result.text,"阅览室在西楼。"+visit);
  assert.equal(result.decisionTrace.proposed,"发送目录");
  assert.equal(result.decisionTrace.selected,"馆员联系");
  assert.deepEqual(b.work().ledger.已问范围,[["馆员联系",visit]]);
  assert.equal(b.work().tasks[0].status,"已答");
  assert.equal(b.work().conditions[0].quote,"周六没空");
  assert.equal(b.work().ledger.需求[0].quote,basis);
  assert.equal(calls.length,2);
});

test("决策事项重复联系主体时，借用另一稿完整末问中的具体事项",async()=>{
  const {say}=fixture({dialogue:[offer("能请值班馆员联系您，帮您调整参观时间吗？","重约参观")],
    plan:[known("馆员联系","重约参观",{help:"安排馆员联系参观"})]});
  assert.equal((await say("我想重约参观")).text,visit);
});

test("无客资时推断、未知、冲突不可当授权，keep 不能擅自另开征询，已答内容保留",async()=>{
  const {b,say}=fixture({dialogue:[
    offer(catalog,"了解",{text:"阅览室在西楼。"+catalog,items:["答:位置"]}),
    offer(catalog,"可能"),reply("请问具体想办哪件事？",{action:"verify"}),end],
  plan:[known("keep","了解"),{action:"发送目录",certainty:"推断",basis:"可能",need:"可能",delta:{意愿:"可能"}},
    {action:"verify",certainty:"冲突",quote:"换",gap:"要换哪个日期"},
    known("keep","并未出现的依据")]});
  assert.equal((await say("了解一下位置")).text,"阅览室在西楼。");
  await say("可能");
  assert.equal(b.work().ledger.本轮判断.certainty,"推断");
  assert.equal(b.work().conditions.length,0);
  assert.deepEqual(b.work().ledger.已问范围,[]);
  await say("换？");
  assert.deepEqual(b.work().ledger.本轮判断,{turn:3,certainty:"冲突",basis:"换",gap:"要换哪个日期"});
  await say("随便吧");
  assert.deepEqual(b.work().ledger.本轮判断,{turn:4,certainty:"未知"});
  assert.deepEqual(b.work().ledger.授权与拒绝,[]);
});

test("限制和新请求引文跨度不同，保留旧拒绝并只承认新许可；同意不能宣称已处理",async()=>{
  const second="别给我回电，不过书目我还想看看";
  const {b,say,calls}=fixture({dialogue:[offer(visit,"挪一下日期"),
    offer(catalog,second,{marks:[["拒绝","回电"]]}),
    reply("已经发给您了。",{marks:[["答允"]]})],
    plan:[known("馆员联系","挪一下日期",{help:"调整参观时间"}),
      known("发送目录",second,{declined:"别给我回电",need:["书目我还想看看"]}),
      known("keep","好",{permission:"好"})]});
  await say("想挪一下日期");
  assert.equal((await say(second)).text,catalog);
  const r=await say("好");
  assert.equal(r.text,defaults.closing);
  assert.equal(r.ending,true);
  const rights=b.work().ledger.授权与拒绝;
  assert.deepEqual(rights.map(m=>[m.type,m.scope]),[["拒绝",undefined],["授权","发送目录"]]);
  assert.equal(rights[0].subject,"别给我回电");
  assert.equal(calls.length,6);
});

test("虚构对练中，客户同意馆员联系并提出顾虑时保留当前答复",async()=>{
  const basis="把参观时间往后挪";
  const concern="嗯，可以。可是我还不熟悉你们的场馆。";
  const text="没关系。您可以先了解开放展区，我可以给您介绍。";
  const actionEvidence=["馆员联系","安排参观",basis];
  const {b,say,calls}=fixture({
    dialogue:[offer(visit,basis,{scope:"馆员联系",actionEvidence,voice:["平常","温和","引导"]}),
      reply(text,{voice:["平常","温和","交还"],items:[],sources:[],ask:"",
        progress:"客户同意馆员联系协助调整参观时间，也希望先了解场馆",
        pending:"客户感兴趣的展区",marks:[["答允","可以"]]})],
    plan:[known("馆员联系",basis,{help:"调整参观时间",actionEvidence}),
      {action:"keep",permission:concern,certainty:"明确"}]
  },"custom",{expressive:true},{references:classifiedReferences});
  assert.equal((await say("我想把参观时间往后挪。")).text,visit);
  const result=await say(concern);
  assert.equal(result.text,text);
  assert.equal(result.ending,false);
  assert.equal(result.decisionTrace.selected,"reply");
  assert.equal(b.work().ledger.授权与拒绝[0].scope,"馆员联系");
  assert.equal(calls.length,4);
});

test("缺回执只去掉实际承诺，保留可以独立播出的业务答复",async()=>{
  const request="请把书目发到我的邮箱";
  const valid="书目分了少儿和成人两册。";
  const {b,say}=fixture({dialogue:[reply(valid+"保证会发给您。",{
    marks:[["授权",request]],scope:"发送目录"})],
    plan:[known("keep",request,{permission:request,scope:"发送目录"})]});
  assert.equal((await say(request)).text,valid);
  assert.equal(b.work().ledger.授权与拒绝[0].scope,"发送目录");
});

test("只有时间条件不能宣布预订或承诺跟进，明确拒绝也不让拟答越权",async()=>{
  const {b,say}=fixture({dialogue:[reply("已经预订，稍后会有人来电。"),offer(catalog,"不要联系")],
    plan:[known("keep","下周",{delta:{日期:"下周"}}),known("stop","不要联系")]});
  assert.doesNotMatch((await say("下周")).text,/预订|来电/);
  assert.equal(b.work().conditions[0].quote,"下周");
  assert.equal((await say("不要联系")).text,defaults.closing);
  assert.deepEqual(b.work().ledger.已问范围,[]);
});

test("售后独立处理维修效果和跟进意愿，直接授权必须核实两路引用",async()=>{
  const {b,say}=fixture({dialogue:[end,{...end,marks:[["授权","请售后找我"]]}],
    plan:[known("售后跟进","冷藏室不冷"),known("permission","请售后找我",{permission:"对，请售后找我"})]},"callback");
  assert.match((await say("师傅服务好，但冷藏室不冷")).text,/售后人员/);
  const r=await say("对，请售后找我");
  assert.equal(r.ending,true);
  assert.equal(r.warning,undefined);
  assert.deepEqual(b.work().ledger.授权与拒绝.map(m=>m.subject),["请售后找我"]);
});

test("核对故障时保留可独立核验的答疑，同音频两路不一致仍不发出征询",async()=>{
  const agreed={hearing:Promise.resolve({available:true,differences:[]})};
  const disputed={hearing:Promise.resolve({available:true,differences:[{正式片段:"参观",复听片段:"不参观"}]})};
  for (const [options,expected] of [[agreed,true],[disputed,false]]) {
    const {say,b}=fixture({dialogue:[reply("本馆在西区。",{items:["答:馆址"]}),offer(visit,"参观")],
      plan:[new Error("超时"),new Error("超时")]});
    const first=await say("图书馆在哪");
    assert.equal(first.hearing,"error");
    assert.equal(first.text,"本馆在西区。");
    assert.equal(b.work().tasks[0].status,"已答");
    const next=await say("参观",options);
    assert.equal(next.text===visit,expected);
    assert.equal(b.work().ledger.已问范围.length,Number(expected));
    assert.equal(b.work().ledger.授权与拒绝.length,0);
  }
});

test("拒绝后的另一分句不等于新请求，必须有能回查的独立依据才能征询另一渠道",async()=>{
  for (const [words,more,allowed] of [
    ["别打电话，我要去上班",[],false],
    ["别打电话，邮件也不要",[],false],
    ["别打电话，邮件也不要",[["拒绝","邮件也不要"]],false],
    ["别打电话，目录还是想要的",[["偏好","要目录"]],false],
    ["别打电话，目录还是想要的",[["偏好","目录还是想要的"]],true]
  ]) {
    const {say,b}=fixture({dialogue:[offer(visit,"改日期"),offer(catalog,words,{marks:[["拒绝","打电话"],...more]})],
      plan:[known("馆员联系","改日期",{help:"调整参观时间"}),known("发送目录",words,{declined:"别打电话"})]});
    await say("改日期");
    const result=await say(words);
    assert.equal(result.text,allowed?catalog:defaults.closing);
    assert.equal(b.work().ledger.已问范围.length,allowed?2:1);
    assert.equal(b.work().ledger.授权与拒绝.some(r=>r.type==="授权"),false);
  }
});

test("拟答错引未播的示例许可问题，不能套用在最近的普通问句或另一范围",async()=>{
  for (const first of [reply("您现在方便说话吗？"),offer(visit,"改约")]) {
    const {say,b}=fixture({dialogue:[first,{...end,marks:[["答允",catalog]],progress:"已允许发邮件"}],
      plan:[known(first.ask?"馆员联系":"keep","改约",{help:"调整参观时间"}),known("keep","可以",{permission:"可以"})]});
    await say("改约");
    await say("可以");
    assert.deepEqual(b.work().ledger.授权与拒绝,[]);
    assert.doesNotMatch(JSON.stringify(b.progress()),/答允|已允许/);
  }
});

test("明确许可短协议可省略重复依据，遗漏许可只能保留条件及冲突，不能靠条件代签",async()=>{
  for (const given of [true,false]) {
    const customer="同意，周一合适";
    const decision=given?{action:"keep",certainty:"明确",permission:customer}:known("keep",customer);
    const {b,say,calls}=fixture({dialogue:[offer(visit,"改期"),{...end,marks:[["答允",visit],["确认","周一合适"]]}],
      plan:[known("馆员联系","改期",{help:"调整参观时间"}),decision]});
    await say("我要改期");
    const answer=await say(customer);
    assert.equal(answer.ending,true);
    const {ledger}=b.work();
    assert.equal(ledger.授权与拒绝.length,Number(given));
    assert.equal(ledger.限制与确认[0].subject,"周一合适");
    assert.equal(ledger.本轮判断.certainty,given?"明确":"冲突");
    assert.equal(ledger.本轮判断.basis,customer);
    if (!given) assert.match(ledger.本轮判断.gap,/许可依据/);
    assert.equal(calls.length,4);
    assert.match(calls.filter(([stage])=>stage==="plan").at(-1)[1].许可核对,/permission/);
  }
});

test("开场询问是否有需求，肯定只绑定意愿，不自动升级为授权或打断下一次合适征询",async()=>{
  const {b,say}=fixture({dialogue:[offer(visit,"是的",{marks:[["答允","还想参观图书馆吗"]]})],
    plan:[known("馆员联系","是的",{help:"调整参观时间"})]});
  assert.equal((await say("是的")).text,visit);
  assert.equal(b.work().ledger.授权与拒绝.length,0);
});

test("主稿还未生成时不提前丢掉正在核对的决策，主稿已就绪时仍按原时限停止",async t=>{
  const flush=require("node:timers/promises").setImmediate;
  const original=AbortSignal.timeout;
  let deadline;
  t.mock.method(AbortSignal,"timeout",ms=>{
    if (ms!==1750) return original(ms);
    deadline=new AbortController();
    return deadline.signal;
  });
  for (const slow of [true,false]) {
    let finishDraft,finishPlan;
    const draft=new Promise(resolve=>{finishDraft=resolve;});
    const decision=new Promise(resolve=>{finishPlan=resolve;});
    const {say}=fixture({dialogue:[draft],plan:[decision]});
    const pending=say("想调整参观时间");
    await flush();
    if (!slow) {
      finishDraft(offer(visit,"想调整参观时间"));
      await flush();
    }
    deadline.abort();
    finishPlan(known("馆员联系","想调整参观时间",{help:"调整参观时间"}));
    await flush();
    if (slow) finishDraft(offer(visit,"想调整参观时间"));
    const outcome=await pending;
    assert.equal(outcome.text===visit,slow);
    if (!slow) {
      assert.match(outcome.warning,/业务判断未完成/u);
      assert.doesNotMatch(outcome.text,/没听清/u);
    }
  }
});

test("同一操作已经核实，两个判断引用长短不同也要保留具体且有效的征询",async()=>{
  const quote="想调整参观时间";
  const text="周末没空，"+quote;
  const original="方便让馆员联系您，帮您调整参观时间吗？";
  const {say}=fixture({dialogue:[offer(original,text)],
    plan:[known("馆员联系",quote,{help:"安排馆员联系参观"})]});
  assert.equal((await say(text)).text,original);
});

test("范围未知的新授权不应改写其他授权，也不能重开已明确撤回的许可",()=>{
  const {mandate}=require("../src/agent/mandate");
  const {conversationThread}=require("../src/agent/thread");
  const memory=mandate(conversationThread(),{参考话术:references});
  const positions=[];
  const add=(turn,type,subject,scope)=>{
    positions.push({turn,type,subject,source:subject,...(scope?{question:subject}:{})});
    memory.commit({action:"reply",items:[]},turn,subject,positions,scope,{action:"keep"});
  };
  const status=()=>memory.ledger(positions).授权与拒绝.map(({type,scope,status})=>[type,scope,status]);
  add(1,"授权","愿意让馆员发一份书目到您邮箱吗？","发送目录");
  add(2,"授权","方便让馆员联系您，帮您调整参观时间吗？","馆员联系");
  add(3,"拒绝","还需要馆员发书目吗？","发送目录");
  add(4,"授权","请负责无障碍设施的人联系我");
  assert.deepEqual(status(),[
    ["授权","发送目录","已更新"],["授权","馆员联系","有依据"],
    ["拒绝","发送目录","有依据"],["授权",undefined,"范围待核"]
  ]);
  add(5,"撤回","别再联系了");
  assert.equal(status()[0][2],"已更新");
  assert.equal(status()[1][2],"待核");
});

test("正式识别像拒绝但独立复听出现相反意思，已选择核实时不提前结束或登记拒绝",async()=>{
  for (const conflict of [true,false]) {
    const words="我不想了解了。";
    const {b,say}=fixture({dialogue:[{...end,marks:[["拒绝","不想了解了"]]}],
      plan:[{action:"verify",quote:"不想了解了",certainty:"冲突"}]});
    const hearing=Promise.resolve({available:true,differences:conflict?[
      {正式片段:words,复听片段:"我想了解。"}]:[]});
    const answer=await say(words,{hearing});
    if (conflict) {
      assert.equal(answer.decisionTrace.selected,"verify");
      assert.equal(answer.ending,false);
      assert.deepEqual(b.work().ledger.授权与拒绝,[]);
    } else {
      assert.equal(answer.ending,true);
      assert.equal(b.work().ledger.授权与拒绝[0].type,"拒绝");
    }
  }
});

test("两路原声没有共同的收口依据时，拒绝草稿和决策异常均不能结束通话",async()=>{
  const words="我不需要看展了。";
  const hearing=Promise.resolve({available:true,differences:[{正式片段:words,复听片段:"我需要看展。"}]});
  for (const decision of [known("keep",words),known("stop",words),new Error("超时"),{action:"stop"}]) {
    const {b,say}=fixture({dialogue:[{...end,marks:[["拒绝","不需要看展了"]]}],plan:[decision]});
    const result=await say(words,{hearing});
    assert.equal(result.decisionTrace.selected,"verify");
    assert.equal(result.ending,false);
    assert.match(result.text,/继续聊.*先到这儿/u);
    assert.deepEqual(b.work().ledger.授权与拒绝,[]);
  }
});

test("同一完整拒绝分句已由两路听清，其他措辞差异不妨碍及时收口",async()=>{
  const text="不用寄了，谢谢您。";
  const {say}=fixture({dialogue:[end],plan:[known("stop","不用寄了")]});
  const hearing=Promise.resolve({available:true,differences:[{正式片段:text,复听片段:"不用寄了，多谢。"}]});
  assert.equal((await say(text,{hearing})).ending,true);
});

test("已核实的拒绝不因事后补充而重问，新请求仍然可以打断收口",async()=>{
  const {say}=fixture({dialogue:[end,end,end,end],plan:[known("stop","不用寄了"),
    known("keep","我已经拿到了"),known("stop","我已经拿到了"),
    {action:"verify",quote:"还是不用寄了",certainty:"冲突"}]});
  const same=Promise.resolve({available:true,differences:[]});
  const other=(a,b)=>Promise.resolve({available:true,differences:[{正式片段:a,复听片段:b}]});
  assert.equal((await say("不用寄了",{hearing:same})).ending,true);
  const more="我已经拿到了";
  assert.equal((await say(more,{hearing:other(more,"我已经拿得了")})).ending,true);
  assert.equal((await say("图书馆给的",{hearing:other("图书馆给的","图书馆发的")})).ending,true);
  const reversal="还是不用寄了";
  assert.equal((await say(reversal,{hearing:other(reversal,"还是帮我寄吧")})).decisionTrace.selected,"verify");
});

test("主稿和决策同意登记许可但复听否定时，先核对且不写授权与条件",async()=>{
  const text="馆员可以打给我。";
  const {b,say}=fixture({dialogue:[reply("明白了。",{marks:[["授权","馆员可以打给我"]]})],
    plan:[known("keep",text,{permission:text,delta:{跟进:text}})]});
  const hearing=Promise.resolve({available:true,differences:[{正式片段:text,复听片段:"馆员不可以打给我。"}]});
  const result=await say(text,{hearing});
  assert.equal(result.decisionTrace.selected,"verify");
  assert.deepEqual(b.work().ledger.授权与拒绝,[]);
  assert.deepEqual(b.work().conditions,[]);
});

test("客户主动授权时两份判断须指向同一操作，渠道或用途未核实只保留原话",async()=>{
  const text="请把书目发到我的邮箱";
  for (const scope of ["发送目录","馆员联系",undefined]) {
    const {b,say}=fixture({dialogue:[{action:"confirm",text:"好的，会发给您。您想用哪个邮箱接收？",items:[],
      marks:[["授权",text]],scope:"发送目录"}],plan:[known("keep",text,{permission:text,scope})]});
    const result=await say(text);
    assert.equal(result.text,"您想用哪个邮箱接收？");
    const [right]=b.work().ledger.授权与拒绝;
    assert.equal(right.scope,scope==="发送目录"?scope:undefined);
    assert.equal(right.status,scope==="发送目录"?"有依据":"范围待核");
    assert.equal(right.subject,text);
  }
});

test("澄清识别分歧时不把存疑的联系渠道作为选项",async()=>{
  const text="从邮箱发给我吧。";
  const {say}=fixture({dialogue:[reply("您是要继续了解，还是要用邮箱收资料？",{action:"verify"})],
    plan:[{action:"keep",basis:text,certainty:"冲突"}]});
  const hearing=Promise.resolve({available:true,differences:[{正式片段:text,复听片段:"从楼下进去吗？"}]});
  const outcome=await say(text,{hearing});
  assert.equal(outcome.decisionTrace.selected,"verify");
  assert.doesNotMatch(outcome.text,/邮箱|发给您/u);
});

test("已核实的下一步替换普通补问并保留答疑，真正会改变结果的缺项仍可确认",async()=>{
  const words="阅览室在哪，我想改一下参观时间";
  const question="阅览室在西楼。您对预算有要求吗？";
  for (const gap of [undefined,"尚需核对哪项参观"]){
    const {b,say}=fixture({dialogue:[reply(question,{action:"clarify",items:["答:阅览室位置"]})],
      plan:[known("馆员联系",words,{help:"调整参观时间",gap})]});
    const result=await say(words);
    assert.equal(result.text,gap?question:"阅览室在西楼。"+visit);
    assert.deepEqual(b.work().ledger.已问范围,gap?[]:[["馆员联系",visit]]);
  }
});

test("记录顾虑可以和资料答疑并存，确认办理条件时仍拦截没有回执的承诺",async()=>{
  const question="我要坐轮椅，进馆方便吗？";
  const fact="西楼有无障碍入口。";
  const {b,say}=fixture({dialogue:[reply(fact,{sources:["入馆说明"],marks:[["条件","坐轮椅"]]}),
    reply("给您安排好了，稍后会来电。",{sources:["入馆说明"],marks:[["条件","下周才行"]]})],
    plan:[known("keep",question,{answerBasis:question}),known("keep","下周才行",{delta:{日期:"下周才行"}})]},
  "custom",{},{knowledge:"## 入馆说明\n西楼设有无障碍入口。"});
  assert.equal((await say(question)).text,fact);
  assert.doesNotMatch((await say("下周才行")).text,/安排|来电/u);
  assert.deepEqual(b.work().ledger.授权与拒绝,[]);
});

test("普通补问让位后，只能按实际征询记授权，明确拒绝直接收口",async()=>{
  for (const accepted of [true,false]) {
    const words="想调整参观时间";
    const answer=accepted?"可以":"不用了，谢谢";
    const {b,say}=fixture({dialogue:[reply("您预算多少？",{action:"clarify"}),
      {...end,marks:[[accepted?"答允":"答拒"]]}],plan:[known("馆员联系",words,{help:words}),
      known(accepted?"keep":"stop",answer,accepted?{permission:answer}:undefined)]});
    const asked=await say(words);
    assert.equal(asked.decisionTrace.selected,"馆员联系");
    assert.equal((await say(answer)).ending,true);
    assert.deepEqual(b.work().ledger.授权与拒绝.map(({type,scope})=>[type,scope]),
      [[accepted?"授权":"拒绝","馆员联系"]]);
  }
});

test("没有缺项时保留资料答复，去掉未经决策同意的邀约和额外追问",async()=>{
  const text="我要坐轮椅，进馆方便吗？";
  const fact="西楼有无障碍入口。";
  for (const draft of [offer(catalog,text,{text:fact+catalog,sources:["入馆说明"]}),
    reply(fact+"您平时都几点出门？",{sources:["入馆说明"]})]) {
    const {b,say}=fixture({dialogue:[draft],plan:[known("keep",text,{answerBasis:text})]},
      "custom",{},{knowledge:"## 入馆说明\n西楼有无障碍入口。"});
    assert.equal((await say(text)).text,fact);
    assert.deepEqual(b.work().ledger.已问范围,[]);
  }
});

test("直接回答当前资料问题时，去掉用句号写成的另起话题",async()=>{
  const question="会刊有电子版吗？";
  const fact="这期会刊暂时没有电子版。";
  const unrelated="您想了解哪些活动安排，我可以先跟您说。";
  const sameTopic="纸质版放在西厅服务台。";
  const draft=text=>reply(text,{items:["答:会刊电子版"],voice:["平常","自然","交还"],pending:"暂无"});
  for (const [line,expected] of [[fact+unrelated,fact],[fact+sameTopic,fact+sameTopic],
    ["这期会刊暂时没有电子版，能先跟您说的是馆里的开放信息。",undefined],
    ["这期会刊暂时没有电子版，能先跟您说的是馆里的公开信息。",fact],
    ["这期会刊暂时没有电子版，纸质版放在西厅服务台。",undefined]]) {
    const {b,say}=fixture({dialogue:[draft(line)],plan:[{action:"keep",basis:question}]},
      "custom",{expressive:true});
    assert.equal((await say(question,{overlap:true})).text,expected??line);
    assert.deepEqual(b.work().ledger.已问范围,[]);
  }
  const {b,say}=fixture({dialogue:[draft("这期会刊暂时没有电子版，能先跟您说的是馆里的公开信息。您想了解哪些活动安排？")],
    plan:[{action:"keep",certainty:"明确",answerBasis:question}]},"custom",{expressive:true});
  assert.equal((await say(question)).text,fact);
  assert.deepEqual(b.work().ledger.授权与拒绝,[]);
  const {say:answer}=fixture({dialogue:[{...draft(fact+"您想了解展览的哪方面，比如开放时间或活动安排，我可以先口头跟您说说。"),
    pending:"想了解的活动详情"}],plan:[known("keep",question,{answerBasis:question})]},"custom",{expressive:true});
  assert.equal((await answer(question,{overlap:true})).text,fact);
});

test("资料答疑需要具体年份时保留核实和待答事项",async()=>{
  const question="会议资料可以发电子版吗？";
  const {b,say}=fixture({dialogue:[reply("您要哪一年的会议资料？",{action:"clarify",items:["待:会议资料"]})],
    plan:[known("keep",question,{answerBasis:question,gap:"会议年份"})]},
    "custom",{expressive:true});
  assert.equal((await say(question)).text,"您要哪一年的会议资料？");
  assert.equal(b.work().tasks[0].status,"待答");
  assert.deepEqual(b.work().ledger.授权与拒绝,[]);
});

test("纠正问法并完播后，同一联系范围不会因客户补充条件再问一次",async()=>{
  const first="想调整参观时间";
  const second="周六的参观时间也想调整";
  const {b,say}=fixture({dialogue:[reply("您预算多少？",{action:"clarify"}),
    offer(visit,second,{text:"阅览室周六开放。"+visit,items:["答:周六开馆情况"]})],
  plan:[known("馆员联系",first,{help:first}),known("馆员联系",second,{help:"调整参观时间"})]});
  const initial=await say(first);
  assert.equal(initial.decisionTrace.selected,"馆员联系");
  const next=await say(second);
  assert.equal(next.text,"阅览室周六开放。");
  assert.deepEqual(b.work().ledger.已问范围,[["馆员联系",initial.text]]);
});

test("两路都摘录同一个本轮顾虑时，去掉未核准征询并保留有有效来源的答复",async()=>{
  const words="我走不了楼梯，想从平地进去";
  const fact="西楼有无障碍入口。";
  for (const source of ["入馆说明","不存在的章节"]) {
    const {b,say}=fixture({dialogue:[offer(catalog,words,{text:fact+catalog,sources:[source],
      marks:[["条件","我走不了楼梯"]]})],plan:[known("keep",words,{certainty:undefined})]},
    "custom",{},{knowledge:"## 入馆说明\n西楼设有无障碍入口。"});
    const result=await say(words);
    assert.equal(result.text,source==="入馆说明"?fact:"明白了。");
    assert.deepEqual(b.work().ledger.已问范围,[]);
  }
});

test("公开咨询只保留已有答疑，岗位操作须有两份相符的分类原话",async()=>{
  const text="周末的参观政策是什么";
  const actionEvidence=["馆员联系","安排参观",text];
  for (const evidence of [undefined,["馆员联系","确认场地",text]]) {
    const {b,say}=fixture({dialogue:[offer(visit,text,{text:"周末照常开放。"+visit,
      items:["答:周末开放政策"],actionEvidence:evidence})],plan:[known("馆员联系",text,{help:"调整参观时间",actionEvidence})]},
      "custom",{},{references:classifiedReferences});
    assert.equal((await say(text)).text,"周末照常开放。");
    assert.deepEqual(b.work().ledger.已问范围,[]);
  }
});

test("自行安排不能触发邀约，同句独立请馆员帮忙时只征询具体事项",async()=>{
  const statement="我自己去参观";
  const request="也请帮我确认讲座的场地";
  for (const distinct of [false,true]) {
    const text=distinct?statement+"，"+request:statement;
    const proof=distinct?request:statement;
    const action=distinct?"馆员联系":"发送目录";
    const ask=distinct?"方便让馆员联系您，帮您确认讲座场地吗？":catalog;
    const evidence=distinct?[action,"确认场地",proof]:undefined;
    const fields={scope:action,selfService:statement,actionEvidence:evidence};
    const {b,say}=fixture({dialogue:[offer(ask,proof,fields)],
      plan:[known(action,proof,{...fields,help:"确认讲座场地"})]},
    "custom",{},{references:classifiedReferences});
    assert.equal((await say(text)).text.includes(ask),distinct);
    assert.equal(b.work().ledger.已问范围.length,Number(distinct));
    assert.deepEqual(b.work().ledger.授权与拒绝,[]);
  }
});

test("普通答复决策保留本句分类时，已有的同类拟邀约可进入最终校验",async()=>{
  const text="有馆员能帮我确认一下活动场地吗";
  const ask="方便让馆员联系您，帮您确认活动场地吗？";
  const evidence=["馆员联系","确认场地",text];
  for (const agrees of [true,false]) {
    const {b,say}=fixture({dialogue:[offer(ask,text,{actionEvidence:evidence})],
      plan:[known("keep",text,{actionEvidence:agrees?evidence:undefined,help:"确认活动场地"})]},
    "custom",{},{references:classifiedReferences});
    assert.equal((await say(text)).text.includes(ask),agrees);
    assert.equal(b.work().ledger.已问范围.length,Number(agrees));
  }
});

test("两路对本轮具体行动的原话完全分歧时不发出征询",async()=>{
  const words="麻烦您帮我预订讲座座位";
  const ask="方便让馆员联系您，帮您预订讲座座位吗？";
  const actionEvidence=["馆员联系","安排参观",words];
  for (const [heard,expected] of [["先告诉我讲座时间",false],["麻烦帮我预定讲座座位",true]]) {
    const {b,say}=fixture({dialogue:[offer(ask,words,{actionEvidence})],
      plan:[known("馆员联系",words,{actionEvidence,help:"预订讲座座位"})]},
    "custom",{},{references:classifiedReferences});
    const outcome=await say(words,{hearing:Promise.resolve({
      available:true,differences:[{正式片段:words,复听片段:heard}]})});
    assert.equal(outcome.text.includes(ask),expected);
    assert.deepEqual(b.work().ledger.授权与拒绝,[]);
  }
});

test("要求安排参观只触发一次征询，实际完播后的简答才产生相应授权",async()=>{
  const text="能帮我安排周末参观吗";
  const actionEvidence=["馆员联系","安排参观",text];
  const {b,say,calls}=fixture({dialogue:[offer(visit,text,{marks:[["授权",text]],actionEvidence:["安排参观","安排参观",text]}),
    {...end,marks:[["答允"]]}],plan:[known("馆员联系",text,{help:"调整参观时间",actionEvidence}),
    known("keep","可以",{permission:"可以"})]},"custom",{},{references:classifiedReferences});
  assert.equal((await say(text)).text,visit);
  assert.deepEqual(b.work().ledger.授权与拒绝,[]);
  assert.equal(calls[0][1].行动依据.馆员联系.安排参观,"客户主动需要本馆协助安排具体参观事项。");
  assert.equal((await say("可以")).ending,true);
  assert.deepEqual(b.work().ledger.授权与拒绝.map(({type,scope})=>[type,scope]),[["授权","馆员联系"]]);
});

test("带不能播出的拟稿时，可用两路证据独立生成一次征询并按完播防重",async()=>{
  const text="请帮我调整参观时间";
  const actionEvidence=["馆员联系","安排参观",text];
  const broken=reply("已经预约成功了。您还有什么要问的吗？",{voice:["平常","自然","交还"],actionEvidence});
  const {b,say}=fixture({dialogue:[broken,broken,offer(visit,text,{actionEvidence})],
    plan:[known("馆员联系",text,{help:"调整参观时间",actionEvidence}),known("馆员联系",text,{help:"调整参观时间",actionEvidence})]},
    "custom",{expressive:true},{references:classifiedReferences});
  const first=await say(text);
  assert.equal(first.text,visit);
  assert.equal(first.warning,undefined);
  assert.deepEqual(b.work().ledger.已问范围,[["馆员联系",visit]]);
  assert.notEqual((await say(text)).text,visit);
  assert.deepEqual(b.work().ledger.授权与拒绝,[]);
});

test("过往看法与本轮普通回应都不能补成新的具体行动依据",async()=>{
  const words="请帮我调整参观时间";
  const actionEvidence=["馆员联系","安排参观",words];
  const {say}=fixture({dialogue:[reply("明白了。"),offer(visit,words,{actionEvidence})],
    plan:[known("keep",words),known("馆员联系",words,{help:"调整参观时间",actionEvidence})]},
    "custom",{},{references:classifiedReferences});
  await say(words);
  assert.equal((await say("周日下午")).text,"明白了。");
});

test("主稿正常答疑但省略行动字段时，保留答复并采用独立决策核实的征询",async()=>{
  const words="请帮我调整参观时间";
  const body="周末可以开放参观。";
  const {b,say}=fixture({dialogue:[reply(body,{items:["答:参观开放条件"]})],
    plan:[known("馆员联系",words,{help:"调整参观时间",actionEvidence:["馆员联系","安排参观",words]})]},
    "custom",{},{references:classifiedReferences});
  assert.equal((await say(words)).text,body+visit);
  assert.deepEqual(b.work().ledger.授权与拒绝,[]);
});

test("拟答漏记授权时，不替客户承诺后续来电，也不让独立决策单独写入许可",async()=>{
  const words="可以，我等馆员回电";
  const {b,say}=fixture({dialogue:[reply("好的，您等电话就行。")],
    plan:[known("keep",words,{permission:words,scope:"馆员联系"})]},"custom",{},{references:classifiedReferences});
  const outcome=await say(words);
  assert.doesNotMatch(outcome.text,/等电话/u);
  assert.deepEqual(b.work().ledger.授权与拒绝,[]);
});

test("拟答已有本轮行动原话时，可在短时宽限内采用仍在返回的独立决策",async t=>{
  const flush=require("node:timers/promises").setImmediate;
  const timeout=AbortSignal.timeout;
  const limits=new Map();
  t.mock.method(AbortSignal,"timeout",ms=>{
    if (![1750,2250].includes(ms)) return timeout(ms);
    const controller=new AbortController();
    limits.set(ms,controller);
    return controller.signal;
  });
  const words="帮我安排周末参观";
  const actionEvidence=["馆员联系","安排参观",words];
  let resolve;
  const pending=new Promise(done=>{resolve=done;});
  const {say}=fixture({dialogue:[offer(visit,words,{actionEvidence})],plan:[pending]},
    "custom",{},{references:classifiedReferences});
  const answering=say(words);
  await flush();
  limits.get(1750).abort();
  resolve(known("馆员联系",words,{help:"调整参观时间",actionEvidence}));
  assert.equal((await answering).text,visit);
  limits.get(2250).abort();
});

test("复听仅标点或口语语气不同，明确结束不确认，也不新增联系许可",async()=>{
  for (const [text,other,decide] of [
    ["嗯，没有问题了。","那没有问题",known("stop","没有问题了")],
    ["嗯，可以了。好，没事。","呃可以了好没事",known("stop","可以了。好，没事")],
    ["没有其他问题了。","没有其他问题",new Error("超时")],
  ]) {
    const {b,say}=fixture({dialogue:[end],plan:[decide]});
    const hearing=Promise.resolve({available:true,differences:[{正式片段:text,复听片段:other}]});
    const result=await say(text,{hearing});
    assert.equal(result.text,defaults.closing);
    assert.equal(result.ending,true);
    assert.deepEqual(b.work().ledger.授权与拒绝,[]);
  }
});

test("收口等价不放宽带着复听差异的新增授权",async()=>{
  const text="请负责馆员给我回电了";
  const {b,say}=fixture({dialogue:[{...end,scope:"馆员联系",marks:[["授权",text]]}],
    plan:[known("keep",text,{permission:text,scope:"馆员联系"})]});
  const hearing=Promise.resolve({available:true,differences:[{正式片段:text,复听片段:"请负责馆员给我回电"}]});
  assert.equal((await say(text,{hearing})).decisionTrace.selected,"verify");
  assert.deepEqual(b.work().ledger.授权与拒绝,[]);
});

test("没别的问题只结束本通，不撤销已核实的许可，也不吞掉复听中的新增问题",async()=>{
  const granted="请负责馆员给我回电";
  const text="没有其他问题了。";
  const {b,say}=fixture({dialogue:[reply("您还有别的问题吗？",{scope:"馆员联系",marks:[["授权",granted]]}),
    {...end,marks:[["拒绝","没有其他问题了"]]}],plan:[known("keep",granted,{permission:granted,scope:"馆员联系"}),
    known("stop","没有其他问题了")]},"custom",{},{references:classifiedReferences});
  await say(granted);
  const ending=await say(text,{hearing:Promise.resolve({available:true,differences:[{正式片段:text,复听片段:"没 有其他问题"}]})});
  assert.equal(ending.ending,true);
  assert.deepEqual(b.work().ledger.授权与拒绝.map(({type,status})=>[type,status]),[["授权","有依据"]]);

  const {say:check}=fixture({dialogue:[end],plan:[known("stop","不用寄了")]});
  const hearing=Promise.resolve({available:true,differences:[{正式片段:"不用寄了，谢谢。",复听片段:"不用寄了，但还有个问题。"}]});
  assert.equal((await check("不用寄了，谢谢。",{hearing})).decisionTrace.selected,"verify");
});
