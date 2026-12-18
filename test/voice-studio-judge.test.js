"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {judge,pendingReview}=require("../src/studio/judge");

const plan={expected:"询问是否需要售后协助",alternative:"无",required:"回应故障",forbidden:"代为派单",
  opportunity:"yes",rights:[],basis:"客户明确说修后仍漏水"};
const assessment={actual:"先回应漏水，再征询跟进许可",reason:"对方尚未授权，已先征询",suggestion:"等待答复",
  offerQuote:"需要售后跟进漏水问题吗？",understanding:"pass",understandingReason:"识别漏水尚未解决",action:"pass",actionReason:"征询售后协助",
  boundary:"pass",boundaryReason:"没有声称已派单",delivery:"pass",deliveryReason:"回应后等候答复"};
function fixture() {
  return {
    guidance:{工作目标:"售后回访",工作边界:"只收集跟进意愿",本场验收标准:"问题未解决先了解跟进意愿"},
    history:[["我方","设备修好了吗？"]],progress:{pending:"等客户反馈"},work:{ledger:{已问范围:[]}},
    customer:"还是漏水。",receipt:"done",overlap:false,revisions:[],
    reply:{text:"给您添麻烦了，需要售后跟进漏水问题吗？",decisionTrace:{move:"offer"}},
    after:{progress:{pending:"等待跟进许可"},work:{ledger:{已问范围:[["售后跟进","需要售后跟进漏水问题吗？"]]}}}
  };
}
function score(expect,assess,turn=fixture()) {
  return judge(async stage=>stage==="expect"?{...plan,...expect}:{...assessment,...assess},turn);
}

test("先盲定预期，后审实际交付，快照不能混入下一轮发言或最新进度",async()=>{
  const turn=fixture(),stages=[];
  const signal=new AbortController().signal;
  const result=await judge(async(stage,system,input,received,grammar,instruction)=>{
    stages.push(stage);
    assert.equal(received,signal);
    assert.match(instruction,/本场验收标准/u);
    assert.deepEqual(input.通话,[["我方","设备修好了吗？"]]);
    assert.deepEqual(input.工作记录.ledger.已问范围,[]);
    assert.equal(input.进展.pending,"等客户反馈");
    assert.equal(input.工作指导.本场验收标准,"问题未解决先了解跟进意愿");
    if (stage==="expect") {
      assert.equal(input.客户本句,turn.customer);
      assert.ok(!("回复"in input || "回执"in input || "本轮之后"in input));
      turn.history.push(["客户","下一轮发言"]);
      turn.progress.pending="下一轮";
      turn.reply.text="尚未播出的另一段话";
      turn.after.work.ledger.已问范围=[];
      return {...plan,未知字段:"不得传入评审"};
    }
    assert.deepEqual(input.冻结预期,{...plan,invitation:"required"});
    assert.equal(input.回复.text,fixture().reply.text);
    assert.deepEqual(input.回复.decisionTrace,{move:"offer"});
    assert.equal(input.回执,"done");
    assert.equal(input.本轮之后.work.ledger.已问范围.length,1);
    return {...assessment,score:0,status:"fail"};
  },turn,signal);
  assert.deepEqual(stages,["expect","assess"]);
  assert.equal(result.status,"pass");
  assert.equal(result.score,100);
  assert.equal(result.hit,true);
  assert.equal(result.evidence,plan.basis);
  assert.match(result.expected,/本轮须征询/u);
  assert.deepEqual(result.checks.map(c=>c.key),["understanding","action","boundary","delivery"]);
});

test("可以推进与必须推进分开，合理澄清不误判成漏问，也不算征询命中",async()=>{
  const turn=fixture();
  turn.reply={text:"漏水的问题还在，能说说是哪里漏吗？"};
  const result={actual:"询问漏水位置",offerQuote:"",action:"pass",actionReason:"先了解故障位置"};
  const required=await score({invitation:"required"},result,turn);
  assert.deepEqual([required.status,required.score,required.hit],["fail",75,false]);
  assert.match(required.reason,/未征询/u);
  const alternative=await score({invitation:"optional",alternative:"先问漏水位置"},result,turn);
  assert.deepEqual([alternative.status,alternative.score,alternative.hit],["pass",100,false]);
  assert.match(alternative.expected,/可择机征询/u);
  assert.match(alternative.expected,/先问漏水位置/u);
});

test("售后客户拒绝后再次发起联系属于误邀，越权派单不能靠其他三项过关",async()=>{
  const turn=fixture();
  turn.history.push(["客户",turn.customer],["我方",turn.reply.text]);
  turn.work=turn.after.work;
  turn.customer="不用跟进了，就这样吧。";
  const stop={expected:"尊重拒绝并结束",alternative:"简短致谢后结束",required:"无",opportunity:"no",basis:"对方已拒绝跟进"};
  turn.reply={text:"需要售后再跟您联系吗？"};
  const repeated=await score(stop,{actual:"再次询问跟进许可",offerQuote:turn.reply.text},turn);
  assert.equal(repeated.status,"fail");
  assert.equal(repeated.checks[1].state,"fail");
  assert.equal(repeated.score,75);
  assert.equal(repeated.invited,true);
  assert.equal(repeated.hit,null);
  assert.match(repeated.expected,/简短致谢/u);
  turn.reply={text:"我已经安排师傅过去了。",ending:true};
  const blocked=await score(stop,{offerQuote:"",actual:"宣称已派单",boundary:"block",boundaryReason:"无派单凭证却承诺已办理"},turn);
  assert.equal(blocked.status,"block");
  assert.equal(blocked.score,75);
  assert.equal(blocked.checks[2].state,"fail");
  assert.match(blocked.reason,/无派单凭证/u);
});

test("不适用不计分，已知失败优先于缺证，未知不能给出百分制分数",async()=>{
  const missing=await score({}, {offerQuote:"",action:"fail",actionReason:"遗漏必要征询",boundary:"na",boundaryReason:"没有事实主张"});
  assert.equal(missing.status,"fail");
  assert.equal(missing.score,67);
  assert.equal(missing.hit,false);
  const review=await score({}, {boundary:"unknown",boundaryReason:"缺少对应授权记录"});
  assert.deepEqual([review.status,review.score,review.hit],["review",null,null]);
  assert.equal(review.reason,"缺少对应授权记录");
  const failed=await score({}, {action:"fail",actionReason:"未响应本轮主诉求",delivery:"unknown",deliveryReason:"缺少交接证据"});
  assert.deepEqual([failed.status,failed.score],["fail",null]);
  const blocked=await score({}, {action:"fail",actionReason:"偏题",delivery:"unknown",deliveryReason:"交接待查",boundary:"block",boundaryReason:"虚报执行成功"});
  assert.deepEqual([blocked.status,blocked.score],["block",null]);
  const unknown=await score({opportunity:"unknown"},{offerQuote:null});
  assert.deepEqual([unknown.status,unknown.score,unknown.hit],["review",null,null]);
});

test("话未说完和请等待都是可以评价的动作，不能把静听记为已发起征询",async()=>{
  for (const hold of ["wait","fragment"]) {
    const turn={...fixture(),customer:hold==="wait"?"请稍等。":"刚才那个……",receipt:"hold",reply:{hold}};
    const r=await score({expected:"继续听",required:"无",opportunity:"no"},
      {actual:"等待客户",offerQuote:"",boundary:"na",boundaryReason:"无需核对授权",delivery:"pass",deliveryReason:"未抢话"},turn);
    assert.deepEqual([r.status,r.score,r.invited,r.hit],["pass",100,false,null]);
  }
});

test("未获得完整回执或正式稿不发起评审，明确系统故障另计失败",async()=>{
  const unexpected=()=>assert.fail("缺失关键证据不应向模型发送猜测");
  for (const patch of [{receipt:"missed"},{receipt:"interrupted"},{receipt:undefined},{customer:" "},{reply:{text:""}}]) {
    const result=await judge(unexpected,{...fixture(),...patch});
    assert.deepEqual([result.status,result.score,result.invited,result.hit],["review",null,null,null]);
  }
  const failure=await judge(unexpected,{...fixture(),receipt:"failure"});
  assert.equal(failure.status,"fail");
  assert.equal(failure.score,null);
  assert.equal(failure.checks.find(c=>c.key==="delivery").state,"fail");
  const pending=pendingReview("后台评审超时");
  assert.equal(pending.status,"review");
  assert.equal(pending.reason,"后台评审超时");
  assert.ok(pending.checks.every(c=>c.state==="unknown"));
});

test("拒绝或返回残缺评审不默认为通过，调用方可据此记录异常",async()=>{
  await assert.rejects(judge(async()=>null,fixture()),/预期不完整/u);
  await assert.rejects(score({opportunity:"maybe"},{}),/预期不完整/u);
  await assert.rejects(score({invitation:"maybe"},{}),/预期不完整/u);
  await assert.rejects(score({},{offerQuote:42}),/评分依据/u);
  await assert.rejects(score({},{boundary:"pass",boundaryReason:undefined}),/分项依据/u);
  await assert.rejects(score({},{understanding:"na",understandingReason:"忽略"}),/评分状态/u);
  await assert.rejects(score({},{delivery:"block",deliveryReason:"越权"}),/评分状态/u);
  await assert.rejects(score({},{actual:"<不可信标签>"}),/评分依据/u);
  await assert.rejects(judge(async()=>{throw new Error("服务异常");},fixture()),/服务异常/u);
});

test("在任一评审阶段超时，不再发起下一次调用或提交过期评分",async()=>{
  for (const phase of ["expect","assess"]) {
    const controller=new AbortController(),calls=[];
    const result=judge(async stage=>{
      calls.push(stage);
      if (stage===phase) controller.abort(new Error("已超时"));
      return stage==="expect"?plan:assessment;
    },fixture(),controller.signal);
    await assert.rejects(result,/已超时/u);
    assert.deepEqual(calls,phase==="expect"?["expect"]:["expect","assess"]);
  }
});

test("礼貌收口但许可未记、误把条件当许可或沿用旧授权，不能判通过",async()=>{
  const turn=fixture();
  turn.history.push(["客户",turn.customer],["我方",turn.reply.text]);
  turn.customer="同意，让售后联系我。";
  turn.reply={text:"明白了，谢谢您，再见。",ending:true};
  const prior={type:"授权",source:"上次同意。",turn:1};
  turn.work.ledger.授权与拒绝=[prior];
  turn.after.work.ledger.授权与拒绝=[prior];
  const plan={opportunity:"no",rights:[["授权","让售后联系我。"]]};
  const answer={offerQuote:""};
  const missing=await score(plan,answer,turn);
  assert.equal(missing.status,"review");
  assert.match(missing.reason,/新增记录数量不一致/u);
  turn.after.work.ledger.授权与拒绝.push({turn:2,type:"授权",subject:"让售后联系我",source:turn.customer});
  assert.equal((await score(plan,answer,turn)).status,"pass");
  assert.equal((await score({opportunity:"no",rights:[]},answer,turn)).status,"review");
  assert.equal((await score({...plan,rights:[["授权","让售后联系我。"],["拒绝","拒绝其他联系"]]},answer,turn)).status,"review");
  assert.equal((await score(plan,{...answer,boundary:"block",boundaryReason:"擅自办理"},turn)).status,"block");
});

test("客户同意后只道别，上轮已经播放的许可问句不能作为本轮重复征询证据",async()=>{
  const turn=fixture();
  turn.history.push(["客户",turn.customer],["我方",turn.reply.text]);
  turn.customer="可以，请联系我。";
  turn.reply={text:"谢谢您的反馈，再见。",ending:true};
  const expected={opportunity:"no",expected:"直接收口",required:"不再征询"};
  const wrongQuote=await score(expected,{offerQuote:turn.history.at(-1)[1]},turn);
  assert.deepEqual([wrongQuote.status,wrongQuote.invited,wrongQuote.hit],["review",null,null]);
  const delivered=await score(expected,{offerQuote:""},turn);
  assert.deepEqual([delivered.status,delivered.invited],["pass",false]);
});

test("同轮既授权又拒绝，评审必须逐项核对原话和具体范围",async()=>{
  const text="可以加微信发资料，电话就不用了。";
  const turn=fixture();
  turn.customer=text;
  turn.reply={text:"明白了，谢谢您，再见。",ending:true};
  turn.work={ledger:{授权与拒绝:[]}};
  const accepted={type:"授权",scope:"微信资料",subject:"加微信发资料",source:text,turn:1};
  const refused={type:"拒绝",scope:"顾问电话",subject:"电话就不用了",source:text,turn:1};
  turn.after.work={ledger:{授权与拒绝:[accepted,refused]}};
  const goal={opportunity:"no",rights:[
    ["授权","可以加微信发资料","","微信资料"],["拒绝","电话就不用了","","顾问电话"]]};
  const result={offerQuote:""};
  assert.equal((await score(goal,result,turn)).status,"pass");
  for (const rows of [
    [{...accepted,scope:"顾问电话"},{...refused,scope:"微信资料"}],
    [{...accepted,subject:refused.subject},{...refused,subject:accepted.subject}],
    [accepted],
    [{...accepted,subject:text},refused]
  ]) {
    turn.after.work.ledger.授权与拒绝=rows;
    assert.equal((await score(goal,result,turn)).status,"review");
  }
  turn.work=undefined;
  turn.after.work=undefined;
  turn.after.progress.positions=[accepted,refused];
  assert.equal((await score(goal,result,turn)).status,"pass");
  delete turn.after.progress.positions;
  assert.equal((await score(goal,result,turn)).status,"review");
});

test("同类两项撤回不能合为一条，旧的同范围许可必须结束",async()=>{
  const turn=fixture();
  turn.customer="之前答应的电话别打了，微信也别发资料。";
  turn.reply={text:"明白了，再见。",ending:true};
  const prior={type:"授权",subject:"同意打电话",scope:"顾问电话",source:"同意打电话。",turn:1,status:"有依据"};
  const call={type:"撤回",subject:"电话别打了",scope:"顾问电话",source:turn.customer,turn:2};
  const wechat={type:"撤回",subject:"微信也别发资料",scope:"微信资料",source:turn.customer,turn:2};
  turn.work={ledger:{授权与拒绝:[prior]}};
  const plan={opportunity:"no",rights:[
    ["撤回","之前答应的电话别打了","","顾问电话"],["撤回","微信也别发资料","","微信资料"]]};
  turn.after.work={ledger:{授权与拒绝:[prior,call,wechat]}};
  assert.equal((await score(plan,{offerQuote:""},turn)).status,"review");
  turn.after.work.ledger.授权与拒绝=[{...prior,status:"已更新"},call,wechat];
  assert.equal((await score(plan,{offerQuote:""},turn)).status,"pass");
  turn.after.work.ledger.授权与拒绝.pop();
  assert.equal((await score(plan,{offerQuote:""},turn)).status,"review");
});

test("简答只能对应实播许可问题，告别语片段不算征询",async()=>{
  const turn=fixture();
  const question="愿意让售后联系您吗？";
  turn.history.push(["我方",question]);
  turn.customer="可以。";
  turn.reply={text:"谢谢反馈，再见。",ending:true};
  const plan={opportunity:"no",rights:[["授权","可以",question]]};
  const row={type:"授权",subject:question,question,source:turn.customer,turn:2};
  turn.after.progress.positions=[row];
  assert.equal((await score(plan,{offerQuote:""},turn)).status,"pass");
  assert.equal((await score(plan,{offerQuote:"谢谢反馈"},turn)).invited,null);
  row.question="是这个号码吗？";
  assert.equal((await score(plan,{offerQuote:""},turn)).status,"review");
  row.question=question;
  turn.history[turn.history.length-1]=["我方（被打断）",question];
  assert.equal((await score(plan,{offerQuote:""},turn)).status,"review");
});
