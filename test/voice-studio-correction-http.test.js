"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const {once}=require("node:events");
const {mkdtempSync,rmSync}=require("node:fs");
const {tmpdir}=require("node:os");
const {join}=require("node:path");
const {WebSocket}=require("ws");
const {createAdvancedPrompts}=require("../src/studio/advanced-prompts");
const {loadScenarios,defaults}=require("../src/studio/settings");
const {modules}=require("../src/studio/prompt-modules");
const {serverFor}=require("../tools/voice-lab/server");

test("纠正失败轮使用原声和独立反例，保持当时实播、新接通启用并可回退",{timeout:10000},async t=>{
  const directory=mkdtempSync(join(tmpdir(),"tingxu-turn-correction-"));
  const scenarios=loadScenarios(null,directory),role=scenarios[0],requests=[],recognitions=[];
  const customer="有图片吗？",counter="有图片吗？也想了解配置。",prefix="您想先了解哪方面？";
  const oldReply="我可以先介绍配置。",newReply="这通电话先没法直接发图片。";
  const supplement="客户只询问资料能否发送时，先回答发送条件，再说明同题替代方式。";
  const clip=Buffer.alloc(3600,17);
  let recognized=customer,missCounterexample=true,suggestions=0;
  const services={meter:{estimatedYuan:()=>0},withTrace(){return this;},
    listen(){
      let exit;
      const frames=[],result=new Promise(resolve=>{exit=resolve;});
      return {result,write(pcm){frames.push(pcm);},stop(){recognitions.push(Buffer.concat(frames));exit(recognized);},cancel(){exit("");}};
    },
    createSpeaker(){return {async speak(_text,_signal,emit){emit(Buffer.alloc(3200));},close(){}};},
    async generate(stage,_system,input,_signal,_grammar,system){
      if (stage==="question") return {options:[]};
      if (stage==="plan") return {action:"keep"};
      if (stage==="correction") {
        assert.equal(input.suggestion,"先回答客户要的资料");
        assert.ok(!Object.hasOwn(input,"expectation"));
        return {kind:"rule",moduleId:"reply",reason:"本轮答复偏离。",
          counterexample:{text:counter,expected:"回答图片后再说明配置。",change:"客户主动问了配置。"}};
      }
      if (stage==="expect") return {expected:"先回答图片",alternative:"解释能否发图",required:"直接答",forbidden:"忽略当前问题",
        basis:"客户问图片",opportunity:"no",rights:[]};
      if (stage==="assess") return {actual:"介绍配置",reason:"没回答图片",suggestion:"先回答客户要的资料",offerQuote:"",
        understanding:"pass",understandingReason:"问题明确",action:"fail",actionReason:"没有回答图片",boundary:"na",boundaryReason:"无",
        delivery:"pass",deliveryReason:"已播"};
      assert.equal(stage,"dialogue");
      requests.push({text:input.客户本句,history:input.通话,system});
      const text=input.客户本句==="我想先听听。"?prefix:system.includes(supplement)&&input.客户本句===customer?newReply:oldReply;
      return {action:"reply",text,voice:["平常","自然",prefix===text?"引导":"交还"],items:[],marks:[],sources:[]};
    }};
  const store=createAdvancedPrompts({directory,roleIds:scenarios.map(item=>item.id),moduleIds:modules.map(item=>item.id)});
  const server=serverFor(services,{studio:true,scenarios,advancedPrompts:store,async suggestCorrection(_services,input){
    assert.equal(input.expectation,"先回答能否发图片。");
    assert.equal(input.turn.customer,customer);
    assert.equal(input.turn.previousAssistant,prefix);
    suggestions++;
    if (suggestions===2) assert.equal(input.previousTrial.counterexample.verdict.after,"misses");
    const after=suggestions===1?supplement:supplement+"客户另有明确问题时，也要接着回应。";
    return {kind:"rule",moduleId:"reply",reason:"动作是答疑，但正文偏离客户刚问的资料。",before:input.rules.reply??"",after,
      counterexample:{text:suggestions===1?counter:"还能发别的资料吗？",expected:"回答发图后再说明配置。",change:"客户主动问了配置。"}};
  },async assessCorrectionTrial(_services,input){
    assert.equal(input.original.after.text,newReply);
    return {original:{before:"misses",after:"meets",reason:"已直接答复"},counterexample:{before:"meets",
      after:missCounterexample?"misses":"meets",reason:"核对配置说明"}};
  }});
  const sockets=[];
  t.after(async()=>{
    for (const ws of sockets) ws.terminate();
    await new Promise(resolve=>server.close(resolve));
    rmSync(directory,{recursive:true,force:true});
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const host="127.0.0.1:"+server.address().port,origin="http://"+host;
  async function post(path,body,status=200) {
    const req=await fetch(origin+path,{method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},body:JSON.stringify(body)});
    const result=await req.json();
    assert.equal(req.status,status,result.error);
    return result;
  }
  async function dial() {
    const ws=new WebSocket("ws://"+host+"/studio/session",{origin});
    sockets.push(ws);
    const send=msg=>ws.send(JSON.stringify(msg));
    function event(type,filter=()=>true) {
      return new Promise(resolve=>{
        const listener=data=>{
          const msg=JSON.parse(data.toString());
          if (msg.type!==type || !filter(msg)) return;
          ws.off("message",listener);resolve(msg);
        };
        ws.on("message",listener);
      });
    }
    const play=id=>{send({type:"play",id});send({type:"done",id});};
    await once(ws,"open");
    const opening=event("tail"),ready=event("dialReady");
    send({type:"dial",scenarioId:role.id,brief:role.brief,materials:role.materials,behavior:defaults,scoring:true,ledger:true});
    const version=(await ready).promptVersion;
    play((await opening).id);
    return {event,send,ws,play,version};
  }

  const call=await dial();
  assert.equal(call.version,"default");
  const first=call.event("tail");
  call.send({type:"text",text:"我想先听听。",inputId:1});
  call.play((await first).id);
  const delivery=call.event("tail"),score=call.event("score",evt=>evt.result?.status==="fail" && evt.inputId===2);
  call.send({type:"start",inputId:2});call.ws.send(clip);call.send({type:"stop",inputId:2});
  call.play((await delivery).id);
  const marked=await score;
  assert.ok(marked.correctionId && marked.hasAudio);

  const direct=await post("/turn-correction",{action:"suggest",correctionId:marked.correctionId,adopt:true,expectation:"不应覆盖评分原文"});
  assert.equal(direct.adopted,true);
  assert.equal(direct.proposal.after,"先回答客户要的资料");
  assert.equal(direct.proposal.after,direct.proposal.adoptedText);
  assert.equal(store.snapshot(role.id).id,"default");
  await post("/turn-correction",{action:"activate",ticket:direct.ticket,confirmed:true},409);

  const manual=store.save(role.id,{generation:0,rules:{decision:"另有待试跑的岗位草稿。"}});
  const {ticket,proposal}=await post("/turn-correction",{action:"suggest",correctionId:marked.correctionId,expectation:"先回答能否发图片。"});
  assert.equal(proposal.before,"");
  await post("/turn-correction",{action:"activate",ticket,confirmed:true},409);
  recognized="不想要图片。";
  const mismatch=await post("/turn-correction",{action:"trial",ticket});
  assert.equal(mismatch.ready,false);
  await post("/turn-correction",{action:"activate",ticket,confirmed:true},409);
  recognized=customer;
  const regression=await post("/turn-correction",{action:"trial",ticket});
  assert.equal(regression.ready,false);
  assert.equal(regression.counterexample.verdict.after,"misses");
  await post("/turn-correction",{action:"activate",ticket,confirmed:true},409);
  const revised=await post("/turn-correction",{action:"suggest",correctionId:marked.correctionId,expectation:"先回答能否发图片。"});
  assert.equal(revised.proposal.counterexample.text,counter);
  missCounterexample=false;
  const compared=await post("/turn-correction",{action:"trial",ticket:revised.ticket});
  assert.ok(compared.ready);
  assert.equal(compared.original.before.text,oldReply);
  assert.equal(compared.original.after.text,newReply);
  assert.equal(compared.counterexample.after.text,oldReply);
  assert.deepEqual(recognitions,[clip,clip,clip,clip]);
  assert.deepEqual(Buffer.from(compared.original.inputAudio,"base64").subarray(44),clip);
  assert.ok(requests.slice(-4).every(entry=>entry.history.at(-1)[1]===prefix));
  const {version,state}=await post("/turn-correction",{action:"activate",ticket:revised.ticket,confirmed:true});
  assert.equal(state.draft.rules.decision,manual.draft.rules.decision);
  assert.equal(state.draft.rules.reply,revised.proposal.after);
  assert.equal((await dial()).version,version);
  assert.equal(store.snapshot(scenarios[1].id).id,"default");
  await post("/advanced-prompts?role="+role.id,{action:"rollback",generation:state.generation,versionId:"default",confirmed:true});
  assert.equal((await dial()).version,"default");
});
