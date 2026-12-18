"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {openStudio}=require("../src/agent/decision");
const {loadScenarios,defaults}=require("../src/studio/settings");

function studio(plans,{mode="memory",job="custom",goal="帮助访客找展厅，优先说明无障碍路线"}={}) {
  const scenarios=loadScenarios(null);
  const role=scenarios.find(r=>r.id===job);
  const calls=[];
  const brain=openStudio({scenarios,missionMode:mode,async generate(stage,_,input,signal,grammar,system) {
    calls.push({stage,input:structuredClone(input),system});
    assert.equal(stage,"dialogue");
    assert.ok(plans.length,"不应为补写工作记忆重新调用");
    return plans.shift();
  }},{...role,scenarioId:job,brief:{...role.brief,goal},behavior:defaults});
  brain.played(brain.opening,"done","opening");
  return {brain,calls};
}
const reply=(delta={},extra={})=>({action:"reply",items:[],sources:[],text:"我听明白了。",progress:"访客要求",
  pending:"入口",marks:[],delta,...extra});
const say=async (b,text,options)=>{
  const result=await b.decide(text,options);
  if (!result.hold) b.played(result.text,"done",result.ending?"closing":"reply");
  return result;
};

test("同一快答中按编号更新条件，保留独立待办和原话，打断不丢客户改口",async()=>{
  const {brain:b,calls}=studio([
    reply({入口:"西门",时间:"明早"},{items:["待:轮椅路线","待:寄存处"]}),
    reply({F1:"南门"},{answered:["1.1"]}),reply()]);
  await say(b,"明早从西门去，轮椅怎么走，东西在哪寄存？");
  const r=await b.decide("说错了，是南门。",{overlap:true});
  assert.equal(calls[1].input.工作记忆.条件.length,2);
  b.played(r.text,"interrupted","reply");
  assert.equal(b.work().decision,undefined);
  const snap=b.work();
  assert.deepEqual(snap.tasks.map(t=>t.status),["待答","待答"]);
  assert.equal(snap.changes[2].previous,1);
  snap.conditions[0].quote="干扰";
  await say(b,"接着说吧");
  assert.deepEqual(calls[2].input.工作记忆.条件,[["F1","入口","南门",2],["F2","时间","明早",1]]);
  assert.equal(calls.length,3);
  assert.match(calls[0].input.工作指导.工作目标,/优先说明无障碍路线/u);
  assert.equal(b.progress().positions,undefined);
});

test("临时稿、半句、失效草稿不写入条件，正式稿只提交一次",async()=>{
  const {brain:b,calls}=studio([reply({入口:"西门"}),
    {action:"fragment",delta:{入口:"西门"}},reply({入口:"东门"})]);
  const draft=await b.prepare("我从西门");
  assert.equal(b.work().revision,0);
  await say(b,"我从西门",{draft});
  assert.equal(b.work().revision,1);
  await say(b,"西门，啊，我");
  assert.equal(b.work().revision,1);
  await say(b,"东门",{draft});
  assert.equal(calls.length,3);
  assert.equal(b.work().revision,1,"已有同名字段不能绕过编号直接重建");
  const other=studio([]).brain;
  assert.deepEqual(other.work().conditions,[]);
});

test("核实只冻结冲突字段，不能把同包给出的新值、许可或结清当真",async()=>{
  const {brain:b,calls}=studio([reply({设备:"冰柜"},{items:["待:漏水"]}),
    {action:"verify",text:"您说的还是原先那台吗？",delta:{F1:null,地点:"冰箱"},marks:[["授权","冰箱"]],answered:["1.1"]},
    reply({F1:"冷柜"}),reply()],{job:"callback",goal:"核实报修对象，客户要求时才跟进"});
  await say(b,"家里冰柜还漏水");
  await say(b,"冰箱？");
  assert.equal(b.progress().positions,undefined);
  assert.equal(b.work().tasks[0].status,"待答");
  await say(b,"说的是冷柜");
  assert.deepEqual(calls[2].input.工作记忆,{待核:[["F1","设备",2]]});
  await say(b,"继续");
  assert.deepEqual(calls[3].input.工作记忆,{条件:[["F1","设备","冷柜",3]]});
});

test("暂缓不算撤销，阻止错结清，客户恢复后凭完播结清，别的诉求不受影响",async()=>{
  const {brain:b,calls}=studio([reply({},{items:["待:路线","待:寄存"]}),
    reply({"1.1":["缓","路线先放放"]}),reply({},{items:["答:路线"],answered:["1.1","1.2"]}),
    reply({"1.1":["续","再说路线"]},{answered:["1.1"]})]);
  await say(b,"怎么走，包放哪儿？");
  await say(b,"路线先放放");
  await say(b,"先说寄存");
  assert.deepEqual(calls[2].input.客户仍在等,[["1.2","寄存"]]);
  assert.deepEqual(calls[2].input.工作记忆.暂缓,[["1.1","路线",2]]);
  assert.deepEqual(b.work().tasks.map(t=>t.status),["暂缓","已答"]);
  const r=await b.decide("再说路线吧");
  assert.equal(b.work().tasks[0].status,"待答");
  b.played(r.text,"done","reply");
  assert.ok(b.work().tasks.every(t=>t.status==="已答"));
});

test("伪造摘录、非法类型和未来编号不产生副作用，不为记忆错误重拟",async()=>{
  const {brain:b,calls}=studio([reply({人数:["两人"],入口:"西门",授权:"同意",F1:"两人",
    "1.1":["缓","两人"],设备:null,日期:"今天"},
    {items:["待:路线"]}),reply({F1:"今天"})]);
  await say(b,"今天两人");
  await say(b,"我再想想");
  assert.deepEqual(b.work().conditions,[{id:"F1",key:"日期",turn:1,quote:"今天"}]);
  assert.equal(b.work().tasks[0].status,"待答");
  assert.equal(b.progress().positions,undefined);
  assert.equal(calls.length,2);
});

test("未启用的新字段不出现在默认模式，语义记忆不代替播放凭证",async()=>{
  const {brain:b,calls}=studio([reply({日期:"明天"}),reply()],{mode:"baseline"});
  await say(b,"明天");
  await say(b,"继续");
  assert.equal(b.work,undefined);
  assert.equal(calls[1].input.工作记忆,undefined);
  assert.doesNotMatch(calls[1].system,/delta/u);
  const mem=studio([reply({日期:"明天"},{items:["答:时间"]}),reply()]);
  const r=await mem.brain.decide("明天几点？");
  mem.brain.unplayed(r.text);
  assert.equal(mem.brain.work().tasks[0].status,"待答");
  assert.equal(mem.brain.work().decision,undefined);
  await say(mem.brain,"那就这样");
  assert.equal(mem.calls[1].input.工作记忆.条件[0][2],"明天");
});

test("预测作废后只记正式轮次，旧答复的条件不能串到后来的发言",async()=>{
  const {brain:b,calls}=studio([reply({入口:"南门"}),reply({入口:"北门"})]);
  const draft=await b.prepare("从南门进去");
  assert.equal(b.work().revision,0);
  b.missed();
  await say(b,"从北门进去",{draft});
  assert.equal(calls.length,2);
  assert.deepEqual(b.work().conditions,[{id:"F1",key:"入口",turn:1,quote:"北门"}]);
});

test("复听有实质分歧时，原草稿的条件、撤销和授权一起作废",async()=>{
  const scenarios=loadScenarios(null),role=scenarios.find(s=>s.id==="custom");
  const b=openStudio({scenarios,missionMode:"memory",async generate(stage,_,input) {
    if (stage==="hearing") return {action:"verify",quote:"明天",text:"您希望怎么处理这件事？"};
    if (!input.客户仍在等) return reply({日期:"今天"},{items:["待:寄存"]});
    return {action:"end",delta:{F1:"明天"},withdrawn:["1.1"],marks:[["授权","明天请老师联系我"]]};
  }},{...role,scenarioId:role.id,behavior:defaults});
  await say(b,"今天能寄存吗？");
  const result=await b.decide("明天请老师联系我",{hearing:Promise.resolve({available:true,
    differences:[{正式片段:"明天请老师联系我",复听片段:"明天别请老师联系我"}]})});
  assert.equal(result.hearing,"verify");
  assert.equal(b.work().conditions[0].quote,"今天");
  assert.equal(b.work().tasks[0].status,"待答");
  assert.equal(b.progress().positions,undefined);
});


test("记忆字段永远不能新增授权、执行动作或代替正式完播",async()=>{
  const {brain:b}=studio([reply({授权:"同意",answered:["1.1"]},{items:["待:进度"]}),
    reply([["授权","同意"]])]);
  await say(b,"我只是说同意听听");
  const revision=b.work().revision;
  await say(b,"同意听听");
  assert.equal(b.work().revision,revision);
  assert.equal(b.work().tasks[0].status,"待答");
  assert.equal(b.progress().positions,undefined);
});

test("一个条件听岔时只保留依赖它的工作，完播后结清另一项，确认后可恢复",async()=>{
  const {brain:b,calls}=studio([
    reply({入口:"东门"},{items:["待:无障碍路线","待:材料"]}),
    reply({F1:null},{blocked:[["1.1","F1"],["1.2","F8"],["3.1","F1"]],answered:["1.1","1.2"],
      items:["答:无障碍路线"],text:"请带好有效证件。您是说入口有变化吗？"}),
    reply({F1:"西门"},{answered:["1.1"]})]);
  await say(b,"东门无障碍路线怎么走，带什么材料？");
  await say(b,"其实那个门有点不对，先告诉我材料吧");
  assert.deepEqual(b.work().blocked,[["1.1","F1"]]);
  assert.deepEqual(b.work().tasks.map(t=>t.status),["待答","已答"]);
  await say(b,"是西门");
  assert.deepEqual(calls[2].input.条件依赖.待核影响,[["1.1","F1"]]);
  assert.deepEqual(b.work().blocked,[]);
  assert.ok(b.work().tasks.every(t=>t.status==="已答"));
  assert.equal(calls.length,3);
});

test("质疑我方事实不覆盖客户条件，客户自己改口才更新",async()=>{
  const {brain:b}=studio([reply({日期:"明天"}),reply({F1:"今天"},{marks:[["纠正事实","你说今天闭馆"]]}),
    reply({F1:"后天"},{marks:[["纠正需求","明天改后天"]]})]);
  await say(b,"我明天到");
  await say(b,"你说今天闭馆？那不对。");
  assert.equal(b.work().conditions[0].quote,"明天");
  await say(b,"我改后天到");
  assert.equal(b.work().conditions[0].quote,"后天");
});

test("核实错栏仅回读客户唯一原话，不播模型夹带的建议，也不能记授权",async()=>{
  const {brain:b,calls}=studio([{action:"verify",ask:"您是说“西门”，要替您改吗？",text:"",
    marks:[["授权","西门"]],delta:{位置:"西门"}}]);
  const r=await say(b,"我说西门");
  assert.equal(r.text,"您刚才说的是“西门”吗？");
  assert.equal(calls.length,1);
  assert.deepEqual(b.work().conditions,[]);
  assert.equal(b.progress().positions,undefined);
});

test("错栏含多个问题、伪造引文或歧义时不凭空恢复",async()=>{
  for (const ask of ["是“东门”吗？","是“西门”吗？能安排吗？","可以帮您联系吗？"]) {
    const {brain:b,calls}=studio([{action:"verify",ask,text:""},reply()]);
    const r=await say(b,"我是说西门");
    assert.equal(calls.length,2);
    assert.equal(r.text,"我听明白了。");
  }
});

test("我方回答被打断，仍保留客户纠正的是谁，不能假装播完",async()=>{
  const {brain:b,calls}=studio([reply({}, {marks:[["纠正事实","服务时段"]]}),reply(),reply()]);
  const r=await b.decide("你说的时段不对。");
  b.played(r.text,"interrupted","reply");
  await say(b,"可以再查一下吗");
  assert.equal(calls[1].input.最近纠正.对象,"我方说法");
  assert.equal(calls[1].input.本轮动作.允许用答允答拒,false);
  await say(b,"还有别的事");
  assert.equal(calls[2].input.最近纠正,undefined);
});

test("单一请求只给自己的待办提供原话索引，暂缓及结清后均不用于引导",async()=>{
  const {brain:b,calls}=studio([reply({},{items:["待:寄存"],purpose:"帮我寄存"}),
    reply({"1.1":["缓","寄存等会儿"]}),reply({"1.1":["续","继续寄存"]},{answered:["1.1"]}),reply()]);
  await say(b,"能帮我寄存背包吗");
  await say(b,"寄存等会儿");
  assert.deepEqual(calls[1].input.待办目的原话,[["1.1",1,"帮我寄存"]]);
  await say(b,"继续寄存");
  assert.equal(calls[2].input.待办目的原话,undefined);
  await say(b,"谢谢");
  assert.equal(calls[3].input.待办目的原话,undefined);
  assert.equal(b.progress().positions,undefined);
});
test("只纠正我方说法时不能拿旧需求重新发起操作，重拟也不能虚构授权",async()=>{
  const {brain:b,calls}=studio([reply({}, {items:["待:寄存"],purpose:"请人办理"}),
    reply({}, {action:"offer",basis:"想寄存",text:"可以请工作人员联系您吗？",ask:"可以请工作人员联系您吗？",marks:[["纠正事实","不是东门"]]}),
    reply({}, {text:"明白，是我把入口说错了。",marks:[["纠正事实","不是东门"]]})]);
  await say(b,"我想寄存行李");
  assert.deepEqual(b.work().purposes,[]);
  const r=await say(b,"你说错了，不是东门");
  assert.equal(calls.length,3);
  assert.match(r.text,/入口说错/u);
  assert.equal(b.work().tasks[0].status,"待答");
});
test("原条件被替换但没报纠正，不能仅靠旧诉求重新发起操作",async()=>{
  const {brain:b,calls}=studio([reply({地点:"东门"},{items:["待:寄存"]}),
    reply({F1:"西门"},{action:"offer",basis:"寄存",text:"能请服务台联系您吗？",ask:"能请服务台联系您吗？"}),
    reply({F1:"西门"},{text:"好的，您说的是西门。"})]);
  await say(b,"我到东门寄存");
  const r=await say(b,"我改到西门");
  assert.equal(calls.length,3);
  assert.equal(r.text,"好的，您说的是西门。");
  assert.equal(b.work().conditions[0].quote,"西门");
  assert.equal(b.work().tasks[0].status,"待答");
  assert.equal(b.progress().positions,undefined);
});
test("独立请求的依据不重复写成可被后续字段修改覆盖的条件",async()=>{
  const {brain:b,calls}=studio([
    reply({诉求:"我需要寄存"},{action:"offer",text:"请服务台联系您确认寄存安排，可以吗？",
      ask:"请服务台联系您确认寄存安排，可以吗？",basis:"我需要寄存",items:["待:寄存"]}),
    reply({F1:"南侧入口"})]);
  await say(b,"我需要寄存");
  await say(b,"是南侧入口");
  assert.deepEqual(calls[1].input.待办目的原话,[["1.1",1,"我需要寄存"]]);
  assert.deepEqual(b.work().conditions,[]);
  assert.equal(b.work().tasks[0].words,"我需要寄存");
});
test("更正本身即使被摘作本轮依据也不能发起操作，独立新请求仍可征询",async()=>{
  const ask="请服务台联系您确认寄存安排，可以吗？";
  const {brain:b,calls}=studio([reply({入口:"东侧"}),
    reply({F1:"南侧"},{action:"offer",basis:"南侧",text:ask,ask}),
    reply({F1:"南侧"},{text:"明白，改成南侧。"}),
    reply({F1:"西侧"},{action:"offer",basis:"需要寄存",text:ask,ask,items:["待:寄存"],marks:[["纠正需求","南侧改西侧"]]})]);
  await say(b,"我到东侧");
  assert.equal((await say(b,"改为南侧")).text,"明白，改成南侧。");
  assert.equal((await say(b,"改到西侧，还需要寄存")).text,ask);
  assert.equal(calls.length,4);
  assert.equal(b.work().conditions[0].quote,"西侧");
});

test("条件文字包含旧词也可能是否定，不能仅据此放行，只有同一目标的复核确认能继续",async()=>{
  const ask="请前台和您确认座位，方便吗？";
  const candidate=(newValue,more)=>reply({F1:newValue},{action:"offer",basis:"我想订座",text:ask,ask,...more});
  for (const confirm of [true,false]) {
    const text=confirm?"靠窗双人座":"不要靠窗";
    const {brain:b,calls}=studio([reply({位置:"靠窗"},{items:["待:订座"],purpose:"我想订座",text:"您想选哪一类靠窗座位？"}),
      candidate(text),confirm?candidate(text,{refines:"F1"}):reply({F1:text},{text:"明白，换个位置。",marks:[["纠正需求","不要靠窗"]]})]);
    await say(b,"我想订座，靠窗");
    const r=await say(b,text);
    assert.equal(calls.length,3);
    assert.match(calls[2].input.重拟要求,/补全/u);
    assert.equal(r.text,confirm?ask:"明白，换个位置。");
    assert.equal(b.work().tasks[0].status,"待答");
    assert.ok(!b.progress().positions?.some(a=>a.type==="授权"));
  }
});

test("仅复核阶段接受错层的补全标记，保留原有待办且补充字段不变成授权",async()=>{
  const ask="请馆员联系您确认借阅，方便吗？";
  const extra={action:"offer",text:ask,ask,basis:"我想借阅"};
  const {brain:b,calls}=studio([reply({资料:"图册"},{items:["待:借阅"],purpose:"我想借阅",text:"具体想借哪种图册？"}),
    reply({F1:"地图册"},extra),reply({F1:"地图册",refines:"F1"},extra)]);
  await say(b,"我想借阅图册");
  const r=await say(b,"地图册");
  assert.equal(calls.length,3);
  assert.equal(r.text,ask);
  assert.equal(b.work().conditions.length,1);
  assert.equal(b.work().conditions[0].quote,"地图册");
  assert.equal(b.work().tasks[0].status,"待答");
  assert.equal(b.progress().positions,undefined);
});
