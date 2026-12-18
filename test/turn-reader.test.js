"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {createAgent}=require("../src/replay/agent.js");
const {createStoreGuide}=require("../src/replay/store-guide.js");
const {createConversation}=require("../src/replay/conversation.js");

const base={id:"free",online:true,from:0,until:Number.MAX_SAFE_INTEGER,field:"优惠",kind:"基础权益",
  question:"首保有什么权益？",answer:"首保免工时费。"};
const price={...base,id:"list",field:"价格",kind:"指导价",scope:{vehicle:"云舟"},
  question:"云舟指导价是多少？",answer:"云舟指导价八万元。"};
function setup(materials=[],scope={}) {
  let raw,seq=0;
  const calls=[];
  const skill=createStoreGuide({unified:true,prepare:false,materials,scope,
    lookup:async city=>[{id:"demo",city,name:"青屿店",district:"海湾",address:"四季街一号"}],
    generate:async(stage,system,input,signal,grammar)=>{
      assert.equal(stage,"unified");
      assert.match(grammar,/^root ::= /);
      calls.push(input);
      return raw;
    }});
  const {conversation:log,state,dispatch}=createAgent({skill});
  const observe=(id,text,receipt="done")=>log.observe({id,text,receipt});
  const turn=async(text,action)=>{
    raw=action;
    await dispatch({type:"final",speechId:++seq,text});
    assert.equal(calls.length,seq);
    return state.current;
  };
  return {log,turn,observe,calls,dispatch};
}

test("先点选后改口，大类补充不覆盖款型，数字后缀与事实争议相互隔离",async()=>{
  const {turn,observe,log}=setup();
  observe(20,"您看旅行车还是轿跑？");
  assert.equal(await turn("旅行车。","选中:类别=旅行车"),null);
  assert.equal(log.snapshot().pending.length,0);
  observe(21,"那介绍一下星野。");
  await turn("我想改看云舟3。","纠正:车系=云舟/星野");
  observe(22,"旅行车对吧？","interrupted");
  await turn("不，轿跑。","纠正:类别=轿跑/旅行车");
  const s=log.snapshot();
  assert.deepEqual(s.ledger.focus,{类别:"轿跑",车系:"云舟3"});
  assert.equal(s.facts[0].excluded[0].value,"星野");
  assert.equal(s.pending.filter(t=>t.field==="车型").length,1);
  observe(24,"那主要在哪种场景用？");
  const q=await turn("给我推荐个舒适版。","提问:车型");
  assert.equal(q.job.guidance.invitation,true);
  observe(23,"获奖的是海星。");
  await turn("获奖的不是流光吗？","质疑:车型=流光/海星");
  const v=log.snapshot();
  assert.equal(v.ledger.claims[0].candidate,"流光");
  assert.equal(v.ledger.focus.车系,"云舟3");
  assert.ok(v.pending.some(t=>t.verify));
});

test("拒绝到店仍答客户问题，不追加邀约，单纯补充城市不会创建另一个问题",async()=>{
  const {turn,log}=setup();
  const reply=await turn("我不方便去店里，交车要多久？","提问:提车时间");
  assert.equal(reply.job.guidance.invitation,false);
  await turn("我在广州。","提问:库存");
  assert.deepEqual(log.snapshot().pending.map(t=>t.field),["交期"]);
});

test("信息不足只澄清，不抹掉问题。明确咨询可引导，播过一次就不再次邀约",async()=>{
  const {turn,log,dispatch}=setup();
  const clarify=await turn("有什么优惠？","澄清:优惠");
  assert.equal(clarify.kind,"acknowledge");
  const first=await turn("我是说云舟这款优惠。","提问:优惠");
  assert.equal(first.job.guidance.invitation,true);
  await dispatch({type:"play",id:first.id});
  const next=await turn("提车要多久？","提问:提车时间");
  assert.equal(next.job.guidance.invitation,false);
  assert.ok(log.snapshot().pending.some(t=>t.field==="优惠"));
});

test("上一句被截断，回应不代表答应安排，不能绑定确定服务",async()=>{
  const {turn,observe,log}=setup();
  observe(33,"周末要不要来试驾？","interrupted");
  await turn("行。","接受:试驾");
  assert.equal(log.snapshot().ledger.interest[0].answer,"待核");
  assert.equal(log.snapshot().pending.length,0);
});

test("整题唯一命中仍需完播，型号切换后旧报价不可复用",async()=>{
  const {turn,dispatch,log,calls}=setup([base,price],price.scope);
  const r=await turn(base.question,"回答");
  assert.equal(r.text,base.answer);
  assert.ok(!JSON.stringify(calls[0]).includes(price.answer));
  assert.equal(log.snapshot().pending.length,1);
  await dispatch({type:"play",id:r.id});
  assert.equal(log.snapshot().pending.length,1);
  await dispatch({type:"done",id:r.id});
  assert.equal(log.snapshot().pending.length,0);
  await turn("我看星野。","选中:车系=星野");
  const q=await turn(price.question,"提问:价格#2");
  assert.ok(!q?.text.includes(price.answer));
  assert.ok(!calls[2].资料.some(a=>a.includes(price.question)));
});

test("模型不能靠编号用指导价答落地价，否定词和不存在的摘录不能写入事实",async()=>{
  const {turn,log,observe}=setup([price],price.scope);
  const q=await turn("我落地要多少？","提问:价格#1");
  assert.deepEqual(q.job.guidance.answers,[]);
  observe(91,"您说的是云舟？");
  await turn("我没说星野。","纠正:车系=星野/云舟");
  await turn("我考虑一下。","纠正:车系=星野/云舟");
  assert.ok(!log.snapshot().facts.some(f=>f.want));
  assert.ok(log.snapshot().updates.at(-1).review);
});

test("同一句反问区分征询个人时间和纠正营业事实，都不能确认预约",async()=>{
  for (const external of [true,false]) {
    const {turn,observe,log}=setup();
    observe(17,external?"周日四点关门。":"您想约四点？");
    await turn("不是三点吗？",external?"质疑:营业=三点/四点":"质疑:预约时间=三点/四点");
    const s=log.snapshot();
    assert.equal(s.updates[0].reading.side,external?"事实":"需求");
    assert.equal(s.ledger.claims.length,Number(external));
    assert.equal(s.ledger.interest.length,0);
    assert.equal(s.fields.length,0);
  }
});

test("客户质疑此前行为应留来源问题，不编造记录或引导门店",async()=>{
  const {turn,observe,log}=setup();
  observe(20,"您之前登记过咨询。");
  const answer=await turn("我何时填过表？","质疑:关注记录");
  const s=log.snapshot();
  assert.equal(s.updates[0].reading.side,"事实");
  assert.ok(s.pending.some(t=>t.field==="来源"));
  assert.ok(!answer.job?.guidance?.invitation);
});

test("打断中的孤立复述不覆盖先前条件，明确补充后可继续修订",async()=>{
  const {turn,observe,log}=setup();
  observe(21,"您问哪款？");
  await turn("云舟。","选中:车系=云舟");
  observe(22,"这辆海星的参数是……","interrupted");
  await turn("海心。","纠正:车系=海心/海星");
  assert.equal(log.snapshot().ledger.focus.车系,"云舟");
  assert.equal(log.snapshot().updates.at(-1).review,true);
  await turn("改看星野吧。","纠正:车系=星野/海星");
  assert.equal(log.snapshot().ledger.focus.车系,"星野");
  assert.equal(log.snapshot().facts[0].excluded.length,0);
});

test("多问中只有一项可答，资料编号不能串到另一问，也不能销掉待核项",async()=>{
  const {turn,log,dispatch}=setup([base]);
  const reply=await turn("第一次保养有什么福利？能保证我拿到地方补贴吗？","提问:优惠#1;提问:优惠");
  assert.equal(reply.job.guidance.answers.length,1);
  assert.equal(reply.job.guidance.answers[0].ticket,undefined);
  await dispatch({type:"play",id:reply.id});
  await dispatch({type:"done",id:reply.id});
  assert.ok(log.snapshot().pending.some(t=>t.field==="优惠"));
});

test("否认购买需求停止推介，仍回答客户主动提出的问题，不转成永久拒接",async()=>{
  const {turn,log}=setup([base]);
  const reply=await turn("只是替同事了解，我自己不打算买。","否认:意向");
  assert.ok(!reply.job?.guidance?.invitation);
  assert.equal(log.snapshot().updates[0].declined,false);
  assert.equal(log.snapshot().updates[0].reading.side,"需求");
  const other=await turn(base.question,"提问:优惠#1");
  assert.equal(other.text,base.answer);
  const unknown=await turn("试驾排到哪天了？","提问:预约时间");
  assert.equal(unknown.job.guidance.invitation,false);
});

test("疑似回答不自动营销，保留未确认问题。正式问句仍可推进",async()=>{
  const {turn,observe,log}=setup();
  observe(3,"您一般在市区还是跑高速？");
  const first=await turn("主要走市区。","提问:配置");
  assert.equal(first,null);
  assert.ok(log.snapshot().pending.some(t=>t.field==="配置"));
  const next=await turn("那它的座椅能加热吗？","提问:配置");
  assert.equal(next.job.guidance.invitation,true);
});

test("无效输出后显式恢复也不重复调用语义模型，保留未处理终稿",async()=>{
  let count=0;
  const c=createConversation({unified:true,generate:async()=>{count++;return "预约成功"}});
  const turn={source:1,text:"我再想想。"};
  await assert.rejects(c.accept(turn),/unified/);
  await assert.rejects(c.accept({...turn,retry:true}),/unified/);
  assert.equal(count,1);
  assert.deepEqual(c.snapshot().unprocessed,[1]);
});
