"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {openStudio}=require("../src/agent/decision");
const {defaults,loadScenarios}=require("../src/studio/settings");

const question="可以请前台下午发邮件核实借书时间，您愿意吗？";
const offered={action:"offer",text:question,ask:"可以请前台下午发邮件核实借书时间吗？"};
const clarify={action:"confirm",text:"邮件是发到原来的邮箱吗？"};
function setup(...plans) {
  const scenarios=loadScenarios(null),inputs=[];
  const brain=openStudio({scenarios,async generate(_,__,input) {
    inputs.push(structuredClone(input));
    assert.ok(plans.length,"不得因征询摘要待核重复请求");
    return {pending:"核实借书时间",progress:"咨询借书",...plans.shift()};
  }},{...scenarios.find(s=>s.id==="custom"),scenarioId:"custom",behavior:defaults,
    brief:{opening:"您好，我是图书馆助理。",goal:"帮助读者核实借阅信息",style:"简洁"}});
  brain.played(brain.opening,"done","opening");
  return {brain,inputs};
}

test("实际征询和摘要不一致时保留已问的事实，简短答复只绑定原文；下一问不沿用",async()=>{
  for (const [words,kind] of [["可以。","答允"],["不用了。","答拒"]]) {
    const {brain,inputs}=setup(offered,{...clarify,marks:[[kind]]},clarify);
    const a=await brain.decide("借阅开放时间呢？");
    brain.played(a.text,"done","reply");
    const b=await brain.decide(words);
    assert.equal(inputs[1].本轮动作.上次征询待核,true);
    assert.equal(inputs[1].本轮动作.可绑定短答的单问,question);
    assert.equal(inputs[1].已播征询,undefined);
    assert.deepEqual(brain.progress().positions,[{turn:2,type:kind,subject:question,question,source:words}]);
    brain.played(b.text,"done","reply");
    await brain.decide("我还要查一下。");
    assert.ok(!inputs[2].本轮动作.上次征询待核);
  }
});

test("原文、范围、完播都匹配时才把单问作为许可依据",async()=>{
  const {brain,inputs}=setup({...offered,text:"好的。"+question,ask:question},{...clarify,marks:[["答允"]]});
  const a=await brain.decide("想了解借阅时间。");
  brain.played(a.text,"done","reply");
  await brain.decide("可以。");
  assert.equal(inputs[1].已播征询,question);
  assert.ok(!inputs[1].本轮动作.上次征询待核);
  assert.equal(brain.progress().positions[0].type,"授权");
  assert.equal(brain.progress().positions[0].question,a.text);
});

test("摘要只抄前面的陈述、截去条件或只剩语气时，不能凭一声肯定得到许可",async()=>{
  for (const [text,ask] of [
    ["您说不要发邮件。现在方便聊吗？","发邮件"],
    ["仅明天下午，可以请前台发邮件吗？","可以请前台发邮件吗？"],
    ["您不愿意让前台联系，对吗？","让前台联系"],
    [question,"您愿意吗？"],
    [question,"可以请前台下午发邮件核实借书时间，顺便续借吗？"]
  ]) {
    const {brain,inputs}=setup({action:"reply",text,ask},{...clarify,marks:[["答允"]]});
    const a=await brain.decide("先说明白。");
    brain.played(a.text,"done","reply");
    await brain.decide("对。");
    assert.equal(inputs[1].已播征询,undefined);
    assert.equal(inputs[1].本轮动作.上次征询待核,true);
    assert.equal(inputs[1].本轮动作.可绑定短答的单问,text);
    assert.equal(brain.progress().positions[0].type,"答允");
  }
});

test("未播完、未开播、换句、附带多问、插话、提醒和缺失终稿均解除待核关联",async()=>{
  for (const scene of ["中断","未播","换句","多问","重叠","提醒","漏听"]) {
    const {brain,inputs}=setup(scene==="多问"?{...offered,text:"在听吗？"+question}:offered,clarify);
    const a=await brain.decide("有借书证。");
    if (scene==="未播") brain.unplayed(a.text);
    else brain.played(scene==="换句"?"请问有读者证吗？":a.text,scene==="中断"?"cut":"done","reply");
    if (scene==="提醒") brain.played("还在听吗？","done","reminder");
    if (scene==="漏听") brain.missed();
    await brain.decide("等一下。",{overlap:scene==="重叠"});
    assert.ok(!inputs[1].本轮动作.上次征询待核,scene);
    assert.equal(inputs[1].已播征询,undefined,scene);
  }
});

test("本轮还在征询，即使模型漏写摘要也不能把客户想要结果登记为已获授权",async()=>{
  const {brain}=setup({...offered,ask:"",marks:[["授权","想知道借阅时间"]]});
  await brain.decide("想知道借阅时间。");
  assert.equal(brain.progress().positions[0].type,"请求");
});

test("澄清、补充条件或普通提问不借用待核标记",async()=>{
  for (const plan of [{...offered,action:"clarify"},{...offered,action:"confirm"},
    {action:"reply",text:"您常用哪种联系方式？",ask:"  "}]){
    const {brain,inputs}=setup(plan,clarify);
    const a=await brain.decide("查一下借阅信息。");
    brain.played(a.text,"done","reply");
    await brain.decide("我看看。");
    assert.equal(inputs[1].已播征询,undefined);
    assert.ok(!inputs[1].本轮动作.上次征询待核);
  }
});

test("完播征询用于防止反复追问，插问后的短答不能授权更早的操作",async()=>{
  for (const receipt of ["done","interrupted"]) {
    const {brain,inputs}=setup({...offered,ask:question},clarify,{...clarify,marks:[["答允"]]});
    const a=await brain.decide("想了解借书时间。");
    brain.played(a.text,receipt,"reply");
    const b=await brain.decide("邮箱是否需要核对？");
    brain.played(b.text,"done","reply");
    await brain.decide("对。");
    const context=inputs[2];
    assert.equal(context.本轮动作.仅防重的历史征询,receipt==="done"?question:undefined);
    assert.equal(context.本轮动作.可绑定短答的单问,clarify.text);
    assert.equal(context.已播征询,undefined);
    assert.equal(brain.progress().positions.at(-1).type,"答允");
  }
});
