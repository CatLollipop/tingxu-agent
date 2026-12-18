"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {promptFor}=require("../src/shared/prompt");
const {defaults,loadScenarios,snapshotOf}=require("../src/studio/settings");
const root=path.resolve(__dirname,"..");
const settings=promptFor(require.resolve("../src/studio/settings"));
const customPath=require.resolve("../src/studio/roles/custom");

test("岗位 YAML 是默认文本的唯一来源，换用运营草稿不会改写岗位或系统协议",()=>{
  const scenarios=loadScenarios(null);
  for (const role of scenarios) {
    const prompt=promptFor(require.resolve("../src/studio/roles/"+role.id));
    for(const [key,text] of Object.entries({...role.brief,...role.materials})) {
      if(key!=="revision") assert.equal(text,prompt(key,{allowEmpty:true}));
    }
    const override="只了解通勤情况";
    const draft={scenarioId:role.id,brief:{...role.brief,goal:override},materials:role.materials,behavior:defaults};
    const snapshot=snapshotOf(scenarios,draft);
    assert.equal(snapshot.guidance.工作目标,override);
    assert.equal(snapshot.guidance.称谓依据.说明,settings("identity"));
    assert.equal(role.brief.goal,prompt("goal"));
    assert.notEqual(role.brief.goal,override);
  }
});

test("加载器拒绝越界路径，空文本仅允许显式声明的可选字段，缺失键仍会报错",()=>{
  for (const owner of ["../roles/01-outbound",path.resolve(root,"../other.js"),__filename,customPath+"/../other.js",customPath+".yaml"])
    assert.throws(()=>promptFor(owner),/模块路径/);
  const read=promptFor(customPath);
  assert.throws(()=>read("missing",{allowEmpty:true}),/custom.yaml.*missing/);
  assert.throws(()=>read("examples"),/custom.yaml.*examples/);
  assert.equal(read("examples",{allowEmpty:true}),"");
});

test("多行原样读取，进程内不因文件变化串稿，重复键和非字符串配置不能悄悄生效",t=>{
  const id=require.resolve("../src/shared/prompt");
  const original=require.cache[id];
  t.after(()=>{require.cache[id]=original;});
  const open=fs.readFileSync;
  let raw="content: |-\n  第一行\n  {{变量}}：# 原文\n",reads=0;
  t.mock.method(fs,"readFileSync",(file,...args)=>{
    if (typeof file==="string" && path.basename(file)==="unit-prompt.yaml") {
      reads++;
      return raw;
    }
    return open(file,...args);
  });
  const owner=path.resolve(root,"src/agent/unit-prompt.js");
  const fresh=()=>{
    delete require.cache[id];
    return require(id).promptFor;
  };
  const bind=fresh();
  assert.equal(bind(owner)("content"),"第一行\n{{变量}}：# 原文");
  raw="content: 其他\n";
  assert.equal(bind(owner)("content"),"第一行\n{{变量}}：# 原文");
  assert.equal(reads,1);
  assert.equal(bind(path.resolve(root,"src/studio/unit-prompt.js"))("content"),"其他");
  assert.equal(fresh()(owner)("content"),"其他");
  for (raw of ["content: 甲\ncontent: 乙","content: 2","content: [动作]","content: true","content: null","- 空表"]) {
    assert.throws(()=>fresh()(owner)("content"),/unit-prompt.yaml/);
  }
});
