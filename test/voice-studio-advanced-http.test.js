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

test("本机可直接编辑。原通话沿用旧规则，新通话取启用或回退版本",{timeout:5000},async t=>{
  const directory=mkdtempSync(join(tmpdir(),"tingxu-advanced-http-"));
  const scenarios=loadScenarios(null,directory),received=[];
  const supplement="遇到客户问价格，先简短说明能确定的范围。";
  const services={meter:{estimatedYuan:()=>0},withTrace(){return this;},
    createSpeaker(){return {async speak(_text,_signal,emit){emit(Buffer.alloc(3200));},close(){}};},
    async generate(stage,_system,input,_signal,_grammar,instructions){
      if (stage==="dialogue") {
        received.push({text:input.客户本句,instructions});
        return {action:"reply",text:"我可以先说一下公开信息。",voice:["平常","自然","交还"],items:[],marks:[],sources:[]};
      }
      return {action:"keep"};
    }};
  const advancedPrompts=createAdvancedPrompts({directory,roleIds:scenarios.map(role=>role.id),moduleIds:modules.map(module=>module.id)});
  const server=serverFor(services,{studio:true,scenarios,advancedPrompts,
    async comparePhrase(_services,input,pair) {
      assert.equal(input.pcm,"同一段原声");
      assert.equal(pair.active.id,"default");
      assert.equal(pair.draft.rules.reply,supplement);
      return {ready:true};
    }});
  const sockets=[];
  t.after(async()=>{
    for (const ws of sockets) ws.terminate();
    await new Promise(resolve=>server.close(resolve));
    rmSync(directory,{recursive:true,force:true});
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const host="127.0.0.1:"+server.address().port, origin="http://"+host;
  const url=role=>origin+"/advanced-prompts?role="+role;
  const dialFor=id=>{
    const role=scenarios.find(item=>item.id===id);
    return {type:"dial",scenarioId:id,brief:role.brief,materials:role.materials,behavior:defaults,ledger:true};
  };
  async function send(action,parameters,expectedStatus=200,requestOrigin=origin) {
    const result=await fetch(url("outbound"),{method:"POST",headers:{Origin:requestOrigin,"Content-Type":"application/json"},
      body:JSON.stringify({action,...parameters})});
    assert.equal(result.status,expectedStatus);
    return result.json();
  }
  async function dial(role,expected) {
    const ws=new WebSocket("ws://"+host+"/studio/session",{origin});
    sockets.push(ws);
    const send=msg=>ws.send(JSON.stringify(msg));
    const event=type=>new Promise(resolve=>{
      const listener=data=>{
        const payload=JSON.parse(data.toString());
        if (payload.type!==type) return;
        ws.off("message",listener);
        resolve(payload);
      };
      ws.on("message",listener);
    });
    await once(ws,"open");
    const ready=event("dialReady"),opening=event("tail");
    send(dialFor(role));
    assert.equal((await ready).promptVersion,expected);
    const {id}=await opening;
    send({type:"play",id});
    send({type:"done",id});
    return async text=>{
      const tail=event("tail");
      send({type:"text",text,inputId:1});
      await tail;
      return received.findLast(request=>request.text===text).instructions;
    };
  }
  const currentCall=await dial("outbound","default");
  await send("save",{generation:0,rules:{reply:supplement}},405,"http://example.test");
  const {state:saved}=await send("save",{generation:0,rules:{reply:supplement}});
  await send("activate",{generation:saved.generation,confirmed:true},409);
  const {state:compared}=await send("compare",{generation:saved.generation,dial:dialFor("outbound"),pcm:"同一段原声"});
  const {state:active}=await send("activate",{generation:compared.generation,confirmed:true});
  assert.equal(active.active.id,saved.draft.id);
  assert.ok(!(await currentCall("我想问一下价格。")).includes(supplement));
  const nextCall=await dial("outbound",active.active.id);
  const other=await (await fetch(url("callback"))).json();
  assert.equal(other.state.active.id,"default");
  await send("rollback",{generation:active.generation,versionId:"default",confirmed:true});
  assert.ok((await nextCall("我想了解一下价格。")).includes(supplement));
  const rolledBack=await dial("outbound","default");
  assert.ok(!(await rolledBack("我想看看价格范围。")).includes(supplement));
});
