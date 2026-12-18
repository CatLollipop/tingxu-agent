"use strict";

const {clean,cited,normalize}=require("./context");

// 型号里的数字、年款和后缀都是区分车型的依据。允许省略品牌词、缩写四位年款。
// 同一位置取最长命中，但“甲和甲 Plus”中单独出现的甲仍是第二个候选。
const key=s=>normalize(s).replaceAll("〇","0").replace(/[零一二三四五六七八九]/gu,
  ch=>"零一二三四五六七八九".indexOf(ch)).replace(/(\d?)十(\d?)/gu,(_,a,b)=>(a||"1")+(b||"0"));
function unbranded(profile,p) {
  const brand=key(profile.tenant).replace(/汽车$/u,"");
  return key(p.name).replace(brand,"");
}
function named(profile,text) {
  let line=key(text);
  const forms=profile.products.flatMap(p=>{
    const name=key(p.name);
    const aliases=[name,unbranded(profile,p)].flatMap(s=>[s,s.replace(/^20(?=\d\d款)/u,"")]);
    return [...new Set(aliases)].filter(n=>n && (n===name || n.length>=2)).map(n=>({p,n}));
  }).sort((a,b)=>b.n.length-a.n.length);
  const names=new Set();
  for (const {p,n} of forms) {
    if (!line.includes(n)) continue;
    names.add(p);
    line=line.replaceAll(n,"|");
  }
  return [...names];
}

// 只保留通话级的车型指代。中断过的候选可以在客户明确要求“换一个”时避开，
// 但不能据此断定对方听过报价，也不能用作“它多少钱”的唯一依据。
function createSelection(profile) {
  const delivered=new Set(),partial=new Set();
  let focus=[],tentative=false,interrupted=false,askedModel=false;
  const names=items=>items.map(p=>p.name);
  function snapshot() {
    return {当前:interrupted?[]:names(focus),待辨认:tentative || interrupted,已介绍:names([...delivered]),未完整介绍:names([...partial])};
  }
  function observe(who,text,sent) {
    if (who==="客户") return;
    askedModel=false;
    if (!sent || text!==sent.text) return;
    const mentioned=named(profile,text);
    if (!mentioned.length || sent.action && !sent.product) return;
    if (who!=="听序") {
      interrupted=true;
      for (const p of mentioned) if (!delivered.has(p)) partial.add(p);
      return;
    }
    if (sent.clarify) return;
    interrupted=false;
    focus=mentioned;
    askedModel=!!sent.confirmModel && mentioned.length===1;
    // 自己说出猜测并没有得到客户确认。后续报价仍需带前提。
    tentative=!!sent.conditional || /[？?]/u.test(text) &&
      (!sent.product || /^(?:您|你).{0,6}(?:说的是|指的是)/u.test(text));
    if (tentative) return;
    for (const p of mentioned) {
      delivered.add(p);
      partial.delete(p);
    }
  }
  function commit(raw,text) {
    if (askedModel && raw.events==="回答" && !/[？?]/u.test(text)) {
      if (/^(?:对|是|没错|就是这款|是这款)(?:的|啊|呀)?$/u.test(key(text))) tentative=false;
      else if (/^(?:不是|不对|不是这款|不是这个)$/u.test(key(text))) {
        focus=[];
        tentative=false;
      }
    }
    askedModel=false;
    if (raw.stance==="质疑答复") return;
    const quote=raw.facts?.车型;
    const denied=named(profile,raw.facts?.排除 && cited(text,raw.facts.排除)?raw.facts.排除:"");
    focus=focus.filter(p=>!denied.includes(p));
    const picked=named(profile,text).filter(p=>!denied.includes(p));
    if (picked.length && !raw.other) {
      interrupted=false;
      focus=picked;
      tentative=false;
    } else if (!picked.length && cited(text,quote) && raw.stance!=="拒绝单项" &&
               !/^(?:它|他|这个|那个|这款|那款|该款)(?:车|车型)?$/u.test(key(quote))) {
      // 语音可能把外文型号转为汉字。只把语义匹配当待确认候选，不能据此认定具体车型。
      const inferred=profile.products.find(p=>p.id===Number(raw.product));
      if (inferred && !denied.includes(inferred)) {
        interrupted=false;
        focus=[inferred];
        tentative=true;
      } else if (raw.stance==="纠正") focus=[];
    }
  }
  function resolve(raw,text) {
    const target=named(profile,text);
    if (target.length===1) return {product:target[0]};
    if (target.length>1) return {multiple:true};
    if (raw.stance==="纠正" && cited(text,raw.facts?.车型)) return {};
    if (interrupted || focus.length!==1) return {multiple:interrupted || focus.length>1};
    if (raw.product && Number(raw.product)!==focus[0].id && cited(text,raw.facts?.车型)) return {};
    return {product:focus[0],conditional:tentative};
  }
  return {snapshot,observe,commit,resolve};
}

// 目录查询必须有本句证据。兼容模型写“概览”却在意图里要求换候选的情况。
// “别的配置/别的颜色”不属于重新选车，更不能借此改变联系意愿。
function choiceRequest(raw,input) {
  const text=input.客户本句;
  if (!["回答","提问:车型","提问:其他","提问:价格"].includes(raw.events) ||
      raw.gap==="需门店" || raw.stop || raw.target && !["无","业务"].includes(raw.target)) return;
  const quote=[raw.queryQuote,raw.stageQuote].find(v=>cited(text,v));
  if (!quote || raw.unsupported===true) return;
  const current=input.选车进度;
  const comparing=current?.已介绍.length || current?.未完整介绍.length || current?.当前.length;
  // 只有已经给过报价、有预算、客户仍明确嫌贵时才主动试算更低的选项。
  if (raw.events==="回答" && raw.next==="答疑" && input.整通记忆.有效条件.预算 &&
      /贵|超预算|超出预算/u.test(quote) && /便宜|价格|预算|贵/u.test(clean(raw.need)) &&
      !/不贵|不算贵|没超|不嫌贵|并不|贵不贵/u.test(text) && current?.当前.length===1 && !current.待辨认)
    return {...raw,events:"提问:车型",query:"更低价",queryQuote:quote,other:true};
  const follow=raw.other===true || raw.query==="换候选" ||
    comparing && /(?:其他|其余|别的|别款|另外|换一?个|再换|换一?款)/u.test(text) &&
      (raw.events==="提问:车型" || /候选|选车|车型|换款|还有哪|推荐|还有什么/iu.test(clean(raw.need)));
  if (!follow || /配置|颜色|优惠|版本|补贴|权益|门店|电话|微信|不要再|不用再|不想再/u.test(text)) return;
  return {...raw,events:"提问:车型",query:"换候选",other:true,queryQuote:quote};
}
module.exports={createSelection,choiceRequest,named,key,unbranded};
