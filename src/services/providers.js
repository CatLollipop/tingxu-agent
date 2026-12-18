"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);
const WebSocket=require("ws");
const {randomUUID,createHmac}=require("node:crypto");
const {LabError}=require("./config");
const {studioTrace}=require("./trace");
const {readStudioStream}=require("./stream");
const {fetchOperatorModel,OperatorModelError}=require("./operator-model-transport");
const encode=x=>encodeURIComponent(x).replace(/[!'()*]/g,c=>"%"+c.charCodeAt(0).toString(16).toUpperCase());
const uid=()=>randomUUID().replaceAll("-","");
const operatorRequest=(stage,options)=>(stage==="correction" && options?.replyRevision===true) ||
  (stage==="advisor" && options?.operatorCoaching===true);

// 错误正文可能长时间不结束。主动释放连接，保留原请求的状态码作为故障依据。
function releaseErrorBody(res) {
  res.body?.cancel().catch(()=>{});
}

async function tokenFor({accessKeyId,accessKeySecret}) {
  const args={AccessKeyId:accessKeyId,Action:"CreateToken",Format:"JSON",RegionId:"cn-shanghai",
    SignatureMethod:"HMAC-SHA1",SignatureNonce:randomUUID(),SignatureVersion:"1.0",
    Timestamp:new Date().toISOString().replace(/\.\d+Z$/,"Z"),Version:"2019-02-28"};
  const qs=Object.keys(args).sort().map(k=>k+"="+encode(args[k])).join("&");
  const signature=createHmac("sha1",accessKeySecret+"&").update("GET&%2F&"+encode(qs)).digest("base64");
  const res=await fetch("https://nls-meta.cn-shanghai.aliyuncs.com/?"+qs+"&Signature="+encode(signature),
    {signal:AbortSignal.timeout(6000),redirect:"error"});
  if (!res.ok) {
    releaseErrorBody(res);
    const error=new LabError("阿里云识别鉴权失败，请检查本机连接配置。");
    error.transient=res.status>=500;
    throw error;
  }
  const {Token}=await res.json();
  if (!Token?.Id) throw new LabError("未获取到识别服务令牌。");
  return Token;
}

// 声音随录随传，同一段可跨多个自然断句。只合并 SentenceEnd，临时稿只能用于展示和试算。
function listen({aliyun,getToken,meter},onPartial) {
  const task=uid(), rate=8000, complete=[], queue=[];
  let ws,started=false,stopped=false,closed=false,total=0,finish,fail,timeout;
  const result=new Promise((resolve,reject)=>{finish=resolve;fail=reject;});
  function end(error) {
    if (closed) return;
    closed=true;
    clearTimeout(timeout);
    ws?.terminate();
    if (error) fail(error);
    else finish(complete.join("").trim());
  }
  const problem=()=>end(new LabError("语音识别中断，未将临时转写用于答复。"));
  const send=name=>ws.send(JSON.stringify({header:{message_id:uid(),task_id:task,namespace:"SpeechTranscriber",
    name,appkey:aliyun.extra.appkey},...(name==="StartTranscription"?{payload:{format:"pcm",sample_rate:rate,
      enable_intermediate_result:true,enable_punctuation_prediction:true,enable_inverse_text_normalization:true,
      disfluency:false,max_sentence_silence:550,enable_multi_thresh_mod:true}}:{})}));
  function flush() {
    if (!started || closed) return;
    for (const audio of queue.splice(0)) ws.send(audio);
    if (stopped) send("StopTranscription");
  }
  timeout=setTimeout(problem,31000);
  async function start() {
    const token=await getToken(()=>!closed);
    if (closed) return;
    meter.record("ASR",60000);
    const query=new URLSearchParams({appkey:aliyun.extra.appkey,token,format:"pcm",sample_rate:String(rate)});
    ws=new WebSocket(aliyun.url+"?"+query,{handshakeTimeout:5000});
    ws.on("error",problem).on("close",problem).on("open",()=>send("StartTranscription"));
    ws.on("message",buf=>{
      try {
        const {header,payload}=JSON.parse(buf);
        if (closed) return;
        if (header.task_id!==task || header.status!==20000000) return problem();
        switch (header.name) {
          case "TranscriptionStarted": started=true; flush(); break;
          case "TranscriptionResultChanged": onPartial(complete.join("")+(payload.result||"")); break;
          case "SentenceEnd":
            if (payload.result) complete.push(payload.result);
            onPartial(complete.join(""),true); break;
          case "TranscriptionCompleted": if (stopped) end(); else problem(); break;
          case "TaskFailed": problem(); break;
        }
      } catch {problem();}
    });
  }
  start().catch(err=>err instanceof LabError?end(err):problem());
  return {result,write(pcm) {
    if (closed || stopped) return;
    total+=pcm.length;
    if (total>24*rate*2 || pcm.length%2) return problem();
    queue.push(pcm);
    flush();
  },stop() {
    if (stopped || closed) return;
    stopped=true;
    if (!total) return end(new LabError("没有收到录音，请检查麦克风。"));
    flush();
  },cancel:problem};
}

async function understand(llm,meter,trace,stage,system,input,signal,grammar,instructions,options) {
  const scoring=stage==="expect" || stage==="assess";
  const correction=stage==="correction";
  const replyRevision=correction && options?.replyRevision===true;
  const fromOperator=operatorRequest(stage,options);
  const operatorLabel=replyRevision?"提炼模型":"培养模型";
  const qwenThinking=replyRevision && llm.provider==="qwen";
  const studio=scoring || correction || stage==="dialogue" || stage==="plan" || stage==="hearing" || stage==="question" || stage==="strategy";
  const direct=studio || stage==="advisor";
  const stream=qwenThinking || stage==="dialogue" && llm.provider==="deepseek" && typeof options?.onReplyText==="function";
  if (!direct && (stage!=="unified" || !grammar)) throw new LabError("本次体验仅允许单次语义理解。");
  // 云端对话接口不接受本机解码器的 GBNF 参数。动作、主题来自当前版本，返回仍走同一解析器。
  const topics=grammar?.split("\n")[3].split(" ::= ")[1];
  const content=direct?instructions:instructions+"\n"+
    prompt("unified").replaceAll("{{topics}}",()=>topics);
  // 运营手动带教和后台规划可用深度思考，通话中的临时稿、正式答复和重拟仍走快答。
  const deep=llm.provider==="deepseek" && (replyRevision ||
    (stage==="question" || stage==="strategy") && options?.deepPlanning===true);
  const generation=deep
    ?{thinking:{type:"enabled"},reasoning_effort:"high",max_tokens:replyRevision?8192:2048}
    :qwenThinking?{enable_thinking:true,max_tokens:8192}
    :{...(llm.provider==="deepseek"?{thinking:{type:"disabled"}}:{enable_thinking:false}),temperature:0,
      max_tokens:correction?4608:scoring?768:studio?480:stage==="advisor"?320:200};
  // Qwen Flash 思考模式走流式最终正文，在本机校验 JSON。
  const body=JSON.stringify({model:llm.model,...generation,...(qwenThinking?{}:{response_format:{type:"json_object"}}),
    ...(stream?{stream:true,stream_options:{include_usage:true}}:{}),
    messages:[{role:"system",content},{role:"user",content:JSON.stringify(input)}]});
  if (Buffer.byteLength(body)>(studio?128*1024:34000)) throw new LabError("上下文超出本机体验长度，请重新开始。");
  signal?.throwIfAborted();
  meter.record("LLM",llm.provider==="deepseek"?60000:50000);
  // 只观察真实请求。预判被复用时这里不会再进入，不补造一次正式调用。
  const url=llm.url+"/chat/completions",method="POST";
  const finish=trace?.start({stage,url,method,body,retry:!!input?.重拟要求});
  let httpStatus,response,releaseRoute;
  // 候选在提交后也会被清理。只在请求仍进行时转发撤销，避免正常结束后误杀可复用的连接。
  const transfer=stream && signal?new AbortController():null;
  const abort=()=>transfer.abort(signal.reason);
  if (transfer) signal.addEventListener("abort",abort,{once:true});
  try {
    signal?.throwIfAborted();
    const request={method,redirect:"error",signal:transfer?.signal??signal,body,
      // 未断句的稿子经常被后续识别推翻。HTTP/1.1 撤销请求会带走底层连接。
      // 将它们与提问规划、云端断句和正式答复隔离，保留后者可复用的连接。
      ...(fromOperator && llm.operators?{dispatcher:llm.operators}:
        studio && llm.pool?{dispatcher:scoring || correction?llm.reviews:options?.interim?llm.trials:llm.pool}:{}),
      headers:{Authorization:"Bearer "+llm.key,"Content-Type":"application/json"}};
    let res;
    if (fromOperator) ({response:res,release:releaseRoute}=await fetchOperatorModel(url,request,operatorLabel));
    else res=await fetch(url,request);
    httpStatus=res.status;
    if (!res.ok) {
      releaseErrorBody(res);
      if (fromOperator) {
        if (res.status===401 || res.status===403) throw new OperatorModelError(operatorLabel+"鉴权失败，请检查本机模型配置。");
        if (res.status===402) throw new OperatorModelError(operatorLabel+"余额不足，请检查模型账户。");
        if (res.status===429) throw new OperatorModelError(operatorLabel+"请求太多，请稍后重试。",429);
        if (res.status>=500) throw new OperatorModelError(operatorLabel+"服务暂时不可用，请稍后重试。");
        throw new OperatorModelError(operatorLabel+"未接受本次请求，请检查模型配置（HTTP "+res.status+"）。");
      }
      throw new LabError("大模型请求未成功，状态码 "+res.status+"。");
    }
    try {
      response=stream && /^text\/event-stream(?:;|$)/i.test(res.headers?.get?.("content-type"))
        ?await readStudioStream(res.body,signal,options.onReplyText,options.onVoice):await res.json();
    } catch (error) {
      signal?.throwIfAborted();
      if (fromOperator) throw new OperatorModelError("没有收到"+operatorLabel+"的完整结果，请重试。");
      throw error;
    }
    signal?.throwIfAborted();
    const item=response.choices?.[0];
    if (item?.finish_reason!=="stop" || !item.message?.content) {
      if (fromOperator) throw new OperatorModelError(operatorLabel+"没有返回完整结果，请重试。");
      throw new LabError("大模型未返回完整标注。");
    }
    let parsed;
    try {parsed=JSON.parse(item.message.content);}
    catch {
      if (fromOperator) throw new OperatorModelError(operatorLabel+"返回的结果格式有误，请重试。");
      throw new LabError("大模型没有返回完整决策。");
    }
    finish?.("done",{httpStatus,response});
    return parsed;
  } catch (err) {
    const cancelled=signal?.aborted || err?.name==="AbortError";
    const error=cancelled?"请求已取消":err instanceof LabError?err.message:"大模型连接或响应异常";
    finish?.(cancelled?"cancelled":"error",{httpStatus,response,error});
    throw err;
  } finally {
    if (transfer) signal.removeEventListener("abort",abort);
    releaseRoute?.();
  }
}

const {createSpeaker}=require("../media/minimax-speaker");

function providers(config,meter) {
  // 令牌只在当前服务实例内复用。开场预取与第一帧可同时到达，共用在途请求。
  // 失败后清空在途状态，下一次真实识别仍可重取，预取本身不创建识别任务。
  let token,refresh;
  function requestToken(preload) {
    if (token && token.ExpireTime*1000>=Date.now()+90000) return token.Id;
    if (!refresh) {
      const pending=tokenFor(config.aliyun.extra).then(value=>{
        token=value;
        return value.Id;
      }).finally(()=>{refresh=null;});
      refresh={preload,pending};
    }
    return refresh.pending;
  }
  const deps={...config,meter,async getToken(active){
    const joined=refresh?.preload,at=Date.now();
    try {return await requestToken(false);}
    catch (err) {
      // 只补救刚加入的开场预取。保留本句录音队列，避免重试已取消、配置错误或久等的请求。
      const transient=err.transient || err.name==="TimeoutError" || err instanceof TypeError;
      if (!joined || !transient || !active() || Date.now()-at>=1000) throw err;
      return requestToken(false);
    }
  }};
  const llm=config.deepseek||config.qwen;
  // 生成开场规划后，客户通常要过数秒才会说完。跨话轮只保留同一服务的传输连接，
  // 不缓存正文或授权。保留并发余量，避免后台规划排在当前回答前面。
  let studioLlm;
  function dialogueModel() {
    if (llm.provider!=="deepseek") return llm;
    if (!studioLlm) {
      const {Pool}=require("undici");
      const pool=()=>new Pool(new URL(llm.url).origin,{connections:6,keepAliveTimeout:30000,keepAliveMaxTimeout:30000});
      studioLlm={...llm,pool:pool(),trials:pool(),reviews:pool(),
        operators:new Pool(new URL(llm.url).origin,{connections:2,connectTimeout:4500,keepAliveTimeout:15000})};
    }
    return studioLlm;
  }
  const services={meter,profile:config.profile,models:"阿里云 NLS · "+llm.model+" · MiniMax "+config.minimax.model+ "（本机音色）",
    listen:fn=>listen(deps,fn),generate:(...args)=>understand(operatorRequest(args[0],args[6])?
      dialogueModel():llm,meter,null,...args),
    // 对照入口沿用每次独立连接。工作台为每通创建一个实例，挂断后全部释放。
    speak:(text,signal,emit,style)=>createSpeaker(deps).speak(text,signal,pcm=>emit(pcm),style),
    createSpeaker:()=>createSpeaker(deps),
    withTrace(publish) {
      const trace=studioTrace(publish,llm.key);
      return {...services,withPreview:trace.withPreview,withPromptRequests:trace.withPromptRequests,
        generate:(...args)=>understand(dialogueModel(),meter,trace,...args),
        async warmRecognition(){await requestToken(true);}};
    }};
  return services;
}
module.exports={providers};
