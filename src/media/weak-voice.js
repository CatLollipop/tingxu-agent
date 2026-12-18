"use strict";

// 只处理工作台非重叠的 8 kHz PCM16。复用云端原识别连接，不缓存整句或修改上行原声。
// 40 ms 的去直流能量和周期峰只用于判断像不像发声，不据此补字、断句或确认业务意图。
function weakVoice() {
  const frame=new Float64Array(320);
  let size=0,floor=Infinity,peak=0,voiced=0,run=0,longest=0,count=0,first,last;
  function observe() {
    let mean=0,power=0,cross=0;
    for(const x of frame) mean+=x;
    mean/=frame.length;
    for(let i=0;i<frame.length;i++) {
      const x=frame[i]-=mean;
      power+=x*x;
      if (i && (x>=0)!==(frame[i-1]>=0)) cross++;
    }
    const rms=Math.sqrt(power/frame.length);
    if (++count<=6) floor=Math.min(floor,rms);
    peak=Math.max(peak,rms);
    // 只补充轻声的观测。低频嗡声、白噪音和无明显调制的平稳音不记发声。
    if (peak>520 || rms<75 || cross<5 || cross>130) {
      run=0;
      return;
    }
    let best=0;
    for(let lag=16;lag<=100;lag++) {
      let corr=0,sum=0;
      for(let i=lag;i<frame.length;i++) {
        const x=frame[i],y=frame[i-lag];
        corr+=x*y;
        sum+=x*x+y*y;
      }
      if (sum) best=Math.max(best,2*corr/sum);
    }
    if (best<0.52 || best>0.995) {
      run=0;
      return;
    }
    first??=count;
    last=count;
    voiced++;
    longest=Math.max(longest,++run);
  }
  function possible() {
    // 至少 280 ms 具有带声特征，跨越 480 ms，含连续 160 ms。短应声没有充分证据。
    return peak<=520 && peak>=130 && peak>=5*floor && voiced>=7 && longest>=4 && last-first>=11;
  }
  function push(pcm) {
    if (pcm.length%2 || peak>520) return;
    for(let i=0;i<pcm.length;i+=2) {
      frame[size++]=pcm.readInt16LE(i);
      if (size===frame.length) {
        observe();
        size=0;
        if (peak>520) break;
      }
    }
  }
  return {push,possible};
}
module.exports={weakVoice};
