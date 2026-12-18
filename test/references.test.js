"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const {createConversation}=require("../src/replay/conversation.js");
const {createStoreGuide}=require("../src/replay/store-guide.js");
const {createAgent}=require("../src/replay/agent.js");

function harness() {
  let mock,source=0;
  const calls=[];
  const log=createConversation({grounded:true,generate:async(stage,_,input)=>{
    calls.push({stage,input});
    if (stage==="verify" && !mock.verify) return mock.context;
    assert.ok(Object.hasOwn(mock,stage),stage);
    return mock[stage];
  }});
  const say=(id,text,receipt="done")=>log.observe({id,text,receipt});
  const turn=(text,responses)=>{
    mock=responses;
    return log.accept({source:++source,text});
  };
  return {log,say,turn,calls};
}
const correction=(mention,value)=>({context:"纠正:车型="+value,prior:"单项",mention,stance:"选择="+value});

test("以完播名称为准，否认临时错字不抹掉已选短名，交付要核对名称和修订版本",async()=>{
  const {log,say,turn,calls}=harness();
  say(101,"先了解南岭吗？");
  const a=await turn("我说北川。",correction("南岭","北川"));
  const initial=log.ticket(a.next.taskId);
  say(102,"我给您介绍北川8。");
  await turn("北川。",{...correction("北川8","北川"),stance:"无"});
  say(103,"北川8的版本如下。","unknown");
  const r=await turn("不是北川吧。",{context:"纠正:车型=不是北川吧",prior:"单项",stance:"否定",mention:"北川8"});
  assert.equal(r.values[0].evidence.playback,102);
  assert.equal(r.values[0].want,null);
  assert.deepEqual(calls.filter(x=>x.stage==="context").at(-1).input.背景.条件,[["车型","北川"]]);
  assert.equal(r.next.value,"北川");
  assert.equal(r.next.newChoice,false);
  assert.equal(log.snapshot().pending.length,1);
  const ref=log.ticket(initial.id);
  assert.equal(log.delivered(initial,"北川"),false);
  assert.equal(log.delivered(ref),false);
  assert.equal(log.delivered(ref,"北川８"),false);
  assert.equal(log.delivered(ref,"北川"),true);
  assert.equal(log.delivered(ref,"北川"),false);
});

test("完整长名可以恢复，原来被排除的版本并非永久拒绝，同句要求介绍只保留一项",async()=>{
  const {say,turn,log}=harness();
  say(200,"您看的是山间Pro。");
  await turn("我说的是山间。",{...correction("山间Pro","山间"),context:"提问:车型;纠正:车型=山间"});
  assert.equal(log.snapshot().pending.length,1);
  say(201,"您看山间。");
  const r=await turn("现在我改成山间Pro。",correction("山间","山间Pro"));
  assert.deepEqual(log.snapshot().facts[0].excluded.map(x=>x.value),["山间"]);
  assert.equal(log.allows("车型","山间",r.next.version),false);
  assert.equal(log.allows("车型","山间ＰＲＯ",r.next.version),true);
  assert.equal(log.allows("车型","山间Pro",r.next.version-1),false);
  assert.equal(log.snapshot().pending.length,1);
});

test("对比、值无原文、独立提取有歧义、首次出现但被中断的错称均不能替客户选择",async()=>{
  for (const [prior,text,reading,receipt] of [
    ["河谷X。","河谷X和河谷差别？",{...correction("河谷X","河谷"),comparison:"比较"}],
    ["河谷X。","我问的是大川。",{...correction("河谷X","大川"),stance:"选择=溪水"}],
    ["河谷和月色。","我想看长风。",{...correction("河谷","长风"),mention:"无",rejected:"无"}],
    ["河谷X。","我问的是河谷。",{...correction("河谷","河谷"),mention:"无",rejected:"无"}],
    ["河谷X。","我问的是河谷。",{...correction("河谷X","河谷"),verify:"补充:车型=河谷"},"interrupted"]
  ]) {
    const {say,turn,log}=harness();
    say(180,prior,receipt);
    const r=await turn(text,reading);
    assert.ok(r.review);
    assert.deepEqual(log.snapshot().facts,[]);
    assert.deepEqual(log.snapshot().pending,[]);
  }
});

test("排队时锁定已知播放回执，未完播不能借用晚到的完播或后一条播报",async()=>{
  let unblock;
  const block=new Promise(resolve=>{unblock=resolve;});
  const log=createConversation({grounded:true,generate:async(stage,_,input)=>{
    if (input.客户本句==="在呢") return block;
    if (stage==="prior") assert.equal(input.原话,"先看东城。");
    return correction("东城","南城")[stage==="verify"?"context":stage];
  }});
  const first=log.accept({text:"在呢",source:1});
  log.observe({id:81,text:"先看东城。",receipt:"unknown"});
  const next=log.accept({text:"南城。",source:2});
  log.observe({id:81,text:"先看东城。",receipt:"done"});
  log.observe({id:82,text:"再看南城。",receipt:"done"});
  unblock("无");
  await first;
  assert.equal((await next).review,true);
  assert.deepEqual(log.snapshot().facts,[]);
});

test("曾经询问的对象在重问后被指正，即使中间穿插别的问题也只修正原来那一件",async()=>{
  const {say,turn,log}=harness();
  await turn("蓝杉有吗？",{context:"提问:车型"});
  const initial=log.ticket(1);
  await turn("你们几点下班？",{context:"提问:营业"});
  say(8,"能再说一次车型吗？");
  const u=await turn("我说白露。",{...correction("蓝杉","白露"),prior:"重问",original:"蓝杉"});
  assert.deepEqual(u.values[0].evidence,{role:"客户",source:1});
  assert.equal(u.next.taskId,1);
  assert.equal(log.delivered(initial,"蓝杉"),false);
  assert.equal(log.delivered(log.ticket(1),"白露"),true);
  assert.deepEqual(log.snapshot().pending.map(x=>x.field),["营业"]);
});

test("被打断时三次理解都能还原客户的修订，只收为待核，不排除旧名、不播、不销账",async()=>{
  const {say,turn,log}=harness();
  say(4,"您说的是北岭Plus。","interrupted");
  const r=await turn("我说北岭。",correction("北岭Plus","北岭"));
  assert.equal(r.review,true);
  assert.equal(r.next.kind,"clarify");
  assert.equal(r.values[0].reject,null);
  assert.equal(log.allows("车型","北岭",r.next.version),false);
  assert.deepEqual(log.snapshot().fields,[]);
  assert.equal(log.delivered(log.ticket(r.next.taskId),"北岭"),false);
});

test("首次回答开放问题没有可排除的旧值，不能把公司名当作错误型号",async()=>{
  const {say,turn,log}=harness();
  say(55,"我们是飞云公司，您想了解哪款？");
  const u=await turn("我看海星。",{...correction("飞云","海星"),context:"提问:车型",
    verify:"补充:车型=海星",prior:"未定"});
  assert.deepEqual(u.values,[]);
  assert.deepEqual(log.snapshot().pending,[]);
  assert.ok(!u.next);
  const risk=await turn("我看白云。",{context:"提问:车型",verify:"补充:车型=白云",
    prior:"单项",mention:"飞云",stance:"选择=白云",subject:"未定"});
  assert.deepEqual(risk.values,[]);
  assert.deepEqual(log.snapshot().pending,[]);
});

test("同一句回答放到不同上文，二选一不能触发错误排除或确认播报",async()=>{
  for (const [prior,message] of [["单项","您说的是原野。"],["多项","您说的是原野，还是原野S？"]]) {
    const {say,turn,log}=harness();
    say(90,message);
    const r=await turn("原野S。",{...correction("原野","原野S"),prior,verify:"补充:车型=原野S"});
    assert.equal(Boolean(r.next),prior==="单项");
    assert.equal(log.snapshot().facts.length,Number(prior==="单项"));
  }
});

test("两个信息问题的归类不一致时不能擅自变成新的位置任务",async()=>{
  const {turn,log}=harness();
  await turn("去哪能买？",{context:"提问:地点",verify:"提问:门店"});
  assert.deepEqual(log.snapshot().pending,[]);
});

test("问某件事的时间不增加办理要求，仍保留另一个独立问题",async()=>{
  const {turn,log}=harness();
  await turn("回电时间呢，还想问下报价？",{context:"提问:时间;提问:价格",verify:"提问:联系;提问:价格",scope:"2"});
  await turn("行。",{context:"无"});
  const {pending}=log.snapshot();
  assert.deepEqual(pending.map(x=>x.field),["时间","价格"]);
  assert.deepEqual(pending[0].about,["联系"]);
  assert.equal(log.delivered(log.ticket(pending[1].id)),true);
  assert.deepEqual(log.snapshot().pending.map(x=>x.field),["时间"]);
});

test("相同的否认，根据坐席话区分争议的动作，不能视为客户授权或已撤销",async()=>{
  for (const action of ["试驾","联系"]) {
    const {say,turn,log}=harness();
    say(21,"我这边安排"+action+"。");
    const r=await turn("我没答应啊。",{context:"纠正:"+action+"=没答应",verify:"无",stance:"否定",action});
    assert.deepEqual(r.recognized,[{field:action,quote:"我没答应啊。",playback:21,status:"review"}]);
    assert.equal(r.changes.length,0);
    assert.equal(log.snapshot().facts.length,0);
  }
});

test("实际岗位终稿后才承接更正，承接完播不交付，也不重复播同一选择",async()=>{
  const skill=createStoreGuide({grounded:true,generate:async stage=>correction("原野","原野S")[stage==="verify"?"context":stage],
    lookup:()=>assert.fail("不得查门店")});
  const {dispatch,state,conversation}=createAgent({skill});
  conversation.observe({id:90,text:"您想看原野。",receipt:"done"});
  await dispatch({type:"partial",speechId:1,text:"原野S"});
  assert.ok(!state.current);
  await dispatch({type:"final",speechId:1,text:"我说的是原野S。"});
  const {id,kind,text}=state.current;
  assert.equal(kind,"acknowledge");
  assert.match(text,/原野S/);
  dispatch({type:"play",id});
  dispatch({type:"done",id});
  assert.equal(state.delivered.length,0);
  assert.equal(conversation.snapshot().pending.length,1);
  conversation.observe({id:91,text:"原野。",receipt:"done"});
  await dispatch({type:"final",speechId:2,text:"原野S。"});
  assert.ok(!state.current);
  dispatch({type:"hangup"});
  assert.equal(conversation.snapshot().pending.length,1);
});

test("模型返回非法字段先恢复，失败不能留下半条修订，重试只登记一次",async()=>{
  let attempt=0;
  const skill=createStoreGuide({grounded:true,generate:async stage=>
    stage==="prior" && !attempt++?"未经许可":correction("原野","远山")[stage==="verify"?"context":stage],
    lookup:()=>assert.fail("不得查门店")});
  const {dispatch,state,conversation}=createAgent({skill});
  conversation.observe({id:90,text:"给您说说原野。",receipt:"done"});
  await dispatch({type:"final",speechId:2,text:"我说的是远山。"});
  assert.equal(state.current.kind,"recovery");
  assert.deepEqual(conversation.snapshot().facts,[]);
  const {id}=state.current;
  dispatch({type:"play",id});
  dispatch({type:"done",id});
  await dispatch({type:"retry",speechId:2});
  assert.equal(state.current.kind,"acknowledge");
  assert.equal(state.unresolved.length,0);
  assert.equal(conversation.snapshot().pending.length,1);
  assert.deepEqual(conversation.snapshot().unprocessed,[]);
});
