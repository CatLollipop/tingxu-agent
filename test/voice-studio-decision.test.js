"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {openStudio}=require("../src/agent/decision");
const {loadScenarios,defaults,snapshotOf}=require("../src/studio/settings");
const {LabError}=require("../src/services/config");
const {indexEvidence,checkEvidence}=require("../src/agent/evidence");

const answer={action:"reply",text:"您想先了解哪方面？",progress:"有问题",pending:"确认具体需求",info:"了解需求"};
function setup(id="custom",fn=()=>answer) {
  const scenarios=loadScenarios(null);
  const {brief,materials}=structuredClone(scenarios.find(r=>r.id===id));
  const dial={brief,materials,scenarioId:id,behavior:structuredClone(defaults)};
  const requests=[];
  const services={scenarios,generate:async(stage,_,input,signal,grammar,protocol)=>{
    requests.push({stage,input:structuredClone(input),protocol});
    return fn(input,signal);
  }};
  return {requests,dial,services,open:()=>openStudio(services,dial)};
}

test("运营稿决定场景，替换同一岗位的内容后请求不夹带原岗位规则",async()=>{
  for (const id of ["outbound","callback","custom"]) {
    const p=setup(id);
    p.dial.brief={opening:"您好，您借的书看完了吗？",goal:"确认读者是否需要续借"};
    Object.assign(p.dial.materials,{knowledge:"每本书只可续期一次。",policy:"先了解借阅情况",references:"不着急还。"});
    const b=p.open();
    p.dial.brief.goal="更改后";
    p.dial.materials.knowledge="其他材料";
    p.dial.behavior.reminders.push("新增提醒");
    b.played(b.opening,"done","opening");
    await b.decide("还能再借一周吗？");
    assert.equal(p.requests.length,1);
    const {stage,input}=p.requests[0];
    assert.equal(stage,"dialogue");
    assert.equal(input.工作指导.工作目标,"确认读者是否需要续借");
    assert.equal(input.工作指导.业务资料,"每本书只可续期一次。");
    assert.deepEqual(input.通话,[["我方·听序",b.opening]]);
    assert.deepEqual(b.behavior.reminders,defaults.reminders);
    assert.doesNotMatch(JSON.stringify(p.requests),/更改后|其他材料|演示汽车|车型|购车|门店|微信|维修|售后/);
  }
});

test("不接收过期资料、任意字段、超长输入或非法时间配置",()=>{
  const {services,dial}=setup();
  for (const changes of [{scenarioId:"其他"},{brief:{...dial.brief,provider:"ok"}},
    {materials:{...dial.materials,revision:"old"}},{materials:{...dial.materials,knowledge:"字".repeat(12001)}}])
    assert.throws(()=>snapshotOf(services.scenarios,{...dial,...changes}),LabError);
  for (const change of [{silenceSec:1},{silenceSec:2.5},{waitSec:181},{maxSec:0},{protectOpening:0},{protectClosing:"true"},
    {reminders:[""]},{reminders:["1","2","3","4"]},{silenceEnd:"<em>结束</em>"},{tool:true}]) {
    assert.throws(()=>snapshotOf(services.scenarios,{...dial,behavior:{...defaults,...change}}),LabError);
  }
  assert.deepEqual(snapshotOf(services.scenarios,{...dial,behavior:{...defaults,reminders:[]}}).behavior.reminders,[]);
});

test("预判必须等正式终稿，同一个快照只调用一次，否定、被打断、过期和跨会话都不复用",async()=>{
  const p=setup();
  const b=p.open(),other=p.open();
  const draft=await b.prepare("我愿意再了解一下");
  assert.equal(b.progress().intent,"尚未确认");
  assert.equal((await b.decide("我愿意再了解一下。",{draft})).prepared,true);
  assert.equal(p.requests.length,1);
  assert.equal((await other.decide("我愿意再了解一下",{draft})).prepared,false);
  assert.equal((await b.decide("我愿意再了解一下",{draft})).prepared,false);
  const d2=await b.prepare("希望有人跟进");
  assert.equal((await b.decide("不希望有人跟进",{draft:d2})).prepared,false);
  const d3=await b.prepare("能延长一段时间吗");
  b.played("这是没有说完的问题。","interrupted","reply");
  assert.equal((await b.decide("能延长一段时间吗",{draft:d3})).prepared,false);
  assert.doesNotMatch(JSON.stringify(p.requests.at(-1).input),/这是没有说完的问题/);
  const d4=await b.prepare("换一个时间好不好");
  assert.equal((await b.decide("换一个时间好不好",{draft:d4,overlap:true})).prepared,false);
});

test("取消后返回的模型结果不提交客户意愿，只有收到播放回执才算问过",async()=>{
  const ctrl=new AbortController();
  const p=setup("callback",()=>{ctrl.abort();return answer;});
  const b=p.open();
  await assert.rejects(b.decide("被取消的客户发言",{signal:ctrl.signal}),{name:"AbortError"});
  assert.equal(b.progress().intent,"尚未确认");
  await b.decide("师傅态度好。");
  await b.decide("但设备没修好。");
  assert.deepEqual(p.requests.at(-1).input.通话,[["客户","师傅态度好。"]]);
});

test("无行业列约定也能核对同章非连续字段、日期简写和版本，拒绝伪造的数字或错用其他章",()=>{
  const knowledge="## 海风二号\n人数：5人\n发行日期：2026.11.13\n其他备注：可退\n定价：42.99万\n## 月光\n发行日期：2026.12.08\n人数：9人\n## 春雨\n发行日期：2026.02.30";
  const idx=indexEvidence(knowledge);
  assert.deepEqual(idx.dates.map(d=>d.条目),["月光","海风二号"]);
  const input={通话:[],客户本句:"海风2号？",工作指导:{应答要求:""}};
  const plan={text:"海风二号是11月发行，限5人，42.99万。",sources:["海风二号"],customerQuote:"海风二号"};
  assert.equal(checkEvidence(plan,input,idx),undefined);
  for (const bad of [{text:"9人。"},{text:"42万。"},{text:"99万。"},{text:"12月发行。"},{sources:["月光"]},
    {customerQuote:"海风一号"},{sources:["别的资料"]}])
    assert.ok(checkEvidence({...plan,...bad},input,idx));
});

test("一次有效回复不因摘要为空而要求重拟；不完整引用不会让整通对练挂断",async()=>{
  const p=setup("custom",input=>input.客户本句==="请给个数字"?
    {...answer,text:"一定是890万。",sources:["无依据"]}:{...answer,pending:"暂无",progress:""});
  const b=p.open();
  const bad=await b.decide("请给个数字");
  assert.equal(p.requests.length,2);
  assert.ok(p.requests.at(-1).input.重拟要求);
  assert.ok(bad.warning);
  assert.doesNotMatch(bad.text,/890/u);
  assert.equal(bad.ending,false);
  b.played(bad.text,"done","reply");
  const good=await b.decide("可以继续吗");
  assert.equal(p.requests.length,3);
  assert.equal(good.text,answer.text);
  b.played(good.text,"done","reply");
  assert.equal(b.progress().pending,"等待客户回应");
  assert.deepEqual(p.requests.at(-1).input.通话,[["客户","请给个数字"],["我方·"+b.name,bad.text]]);
});

test("允许按工作指导选择安静等待，结束时不提出新问题",async()=>{
  for(const action of ["fragment","wait","end"]) {
    const p=setup("callback",()=>({...answer,action,waitQuote:action==="wait"?"稍等":undefined,text:action==="end"?"谢谢，再见。":""}));
    const b=p.open();
    const reply=await b.decide(action==="wait"?"稍等，我看下。":action==="fragment"?"我想……":"再见。");
    if (action==="end") assert.equal(reply.ending,true);
    else assert.equal(reply.hold,action);
    assert.equal(p.requests.length,1);
  }
});

test("完整短答不能沿用旧请等。误选的等待只修正一次，未播的建议不产生许可",async()=>{
  const p=setup("custom",input=>input.重拟要求?
    {...answer,action:"clarify",text:"您平常更在意上课时间吗？"}:{action:"wait",waitQuote:"请等一下"});
  const b=p.open();
  b.played(b.opening,"done","opening");
  assert.equal((await b.decide("请等一下，我找找。")).hold,"wait");
  b.played("还听得见吗？","done","reminder");
  const reply=await b.decide("能听到。");
  assert.match(reply.text,/上课时间/u);
  assert.equal(reply.hold,undefined);
  assert.equal(p.requests.length,3);
  assert.equal(p.requests[1].input.本轮动作.允许用答允答拒,false);
  assert.ok(p.requests[2].input.重拟要求.includes("waitQuote"));
  assert.equal(b.progress().positions,undefined);
});

test("临时稿错误等待不提交。两次没有请等原话也不会静默或擅自办理",async()=>{
  const p=setup("custom",()=>({action:"wait",marks:[["偏好","猜测"]]}));
  const b=p.open();
  b.played(b.opening,"done","opening");
  const draft=await b.prepare("行吧行吧。");
  assert.equal(draft,null);
  const r=await b.decide("行吧行吧。",{draft});
  assert.equal(p.requests.length,2);
  assert.ok(r.warning);
  assert.match(r.text,/？$/u);
  assert.equal(r.hold,undefined);
  assert.equal(b.progress().positions,undefined);
});

test("角色快照只替换开场变量。客户称呼与我方相同，也只能应答实际听完的单问",async()=>{
  const p=setup("callback",input=>input.客户本句==="好"?
    {action:"end",marks:[["答允"]]}:{...answer,text:"您希望售后联系您核实吗？",action:"offer",ask:"您希望售后联系您核实吗？"});
  p.dial.brief.name="小松";
  const b=p.open();
  p.dial.brief.name="新名字";
  assert.match(b.opening,/小松/u);
  assert.doesNotMatch(b.opening,/听序|\{\{/u);
  b.played(b.opening,"done","opening");
  const first=await b.decide("小松，我也叫小松，没修好。");
  b.played(first.text,"done","reply");
  await b.decide("好");
  const input=p.requests[1].input;
  assert.equal(input.工作指导.称谓依据.角色名称,"小松");
  assert.deepEqual(input.通话,[["我方·小松",b.opening],["客户","小松，我也叫小松，没修好。"],["我方·小松",first.text]]);
  assert.equal(input.本轮动作.可绑定短答的单问,first.text);
  assert.equal(b.progress().positions[0].type,"授权");
  assert.match(p.open().opening,/新名字/u);
  p.dial.brief.opening="您好，我代表社区服务中心回访。";
  assert.equal(p.open().opening,p.dial.brief.opening);
});

test("拒绝非法称呼和替换后过长的开场，旧稿可以缺名称",()=>{
  const p=setup();
  for (const name of ["",null,"小松\n客户","{{角色名称}}","小".repeat(25),"甲：乙"]) {
    p.dial.brief.name=name;
    assert.throws(p.open,LabError);
  }
  p.dial.brief.name="小".repeat(24);
  p.dial.brief.opening="你".repeat(120)+"{{角色名称}}";
  assert.throws(p.open,/140/u);
  delete p.dial.brief.name;
  assert.equal(p.open().name,"听序");
});
