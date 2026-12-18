"use strict";

const {cited,clean}=require("./context");
const {budgetLimit,amountOf}=require("./facts");
const {named,key,unbranded}=require("./selection");
const kind=/SUV|MPV|轿车|旅行车|皮卡|跑车|FUV/giu;
const power=/纯电|混动/gu;
const number=s=>key(s).replaceAll("两","2");
const mainPrice=price=>clean(price).replace(/[（(][^）)]*[）)]/gu,"");

// 只在同一动力版本的价格里取起点。不能用混动的起价替纯电匹配预算，
// 也不能从“老款有纯电，请询门店”推断在售版本或价格。
function priceFor(price,engine,title) {
  const main=mainPrice(price);
  const types=new Set((title+main).match(power)||[]);
  if (engine && !types.has(engine)) return;
  const segments=price.split(/[,，/](?![^（(]*[）)])/u);
  if (engine && types.size>1) {
    const match=segments.find(s=>s.includes(engine) && amountOf(s));
    if (!match) return;
    return {amount:amountOf(match),price};
  }
  const prices=segments.map(amountOf).filter(Boolean);
  return {price,amount:prices.length?Math.min(...prices):undefined};
}

// 客户报出的乘员数是下限，明确指定的座位数才按等值筛选。否定的取值只用于排除。
// 同句内不按模型抽取顺序覆盖原话，避免把“要五座，六座不要”理解为六座。
function requirements(input,raw) {
  const facts=input.整通记忆.有效条件;
  const text=input.客户本句;
  const evidence=[facts.用途,facts.偏好,facts.车型,facts.人数,facts.座位,facts.车身,facts.动力,text];
  const excluded=[facts.排除,cited(text,raw.facts?.排除)?raw.facts.排除:""].filter(Boolean);
  const select=pattern=>{
    let last;
    for (const phrase of evidence.filter(Boolean)) {
      for (const match of number(phrase).matchAll(pattern)) {
        const value=match[0];
        const before=number(phrase).slice(0,match.index);
        const after=number(phrase).slice(match.index+value.length);
        if (/(?:不想要|不考虑|不买|不要|别推荐|不看|不选|排除|不是)(?:那个|那种|的)?$/u.test(before) ||
            /^(?:的)?(?:我)?(?:不要|不看|不考虑|不买|不行)/u.test(after)) excluded.push(value);
        else last=value;
      }
    }
    return last;
  };
  const seats=select(/(?<!\d)[2-9]座/gu);
  const people=select(/(?<!\d)[2-9](?:(?:个|口|位)?人|口(?:之家)?)/gu);
  const style=select(kind)?.toUpperCase();
  const engine=select(power);
  const exclude=number(excluded.join("|")).toUpperCase();
  return {seats:seats && !exclude.includes(seats)?Number(seats[0]):0,people:people?Number(people[0]):0,
    style:style && !exclude.includes(style)?style:undefined,engine:engine && !exclude.includes(engine)?engine:undefined,exclude};
}
function available(profile,requirements) {
  const {engine,style,exclude}=requirements;
  const removed=named(profile,exclude);
  const rows=[];
  for (const p of profile.products) {
    const [title,date,price]=profile.rows[p.id-1]||[];
    if (!title || !title.includes(p.name) || removed.includes(p)) continue;
    const match=clean(date).match(/^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/u);
    const when=match && Date.UTC(+match[1],+match[2]-1,+match[3]);
    if (when && when>Date.now()) continue;
    const body=title.match(kind)?.[0]?.toUpperCase();
    if (style && body!==style || body && exclude.includes(body)) continue;
    const seats=Number(number(title).match(/([2-9])座/u)?.[1])||0;
    if (exclude.includes(seats+"座")) continue;
    const forbidden=exclude.match(power)||[];
    if (forbidden.length && !engine && !(title+price).match(power)?.some(x=>!forbidden.includes(x))) continue;
    const wanted=engine || (forbidden.length===1?(forbidden[0]==="纯电"?"混动":"纯电"):undefined);
    const cost=priceFor(clean(price),wanted,title);
    if (!cost) continue;
    rows.push({p,title,when,body,seats,...cost});
  }
  return rows;
}
function shortPrice(row) {
  // 串列价格只有在各部分均独立标价、没有跨项限定时才缩短报读。
  const pieces=row.price.split(/[，,](?![^（(]*[）)])/u);
  if (pieces.length>2 && /^仅(?:纯电|混动)$/u.test(pieces.at(-1)) && pieces.slice(0,-1).every(s=>amountOf(s) && !/[（(]/u.test(s))) {
    const first=pieces.find(s=>amountOf(s)===row.amount);
    return pieces.at(-1).slice(1)+first;
  }
  return pieces.length>1 && pieces.every(s=>amountOf(s) && !/[（(]/u.test(s))?
    pieces.find(s=>amountOf(s)===row.amount):row.price;
}

// 预算只有概数，客户愿意继续听时给出有来源的价格参照，不替客户断言一定买得起或买不起。
function referencePrice(profile,input) {
  if (!profile.rows?.length || budgetLimit(input)) return;
  const criteria=requirements(input,{});
  const [row]=available(profile,criteria)
    .filter(r=>r.amount && (!criteria.seats || r.seats===criteria.seats) && (!criteria.people || r.seats>=criteria.people))
    .sort((a,b)=>a.amount-b.amount);
  if (!row) return;
  const price=shortPrice(row);
  if (price && price.length+row.p.name.length<=54) return row.p.name+"，"+price;
}

// 先分清“同款车还有什么版本”和“换一款车”。同车系只跨年款找动力信息，
// 不把带其他后缀的车型、括号内老款备注或全品牌第一行当成本车的版本。
function subjectAnswer(raw,profile,input,subject) {
  const text=input.客户本句;
  if (!["提问:车型","提问:配置","提问:其他","回答"].includes(raw.events) ||
      !profile.rows?.length || !subject.product || subject.conditional || raw.stop || raw.other ||
      raw.query==="换候选" || !cited(text,raw.stageQuote) && !cited(text,raw.queryQuote)) return;
  const product=subject.product;
  const rows=available(profile,{exclude:""});
  const row=rows.find(r=>r.p===product);
  if (!row) return;
  const answer=(reply,resolved=true,p=product)=>({id:p.id,reply,resolved,events:"提问:车型"});
  if (/上市/u.test(text) && !/最新|哪一?款|哪些|售价|多少钱|价格/u.test(text) &&
      (raw.query==="上市日期" || /何时|时候|多久|几[月号天]|多少天|时间|日期|哪天|哪年/u.test(text+clean(raw.need)))) {
    if (!row.when) return answer("资料里没有"+product.name+"的上市日期。",false);
    const date=new Date(row.when);
    // 回放只知道上市日，不能按本机当天倒推客户通话时距上市多少天。
    const duration=/多久|多少天|几天|几个月/u.test(text);
    return answer(product.name+"是"+date.getUTCFullYear()+"年"+(date.getUTCMonth()+1)+"月"+date.getUTCDate()+"日上市的。"+
      (duration?"相隔多少天，还要看算到哪一天。":""),!duration);
  }
  const direct=named(profile,text).includes(product);
  const specific=/(?:这|那|它|该)(?:个|款)?(?:车|车型)?(?:是)?(?:怎么样|什么样)/u.test(text) &&
    !/配置|价格|补贴|优惠|动力|空间|续航|联系|品牌/u.test(text);
  if (specific) {
    const category=row.title.match(/[（(]([^）)]+)[）)]/u)?.[1];
    if (category) return answer(product.name+"是"+category+"。您比较关心哪一点呢？");
  }
  if (raw.events==="提问:配置" && /配置(?:上|方面)?(?:怎么样|如何|有哪些|有什么)/u.test(text) &&
      !/具体|智驾|底盘|续航|电池|内饰|座椅|顶配|低配|价格/u.test(text)) {
    const category=row.title.match(/[（(]([^）)]+)[）)]/u)?.[1];
    if (category && !/版本\|价格\|配置/u.test(product.text))
      return {...answer(product.name+"是"+category+"。我这里没有完整的配置表，您最想确认哪一项？",false),events:"提问:配置"};
  }
  if (/不要|不考虑|不想看|推荐|别的车|其他车|还有哪款|换一款|优惠|多少钱|价格|库存|现车|提车|补贴|续航|配置|选装|试驾|哪家/u.test(text)) return;
  const askingPower=raw.query==="本车动力" || /纯电|混动|动力版本/u.test(text) &&
    (/版本|版吗|[?？]|是不是|有没有/u.test(text) || raw.stance==="质疑答复");
  if (askingPower) {
    const family=p=>unbranded(profile,p).replace(/^\d{2,4}款/u,"");
    const exact=/\d{2,4}款/u.test(key(text));
    const variants=rows.filter(r=>exact?r.p===product:family(r.p)===family(product))
      .map(r=>({p:r.p,types:[...new Set((r.title+mainPrice(r.price)).match(power)||[])]})).filter(r=>r.types.length);
    if (!variants.length) return answer("资料里没写清"+product.name+"的动力版本。",false);
    const relevant=variants.filter(v=>v.types.some(t=>text.includes(t)));
    const other=/除了|别的|其他|另外/u.test(text);
    const show=!other && relevant.length?relevant:variants;
    const covered=other?variants.some(v=>v.types.some(t=>!text.includes(t))):
      (text.match(power)||[]).every(t=>variants.some(v=>v.types.includes(t)));
    const description=show.map(v=>v.p.name+"有"+v.types.join("和")+"版").join("，");
    if (description.length>62) return answer("同车系有几种动力版本，您想问哪一年的款式？",false);
    const prefix=raw.stance==="质疑答复" || raw.stance==="纠正"?"我再说清楚一点，":"";
    return answer(prefix+description+"。"+(covered?"":"其他动力版本我没法确认。"),covered,show[0].p);
  }
  if (direct && raw.events==="提问:车型" && !raw.unsupported && (!raw.query || raw.query==="车型概览") &&
      (raw.query==="车型概览" || !raw.reply || key(text)===key(product.name))) {
    const category=row.title.match(/[（(]([^）)]+)[）)]/u)?.[1];
    if (category) return answer(product.name+"是"+category+"。您想先了解哪方面？");
  }
}

function catalogAnswer(raw,profile,input) {
  const {queryQuote}=raw;
  if (!["提问:车型","提问:价格","提问:配置"].includes(raw.events) ||
      !cited(input.客户本句,queryQuote) || !profile.rows?.length) return;
  let query=raw.query;
  if (input.选车进度?.当前?.length>1 && /这几|这两|这俩|刚刚|刚才/u.test(queryQuote) &&
      /便宜|价.{0,5}低/u.test(queryQuote)) query="入门价格";
  const criteria=requirements(input,raw);
  const {people,seats,style,engine}=criteria;
  if (query==="车型" && /[2-9]座/u.test(number(queryQuote))) query="按座位";
  if (!["车型概览","最新上市","按座位","按预算","入门价格","换候选","选一款","更低价"].includes(query)) return;
  if (raw.unsupported===true && query!=="最新上市") return;
  const terms=input.整通记忆.有效条件;
  const limit=budgetLimit(input);
  const target=limit||amountOf(clean(input.客户本句))||amountOf(clean(terms.预算));
  const progress=input.选车进度;
  const lower=query==="更低价";
  const other=lower || query==="换候选" || raw.other===true;
  if (!other && query==="车型概览" && named(profile,input.客户本句).length) return;
  const previous=new Set([...(progress?.已介绍||[]),...(progress?.未完整介绍||[]),...(progress?.当前||[])]);
  const compared=progress?.当前||[];
  const pair=query==="入门价格" && compared.length>1 && /这几|这俩|这两|刚才|刚说/u.test(input.客户本句);
  let rows=available(profile,criteria);
  if (lower) {
    const current=rows.find(r=>r.p.name===compared[0]);
    if (!current?.amount || !target || compared.length!==1 || progress.待辨认 ||
        !input.通话.some(([who,s])=>who==="听序" && s.includes(current.p.name) && s.includes(shortPrice(current)))) return;
    rows=rows.filter(r=>r.amount && r.amount<current.amount && r.amount<=target);
  }
  if (pair) rows=rows.filter(r=>compared.includes(r.p.name));
  if (other) {
    for (const p of named(profile,input.客户本句)) previous.add(p.name);
    if (!progress) for (const [role,s] of input.通话||[]) {
      if (role==="听序") for (const p of named(profile,s)) previous.add(p.name);
    }
    rows=rows.filter(r=>!previous.has(r.p.name));
  }
  const enough=r=>(!seats || r.seats===seats) && (!people || r.seats>=people);
  const within=r=>!limit || r.amount && r.amount<=limit;
  let options=rows.filter(r=>enough(r) && within(r));
  if (query==="最新上市") {
    const place=raw.facts?.地点;
    const source=cited(queryQuote,place)?queryQuote.replace(place,""):queryQuote;
    if (!/最新|新款|新车|新出|新上市|最近|刚|近期/u.test(source)) return;
    const newest=options.filter(r=>r.when).sort((a,b)=>b.when-a.when)[0];
    if (!newest) return;
    const repeated=input.通话.some(([role,line])=>role==="听序" && line.includes(newest.p.name));
    const limited=raw.unsupported===true;
    const intro=repeated?"车型表上是"+newest.p.name+"，上市日期是"+profile.rows[newest.p.id-1][1]+"。":
      "按这份车型表的上市时间，最新的是"+newest.p.name+"。";
    return {id:newest.p.id,reply:intro+(limited?"您提到的其他条件，我没有资料能确认。":""),resolved:!limited};
  }
  if (query==="车型概览" && !other && !style && !seats && !people && !target && !engine) {
    const kinds=[...new Set(options.map(r=>r.body).filter(Boolean))];
    if (!kinds.length) return;
    const local=raw.facts?.地点 && cited(input.客户本句,raw.facts.地点);
    const reply="车型表里有"+kinds.join("、")+"。"+(local?"当地能看到哪些实车，还得门店核实。":"");
    return {reply,id:0,resolved:!local};
  }
  if (query==="按座位" && !seats && !people) return;
  if (query==="按预算" && !target) return;
  if (!options.length) {
    const unverified=rows.find(r=>!r.seats && within(r) && (people || seats));
    const enoughSeats=people?people+"个人坐":seats+"座";
    const missing=unverified?"符合其他条件的车没标座位数，我没法确定"+(people?"能不能坐下"+people+"个人":"是不是"+seats+"座")+"。":
      lower?"明白，刚才的价格还是高了。按您的预算，我没找到更便宜、又没介绍过的车型。":
      other?"按您说的条件，资料里暂时没有其他能确认合适的车型。":
      limit?"按您的预算上限，"+profile.tenant+"的资料里暂时没有能确认符合条件的车。":
      "现有资料里，我没找到能同时确认"+(seats||people?enoughSeats+"和":"")+"您其他要求的车型。";
    return {reply:missing,resolved:false};
  }
  if (query==="按座位" && !other && seats && !people) {
    const names=options.slice(0,2).map(r=>r.p.name);
    return {id:options[0].p.id,reply:"资料里明确标了"+seats+"座的有"+names.join("和")+"。",resolved:true};
  }
  const quotePrice=query==="入门价格" || query==="按预算" || !!target && (other || query==="选一款");
  if (quotePrice) {
    const score=r=>query==="入门价格"?r.amount:Math.abs(r.amount-target);
    options=options.filter(r=>r.amount).sort((a,b)=>score(a)-score(b));
    if (!options.length || pair && options.length!==compared.length) return;
  } else if (people) {
    const similar=other && profile.products.some(p=>previous.has(p.name) &&
      number(profile.rows[p.id-1]?.[0]).includes(people+"座"));
    const rank=r=>r.seats-people+(similar && r.seats===people?2:0);
    options.sort((a,b)=>rank(a)-rank(b));
  }
  const row=options[0];
  const title=row.p.name;
  if (quotePrice) {
    const price=shortPrice(row);
    if (!price || price.length>55) return;
    const higher=target && row.amount>target;
    const why=higher?"，比您的预算高"+Math.round(row.amount-target)+"元":
      people && enough(row)?"，"+row.seats+"座能坐下您家"+people+"个人":"";
    const start=pair?"这几款里参考起价最低的是":other?"换一款的话，":"按参考价看，";
    return {id:row.p.id,reply:start+title+"，"+price+why+"。",resolved:true,evidence:[row.price]};
  }
  if (!people && !seats && !style && !engine && !other) return;
  const label=row.title.match(/[（(]([^）)]+)[）)]/u)?.[1];
  if (!label) return;
  const extra=row.seats-people;
  const benefit=people?(extra?"，"+people+"个人出门还空"+extra+"个座位":"，正好坐下"+people+"个人"):"";
  return {id:row.p.id,reply:(other?"还可以看看":"可以先看")+title+"，"+label+benefit+"。",resolved:true};
}
module.exports={catalogAnswer,subjectAnswer,referencePrice};
