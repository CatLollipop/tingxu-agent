"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {createAgent}=require("../src/replay/agent.js");
const {createStoreGuide}=require("../src/replay/store-guide.js");

const basic={id:"basic",field:"优惠",online:true,from:0,until:Number.MAX_SAFE_INTEGER,kind:"基础权益",
  question:"基础权益有哪些？",answer:"首年享一次免费保养。"};
function setup(materials=[],scope={}) {
  let mock,source=0;
  const calls=[];
  const skill=createStoreGuide({responsibilities:true,prepare:false,materials,scope,
    lookup:async city=>[{id:"demo",city,name:"青屿店",district:"海湾",address:"四季街一号"}],
    generate:async(stage,_,input)=>{
      calls.push({stage,input});
      if (stage==="verify" && !mock.verify) return mock.context;
      if (stage==="service" && !mock.service) return "其他";
      if (stage==="visit" && !mock.visit) return "咨询";
      if (stage==="role" && !mock.role) return "询问";
      assert.ok(Object.hasOwn(mock,stage),stage);
      return mock[stage];
    }});
  const {conversation:log,dispatch,state}=createAgent({skill});
  const turn=async(text,responses)=>{
    mock=responses;
    await dispatch({type:"final",speechId:++source,text});
    return state.current;
  };
  const observe=(id,text,receipt="done")=>log.observe({id,text,receipt});
  const play=async(c,done=true)=>{
    await dispatch({type:"play",id:c.id});
    if (done) await dispatch({type:"done",id:c.id});
  };
  return {dispatch,log,observe,turn,play,calls};
}

test("同一句反问，核对预约属于客户，质疑营业规定只记待核，不混写个人条件",async()=>{
  for (const owner of ["客户","外部"]) {
    const {log,observe,turn}=setup();
    observe(91,owner==="客户"?"您约了上午十点？":"周日是上午十点开门。");
    await turn("不是九点吗？",{context:"纠正:时间=九点",side:"事实",owner,mention:"十点"});
    const state=log.snapshot();
    assert.equal(state.updates[0].reading.side,owner==="客户"?"需求":"事实");
    assert.equal(state.ledger.claims.length,owner==="客户"?0:1);
    assert.equal(state.fields.length,owner==="客户"?1:0);
  }
});

test("同题中区分推荐、用车条件和独立事实核对，口头改口不作证明",async()=>{
  const {log,observe,turn,play}=setup();
  await turn("推荐一款吧。",{context:"提问:车型",role:"推荐"});
  observe(21,"平时全家坐吧？","interrupted");
  await turn("不是全家，是自己。",{context:"纠正:车型=自己",side:"条件",values:"全家/自己"});
  observe(22,"可以考虑这台。");
  await turn("不考虑，展览获奖的是哪款？",{context:"纠正:车型=展览获奖的是哪款？",
    verify:"提问:车型;纠正:车型=展览获奖",side:"问题",question:"展览获奖的是哪款？"});
  observe(23,"获奖的是白屿六。");
  const ref=log.ticket(2);
  const answer=await turn("获奖的不是白屿七吗？",{context:"纠正:车型=白屿七",verify:"纠正:车型=白屿七@2",
    side:"事实",owner:"外部",mention:"白屿六",evidence:"回答"});
  assert.doesNotMatch(answer.text,/白屿/);
  assert.equal(log.delivered(ref),false);
  await play(answer);
  observe(24,"我改口了，是白屿七。");
  await turn("好。",{context:"无"});
  const {ledger,facts,pending}=log.snapshot();
  assert.deepEqual(facts,[]);
  assert.equal(ledger.preferences[0].value,"自己");
  assert.equal(ledger.claims[0].prior,"白屿六");
  assert.equal(ledger.claims[0].candidate,"白屿七");
  assert.equal(ledger.claims[0].taskId,2);
  assert.equal(ledger.claims[0].mentionedAgain,24);
  assert.equal(pending.length,2);
  assert.equal(log.delivered(log.ticket(2)),false);
});

test("答复被打断或编号不对应时，争议不能覆盖已有问题",async()=>{
  for (const receipt of ["interrupted","unknown","done"]) {
    const {turn,log,observe}=setup();
    await turn("有多少库存？",{context:"提问:库存"});
    observe(20,"有六台。",receipt);
    await turn("不是八台吗？",{context:"纠正:库存@8=八台",verify:"纠正:库存=八台",side:"事实",owner:"外部",mention:"六台"});
    const {ledger,pending}=log.snapshot();
    assert.equal(pending.length,2);
    assert.equal(ledger.claims[0].link,undefined);
    if (receipt!=="done") assert.equal(ledger.claims[0].prior,undefined);
    assert.equal(pending[0].version,1);
  }
});

test("资料仅在完播后记交付，询问服务和实际办理是两件事",async()=>{
  const {dispatch,turn,log,play,calls}=setup([basic]);
  await dispatch({type:"partial",speechId:1,text:basic.question});
  assert.equal(calls.length,0);
  const a=await turn(basic.question,{context:"提问:优惠"});
  assert.equal(a.text,basic.answer);
  await play(a,false);
  await turn("等一下",{context:"等"});
  await dispatch({type:"done",id:a.id});
  assert.equal(log.snapshot().pending.length,1);
  await play(await turn(basic.question,{context:"提问:优惠"}));
  assert.equal(log.snapshot().pending.length,0);
  assert.deepEqual(log.snapshot().ledger.responses[0].materials,["basic"]);
});

test("跨主题或同主题的多问均保留未获证明的部分，不凭逗号或问号销账",async()=>{
  const {turn,play,log}=setup([basic]);
  const a=await turn("基础权益有哪些？今天能提车吗？",{context:"提问:优惠;提问:交期",materialKind:"待核"});
  assert.ok(a.text.startsWith(basic.answer));
  assert.ok(a.job.guidance.invitation);
  await play(a);
  assert.ok(log.snapshot().pending.some(t=>t.field==="交期"));
  const b=await turn("首年享受什么权益，我肯定能拿补贴吗？",
    {context:"提问:优惠;提问:优惠",materialKind:"基础权益",material:"1"});
  assert.equal(b.job.guidance.invitation,false);
  await play(b);
  assert.ok(log.snapshot().pending.some(t=>t.field==="优惠"));
  assert.deepEqual(log.snapshot().ledger.responses.at(-1).presented,[]);
});

test("未播的邀请不消耗机会，首帧后即使被打断也不重复追问",async()=>{
  const {turn,play,log}=setup();
  const a=await turn("哪天有车？",{context:"提问:库存"});
  assert.ok(a.job.guidance.invitation);
  const b=await turn("那什么时候能提？",{context:"提问:交期"});
  assert.ok(b.job.guidance.invitation);
  await play(b,false);
  const c=await turn("那价格呢？",{context:"提问:价格"});
  assert.equal(c.job.guidance.invitation,false);
  assert.equal(log.snapshot().ledger.responses.length,0);
});

test("客户拒绝到店仍可获得已批准信息，矛盾的同意信号不能新开安排",async()=>{
  const {turn,observe,log}=setup([basic]);
  observe(18,"您来试驾吗？");
  const a=await turn("不想到店，只想问下基础权益。",{context:"提问:优惠",service:"试驾",
    consent:"愿意",visit:"不邀",materialKind:"基础权益",material:"1"});
  assert.equal(a.text,basic.answer);
  assert.equal(log.snapshot().ledger.interest[0].answer,"待核");
  assert.equal(log.snapshot().pending.some(t=>t.reason==="confirmInterest"),false);
  const b=await turn("现在有现车吗？",{context:"提问:库存"});
  assert.equal(b.job.guidance.referral,false);
});

test("明确试驾意向仅追加待确认任务，不授予预约、回电或自动查询权限",async()=>{
  const {turn,observe,log}=setup();
  observe(19,"周末要不要试驾？");
  await turn("行。",{context:"无",service:"试驾",consent:"愿意"});
  await turn("杭州。",{context:"城市=杭州"});
  const {pending,ledger}=log.snapshot();
  assert.equal(pending.length,1);
  assert.equal(pending[0].reason,"confirmInterest");
  assert.equal(ledger.interest[0].candidateLocation.city,"杭州");
  assert.equal(log.delivered(log.ticket(1)),false);
});

test("地址只用目录原文，资料不能越权承诺库存",async()=>{
  const {turn,calls}=setup([{...basic,field:"库存",kind:"官方说明",question:"有货吗？",answer:"保证有货。"}]);
  const a=await turn("有货吗？",{context:"提问:库存"});
  assert.doesNotMatch(a.text,/保证有货/);
  const b=await turn("杭州的店在哪？",{context:"提问:门店;城市=杭州"});
  assert.match(b.text,/青屿店.*四季街一号/);
  assert.equal(calls.some(c=>c.stage==="wording"),false);
});

test("评价本身不是要价，即使两次都报价格也不能主动引导到店",async()=>{
  const {turn,observe,log}=setup([basic]);
  observe(30,"这个是改款后的价位。");
  const a=await turn("感觉有点超预算了。",{context:"提问:价格",visit:"其他",question:"无"});
  assert.ok(!a);
  assert.deepEqual(log.snapshot().pending,[]);
  assert.equal(log.snapshot().updates[0].questionUnclear,true);
});

test("认可客户对自身意愿的纠正不等于同意或实际取消一项服务",async()=>{
  const {turn,log,observe}=setup();
  observe(31,"您之前在看车吧？");
  await turn("是我朋友在看。",{context:"纠正:意向=我朋友在看",side:"条件"});
  assert.equal(log.snapshot().updates[0].reading.side,"需求");
  assert.deepEqual(log.snapshot().pending,[]);
});

test("原本适用的报价在客户修订城市后不再适用，不能靠模型选择旧价",async()=>{
  const scope={vehicle:"菱湖",variant:"入门款",city:"青岛"};
  const price={...basic,id:"price",field:"价格",kind:"落地价",scope,
    question:"这款落地价是多少？",answer:"青岛菱湖入门款的公开落地价为十万元。"};
  const {turn,calls}=setup([price],scope);
  await turn("改成杭州。",{context:"纠正:地点=杭州;城市=杭州"});
  const b=await turn(price.question,{context:"提问:价格"});
  assert.doesNotMatch(b.text,/十万/);
  assert.deepEqual(b.job.guidance.answers,[]);
  assert.equal(calls.some(x=>x.stage==="materialKind"),false);
});

test("模型引用的外部事实原文不符时仍记待核，不能自动采用客户给的数字",async()=>{
  const {turn,log,observe}=setup();
  observe(73,"平时晚上九点打烊。");
  const a=await turn("不是八点吗？",{context:"纠正:时间@2=不是八点吗",verify:"纠正:时间=八点",
    side:"事实",owner:"外部",mention:"九点半"});
  assert.ok(!a);
  const {pending,updates,fields}=log.snapshot();
  assert.ok(updates[0].review);
  assert.equal(pending.length,1);
  assert.equal(pending[0].verify,true);
  assert.equal(updates[0].reading.prior,undefined);
  assert.deepEqual(fields,[]);
});
