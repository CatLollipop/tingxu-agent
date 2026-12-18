"use strict";
const prompt=require("../shared/prompt").promptFor(__filename);

// 对齐书写形式，保留小数点、型号后缀与否定。只从本通的资料生成索引。
function literal(s) {
  return s.normalize("NFKC").toLowerCase().replace(/\s+/gu,"")
    .replace(/[零〇一二三四五六七八九]/gu,c=>c==="〇"?"0":String("零一二三四五六七八九".indexOf(c)));
}
// 只在数字核验副本换算完整公历日期，不碰型号、金额和原始话术。月份和日期按中文位值读取。
function calendarPart(s) {
  const n=literal(s);
  if (/^\d{1,2}$/u.test(n)) return Number(n);
  const match=/^([1-3]?)十([1-9]?)$/u.exec(n);
  return match?Number(match[1]||1)*10+Number(match[2]||0):NaN;
}
function numbers(s) {
  // 完整日期可简述为月份；小数不能拆成两个独立的数字。
  const full=[];
  const dates=s.normalize("NFKC").replace(/\b(\d{4})[./-](\d{1,2})[./-](\d{1,2})\b/gu,
    (_,y,m,d)=>y+"年"+Number(m)+"月"+Number(d)+"日")
    .replace(/(?<![\d零〇一二三四五六七八九])([\d零〇一二三四五六七八九]{4})年([\d零〇一二三四五六七八九十]{1,3})月([\d零〇一二三四五六七八九十]{1,3})[日号]/gu,
      (_,y,m,d)=>{
        const year=literal(y),month=calendarPart(m),day=calendarPart(d);
        const iso=year+"-"+String(month).padStart(2,"0")+"-"+String(day).padStart(2,"0");
        const stamp=Date.parse(iso);
        if (!Number.isFinite(stamp) || !new Date(stamp).toISOString().startsWith(iso)) {
          full.push("无效日期");
          return _;
        }
        // 不能把不同记录的年、月、日拆开拼成一个看似有据的新日期。
        full.push(iso);
        return year+"年"+month+"月"+day+"日";
      });
  // 区间末尾共用量纲时两端都带单位。中文金额保留原文核对，不把猜测的约数当作已知价格。
  const expanded=dates.replace(/([\d零〇一二两三四五六七八九十百千万亿])块(?:钱)?(?!儿)/gu,"$1元")
    .replace(/(\d+(?:\.\d+)?)\s*[-~至—]\s*(\d+(?:\.\d+)?)\s*(万|千|亿|%|元)/gu,"$1$3至$2$3");
  // 排版空格不改变日历单位。只合并数字和单位，不能将两个数字拼到一起。
  // “哪一年”里的“一”用于提问，不能当作承诺一年。后续明确的时长仍独立核对。
  const units=expanded.replace(/哪一(?=年)/gu,"哪").replace(/(\d)[ \t]+(?=[年月日号])/gu,"$1")
    .replace(/(\d{1,2})号/gu,"$1日").replace(/\b0(\d)(?=[月日])/gu,"$1")
    .replace(/(\d)\s+(?=[万千亿元%])/gu,"$1")
    .match(/\d+(?:\.\d+)?(?:多|余)?(?:万|千|亿|元|%|年|月|日)?|[零〇一二两三四五六七八九十百千万亿点]+(?:多|余)?(?:万|亿|元|年)|[零〇一二两三四五六七八九十百千万亿点]+[百千](?:多|余)?/gu)||[];
  return full.length?units.concat(full):units;
}

const currencies=new Set([...Intl.supportedValuesOf("currency"),"RMB"]);

// 客户给出的字母数字代号只用于指代。逐个完整比对，不从金额、版本后缀或我方猜测中截取。
// 只接受独立话题、明确归属客户的复述或问句里的对象，不能把代号后接的单位、事实一并放行。
function mentions(text,customer) {
  const code=/(?<![a-z0-9_-])([a-z]{1,12})[ -]?\d{1,8}[a-z]{0,8}(?![a-z0-9_-]|\.\d)/gu;
  const proposed=[...text.matchAll(code)];
  if (!proposed.length) return [];
  const heard=new Map();
  for (const line of customer) {
    // 语音识别有时逐字写出中文数字。只折叠字母后面的逐位读法，
    // 不折算中文数值、金额或小数，也不能从含计量单位的片段截出代号。
    const value=line.normalize("NFKC").toLowerCase()
      .replace(/([a-z][ -]?)([零〇一二三四五六七八九]{1,8})(?![零〇一二三四五六七八九十百])/gu,
        (_,letters,digits)=>letters+literal(digits));
    for (const m of value.matchAll(code)) {
      if (currencies.has(m[1].toUpperCase())) continue;
      if (/^\s*(?:[零〇一二三四五六七八九十百千万亿元块年月日号折%点时分秒]|公里|小时|分钟|[a-z0-9])/u.test(value.slice(m.index+m[0].length))) continue;
      const id=literal(m[0]);
      if (!heard.has(id)) heard.set(id,[]);
      heard.get(id).push(value.slice(0,m.index).trimEnd());
    }
  }
  const result=[];
  for (const m of proposed) {
    const at=m.index,title=m[0],end=at+title.length;
    const heardPrefixes=heard.get(literal(title));
    if (!heardPrefixes) continue;
    const left=text.slice(0,at).trimEnd();
    const right=text.slice(end).trimStart();
    const question=/^(?:[吗呢吧]?\?|(?:的|这|您|你|还是|和|跟|想|有哪)[^,。!?;]*\?)/u.test(right);
    const topic=/^,[^,。!?;]+\?/u.test(right);
    // 单纯回指客户在了解的对象时，允许下一句再提问，不能跟未核实的断言。
    const referring=/(?:您|你)(?:刚才?|之前)?(?:想|在|想要)?(?:了解|咨询|问|看)(?:的|的是)?$/u.test(left) &&
      /^[。!;][^。!;?]*\?/u.test(right);
    const quote=/(?:您|你)(?:刚才?|之前)?(?:说|提到|指|问)的(?:是)?$/u.test(left) &&
      /^(?:[。!?;]|$)/u.test(right);
    // 带品牌原称的回指必须停在代号处。品牌后面的连接词“的”不参与比较。
    const attribution=/(?:您|你)(?:刚刚|刚才?|之前|最近|目前)?(说|提到|指|问|正在看|在看|关注|考虑)(?:的(?:是)?)?\s*([\p{Script=Han}]{2,12})$/u.exec(left);
    const applauseBrand=left.split(/[,。!?;]/u).at(-1).trim();
    const neutralAppraisal=/^(?:[啊呀])?\s*,\s*(?:您(?:的)?|你(?:的)?)?(?:眼光(?:很)?(?:不错|好)|很有眼光|选得不错)(?=[。!;]|$)/u.test(right) &&
      /^[\p{Script=Han}]{2,12}$/u.test(applauseBrand);
    const brand=(neutralAppraisal?applauseBrand:attribution?.[2])?.replace(/的$/u,"");
    const brandedQuote=brand && (neutralAppraisal || /^(?:[。!?;]|$)/u.test(right)) && heardPrefixes.some(prefix=>{
      const named=prefix.replace(/的$/u,"");
      if (!named.endsWith(brand)) return false;
      const preceding=named.slice(0,-brand.length).trimEnd();
      if (neutralAppraisal || ["说","提到","指","问"].includes(attribution[1]))
        return /(?:^|[，。,!?;]|说|提到|问|指|了解|看|关注|考虑|比较|对比|买|提起|想要|试驾|是|和|跟)$/u.test(preceding);
      // 只有客户自己用了肯定的关注表达，才可以复述“您在看”。
      const clause=preceding.split(/[,。!?;]/u).at(-1).trim();
      return /^(?:我|我们)?(?:现在|最近|目前|还|正|一直|是|也|确实|就){0,4}(?:在看|关注|考虑)$/u.test(clause);
    });
    // 对象后的开放提问和查不到资料的说明不构成对该对象的事实声明。
    const inquiry=/^(?:这[一\p{Script=Han}]{1,3})?(?:[您你](?:最|还|更)?(?:主要|现在|想|关心|看重|在意)|(?:哪方面|哪个|哪一|什么方面))[^。!,;?]*\?/u.test(right);
    const noData=/^(?:的)?[^,。;!?]{0,10}(?:我(?:这边)?(?:暂时|目前)?(?:没有|查不到|没法确认|不能确认))[^,。;!?]*[,。;!?]/u.test(right);
    if (question || topic || quote || referring || inquiry || noData || brandedQuote) result.push({at,end,title,quoted:true});
  }
  return result;
}

// 完整的目录名可直接复述。只遮掉名字占用的字符，不把名称中的数字加入事实库。
// 例如介绍“星光X5”不必重拟，但“星光X50”“星光X5万元”都不能借用这个 5。
function groups(text,index,customer) {
  const titles=[];
  const original=text.normalize("NFKC").toLowerCase();
  let value=original;
  for (const title of index.names) {
    let at=0;
    while ((at=value.indexOf(title,at))!==-1) {
      const end=at+title.length;
      const suffix=value.slice(end);
      if (!(/[a-z0-9]/u.test(value[at-1]||"") && /^[a-z0-9]/u.test(title)) &&
          !(/\d$/u.test(title) && /^(?:[a-z0-9]|\.\d|\s*[万千亿元块年月日%])/u.test(suffix))) {
        titles.push({at,end,title});
        value=value.slice(0,at)+" ".repeat(title.length)+suffix;
      }
      at=end;
    }
  }
  // 已有的资料标题优先。匹配原文以保留完整边界，避免遮掉标题时造出新的短代号。
  if (customer) {
    for (const m of mentions(original,customer))
      if (value.slice(m.at,m.end)===m.title) titles.push(m);
  }
  // 名称按长到短匹配，但核验必须回到播报顺序。每组数字只绑定其前一个被提及的条目。
  titles.sort((a,b)=>a.at-b.at);
  const result=[];
  let start=0,previous;
  for (const current of titles) {
    const {at,end}=current;
    const text=value.slice(start,at);
    result.push({name:previous?.title,quoted:previous?.quoted,leading:previous?.leading,text,values:numbers(text)});
    previous={...current,leading:text};
    start=end;
  }
  const tail=value.slice(start);
  result.push({name:previous?.title,quoted:previous?.quoted,leading:previous?.leading,text:tail,values:numbers(tail)});
  return result;
}
function facts(text,index) {
  return groups(text,index).flatMap(g=>g.values);
}
const comparisonLine=/^\s*(?:对照车型|竞品车型)\s*[:：]\s*(.*)$/u;
const comparisonKey=value=>value.normalize("NFKC").toLowerCase().replace(/\s+/gu,"");

function comparisonCandidates(entries,text) {
  const customer=comparisonKey(text);
  const selected=new Map();
  for (const {title,aliases} of entries) {
    for (const alias of aliases) {
      const key=comparisonKey(alias);
      const candidates=[key,key.replace(/(\p{Script=Han})(?=[a-z\d])/u,"$1的")];
      if (!candidates.some(candidate=>{
        const asciiEnd=/[a-z\d]$/u.test(candidate);
        let at=customer.indexOf(candidate);
        while (at>=0) {
          if (!asciiEnd || !/^(?:[a-z\d_-]|\.\d)/u.test(customer.slice(at+candidate.length))) return true;
          at=customer.indexOf(candidate,at+candidate.length);
        }
        return false;
      })) continue;
      if (!selected.has(key)) selected.set(key,{客户提及:alias,自有车型:[]});
      const titles=selected.get(key).自有车型;
      if (!titles.includes(title)) titles.push(title);
    }
  }
  return [...selected.values()];
}

function indexEvidence(knowledge) {
  const lines=knowledge.split(/\r?\n/u);
  const sections=[];
  const dates=[];
  const comparisons=[];
  const factsOnly=[];
  let section={title:"",lines:[]};
  sections.push(section);
  for (const line of lines) {
    const comparison=comparisonLine.exec(line);
    if (comparison) {
      // 对照是选车线索，不能参与本车的数值、日期、报价或来源核验。
      const aliases=comparison[1].split(/[、，,；;]+/u).map(alias=>alias.trim()).filter(alias=>
        /^[\p{L}\p{N}][\p{L}\p{N} .+·-]{1,38}$/u.test(alias));
      if (section.title && aliases.length) comparisons.push({title:section.title,aliases});
      continue;
    }
    factsOnly.push(line);
    const title=line.match(/^#{1,6}[ \t]+(.+)/u)?.[1]?.trim();
    if (title) {
      section={title,lines:[]};
      sections.push(section);
      continue;
    }
    section.lines.push(line);
    const date=line.match(/^([^:：]{1,40})[:：]\s*(\d{4})[./年-](\d{1,2})[./月-](\d{1,2})日?\s*$/u);
    if (!date || !section.title) continue;
    const [,label,y,m,d]=date;
    const iso=y+"-"+m.padStart(2,"0")+"-"+d.padStart(2,"0");
    const stamp=Date.parse(iso);
    if (Number.isFinite(stamp) && new Date(stamp).toISOString().startsWith(iso))
      dates.push({条目:section.title,字段:label.trim(),日期:iso});
  }
  dates.sort((a,b)=>b.日期.localeCompare(a.日期));
  const names=sections.map(s=>s.title.normalize("NFKC").toLowerCase())
    .filter(t=>/\p{L}/u.test(t) && !/\d(?:[.\-~]+\d|\s*[万千亿元年月日%])/u.test(t))
    .sort((a,b)=>b.length-a.length);
  const body=factsOnly.length===lines.length?knowledge:factsOnly.join("\n");
  return {sections,dates,names,comparisons,knowledge:body,hasNumbers:numbers(body).length>0};
}

// 名称可能包含工号。只在独立的自称分句里排除本通称呼，不能把工号当报价依据。
function withoutSelfName(text,identity) {
  const name=identity?.角色名称;
  if (!name || !numbers(name).length) return text;
  return text.replaceAll(name,(match,at)=>{
    if (!/^(?:[\s，,。！？!?；;]|$)/u.test(text.slice(at+match.length))) return match;
    const prefix=text.slice(0,at).split(/[，,。！？!?；;]/u).at(-1).trim();
    const introduction=/^(?:我叫|我是|我的名字是)$/u.test(prefix) ||
      (prefix.startsWith("我是") && identity.开场原稿?.includes(prefix+match));
    return introduction?"":match;
  });
}

// 来源必须唯一指向本通资料的章节。既用于证据校验，也用于区分资料答疑和业务办理。
function citedSections(cited,index) {
  if (!Array.isArray(cited) || cited.length>16 || cited.some(s=>typeof s!=="string" || !s.trim() || s.length>160))
    return {issue:prompt("sources")};
  const selected=[];
  for (const name of cited) {
    const hits=index.sections.filter(s=>literal(s.title)===literal(name.replace(/^#+\s*/u,"")));
    if (hits.length!==1) return {issue:prompt("unknownTitle")};
    selected.push(hits[0]);
  }
  return {sections:selected};
}

const publishedPriceLabel="公开参考价|公开售价|参考价|厂商指导价|官方指导价|官方售价|指导价|售价";
const priceRow=new RegExp(String.raw`^(?:${publishedPriceLabel})\s*[:：]\s*(\S.+)$`,"u");
const drivetrain="插电式混合动力|插电混动|混合动力|油电混动|插混|增程|纯电|混动|燃油";
const priceAmount=String.raw`\d+(?:\.\d+)?(?:(?:万元|万|元)?[-~至—]\d+(?:\.\d+)?)?(?:万元|万|元)`;
const priceFragment=new RegExp(String.raw`^(?:(?:${drivetrain})(?:版本|版)?|[\p{L}][\p{L}\p{N}+·-]{0,14}(?:版本|版|型|款))?${priceAmount}起?$`,"u");
const priceVariants=/(?:插电式混合动力|插电混动|混合动力|油电混动|插混|增程|纯电|混动|燃油|高配|低配|顶配|入门版|旗舰版|首发版|长续航版|标准版|四驱版|两驱版|[a-z]{2,10}版)/gu;
const drivetrainAtStart=new RegExp(`^(${drivetrain})`,"u");
const drivetrainBeforeTitle=new RegExp(`(${drivetrain})(?:版本|版|车型)?的?$`,"u");
const priceConnector="(?:版本|版|车型)?(?:的)?(?:公开参考价|参考价(?:格)?|厂商指导价|官方指导价|公开售价|指导价|官方售价|售价|价格|起价)?(?:是|为|从|约)?[:：]?";
const statedDrivetrainPrice=new RegExp(`(${drivetrain})${priceConnector}(${priceAmount})起?`+String.raw`(?![\d.万千亿元起]|(?:的)?(?:现金|购车)?(?:优惠|补贴|权益|折扣|减免|抵扣))`,"gu");
const namedPublishedPrice=new RegExp(String.raw`(?<!有|提供|支持|可选)(${drivetrain})(?:版本|版)?(?:(?:轿车|suv|mpv|车型),?)?,?(?:${publishedPriceLabel})(?:是|为|从)?[:：]?(?=\d)`,"gu");
const hybridKinds=new Set(["hybrid","plug-in","range-extender","nonplug-hybrid"]);
const drivetrainKind=Object.freeze({插电式混合动力:"plug-in",插电混动:"plug-in",插混:"plug-in",混合动力:"hybrid",混动:"hybrid",
  油电混动:"nonplug-hybrid",增程:"range-extender",纯电:"electric",燃油:"fuel"});

function quotesOf(section) {
  return section.lines.flatMap(line=>{
    const row=priceRow.exec(line.trim())?.[1];
    if (!row) return [];
    return row.split(/[，,、；;]+/u).map(piece=>piece.trim().replace(/[。．]$/u,"")).filter(quote=>priceFragment.test(literal(quote)));
  });
}

function mismatchedDrivetrain(group,section) {
  if (!/[万元]/u.test(group.text)) return false;
  const namedBefore=drivetrainBeforeTitle.exec(literal(group.leading??""))?.[1];
  const comparable=(namedBefore??"")+literal(group.text).replace(namedPublishedPrice,"$1");
  const claims=[...comparable.matchAll(statedDrivetrainPrice)];
  if (!claims.length) return false;
  const quotes=quotesOf(section).map(quote=>({amounts:numbers(quote),kind:drivetrainKind[drivetrainAtStart.exec(literal(quote))?.[1]]}));
  if (!quotes.some(quote=>quote.kind)) return false;
  return claims.some(claim=>{
    if (/(?:不是|并非|不按|非)$/u.test(comparable.slice(0,claim.index))) return false;
    const [,variant,price]=claim;
    const values=numbers(price),kind=drivetrainKind[variant];
    const matching=quotes.filter(quote=>values.every(value=>quote.amounts.includes(value)));
    // “混动”没有给出动力细类，只有资料和回复明确落在不同动力分支时才拦下。
    return matching.length>0 && matching.every(quote=>quote.kind && quote.kind!==kind &&
      !(quote.kind==="hybrid" && hybridKinds.has(kind) || kind==="hybrid" && hybridKinds.has(quote.kind)));
  });
}

// 缺少模型引用时，只从本通资料定位显式报价。数字、版本以及“起”须来自同一价格片段。
function groundedPriceSentence(text,index,customer,{onlyKeepQuote=false}={}) {
  if (typeof text!=="string" || /落地|到手|成交|总价|实付|优惠价|折后|优惠后|补贴后|含税|不是|并非|不适用/u.test(text)) return;
  const stated=groups(text,index,customer);
  const names=new Set(stated.filter(group=>group.name && !group.quoted).map(group=>literal(group.name)));
  if (names.size!==1) return;
  const matches=index.sections.filter(section=>literal(section.title)===names.values().next().value);
  if (matches.length!==1) return;
  const [section]=matches;
  const comparable=literal(text).replace(namedPublishedPrice,"$1");
  const variants=new Set(comparable.match(priceVariants)??[]);
  const needed=stated.flatMap(group=>group.values);
  const phrases=new Map();
  for (const quote of quotesOf(section)) {
    const compact=literal(quote);
    if ([...variants].some(variant=>!compact.includes(variant))) continue;
    const tokens=numbers(quote);
    // 重拟失败只保留资料报价原片段，原稿同句的权益、配置等其他数字不随报价放行。
    if (!onlyKeepQuote && (tokens.length!==needed.length || tokens.some((token,i)=>token!==needed[i]))) continue;
    const at=comparable.indexOf(compact);
    if (at<0 || /[\d.+\-至~]/u.test(comparable[at-1]??"") ||
        /^(?:[\d.+\-至~万千亿元起]|以上|以下|每[月年])/u.test(comparable.slice(at+compact.length))) continue;
    phrases.set(compact,quote);
  }
  if (phrases.size===1) return {title:section.title,quote:phrases.values().next().value};
}

// 引用用章节名定位。模型不用重新抄写全文，多行、非连续字段和日期简写仍可核对。
function checkEvidence(plan,input,index) {
  const customer=[input.客户本句,...input.通话.filter(([who])=>who==="客户").map(([,s])=>s)];
  const stated=groups(withoutSelfName(plan.text,input.工作指导.称谓依据),index,customer);
  if (stated.some(g=>g.values.includes("无效日期"))) return prompt("unverifiedNumber");
  if (!stated.some(g=>g.values.length || g.quoted)) return;
  const subject=plan.customerQuote??"";
  if (typeof subject!=="string" || subject.length>100 ||
      (subject && (!literal(subject) || !customer.some(s=>literal(s).includes(literal(subject))))))
    return prompt("customerQuote");
  const refs=plan.sources??[];
  const grounded=Array.isArray(refs) && !refs.length && stated.some(group=>group.values.length)?
    groundedPriceSentence(plan.text,index,customer):undefined;
  const {issue,sections}=citedSections(grounded?[grounded.title]:refs,index);
  if (issue) return issue;
  const selected=[index.sections[0],...sections];
  if (!stated.some(g=>g.values.length)) return;
  // 客户给出的日历日期可作为约定条件，不能把“用了 8 年”当作承诺的年限。
  const conditions=new Set(customer.flatMap(s=>facts(s,index)).filter(n=>/^(?:\d{4}年|\d{1,2}[月日]|\d{4}-\d{2}-\d{2})$/u.test(n)));
  const evidence=selected.map(s=>({name:literal(s.title),known:new Set(s.lines.flatMap(line=>facts(line,index)))}));
  const general=new Set(facts(input.工作指导.应答要求,index));
  const names=new Set(stated.filter(g=>g.name).map(g=>literal(g.name)));
  const implied=names.size===1?[...names][0]:subject && index.sections.some(s=>literal(s.title)===literal(subject))?literal(subject):"";
  for (const group of stated) {
    const {name,values}=group;
    const needed=values.filter(n=>!conditions.has(n));
    if (!needed.length) continue;
    // 无名称时仍可核对总说明及无标题资料。指定条目后，其他章节的同一数字不再作证。
    const target=name?literal(name):implied;
    const matches=evidence.some(s=>(!target || s.name===target) &&
      needed.every(n=>s.known.has(n) || (!target && general.has(n))));
    if (!matches)
      return prompt("unverifiedNumber");
    const section=target && sections.find(section=>literal(section.title)===target);
    if (Array.isArray(refs) && refs.length && section && mismatchedDrivetrain(group,section))
      return prompt("unverifiedNumber");
  }
}
// 不让一条孤立的无依据数值改变整轮意图。只有末问本身独立、没有答题或
// 授权范围要跟着前句一起交付时，才可省掉前面的复述。其余交回正文修正。
function questionOnly(plan,input,index) {
  if (plan.action!=="reply" || !["offer","clarify","confirm"].includes(plan.move) ||
      plan.answered?.length || plan.items?.some(([,state])=>state==="答") ||
      !/^[^?？]+[?？]$/u.test(plan.text.trim())) return;
  const parts=plan.text.trim().split(/[。！!；;]/u);
  const text=parts.pop().trim();
  if (!parts.length || parts.some(p=>!p.trim()) || text.length<5) return;
  if (parts.length!==1) return;
  const lead=parts[0];
  // 去掉限制、转折或前置条件会改变末问含义。限定为客户陈述的简短复述。
  if (!/^(?:(?:好的|明白了?|了解了?)\s*[，,]\s*)?[您你](?:刚才?|之前)?(?:提到|说|问|看|在看|想看|想了解|关注|的?预算)[^。！？；]{0,36}$/u.test(lead) ||
      /(?:只|如果|除非|要是|但是|不过|否则|那么|还是|不|没|别|才|仅|最多|至少|以上|以内|以下)/u.test(lead)) return;
  if (plan.move==="offer" && plan.ask!==text) return;
  // 含有未证实的附加条件或猜测时不能只删前句，交回带上下文的正文修正。
  const said=[input.客户本句,...input.通话.filter(([who])=>who==="客户").map(([,s])=>s)];
  if (!numbers(lead).every(n=>said.some(s=>numbers(s).includes(n)))) return;
  const copy={...plan,text};
  if (!checkEvidence(copy,input,index)) return copy;
}
module.exports={indexEvidence,citedSections,checkEvidence,groundedPriceSentence,comparisonCandidates,questionOnly,
  unverifiedNumber:prompt("unverifiedNumber"),instructions:prompt("protocol")};
