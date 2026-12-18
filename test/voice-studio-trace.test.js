"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {setImmediate:flush}=require("node:timers/promises");
const {providers}=require("../src/services/providers");
const {session}=require("../src/session/session");

const key="private-local-model-key";
function services() {
  return providers({
    deepseek:{model:"deepseek-flash",provider:"deepseek",url:"https://model.invalid/v1",key},
    minimax:{model:"mock"}
  },{record(){},estimatedYuan:()=>0});
}
const complete={choices:[{finish_reason:"stop",message:{content:'{"reply":"收到"}'}}],usage:{total_tokens:352}};
const ask=(s,input,signal)=>s.generate("advisor","",input,signal,null,"对话范围\n先了解需求");

test("观察页按原顺序收到线上请求结构，按调用编号关联响应；接通间不共享上下文",async t=>{
  const a=[],b=[],sent=[],pending=[];
  t.mock.method(global,"fetch",(url,req)=>{
    sent.push({url,req});
    return new Promise(resolve=>pending.push(()=>resolve(Response.json(complete))));
  });
  const base=services(),p=base.withTrace(e=>a.push(e)),q=base.withTrace(e=>b.push(e));
  const first=p.withPreview(true,()=>ask(p,{客户本句:"临时发言",通话:[["听序","您好"]]}));
  const second=p.withPreview(false,()=>ask(p,{客户本句:"终稿",重拟要求:"核实内容"}));
  const third=ask(q,{客户本句:"另一通"});
  const silent=ask(base,{客户本句:"普通模式"});
  assert.deepEqual(a.map(e=>[e.id,e.preview,e.retry]),[[1,true,false],[2,false,true]]);
  assert.deepEqual(b.map(e=>[e.id,e.preview,e.retry]),[[1,false,false]]);
  assert.equal(a[0].type,"llmTrace");
  assert.equal(a[0].stage,"advisor");
  assert.equal(a[0].at>0,true);
  assert.equal(a[0].method,sent[0].req.method);
  assert.equal(a[0].url,sent[0].url);
  assert.deepEqual(a[0].body,JSON.parse(sent[0].req.body));
  assert.deepEqual(a[0].body.messages.map(m=>m.role),["system","user"]);
  assert.equal(sent[0].req.headers.Authorization,"Bearer "+key);
  for (const n of [1,2,3,0]) pending[n]();
  for (const result of await Promise.all([first,second,third,silent])) assert.deepEqual(result,{reply:"收到"});
  assert.deepEqual(a.map(e=>[e.id,e.phase]),[[1,"start"],[2,"start"],[2,"done"],[1,"done"]]);
  assert.deepEqual(b.map(e=>[e.id,e.phase]),[[1,"start"],[1,"done"]]);
  assert.equal(a[2].httpStatus,200);
  assert.ok(a[2].ms>=0);
  assert.deepEqual(a[2].response,complete);
  assert.doesNotMatch(JSON.stringify(a),/另一通|普通模式|Authorization|private-local-model-key/u);
  assert.doesNotMatch(JSON.stringify(b),/临时发言|终稿|普通模式/u);
});

test("取消、非成功状态和异常都能结束记录，异常详情与鉴权凭据不下发",async t=>{
  const log=[],s=services().withTrace(e=>log.push(e));
  const controller=new AbortController();
  const mocked=t.mock.method(global,"fetch",(_,req)=>new Promise((_,reject)=>{
    req.signal.addEventListener("abort",()=>reject(req.signal.reason),{once:true});
  }));
  const pending=ask(s,{客户本句:"改口"},controller.signal);
  controller.abort();
  await assert.rejects(pending,{name:"AbortError"});
  mocked.mock.mockImplementation(async()=>new Response("server-private",{status:429}));
  await assert.rejects(ask(s,{}),/429/);
  mocked.mock.mockImplementation(async()=>{throw new Error("network-private");});
  await assert.rejects(ask(s,{}),/network-private/);
  mocked.mock.mockImplementation(async()=>Response.json({choices:[{finish_reason:"stop",message:{content:"Bearer secret-token"}}],api_key:key}));
  await assert.rejects(ask(s,{}),/没有返回完整决策/);
  assert.deepEqual(log.filter(e=>e.phase!=="start").map(e=>[e.id,e.phase,e.httpStatus]),[
    [1,"cancelled",undefined],[2,"error",429],[3,"error",undefined],[4,"error",200]
  ]);
  assert.doesNotMatch(JSON.stringify(log),/network-private|server-private|secret-token|private-local-model-key/);
});

test("仅记录真实发送的调用，调用观察失败不影响已有模型行为",async t=>{
  const log=[],s=services().withTrace(e=>log.push(e));
  const mock=t.mock.method(global,"fetch",async()=>Response.json(complete));
  await assert.rejects(ask(s,{客户本句:"字".repeat(12000)}),/上下文超出/);
  assert.equal(mock.mock.callCount(),0);
  assert.deepEqual(log,[]);
  const warn=t.mock.method(console,"warn",()=>{});
  const broken=services().withTrace(()=>{throw Error("已断开");});
  assert.deepEqual(await ask(broken,{}),{reply:"收到"});
  assert.equal(mock.mock.callCount(),1);
  assert.ok(warn.mock.callCount()>0);
});

test("整通轨迹包含复用的预判和实际重拟，开场及复用不增加模型请求",async t=>{
  const log=[],events=[],s=services().withTrace(e=>log.push(e));
  const lines=["您还在意哪些地方呢？","我帮您预约。","您对车内的空间有要求吗？"];
  const mock=t.mock.method(global,"fetch",async()=>{
    const content=JSON.stringify({events:"回答",next:"答疑",reply:lines.shift(),product:0});
    return Response.json({choices:[{finish_reason:"stop",message:{content}}]});
  });
  let partial,final;
  s.listen=cb=>{
    partial=cb;
    return {result:new Promise(resolve=>{final=resolve;}),stop(){},cancel(){}};
  };
  s.speak=async(_text,_signal,chunk)=>chunk(Buffer.from([1,0]));
  const call=session("lead",s,e=>events.push(e));
  t.after(call.close);
  const last=type=>events.findLast(e=>e.type===type);
  const ack=()=>{
    for (const type of ["play","done"]) call.receive({type,id:last("audio").id});
  };
  call.receive({type:"dial",brief:{opening:"您好，平时怎么用车？",goal:"优先了解用途"}});
  await flush();
  ack();
  assert.equal(log.length,0);
  call.receive({type:"start",inputId:1});
  partial("平时主要带孩子出行",true);
  await flush();
  call.receive({type:"stop",inputId:1});
  final("平时主要带孩子出行。");
  await flush();
  assert.equal(last("synth").prepared,true);
  ack();
  call.receive({type:"text",text:"我自己偶尔也开。"});
  await flush();
  const starts=log.filter(e=>e.phase==="start");
  assert.equal(mock.mock.callCount(),3);
  assert.deepEqual(starts.map(e=>[e.id,e.preview,e.retry]),[[1,true,false],[2,false,false],[3,false,true]]);
  const retry=JSON.parse(starts[2].body.messages[1].content);
  assert.equal(retry.工作指导.工作目标,"优先了解用途");
  assert.equal(retry.通话[0][1],"您好，平时怎么用车？");
  assert.ok(retry.重拟要求);
  assert.equal(last("audio").text,"您对车内的空间有要求吗？");
});
