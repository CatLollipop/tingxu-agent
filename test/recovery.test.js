"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {createAgent} = require("../src/replay/agent.js");
const {createStoreGuide} = require("../src/replay/store-guide.js");
const {openGuide} = require("../tools/guide.js");

const shop = {id:"A", city:"厦门", district:"思明", name:"样本店", address:"示范路一号"};
const intent = (value="other", city="")=>JSON.stringify({intent:value,city,district:"",any:false});
const down = async ()=>{throw Error("模拟连接失败");};
function phone(generate=down,lookup=async()=>[shop],options={}) {
  const skill = createStoreGuide({prepare:false,fast:true,generate,lookup,...options});
  const {state:s,dispatch:send} = createAgent({skill});
  let speechId=0;
  const final=text=>send({type:"final",speechId:++speechId,text});
  const done=()=>{
    const id=s.current.id;
    send({type:"play",id});
    send({type:"done",id});
  };
  return {s,send,final,done};
}

test("服务失败保留两个独立问题，用户换说法复述时不重复入账", async()=>{
  const {s,final,done}=phone();
  await final("星野有现车吗？提车得几周啊？");
  assert.equal(s.current.kind,"recovery");
  assert.doesNotMatch(s.current.text,/没听清|再说一遍/);
  done();
  await final("我说星野有没有现车，提车得几周？");
  assert.deepEqual(s.unresolved.map(j=>j.topic),["stock","delivery"]);
  await final("云舟有现车吗？提车得几周啊？");
  assert.equal(s.unresolved.length,4);
  assert.deepEqual(s.delivered,[]);
});

test("目录故障沿用原段恢复，拟答故障使用核实过的地址，完播才交付",async()=>{
  let reads=0;
  const {s,send,final,done}=phone(async purpose=>purpose==="understand" ? intent("find","厦门") : "没听清，请重复一下",
    async()=>++reads===1 ? down() : [shop]);
  await final("厦门门店地址？");
  assert.equal(s.recovery.issue.stage,"lookup");
  assert.equal(s.pending[0].city,"厦门");
  assert.deepEqual(s.unresolved,[]);
  await send({type:"retry",speechId:1});
  assert.equal(reads,1);
  done();
  await send({type:"retry",speechId:1});
  assert.match(s.current.text,/样本店.*示范路一号/);
  assert.equal(s.delivered.length,0);
  done();
  await send({type:"retry",speechId:1});
  assert.equal(reads,2);
  assert.equal(s.recovery,null);
  assert.equal(s.delivered.length,1);
  assert.equal(s.transcript.filter(m=>m.role==="customer").length,1);
});

test("恢复最多一次，不能跨声音段重试，挂断后迟到答复无效",async()=>{
  let calls=0;
  const {s,send,final,done}=phone(async()=>{calls++;return down();});
  await final("我想了解下保修");
  done();
  for(let i=0;i<3;i++) await send({type:"retry",speechId:1});
  assert.equal(calls,2);
  assert.equal(s.unresolved.length,1);
  assert.equal(s.current,null);
  await final("保修包括什么？");
  done();
  send({type:"sound",speechId:3});
  await send({type:"retry",speechId:2});
  send({type:"hangup"});
  await send({type:"retry",speechId:2});
  assert.equal(calls,3);
  assert.equal(s.current,null);
});

test("桥接超时释放请求，迟到结果不得覆盖兜底，状态广播不带客户原文",async()=>{
  const events=[];
  const receive=openGuide("未访问目录",e=>events.push(e),true,true,true,{timeoutMs:15,fast:true});
  await receive({type:"final",speechId:1,text:"专属示例问候"});
  const id=events.find(e=>e.type==="model").id;
  await receive({type:"result",id,text:intent("find")});
  assert.ok(events.some(e=>e.name==="ignoredResult"));
  assert.deepEqual(events.filter(e=>e.type==="speak").map(e=>e.kind),["recovery"]);
  assert.doesNotMatch(JSON.stringify(events.filter(e=>e.type==="state")),/专属示例/);
  await receive({type:"hangup"});
});

test("新发言和挂断都能阻止旧请求的失败提示，严格复盘不掩盖缺失返回",async()=>{
  for(const type of ["sound","hangup"]){
    let reject;
    const {s,send,final}=phone(()=>new Promise((_,r)=>{reject=r;}));
    const task=final("介绍一下");
    send({type,speechId:2});
    reject(Error("旧请求失败"));
    await task;
    assert.equal(s.current,null);
    assert.deepEqual(s.unresolved,[]);
  }
  await assert.rejects(phone(down,undefined,{recover:false}).final("咨询"),/模拟连接失败/);
});

test("已开播后故障只撤销，不重头播，迟到完播不能销账",async()=>{
  const {s,send,final}=phone(async purpose=>purpose==="understand"?intent("find","厦门"):"建议去{name}，地址是{address}。");
  await final("厦门门店在哪儿？");
  const id=s.current.id;
  for(const type of ["play","playbackFailed","done"])send({type,id});
  assert.equal(s.current,null);
  assert.equal(s.delivered.length,0);
  assert.equal(s.pending[0].city,"厦门");
});

test("拒绝介绍仍要找店，下一句明确自报城市能接上，裸地名不能替代没问完的问题",async()=>{
  for(const [reply,expected] of [["我在厦门。",true],["厦门",false]]) {
    const {s,send,final}=phone(async purpose=>purpose==="understand"?intent():down());
    await final("不用介绍了，帮我推荐附近的门店吧");
    assert.equal(s.facts.stopIntro,true);
    assert.equal(s.current.expect,"city");
    send({type:"sound",speechId:2});
    await final(reply);
    assert.equal(s.pending[0].city,expected?"厦门":null);
    assert.equal(s.current?.kind,expected?"answer":undefined);
  }
});

test("客户纠正联系信息、撤回插问都不抹掉未完的门店诉求",async()=>{
  const {s,final}=phone(async p=>p==="understand"?intent():down());
  await final("帮我找个门店");
  await final("我换手机号了，不要加我微信");
  assert.ok(s.facts.contactNeedsConfirmation && s.facts.contactDeclined);
  await final("有没有现车？");
  assert.equal(s.unresolved[0].topic,"stock");
  await final("刚才说的不算");
  assert.equal(s.unresolved.length,0);
  assert.equal(s.pending[0].topic,"store");
  await final("门店地址不要了，价格呢");
  assert.equal(s.pending.length,0);
  assert.equal(s.unresolved[0].topic,"price");
});

test("半句先听，后半句合并进正式理解，明确等待时不能提前拟答",async()=>{
  const seen=[];
  const {s,final}=phone(async(_,system,input)=>{seen.push(input.text);return intent();});
  await final("我想问一下。");
  assert.equal(s.waiting.kind,"fragment");
  await final("保修时间有多久？");
  assert.deepEqual(seen,["我想问一下保修时间有多久？"]);
  await final("等一下，我想想");
  assert.equal(s.waiting.kind,"wait");
  assert.equal(seen.length,1);
});

test("撤回库存不等于撤回交期，撤回交期后也不能自动恢复库存",async()=>{
  const {s,final}=phone(async()=>intent());
  await final("现车有吗，提车时间是几号？");
  await final("库存就不问了");
  assert.deepEqual(s.unresolved.map(j=>j.topic),["delivery"]);
  await final("提车时间不问了，改问一下价格");
  assert.deepEqual(s.unresolved.map(j=>j.topic),["price"]);
});

test("含糊的改期只标为待核实，不改找店条件，发资料与拒绝微信分开",async()=>{
  const {s,final}=phone(async()=>intent());
  await final("广州有哪些门店？");
  assert.equal(s.pending[0].city,"广州");
  await final("我说下午");
  assert.equal(s.reviews.at(-1).reason,"restate");
  assert.equal(s.pending[0].city,"广州");
  await final("微信不方便给，资料发短信就好");
  assert.equal(s.facts.contactDeclined,true);
  assert.deepEqual(s.unresolved.map(x=>x.topic),["materials"]);
  assert.equal(s.delivered.length,0);
});

test("门店定位不能跨到其他问题，地址限定和反问不能被当成泛查城市",async()=>{
  const {s,final}=phone(async()=>intent("find"));
  await final("运动版是哪款车？");
  assert.equal(s.current,null);
  assert.equal(s.unresolved[0].topic,"vehicle");
  for (const question of ["有没有门店的优惠？","北京南站附近有哪些门店？","别告诉我有哪些门店"]){
    const a=phone(async()=>intent());
    await a.final(question);
    assert.equal(a.s.current,null);
  }
});
