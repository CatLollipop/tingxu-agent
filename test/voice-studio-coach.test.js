"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {coach}=require("../src/studio/coach");
const {LabError}=require("../src/services/config");

const brief=Object.freeze({opening:"您好，我是云港汽车的 AI 顾问听序。最近考虑换车吗？",
  goal:"了解购车计划。",style:"自然沟通。",boundary:"不虚构报价。",examples:""});
const request={brief,instruction:"如果客户听不明白，不要重复原话，试着换个角度解释。"};
const suggestion={field:"style",value:"自然沟通。客户没听懂时换个角度解释。",reason:"避免重复无效解释。"};

test("教学只带当前草稿和本次指导请求一次，不直接写入原稿",async()=>{
  const {signal}=new AbortController();
  const generate=test.mock.fn(async()=>suggestion);
  const result=await coach({generate},request,signal);
  assert.deepEqual(result,suggestion);
  assert.equal(generate.mock.callCount(),1);
  const [stage,context,payload,abort,grammar,instructions]=generate.mock.calls[0].arguments;
  assert.deepEqual([stage,context,payload,grammar],["advisor","",request,null]);
  assert.equal(abort,signal);
  assert.match(instructions,/只输出 JSON/);
  assert.equal(brief.style,"自然沟通。");
});

test("指导越界或没有新改动时只展示说明",async()=>{
  const refusal={reason:"这里可以教我怎样接话，不能修改音色。"};
  const result=await coach({generate:async()=>refusal},{brief,instruction:"换个音色。"});
  assert.deepEqual(result,refusal);
  const same=await coach({generate:async()=>({...suggestion,value:brief.style})},request);
  assert.deepEqual(Object.keys(same),["reason"]);
});

test("缺少必填内容、指导过长及请求已取消都不触发计费",async()=>{
  const generate=test.mock.fn();
  for (const change of [{brief:null},{brief:{...brief,goal:""}},{instruction:" "},{instruction:42},
    {instruction:"改".repeat(361)}]) {
    await assert.rejects(coach({generate},{...request,...change}),LabError);
  }
  await assert.rejects(coach({generate},request,AbortSignal.abort()),{name:"AbortError"});
  assert.equal(generate.mock.callCount(),0);
});

test("不接受越权字段、多项修改、超长结果或无法完整展示的建议",async()=>{
  for (const response of [null,[],{...suggestion,field:"tts"},{...suggestion,field:"__proto__"},
    {...suggestion,changes:[]},{...suggestion,field:"opening",value:"文".repeat(141)},
    {...suggestion,value:" "},{...suggestion,reason:22},{...suggestion,reason:""}]) {
    const generate=test.mock.fn(async()=>response);
    await assert.rejects(coach({generate},request),LabError);
    assert.equal(generate.mock.callCount(),1);
  }
});

test("不显示已取消请求的迟到建议，供应商失败不重试",async()=>{
  const controller=new AbortController();
  await assert.rejects(coach({generate:async()=>{
    controller.abort();
    return suggestion;
  }},request,controller.signal),{name:"AbortError"});
  const generate=test.mock.fn(async()=>{throw new LabError("模型不可用。");});
  await assert.rejects(coach({generate},request),/模型不可用/);
  assert.equal(generate.mock.callCount(),1);
});
