"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {setTimeout:tick}=require("node:timers/promises");
const {createAnticipation}=require("../src/agent/anticipate");

function sample(generate=async text=>({text}),options={}) {
  const calls=[],errors=[];
  const turn=createAnticipation({stableMs:0,onError:err=>errors.push(err),...options,
    generate(text,signal) {
      calls.push({text,signal});
      return generate(text,signal);
    }});
  return {...turn,calls,errors};
}

test("短语、未稳定就定稿、段未结束即取消均不试算",async()=>{
  const short=sample(),early=sample(),stopped=sample();
  short.observe("啊，好。");
  early.observe("我想看看附近门店");
  assert.equal(early.finish("我想看看附近门店。"),null);
  stopped.observe("您说的这个怎么用");
  stopped.cancel();
  await tick(5);
  for (const turn of [short,early,stopped]) {
    assert.equal(turn.calls.length,0);
    turn.cancel();
  }
});

test("稳定稿只准备一次，接受排版与礼貌语差异，终稿只能提取一次",async()=>{
  const turn=sample();
  turn.observe("请问一下这个服务");
  const text="请问一下这个服务要等 ２ 天吗？";
  turn.observe(text);
  await tick(5);
  for (let i=0;i<20;i++) turn.observe(text);
  assert.equal(turn.calls.length,1);
  const hit=turn.finish("请问这个服务要等2天吗?");
  assert.ok(hit instanceof Promise);
  assert.deepEqual(await hit,{text});
  assert.equal(turn.finish(text),null);
  assert.deepEqual(turn.errors,[]);
});

test("否定、条件、改口、数字、分句和语气变化即失效，不能套用已算好的结论",async()=>{
  const pairs=[
    ["我周六可以过去","我周六不可以过去"],
    ["我想定周日早上","我想定周日早上，如果下雨就算了"],
    ["我想定周日早上","我想定周日早上，不对，下午"],
    ["我只考虑五座的","我只考虑七座的"],
    ["请帮我确认价格是2.4万","请帮我确认价格是24万"],
    ["我想知道是1 2号吗","我想知道是12号吗"],
    ["我不要，换别的","我不，要换别的"],
    ["您就推荐这一款。","您就推荐这一款？"]
  ];
  await Promise.all(pairs.map(async([partial,final])=>{
    const turn=sample();
    turn.observe(partial);
    await tick(5);
    assert.equal(turn.calls.length,1);
    assert.equal(turn.finish(final),null);
    assert.equal(turn.calls[0].signal.aborted,true);
  }));
});

test("中间改口就撤回，哪怕最后又改回原文也不重试，不消费迟到结果",async()=>{
  let fail;
  const turn=sample(()=>new Promise((_,reject)=>{fail=reject;}));
  const original="我明天可以过去";
  turn.observe(original);
  await tick(5);
  turn.observe("我明天可以过去不了");
  turn.observe(original);
  assert.equal(turn.calls[0].signal.aborted,true);
  fail(new Error("已终止"));
  await tick(5);
  assert.equal(turn.finish(original),null);
  assert.equal(turn.calls.length,1);
  assert.deepEqual(turn.errors,[]);
});

test("终稿命中在途请求，随后挂断时不等待供应商，晚回不能恢复",async()=>{
  let done;
  const turn=sample(()=>new Promise(resolve=>{done=resolve;}));
  turn.observe("附近有哪些地方可以体验");
  await tick(5);
  const result=turn.finish("附近有哪些地方可以体验。");
  assert.ok(result instanceof Promise);
  turn.cancel();
  done("已过期");
  assert.equal(await result,null);
  assert.equal(turn.calls[0].signal.aborted,true);
  assert.deepEqual(turn.errors,[]);
});

test("提前请求抛错或超时均通知调用方，并允许重新走正式生成",async()=>{
  const text="我平时都在郊区开";
  const rejected=sample(()=>{throw new Error("临时故障");});
  rejected.observe(text);
  await tick(5);
  assert.equal(rejected.finish(text),null);
  assert.equal(rejected.errors.length,1);
  assert.match(rejected.errors[0].message,/临时故障/);
  const stalled=sample(()=>new Promise(()=>{}),{timeoutMs:15});
  stalled.observe(text);
  await tick(5);
  const result=stalled.finish(text);
  assert.ok(result instanceof Promise);
  assert.equal(await result,null);
  assert.equal(stalled.calls[0].signal.aborted,true);
  assert.equal(stalled.errors.length,1);
  assert.match(stalled.errors[0].message,/超时/);
});
