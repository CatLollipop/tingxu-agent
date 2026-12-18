"use strict";

(()=>{
  const headings={offer:"## 征询｜",criteria:"## 行动依据｜",notes:"## 征询说明｜",contact:"## 联系许可范围",decision:"## 决策提示"};
  const permissions=Object.freeze(["顾问电话","门店微信"]);
  const reserved=new Set(["keep","active","apology","stop","answerEnd","status","verify","error","allow"]);
  const nameFormat=/^[\p{L}\p{N}]{1,16}$/u;
  const questionFormat=/^[^?？。！!；;<>]{3,47}[?？]$/u;
  const conditionFormat=/^\s*([\p{L}\p{N}]{1,16})[:：]\s*(\S.+)$/u;
  const noteFormat=/^\s*([\p{L}\p{N}]{1,16})[:：]\s*([^?？<>{}\p{Cc}]{4,79}。)$/u;
  const unsafe=/[\r\n\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cs}]/u;
  const validName=value=>nameFormat.test(value) && !reserved.has(value);
  const escape=value=>value.replace(/[.*+?^${}()|[\]\\]/gu,"\\$&");
  const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

  function scan(value) {
    let offset=0;
    const eol=value.includes("\r\n")?"\r\n":"\n";
    const lines=value.split(/(\r?\n)/u).reduce((items,text,index,segments)=>{
      if (index%2===0) {
        const start=offset;
        offset+=text.length+(segments[index+1]?.length??0);
        items.push({text,start,end:start+text.length,after:offset,number:items.length+1});
      }
      return items;
    },[]);
    const actions=new Map(),contacts=[],decisions=[];
    function instance(kind,line) {
      // 许可的终止语法与征询段略有不同，保持与运行端一致。
      const end=lines.findIndex((next,index)=>index>=line.number &&
        (kind==="contact"?/^##\s/u.test(next.text):next.text.startsWith("## ")));
      const body=lines.slice(line.number,end<0?lines.length:end);
      while (body.length && !body.at(-1).text.trim()) body.pop();
      return {kind,line,body,start:line.start,end:body.at(-1)?.after??line.after};
    }
    for (const line of lines) {
      if (line.text.trim()===headings.contact) {
        contacts.push(instance("contact",line));continue;
      }
      if (line.text.trim()===headings.decision) {
        decisions.push(instance("decision",line));continue;
      }
      for (const kind of ["offer","criteria","notes"]) {
        const prefix=headings[kind];
        if (!line.text.startsWith(prefix)) continue;
        const name=line.text.slice(prefix.length).trim();
        const entry=actions.get(name)??{name,offer:[],criteria:[],notes:[]};
        actions.set(name,entry);
        if (kind==="offer") {
          const candidate=lines[line.number];
          const question=candidate && !candidate.text.startsWith("## ")?candidate:null;
          entry.offer.push({line,question});
        } else entry[kind].push(instance(kind,line));
      }
    }
    const mapped=new Map();
    let contactError=contacts.length>1;
    for (const line of contacts[0]?.body??[]) {
      if (!line.text.trim()) continue;
      const match=/^(\s*)([^：:]+?)([ \t]*[:：][ \t]*)([^：:]+?)([ \t]*)$/u.exec(line.text);
      const name=match?.[2].trim(),action=match?.[4].trim();
      if (!match || !permissions.includes(name) || mapped.has(name) || !validName(action)) {
        contactError=true;continue;
      }
      mapped.set(name,{name,action,line,replace:next=>match[1]+match[2]+match[3]+next+match[5]});
    }
    return {value,eol,actions,contacts,decisions,mapped,contactError};
  }

  function labeled(section,format) {
    const values=[],known=new Set();
    for (const {text} of section?.body??[]) {
      if (!text.trim()) continue;
      const parts=format.exec(text.trim());
      if (!parts || known.has(parts[1])) return null;
      known.add(parts[1]);values.push({name:parts[1],text:parts[2]});
    }
    return values;
  }

  function inspect(value) {
    const document=scan(value);
    const {actions,mapped}=document;
    const result=new Map();
    for (const [name,entry] of actions) {
      const conditions=labeled(entry.criteria[0],conditionFormat),explanations=labeled(entry.notes[0],noteFormat);
      result.set(name,{name,question:entry.offer[0]?.question?.text.trim()??"",conditions:conditions??[],
        explanations:explanations??[],permissions:[...mapped.values()].filter(item=>item.action===name).map(item=>item.name),
        editable:validName(name) && entry.offer.length<=1 && entry.criteria.length<=1 && entry.notes.length<=1 &&
          conditions!==null && explanations!==null});
    }
    return {actions:result,permissionOwners:new Map([...mapped].map(([name,item])=>[name,item.action])),
      permissionEditable:!document.contactError};
  }

  function rowsOf(rows,format,label) {
    const result=[],known=new Set();
    for (const row of rows??[]) {
      const name=row.name?.trim()??"",text=row.text?.trim()??"";
      if (!name && !text) continue;
      if (unsafe.test(name+text) || !format.test(name+"："+text))
        throw new Error(label+"需要填写有效的情况名称和完整说明。");
      if (known.has(name)) throw new Error(label+"里的「"+name+"」重复了。");
      known.add(name);result.push({name,text});
    }
    return result;
  }

  function decisionChanges(document,from,name,resolutions,patchLine) {
    const changes=[],unresolved=[];
    const escaped=escape(from);
    const longer=[...document.actions.keys()].filter(action=>action!==from && action.includes(from)).map(escape);
    const protect=longer.length?new RegExp(longer.join("|"),"gu"):null;
    const marker="(?:选择|考虑|采用|执行|使用|转入|改为|允许|选|(?:action|scope)[ \t]*[：:=]|操作(?:名)?[：:=]?|行动(?:名)?[：:=]?)";
    const boundary=/(?=$|[\s，,。！？；;：:、）)\]】]|(?:时|后|前|且|但)(?=$|[^\p{L}\p{N}]))/u.source;
    const automatic=new RegExp("("+marker+"[ \t]*(?:「"+escaped+"」|『"+escaped+"』|“"+escaped+"”|\""+escaped+"\"|"+
      escaped+boundary+")|[\"\u201c](?:action|scope)[\"\u201d][ \t]*[:：][ \t]*[\"\u201c]"+escaped+"[\"\u201d]"+
      "|[\"\u201c]actionEvidence[\"\u201d][ \t]*[:：][ \t]*\\[[ \t]*[\"\u201c]"+escaped+"[\"\u201d])","gu");
    // 只自动更新决策段内有明确指向的操作名。客户原话、话术示范和自然语言中的同形词不改。
    const quoted=/「[^」]*」|『[^』]*』|“[^”]*”|"[^"\r\n]*"/gu;
    for (const block of document.decisions) for (const line of block.body) {
      if (!line.text.includes(from)) continue;
      if (Object.hasOwn(resolutions,line.number)) {
        const next=resolutions[line.number];
        if (typeof next!=="string" || !next.trim() || unsafe.test(next) || /^\s*##/u.test(next))
          throw new Error("第 "+line.number+" 行需要填写一行完整的决策规则。");
        patchLine(line,next);
        if (line.text!==next) changes.push({line:line.number,from:line.text,to:next});
        continue;
      }
      const otherActions=protect?[...line.text.matchAll(protect)]:[];
      const protectedParts=[...otherActions,...line.text.matchAll(quoted)];
      const inProtected=(start,end)=>protectedParts.some(match=>match.index<=start && match.index+match[0].length>=end);
      const replaced=new Set();
      const next=line.text.replace(automatic,(part,_,index)=>{
        const offset=part.lastIndexOf(from),position=index+offset;
        if (inProtected(index,index+part.length) || otherActions.some(match=>
          match.index<=position && match.index+match[0].length>=position+from.length)) return part;
        replaced.add(position);
        return part.slice(0,offset)+name+part.slice(offset+from.length);
      });
      if (next!==line.text) {
        patchLine(line,next);
        changes.push({line:line.number,from:line.text,to:next});
      }
      // 未自动修改的同名片段显示给运营确认。完整引用的其他行动名不属于本项。
      if ([...line.text.matchAll(new RegExp(escaped,"gu"))].some(match=>!replaced.has(match.index) &&
          !otherActions.some(other=>other.index<=match.index && other.index+other[0].length>=match.index+from.length)))
        unresolved.push({line:line.number,text:next});
    }
    return {changes,unresolved};
  }

  function update(value,{from,name,question,conditions=[],explanations=[],permission="",resolutions={}},limit=6000) {
    const document=scan(value),{actions,mapped,eol}=document;
    const origin=from===undefined?undefined:actions.get(from);
    name=name?.trim()??"";question=question?.trim()??"";
    if (!validName(name)) throw new Error("行动名称用 1～16 个字或数字，不能有空格或标点。");
    if (from!==name && actions.has(name)) throw new Error("「"+name+"」已在草稿中使用，请换一个名称。");
    if (from!==undefined && (!origin || !inspect(value).actions.get(from)?.editable))
      throw new Error("该行动的配置已变化或有重复标题，请查看卡片列出的关联行。");
    if (!questionFormat.test(question) || unsafe.test(question) || /[{}]/u.test(question.replace("{{事项}}","")))
      throw new Error("请写一句 4～48 字的问法，以问号结尾；需要代入事项时只写一次「{{事项}}」。");
    conditions=rowsOf(conditions,conditionFormat,"适用情况");
    explanations=rowsOf(explanations,noteFormat,"征询说明");
    if (explanations.some(row=>!conditions.some(item=>item.name===row.name)))
      throw new Error("征询说明必须对应同名的适用情况。删除适用情况时请一起删除对应说明。");
    const allowed=new Set(Array.isArray(permission)?permission:permission?[permission]:[]);
    for (const key of allowed) {
      if (!permissions.includes(key)) throw new Error("此许可渠道暂不可用。");
      const owner=mapped.get(key);
      if (owner && owner.action!==from) throw new Error("「"+key+"」已经关联「"+owner.action+"」，请先在那张卡片解除。");
    }
    const wasAllowed=new Set([...mapped.values()].filter(item=>item.action===from).map(item=>item.name));
    if (document.contactError && (!eq([...allowed],[...wasAllowed]) || from!==undefined && from!==name))
      throw new Error("现有联系许可范围有格式错误或重复，改名或修改许可前请核对这一段。");

    const patches=[],tail=[],changes=[];
    const patch=(start,end,text)=>patches.push({start,end,text});
    const patchLine=(line,text)=>{if (text!==line.text) patch(line.start,line.end,text);};
    function rename(line,kind) {
      if (from===name) return;
      const next=headings[kind]+line.text.slice(headings[kind].length).replace(from,name);
      patchLine(line,next);
      changes.push({line:line.number,from:line.text,to:next});
    }
    const offer=origin?.offer[0],priorCriteria=origin?.criteria[0],priorNotes=origin?.notes[0];
    const newOffer=headings.offer+name+eol+question;
    if (offer) {
      rename(offer.line,"offer");
      if (offer.question) {
        if (offer.question.text.trim()!==question) patchLine(offer.question,question);
      } else {
        const presentEol=offer.line.after>offer.line.end;
        const next=(presentEol?"":eol)+question+(presentEol?eol:"");
        patch(offer.line.after,offer.line.after,next);
      }
    } else if (priorCriteria) patch(priorCriteria.start,priorCriteria.start,newOffer+eol+eol);
    else tail.push(newOffer);
    function section(kind,prior,next,format) {
      if (!prior) {
        if (next.length) tail.push(headings[kind]+name+eol+next.map(row=>row.name+"："+row.text).join(eol));
        return;
      }
      if (!next.length) {
        patch(prior.start,prior.end,"");return;
      }
      rename(prior.line,kind);
      if (!eq(labeled(prior,format),next)) {
        const last=prior.body.at(-1)??prior.line;
        const prefix=prior.line.after===prior.line.end?eol:"",suffix=last.after>last.end?eol:"";
        patch(prior.line.after,prior.end,prefix+next.map(row=>row.name+"："+row.text).join(eol)+suffix);
      }
    }
    section("criteria",priorCriteria,conditions,conditionFormat);
    section("notes",priorNotes,explanations,noteFormat);

    if (!document.contactError) {
      const contact=document.contacts[0],added=[...allowed].filter(key=>!wasAllowed.has(key));
      const retained=[...mapped.values()].filter(entry=>entry.action!==from || allowed.has(entry.name));
      if (contact && wasAllowed.size && !retained.length && !added.length) patch(contact.start,contact.end,"");
      else {
        for (const key of wasAllowed) {
          const row=mapped.get(key),{line}=row;
          if (!allowed.has(key)) patch(line.start,line.after,"");
          else if (from!==name) {
            const next=row.replace(name);patchLine(line,next);
            changes.push({line:line.number,from:line.text,to:next});
          }
        }
        if (added.length && contact) {
          const before=contact.end>0?value.slice(0,contact.end):"";
          patch(contact.end,contact.end,(before.endsWith(eol)?"":eol)+
            added.map(key=>key+"："+name).join(eol)+(contact.end<value.length?eol:""));
        } else if (added.length) tail.push(headings.contact+eol+added.map(key=>key+"："+name).join(eol));
      }
    }
    const decision=origin && from!==name?decisionChanges(document,from,name,resolutions,patchLine):{changes:[],unresolved:[]};
    let text=value;
    for (const {start,end,text:replacement} of patches.sort((a,b)=>b.start-a.start || b.end-a.end))
      text=text.slice(0,start)+replacement+text.slice(end);
    if (tail.length) {
      const gap=!text?"":text.endsWith(eol+eol)?"":text.endsWith(eol)?eol:eol+eol;
      text+=gap+tail.join(eol+eol);
    }
    if (text.length>limit) throw new Error("话术区域最多可写 "+limit+" 字。请先整理现有内容。");
    const heading=scan(text).actions.get(name).offer[0].line;
    return {text,start:heading.start,end:heading.end,changes:[...changes,...decision.changes].sort((a,b)=>a.line-b.line),
      unresolved:decision.unresolved};
  }

  function decisionRules(value) {
    const {decisions,eol}=scan(value);
    return {text:decisions[0]?.body.map(line=>line.text).join(eol).trim()??"",editable:decisions.length<=1};
  }

  function updateDecisionRules(value,rules,limit=6000) {
    const {decisions,eol}=scan(value);
    if (decisions.length>1) throw new Error("有多段「决策提示」。合并后才能在这里编辑。");
    if (typeof rules!=="string" || /^[ \t]*##(?=[ \t]|$)/mu.test(rules))
      throw new Error("这里只填写判断条件和优先顺序。部门或话术标题请在对应配置中维护。");
    const body=rules.trim().replace(/\r?\n/gu,eol);
    if (unsafe.test(body.replaceAll(eol,""))) throw new Error("决策提示含有不可用的控制字符。");
    const section=decisions[0];
    if (!body && !section) return value;
    const rendered=body?headings.decision+eol+body:"";
    let text;
    if (section) {
      const last=section.body.at(-1)??section.line;
      text=value.slice(0,section.start)+rendered+(rendered && last.after>last.end?eol:"")+value.slice(section.end);
    } else {
      const gap=!value?"":value.endsWith(eol+eol)?"":value.endsWith(eol)?eol:eol+eol;
      text=value+gap+rendered;
    }
    if (text.length>limit) throw new Error("话术区域最多可写 "+limit+" 字。请先整理现有内容。");
    return text;
  }

  const api={inspect,update,permissions,decisionRules,updateDecisionRules};
  if (typeof module!=="undefined") module.exports=api;
  else window.tingxuReferenceEdit=api;
})();
