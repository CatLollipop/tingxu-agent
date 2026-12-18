"use strict";
// 将浏览器设备采样率按时间累计到电话端的 8 kHz，约 40 ms 发送一次。
class PhoneCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.pcm=new Int16Array(320);
    this.i=this.sum=this.count=this.phase=0;
    this.port.onmessage=()=>{
      if (this.i) this.port.postMessage(this.pcm.slice(0,this.i));
      this.port.postMessage(null);
      this.stopped=true;
    };
  }
  process(inputs) {
    if (this.stopped) return false;
    const mono=inputs[0]?.[0];
    if (!mono) return true;
    for (let j=0;j<mono.length;j++) {
      const x=mono[j];
      this.sum+=x;
      this.count++;
      this.phase+=8000;
      if (this.phase<sampleRate) continue;
      this.phase-=sampleRate;
      this.pcm[this.i++]=Math.max(-32768,Math.min(32767,Math.round(this.sum*32768/this.count)));
      this.sum=this.count=0;
      if (this.i===320) {
        // 给帧尾附上采集时钟，主线程忙时也能算出收音至处理之间的等待。
        this.port.postMessage({pcm:this.pcm,endTime:(currentFrame+j+1)/sampleRate});
        this.i=0;
      }
    }
    return true;
  }
}
registerProcessor("phone-capture",PhoneCapture);
