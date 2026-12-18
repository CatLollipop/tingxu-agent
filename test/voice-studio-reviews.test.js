"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {setImmediate:flush}=require("node:timers/promises");
const {studioSession}=require("../src/session/studio-session");
const {defaults}=require("../src/studio/settings");
const {providers}=require("../src/services/providers");
const {turnReviews}=require("../src/session/turn-reviews");

const expectation={expected:"问能否协助",alternative:"无",required:"征求许可",forbidden:"承诺完成",
  basis:"客户想解决问题",opportunity:"yes",rights:[]};
const evaluated={actual:"已征询",reason:"符合",suggestion:"等待回应",offerQuote:"需要帮您办理续借吗？",
  understanding:"pass",understandingReason:"理解需求",action:"pass",actionReason:"已征询",boundary:"na",boundaryReason:"无",delivery:"pass",deliveryReason:"等待回应"};
const ok=stage=>stage==="expect"?expectation:evaluated;

function studio(t,{generate=ok,decide,brain:extra={},services={},options={}}={}) {
  const events=[],requests=[],history=[];
  let listener;
  const brain={opening:"上次借的书看完了吗？",behavior:defaults,
    progress:()=>({pending:history.at(-1)?.[1]??""}),
    assessmentContext:()=>structuredClone({guidance:{工作目标:"借阅回访"},history}),
    async decide(text,context) {
      const response=await (decide?decide(text,context):{text:"需要帮您办理续借吗？"});
      history.push(["客户",text]);
      return response;
    },
    played(text,state){if (state==="done") history.push(["我方",text]);},
    ...extra};
  const call=studioSession({openStudio:()=>brain,meter:{estimatedYuan:()=>1},
    async generate(stage,_,input,signal){requests.push({stage,input,signal});return generate(stage,input,signal);},
    async speak(text,signal,emit){emit(Buffer.alloc(10));},
    listen(){return {result:new Promise(resolve=>{listener=resolve;}),stop(){},cancel(){},write(){}};},
    ...services},event=>events.push(event));
  t.after(call.close);
  function send(type,data={}) {call.receive({type,...data});}
  function play(id) {send("play",{id});send("done",{id});}
  const say=(text,inputId=1)=>send("text",{text,inputId});
  const results=()=>events.filter(e=>e.type==="score" && e.result);
  async function dial(playOpening=true) {
    send("dial",{scoring:true,criteria:"根据借阅状态判断",...options});await flush();
    if (playOpening) play(1);
  }
  return {say,play,send,events,requests,results,dial,call,resolve:text=>listener(text)};
}

test("连续对练只按完整回执评分，延迟到达的评审不影响下一答，挂断后收齐最后一轮",async t=>{
  let release;
  const first=new Promise(resolve=>{release=resolve;});
  const s=studio(t,{async generate(stage,input) {
    if (stage==="expect" && input.客户本句==="还没看完") await first;
    return ok(stage);
  },brain:{work:()=>({ledger:{本轮判断:{certainty:"明确",basis:"还没看完"},需求:[{quote:"想续借",status:"有效"}]},
    tasks:[{topic:"还书时间",status:"待答"}]})}});
  await s.dial();
  s.say("还没看完");await flush();
  s.send("done",{id:2});await flush();
  assert.equal(s.requests.length,0);
  s.play(2);await flush();
  assert.equal(s.requests[0].input.工作指导.本场验收标准,"根据借阅状态判断");
  assert.deepEqual(s.requests[0].input.通话,[["我方","上次借的书看完了吗？"]]);
  s.say("想续借",2);await flush();
  s.play(3);s.send("hangup");await flush();
  assert.equal(s.results()[0].turn,2);
  assert.equal(s.events.some(e=>e.type==="scoreEnd"),false);
  release();await flush();
  const event=s.results().at(-1);
  assert.deepEqual([event.turn,event.inputId,event.outputId,event.receipt],[1,1,2,"done"]);
  assert.equal(event.customerState.tasks,"还书时间（待答）");
  assert.equal(event.customerState.basis,"还没看完");
  assert.equal(event.result.status,"pass");
  assert.ok(!JSON.stringify(event).includes("根据借阅状态判断"));
  assert.equal(s.events.at(-1).type,"scoreEnd");
  assert.equal(s.requests.length,4);
});

test("原会话和显式关闭时不触发评审，评分配置不合法可以重新拨号",async t=>{
  for (const scoring of [false,undefined]) {
    const s=studio(t,{options:{scoring}});
    await s.dial();s.say("想续借");await flush();s.play(2);s.send("hangup");await flush();
    assert.equal(s.requests.length,0);
    assert.equal(s.events.some(e=>e.type==="score"),false);
  }
  const bad=studio(t);
  bad.send("dial",{scoring:true,criteria:"字".repeat(1501)});
  assert.equal(bad.events.at(-1).type,"briefError");
  await bad.dial();
  assert.ok(bad.events.some(e=>e.type==="audio"));
});

test("实际打断、静听和结束语期间改口分别处理，不能凭生成稿判通过",async t=>{
  const s=studio(t,{decide:async text=>text==="等等"?{hold:"wait"}:{text:"明白。",ending:text==="不用了"}});
  await s.dial();
  s.say("我想问");await flush();
  s.send("play",{id:2});s.say("等等",2);await flush();await flush();
  assert.equal(s.results()[0].receipt,"interrupted");
  assert.equal(s.results()[0].result.status,"review");
  assert.equal(s.results()[1].receipt,"hold");
  assert.equal(s.requests.length,2);
  s.say("不用了",3);await flush();s.send("play",{id:3});
  s.say("等等",4);s.send("done",{id:3});await flush();
  assert.ok(s.results().some(e=>e.inputId===4 && e.receipt==="missed" && e.customer==="等等"));
  assert.equal(s.results().find(e=>e.turn===3).result.status,"review");
  assert.equal(s.requests.length,2);
  assert.equal(s.events.at(-1).type,"scoreEnd");
});

test("复听只作为差异证据，识别未回就挂断要保留未决发言",async t=>{
  const s=studio(t,{services:{secondAsr:{async decode(){return {status:"ok",text:"不续借"};}}},
    decide:async(_,options)=>{await options.hearing;return {text:"您是想续借还是还书？"};}});
  await s.dial();
  s.send("start",{inputId:3});s.call.receive(Buffer.alloc(1600));s.send("stop",{inputId:3});
  s.resolve("续借");await flush();s.play(2);await flush();
  assert.equal(s.requests[0].input.客户本句,"续借");
  assert.equal(s.requests[0].input.复听核对[0].差异.复听片段,"不续借");
  s.send("start",{inputId:4});s.send("hangup");s.resolve("同意");await flush();
  assert.equal(s.results().at(-1).inputId,4);
  assert.equal(s.results().at(-1).customer,"");
  assert.equal(s.results().at(-1).result.score,null);
});

test("纠正材料绑定失败轮次的原声、决策前快照及实播上下文，文字输入不会冒充录音",async t=>{
  const captured=[];
  const s=studio(t,{options:{scenarioId:"callback",materials:{revision:"callback-1"}},
    services:{correction:{record(clip){captured.push(clip);return "clip-"+captured.length;}}},
    generate(stage,input){
      if (stage==="expect") return expectation;
      return input.客户本句==="借了小说"?evaluated:{...evaluated,action:"fail",actionReason:"应该回应还书问题"};
    },brain:{promptSnapshot:{id:"v5"},captureReplay:()=>({asOf:captured.length})}});
  await s.dial();
  s.say("借了小说");await flush();s.play(2);await flush();
  assert.equal(captured.length,0);
  const voice=Buffer.alloc(3200,5);
  s.send("start",{inputId:2});s.call.receive(voice);s.send("stop",{inputId:2});
  s.resolve("几点可以还书");await flush();s.play(3);await flush();
  const saved=captured[0];
  assert.equal(saved.customer,"几点可以还书");
  assert.equal(saved.dial.materials.revision,"callback-1");
  assert.equal(saved.promptVersion,"v5");
  assert.deepEqual(saved.replayState,{asOf:0});
  assert.equal(saved.context.history.at(-1)[1],"需要帮您办理续借吗？");
  assert.equal(saved.previousAssistant,"需要帮您办理续借吗？");
  assert.deepEqual(saved.pcm,voice);
  assert.equal(saved.receipt,"done");
  assert.equal(s.results().at(-1).correctionId,"clip-1");
  assert.equal(s.results().at(-1).hasAudio,true);
  assert.equal(s.results().at(-1).pcm,undefined);
  s.say("明天可以还书吗",3);await flush();s.play(4);await flush();
  assert.equal(captured[1].pcm,undefined);
  assert.equal(s.results().at(-1).correctionId,"clip-2");
  assert.equal(s.results().at(-1).hasAudio,false);
});

test("保护开场后合并的两段有声终稿按实际顺序保留原声，超限不截断",async t=>{
  const captured=[];
  const s=studio(t,{services:{correction:{record(clip){captured.push(clip);return "clip";}}},
    generate(stage){return stage==="expect"?expectation:{...evaluated,action:"fail",actionReason:"答复偏离"};}});
  await s.dial(false);
  const voice=(id,text,frames)=>{
    s.send("start",{inputId:id});
    for (const frame of frames) s.call.receive(frame);
    s.send("stop",{inputId:id});s.resolve(text);
  };
  const first=Buffer.alloc(1600,1),second=Buffer.alloc(2400,2);
  voice(1,"有书要还",[first]);await flush();
  voice(2,"营业到几点",[second]);await flush();
  s.play(1);await flush();s.play(2);await flush();
  assert.equal(captured[0].customer,"有书要还，营业到几点");
  assert.deepEqual(captured[0].pcm,Buffer.concat([first,second]));
  assert.equal(captured[0].context.openingOverlap,true);
  voice(3,"还有个问题",[Buffer.alloc(385600)]);await flush();s.play(3);await flush();
  assert.equal(captured[1].pcm,undefined);
  assert.equal(s.results().at(-1).hasAudio,false);
});

test("实际播完的拦截兜底可在待复核时纠正，普通待复核只保留评分",async t=>{
  const captured=[];
  const repairRejected={rule:"repair_number_evidence",reason:"答复含未核实的数字。",
    required:{action:"reply"},actual:{text:"公开信息仅供参考。"}};
  const s=studio(t,{services:{correction:{record(clip){captured.push(clip);return "clip-"+captured.length;}}},
    decide:text=>({text:"这点我还没核实清楚。",...(text.includes("费用")?{repairRejected}:null)}),
    generate:stage=>stage==="expect"?{...expectation,opportunity:"no",expected:"回应当前问题"}:{...evaluated,actual:"简短回应",offerQuote:"",
      action:"unknown",actionReason:"本轮需复核"}});
  await s.dial();
  s.say("我想问费用。",1);await flush();s.play(2);await flush();
  assert.equal(s.results().at(-1).result.status,"review");
  assert.equal(s.results().at(-1).correctionId,"clip-1");
  assert.deepEqual(captured[0].replyEvidence.repairRejected,repairRejected);
  s.say("我想问开放时间。",2);await flush();s.play(3);await flush();
  assert.equal(s.results().at(-1).result.status,"review");
  assert.equal(s.results().at(-1).correctionId,undefined);
  assert.equal(captured.length,1);
});

test("评审超时、快照异常或决策核对失败均不能让好听的兜底自动通过",async t=>{
  for (const options of [{generate(){throw new Error("timeout");}},{brain:{assessmentContext(){throw Error();}}},
    {brain:{work(){throw Error();}}},{decide:()=>({text:"谢谢您。",hearing:"error"})}]) {
    const s=studio(t,options);
    await s.dial();s.say("想续借");await flush();s.play(2);await flush();
    assert.equal(s.results()[0].result.status,"review");
    s.say("还有一个问题",2);await flush();
    assert.equal(s.events.filter(e=>e.type==="audio").length,3);
    assert.ok(!s.events.some(e=>e.type==="error"));
  }
});

test("切换岗位或断开连接撤销旧评审，回答失败仍留下失败原因",async t=>{
  const s=studio(t,{generate:(_,input,signal)=>new Promise((resolve,reject)=>{
    signal.addEventListener("abort",()=>reject(signal.reason));
  })});
  await s.dial();s.say("续借");await flush();s.play(2);await flush();
  s.call.close();await flush();
  assert.equal(s.requests[0].signal.aborted,true);
  assert.equal(s.results().length,0);
  const bad=studio(t,{decide(){throw Error();}});
  await bad.dial();bad.say("请续借");await flush();
  assert.equal(bad.results()[0].result.status,"fail");
  assert.equal(bad.results()[0].receipt,"failure");
});

test("评审计入账本，独立使用连接池并可追踪，与主回复不抢连接",async t=>{
  const inputs=[],traces=[],charges=[];
  const s=providers({deepseek:{provider:"deepseek",url:"https://example.invalid/v1",key:"opaque",model:"mock"},
    minimax:{model:"mock"}},{record:(...args)=>charges.push(args)}).withTrace(e=>traces.push(e));
  t.mock.method(global,"fetch",async(url,req)=>{
    inputs.push(req);
    return Response.json({choices:[{finish_reason:"stop",message:{content:"{}"}}]});
  });
  for (const stage of ["dialogue","expect","assess"]) await s.generate(stage,"",{},undefined,null,"标准");
  assert.notEqual(inputs[0].dispatcher,inputs[1].dispatcher);
  assert.equal(inputs[1].dispatcher,inputs[2].dispatcher);
  assert.equal(charges.length,3);
  assert.deepEqual(traces.filter(e=>e.phase==="start").map(e=>e.stage),["dialogue","expect","assess"]);
});

test("评审积压有上限，超额轮次明确留待复核，关闭时撤销付费调用",async()=>{
  const events=[],running=[];
  const hooks=turnReviews({meter:{estimatedYuan:()=>0},generate(stage,_,input,signal){
    running.push(signal);
    return new Promise((resolve,reject)=>signal.addEventListener("abort",()=>reject(signal.reason)));
  }},{assessmentContext:()=>({history:[],guidance:{}}),progress:()=>({})},e=>events.push(e));
  for (let i=1;i<=9;i++) {
    const snapshot=hooks.snapshot([{inputId:i}],"还没决定",[]);
    hooks.finish(hooks.start(snapshot,{text:"您还想了解哪些内容？"},i),"done");
    await flush();
  }
  assert.equal(running.length,2);
  assert.equal(events.filter(e=>e.result).length,1);
  assert.equal(events.at(-1).result.status,"review");
  assert.match(events.at(-1).result.reason,/排队已满/u);
  hooks.close();await flush();
  assert.ok(running.every(signal=>signal.aborted));
  assert.equal(events.filter(e=>e.result).length,1);
});

test("客户续说合并后的评分不重复，不能将已撤销的早期判断计入机会",async t=>{
  const s=studio(t,{decide:async(text,{signal})=>{
    if (text==="我还想") return new Promise((resolve,reject)=>signal.addEventListener("abort",()=>reject(signal.reason)));
    return {text:"那需要我帮您问一下吗？"};
  }});
  await s.dial();
  s.say("我还想",1);await flush();s.say("看另一本",2);await flush();
  s.play(2);await flush();
  assert.deepEqual(s.results().map(e=>[e.turn,e.inputId,e.customer]),[[1,2,"我还想，看另一本"]]);
  assert.equal(s.requests.length,2);
});

test("续说只有轻声时，前一句已确认的原话也须保留待核，不能留下空白评分",async t=>{
  const s=studio(t,{decide:async(text,{signal})=>new Promise((resolve,reject)=>
    signal.addEventListener("abort",()=>reject(signal.reason)))});
  await s.dial();s.say("可以。",1);await flush();
  s.send("start",{inputId:2});
  // 两小段弱声，中间有停顿，模拟第一句未获回复时的低声改口。
  const pcm=Buffer.alloc(1520*16);
  let seed=33;
  for (const [offset,duration] of [[200,320],[720,160]]) {
    for (let i=0;i<duration*8;i++)
      pcm.writeInt16LE(Math.round(300*(Math.sin(i*(.09+.000009*i))*(1+.22*Math.sin(i*.004))+
        .4*((seed=seed*16807%2147483647)/2147483647-.5))),(offset*8+i)*2);
  }
  s.call.receive(pcm);s.send("stop",{inputId:2});s.resolve("");await flush();
  assert.deepEqual(s.results().map(e=>[e.inputId,e.customer,e.result.status]),[[1,"可以。","review"],[2,"","review"]]);
  assert.equal(s.requests.length,0);
});
