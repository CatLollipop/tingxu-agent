"use strict";

const assert=require("node:assert/strict");
const test=require("node:test");
const {once}=require("node:events");
const {LabError}=require("../src/services/config");
const {explainReply}=require("../src/studio/reply-explanation");
const {serverFor}=require("../tools/voice-lab/server");

const input={
  reply:"电话里暂时发不了外观图。",
  candidates:[{label:"重新拟答",text:"电话里暂时发不了外观图。"}],
  sources:[
    {id:"reply-1",label:"本轮应答要求",text:"先回答客户眼前的问题。暂时不能发送时说明当前限制。"},
    {id:8,label:"本轮工作边界",text:"未经授权不主动使用微信发送资料。"}
  ]
};
const match={id:"reply-1",quote:"暂时不能发送时说明当前限制",reason:"最终回复说明了电话无法发图。"};

test("回复排查只保留本轮可逐字核对的引用，去重且不采信模型的因果总结",async t=>{
  const generate=t.mock.fn(async()=>({matches:[
    {...match,id:8},{...match,quote:"未发给模型的提示词"},{...match,id:"其他通话"},match,
    {...match,reason:"重复引用"},{id:8,quote:"不主动使用微信发送资料",reason:"回复没有作出发送承诺。"}
  ],summary:"第一条提示词必然造成该句"}));
  const signal=new AbortController().signal;
  const found=await explainReply({generate},input,signal);
  assert.equal(found.matches.length,2);
  assert.deepEqual(found.matches[0],match);
  assert.equal(found.matches[1].id,8);
  assert.match(found.summary,/可能有关/u);
  assert.doesNotMatch(found.summary,/必然/u);
  const [stage,context,sent,passed,grammar,system,options]=generate.mock.calls[0].arguments;
  assert.deepEqual([stage,context,sent,passed,grammar,options],["advisor","",input,signal,null,{operatorCoaching:true}]);
  assert.match(system,/不能断言/u);
});

test("空证据、重复编号、超限资料或取消不提交模型",async t=>{
  const generate=t.mock.fn(async()=>({matches:[]}));
  assert.deepEqual(await explainReply({generate},{...input,sources:[]}),
    {matches:[],summary:"本轮没有可供分析的实际模型提示词记录。"});
  for (const change of [
    {sources:[input.sources[0],input.sources[0]]},{reply:"文字".repeat(200)},
    {candidates:[{label:"原稿",text:"资料\u0000"}]},
    {sources:Array.from({length:4},(_,id)=>({id,label:"提示词",text:"文".repeat(4000)}))}
  ]) await assert.rejects(explainReply({generate},{...input,...change}),LabError);
  await assert.rejects(explainReply({generate},input,AbortSignal.abort()),{name:"AbortError"});
  assert.equal(generate.mock.callCount(),0);
});

test("本机排查入口校验请求来源并返回筛过的参考线索",async t=>{
  const generate=t.mock.fn(async()=>({matches:[match]}));
  const server=serverFor({generate},{studio:true});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const origin="http://127.0.0.1:"+server.address().port;
  const post=from=>fetch(origin+"/reply-explanation",{method:"POST",headers:{
    origin:from,"Content-Type":"application/json"
  },body:JSON.stringify(input)});
  const denied=await post("http://localhost");
  assert.equal(denied.status,405);
  await denied.body.cancel();
  const accepted=await post(origin);
  assert.equal(accepted.status,200);
  assert.deepEqual((await accepted.json()).matches,[match]);
  assert.equal(generate.mock.callCount(),1);
});

test("操作者取消回复排查会中止该次模型请求",{timeout:1500},async t=>{
  let markStarted,markStopped;
  const started=new Promise(resolve=>{markStarted=resolve;});
  const stopped=new Promise(resolve=>{markStopped=resolve;});
  const generate=(_stage,_system,_input,signal)=>new Promise((_,reject)=>{
    signal.addEventListener("abort",()=>{
      markStopped();
      reject(signal.reason);
    },{once:true});
    markStarted();
  });
  const server=serverFor({generate},{studio:true});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const origin="http://127.0.0.1:"+server.address().port;
  const abort=new AbortController();
  const response=fetch(origin+"/reply-explanation",{method:"POST",headers:{
    origin,"Content-Type":"application/json"
  },body:JSON.stringify(input),signal:abort.signal});
  await started;
  abort.abort();
  await assert.rejects(response,{name:"AbortError"});
  await stopped;
});
