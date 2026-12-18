"use strict";
(()=>{
  const el=id=>document.getElementById(id);
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const copy=x=>structuredClone(x);
  const icon=id=>{const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
    const use=document.createElementNS(svg.namespaceURI,"use");
    use.setAttribute("href","#"+id);svg.setAttribute("aria-hidden","true");svg.append(use);return svg;};
  function add(parent,tag,cls="",text) {
    const n=document.createElement(tag);
    n.className=cls;
    if (text!=null) n.textContent=text;
    parent.append(n);
    return n;
  }
  function button(parent,cls,text,click) {
    const b=add(parent,"button",cls,text);
    b.type="button";b.onclick=click;return b;
  }
  function modal(id) {el(id).showModal();}
  for (const b of document.querySelectorAll("[data-close]")) b.onclick=()=>b.closest("dialog").close();
  function ask(title,impact) {
    const d=el("confirmBox");
    el("question").textContent=title;el("impact").textContent=impact;
    d.returnValue="";
    el("cancel").onclick=()=>d.close();
    el("confirm").onclick=()=>d.close("yes");
    modal("confirmBox");
    return new Promise(resolve=>d.onclose=()=>resolve(d.returnValue==="yes"));
  }
  let toastTimer;
  function hint(message) {
    el("toast").hidden=false;el("toast").textContent=message;
    clearTimeout(toastTimer);toastTimer=setTimeout(()=>el("toast").hidden=true,2800);
  }
  const titles={name:"角色名称",opening:"开场白",goal:"工作目标",style:"沟通风格",boundary:"业务边界",examples:"补充示范"};
  const fieldUsage={
    name:["发给回复模型","告诉智能体以什么身份交流。开场白里引用了角色名称时，会按这里的名字播报。"],
    opening:["程序直接播报 · 发给回复模型","接通时按这段文字开场，模型也会读到它作为身份背景。"],
    goal:["发给回复和决策模型","写清这通电话希望达成什么，例如了解意向、在合适时征询销售联系。"],
    style:["发给回复模型","写你想让客户感受到的说话方式，例如温和、简洁、少打断。"],
    boundary:["发给回复和决策模型","写清业务允许做什么、遇到哪些情况该停。"],
    examples:["发给回复模型","写几句你认可的接法，帮助智能体把握说话方式。"]
  };
  const caps={name:24,goal:1000,opening:140,style:600,boundary:1500,examples:1800};
  const nameToken="{{角色名称}}";
  const behaviorTitles={protectOpening:"开场白不允许打断",protectClosing:"结束语不允许打断",closing:"简短结束语",
    silenceSec:"每次等待",reminders:"无响应提醒",silenceEnd:"无响应结束语",waitSec:"客户请稍等时等待",maxSec:"单通时长上限"};
  const symbols={name:"person",goal:"target",opening:"mic-icon",style:"face",boundary:"shield",examples:"chat"};
  const briefExamples={opening:"例如：您好，我是{{角色名称}}，想了解您最近的维修体验。",goal:"例如：了解维修进度是否有变化，在对方明确同意后记录回访许可。",boundary:"例如：只说明已确认的工单信息，客户拒绝联系就结束。"};
  const fieldNodes={};
  let draft,base,saved,source,storeKey,versions=[],dirty=false,textOnly=false,inCall=false;
  let defaults,storedRaw,dialCriteria,referencesGuide;
  const criteriaLimit=1500;
  const picker=el("scenarioPick");
  const setupSteps=el("setupSteps");

  function page(next) {
    el("editor").classList.remove("wide");
    for(const zoom of document.querySelectorAll(".docbar .plain"))zoom.lastChild.textContent="展开";
    for (const b of el("editTabs").children) {
      const chosen=b.dataset.page===next;
      b.setAttribute("aria-pressed",String(chosen));
      el(b.dataset.page).hidden=!chosen;
    }
    for (const step of setupSteps.querySelectorAll("[data-guide-page]")) {
      if (step.dataset.guidePage===next) step.setAttribute("aria-current","step");
      else step.removeAttribute("aria-current");
    }
  }
  for (const b of el("editTabs").children) b.onclick=()=>{
    page(b.dataset.page);
    history.replaceState(null,"","#"+b.dataset.page);
  };
  function selectDocRange(input,start,end=start) {
    input.focus();
    input.setSelectionRange(start,end);
    // 量出同样行宽下前文占用的高度，含中文折行。
    const mirror=add(input.parentElement,"textarea","prompt measure");
    mirror.rows=1;mirror.tabIndex=-1;mirror.value=input.value.slice(0,start);
    input.scrollTop=Math.max(0,mirror.scrollHeight-55);
    mirror.remove();
  }
  function locateReferenceError({field,line}) {
    if (field!=="references") return;
    const input=el("doc-references");
    if (!input) return;
    el("editTabs").querySelector('[data-page="scripts"]').click();
    referencesGuide?.reveal();
    const lines=input.value.split("\n");
    const index=Math.min(lines.length-1,Math.max(0,Number.isSafeInteger(line)?line-1:0));
    const start=lines.slice(0,index).reduce((offset,part)=>offset+part.length+1,0);
    selectDocRange(input,start,start+lines[index].length);
  }
  const initial=location.hash.slice(1);
  if ([...el("editTabs").children].some(b=>b.dataset.page===initial)) page(initial);
  el("openUsage").onclick=()=>modal("promptGuide");
  el("guideTrace").onclick=()=>{
    el("promptGuide").close();
    el("trace").click();
  };
  for (const link of document.querySelectorAll("[data-guide-page]")) link.onclick=()=>{
    if (el("promptGuide").open) el("promptGuide").close();
    const {guidePage,guideFocus,guideDoc}=link.dataset;
    el("editTabs").querySelector('[data-page="'+guidePage+'"]').click();
    if (guideDoc && draft) {
      doc=guideDoc;
      paintDoc(doc);
    }
    if (guideFocus==="referenceGuide") referencesGuide?.reveal();
    const target=guideFocus?el(guideFocus):el(guidePage).querySelector("textarea, input, select");
    if (target) {
      target.focus();
      target.scrollIntoView({block:"nearest"});
    }
  };
  function refresh() {
    dirty=!same(saved,draft);
    el("saveState").textContent=dirty?"未保存":versions.length?"已保存 · V"+versions[0].version:"初始草稿";
    el("saveState").classList.toggle("unsaved",dirty);
    el("undo").disabled=!dirty;
    el("save").disabled=!draft;
  }
  function field(parent,label,obj,key,max,rows=2,tip="",symbol="") {
    const block=add(parent,"div","field"),head=add(block,"div","row");
    const l=add(head,"label","",label);
    if (symbol) l.prepend(icon(symbol));
    add(head,"div","spacer");
    if (tip) add(head,"small","tip",tip);
    const count=add(head,"small","length");
    const input=add(block,rows===1?"input":"textarea");
    if (rows===1) input.autocomplete="off";
    else input.rows=rows;
    input.maxLength=max;input.value=obj[key];
    input.setAttribute("aria-label",label);
    input.spellcheck=false;
    l.onclick=()=>input.focus();
    const check=()=>count.textContent=input.value.length+" / "+max;
    input.oninput=()=>{obj[key]=input.value;check();refresh();};
    check();return input;
  }
  function openingText() {
    return draft.brief.opening.trim().replaceAll(nameToken,()=>draft.brief.name.trim());
  }
  function paintFields() {
    const area=el("fields");area.replaceChildren();
    for (const key of Object.keys(titles)) {
      const [route,description]=fieldUsage[key];
      const box=field(area,titles[key],draft.brief,key,caps[key],
        key==="name"?1:key==="goal"||key==="boundary"?3:2,route,symbols[key]);
      const explanation=add(box.parentElement,"p","field-use",description);
      explanation.id="usage-"+key;
      box.before(explanation);
      box.setAttribute("aria-describedby",explanation.id);
      if (key==="name") box.placeholder="填写客户听到的称呼";
      else box.rows=Math.max(box.rows,Math.min(8,Math.ceil(box.value.length/36)));
      if (briefExamples[key]) box.placeholder=briefExamples[key];
      if (key==="examples") box.placeholder="写下你希望智能体学习的回应方式。";
      box.id="input-"+key;fieldNodes[key]=box;
    }
    const {name,opening}=fieldNodes;
    const block=opening.parentElement,head=block.querySelector(".row");
    const insert=button(head,"plain name-token","插入角色名称",()=>{
      if (opening.value.length-(opening.selectionEnd-opening.selectionStart)+nameToken.length>caps.opening)
        return hint("开场白过长，请先选中要替换的称呼或删减内容。");
      opening.focus();
      opening.setRangeText(nameToken,opening.selectionStart,opening.selectionEnd,"end");
      opening.dispatchEvent(new Event("input"));
    });
    const preview=add(block,"p","opening-preview");
    function previewName() {
      const value=name.value.trim();
      el("welcomeTitle").textContent="你来当客户，"+(value||"智能体")+"先开口";
      insert.hidden=opening.value.includes(nameToken);
      preview.textContent=!insert.hidden?"选中开场白里的称呼，再点「插入角色名称」，即可随改名更新。":
        value?"开场预览　"+openingText():"请先填写角色名称。";
      preview.classList.toggle("over",openingText().length>caps.opening);
    }
    name.addEventListener("input",previewName);
    opening.addEventListener("input",previewName);
    previewName();
    const verification=add(area,"section","criteria-area");
    const criteria=field(verification,"场景验收标准",draft,"criteria",criteriaLimit,4,"仅发给评分模型","check");
    criteria.id="input-criteria";
    criteria.placeholder="描述什么情况下应推进、可以怎样回应、哪些行为不能接受。";
    const criteriaHelp=add(verification,"p","field-use","开启逐轮评分后使用。留空时，按岗位目标和业务边界评估。");
    criteriaHelp.id="criteria-usage";
    criteria.before(criteriaHelp);
    criteria.setAttribute("aria-describedby",criteriaHelp.id);
    el("editCriteria").disabled=false;
    el("editCriteria").onclick=()=>{
      el("editTabs").querySelector('[data-page="settings"]').click();
      criteria.focus();
      criteria.scrollIntoView({block:"center"});
    };
  }
  const seconds=["silenceSec","waitSec","maxSec"];
  function paintBehavior() {
    const behavior=draft.behavior,count=el("reminderCount");
    const buffer=[...behavior.reminders];
    el("normalEnd").replaceChildren();
    field(el("normalEnd"),behaviorTitles.closing,behavior,"closing",120).id="closing";
    for (const key of ["protectOpening","protectClosing"]) {
      const toggle=el(key);
      toggle.checked=behavior[key];
      toggle.onchange=()=>{behavior[key]=toggle.checked;refresh();};
    }
    function explain() {
      const sec=behavior.silenceSec,n=behavior.reminders.length,plan=el("silencePlan");
      const over=sec*(n+1)>=behavior.maxSec;
      plan.classList.toggle("conflict",over);
      plan.textContent=!el("silenceSec").validity.valid?"每次等待时长须为 2 至 60 秒的整数。":
        over?"仅等待就需要 "+sec*(n+1)+" 秒，已达到单通时长上限，客户将听不到无响应结束语。":
        n?"智能体每次说完后等 "+sec+" 秒。若客户一直未回应，按顺序提醒 "+n+" 次，最后再等 "+sec+" 秒播结束语。":
        "智能体说完后，客户若 "+sec+" 秒没有回应，直接播结束语。";
    }
    for (const key of seconds) {
      const input=el(key);
      input.value=behavior[key];
      input.title="填写 "+input.min+" 至 "+input.max+" 秒的整数";
      input.oninput=()=>{behavior[key]=input.valueAsNumber;explain();refresh();};
    }
    function paintReminders() {
      const area=el("reminders");area.replaceChildren();
      behavior.reminders.forEach((_,i)=>{
        const box=field(area,"第 "+(i+1)+" 次提醒",behavior.reminders,i,120);
        box.id="reminder-"+i;box.placeholder="填写客户没回应时说的话";
      });
      field(area,behaviorTitles.silenceEnd,behavior,"silenceEnd",120).id="silenceEnd";
      explain();
    }
    count.value=behavior.reminders.length;
    count.onchange=()=>{
      // 调低次数又调高时保留已编辑的内容，只有启用的提醒会随草稿下发。
      behavior.reminders.forEach((s,i)=>buffer[i]=s);
      behavior.reminders=Array.from({length:+count.value},(_,i)=>buffer[i]??defaults.reminders[i]??"");
      paintReminders();refresh();
    };
    paintReminders();
  }
  const docTitles={knowledge:"资料正文",policy:"应答要求",references:"话术与决策"};
  const docUsage={
    knowledge:["发给回复模型","填写可以据此回答的事实，比如权益、适用条件和售后政策。"],
    policy:["发给回复模型 · 决策按需参考","填写遇到什么情况要先回答、什么时候需要核实。没有独立决策提示时，分项决策也会参考这里。"],
    references:["供回复、决策和程序使用","常用接法放在「决策提示」之前，供回复模型参考。「决策提示」给分项决策使用。行动依据可同时发给回复和决策模型；征询问法也可给回复模型，联系范围和核对答复由程序读取。"]
  };
  let doc="knowledge";
  const cap={knowledge:12000,policy:4000,references:6000};
  function teachingSection(text,title,value,limit=text.length) {
    const body=text.slice(0,limit);
    const headings=[...body.matchAll(/^#{1,6}[ \t]+(.+)$/gmu)];
    const index=headings.findIndex(heading=>heading[1].trim()===title);
    const section="## "+title+"\n"+value;
    if (index>=0) {
      const at=headings[index].index,end=headings[index+1]?.index??limit;
      if (text.slice(at,end).trimEnd()===section) return {text,replace:false};
      return {text:text.slice(0,at)+section+(end<text.length?"\n\n":"")+text.slice(end),replace:true};
    }
    const gap=!body || body.endsWith("\n\n")?"":body.endsWith("\n")?"\n":"\n\n";
    return {text:body+gap+section+(limit<text.length?"\n\n":"")+text.slice(limit),replace:false};
  }

  async function applyReplyRevision({roleId,scene,rule,reply}) {
    if (!draft || roleId!==draft.scenarioId) throw new Error("这轮属于另一个岗位，请切回原岗位后再带教。");
    const simple=(value,max)=>typeof value==="string" && Boolean(value.trim()) && value.length<=max &&
      !/[<>\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|^\s*#{1,6}(?:\s|$)/mu.test(value);
    if (!simple(scene,32) || /[\r\n]/u.test(scene) || !simple(rule,360) || !simple(reply,240))
      throw new Error("场景标题、应答规则和你的示范都需要填写纯文本。");

    const {policy,references}=draft.materials;
    // 示例始终放在供回复模型参考的区域，避免被解析成征询模板或分项决策提示。
    const reserved=/^[ \t]*## (?:决策提示[ \t]*\r?$|联系许可范围[ \t]*\r?$|(?:征询|征询说明|行动依据|核对答复)｜)/mu.exec(references);
    const nextPolicy=teachingSection(policy,"带教规则｜"+scene,rule);
    const nextReferences=teachingSection(references,"带教示范｜"+scene,reply,reserved?.index??references.length);
    if (nextPolicy.text.length>cap.policy || nextReferences.text.length>cap.references)
      throw new Error("应答要求或参考话术空间不足，请先整理原输入框，两个输入框暂未写入。");
    if ((nextPolicy.replace || nextReferences.replace) && !await ask("更新同名带教场景？",scene+"已有带教内容。确认后使用这次提供的规则和示范。"))
      return {ok:false,cancelled:true};
    if (draft?.scenarioId!==roleId || draft.materials.policy!==policy || draft.materials.references!==references)
      throw new Error("岗位输入框刚有更新，请核对后再应用这次带教。");

    draft.materials.policy=nextPolicy.text;
    draft.materials.references=nextReferences.text;
    doc="policy";
    paintDoc(doc);
    paintDoc("references");
    refresh();
    return {ok:true};
  }

  function paintDoc(key) {
    const references=key==="references";
    const area=el(references?"scripts":"catalog");
    area.replaceChildren();
    const m=draft.materials;
    const bar=add(area,"div","row docbar");
    if (!references) {
      const tabs=add(bar,"div","subtabs");
      for (const id of ["knowledge","policy"]) {
        const b=button(tabs,"",id==="knowledge"?"资料正文":"应答要求",()=>{doc=id;paintDoc(id);});
        b.setAttribute("aria-pressed",String(id===key));
      }
    } else add(bar,"h2","","常用接法与决策规则");
    add(bar,"div","spacer");
    const jump=add(bar,"select","jump");
    jump.setAttribute("aria-label","定位到标题");
    const zoom=button(bar,"plain",el("editor").classList.contains("wide")?"收起":"展开",()=>{
      const wide=el("editor").classList.toggle("wide");
      zoom.lastChild.textContent=wide?"收起":"展开";
      area.querySelector("textarea").focus();
    });
    zoom.prepend(icon("sendto"));
    const docUse=add(area,"div","doc-usage");
    const [route,description]=docUsage[key];
    add(docUse,"strong","",route);
    add(docUse,"span","",description);
    docUse.id="doc-usage-"+key;
    const guide=references?add(area,"div"):null;
    if (guide) {guide.id="referenceGuide";guide.tabIndex=-1;}
    const frame=add(area,"div","docframe");
    const note=add(frame,"div","row doc-tools");
    const input=add(frame,"textarea","prompt");
    input.setAttribute("aria-label",docTitles[key]);
    input.setAttribute("aria-describedby",docUse.id);
    input.id="doc-"+key;
    input.value=m[key];input.spellcheck=false;
    input.placeholder=references?"直接粘贴示范对话，可用标题区分不同场景。":"用自然语言描述，可直接粘贴资料。用 ## 加空格标记章节，方便跳转。";
    function insert(text) {
      input.focus();
      input.setRangeText(text,input.selectionStart,input.selectionEnd,"end");
      input.dispatchEvent(new Event("input"));
    }
    for (const [name,token] of [["标题","## "],["列表","- "],["引用","> "]]) {
      const c=button(note,"plain",name,()=>insert((input.selectionStart && input.value[input.selectionStart-1]!=="\n"?"\n":"")+token));
      c.title="插入 "+name;
    }
    add(note,"div","spacer");
    const count=add(note,"small","length");
    function outline() {
      count.textContent=input.value.length.toLocaleString("zh-CN")+" / "+cap[key].toLocaleString("zh-CN");
      count.classList.toggle("over",input.value.length>cap[key]);
      jump.replaceChildren();
      add(jump,"option","","跳转章节").value="";
      for (const title of input.value.matchAll(/^#{1,6}[ \t]+(.+)$/gmu))
        add(jump,"option","",title[1].slice(0,48)).value=title.index;
      jump.hidden=jump.options.length<=1;
    }
    jump.onchange=()=>{
      if (!jump.value) return;
      selectDocRange(input,+jump.value);
      jump.value="";
    };
    input.oninput=()=>{m[key]=input.value;outline();refresh();};
    outline();
    if (guide) referencesGuide=window.tingxuReferenceGuide?.mount(guide,input,{
      locate:(start,end)=>selectDocRange(input,start,end),limit:cap.references
    });
    if (references && source?.excerpts?.length) {
      const library=add(area,"details","source-disclosure");
      add(library,"summary","","从来源引用示范");
      add(library,"p","field-use","下方是备选摘录。点「引用到示范」后，这段才进入回复模型可读取的区域。");
      const pick=add(library,"div","row library");
      const options=add(pick,"select");options.setAttribute("aria-label","来源示范摘录");
      source.excerpts.forEach(({title},i)=>add(options,"option","",title).value=i);
      const quote=()=>source.excerpts[+options.value];
      if (source.original) button(pick,"plain","核对出处",()=>showOriginal(quote().ref));
      button(pick,"","引用到示范",()=>{
        const item=quote();
        // 回复模型只读决策标题之前的示范。引用时不把示范插到系统决策配置之后。
        const marker=/^[ \t]*## 决策提示[ \t]*\r?$/mu.exec(input.value);
        const at=marker?.index??input.value.length;
        const before=input.value.slice(0,at);
        if(before.includes(item.text))return hint("这段已在回复模型读取的示范区。");
        const prefix=before.trim()?(before.endsWith("\n\n")?"":before.endsWith("\n")?"\n":"\n\n"):"";
        input.setSelectionRange(at,at);
        insert(prefix+"## "+item.title+"\n"+item.text+(marker?"\n\n":""));
        input.scrollTop=marker?0:input.scrollHeight;
        hint("已引用到当前草稿的示范区。");
      });
      const preview=add(library,"p","excerpt");
      options.onchange=()=>preview.textContent=quote().text;
      options.value=String(Math.max(0,source.excerpts.findIndex(t=>!input.value.includes(t.text))));
      options.onchange();
    }
    if (key==="knowledge" && source?.name) {
      const origin=add(area,"details","source-disclosure");
      add(origin,"summary","","导入资料来源");
      add(origin,"p","source-name",source.name);
      add(origin,"p","field-use","导入资料的完整快照供人工对照。上方编辑区才是当前对练使用的资料正文。");
      if (source.original) button(origin,"plain","查看来源快照",()=>showOriginal());
    }
  }
  function paint() {
    paintFields();paintDoc(doc);paintDoc("references");paintBehavior();refresh();
  }
  function showOriginal(line=1) {
    const lines=source.original.split("\n"),select=el("chapter"),raw=el("raw");
    select.replaceChildren();raw.replaceChildren();
    el("sourceNote").textContent=[source.name,source.updatedAt?.slice(0,16),"只读"].filter(Boolean).join(" · ");
    let chapter=0;
    lines.forEach((s,i)=>{
      const heading=s.startsWith("## ");
      const row=add(raw,heading?"h3":"p","",s);row.id="line-"+(i+1);
      if (heading) {
        add(select,"option","",s.slice(3)).value=i+1;
        if (i<line) chapter=i+1;
      }
    });
    function go(n) {
      raw.querySelector(".mark")?.classList.remove("mark");
      const row=el("line-"+n)||raw.firstElementChild;row.classList.add("mark");
      row.scrollIntoView({block:"start"});
    }
    modal("original");select.value=chapter;select.hidden=!select.options.length;
    select.onchange=()=>go(select.value);
    go(line);
  }
  function choose(scenario,{blank=false}={}) {
    const {id,title,brief,materials}=scenario;
    source=scenario.source;
    picker.value=id;
    document.title="听序 · "+title;
    base={scenarioId:id,brief,materials,behavior:defaults,criteria:""};
    // 演示版使用独立草稿，避免自动读取此浏览器保存的业务配置。
    storeKey="tingxu.demo.studio.v2."+encodeURIComponent(id)+"."+materials.revision;
    versions=[];storedRaw=undefined;
    try {
      const current=localStorage.getItem(storeKey);
      const stored=JSON.parse(current??"[]");
      versions=stored.filter(({data})=>data?.brief && data.materials?.revision===materials.revision &&
        data.scenarioId===id).map(v=>({...v,data:{scenarioId:id,
          brief:{name:"听序",...v.data.brief},materials:v.data.materials,
          behavior:{...defaults,...v.data.behavior},criteria:typeof v.data.criteria==="string"?v.data.criteria:""}}));
      storedRaw=current;
    } catch {hint("本机历史无法读取，当前使用初始草稿。");}
    saved=versions[0]?.data||base;
    draft=copy(blank?base:saved);
    if (blank) {
      for (const key of Object.keys(draft.brief)) draft.brief[key]="";
      for (const key of Object.keys(docTitles)) draft.materials[key]="";
    }
    setupSteps.hidden=id!=="custom";
    el("messages").querySelectorAll(".question,.proposal").forEach(n=>n.remove());
    el("instruction").value="";
    el("message").value="";
    paintExamples(scenario);
    doc="knowledge";
    paint();
    for(const panel of el("editor").querySelectorAll(".scroll")) panel.scrollTop=0;
  }
  function init(event) {
    if (draft) return;
    if (!event.scenarios?.length || !event.defaults) return hint("岗位资料不完整，请重新连接。");
    defaults=event.defaults;
    const roles=event.scenarios;
    const custom=roles.find(role=>role.id==="custom");
    picker.replaceChildren();
    for(const role of roles) add(picker,"option","",role.title).value=role.id;
    let last;
    try {last=sessionStorage.getItem("tingxu.demo.studio.role");}
    catch {hint("此浏览器无法记住上次选择的岗位。");}
    choose(roles.find(role=>role.id===last)||roles[0]);
    for (const id of ["versions","teach"]) el(id).disabled=false;
    picker.disabled=inCall;
    function switchRole(role,options) {
      choose(role,options);
      try {sessionStorage.setItem("tingxu.demo.studio.role",role.id);}
      catch {hint("刷新页面后将回到默认岗位。");}
      window.callLog.reset();
      window.dispatchEvent(new Event("studio:scenario"));
    }
    picker.onchange=async()=>{
      const role=roles.find(r=>r.id===picker.value);
      picker.value=draft.scenarioId;
      if (!role || role.id===draft.scenarioId || inCall || el("teach").disabled) return;
      if (dirty && !await ask("切换到「"+role.title+"」？","本岗位未保存的修改会丢失，当前对练和培养记录也会清空。")) return;
      if (inCall) return;
      switchRole(role);
    };
    el("startBlankRole").disabled=!custom || inCall;
    el("startBlankRole").onclick=async()=>{
      if (!custom || inCall || el("teach").disabled) return;
      el("promptGuide").close();
      if (dirty && !await ask("从空白开始配置？","当前未保存的修改会丢失。已保存的草稿仍可从历史版本恢复。")) return;
      if (inCall) return;
      switchRole(custom,{blank:true});
      el("editTabs").querySelector('[data-page="settings"]').click();
      fieldNodes.name.focus();
    };
  }
  function snapshot() {
    if (!draft) return;
    for (const [k,v] of Object.entries(draft.brief)) {
      if (["name","opening","goal"].includes(k)&&!v.trim()) {
        page("settings");fieldNodes[k].focus();hint("请填写"+titles[k]+"。");return;
      }
      if (k==="name" && !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ·-]*$/u.test(v.trim())) {
        page("settings");fieldNodes.name.focus();hint("角色名称请以文字或数字开头，可含空格、间隔点和连字符。");return;
      }
      if (v.length>caps[k] || /<[^>]*>/u.test(v)) {
        page("settings");fieldNodes[k].focus();hint("请检查"+titles[k]+"，仅支持纯文本。");return;
      }
    }
    if (openingText().length>caps.opening) {
      page("settings");fieldNodes.opening.focus();hint("代入角色名称后，开场白不能超过 "+caps.opening+" 字。");return;
    }
    if (draft.criteria.length>criteriaLimit) {
      el("editCriteria").click();hint("场景验收标准最多 "+criteriaLimit+" 字。");return;
    }
    for(const key of Object.keys(docTitles)) {
      if (draft.materials[key].length>cap[key]){
        if (key!=="references") doc=key;
        page(key==="references"?"scripts":"catalog");paintDoc(key);
        hint(docTitles[key]+"超出长度，请删减后再试。");return;
      }
    }
    for (const key of seconds) {
      const input=el(key);
      if (!input.validity.valid) {
        page("behavior");input.focus();hint(behaviorTitles[key]+"请输入 "+input.min+" 至 "+input.max+" 秒的整数。");return;
      }
    }
    for (const input of el("behavior").querySelectorAll("textarea")) {
      if (!input.value.trim() || input.value.length>input.maxLength || /<[^>]*>/u.test(input.value)) {
        page("behavior");input.focus();hint(input.getAttribute("aria-label")+"请填写 1 至 120 字纯文本。");return;
      }
    }
    return copy(draft);
  }
  // 这两个开关只影响对练请求，不能写入历史版本或培养请求。
  function dialSnapshot({forComparison=false}={}) {
    const data=snapshot();
    if (!data) return;
    if (!forComparison) dialCriteria=data.criteria;
    return {...data,scoring:el("scoring").checked,ledger:el("ledger").checked};
  }
  el("save").onclick=()=>{
    const data=snapshot();if (!data) return;
    if (!dirty && versions.length) return hint("已保存，无新修改。");
    try {
      if (storedRaw===undefined) return hint("旧草稿无法读取，请保留当前修改并检查浏览器存储。");
      if(localStorage.getItem(storeKey)!==storedRaw) return hint("其他标签页已更新草稿，请先保留修改并重新加载。");
      const next=[{version:(versions[0]?.version||0)+1,at:Date.now(),data},...versions].slice(0,20);
      const raw=JSON.stringify(next);
      localStorage.setItem(storeKey,raw);storedRaw=raw;versions=next;saved=data;refresh();
      hint("已保存到此浏览器 · V"+next[0].version);
    } catch {hint("本机保存失败，当前修改已保留。");}
  };
  el("undo").onclick=async()=>{
    if(await ask("撤销未保存的修改？","恢复到上次保存的草稿，本通对练不受影响。")) {
      draft=copy(saved);paint();
    }
  };
  el("versions").onclick=()=>{
    const area=el("revisions");area.replaceChildren();
    add(area,"p","note-text","此浏览器单独保留「"+picker.selectedOptions[0].textContent+"」最近 20 次保存。载入只替换编辑区，确认后再保存。");
    for (const v of [...versions,{data:base}]) {
      const item=add(area,"details","proof");
      add(item,"summary","",v.at?"V"+v.version+"　"+new Date(v.at).toLocaleString("zh-CN"):"初始草稿");
      const diff=(name,a,b)=>{
        if(a===b) return;
        add(item,"h4","",name);add(item,"p","before","当前　"+(a||"未填写"));
        add(item,"p","after","此版　"+(b||"未填写"));
      };
      for(const k of Object.keys(titles))diff(titles[k],draft.brief[k],v.data.brief[k]);
      for(const k of Object.keys(docTitles))diff(docTitles[k],draft.materials[k],v.data.materials[k]);
      diff("场景验收标准",draft.criteria,v.data.criteria);
      const show=value=>Array.isArray(value)?value.join("\n")||"不提醒":typeof value==="boolean"?
        (value?"开启":"关闭"):typeof value==="number"?value+" 秒":value;
      for(const k of Object.keys(behaviorTitles))diff(behaviorTitles[k],show(draft.behavior[k]),show(v.data.behavior[k]));
      if (item.childElementCount===1) {add(item,"p","","与当前内容一致");continue;}
      button(item,"primary","载入此版",async()=>{
        if (!dirty || await ask("载入此版？","当前未保存的修改将被替换。")) {
          draft=copy(v.data);paint();el("versionsPanel").close();hint("已载入编辑区。");
        }
      });
    }
    modal("versionsPanel");
  };
  el("coachForm").onsubmit=async e=>{
    e.preventDefault();
    const instruction=el("instruction").value.trim(),data=snapshot();
    if(!instruction || !data || el("teach").disabled) return;
    const list=el("messages");
    add(list,"p","question",instruction);
    const message=add(list,"section","proposal");
    const status=add(message,"p","","正在整理修改建议…");
    el("teach").disabled=picker.disabled=true;list.scrollTop=list.scrollHeight;
    let failure="没能连接本机工作台，指导内容已保留，请重试。";
    try {
      const res=await fetch("/coach",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({brief:data.brief,instruction})});
      failure="本机工作台返回了无法读取的结果，指导内容已保留，请重试。";
      const result=await res.json();
      if (!res.ok) {status.textContent=typeof result?.error==="string" && result.error || failure;return;}
      if (!result || typeof result.reason!=="string" || result.field &&
          (!Object.hasOwn(titles,result.field) || typeof result.value!=="string")) {
        status.textContent=failure;
        return;
      }
      const {field,value,reason}=result;
      failure="页面未能展示这条建议，指导内容已保留，请重试。";
      if (field) {
        add(message,"h4","",titles[field]);
        add(message,"p","before","原文　"+(data.brief[field]||"未填写"));
        add(message,"p","after","建议　"+value);
        const apply=button(message,"primary","应用到草稿",()=>{
          if (!same(data.brief,draft.brief)) return hint("提示词已变化，请基于最新内容重新生成。");
          draft.brief[field]=value;paintFields();refresh();apply.disabled=true;
          apply.textContent="已应用";page("settings");fieldNodes[field].focus();
        });
      }
      status.textContent=reason;
      if (el("instruction").value.trim()===instruction) el("instruction").value="";
    } catch {status.textContent=failure;}
    finally {el("teach").disabled=false;picker.disabled=inCall;list.scrollTop=list.scrollHeight;}
  };
  function paintExamples({scenes=[],lessons=[]}) {
    const prompts=el("lessons"),samples=el("scenes");
    prompts.replaceChildren();samples.replaceChildren();
    prompts.hidden=!lessons.length;samples.hidden=!scenes.length;
    for (const text of lessons) button(prompts,"",text,()=>{
      el("instruction").value=text;el("instruction").focus();
    });
    if (scenes.length) add(samples,"strong","","试试这样回应");
    for (const text of scenes) {
      const b=button(samples,"",text,()=>{
        for(const other of samples.querySelectorAll("button")) other.classList.toggle("chosen",other===b);
        el("message").value=text;
        hint("已填入，点击打字对练后可发送。");
      });
      b.append(icon("sendto"));b.title="填入这句话，点击打字对练后发送";
    }
  }
  function start(typing) {textOnly=typing;el("mic").click();}
  el("startText").onclick=()=>start(true);
  el("startVoice").onclick=()=>start(false);
  el("setupTest").onclick=()=>el("startText").click();
  function status({active,joining,ready,microphone}) {
    inCall=active||joining;
    picker.disabled=inCall||!draft||el("teach").disabled;
    picker.title=inCall?"请先结束本通对练再切换岗位":"切换岗位";
    for (const id of ["startVoice","startText"]) el(id).disabled=active||joining||!ready;
    el("setupTest").disabled=el("startText").disabled;
    el("startBlankRole").disabled=active||joining||![...picker.options].some(option=>option.value==="custom");
    for (const id of ["scoring","ledger"]) el(id).disabled=inCall;
    el("editHint").querySelector("span").textContent=inCall?"本通使用接通时的草稿。现在的修改从下一通生效。":"对练使用当前编辑内容。保存草稿只写入此浏览器。";
    document.body.dataset.input=microphone?"voice":"text";
    document.body.dataset.joining=joining?"yes":"no";
  }
  function draw() {
    const svg=el("sound");
    for(let i=0;i<40;i++) {
      const p=document.createElementNS(svg.namespaceURI,"path"),t=i/39;
      let d="";
      for (let x=0;x<=540;x+=2) {
        const u=x/540,amp=Math.sin(Math.PI*u)**1.65;
        const y=73+amp*(45*Math.sin(5.4*Math.PI*u+2.8*t)+18*Math.cos(10*u-3*t)+13*(2*t-1));
        d+=(x?"L":"M")+x+" "+y.toFixed(1);
      }
      p.setAttribute("d",d);p.setAttribute("stroke","url(#signal-gradient)");p.setAttribute("stroke-width",".93");p.setAttribute("opacity",".69");svg.append(p);
    }
  }
  document.addEventListener("keydown",e=>{
    if(e.key==="Escape" && !document.querySelector("dialog[open]") && el("editor").classList.contains("wide"))
      document.querySelector(".doc:not([hidden]) .docbar .plain")?.click();
    if ((e.metaKey || e.ctrlKey) && e.key==="s" && !document.querySelector("dialog[open]")) {
      e.preventDefault();el("save").click();
    }
  });
  draw();
  for(const id of ["save","versions","teach","undo"])el(id).disabled=true;
  window.addEventListener("beforeunload",e=>{if(dirty||inCall){e.preventDefault();e.returnValue="";}});
  const scoreCost=el("scoreCost").textContent;
  el("scoring").onchange=()=>el("scoreCost").textContent=el("scoring").checked?
    scoreCost:"开关仅本页有效。下次对练不发起额外评分请求。";
  el("ledger").onchange=()=>el("ledgerNote").textContent=el("ledger").checked?
    "独立核对需求、限制和许可，可与拟写回复同时运行，可能增加费用。":"分项决策关闭时沿用服务端设置。";
  window.tingxuStudio={init,snapshot:dialSnapshot,applyReplyRevision,locateReferenceError,status,typing:()=>textOnly,begin:promptVersion=>{
    window.callLog.begin();
    const version=el("callPromptVersion");
    version.hidden=!promptVersion;
    version.textContent=promptVersion?"本通高级规则 · "+(promptVersion==="default"?"系统默认":promptVersion.toUpperCase()):"";
    el("callCriteria").textContent=dialCriteria?.trim()||"未另设标准，按本通的岗位目标和业务边界评估。";
    if(textOnly) el("message").focus();
  },end:window.callLog.end,log:window.callLog.log,async reset(hasData){
    if(hasData && !await ask("重新开始对练？","将结束本通并清空对话、评分和模型调用记录，草稿不会改变。"))return false;
    window.callLog.reset();return true;
  }};
})();
