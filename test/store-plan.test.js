"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {createAgent} = require("../src/replay/agent.js");
const {createStoreGuide} = require("../src/replay/store-guide.js");

const tick = () => new Promise(setImmediate);
const stores = ["南山","罗湖"].map((district,i)=>({
  city:"深圳",district,id:"shop"+i,name:"展厅"+i,address:"新风街"+i+"号"
}));
function setup(planning=true) {
  const trace=[], requests=[], read=[];
  const replies=new Map();
  const skill=createStoreGuide({
    planning, trace:(name,data)=>trace.push({name,data}),
    async lookup(city) {read.push(city);return stores.filter(r=>r.city===city);},
    async generate(type,system,input) {
      requests.push(input);
      if (type==="wording") return ({
        askCity:"您想查哪个城市？",askDistrict:"哪个区方便呢？",share:"{name}，在{address}。",clarify:"可以再确认一下吗？"
      })[input.mode];
      return JSON.stringify(replies.get(input.text) || {intent:"find",city:"",district:"",any:false});
    }
  });
  const {state,dispatch}=createAgent({skill});
  let seg=1;
  function say(type,text,extra) {
    if (extra) replies.set(text,{intent:"continue",city:"",district:"",any:false,...extra});
    return dispatch({type,text,speechId:type==="final"?seg++:seg});
  }
  return {trace,requests,read,state,dispatch,
    partial:say.bind(null,"partial"),final:say.bind(null,"final"),
    play:()=>dispatch({type:"play",id:state.current.id}),
    done:()=>dispatch({type:"done",id:state.current.id})};
}

async function location(a) {
  a.partial("请问你们店"); await tick();
  a.partial("请问你们店在哪儿"); await tick();
  assert.equal(a.state.current,null);
  assert.equal(a.state.pending.length,0);
  assert.deepEqual(a.read,[]);
}

test("先有店名线索再有完整的店址问题，只有终稿等价才复用本机理解",async()=>{
  const a=setup();
  await location(a);
  await a.final("你们的门店地址是什么？");
  assert.ok(a.trace.some(r=>r.name==="semanticHit" && r.data.source==="local"));
  assert.deepEqual(a.requests.map(e=>e.mode),["askCity"]);
  assert.equal(a.state.current.kind,"clarify");
  const b=setup(false);
  await location(b);
  await b.final("你们的门店地址是什么？");
  assert.equal(b.requests.filter(e=>e.text).length,2);
  assert.equal(a.state.current.text,b.state.current.text);
});

test("提问开播即准备，完播后才可绑定；同城同区的不同表述可以复用",async()=>{
  const a=setup();
  await location(a);
  await a.final("你的店在哪里");
  assert.equal(a.requests.length,1);
  a.play(); a.play(); await tick();
  assert.equal(a.requests.filter(e=>e.mode==="askDistrict").length,1);
  assert.deepEqual(a.read,[]);
  a.done();
  a.partial("我在深圳",{city:"深圳"}); await tick();
  assert.equal(a.state.pending[0].city,null);
  await a.final("深圳市这边。",{city:"深圳"});
  assert.ok(a.trace.some(e=>e.name==="planHit" && e.data.id===1));
  assert.equal(a.requests.filter(e=>e.mode==="askDistrict").length,1);
  a.play();a.done();
  a.partial("我在罗湖区",{district:"罗湖"});await tick();
  await a.final("罗湖。",{district:"罗湖"});
  assert.equal(a.state.current.job.storeId,"shop1");
  assert.equal(a.trace.filter(e=>e.name==="semanticHit").length,3);
  assert.deepEqual(a.requests.filter(e=>e.text).map(e=>e.text),["我在深圳","我在罗湖区"]);
});

test("打断未播完的提问，不能给未完成的问题套用下一轮计划",async()=>{
  const a=setup();
  await location(a);
  await a.final("你的门店在哪");
  a.play();await tick();
  const prior=a.state.current.id;
  a.partial("我在深圳",{city:"深圳"});await tick();
  await a.final("深圳这边",{city:"深圳"});
  a.dispatch({type:"done",id:prior});
  assert.ok(a.trace.some(r=>r.name==="planDrop"));
  assert.ok(!a.trace.some(r=>r.name==="planHit"));
  assert.equal(a.requests.at(-1).mode,"share");
  assert.equal(a.state.delivered.length,0);
  assert.equal(a.state.current.kind,"clarify");
});

test("临时理解为找店，终稿新增业务限制、撤销或改口，均要重判",async()=>{
  for(const [text,extra] of [
    ["只想知道售后门店在哪里",{intent:"other"}],
    ["店在哪？算了，先不用查了",{intent:"cancel"}],
    ["门店在哪里？先等一下",{intent:"find"}],
    ["我不是问店在哪",{intent:"find"}],
    ["只找深圳罗湖的店",{intent:"find",city:"深圳",district:"罗湖"}]
  ]) {
    const a=setup();
    await location(a);
    await a.final(text,extra);
    assert.deepEqual(a.requests.filter(e=>e.text).map(e=>e.text),[text]);
    assert.ok(!a.trace.some(e=>e.name==="semanticHit"));
    if (extra.district) assert.equal(a.state.current.job.storeId,"shop1");
    else assert.equal(a.state.current,null);
  }
});

test("即便模型误判，独立撤销短答不能放音，带后续条件的不用不能整句取消",async()=>{
  for (const cancel of [true,false]) {
    const a=setup();
    await a.final("深圳门店地址",{intent:"find",city:"深圳"});a.play();a.done();
    a.partial("哪个区都行",{any:true});await tick();
    await a.final(cancel?"啊，先不用了。":"不用，我深圳哪里都行。",{city:cancel?"":"深圳",any:true});
    if(cancel) {
      assert.equal(a.state.current,null);assert.deepEqual(a.state.pending,[]);
    } else assert.equal(a.state.current.job.storeId,"shop0");
  }
});

test("排除条件必须约束模型误选的地点，也必须约束尚未完播的旧任务",async()=>{
  for (const [text,extra] of [
    ["南山区不要",{district:"南山"}],
    ["除了南山区，其他都行",{district:"南山"}],
    ["南山除外，其他都可以",{any:true}],
    ["南山那边不方便",{}]
  ]) {
    const a=setup();
    await a.final("深圳的店在哪里",{intent:"find",city:"深圳"});a.play();a.done();
    a.partial("哪个区都行",{any:true});await tick();
    await a.final("哪里都可以",{any:true});
    assert.equal(a.state.current.job.storeId,"shop0");
    a.play();
    const interrupted=a.state.current.id;
    a.partial(text,extra);await tick();
    await a.final(text,extra);
    a.dispatch({type:"done",id:interrupted});
    assert.equal(a.state.delivered.length,0);
    assert.equal(a.state.current.kind,"clarify",text);
    assert.equal(a.state.pending[0].any,false);
    assert.equal(a.state.pending[0].storeId,undefined);
    assert.doesNotMatch(a.state.current.text,/展厅/);
  }
});
test("预案已经准备完毕，但新终稿明确指定区域或取消时不能发出追问",async()=>{
  for (const cancel of [true,false]) {
    const a=setup();
    await location(a);await a.final("店在哪里？");a.play();await tick();a.done();
    a.partial("我在深圳",{city:"深圳"});await tick();
    if(cancel) await a.final("不对，先不用了",{intent:"cancel"});
    else await a.final("我在深圳罗湖区",{city:"深圳",district:"罗湖"});
    assert.ok(!a.trace.some(r=>r.name==="planHit"));
    if(cancel) assert.equal(a.state.current,null);
    else assert.equal(a.state.current.job.storeId,"shop1");
  }
});
