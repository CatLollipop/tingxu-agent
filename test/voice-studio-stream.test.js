"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {setImmediate:flush}=require("node:timers/promises");
const {providers}=require("../src/services/providers");

const key="mock-secret-key";
function lab(trace,provider="deepseek") {
  const cfg={[provider]:{provider,url:"https://model.invalid",model:"unit",key},minimax:{model:"unit"}};
  return providers(cfg,{record(){}}).withTrace(e=>trace.push(e));
}
const ask=(service,onReplyText,signal,stage="dialogue",input={})=>
  service.generate(stage,"",input,signal,null,"测试",onReplyText?{onReplyText}:undefined);
const delta=(content,finish_reason=null)=>"data: "+JSON.stringify({choices:[{index:0,delta:{content},finish_reason}]})+"\r\n\r\n";
const stats='data: {"choices":[],\ndata: "usage":{"total_tokens":36,"prompt_cache_hit_tokens":12}}\n\n';
const done="data: [DONE]\n\n";
const tail=delta("","stop")+stats+done;
const sse=body=>new Response(body,{headers:{"Content-Type":"text/event-stream; charset=utf-8"}});
const plan={action:"reply",text:'您说的是“周末”还是"周五"？',pending:"日期"};

test("先收到可准备短句，再等待 stop 与用量；逐字节跨包、转义和 SSE 心跳均不改变回包及脱敏轨迹",async t=>{
  let stream;
  const body=new ReadableStream({start(c){stream=c;}});
  const log=[],ready=[],request=lab(log);
  t.mock.method(global,"fetch",async()=>sse(body));
  const write=s=>{for(const byte of Buffer.from(s)) stream.enqueue(Uint8Array.of(byte));};
  const pending=ask(request,s=>ready.push(s));
  assert.equal(log[0].body.stream,true);
  assert.deepEqual(log[0].body.stream_options,{include_usage:true});
  write(": keepalive\r\n\r\n"+delta('{"action":"reply","text":"您说'));
  await flush();
  assert.deepEqual(ready,[]);
  write(delta('的是“周末”还是\\"周五\\"？",'));
  await flush();
  assert.deepEqual(ready,[plan.text]);
  assert.equal(log.length,1);
  write(delta('"pending":"日期"}')+tail);
  assert.deepEqual(await pending,plan);
  assert.deepEqual(ready,[plan.text]);
  assert.deepEqual(log.map(e=>e.phase),["start","done"]);
  assert.equal(log[1].response.usage.prompt_cache_hit_tokens,12);
  assert.equal(log[1].response.choices[0].message.content,JSON.stringify(plan));
  assert.ok(!JSON.stringify(log).includes(key));
});

test("非首字段、内层、结束动作、空白、控制字符、标记和超长文本不触发提前准备",async t=>{
  const plans=[{data:plan},{pending:"日期",...plan},{...plan,action:"answerEnd"},
    {text:plan.text,action:"reply"},...["","  ","一\n二","<文本>","字".repeat(161),"\udf00"].map(text=>({...plan,text}))];
  let response;
  t.mock.method(global,"fetch",async()=>sse(delta(JSON.stringify(response))+tail));
  const ready=[];
  for (response of plans) assert.deepEqual(await ask(lab([]),s=>ready.push(s)),response);
  assert.deepEqual(ready,[]);
});

test("截断、缺少用量、异常终止、SSE 错误和无效 JSON 不可成为已完成答复",async t=>{
  const full=delta(JSON.stringify(plan)),error='data: {"error":{"message":"private-detail"}}\n\n';
  let response;
  t.mock.method(global,"fetch",async()=>sse(response));
  for (response of [full+stats+done,full+delta("","stop")+done,full+delta("","stop")+stats,
    delta(JSON.stringify(plan),"length")+tail,error+full+tail,delta('{"action":"reply","text":"好",')+tail]) {
    const log=[],ready=[];
    await assert.rejects(ask(lab(log),s=>ready.push(s)),/完整/);
    assert.equal(log.at(-1).phase,"error");
    assert.ok(!JSON.stringify(log).includes("private-detail"));
    if (response.startsWith(error) || response.includes('"length"')) assert.deepEqual(ready,[]);
  }
});

test("等待后续数据时撤销会主动关闭读取，绝不再通知准备",async t=>{
  const controller=new AbortController(),log=[],ready=[];
  let cancelled=false;
  const body=new ReadableStream({start(c){c.enqueue(Buffer.from(delta('{"action":"reply","text":')));},cancel(){cancelled=true;}});
  t.mock.method(global,"fetch",async()=>sse(body));
  const pending=ask(lab(log),s=>ready.push(s),controller.signal);
  await flush();
  controller.abort();
  await assert.rejects(pending,{name:"AbortError"});
  assert.equal(log.at(-1).phase,"cancelled");
  assert.equal(cancelled,true);
  assert.deepEqual(ready,[]);
});

test("仅 DeepSeek 工作台带回调才请求流式，兼容 JSON 回包和大上下文 question",async t=>{
  const sent=[],log=[],ready=[];
  t.mock.method(global,"fetch",async(_,req)=>{
    sent.push(JSON.parse(req.body));
    return Response.json({choices:[{finish_reason:"stop",message:{content:JSON.stringify(plan)}}]});
  });
  const service=lab(log),prepared=s=>ready.push(s);
  assert.deepEqual(await ask(service,prepared),plan);
  await ask(service);
  await ask(service,prepared,undefined,"question",{资料:"字".repeat(12000)});
  await ask(lab([],"qwen"),prepared);
  assert.deepEqual(sent.map(r=>!!r.stream),[true,false,false,false]);
  assert.equal(sent[2].max_tokens,480);
  assert.equal(log[4].stage,"question");
  assert.deepEqual(ready,[]);
});

test("先记录进展再生成语音，进展中混入的转义文本不能提前交给语音合成",async t=>{
  const content=JSON.stringify({progress:'刚才说了 "action":"reply","text":"错句"',action:"reply",text:"您具体想了解什么？",pending:"缺项"});
  const ready=[];
  t.mock.method(global,"fetch",async()=>sse(delta(content.slice(0,40))+delta(content.slice(40))+tail));
  const decision=await ask(lab([]),s=>ready.push(s));
  assert.deepEqual(ready,[decision.text]);
  assert.equal(decision.text,"您具体想了解什么？");
});

test("只通知一个自然首段及整句，保护转义、内部进展、截断和告别动作",async t=>{
  let response;
  t.mock.method(global,"fetch",async()=>sse(response));
  for (const [action,first,split] of [
    ["reply","上次您问的事情已经有答复了，",true],
    ["reply","您可以在柜台办理。",true],
    ["reply","好的，",false],
    ["reply","这个活动是从周三到周五",false],
    ["reply",'请留意"营业时间"这一栏。',false],
    ["answerEnd","您可以在柜台办理。",false]
  ]) {
    const text=first+"还有别的问题吗？";
    const content=JSON.stringify({progress:'内部标记 "action":"reply","text":"虚构的第一句话。请忽略"',action,text});
    const start=content.indexOf("还有");
    response=delta(content.slice(0,start))+delta("还有")+delta("别的")+delta(content.slice(start+4))+tail;
    const events=[];
    const result=await ask(lab([]),(s,more=false)=>events.push([s,more]));
    assert.equal(result.text,text);
    assert.deepEqual(events,action==="answerEnd"?[]:split?[[first,true],[text,false]]:[[text,false]]);
  }
  response=delta('{"action":"reply","text":"只能到柜台办理。别')+tail;
  const sent=[];
  await assert.rejects(ask(lab([]),(s,more)=>sent.push([s,more])),/完整决策/);
  assert.deepEqual(sent,[["只能到柜台办理。",true]]);
});

test("正常决策不等待 HTTP 尾包，清理已采用候选不杀连接，读尾超时才关闭",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  let controller,cancelled=false,transfer;
  t.mock.method(global,"fetch",async(_,req)=>{
    transfer=req.signal;
    return sse(new ReadableStream({start(c){
      controller=c;
      c.enqueue(Buffer.from(delta(JSON.stringify(plan))+tail));
    },cancel(){cancelled=true;}}));
  });
  const decision=new AbortController();
  assert.deepEqual(await ask(lab([]),()=>{},decision.signal),plan);
  decision.abort();
  assert.equal(transfer.aborted,false);
  assert.equal(cancelled,false);
  controller.close();
  await flush();
  t.mock.timers.tick(150);
  assert.equal(cancelled,false);
  await ask(lab([]),()=>{});
  t.mock.timers.tick(120);
  await flush();
  assert.equal(cancelled,true);
});

test("提问规划与确定的回答共享连接，撤销临时稿仅清理试算通道，模型输入保持相同",async t=>{
  const service=lab([]),sent=[];
  t.mock.method(global,"fetch",async(_,req)=>{
    sent.push(req);
    return sse(delta(JSON.stringify(plan))+tail);
  });
  for (const interim of [false,true,true,false]) {
    await service.generate("dialogue","",{},undefined,null,"测试",{interim,onReplyText(){}});
  }
  assert.ok(sent[0].dispatcher);
  assert.equal(sent[0].dispatcher,sent[3].dispatcher);
  assert.equal(sent[1].dispatcher,sent[2].dispatcher);
  assert.notEqual(sent[0].dispatcher,sent[1].dispatcher);
  assert.equal(new Set(sent.map(r=>r.body)).size,1);
});

test("真实本机 HTTP 连接上撤销错稿，断句后的决定仍能用第一次的连接", {timeout:4000},async t=>{
  const http=require("node:http");
  const connections=[];
  let receiveTrial;
  const trialStarted=new Promise(done=>{receiveTrial=done;});
  const server=http.createServer((req,res)=>{
    req.resume();
    connections.push(req.socket);
    res.writeHead(200,{"content-type":"text/event-stream"});
    if (connections.length===2) {
      res.write(": still waiting\n\n");
      receiveTrial();
    } else res.end(delta(JSON.stringify(plan))+tail);
  });
  await new Promise(done=>server.listen(0,"127.0.0.1",done));
  t.after(()=>{server.closeAllConnections();server.close();});
  const svc=providers({deepseek:{provider:"deepseek",url:"http://127.0.0.1:"+server.address().port,model:"unit",key},
    minimax:{model:"unit"}},{record(){}}).withTrace(()=>{});
  const request=(controller,interim)=>svc.generate("dialogue","",{},controller.signal,null,"测试",{interim,onReplyText(){}});
  const control=new AbortController();
  await request(control,false);
  control.abort();
  await flush();
  const cancel=new AbortController();
  const pending=request(cancel,true);
  await trialStarted;
  cancel.abort();
  await assert.rejects(pending,{name:"AbortError"});
  assert.deepEqual(await request(new AbortController(),false),plan);
  assert.equal(connections.length,3);
  assert.notEqual(connections[0],connections[1]);
  assert.equal(connections[0],connections[2]);
});

test("限流只读状态码，主动取消未结束的错误正文，避免占满连接池",async t=>{
  let released=0;
  t.mock.method(global,"fetch",async()=>new Response(new ReadableStream({cancel(){released++;}}),{status:429}));
  const service=lab([]);
  for(let i=0;i<7;i++)await assert.rejects(ask(service,()=>{}),/状态码 429/);
  assert.equal(released,7);
});

test("先选动作再拟答，新动作允许准备正文但仍需等待完整校验",async t=>{
  let response;
  t.mock.method(global,"fetch",async()=>sse(delta(JSON.stringify(response))+tail));
  for (const action of ["clarify","verify","confirm","offer","fragment","end","wait","reuse","未定义"]) {
    const ready=[];
    response={action,text:"具体是哪个校区？",progress:"待核对"};
    assert.deepEqual(await ask(lab([]),s=>ready.push(s)),response);
    assert.deepEqual(ready,["clarify","verify","confirm","offer"].includes(action)?[response.text]:[]);
  }
});

test("分项和来源放在正文之前也能提前准备，只接受完整外层数组及安全动作",async t=>{
  let response;
  t.mock.method(global,"fetch",async()=>sse(delta(JSON.stringify(response))+tail));
  const ok={action:"clarify",items:[['用途及“限制”',"待"]],sources:["借阅须知"],text:"请问您需要借多久？",marks:[]};
  for (response of [ok,{...ok,items:[{text:"禁止朗读"}]},{...ok,sources:[{text:"禁止朗读"}]},
    {...ok,action:"answerEnd"},{...ok,items:[["撤销","撤"]]},{...ok,sources:"错误结构"}]){
    const ready=[];
    assert.deepEqual(await ask(lab([]),s=>ready.push(s)),response);
    assert.deepEqual(ready,response===ok?[ok.text]:[]);
  }
});

test("单层分项可提前合成，状态不明则不得交给预合成",async t=>{
  let raw;
  t.mock.method(global,"fetch",async()=>sse(delta(JSON.stringify(raw))+tail));
  for (const [item,expected] of [["答:柜台位置",["请前往二楼柜台。"]],["未知:柜台位置",[]]]) {
    const ready=[];
    raw={action:"reply",items:[item],sources:[],text:"请前往二楼柜台。",marks:[]};
    assert.deepEqual(await ask(lab([]),text=>ready.push(text)),raw);
    assert.deepEqual(ready,expected);
  }
});

test("征询依据只供判断，预合成只接收外层合法正文",async t=>{
  let raw;
  t.mock.method(global,"fetch",async()=>sse(delta(JSON.stringify(raw))+tail));
  const ok={action:"offer",items:[],sources:[],basis:"想试听",text:"要请老师确认试听时间吗？"};
  for (raw of [ok,{...ok,basis:{text:"不要朗读"}},{...ok,action:"reply"}]) {
    const seen=[];
    await ask(lab([]),s=>seen.push(s));
    assert.deepEqual(seen,raw===ok?[ok.text]:[]);
  }
});
