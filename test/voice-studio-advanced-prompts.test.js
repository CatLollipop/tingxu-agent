"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {mkdtempSync,readdirSync,readFileSync,rmSync,statSync}=require("node:fs");
const {tmpdir}=require("node:os");
const {join}=require("node:path");
const {createAdvancedPrompts,ruleLimit}=require("../src/studio/advanced-prompts");

function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),"tingxu-advanced-test-"));
  const open=()=>createAdvancedPrompts({directory,roleIds:["outbound","callback"],moduleIds:["reply","decision"]});
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  return {directory,store:open(),open};
}

const status=code=>({statusCode:code});

test("仅可写现有岗位和开放模块",t=>{
  const {store}=fixture(t);
  assert.throws(()=>store.read("../outbound"),status(404));
  assert.throws(()=>store.save("outbound",{generation:0,rules:{protocol:"不可修改"}}),status(400));
  assert.throws(()=>store.save("outbound",{generation:0,rules:{reply:"大".repeat(ruleLimit+1)}}),status(400));
  assert.throws(()=>store.save("outbound",{generation:0,rules:{reply:"不合法\u0000"}}),status(400));
});

test("草稿、两版试跑、启用和回退独立保存，旧通仍持有原版岗位规则",t=>{
  const {store,open,directory}=fixture(t);
  const original=store.snapshot("outbound");
  const saved=store.save("outbound",{generation:0,rules:{reply:" 先核对客户当前问题 ",decision:" "}});
  assert.equal(original.id,"default");
  assert.deepEqual(original.rules,{});
  assert.equal(saved.active.id,"default");
  assert.deepEqual(saved.draft.rules,{reply:"先核对客户当前问题"});
  assert.equal(store.snapshot("callback").id,"default");
  assert.throws(()=>store.activate("outbound",{generation:saved.generation,confirmed:true}),status(409));
  const trial=store.beginTrial("outbound",{generation:saved.generation});
  assert.equal(trial.active,original);
  assert.equal(trial.draft,saved.draft);
  assert.throws(()=>store.finishTrial("callback",trial),status(409));
  assert.throws(()=>store.finishTrial("outbound",{...trial,trialId:"不存在"}),status(409));
  const ready=store.finishTrial("outbound",trial);
  assert.equal(ready.trialReady,true);
  assert.equal(open().read("outbound").trialReady,true);
  assert.throws(()=>store.activate("outbound",{generation:ready.generation}),status(400));
  assert.throws(()=>store.finishTrial("outbound",trial),status(409));
  const activated=store.activate("outbound",{generation:ready.generation,confirmed:true});
  assert.equal(activated.active,saved.draft);
  assert.equal(activated.draft,null);
  assert.equal(activated.history[0].action,"activate");
  assert.equal(Object.isFrozen(activated.active.rules),true);
  const nextDraft=store.save("outbound",{generation:activated.generation,rules:{reply:"继续核对证据"}});
  const restored=store.rollback("outbound",{generation:nextDraft.generation,versionId:"default",confirmed:true});
  assert.equal(restored.active,original);
  assert.equal(restored.draft,nextDraft.draft);
  assert.equal(restored.trialReady,false);
  assert.equal(restored.history[0].action,"rollback");
  assert.deepEqual(open().read("outbound"),restored);
  assert.equal(activated.active.rules.reply,"先核对客户当前问题");
  const files=readdirSync(join(directory,"outbound"));
  assert.equal(files.length,restored.generation);
  for (const name of files) {
    const path=join(directory,"outbound",name);
    assert.equal(statSync(path).mode&0o777,0o600);
    assert.doesNotMatch(readFileSync(path,"utf8"),/trialId|transcript|pcm/);
  }
});

test("试跑绑定岗位、启用版本和当前草稿，另一个编辑窗口保存后不能启用旧结果",t=>{
  const {store,open}=fixture(t);
  const first=store.save("outbound",{generation:0,rules:{reply:"第一版"}});
  const trial=store.beginTrial("outbound",{generation:first.generation});
  const editor=open();
  const changed=editor.save("outbound",{generation:first.generation,rules:{reply:"重新调整"}});
  assert.throws(()=>store.finishTrial("outbound",trial),status(409));
  assert.throws(()=>store.save("outbound",{generation:first.generation,rules:{reply:"过期修改"}}),status(409));
  assert.throws(()=>store.activate("outbound",{generation:changed.generation,confirmed:true}),status(409));
  const cancellation=store.beginTrial("outbound",{generation:changed.generation});
  store.cancelTrial(cancellation.trialId);
  assert.throws(()=>store.finishTrial("outbound",cancellation),status(409));
  assert.equal(store.read("outbound").active.id,"default");
  assert.equal(store.read("outbound").draft.rules.reply,"重新调整");
  const restored=store.save("outbound",{generation:changed.generation,rules:{}});
  assert.equal(open().read("outbound").draft,null);
  assert.equal(restored.trialReady,false);
});
