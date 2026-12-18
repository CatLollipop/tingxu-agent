"use strict";
const {spawn}=require("node:child_process");
const {createInterface}=require("node:readline");
const {join,resolve}=require("node:path");

// 一个工作台共享一个常驻 CPU 模型。只传本段音频和临时序号，子进程不继承服务密钥。
// 失败显式通知调用方。队列满时保留主路，避免每通排在其他长语音后面等待。
function openSecondAsr({model,python="python3"}) {
  const child=spawn(python,["-I","-u",join(__dirname,"second-asr.py"),resolve(model)],
    {stdio:["pipe","pipe","ignore"],env:{PATH:process.env.PATH,PYTHONIOENCODING:"utf-8"}});
  const jobs=new Map();
  let sequence=0,closed=false,started=false,resolveReady,rejectReady;
  const ready=new Promise((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});
  const startup=setTimeout(close,15000);
  function close() {
    if (closed) return;
    closed=true;
    clearTimeout(startup);
    if (!started) rejectReady(new Error("复听进程未就绪，请检查 Python、sherpa-onnx 与本地模型目录。"));
    for (const finish of jobs.values()) finish({status:"offline"});
    child.kill();
  }
  child.once("error",close).once("exit",close);
  child.stdin.on("error",close);
  child.stdout.on("error",close);
  const lines=createInterface({input:child.stdout});
  lines.on("error",close).on("line",line=>{
    if (closed) return;
    let msg;
    try {msg=JSON.parse(line);} catch {return close();}
    if (!started && msg?.ready) {
      clearTimeout(startup);
      started=true;
      resolveReady();
      return;
    }
    const finish=jobs.get(msg?.id);
    if (!finish) return;
    const text=typeof msg.text==="string"?msg.text.trim():undefined;
    if (msg.error || typeof text!=="string" || text.length>240 || /[<>\p{Cc}\p{Cs}]/u.test(text))
      return finish({status:"invalid"});
    finish({status:text?"ok":"empty",text});
  });
  function decode(pcm) {
    if (!started || closed) return Promise.resolve({status:"offline"});
    if (jobs.size>=2) return Promise.resolve({status:"busy"});
    if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length>24*16000 || pcm.length%2)
      return Promise.resolve({status:"invalid"});
    return new Promise(resolve=>{
      const id=++sequence;
      // 解码卡死时销毁进程，避免迟到的结果进入另一段话。
      const timer=setTimeout(close,3000);
      jobs.set(id,result=>{
        clearTimeout(timer);
        jobs.delete(id);
        resolve(result);
      });
      child.stdin.write(JSON.stringify({id,audio:pcm.toString("base64")})+"\n");
    });
  }
  return {ready,decode,close};
}
module.exports={openSecondAsr};
