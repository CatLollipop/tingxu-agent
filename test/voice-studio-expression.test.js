"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {EventEmitter}=require("node:events");
const {setImmediate:flush}=require("node:timers/promises");
const {dialogueExpression}=require("../src/agent/expression");
const {openStudio}=require("../src/agent/decision");
const {defaults,loadScenarios}=require("../src/studio/settings");
const {readStudioStream}=require("../src/services/stream");
const {studioSession}=require("../src/session/studio-session");
const {createSpeaker}=require("../src/media/minimax-speaker");
const {prepareSpeech,fixedSpeechCache}=require("../src/media/audio");
const scenarios=loadScenarios(null);
const dial={...scenarios.at(-1),scenarioId:"custom",behavior:defaults,
  brief:{name:"小宁",opening:"您打算续借吗？",goal:"确认是否续借",style:"亲切但简短"}};
const words="这本书，您打算再借多久呢？";
const tuple=["顾虑","温和",1];
const style={state:"顾虑",tone:"温和",pause:1};
const plan={action:"reply",voice:tuple,items:[],sources:[],text:words,progress:"期限待确认",pending:"续借天数"};

test("声学近况仅来自本通已提交的正式话轮，预判不写入。音量、停顿不能代替授权",async()=>{
  const inputs=[];
  const b=openStudio({scenarios,expressive:true,async generate(stage,_,input,signal,g,protocol){
    assert.equal(stage,"dialogue");
    assert.match(protocol,/"action":"offer","voice":/);
    assert.doesNotMatch(protocol,/\{\{voice\}\}/);
    assert.equal(input.工作指导.沟通风格,"亲切但简短");
    inputs.push(structuredClone(input));return plan;
  }},dial);
  b.played(b.opening,"done","opening");
  const draft=await b.prepare("那请您办理",null,{durationMs:520,energyDb:-11});
  for (let i=0;i<5;i++) {
    const r=await b.decide("我得先了解一下",{draft,prosody:{durationMs:1000+i,energyDb:-39,pauseMs:230,pitchTrend:"上扬"}});
    assert.deepEqual(r.style,style);
    assert.equal(b.progress().positions,undefined);
    b.played(r.text,"done","reply");
  }
  assert.equal(inputs.length,6);
  assert.equal(inputs[1].近期声学观测,undefined);
  assert.deepEqual(inputs.at(-1).近期声学观测.map(x=>[x.客户轮,x.durationMs]),[[2,1001],[3,1002],[4,1003]]);
  assert.equal(dialogueExpression().context(),undefined);
});

test("不接受模型指定的任意合成参数，核实、催促、结束时不制造思考停顿",async()=>{
  const {voiceStyle}=dialogueExpression();
  for (const value of [null,"开心",["顾虑","happy",1],["顾虑","温和",99],["顾虑","温和","1"],[...tuple,"另类音色"]])
    assert.equal(voiceStyle(value,"reply"),undefined);
  for (const action of ["confirm","verify","end","answerEnd"]) assert.equal(voiceStyle(tuple,action).pause,0);
  for (const state of ["匆忙","不耐"]) assert.equal(voiceStyle([state,"认真",2],"reply").pause,0);
  let calls=0;
  const b=openStudio({scenarios,expressive:true,async generate(){calls++;return {...plan,voice:["坏数据"]};}},dial);
  const reply=await b.decide("这本书能多借几天吗？");
  assert.equal(reply.text,words);assert.equal(reply.style,undefined);assert.equal(calls,1);
});

test("流式表达只认外层紧接动作的短数组，不朗读内部字符串，原始响应保留",async()=>{
  for(const [row,ok] of [[plan,true],[{...plan,voice:["平常","自然","转问"]},true],
    ...["交还","引导"].map(floor=>[{...plan,voice:["平常","自然",floor]},true]),
    [{...plan,voice:["平常","自然","随意插入"]},false],[{...plan,voice:[{text:"不能播放"}]},false],
    [{action:"reply",voice:tuple,items:[{text:"不能播放"}],sources:[],text:"错句"},false]]) {
    const events=[];
    const data=x=>"data: "+JSON.stringify(x)+"\n\n";
    const stream=new ReadableStream({start(c) {
      for(const ch of JSON.stringify(row))
        c.enqueue(Buffer.from(data({choices:[{delta:{content:ch}}]})));
      c.enqueue(Buffer.from(data({choices:[{finish_reason:"stop"}],usage:{total_tokens:4}})+"data: [DONE]\n\n"));c.close();
    }});
    const r=await readStudioStream(stream,null,(value,more)=>events.push([value,more]),v=>events.push(v));
    assert.deepEqual(JSON.parse(r.choices[0].message.content),row);
    if (ok) assert.deepEqual(events,[row.voice,[words,undefined]]);
    else assert.equal(events.some(e=>typeof e[1]!=="string"),false);
  }
});

function speakerLab(t,emotion="自动") {
  const sockets=[];
  class Socket extends EventEmitter {
    static OPEN=1;
    constructor(){super();this.readyState=1;this.sent=[];sockets.push(this);}
    receive(event,data){this.emit("message",Buffer.from(JSON.stringify({event,data})));}
    send(buf){this.sent.push(JSON.parse(buf));}
    terminate(){this.readyState=3;}
  }
  const speaker=createSpeaker({minimax:{model:"speech-2.8-turbo",url:"wss://example.invalid",key:"mock"},
    speaker:{id:"mock",speed:50,pitch:50,volume:50,emotion},meter:{record(){}}},Socket);
  t.after(speaker.close);
  return {sockets,speaker};
}

test("先握手后选语气，只合成一次。停顿只进供应商副本，固定情绪保留原语速",async t=>{
  for(const [emotion,voice,text,spoken,speed,mood] of [
    ["自动",style,words,"这本书<#0.20#>您打算再借多久呢？",0.95,"calm"],
    ["自动",{tone:"轻快",pause:2},"好呀，没问题。您呢？","好呀，没问题。您呢？",1.03,"happy"],
    ["自动",{tone:"轻快",pause:2},"好呀，没问题。您哪天来？","好呀，没问题<#0.12#>您哪天来？",1.03,"happy"],
    ["自动",style,"嗯，您明天要用吗？","嗯，您明天要用吗？",0.95,"calm"],
    ["自动",style,"好的，您那边方便吗？","好的，您那边方便吗？",0.95,"calm"],
    ["自动",style,"时间还没定。您哪天要用？","时间还没定<#0.12#>您哪天要用？",0.95,"calm"],
    ["自动",{...style,pause:2},"时间还没定。那，您哪天要用？","时间还没定。那，您哪天要用？",0.95,"calm"],
    ["自动",{tone:"利落",pause:0},words,words,1.02,"neutral"],
    ["自动",style,"编号是12，345。","编号是12，345。",0.95,"calm"],
    ["自动",style,"明白了。","明白了。",0.95,"calm"],
    ["平静",style,words,words,1,"calm"]]) {
    const {speaker,sockets}=speakerLab(t,emotion);
    speaker.connect();speaker.connect();
    const ws=sockets[0];ws.receive("connected_success");
    assert.deepEqual(ws.sent,[]);
    speaker.warm(voice);speaker.warm(voice);ws.receive("task_started");
    assert.equal(sockets.length,1);assert.equal(ws.sent.length,1);
    assert.equal(ws.sent[0].voice_setting.emotion,mood);
    assert.equal(ws.sent[0].voice_setting.speed,speed);
    const audio=prepareSpeech(speaker,text,false,voice);
    await flush();
    assert.equal(audio.text,text);
    assert.equal(audio.matches({...voice}),true);
    assert.equal(audio.matches({tone:"自然"}),false);
    assert.deepEqual(ws.sent.slice(1),[{event:"task_continue",text:spoken},{event:"task_finish"}]);
    ws.receive("task_continued",{audio:"0000".repeat(200)});ws.receive("task_finished");
    await audio.play(new AbortController().signal,()=>{});
  }
});

test("固定告别语按声音隔离缓存，同文异调不会串用",async()=>{
  const say=fixedSpeechCache(),invoked=[];
  const speaker={async speak(text,signal,emit,style){invoked.push(style?.tone);emit(Buffer.alloc(8));}};
  for (const tone of ["温和","利落","温和","利落"])
    await say(speaker,"再会。",new AbortController().signal,()=>{},{tone});
  assert.deepEqual(invoked,["温和","利落"]);
});

test("工作台预判先选语气不发声。正式改口撤销原语气，正式同文用完整语句落停顿",async t=>{
  for(const changed of [true,false]) {
    const spoken=[],events=[],warms=[];
    let seg;
    const s={scenarios,expressive:true,supportsContinuation:true,meter:{estimatedYuan:()=>0},
      openStudio:data=>openStudio(s,data),
      warm:info=>warms.push(info),
      listen(partial){const result=new Promise(resolve=>{seg={partial,resolve};});return {stop(){},write(){},cancel(){},result};},
      async generate(stage,_,input,signal,g,p,hooks) {
        if(input.客户本句==="不了，我很忙。") return {action:"end",voice:["匆忙","利落",0]};
        hooks.onVoice(tuple,"reply");
        hooks.onReplyText("这本书，",true);hooks.onReplyText(words);
        return plan;
      },
      async speak(text,signal,emit,style){spoken.push({text,style});emit(Buffer.alloc(16));}};
    const session=studioSession(s,e=>events.push(e));t.after(session.close);
    const send=(type,data)=>session.receive({type,inputId:1,...data});
    send("dial",dial);await flush();send("play",{id:1});send("done",{id:1});
    send("start",{previewAtPause:true});
    send("pause",{prosody:{durationMs:1100}});seg.partial("还在考虑。",true);
    await flush();assert.equal(spoken.length,1);
    assert.deepEqual(warms.at(-1),style);
    send("stop");seg.resolve(changed?"不了，我很忙。":"还在考虑。");await flush();
    assert.equal(spoken.length,2);
    assert.deepEqual(spoken[1],changed?{text:defaults.closing,style:{state:"匆忙",tone:"利落",pause:0}}:{text:words,style});
    assert.equal(events.filter(e=>e.type==="audio").at(-1).text,spoken[1].text);
  }
});

test("近两次短起句只取完整播报。含中断、临时拟答或客户口头禅都不计入",async()=>{
  const inputs=[];
  const b=openStudio({scenarios,expressive:true,async generate(stage,_,input,signal,g,protocol){
    inputs.push(input);
    assert.match(input.核对,/普通提问 ask 留空/);
    return plan;
  }},dial);
  b.played("您好，请问您需要续借吗？","done","opening");
  await b.prepare("嗯，想再看一看",null);
  assert.equal(inputs[0].我方近期短起句,undefined);
  b.played("好，您看完了吗？","done","reply");
  b.played("是的，还有一天。","done","reply");
  b.played("稍等，我确认一下。","interrupted","reply");
  b.played("嗯，那本已经还了。","done","reply");
  await b.decide("行，我想续借。");
  assert.deepEqual(inputs[1].我方近期短起句,["是的","嗯"]);
  assert.equal(inputs[1].近期声学观测,undefined);
  assert.equal(inputs[1].客户本句,"行，我想续借。");
});

test("纠正时的轻快语气只在声音层协调，预合成、定稿和许可判断一致",async()=>{
  const voices=[],ordered=[];
  const b=openStudio({scenarios,expressive:true,async generate(stage,_,input,signal,g,p,hooks){
    const voice=["纠正","轻快",0];
    hooks.onVoice(voice,"reply");hooks.onReplyText(words);
    return {...plan,voice};
  }},dial);
  const r=await b.decide("我说的是续借，不是退书。",{
    onStyle:v=>voices.push(v),onReplyText:(text,more,v)=>ordered.push([text,v])});
  assert.deepEqual(r.style,{state:"纠正",tone:"认真",pause:0});
  assert.deepEqual(voices,[r.style]);
  assert.deepEqual(ordered,[[r.text,r.style]]);
  assert.equal(r.text,words);
  assert.equal(b.progress().positions,undefined);
  const {voiceStyle}=dialogueExpression();
  assert.deepEqual(voiceStyle(["积极","轻快",1],"reply"),{state:"积极",tone:"轻快",pause:1});
  assert.deepEqual(voiceStyle(["匆忙","轻快",2],"reply"),{state:"匆忙",tone:"利落",pause:0});
  assert.deepEqual(voiceStyle(["顾虑","轻快",1],"reply"),style);
});

test("核对数字只修正正文。拒绝补稿的新语气、旧停顿与新增许可",async()=>{
  let count=0;
  const warmed=[];
  const b=openStudio({scenarios,expressive:true,async generate(stage,_,input,signal,g,p,hooks){
    count++;
    if (!input.局部修正) return {...plan,text:"手续费八百元。您哪天要用？"};
    return {text:"费用还没定。您哪天要用？",voice:["积极","轻快",1],marks:[["授权","同意缴费"]]};
  }},dial);
  const answer=await b.decide("费用还没弄清楚。",{onReplyText(){},onStyle:v=>warmed.push(v)});
  assert.equal(count,2);
  assert.equal(answer.text,"费用还没定。您哪天要用？");
  assert.deepEqual(answer.style,{state:"顾虑",tone:"温和",pause:0});
  assert.deepEqual(warmed,[answer.style]);
  assert.equal(b.progress().positions,undefined);
});

test("转问只落在完整答句与末问之间，保留前置语气词和问句内条件，不改变正文",async t=>{
  const {voiceStyle}=dialogueExpression();
  const hint=["顾虑","温和","转问"];
  for(const action of ["confirm","verify","end","answerEnd","reuse"])
    assert.equal(voiceStyle(hint,action).pause,0);
  assert.equal(voiceStyle(["平常","自然","另加标签"],"reply"),undefined);
  const voice=voiceStyle(hint,"reply");
  assert.equal(voice.pause,"转问");
  for(const [text,spoken] of [
    ["嗯，开放时间还没确定。您想周几来呀？","嗯，开放时间还没确定<#0.12#>您想周几来呀？"],
    ["这次可以续期。还要先核实您的类型。您有借阅证吗？","这次可以续期。还要先核实您的类型<#0.12#>您有借阅证吗？"],
    ["嗯。您想周几来呀？"],["开放时间还没确定。您呢？"],["如果下周有空，想来试试吗？"],
    ["有时间吗？要过来吗？"],["今天大约下雨。带好雨伞就行。"],["收取金额为12。您有疑问吗？"],
    ["您方便让前台联系您，确认能否续借吗？"]]) {
    const {speaker,sockets}=speakerLab(t);
    const audio=prepareSpeech(speaker,text,false,voice);
    await flush();
    const ws=sockets[0];
    ws.receive("connected_success");ws.receive("task_started");
    assert.equal(ws.sent[1].text,spoken??text);
    assert.equal(audio.text,text);
    ws.receive("task_continued",{audio:"0000".repeat(200)});ws.receive("task_finished");
    await audio.play(new AbortController().signal,()=>{});
  }
});

test("交流意图不改变话权动作。答完就停和直接短问都正常播音，半句话仍然继续听",async()=>{
  const turns=[
    {...plan,text:"这本书已经借出去了。",voice:["平常","自然","交还"]},
    {...plan,action:"clarify",text:"您想换哪一本？",voice:["平常","温和","引导"]},
    {action:"fragment",voice:["平常","自然","引导"]}
  ];
  const b=openStudio({scenarios,expressive:true,async generate(stage,_,input,signal,g,protocol){
    assert.doesNotMatch(protocol,/\{\{(?:offerV|v)oice\}\}/);
    return turns.shift();
  }},dial);
  const a=await b.decide("这本书现在还有吗？");
  assert.equal(a.ending,false);
  assert.equal(a.text,"这本书已经借出去了。");
  assert.deepEqual(a.style,{state:"平常",tone:"自然",floor:"交还",pause:0});
  b.played(a.text,"done","reply");
  const next=await b.decide("那我换一本吧。");
  assert.equal(next.ending,false);
  assert.equal(next.style.floor,"引导");
  assert.equal(next.style.pause,0);
  assert.equal(next.text,"您想换哪一本？");
  b.played(next.text,"done","reply");
  const wait=await b.decide("那本叫……");
  assert.equal(wait.hold,"fragment");
  assert.equal(wait.style,undefined);
  assert.equal(turns.length,0);
});

test("只根据客户真正听完的连续问题提醒模型，客户反问不计入，回答或打断后重新计算",()=>{
  const {context}=dialogueExpression();
  const q=["我方","方便吗？"],reply=["客户","您说什么？"];
  const count=(...h)=>context(h)?.我方最近三轮连续提问数;
  assert.equal(count(q,reply),undefined);
  assert.equal(count(q,reply,q,reply),2);
  assert.equal(count(q,q,q,q),3);
  assert.equal(count(q,q,["我方（被打断）","无法确认已听内容"],reply,q),undefined);
  assert.equal(count(q,q,["我方","在一楼。"],q),undefined);
});

test("两问连在一起的征询不剪成单问，不把前一个问题的答复绑成授权",async()=>{
  const inputs=[];
  const text="可以让图书馆员联系您办理续借吗？";
  const b=openStudio({scenarios,expressive:true,async generate(stage,_,input){
    inputs.push(structuredClone(input));
    return {action:"offer",voice:["平常","温和","引导"],basis:"想续借",items:[],sources:[],
      text:inputs.length===1?"现在在家吗？"+text:text,ask:text,progress:"需要办理续借",pending:"联系许可"};
  }},dial);
  const x=await b.decide("我想续借。");
  assert.equal(x.text,text);
  assert.equal(inputs.length,2);
  assert.match(inputs[1].重拟要求,/征询前又问/);
  assert.equal(b.progress().positions,undefined);
});

test("答疑交还只保留已核验的独立主句。普通问句、许可、有效条件和未完事项不得一起删去",async()=>{
  const {primaryReply,checkTurn}=dialogueExpression();
  const head="这周的讲座已经约满。";
  const body={action:"reply",text:head+"您平时常来听吗？",voice:["平常","温和","交还"],
    progress:"询问本周讲座",pending:"其他场次",items:[["讲座名额","答"]],ask:""};
  assert.ok(checkTurn(body));
  assert.equal(primaryReply(body,{}).text,head);
  assert.equal(primaryReply(body,{客户仍在等:[["1.1","讲座名额"]]}).text,head);
  for (const state of [{客户仍在等:[[1,"场次"]]},{已播征询:"是否发送资料"},{与我方重叠:true},{续说:{前段数:1}}])
    assert.equal(primaryReply(body,state),undefined);
  for (const delta of [{ask:"申请"},{move:"offer"},{move:"verify"},{marks:[["拒绝","回访"]]},
    {sources:["本周场次"]},{items:[["讲座","待"]]},{items:[["讲座","答"],["名额","答"]]},
    {text:"这个我还不确定，您需要哪天？"},{text:"确认的日期是12日。还需要帮忙吗？"}])
    assert.equal(primaryReply({...body,...delta},{}),undefined);
  const calls=[],voices=[];
  const b=openStudio({scenarios,expressive:true,async generate(stage,_,input,signal,g,protocol,hooks){
    calls.push(input);
    hooks.onVoice(body.voice,"reply");hooks.onReplyText(body.text);
    return body;
  }},dial);
  const reply=await b.decide("这周的讲座能约上吗？",{onReplyText:t=>voices.push(t)});
  assert.equal(reply.text,head);
  assert.equal(reply.ending,false);
  assert.equal(reply.style.floor,"交还");
  assert.equal(calls.length,1);
  assert.deepEqual(voices,[]);
});

test("合在同一句的来意与追问只补写陈述，修正输入不回带历史我方推测",async()=>{
  const calls=[];
  const b=openStudio({scenarios,expressive:true,async generate(stage,_,input){
    calls.push(input);
    if (calls.length===1) return {action:"reply",voice:["平常","自然","交还"],
      text:"我是活动助理，来电想问您是否还准备参加讲座？",items:["答:来电目的"],marks:[]};
    assert.equal(input.局部修正.是否问句,false);
    assert.deepEqual(input.局部修正.答复事项,["来电目的"]);
    assert.doesNotMatch(JSON.stringify(input.通话),/未核实的项目代号/u);
    return {text:"我是活动助理，这次来电回访讲座报名。"};
  }},dial);
  b.played("未核实的项目代号是Z99。","done","reply");
  const reply=await b.decide("你为什么打电话？");
  assert.equal(reply.text,"我是活动助理，这次来电回访讲座报名。");
  assert.equal(reply.warning,undefined);
  assert.equal(calls.length,2);
});

test("运营已配置的同主题答复可以替换有未核实编号和额外追问的拟答",async()=>{
  const duties={...dial,materials:{...dial.materials,
    references:"## 核对答复｜来电目的\n我是图书馆的{{角色名称}}。这次是回访借阅体验。"}};
  let calls=0;
  const b=openStudio({scenarios,expressive:true,async generate(){
    calls++;
    return {action:"reply",voice:["平常","自然","交还"],items:["答:来电目的"],marks:[],
      text:"我看您参加过Z99活动。我想问您下周还来吗。"};
  }},duties);
  const result=await b.decide("请问您为什么来电？");
  assert.equal(result.text,"我是图书馆的小宁。这次是回访借阅体验。");
  assert.equal(result.warning,undefined);
  assert.equal(calls,1);
  assert.equal(b.tasks()[0].status,"待答");
  b.played(result.text,"done","reply");
  assert.equal(b.tasks()[0].status,"已答");
});

test("客户纠正问话方式时不附加告别，明确结束仍按本通结束语，处理结果不写为操作授权",async()=>{
  const s={action:"reply",voice:["不耐","认真","致歉"],text:"是我问重复了，抱歉。那就先这样了。",
    progress:"更正提问",pending:"了解需求",items:[],marks:[]};
  const list=[s,{action:"end",voice:["纠正","认真","交还"],marks:[]}];
  const b=openStudio({scenarios,expressive:true,async generate(){return list.shift();}},dial);
  const reply=await b.decide("我说过了呀，怎么又问？");
  assert.equal(reply.text,"是我问重复了，抱歉。");
  assert.equal(reply.ending,false);
  assert.equal(reply.style.floor,"致歉");
  b.played(reply.text,"done","reply");
  const close=await b.decide("先别聊了，我有事。");
  assert.equal(close.ending,true);
  assert.equal(close.text,defaults.closing);
  assert.equal(b.progress().positions,undefined);
});

test("外语交流线索不把产品型号当语言切换，不代替语义判断或结束本通",async()=>{
  const {languageCue}=dialogueExpression();
  assert.equal(languageCue("FR B7 XL"),undefined);
  assert.equal(languageCue("我说的是 Let's speak English 这个课程"),undefined);
  assert.ok(languageCue("Could you speak French?"));
  const b=openStudio({scenarios,expressive:true,async generate(stage,_,input){
    assert.match(input.核对,/语言障碍/u);
    return {...plan,action:"clarify",voice:["顾虑","温和","引导"],text:"On continue en français ?"};
  }},dial);
  const response=await b.decide("Je ne comprends pas.");
  assert.equal(response.ending,false);
  assert.equal(response.text,"On continue en français ?");
});

test("语气先预热，完整陈述和转问才在合成副本安排一次留白，急促、编号、短尾问不加",async t=>{
  const {cadence,voiceStyle}=dialogueExpression();
  for (const [state,action,turn,text,expected] of [
    ["顾虑","reply","交还","当天可以办理。周末需要预约。","当天可以办理<#0.16#>周末需要预约。"],
    ["平常","reply","转问","周末可以办理。您想约哪天呀？","周末可以办理<#0.12#>您想约哪天呀？"],
    ["平常","reply","交还","这边周末有人值班，安排之前还需要提前预约。","这边周末有人值班<#0.12#>安排之前还需要提前预约。"],
    ["匆忙","reply","交还","当天可以办理。周末需要预约。"],
    ["纠正","verify","引导","有两个相近的名字。您说的是哪一本？"],
    ["平常","reply","交还","您的编号是123。请妥善保管。"],
    ["平常","reply","转问","这个时间没问题。您呢？"],
    ["平常","reply","交还","嗯，周末也能借。"]]){
    const voice=cadence(voiceStyle([state,"温和",turn],action),action,text);
    const {speaker,sockets}=speakerLab(t);
    const audio=prepareSpeech(speaker,text,false,voice);
    await flush();
    const ws=sockets[0];ws.receive("connected_success");ws.receive("task_started");
    assert.equal(ws.sent[1].text,expected||text);
    assert.equal(audio.text,text);
    ws.receive("task_continued",{audio:"0000".repeat(200)});ws.receive("task_finished");
    await audio.play(new AbortController().signal,()=>{});
  }
});

test("同为主动引导，先给实质答复再提问只调整停顿，不能为句式差异丢弃有效答复",async()=>{
  const body={action:"reply",voice:["平常","自然","引导"],text:"周六也开放借阅。您想约哪一天？",
    progress:"说明开放时间",pending:"预约时间",items:["答:开放时间"],marks:[],ask:""};
  const calls=[],events=[];
  const b=openStudio({scenarios,expressive:true,async generate(stage,_,input,signal,g,protocol,hooks){
    calls.push(input);
    hooks.onVoice(body.voice,body.action);
    hooks.onReplyText("周六也开放借阅。",true);
    hooks.onReplyText(body.text);
    return body;
  }},dial);
  const r=await b.decide("周六可以借吗，我想约一下。",{onReplyText:(t,more,style)=>events.push([t,style])});
  assert.equal(calls.length,1);
  assert.equal(r.text,body.text);
  assert.equal(r.style.floor,"转问");
  assert.equal(r.style.pause,"转问");
  assert.deepEqual(events,[[body.text,r.style]]);
});

test("主句无法独立保留时不截掉有效信息，语义冲突按原上限复核",async()=>{
  const drafts=[
    {action:"reply",voice:["顾虑","温和","交还"],text:"是不想参加这次活动吗？",progress:"核实需求",pending:"尚未确认"},
    {action:"reply",voice:["顾虑","温和","交还"],text:"选择权在您，您可以慢慢考虑。",progress:"还在考虑",pending:"暂无"}];
  const calls=[];
  const b=openStudio({scenarios,expressive:true,async generate(stage,_,input){
    calls.push(structuredClone(input));return drafts.shift();
  }},dial);
  const r=await b.decide("我还在想。");
  assert.equal(calls.length,2);
  assert.match(calls[1].重拟要求,/决定交还/u);
  assert.equal(r.text,"选择权在您，您可以慢慢考虑。");
  assert.equal(r.ending,false);
  assert.equal(b.progress().positions,undefined);
});

test("补稿只修数字，不复活原本不该追问的末问，也不撤掉必要的条件确认",async()=>{
  for (const action of ["reply","clarify"]) {
    const question="您平时什么时候过来？";
    const statement="实际费用目前还不能确认。";
    const seed={action,voice:["顾虑","温和",action==="reply"?"交还":"引导"],text:"收费是8765元。"+question,
      progress:"问收费",pending:"核对费用",items:[],marks:[],sources:[]};
    const calls=[];
    const b=openStudio({scenarios,expressive:true,async generate(stage,_,input){
      calls.push(structuredClone(input));
      if (calls.length===1) return seed;
      assert.equal(input.局部修正.是否问句,action==="clarify");
      assert.equal(input.局部修正.保留末问,action==="clarify"?question:undefined);
      return {text:statement+(input.局部修正.保留末问||"")};
    }},dial);
    const result=await b.decide("这边怎么收费呀？");
    assert.equal(calls.length,2);
    assert.equal(result.text,action==="reply"?statement:statement+question);
    assert.equal(result.warning,undefined);
    assert.equal(result.style.pause,0);
  }
});

test("局部重拟同轮报告实际失败项、要求及模型原文，保留旧动作",async()=>{
  const question="您哪天要用？";
  const first={...plan,action:"clarify",text:"费用是8765元。"+question};
  const cases=[
    [{action:"end",text:question},"repair_action","model"],
    [{text:"那给您预约可以吗？"},"repair_retained_question","review"],
    [{text:"还有其他问题吗？"+question},"repair_question_shape","review"],
    [{ask:"可以让顾问打电话吗？",text:question},"repair_unexpected_ask","model"],
    [{text:"费用是8675元。"+question},"repair_number_evidence","review"],
    [{text:{message:question}},"repair_text","model"]
  ];
  for (const [patched,rule,verdict] of cases) {
    const b=openStudio({scenarios,expressive:true,generate:async(_stage,_system,input)=>input.局部修正?patched:first},dial);
    const result=await b.decide("这边怎么办理呀？");
    assert.ok(result.warning);
    assert.doesNotMatch(result.text,/8765|预约|打电话/u);
    const {reason,trigger,required,actual,...type}=result.repairRejected;
    assert.deepEqual(type,{rule,verdict});
    assert.ok(reason);
    assert.match(trigger,/数字/);
    assert.deepEqual(required,{action:"clarify",question:true,retainedQuestion:question,
      answeredTopics:undefined,need:undefined,originalText:first.text});
    if (typeof patched.text==="string") assert.equal(actual.text,patched.text);
    else assert.equal(actual.textStatus,"invalid");
    assert.equal(b.progress().positions,undefined);
  }
});

test("局部重拟沿用澄清动作并对齐问句标志，全半角末问保留为旧问句",async()=>{
  const next="您要核实哪一项费用？";
  for (const original of ["费用是8765元。","费用是8765元。"+next]) {
    const b=openStudio({scenarios,expressive:true,generate:async(_stage,_system,input)=>{
      if (!input.局部修正) return {...plan,action:"clarify",text:original};
      assert.equal(input.局部修正.是否问句,true);
      assert.equal(input.局部修正.保留末问,original.endsWith(next)?next:undefined);
      return {text:original.endsWith(next)?next.replace(/？$/u,"?"):next};
    }},dial);
    const result=await b.decide("这边怎么收费呀？");
    assert.equal(result.text,next);
    assert.equal(result.warning,undefined);
    assert.equal(result.repairRejected,undefined);
    assert.equal(b.progress().positions,undefined);
  }
});

test("原稿只需去掉未核实数字，重拟不应把简短附和变成新一问",async()=>{
  const original="嗯，云舟L是轿车旗舰，混动26.42万起，您可以先做个参考。";
  const returned="好的，云舟L是轿车旗舰，您想了解哪方面？";
  const b=openStudio({scenarios,expressive:true,generate:async(_stage,_system,input)=>{
    if (!input.局部修正) return {...plan,text:original,voice:["平常","自然","交还"]};
    assert.deepEqual(input.局部修正,{动作:"reply",是否问句:false});
    return {text:returned};
  }},dial);
  const result=await b.decide("嗯。");
  assert.equal(result.text,"这点我还没核实清楚，怕跟您说错了。");
  assert.equal(result.repairRejected.rule,"repair_statement_question");
  assert.equal(result.repairRejected.verdict,"model");
  assert.equal(result.repairRejected.actual.text,returned);
  assert.equal(result.repairRejected.required.originalText,original);
});

test("失败补稿遇到纯附和时，只在上一句陈述完播且无待答时做简短承接",async()=>{
  for (const {prior,receipt="done",options={},expected} of [
    {prior:"图书馆周末也开放。",expected:true},
    {prior:"图书馆周末也开放。",receipt:"interrupted",expected:false},
    {prior:"您想周末来吗？",expected:false},
    {prior:"请您告诉我准备哪天来。",expected:false},
    {prior:"图书馆周末也开放。",options:{prosody:{pitchTrend:"上扬"}},expected:false},
    {prior:"图书馆周末也开放。",options:{revisions:[{临时片段:"不用",正式片段:"嗯。"}]},expected:false}
  ]) {
    const b=openStudio({scenarios,expressive:true,generate:async(_stage,_system,input)=>{
      if (input.客户本句!=="嗯。") return {...plan,text:prior,pending:"暂无",voice:["平常","自然","引导"]};
      return input.局部修正?{text:"费用目前不清楚。还想听什么？"}:
        {...plan,text:"周末费用8765元。",voice:["平常","自然","交还"]};
    }},dial);
    const reply=await b.decide("我想了解一下。");
    b.played(reply.text,receipt,"reply");
    const result=await b.decide("嗯。",options);
    assert.equal(result.repairRejected?.recovery?.kind,expected?"acknowledged":undefined,prior);
    assert.equal(result.text==="好的，我知道了。",expected,prior);
    assert.equal(b.progress().positions,undefined);
  }
});

test("失败补稿只保留经当前资料证实的独立前句，不保留改动作或办理承诺",async()=>{
  const answer="周末可以在前台办理。";
  const question="您还想了解什么？";
  for (const [knowledge,returned,expected] of [
    [answer,{text:answer+question,action:"reply"},true],
    ["",{text:answer+question},false],
    [answer,{text:answer+"不过您是首次来吗？"},false],
    [answer,{text:answer+question,action:"end"},false],
    [answer,{text:answer+question,ask:question},false],
    ["我已经为您提交了申请。",{text:"我已经为您提交了申请。"+question},false]
  ]) {
    const b=openStudio({scenarios,expressive:true,generate:async(_stage,_system,input)=>input.局部修正?returned:
      {...plan,text:answer+"费用是8765元。",pending:"暂无",voice:["平常","自然","交还"]}},
    {...dial,materials:{...dial.materials,knowledge}});
    const result=await b.decide("周末能在前台办理吗？");
    assert.equal(result.repairRejected?.recovery?.kind,expected?"kept_statement":undefined,returned.text);
    assert.equal(result.text===answer,expected,returned.text);
    assert.doesNotMatch(result.text,/提交了申请|\?|？|8765/u);
  }
});

test("本机外呼混合稿的竞品断言和重复问句都不播，仍可保留唯一的资料参考价",async()=>{
  const first={action:"reply",voice:["平常","自然","交还"],items:[],sources:[],
    text:"竞品A5是纯电轿车，眼光不错。我们这里对应的轿车是云舟L，混动26.42万起，定位轿车旗舰。您想先了解哪方面？",
    ask:"",progress:"了解车型",pending:"暂无",marks:[]};
  const returned={text:"竞品A5是轿车，我们这边云舟L也是轿车，可以了解一下。"};
  const knowledge="## 云舟L\n定位：轿车\n参考价：混动26.42万起\n购车权益：现金1万，可叠加置换\n配置与选装：1.8万领航权益券；增购3万积分";
  const role=scenarios.find(item=>item.id==="outbound");
  const freshPrice={...first,sources:["云舟L"],text:"竞品A5是款挺受关注的轿车。我们这边同类型的可以看看云舟L，混动轿车，公开参考价26.42万起，还有1.8万领航权益券。您想多了解哪方面？"};
  const freshCashPrice={...first,sources:["云舟L"],text:"竞品A5是款不错的轿车。我们这边同类型的可以看看云舟L，混动版公开参考价26.42万起，现金优惠1万还能叠加置换。您想先了解哪方面？"};
  const validPriceExtraQuestion={...first,sources:["云舟L"],text:"竞品A5挺有眼光的。我们这边同类型的是云舟L，轿车旗舰，混动26.42万起，还有1.8万领航权益券和增购3万积分。您想多了解哪方面？"};
  for (const [customer,altered,retained,reply=returned] of [
    ["嗯，最近在看竞品A5。",first,true],
    ["嗯，最近在看竞品A5。",first,true,{text:"好的，您先了解，有需要随时说。"}],
    ["嗯，最近在看竞品A5。",validPriceExtraQuestion,true,{text:"竞品A5是款不错的车，我们这边云舟L也是轿车，可以了解一下。"}],
    ["嗯，最近在看竞品A5。",freshPrice,true],
    ["嗯，最近在看竞品A5。",freshCashPrice,true],
    ["嗯，最近在看竞品A5。",{...first,text:first.text.replace("混动26.42万起","纯电26.42万起")},false],
    ["嗯，最近在看竞品A5。",{...first,text:first.text.replace("混动26.42万起","混动26.42万落地")},false],
    ["嗯。",first,false]
  ]) {
    const b=openStudio({scenarios,expressive:true,missionMode:"ledger",generate:async(stage,_system,input)=>{
      if (stage==="plan") return {action:"keep"};
      return input.局部修正?reply:altered;
    }},{scenarioId:role.id,brief:role.brief,materials:{...role.materials,knowledge},behavior:defaults});
    const result=await b.decide(customer);
    assert.equal(result.repairRejected?.recovery?.kind,retained?"kept_verified_price":undefined);
    if (reply.text==="好的，您先了解，有需要随时说。") assert.equal(result.repairRejected.rule,"repair_price_omitted");
    assert.equal(result.text.includes("混动26.42万起"),retained);
    assert.doesNotMatch(result.text,/纯电|竞品A5|\?|？/u);
    assert.equal(b.progress().positions,undefined);
  }
});

test("关闭评分时，只在触发拦截的实际交付轮发一次证据",async t=>{
  const spoken=[],events=[],original="费用是8765元。您哪天要用？";
  const services={scenarios,expressive:true,meter:{estimatedYuan:()=>0},
    generate:async(stage,_system,input)=>{
      assert.equal(stage,"dialogue");
      if (input.客户本句==="请继续。") return {...plan,text:"您说，我在听。"};
      if (!input.局部修正) return {...plan,action:"clarify",text:original};
      return {text:"我帮您办一下。"};
    },async speak(text,_signal,emit){spoken.push(text);emit(Buffer.alloc(10));}};
  services.openStudio=dial=>openStudio(services,dial);
  const session=studioSession(services,event=>events.push(event));
  t.after(session.close);
  session.receive({type:"dial",...dial,scoring:false});
  await flush();
  session.receive({type:"play",id:1});session.receive({type:"done",id:1});
  session.receive({type:"text",text:"怎么收费？",inputId:24});
  await flush();
  const details=events.find(event=>event.type==="repairRejected");
  assert.equal(details.inputId,24);
  assert.deepEqual(details.inputIds,[24]);
  assert.equal(details.detail.actual.text,"我帮您办一下。");
  assert.equal(details.detail.required.originalText,original);
  assert.doesNotMatch(spoken.at(-1),/8765|帮您办/u);
  session.receive({type:"play",id:2});session.receive({type:"done",id:2});
  session.receive({type:"text",text:"请继续。",inputId:25});
  await flush();
  assert.equal(events.filter(event=>event.type==="repairRejected").length,1);
  assert.equal(events.some(event=>event.type==="score"),false);
});
