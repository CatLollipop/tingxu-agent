"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {LabError}=require("../src/services/config");
const {deriveReplyRule}=require("../src/studio/reply-revision");

const sample={customer:"最近在看一款适合上下班通勤的混动轿车。",previousAssistant:"您最近在看哪款车呢？",
  original:"我可以先为您介绍几款车，您比较想听哪个型号呢？",
  reply:"眼光挺好呀。我们这边也有同类车，我可以先说最适合您需求的一个特点。"};
const expected={scene:"客户主动提到在看哪种车",rule:"先承接客户明确给出的用途和车型，再介绍同类自有车型的一个有资料依据的特点。"};

test("话术修订只提炼场景和应答要求，模型收到手写示范，输出不改写示范",async t=>{
  const generate=t.mock.fn(async()=>expected);
  const signal=new AbortController().signal;
  assert.deepEqual(await deriveReplyRule({generate},sample,signal),expected);
  assert.equal(generate.mock.callCount(),1);
  const [stage,system,input,passed,grammar,prompt,options]=generate.mock.calls[0].arguments;
  assert.equal(stage,"correction");
  assert.equal(system,"");
  assert.deepEqual(input,sample);
  assert.equal(passed,signal);
  assert.equal(grammar,null);
  assert.deepEqual(options,{replyRevision:true});
  assert.match(prompt,/不要代替运营改写任何话术/u);
});

test("修订资料和模型结果有长度及文本边界，失败不会返回一段伪造规则",async t=>{
  const generate=t.mock.fn(async()=>expected);
  for (const invalid of [{original:""},{reply:"　"},{reply:sample.original.replace("？","。")},
    {reply:"长".repeat(241)},{customer:"真\u0000实"},{previousAssistant:[]}]) {
    await assert.rejects(deriveReplyRule({generate},{...sample,...invalid}),LabError);
  }
  assert.equal(generate.mock.callCount(),0);
  for (const result of [{scene:expected.scene},{...expected,reply:"模型重写的话术"},
    {...expected,scene:"很".repeat(33)},{...expected,scene:"### 新一栏"},{...expected,rule:sample.reply},
    {...expected,rule:"说完这句："+sample.customer+"再停。"},{...expected,rule:"甲\n乙"}]) {
    await assert.rejects(deriveReplyRule({generate:async()=>result},sample),LabError);
  }
  const {original,reply}=sample;
  assert.deepEqual(await deriveReplyRule({generate},{original,reply}),expected);
  assert.deepEqual(generate.mock.calls[0].arguments[2],{customer:undefined,previousAssistant:undefined,original,reply});
});

test("证据不足显示需核实的内容，取消不会继续提炼",async t=>{
  const reason="两句话只改了客户个人报价，先核对业务资料和对应版本。";
  const generate=t.mock.fn(async()=>({reason}));
  await assert.rejects(deriveReplyRule({generate},sample),{name:"Error",message:reason});
  await assert.rejects(deriveReplyRule({generate},sample,AbortSignal.abort()),{name:"AbortError"});
  assert.equal(generate.mock.callCount(),1);
});
