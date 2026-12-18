"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {readFileSync}=require("node:fs");
const vm=require("node:vm");
const {promptFor}=require("../src/shared/prompt");
const readerPrompt=promptFor(require.resolve("../src/replay/turn-reader"));
const missionPrompt=promptFor(require.resolve("../src/replay/mission"));
const {createMission}=require("../src/replay/mission");
const {createReader}=require("../src/replay/turn-reader");

test("旧版回放只在邀约已播完时注入对应目标，资料与客户原话不参与模板替换",async()=>{
  const customer="请保留 {{goal}} 和 $&";
  const card={field:"优惠",kind:"基础权益",question:"{{goal}} 是什么？"};
  const base=readerPrompt("unified")+"\n"+readerPrompt("materials");
  for (const goal of ["到店","试驾"]) {
    const mission=createMission({goal,moves:{邀约:"您方便吗？"}});
    const request={text:customer,data:{客户本句:customer,背景:{历史:[],未完事项:[]}},
      pending:[],facts:[],ledger:{focus:{},interest:[]},adjacent:true};
    const calls=[];
    const reader=createReader({mission,fields:["优惠"],options:()=>[card],
      generate(stage,system,input) {
        calls.push({system,input});
        return "回答";
      }});
    const guidance={goal,move:"邀约",invitation:true};
    mission.start(guidance,1);
    await reader.read({...request,previous:{id:1,text:"您方便",receipt:"interrupted"}});
    mission.receipt(guidance,1);
    await reader.read({...request,previous:{id:1,text:"您方便吗？",receipt:"done"}});
    assert.equal(calls[0].system,base);
    assert.equal(calls[0].input.刚才邀请的服务,undefined);
    assert.equal(calls[1].input.刚才邀请的服务,goal);
    assert.equal(calls[1].system,base+"\n"+missionPrompt("instruction")+
      readerPrompt("invitation").split("{{goal}}").join(goal));
    assert.equal(calls[1].input.客户本句,customer);
    assert.equal(calls[1].input.资料[0][3],card.question);
    assert.doesNotMatch(calls[1].system,/\{\{goal\}\}|\$&/);
  }
});

test("静态演练页的浏览器脚本仍能在没有 Node、文件系统和 YAML 的环境里运行",()=>{
  const page=vm.createContext({});
  for (const name of ["interpret","agent","scenarios"])
    vm.runInContext(readFileSync(require.resolve("../src/replay/"+name),"utf8"),page);
  const agent=page.Tingxu.createAgent();
  assert.ok(page.TingxuScenarios.length);
  agent.dispatch({type:"hangup"});
  assert.equal(agent.state.ended,true);
});
