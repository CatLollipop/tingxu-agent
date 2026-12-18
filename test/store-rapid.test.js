"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {createAgent}=require("../src/replay/agent.js");
const {createStoreGuide}=require("../src/replay/store-guide.js");
const {replacementCity,localReply,declinesVisit}=require("../src/replay/store-meaning.js");
const rows=[
  {id:"a",city:"青岛",district:"市南",name:"晴海店",address:"河湾街三号"},
  {id:"b",city:"青岛",district:"市北",name:"北城店",address:"栈桥街四号"},
  {id:"c",city:"杭州",district:"西湖",name:"清晖店",address:"湖畔街七号"}
];
const tick=()=>new Promise(setImmediate);
function fixture(lookup) {
  let n=1;
  const calls=[],read=[],trace=[],response=new Map();
  const skill=createStoreGuide({fast:true,waitMs:15,trace:(name,data)=>trace.push({name,data}),
    async lookup(city){read.push(city);return lookup ? lookup(city) : rows.filter(r=>r.city===city);},
    async generate(purpose,system,input){
      calls.push(input);
      if(purpose==="understand") {
        if (!response.has(input.text)) throw Error("本例没有对应的模型返回");
        return JSON.stringify(response.get(input.text));
      }
      return {askCity:"您在哪个城市？",askDistrict:"请问哪个区方便？",missing:"没有查到匹配的店。",share:"可以去{name}，在{address}。",clarify:"您想查哪儿呢？"}[input.mode];
    }
  });
  const {dispatch,state}=createAgent({skill});
  const send=(type,text,data)=>{
    if(data) response.set(text,{intent:"continue",city:"",district:"",any:false,...data});
    return dispatch({type,text,speechId:type==="final"?n++:n});
  };
  return {calls,read,trace,state,partial:send.bind(null,"partial"),final:send.bind(null,"final"),
    play:()=>dispatch({type:"play",id:state.current.id}),
    done:()=>dispatch({type:"done",id:state.current.id}),
    end:()=>dispatch({type:"hangup"})};
}
async function begin(a) {
  await a.final("门店在哪",{intent:"find"});a.play();a.done();
  await a.final("我在青岛");a.play();
}
test("改口只预查完整城市，确认后采用新结果；查不到再改回也能继续问区",async()=>{
  const a=fixture();await begin(a);
  a.partial("不对，你给我改到北"); await tick();
  assert.deepEqual(a.read,["青岛"]);
  a.partial("不对，你给我改到北京"); await tick();
  assert.deepEqual(a.read,["青岛","北京"]);
  assert.equal(a.state.pending[0].city,"青岛");
  assert.equal(a.state.current.phase,"paused");
  await a.final("哎，不对不对，你给我改到北京吧。");
  assert.equal(a.state.current.kind,"unknown");
  assert.equal(a.state.current.job.city,"北京");a.play();a.done();
  a.partial("不对，你还是再给我换回青岛"); await tick();
  await a.final("你还是给我换回青岛吧");
  assert.equal(a.state.current.kind,"clarify");
  assert.equal(a.state.pending[0].city,"青岛");
  assert.deepEqual(a.read,["青岛","北京","青岛"]);
  assert.equal(a.calls.filter(e=>e.text).length,1);
  assert.equal(a.calls.filter(e=>e.mode==="missing").length,1);
  assert.equal(a.state.delivered.length,0);
});
test("同段第二次改口替代迟到预查，撤销后不能恢复已清除的任务",async()=>{
  let resolve;
  const a=fixture(city=>city==="北京"?new Promise(r=>resolve=r):rows.filter(r=>r.city===city));
  await begin(a);
  a.partial("请改到北京");await tick();
  a.partial("请改到杭州");await tick();
  await a.final("换到杭州吧");
  assert.equal(a.state.current.job.storeId,"c");
  resolve([]);await tick();
  assert.equal(a.calls.filter(r=>r.mode==="missing").length,0);
  assert.equal(a.state.current.job.city,"杭州");
  a.play();a.done();
  await a.final("不用查了",{intent:"cancel"});
  await a.final("改回青岛",{city:"青岛"});
  assert.equal(a.state.current,null);
  assert.equal(a.state.pending.length,0);
});
test("普通城市答复不能附带其他任务、限制或问句，不把相似字当改口",()=>{
  for(const line of ["改到北京还是天津","不要改到北京","能改到杭州吗","别给我改成上海","换到深圳南山","改回武","改到北京，改天再说","我不对外改到杭州"])
    assert.equal(replacementCity(line),null,line);
  const plan={expect:"city"};
  for(const line of ["我在青岛还是杭州","杭州？","杭州和上海","我在北京，不过我不想去门店","不是北京","武汉只要武昌区","我在武汉，别再给我打电话"])
    assert.equal(localReply(line,{job:{}},plan),null,line);
  assert.equal(declinesVisit("告诉我地址，我不想去门店。"),false);
  assert.equal(declinesVisit("不想去门店，能不能发个地址"),false);
});
test("拒绝去门店后不能继续报店址；拒绝在另一城市查店不能误取消全部问答",async()=>{
  const a=fixture();await a.final("店在哪",{intent:"find"});a.play();a.done();
  a.partial("我在杭州");await tick();
  assert.equal(a.state.pending[0].city,null);
  a.partial("我在杭州，不过我");await tick();
  await a.final("我在杭州，不过我不想去门店。");
  assert.equal(a.state.current,null);assert.deepEqual(a.state.delivered,[]);
  assert.ok(a.trace.some(e=>e.name==="declinedVisit"));
  const b=fixture();await begin(b);b.done();
  await b.final("不要去市南区，换成市北区",{district:"市北"});
  assert.equal(b.state.current.job.storeId,"b");
});
test("明确不限、单独撤销和带排除条件的答复分开核实",async()=>{
  for (const [text,kind] of [["不用，我青岛哪里都行。","answer"],["先不用了。",null],["除了市南区哪里都行","clarify"],["哪里都可以吗？","clarify"]]) {
    const a=fixture();await begin(a);a.done();
    await a.final(text,{any:true});
    assert.equal(a.state.current?.kind??null,kind);
    if(kind!=="answer") assert.equal(a.state.current?.job.storeId,undefined);
  }
});
