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

test("参考话术校验提示原输入行号，修正后用同一 WebSocket 接通并播放开场",{timeout:5000},async t=>{
  const directory=mkdtempSync(join(tmpdir(),"tingxu-dial-config-"));
  const scenarios=loadScenarios(null,directory);
  const advancedPrompts=createAdvancedPrompts({
    directory,roleIds:scenarios.map(role=>role.id),moduleIds:modules.map(module=>module.id)
  });
  const spoken=[];
  const services={meter:{estimatedYuan:()=>0},withTrace(){return {...this};},
    createSpeaker(){return {async speak(text,_signal,emit){spoken.push(text);emit(Buffer.alloc(3200));},close(){}};}};
  const server=serverFor(services,{studio:true,scenarios,advancedPrompts});
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const host="127.0.0.1:"+server.address().port;
  const ws=new WebSocket("ws://"+host+"/studio/session",{origin:"http://"+host});
  t.after(async()=>{
    ws.terminate();
    await new Promise(resolve=>server.close(resolve));
    rmSync(directory,{recursive:true,force:true});
  });
  const events=[];
  ws.on("message",raw=>events.push(JSON.parse(raw)));
  function eventOf(types) {
    return new Promise((resolve,reject)=>{
      const cleanup=()=>{
        ws.off("close",onClose);
        ws.off("message",onMessage);
      };
      const onClose=code=>{cleanup();reject(new Error("提前关闭 WebSocket，关闭码 "+code));};
      const onMessage=raw=>{
        const event=JSON.parse(raw);
        if (!types.includes(event.type)) return;
        cleanup();
        resolve(event);
      };
      ws.on("close",onClose);
      ws.on("message",onMessage);
    });
  }
  const hello=await eventOf(["hello"]);
  const role=hello.scenarios.find(item=>item.id==="outbound");
  const dial=references=>ws.send(JSON.stringify({
    type:"dial",scenarioId:role.id,brief:role.brief,materials:{...role.materials,references},behavior:defaults,ledger:true
  }));
  const offer="## 征询｜顾问\n门店顾问方便给您打电话吗？";
  const basis=offer+"\n## 行动依据｜顾问\n找店：协助顾客查找门店。";
  const cases=[
    ["征询",4,"\r\n  \r\n## 征询｜顾问\r\n我这边可以帮您联系当地门店的销售顾问，让顾问帮您 {{事项}}",
      {code:"offer_question_mark",name:"顾问"},/第 4 行「征询｜顾问」的问句缺少末尾问号/u],
    ["征询",1,"## 征询｜顾问\n\n## 决策提示\n先答再问。",{code:"missing_offer_question",name:"顾问"},
      /第 1 行「征询｜顾问」还没有填写问句/u],
    ["征询",1,"## 征询｜销售 顾问\n希望顾问回电吗？",{code:"offer_name_format",name:"销售 顾问"},
      /第 1 行「征询｜销售 顾问」的征询名称格式有误/u],
    ["征询",5,"\r\n \r\n"+offer.replaceAll("\n","\r\n")+"\r\n"+offer.replaceAll("\n","\r\n"),
      {code:"duplicate_offer",name:"顾问",firstLine:3},/第 5 行「征询｜顾问」重复，首次写在第 3 行/u],
    ["征询",2,"## 征询｜顾问\n方便吗？能给您回电吗？",{code:"offer_question_format",name:"顾问"},
      /第 2 行「征询｜顾问」的问句格式有误。只能写一个问句/u],
    ["征询",2,"## 征询｜顾问\n行吗？",{code:"offer_question_length",name:"顾问"},
      /第 2 行「征询｜顾问」的问句长度有误/u],
    ["征询",2,"## 征询｜顾问\n方便让顾问帮您{{项目}}吗？",{code:"offer_question_slot",name:"顾问"},
      /第 2 行「征询｜顾问」的问句变量有误/u],
    ["行动依据",5,"\r\n  \r\n"+offer.replaceAll("\n","\r\n")+"\r\n## 行动依据｜未配置",
      {code:"missing_offer",name:"未配置"},/第 5 行「行动依据｜未配置」缺少同名征询.*「## 征询｜未配置」/u],
    ["行动依据",7,"\r\n  \r\n"+basis.replaceAll("\n","\r\n")+"\r\n## 行动依据｜顾问\r\n试驾：协助预约试驾。",
      {code:"duplicate_criteria",name:"顾问",firstLine:5},/第 7 行「行动依据｜顾问」重复，首次写在第 5 行/u],
    ["行动依据",3,offer+"\n## 行动依据｜",{code:"missing_offer",name:""},
      /第 3 行「行动依据」没有填写征询名称/u],
    ["行动依据",3,offer+"\n## 行动依据｜顾问"],
    ["征询说明",6,basis+"\n## 征询说明｜顾问\n找店：门店方便吗？"],
    ["核对答复",2,"## 核对答复｜车型\n是不是本地有现车？"],
    ["联系许可范围",4,offer+"\n## 联系许可范围\n顾问电话：未配置"],
    ["联系许可范围",3,offer+"\n## 联系许可范围"]
  ];
  for (const [section,line,references,specific,messagePattern=new RegExp(section,"u")] of cases) {
    const next=eventOf(["briefError","dialReady"]);
    dial(references);
    const {type,message,...fields}=await next;
    assert.equal(type,"briefError");
    assert.match(message,messagePattern);
    assert.deepEqual(fields,{field:"references",section,line,...specific});
    assert.equal(ws.readyState,WebSocket.OPEN);
  }
  assert.deepEqual(spoken,[]);
  const opening=eventOf(["audio","briefError"]);
  dial(basis+"\n试驾：协助预约试驾。");
  const audio=await opening;
  assert.equal(audio.type,"audio");
  assert.equal(audio.kind,"opening");
  assert.ok(audio.pcm.length);
  assert.deepEqual(spoken,[audio.text]);
  assert.equal(events.filter(event=>event.type==="dialReady").length,1);
});
