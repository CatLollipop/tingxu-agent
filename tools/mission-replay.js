"use strict";
const {createHash}=require("node:crypto");
const {createStoreGuide}=require("../src/replay/store-guide");
const {createAgent}=require("../src/replay/agent");
const example=require("../test/fixtures/mission-model.json");

// 仅复用同一请求的实际返回。改变前文、文法或系统提示后需要重新采集，不能套旧标签。
async function replay({mission,turns},materials=example.materials) {
  let count=0;
  const agent=createAgent({skill:createStoreGuide({unified:true,mission,materials,prepare:false,
    lookup:async()=>[],recover:false,
    async generate(stage,system,input,signal,grammar) {
      const hash=createHash("sha256").update(JSON.stringify([stage,system,input,grammar])).digest("hex");
      const entry=turns[count++];
      if (!entry || entry.digest!==hash) throw Error("第 "+count+" 轮模型请求不匹配，停止离线演示");
      return entry.raw;
    }})});
  const rows=[];
  for (const [i,{text}] of turns.entries()) {
    await agent.dispatch({type:"final",speechId:i+1,text});
    if (count!==i+1) throw Error("本轮没有对应的模型请求");
    const r=agent.state.current;
    if (r?.kind==="recovery") throw Error("模型返回未通过语义校验");
    if (r) {
      agent.dispatch({type:"play",id:r.id});
      agent.dispatch({type:"done",id:r.id});
    }
    rows.push({text,reply:r?.text,mission:agent.conversation.snapshot().ledger.mission});
  }
  agent.dispatch({type:"hangup"});
  return rows;
}
module.exports={replay};
if (require.main===module) (async()=>{
  console.log("虚构对练 · "+example.model+" 本机输出回放 · 模拟完播 · 不计入业务业绩");
  for (const [i,call] of example.cases.entries()) {
    const rows=await replay(call);
    console.log("\n第 "+(i+1)+" 通　"+call.mission.goal+"邀约　授权　"+(Object.keys(call.mission.moves).join("、")||"只答资料"));
    for (const r of rows) console.log("  客户　"+r.text+"\n  听序　"+(r.reply||"（未出声）"));
    const {presented,interest,stop}=rows.at(-1).mission;
    console.log("  本通　"+(interest?.withdrawnAt?"意向已撤回":interest?.review?"意向待核":
      interest?"有意向，尚未办理":presented?"播过邀请，未确认":"没有完整邀约")+(stop?"，停止推介":""));
  }
})().catch(e=>{console.error(e.message);process.exitCode=1;});
