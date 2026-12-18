"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {providers}=require("../src/services/providers");

function service(log,provider="deepseek",url="https://model.invalid") {
  const llm={provider,url,model:provider+"-flash",key:"mock-key"};
  return providers({[provider]:llm,minimax:{model:"unit"}},{record(){}}).withTrace(e=>log.push(e));
}
function generate(svc,stage,deepPlanning,signal) {
  return svc.generate(stage,"",{},signal,null,"测试",{deepPlanning});
}
const usage={prompt_tokens:60,completion_tokens:130,completion_tokens_details:{reasoning_tokens:120}};
const plan={options:[{answers:["修好了"],text:"您对这次服务满意吗？"}]};
function result(finish_reason="stop") {
  const message={reasoning_content:"内部草稿",content:JSON.stringify(plan)};
  return Response.json({choices:[{finish_reason,message}],usage});
}

test("深度思考仅作用于明确启用的 DeepSeek 提问规划，后续快答沿用原参数",async t=>{
  const sent=[],log=[],svc=service(log);
  t.mock.method(global,"fetch",async(_,req)=>{
    sent.push(JSON.parse(req.body));
    return result();
  });
  assert.deepEqual(await generate(svc,"question",true),plan);
  const [deep]=sent;
  assert.equal(deep.model,"deepseek-flash");
  assert.equal(deep.thinking.type,"enabled");
  assert.equal(deep.reasoning_effort,"high");
  assert.equal(deep.temperature,undefined);
  assert.equal(deep.max_tokens,2048);
  assert.equal(deep.stream,undefined);
  assert.equal(deep.response_format.type,"json_object");
  assert.deepEqual(log[0].body,deep);
  assert.deepEqual(log[1].response.usage,usage);
  assert.equal(log[1].response.choices[0].message.content,JSON.stringify(plan));
  assert.doesNotMatch(JSON.stringify(log),/reasoning_content|内部草稿/);
  for (const flag of [undefined,false,"true"]) await generate(svc,"question",flag);
  await generate(svc,"dialogue",true);
  await generate(svc,"advisor",true);
  for (const body of sent.slice(1)) {
    assert.equal(body.thinking.type,"disabled");
    assert.equal(body.reasoning_effort,undefined);
    assert.equal(body.temperature,0);
  }
  assert.deepEqual(sent.slice(1).map(b=>b.max_tokens),[480,480,480,480,320]);
  await generate(service(log,"qwen"),"question",true);
  const other=sent.at(-1);
  assert.equal(other.enable_thinking,false);
  assert.equal(other.thinking,undefined);
  assert.equal(other.reasoning_effort,undefined);
  assert.equal(other.max_tokens,480);
});

test("提问规划被截断或取消不接收候选，日志保留用量并移除中间推理",async t=>{
  const log=[],svc=service(log);
  const ctl=new AbortController();
  t.mock.method(global,"fetch",async(_,req)=>{
    if (req.signal) ctl.abort();
    return result(req.signal?"stop":"length");
  });
  await assert.rejects(generate(svc,"question",true),/未返回完整标注/);
  await assert.rejects(generate(svc,"question",true,ctl.signal),{name:"AbortError"});
  assert.deepEqual(log.map(e=>e.phase),["start","error","start","cancelled"]);
  for (const event of [log[1],log[3]]) assert.deepEqual(event.response.usage,usage);
  assert.doesNotMatch(JSON.stringify(log),/reasoning_content|内部草稿/);
});

test("仅手动提炼启用深度思考，安全重连只续送到原模型",async t=>{
  const sent=[],svc=service([],"deepseek","https://api.deepseek.com/v1");
  t.mock.method(global,"fetch",async(url,request)=>{
    sent.push({url,request});
    if (sent.length===1) throw new TypeError("连接超时",{cause:{code:"UND_ERR_CONNECT_TIMEOUT"}});
    if (sent.length===2) return Response.json({Status:0,Answer:[
      {name:"api.deepseek.com.",type:5,data:"example.net."},
      {name:"example.net.",type:1,data:"203.0.114.25"}
    ]});
    return result();
  });
  const input={reply:"手写示范"};
  assert.deepEqual(await svc.generate("correction","",input,undefined,null,"JSON",{replyRevision:true}),plan);
  assert.equal(sent.length,3);
  const [original,dns,retry]=sent;
  assert.match(dns.url,/^https:\/\/cloudflare-dns.com\/dns-query\?name=api.deepseek.com&type=A$/u);
  assert.equal(dns.request.headers.Authorization,undefined);
  assert.equal(dns.request.body,undefined);
  assert.equal(retry.url,original.url);
  assert.equal(retry.request.body,original.request.body);
  assert.notEqual(retry.request.dispatcher,original.request.dispatcher);
  const deep=JSON.parse(retry.request.body);
  assert.equal(deep.thinking.type,"enabled");
  assert.equal(deep.reasoning_effort,"high");
  assert.equal(deep.max_tokens,8192);
  await svc.generate("correction","",input,undefined,null,"JSON");
  assert.equal(JSON.parse(sent.at(-1).request.body).thinking.type,"disabled");
});

test("提炼服务返回 HTTP 错误时给出对应提示，并保留人工重试机会",async t=>{
  const svc=service([]);
  const fetch=t.mock.method(global,"fetch",async()=>new Response("",{status:502}));
  await assert.rejects(svc.generate("correction","",{},undefined,null,"JSON",{replyRevision:true}),
    {statusCode:502,message:/提炼模型服务暂时不可用/u});
  assert.equal(fetch.mock.callCount(),1);
});

test("运营发起培养时恢复连通，通话里的顾问调用不跟随重试",async t=>{
  const svc=service([]);
  let attempts=0;
  let code="ENETUNREACH";
  t.mock.method(global,"fetch",async(_,request)=>{
    assert.equal(JSON.parse(request.body).thinking.type,"disabled");
    if (++attempts===1) throw new TypeError("网络失败",{cause:{code}});
    return result();
  });
  const run=options=>svc.generate("advisor","",{},undefined,null,"JSON",options);
  assert.deepEqual(await run({operatorCoaching:true}),plan);
  assert.equal(attempts,2);
  attempts=0;
  await assert.rejects(run(),{name:"TypeError"});
  assert.equal(attempts,1);
  attempts=0;
  code="ECONNRESET";
  await assert.rejects(run({operatorCoaching:true}),{statusCode:502,message:/培养模型连接中断/u});
  assert.equal(attempts,1);
});

test("Qwen Flash 带教用思考模式的流式正文，跳过中间推理",async t=>{
  let requested;
  const frames=[
    {choices:[{delta:{reasoning_content:"内部推理"}}]},
    {choices:[{delta:{content:JSON.stringify(plan)},finish_reason:"stop"}]},
    {choices:[],usage:{total_tokens:140}}
  ];
  t.mock.method(global,"fetch",async(_,options)=>{
    requested=JSON.parse(options.body);
    return new Response(frames.map(frame=>"data: "+JSON.stringify(frame)+"\n\n").join("")+"data: [DONE]\n\n",
      {headers:{"Content-Type":"text/event-stream"}});
  });
  const log=[];
  const svc=service(log,"qwen");
  assert.deepEqual(await svc.generate("correction","",{},undefined,null,"JSON",{replyRevision:true}),plan);
  assert.equal(requested.enable_thinking,true);
  assert.equal(requested.stream,true);
  assert.equal(requested.response_format,undefined);
  assert.doesNotMatch(JSON.stringify(log),/内部推理/u);
});
