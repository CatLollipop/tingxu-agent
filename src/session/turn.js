"use strict";

// 上行 8 kHz / 单声道 / PCM16。VAD 的 durationMs 包含间歇与拖音，不能当成字数。
// 每 20 ms 只留下去直流后的能量。超过 3 秒（含预卷与尾静音）就不再尝试短附和。
function observeOverlap(id,remainingMs,statement="",previous="",playedMs) {
  const powers=[];
  let valid=true;
  function push(pcm) {
    if (!valid || pcm.length%320 || powers.length+pcm.length/320>150) {
      valid=false;
      return;
    }
    for (let offset=0;offset<pcm.length;offset+=320) {
      let sum=0,squares=0;
      for (let i=offset;i<offset+320;i+=2) {
        const x=pcm.readInt16LE(i);
        sum+=x;
        squares+=x*x;
      }
      powers.push(squares/160-(sum/160)**2);
    }
  }
  function reason(text,prosody) {
    const {durationMs,pitchTrend}=prosody||{};
    if (!valid || !(durationMs<=1600) || pitchTrend==="上扬") return;
    // 只考虑语气助词和简单附和。疑问、否认、单字指令、带任何补充的终稿都交还对话决策。
    const word=text.replace(/[，,\s]/gu,"").replace(/[。.]+$/u,"");
    const hum=/^[嗯唔哦]{1,2}$/u.test(word);
    // 在完整陈述中应和，与回答新问题分开。只能处理纯应声，不能消耗新的许可。
    // 上一轮客户已经单独表态时，允许在播报中段识别原样重叠的应声。
    const echo=word.match(/^[嗯唔哦啊]?(是|对|好|可以)的?(?:\1的?)?$/u);
    if (echo && powers.length && durationMs<=1100) {
      const last=previous.replace(/[，,\s]/gu,"").replace(/[。.]+$/u,"");
      const repeated=last.match(/^[嗯唔哦啊]?(是|对|好|可以)的?$/u);
      if (remainingMs>900 && repeated?.[1]===echo[1] && word.indexOf(echo[1])!==word.lastIndexOf(echo[1]))
        return "重复应声";
      // 已听见的时长与剩余缓冲不是一回事。长介绍末尾自带问句时，
      // 仅在按每秒十字估算仍明显没到提问句时放宽。这个估算不能作为许可依据。
      const q=statement.search(/[?？]/u);
      const intro=q<0?statement:statement.slice(0,q).replace(/[^。！!]*$/u,"");
      const early=Number.isFinite(playedMs) && playedMs>=0 &&
        intro.replace(/[^\p{Script=Han}]/gu,"").length*100>playedMs+500;
      if (statement && (q<0 || early) && remainingMs>=320 && /^[嗯唔哦啊]?(是|对|好)的$/u.test(word))
        return "陈述中附和";
      if (last===word && repeated && word.length>=3 && durationMs<=800 && remainingMs>=200)
        return "沿用上轮应声";
    }
    if (!hum && !/^[嗯唔哦]?[好对]$/u.test(word)) return;
    const middle=remainingMs>900;
    if (middle && durationMs<=800) return "中段短附和";
    // 余量是暂停时已缓冲的可播时长，不能据此认定客户已听完问题。临近句尾时
    // 独立的肯定词可能是答案。缺少声学佐证时也不扩大续播范围。
    if (remainingMs<320 || (!hum && word.length===1)) return;
    const floor=Math.max(160**2,Math.max(...powers)/16);
    const first=powers.findIndex(v=>v>=floor);
    if (first<0) return;
    const last=powers.findLastIndex(v=>v>=floor);
    const span=last-first+1;
    // 两个音节之间允许短暂换气。单一鼻音拖长时则要求能量持续，避免把后续发言当成拖音。
    const maxGap=word.length===2?10:4;
    let voiced=0,gap=0;
    for (let i=first;i<=last;i++) {
      if (powers[i]>=floor) {voiced++;gap=0;}
      else if (++gap>maxGap) return;
    }
    if (voiced<6) return;
    if (span<=30 && (hum || durationMs<=800)) return "短促应声";
    if (middle && hum && span<=70 && voiced/span>=0.85) return "中段连续拖音";
  }
  return {id,push,reason};
}
module.exports={observeOverlap};
