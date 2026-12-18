"use strict";

// 仅在浏览器判断何时开关一次录音。识别是否定稿仍由 ASR 决定。
(function () {
  const size=320, frameMs=40, lead=6, limit=500; // 8 kHz
  // 云端先在 550 ms 尝试断句。本地留出 90 ms 余量，已有思考停顿的本段再多给 240 ms。
  const tail=16, thinkingTail=22, pauseThreshold=8;

  function measure(pcm) {
    let mean=0;
    for (const v of pcm) mean+=v;
    mean/=size;
    let power=0,absolute=0,crossings=0;
    for (let i=0;i<size;i++) {
      const v=pcm[i]-mean;
      power+=v*v;
      absolute+=Math.abs(v);
      if (i && (v>=0)!==(pcm[i-1]>=mean)) crossings++;
    }
    const rms=Math.sqrt(power/size);
    // 排除直流、低频嗡声与极少数采样点造成的尖峰。
    const candidate=crossings>=5 && absolute>size*rms*0.24;
    return {rms,mean,candidate};
  }

  // 约 80~500 Hz。保留原有声判断，只有可信的周期峰才用于估计句尾音高。
  function analyzePitch(pcm,mean) {
    let before=0,last=0,peak=0,bestLag=0,voiced=false;
    for (let lag=15;lag<=101;lag++) {
      let corr=0,power=0;
      for (let i=lag;i<size;i++) {
        const a=pcm[i]-mean,b=pcm[i-lag]-mean;
        corr+=a*b;
        power+=a*a+b*b;
      }
      const similarity=power?2*corr/power:0;
      if (lag>=16 && lag<=100 && similarity>0.38) voiced=true;
      // 相近的峰优先取最短周期，避免把二倍周期误作音高下降。
      if (lag>=17 && last>before && last>=similarity && last>=0.65 && last>peak+0.08) {
        peak=last;
        bestLag=lag-1;
      }
      before=last;
      last=similarity;
    }
    return {voiced,pitch:bestLag?8000/bestLag:0};
  }

  // 只描述最后一小段的相对变化。汉语声调也会影响音高，不据此断言情绪或结束意图。
  function pitchTrend(values) {
    if (values.length<6 || Math.max(...values)>1.8*Math.min(...values)) return "未知";
    const median=part=>part.sort((a,b)=>a-b)[1];
    const ratio=median(values.slice(-3))/median(values.slice(0,3));
    if (ratio>=1.12) return "上扬";
    if (ratio<=0.89) return "下降";
    return Math.max(...values)<=1.12*Math.min(...values)?"平稳":"未知";
  }

  function createVad() {
    let floor=55,count=0,quiet=0,wasPlaying=false;
    const pre=[],votes=[],pitches=[];
    let span=0,voicedFrames=0,power=0,pause=0;
    function observe({voiced,pitch,rms}) {
      if (!voiced) {
        if (voicedFrames) quiet++;
        return;
      }
      span+=quiet+1;
      pause=Math.max(pause,quiet);
      power+=rms*rms;
      voicedFrames++;
      if (quiet>=3 || !pitch) pitches.length=0;
      if (pitch) pitches.push(pitch);
      if (pitches.length>6) pitches.shift();
      quiet=0;
    }
    function metrics() {
      if (!voicedFrames) return {};
      return {tailMs:quiet*frameMs,prosody:{durationMs:span*frameMs,pauseMs:pause*frameMs,
        energyDb:Math.round(10*Math.log10(power/voicedFrames/32768**2)),pitchTrend:pitchTrend(pitches)}};
    }
    function clearSegment() {
      count=quiet=span=voicedFrames=power=pause=pitches.length=0;
    }
    function reset() {
      floor=55;
      wasPlaying=false;
      pre.length=votes.length=0;
      clearSegment();
    }
    function push(pcm,playing=false) {
      if (!(pcm instanceof Int16Array) || pcm.length!==size)
        throw new TypeError("录音需要 8 kHz 单声道，每帧 320 个 Int16 样本");
      const {rms,mean,candidate}=measure(pcm);
      const level=Math.min(1,Math.sqrt(rms/7200));
      const gate=playing?Math.max(580,4*floor):Math.max(160,2.6*floor);
      const strong=candidate && rms>=gate;
      const voice=candidate && rms>=Math.max(90,1.65*floor)?analyzePitch(pcm,mean):{voiced:false};
      // 只跟踪非带声背景，限制突发噪音对后续轻声的影响。
      if (!voice.voiced) floor+=Math.min((rms-floor)*(rms<floor?0.24:0.12),Math.max(35,floor*0.15));

      let start=false,end=false,frames=[],summary;
      if (count) {
        frames=[pcm];
        count++;
        observe({...voice,rms});
        if (quiet>=(pause>=pauseThreshold?thinkingTail:tail) || count>=limit) {
          end=true;
          summary=metrics();
          clearSegment();
        }
      } else {
        const need=playing?4:3;
        if (wasPlaying!==playing) votes.length=0;
        wasPlaying=playing;
        pre.push(pcm.slice());
        while (pre.length>lead+need) pre.shift();
        if (!strong) votes.length=0;
        else {
          votes.push({...voice,rms});
          if (votes.length>need) votes.shift();
          // 播报尾部等满四帧会错过短插话。连续两帧有声且明显高于回声门限、
          // 能量随发音变化时可先暂停。平稳音、弱声和噪声仍须通过原窗口。
          const prev=votes.at(-2);
          const early=playing && voice.voiced && prev?.voiced &&
            Math.max(rms,prev.rms)>=2*gate && Math.abs(prev.rms-rms)>=0.08*Math.max(prev.rms,rms);
          if (early || (votes.length===need && votes.filter(v=>v.voiced).length>=need-1)) {
            frames=pre.splice(0);
            count=frames.length;
            votes.forEach(observe);
            votes.length=0;
            start=true;
          }
        }
      }
      return {start,end,frames,active:count>0,level,...summary};
    }
    return {push,reset,metrics};
  }

  if (typeof module!=="undefined" && module.exports) module.exports={createVad};
  else globalThis.createVad=createVad;
})();
