"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {createAgent} = require("../src/replay/agent.js");
const {createStoreGuide} = require("../src/replay/store-guide.js");
const {openGuide} = require("../tools/guide.js");

const rows = [
  {id:"a", city:"青岛", district:"市北", name:"蓝湾店", address:"白帆街七号"},
  {id:"b", city:"青岛", district:"市南", name:"晴海店", address:"白帆街六号"},
  {id:"c", city:"杭州", district:"西湖", name:"风荷店", address:"晴空巷五号"}
];
const intent = (intent, city = "", district = "", any = false) => JSON.stringify({intent,city,district,any});
const tick = () => new Promise(setImmediate);
function sample({preview = true, lookup, wording, classify} = {}) {
  const calls = [], queries = [], trace = [], scripted = new Map();
  const skill = createStoreGuide({
    preview, waitMs:10,
    trace(name, data) {trace.push({name,data});},
    async lookup(city) {
      queries.push(city);
      return lookup ? lookup(city) : rows.filter(r=>r.city === city);
    },
    async generate(purpose, system, input) {
      calls.push(input);
      if (purpose === "understand") return classify ? classify(input) : scripted.get(input.text);
      if (wording) return wording(input.mode);
      return input.mode === "share" ? "推荐{name}，在{address}。" : {askCity:"您在哪个城市？",askDistrict:"哪个区方便？"}[input.mode] || input.mode;
    }
  });
  const {dispatch, state:s} = createAgent({skill});
  let n = 1;
  function say(type, text, ...args) {
    if (args.length) scripted.set(text,intent(...args));
    return dispatch({type, speechId:type === "final" ? n++ : n, text});
  }
  function finish() {
    const id = s.current.id;
    dispatch({type:"play",id});
    dispatch({type:"done",id});
  }
  return {part:say.bind(null,"partial"), final:say.bind(null,"final"), dispatch, s, finish, calls, queries, trace};
}

test("半个地名只准备追问，完整城市试查，正式终稿才能更新任务和申请播放",async () => {
  const a = sample();
  a.part("您店");
  await tick();
  assert.deepEqual(a.calls, [{mode:"askCity",city:null,district:null}]);
  assert.equal(a.s.current,null);
  assert.equal(a.s.pending.length,0);
  await a.final("门店在哪","find");
  a.finish();
  a.part("我在");
  a.part("我在青");
  await tick();
  assert.equal(a.calls.at(-1).mode,"askDistrict");
  assert.equal(a.calls.at(-1).city,null);
  assert.deepEqual(a.queries,[]);
  for(let i=0;i<20;i++) a.part("我在青岛","continue","青岛");
  await tick();
  assert.deepEqual(a.queries,["青岛"]);
  assert.equal(a.s.pending[0].city,null);
  assert.equal(a.s.current,null);
  await a.final("我在青岛。","continue","青岛");
  assert.equal(a.s.current.text,"哪个区方便？");
  assert.equal(a.s.pending[0].city,"青岛");
  assert.equal(a.calls.filter(x=>x.text).length,2);
  assert.deepEqual(a.trace.filter(e=>e.name==="previewHit").map(e=>e.data.type),["wording","intent","lookup","wording"]);
});

test("同一句由青岛改杭州，旧查询迟到也不能回写或二次播报",async () => {
  let resolve;
  const a = sample({lookup:city=>city==="青岛" ? new Promise(r=>{resolve=r;}) : [rows[2]]});
  a.part("青岛的门店","find","青岛");
  await tick();
  a.part("青岛的门店，不对，换成杭州");
  await a.final("青岛的门店，不对，换成杭州","find","杭州");
  const id = a.s.current.id;
  assert.match(a.s.current.text,/风荷/);
  resolve([rows[0]]);
  await tick();
  assert.deepEqual(a.queries,["青岛","杭州"]);
  assert.equal(a.s.current.id,id);
  assert.equal(a.s.pending[0].city,"杭州");
  assert.equal(a.s.delivered.length,0);
});

test("同城改区或明示排除某区时不复用首店，不采用模型选中的被否定地点",async () => {
  const a = sample();
  await a.final("青岛哪有门店","find","青岛");
  a.finish();
  a.part("市北区","continue","","市北");
  await a.final("不要市北区，换市南区","continue","","市南");
  assert.match(a.s.current.text,/晴海/);
  a.finish();
  await a.final("换成市北区","continue","","市北");
  assert.match(a.s.current.text,/蓝湾/);
  const b = sample();
  await b.final("青岛有哪些门店","find","青岛");
  b.finish();
  await b.final("不要市北区，其他都行","continue","","",true);
  assert.equal(b.s.current.kind,"clarify");
  b.finish();
  await b.final("不是青岛，改到杭州","continue","青岛");
  assert.equal(b.s.current.kind,"clarify");
  assert.equal(b.s.pending[0].city,null);
});

test("未查到、撤销以及改回后再问，旧地址不能复活",async () => {
  const a = sample();
  await a.final("杭州门店","find","杭州"); a.finish();
  await a.final("再说一遍","repeat");
  assert.match(a.s.current.text,/风荷/); a.finish();
  await a.final("改到成都","continue","成都");
  assert.equal(a.s.current.kind,"unknown"); a.finish();
  await a.final("再说一次","repeat"); assert.equal(a.s.current,null);
  await a.final("那就改回青岛","continue","青岛");
  assert.equal(a.s.current.kind,"clarify"); a.finish();
  await a.final("不限","continue","","",true); a.finish();
  await a.final("不用查了","cancel");
  await a.final("再说一遍","repeat");
  assert.equal(a.s.current,null);
  assert.equal(a.s.pending.length,0);
});

test("误停、撤销、挂断均不能提交临时结果，关闭开关可复现只用终稿的行为",async () => {
  for(const stop of ["quiet","hangup","cancel","off"]) {
    const a=sample({preview:stop!=="off"});
    a.part("杭州的店","find","杭州"); await tick();
    if (stop==="cancel") await a.final("不找了","cancel");
    else if (stop==="off") assert.equal(a.calls.length,0);
    else a.dispatch({type:stop,speechId:1});
    assert.equal(a.s.current,null);
    assert.equal(a.s.pending.length,0);
    assert.equal(a.s.delivered.length,0);
    if (stop==="quiet") {
      a.dispatch({type:"final",speechId:1,text:"杭州的店"});
      assert.equal(a.s.current,null);
    }
  }
});

test("预查失败、拟答挂起均能回到正式路径，不让迟到结果替换已选答案",async () => {
  let tries=0, count=0, release;
  const a=sample({lookup:()=>{
    if (!tries++) throw Error("目录忙");
    return rows.slice(0,2);
  },wording:mode=>{
    if(mode!=="share") return "哪个区方便？";
    if(!count++) return new Promise(resolve=>{release=resolve;});
    return "可以去{name}，在{address}。";
  }});
  a.part("青岛的店","find","青岛"); await tick();
  await a.final("青岛的店","find","青岛"); a.finish();
  await a.final("都行","continue","","",true);
  release("原先推荐{name}，在{address}。"); await tick();
  assert.equal(tries,2); assert.equal(count,2);
  assert.match(a.s.current.text,/可以去蓝湾/);
  assert.ok(a.trace.some(e=>e.name==="previewError"));
  assert.ok(a.trace.some(e=>e.name==="prepareMiss"));
});

test("桥接器在两次终稿乱序返回时只发一次新编号的 speak",async () => {
  const events=[];
  const receive=openGuide(null,e=>events.push(e));
  const one=receive({type:"final",speechId:1,text:"上个问题"});
  const two=receive({type:"final",speechId:2,text:"门店在哪"});
  const reply=(id,text)=>receive({type:"result",id,text});
  await reply(2,intent("find")); await tick();
  await reply(3,"您在哪个城市呢？"); await two;
  await reply(1,intent("other")); await one;
  await receive({type:"final",speechId:2,text:"迟到的重复终稿"});
  assert.deepEqual(events.filter(e=>e.type==="speak").map(e=>[e.id,e.speechId]),[[1,2]]);
});

test("临时稿模型返回太晚或追问夹带具体城市时，都以终稿重新生成",async () => {
  let release, n=0, m=0;
  const a=sample({
    classify:()=>++n===1 ? new Promise(r=>{release=r;}) : intent("find"),
    wording:()=>++m===1 ? "您在杭州哪个城市？" : "您想了解哪个城市？"
  });
  a.part("你们门店在哪");
  await tick();
  await a.final("你们门店在哪");
  assert.equal(n,2);
  assert.equal(m,2);
  assert.equal(a.s.current.text,"您想了解哪个城市？");
  release(intent("cancel")); await tick();
  assert.equal(a.s.pending.length,1);
  assert.equal(a.s.current.phase,"ready");
});

test("临时稿已准备好整句，终稿多一个否定仍需重新理解",async () => {
  const a=sample();
  a.part("杭州找店","find","杭州"); await tick();
  await a.final("杭州找店？不要了","cancel");
  assert.equal(a.calls.filter(c=>c.text).length,2);
  assert.deepEqual(a.queries,["杭州"]);
  assert.equal(a.s.current,null);
  assert.equal(a.s.pending.length,0);
  assert.equal(a.s.facts.city,null);
});
