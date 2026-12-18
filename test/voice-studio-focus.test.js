"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {openStudio}=require("../src/agent/decision");
const {defaults,loadScenarios}=require("../src/studio/settings");

function run(...plans) {
  const scenarios=loadScenarios(null),requests=[];
  const brain=openStudio({scenarios,async generate(stage,_,input) {
    assert.equal(stage,"dialogue");
    assert.ok(plans.length,"不应增加决策请求");
    requests.push(structuredClone(input));
    return {action:"reply",progress:"咨询配送",pending:"核实要求",...plans.shift()};
  }},{...scenarios.find(s=>s.id==="custom"),scenarioId:"custom",behavior:defaults});
  brain.played(brain.opening,"done","opening");
  return {brain,requests};
}

test("只补充条件时，澄清未播或被打断仍沿用旧问题。插问答完不会清除旧项",async()=>{
  for(const event of ["unplayed","interrupted","missed"]) {
    const {brain,requests}=run(
      {text:"送到哪个区域？",items:[["能否送货","待"],["包装费","待"]]},
      {text:"请问在哪条街？",items:[],progress:"客户在城南",marks:[["条件","城南"]]},
      {text:"支持自提。",items:[["是否支持自提","答"]]},
      {text:"这条街可以送货。",items:[],answered:["1.1"],withdrawn:["1.2"]});
    const a=await brain.decide("能送到家吗，包装费多少？");
    brain.played(a.text,"done","reply");
    const draft=await brain.prepare("城南。");
    const b=await brain.decide("城南。",{draft});
    assert.equal(b.prepared,true);
    if (event==="unplayed") brain.unplayed(b.text);
    else if (event==="missed") brain.missed({unplayedDecision:true});
    else brain.played(b.text,"interrupted","reply");

    const c=await brain.decide("先问问可以自提吗？",{overlap:event==="interrupted"});
    assert.deepEqual(requests[2].客户仍在等,[["1.1","能否送货"],["1.2","包装费"]],event);
    assert.ok(requests[2].通话.some(([role,text])=>role==="客户" && text==="城南。"));
    assert.deepEqual(requests[2].历史表态,[[2,"条件","城南"]]);
    brain.played(c.text,"done","reply");
    const d=await brain.decide("东湖路，包装费不用说了。");
    assert.deepEqual(requests[3].已处理诉求,[["3.1","是否支持自提","已答"]]);
    assert.equal(brain.tasks().find(t=>t.id==="1.1").status,"待答");
    brain.played(d.text,"done","reply");
    assert.deepEqual(brain.tasks().map(t=>[t.id,t.status]),[["3.1","已答"],["1.2","撤销"],["1.1","已答"]]);
    assert.equal(requests.length,4);
  }
});

test("旧版未拆分时仍保留打断原话，无法完成判断的新发言也不能丢",async()=>{
  const {brain}=run(
    {text:"您想送到哪儿？",items:[["能否送货","待"]]},
    {text:"支持自提。"});
  const a=await brain.decide("配送到家可以吗？");
  brain.played(a.text,"done","reply");
  const b=await brain.decide("能自提吗？");
  brain.played(b.text,"interrupted","reply");
  brain.missed({unprocessed:"还要取货凭证吗？"});
  assert.deepEqual(brain.tasks().map(t=>[t.id,t.topic]),[
    ["1.1","能否送货"],[2,"能自提吗？"],[3,"还要取货凭证吗？"]]);
});

test("单层分项保留主题内部的标点；只有已播项目结清，旧编号可继续补答",async()=>{
  const {brain,requests}=run({text:"一楼可取。",items:["待:取件时间","答：地点:一楼"]},
    {text:"下午可取。",answered:["1.1"],items:[]});
  const a=await brain.decide("几点去哪里取？");
  assert.deepEqual(brain.tasks().map(t=>t.status),["待答","待答"]);
  brain.played(a.text,"done","reply");
  const b=await brain.decide("还有时间呢？");
  assert.deepEqual(requests[1].客户仍在等,[["1.1","取件时间"]]);
  assert.deepEqual(requests[1].已处理诉求,[["1.2","地点:一楼","已答"]]);
  brain.played(b.text,"done","reply");
  assert.ok(brain.tasks().every(t=>t.status==="已答"));
  assert.equal(requests.length,2);
});

test("状态不明、空值、重复项和新旧混排不猜测也不登记",async()=>{
  for (const items of [["撤:费用"],["答:"],["待:费用","答:费用"],["待:费用",["时间","答"]]]) {
    const {brain,requests}=run(...[1,2].map(()=>({text:"已核实。",items})));
    const result=await brain.decide("费用是多少？");
    assert.ok(result.warning);
    assert.equal(requests.length,2);
    assert.deepEqual(brain.tasks(),[]);
  }
});
