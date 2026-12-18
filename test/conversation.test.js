"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const {createConversation,decode}=require("../src/replay/conversation.js");
const {createStoreGuide}=require("../src/replay/store-guide.js");
const {createAgent}=require("../src/replay/agent.js");
const {reviewConversation}=require("../tools/context-review.js");
const {openGuide}=require("../tools/guide.js");

test("桥接只向模型提供上下文，状态流只含脱敏任务编号和版本",async()=>{
  const events=[];
  const receive=openGuide("不读取目录",e=>events.push(e),false,false,false,{context:true});
  const pending=receive({type:"final",speechId:1,text:"我想问这个报价"});
  await new Promise(r=>setImmediate(r));
  const call=events.find(e=>e.type==="model");
  assert.equal(call.purpose,"context");
  assert.match(call.grammar,/root ::=/);
  await receive({type:"result",id:call.id,text:"提问:价格"});
  await new Promise(r=>setImmediate(r));
  const check=events.find(e=>e.purpose==="verify");
  assert.deepEqual(check.input,call.input);
  await receive({type:"result",id:check.id,text:"提问:价格"});
  await pending;
  await receive({type:"hangup"});
  assert.equal(events.some(e=>e.type==="speak"),false);
  const report=events.findLast(e=>e.type==="state");
  assert.deepEqual(report.openTasks,[{id:1,topic:"price",source:1,version:1}]);
  assert.doesNotMatch(JSON.stringify(report),/我想问这个报价/);
});

// 测试只验证协议和调度，语义模型是否能选出正确动作由独立的电话回放评估。
function fixture(answers,lookup=async()=>[]) {
  const inputs=[];
  let verification;
  const skill=createStoreGuide({context:true,prepare:false,fast:true,lookup,
    async generate(p,_,data,signal,grammar) {
      if (p==="verify") return verification;
      if (p!=="context") return data.mode==="share"?"可以去{name}，在{address}。":"您想查哪个城市的门店？";
      assert.match(grammar,/root ::=/);
      inputs.push(structuredClone(data));
      const ans=answers.shift();
      if (ans instanceof Error) throw ans;
      if (Array.isArray(ans)) {
        verification=ans[1];
        return ans[0];
      }
      verification=ans;
      return ans;
    }
  });
  const {state,dispatch,conversation}=createAgent({skill});
  let source=0;
  const say=text=>dispatch({type:"final",speechId:++source,text});
  const play=()=>dispatch({type:"play",id:state.current.id});
  const finish=()=>{play();dispatch({type:"done",id:state.current.id});};
  return {state,inputs,dispatch,conversation,say,play,finish,view:()=>conversation.snapshot()};
}
const shop={city:"青岛",id:"a",district:"市北",name:"青岛蓝湾店",address:"白帆街七号"};

test("两次理解不一致时保留原任务和复核线索，单独确认的插问照收",async()=>{
  const x=fixture(["提问:价格",["撤销:价格;提问:试驾;提问:交期","提问:交期"]]);
  await x.say("这个多少钱？");
  await x.say("先等等，最快多久可以提车？");
  assert.deepEqual(x.view().pending.map(t=>t.field),["价格","交期"]);
  assert.equal(x.view().updates[1].unconfirmed.length,2);
  assert.equal(x.state.reviews.length,1);
});

test("客户改的是试驾地点时，不串到仍在查的门店",async()=>{
  const cities=[];
  const x=fixture(["提问:门店;提问:试驾","纠正:地点@2=青岛;城市=青岛"],
    async city=>{cities.push(city);return [shop];});
  await x.say("最近的店在哪，能约试驾吗？");
  const before=x.conversation.ticket(1);
  await x.say("试驾地点改到青岛。");
  assert.deepEqual(x.conversation.ticket(1),before);
  assert.equal(x.view().tasks[1].revision.quote,"青岛");
  assert.deepEqual(cities,[]);
  assert.equal(x.state.current,null);
});

test("两家门店待选时，歧义和撤回不同排序不能影响结果",async()=>{
  for (const answer of ["撤销:价格;纠正:地点=青岛","纠正:地点=青岛;撤销:价格"]) {
    const x=fixture(["提问:门店;提问:价格","提问:门店",answer]);
    await x.say("第一款车哪有店，多少钱？");
    await x.say("还有第二款车去哪看？");
    await x.say("改到青岛，价格不用问了。");
    assert.equal(x.view().updates.at(-1).review,true);
    assert.equal(x.view().pending.length,3);
  }
});

test("连续改城和不限区域不得沿用旧城市",async()=>{
  let resolve;
  const x=fixture(["提问:门店;城市=杭州",new Promise(r=>resolve=r),"不限区域"],
    async city=>[{...shop,city},{...shop,city,district:"另一区",id:"b"}]);
  await x.say("杭州有哪家店？");
  x.finish();
  const one=x.say("改成青岛。");
  const two=x.say("都行。");
  resolve("纠正:地点=青岛;城市=青岛");
  await Promise.all([one,two]);
  assert.notEqual(x.state.current?.job?.city,"杭州");
  assert.equal(x.view().pending[0].revision.quote,"青岛");
});

test("紧接已交付的门店更正城市，新开修订，保留原交付证据",async()=>{
  const x=fixture(["提问:门店;城市=杭州","纠正:地点=青岛;城市=青岛"],async city=>[{...shop,city}]);
  await x.say("杭州哪里有店？");
  x.finish();
  await x.say("改成青岛。");
  assert.equal(x.view().tasks[0].status,"presented");
  assert.equal(x.view().pending[0].replaces,1);
  assert.equal(x.state.current.job.city,"青岛");
});

test("同一句修改时段，只能更新对应事项，插问不覆盖原任务",async()=>{
  const x=fixture(["提问:试驾;提问:价格","提问:联系","纠正:时间@3=下午","撤销:试驾"]);
  await x.say("什么时候能试驾？多少钱？");
  await x.say("销售能上午给我回电吗？");
  await x.say("我说下午。");
  assert.deepEqual(x.view().tasks.map(t=>t.revision?.quote),[undefined,undefined,"下午"]);
  await x.say("不需要试驾了。");
  assert.deepEqual(x.view().pending.map(t=>t.field),["价格","联系"]);
  assert.equal(x.inputs[3].背景.未完事项[2][3],"下午");
  assert.equal(x.state.current,null);
});

test("坐席的判断不构成客户授权，模型不能越权、编造条件或引用其他问题",async()=>{
  const x=fixture(["提问:价格;提问:试驾","纠正:试驾=没同意","撤销:试驾;纠正:时间@1=周日",
    "城市=潍坊;提问:交期","撤销:价格;待核"]);
  await x.say("多少钱？哪天能试驾？");
  x.conversation.observe({id:5,text:"那就给您安排了。",receipt:"interrupted"});
  await x.say("我没同意啊。");
  assert.equal(x.view().updates[1].changes[0].taskId,2);
  assert.equal(x.view().updates[1].changes[0].prior.receipt,"interrupted");
  await x.say("那就周日。");
  await x.say("多久可以提车？");
  await x.say("算了那个。");
  assert.equal(x.view().updates.slice(2).every(t=>t.review),true);
  assert.deepEqual(x.view().pending.map(t=>t.field),["价格","试驾","交期"]);
  assert.throws(()=>decode("安排:试驾","同意"));
  assert.throws(()=>decode("撤销:门店@1","不去了"));
  assert.equal(x.state.facts.city,null);
});

test("两项同主题存在歧义不得一起撤销，确认了编号可只改其中一个",async()=>{
  const x=fixture(["提问:价格","提问:价格","撤销:价格","纠正:车型@2=混动版"]);
  await x.say("第一款多少钱？");
  await x.say("第二款多少钱？");
  await x.say("其中一个不用算了。");
  assert.equal(x.view().pending.length,2);
  assert.equal(x.view().updates.at(-1).review,true);
  await x.say("第二个我说的是混动版。");
  assert.deepEqual(x.view().pending.map(t=>t.version),[1,2]);
});

test("临时稿、查到、被打断、旧完播都不能交付，同一次新答案完播只关门店",async()=>{
  const cities=[];
  const x=fixture(["提问:门店;提问:价格;城市=杭州","纠正:地点=青岛;城市=青岛"],
    async city=>{cities.push(city);return [{...shop,city}];});
  x.dispatch({type:"partial",speechId:1,text:"找杭州门店"});
  assert.equal(x.inputs.length,0);
  await x.say("杭州哪里有门店，车多少钱？");
  const old=x.conversation.ticket(1);
  x.play();
  const id=x.state.current.id;
  x.dispatch({type:"sound",speechId:2});
  await x.say("说错了，换成青岛。");
  x.dispatch({type:"done",id});
  assert.deepEqual(cities,["杭州","青岛"]);
  assert.ok(x.inputs[1].背景.历史.some(t=>t[1]==="interrupted"));
  assert.equal(x.conversation.delivered(old),false);
  assert.equal(x.view().pending.length,2);
  x.finish();
  assert.deepEqual(x.view().pending.map(t=>t.field),["价格"]);
  assert.equal(x.view().tasks[0].status,"presented");
});

test("查不到、问城市和故障提示完播都不能消除客户问题",async()=>{
  const x=fixture([Error("超时"),"提问:门店","补充:地点=青岛"]);
  await x.say("门店在哪？");
  assert.equal(x.state.current.kind,"recovery");
  x.finish();
  await x.dispatch({type:"retry",speechId:1});
  assert.deepEqual(x.inputs[0],x.inputs[1]);
  x.finish();
  await x.say("我在青岛。");
  assert.equal(x.state.current.kind,"unknown");
  x.finish();
  assert.equal(x.view().pending.length,1);
  assert.equal(x.view().unprocessed.length,0);
  assert.equal(x.state.unresolved.length,0);
});

test("下一段终稿不能抹去还在理解的上一问，挂断不能再产生新答复",async()=>{
  let resolve;
  const x=fixture([new Promise(r=>resolve=r),"提问:价格",new Promise(()=>{})]);
  const a=x.say("门店在哪？");
  const b=x.say("这个车多少钱？");
  resolve("提问:门店");
  await Promise.all([a,b]);
  assert.equal(x.inputs[1].背景.未完事项[0][1],"门店");
  assert.equal(x.state.current,null);
  assert.equal(x.view().pending.length,2);
  const c=x.say("先不看了");
  await new Promise(r=>setImmediate(r));
  x.dispatch({type:"hangup"});
  await c;
  assert.deepEqual(x.view().unprocessed,[3]);
  assert.equal(x.state.current,null);
});

test("短窗口保留活动条件，过长的当前原文不擅自裁剪",async()=>{
  const rows=[];
  const m=createConversation({maxChars:600,crossCheck:false,generate:async(_,s,x)=>{
    rows.push(x);return rows.length===1?"提问:库存;补充:车型=云舟":"无";
  }});
  await m.accept({source:1,text:"云舟有现车吗？"});
  m.observe({id:2,text:"很长".repeat(400),receipt:"unknown"});
  await m.accept({source:2,text:"还有呢？"});
  assert.equal(rows[1].背景.历史.length,0);
  assert.equal(rows[1].背景.未完事项[0][1],"库存");
  assert.equal(rows[1].背景.条件[0][1],"云舟");
  assert.ok((await m.accept({source:3,text:"长".repeat(700)})).review);
  assert.equal(rows.length,2);
  assert.deepEqual(m.snapshot().unprocessed,[3]);
});

test("通后证据只能来自同版问题之后完播的原话，不能改动实时交付状态",async()=>{
  const x=fixture(["提问:库存;提问:价格","纠正:价格=落地价"]);
  x.conversation.observe({id:1,text:"有库存。",receipt:"done"});
  await x.say("有货吗？多少钱？");
  for (const [i,receipt]of ["interrupted","unknown","done"].entries())
    x.conversation.observe({id:2+i,text:"有现车，起价五万。",receipt});
  await x.say("我问落地价。");
  await assert.rejects(x.conversation.auditReplies(()=>[]),/通后/);
  x.dispatch({type:"hangup"});
  let n=0;
  const r=await reviewConversation(x.conversation,async(p,s,x)=>{
    n++;assert.deepEqual(x.待核问题.map(t=>t[1]),["库存"]);return "1=有现车;2=起价五万";
  });
  assert.equal(n,1);
  assert.equal(r.evidence[0].playback,4);
  assert.deepEqual(r.remaining.map(t=>t.field),["库存","价格"]);
  assert.equal(x.view().pending.length,2);
  const invalid=await reviewConversation(x.conversation,async()=>"1=明天交车");
  assert.equal(invalid.evidence.length,0);
});

test("两遍理解定位到相同对象但不同意撤销时，记下争议并保留客户原有事项",async()=>{
  const x=fixture(["提问:联系;提问:价格",["纠正:联系=另一个号码","撤销:联系"]]);
  await x.say("怎么联系销售？落地多少钱？");
  const before=x.view().tasks;
  await x.say("是另一个号码。");
  const v=x.view();
  assert.deepEqual(v.tasks,before);
  assert.deepEqual(v.updates[1].recognized,[{field:"联系",quote:"另一个号码",status:"review"}]);
  assert.deepEqual(x.state.reviews.at(-1).subjects,["联系"]);
  assert.deepEqual(x.state.changes,[]);
  assert.equal(x.state.current,null);
});
