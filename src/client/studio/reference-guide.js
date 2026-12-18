"use strict";

(()=>{
  const labels={offer:"征询",criteria:"行动依据"};
  const headings={offer:"## 征询｜",criteria:"## 行动依据｜"};
  const reserved=new Set(["keep","active","apology","stop","answerEnd","status","verify","error","allow"]);
  const nameFormat=/^[\p{L}\p{N}]{1,16}$/u;
  const templateFormat=/^[^?？。！!；;<>]{3,47}[?？]$/u;
  const categoryFormat=/^\s*([\p{L}\p{N}]{1,16})[:：]\s*(\S.+)$/u;
  const nearbyHeading=/^[ \t]*##[ \t]*(征询|行动依据)(?:[ \t]*[｜|]([^\n]*))?[ \t]*$/u;
  const validName=value=>nameFormat.test(value) && !reserved.has(value);
  const validTemplate=value=>templateFormat.test(value) && !/[{}]/u.test(value.replace("{{事项}}",""));

  function add(parent,tag,text,css) {
    const node=document.createElement(tag);
    if (text!=null) node.textContent=text;
    if (css) node.className=css;
    parent.append(node);
    return node;
  }
  function button(parent,text,click,css="plain") {
    const control=add(parent,"button",text,css);
    control.type="button";
    control.onclick=click;
    return control;
  }

  function decisionEditor(parent,input,config,limit) {
    const entry=add(parent,"details",null,"reference-choice");
    const summary=add(entry,"summary","多个征询怎么选");
    const status=add(summary,"span",null,"reference-count");
    const form=add(entry,"form",null,"reference-entry");
    const label=add(form,"label","选择规则（可选）");
    const rules=add(label,"textarea");
    rules.rows=4;
    rules.placeholder="例如：客户明确偏好微信时先按其选择。客户拒绝电话且还想收资料时，只征询是否通过微信发这份资料。";
    const hint=add(form,"p","可以用几句话写清先选什么、什么时候换一种问法。留空时，由智能体结合本轮需求和岗位目标选择。");
    hint.id=input.id+"-choice-note";
    rules.setAttribute("aria-describedby",hint.id);
    const message=add(form,"p",null,"reference-feedback");
    message.setAttribute("role","status");
    const controls=add(form,"div",null,"reference-controls");
    const submit=add(controls,"button","应用选择规则","reference-add");
    submit.type="submit";
    let current;
    function reload() {
      current=config.decisionRules(input.value);
      rules.value=current.text;
      refresh();
    }
    const reset=button(controls,"撤销未应用修改",()=>{
      reload();
      rules.focus();
    });
    function refresh() {
      const next=config.decisionRules(input.value);
      const changed=current && rules.value!==current.text;
      if (!changed) {
        current=next;
        rules.value=next.text;
      }
      const stale=changed && current.text!==next.text;
      status.textContent=next.text?"已配置":"按本轮需求选择";
      rules.disabled=!next.editable;
      reset.disabled=!changed;
      submit.disabled=!changed || !next.editable || stale;
      message.textContent=!next.editable?"草稿里有多个选择规则区，请先核对重复的「决策提示」标题。":
        stale?"选择规则已在别处更新。撤销未应用修改后，可以重新编辑当前规则。":"";
    }
    rules.addEventListener("input",refresh);
    form.onsubmit=event=>{
      event.preventDefault();
      const next=config.decisionRules(input.value);
      if (!next.editable || next.text!==current.text || rules.value===current.text) return;
      try {
        const text=config.updateDecisionRules(input.value,rules.value,limit);
        input.value=text;
        reload();
        input.dispatchEvent(new Event("input",{bubbles:true}));
        message.textContent="已应用到当前草稿。下一通对练使用这份规则。";
      } catch (err) {
        message.textContent=err.message;
      }
    };
    return refresh;
  }

  // 视图只读上方两类标题及其正文，接通仍由服务端校验全部引用。
  function read(value) {
    let offset=0;
    const lines=value.split("\n").map((text,index)=>{
      const start=offset;
      offset+=text.length+1;
      return {text,number:index+1,start,end:start+text.length};
    });
    const actions=new Map(),issues=[];
    let active=null;
    for (const line of lines) {
      if (line.text.startsWith("## ")) active=null;
      const match=nearbyHeading.exec(line.text);
      if (match) {
        const kind=match[1]===labels.offer?"offer":"criteria";
        const name=(match[2]??"").trim();
        if (!line.text.startsWith(headings[kind])) {
          issues.push({line,message:"第 "+line.number+" 行的标题格式未识别。请使用「"+headings[kind]+(name||"行动名称")+"」，竖线是全角「｜」。"});
          continue;
        }
        if (!validName(name)) {
          issues.push({line,message:"第 "+line.number+" 行缺少可用的行动名称。请用 1～16 个字或数字，名称不要带空格和标点。"});
          continue;
        }
        const action=actions.get(name)??{name,offer:[],criteria:[]};
        actions.set(name,action);
        const block={line,body:[]};
        action[kind].push(block);
        if (kind==="criteria") active=block;
        else {
          const question=lines[line.number];
          if (question) block.body.push(question);
          if (!validTemplate(question?.text.trim()??""))
            issues.push({line:question?.text && !question.text.startsWith("## ")?question:line,
              message:"第 "+line.number+" 行「"+name+"」的下一行需要填写一句完整问法，并以问号结尾。"});
        }
      } else if (active && line.text.trim()) active.body.push(line);
    }
    for (const {name,offer,criteria} of actions.values()) {
      for (const kind of ["offer","criteria"]) {
        const [first,...duplicates]=kind==="offer"?offer:criteria;
        for (const {line} of duplicates)
          issues.push({line,first:first.line,message:"「"+name+"」的"+labels[kind]+"有重复，见第 "+first.line.number+" 行和第 "+line.number+" 行。"});
      }
      for (const {line,body} of criteria) {
        if (!offer.length)
          issues.push({line,message:"第 "+line.number+" 行「行动依据｜"+name+"」缺少同名的「征询｜"+name+"」。"});
        if (!body.length)
          issues.push({line,message:"第 "+line.number+" 行「"+name+"」的行动依据没有填写适用情况。"});
        const known=new Set();
        for (const item of body) {
          const category=categoryFormat.exec(item.text)?.[1];
          if (!category || known.has(category))
            issues.push({line:item,message:"第 "+item.number+" 行请写成「情况名称：具体说明」。同一行动内每个情况名称只写一次。"});
          if (category) known.add(category);
        }
      }
    }
    return {actions,issues:issues.sort((a,b)=>a.line.number-b.line.number),
      offers:[...actions.values()].filter(item=>item.offer.length).length};
  }

  function mount(parent,input,{locate,limit}) {
    const config=window.tingxuReferenceEdit;
    const panel=add(parent,"section",null,"reference-guide");
    const toggle=add(panel,"details");
    const summary=add(toggle,"summary","配置征询（向客户征求同意）");
    const count=add(summary,"span",null,"reference-count");
    const body=add(toggle,"div",null,"reference-guide-body");
    add(body,"p","每项征询一起填写怎么问、什么时候问、答应后允许什么。有多个行动时，可以补充选择规则。");
    const refreshDecision=decisionEditor(body,input,config,limit);
    const create=button(body,"新增征询",()=>start(), "reference-add");
    const editor=add(body,"form",null,"reference-entry");
    editor.hidden=true;
    const editorTitle=add(editor,"strong");
    const fields=add(editor,"div",null,"reference-entry-fields");
    function field(parent,label,tag,placeholder) {
      const wrap=add(parent,"label",label);
      const control=add(wrap,tag);
      if (placeholder) control.placeholder=placeholder;
      return control;
    }
    const name=field(fields,"行动名称","input","例如 售后跟进");
    name.maxLength=16;
    const question=field(fields,"怎么问客户","input","例如 您愿意让顾问给您打电话吗？");
    question.maxLength=48;
    add(fields,"p", "写一句能直接说给客户的话，以问号结尾。需要代入客户当下事项时，写一次「{{事项}}」。");
    const permission=field(fields,"客户同意后允许","select");
    permission.setAttribute("aria-label","客户同意后允许");
    const permissionNote=add(fields,"p","渠道顺序可以在「多个征询怎么选」里设置。问句要说清谁来联系、用什么方式，客户明确同意后才记录核对过的渠道和用途。");
    permissionNote.id=input.id+"-permission-note";
    permission.setAttribute("aria-describedby",permissionNote.id);
    const contexts=add(fields,"fieldset",null,"reference-conditions");
    add(contexts,"legend","什么时候问");
    add(contexts,"p","写下客户说了什么或发生什么才问。可以填多条，也可以留空。");
    const rows=add(contexts,"div",null,"reference-condition-list");
    const addCondition=button(contexts,"加一条适用情况",()=>condition().focus());
    const message=add(editor,"p",null,"reference-form-message");
    message.setAttribute("role","status");
    const controls=add(editor,"div",null,"reference-controls");
    const submit=add(controls,"button","应用到当前草稿","reference-add");
    submit.type="submit";
    button(controls,"取消",()=>close());
    const feedback=add(body,"p",null,"reference-feedback");
    feedback.setAttribute("role","status");
    const issues=add(body,"ul",null,"reference-issues");
    const cards=add(body,"div",null,"reference-actions");
    let state,structure,editing;

    function condition(data={}) {
      const item=add(rows,"div",null,"reference-condition");
      const key=field(item,"情况名称","input","例如 核查进度");
      key.maxLength=16;
      key.value=data.name??"";
      key.className="reference-condition-name";
      const description=field(item,"适用情况","textarea","例如 客户主动问维修进度，并且希望顾问核实。");
      description.rows=2;
      description.value=data.text??"";
      description.className="reference-condition-text";
      const optional=add(item,"details",null,"reference-full");
      add(optional,"summary","征询前的说明（可选）");
      const detail=field(optional,"对客户先说明什么","input","写成一句陈述，以句号结尾。");
      detail.maxLength=80;
      detail.value=data.explanation??"";
      detail.className="reference-condition-note";
      optional.open=!!data.explanation;
      button(item,"移除此情况",()=>{
        const target=item.nextElementSibling?.querySelector("input")??addCondition;
        item.remove();
        target.focus();
        resetMessage();
      });
      if (!editor.hidden && editing) resetMessage();
      return key;
    }
    function renderPermissions(action) {
      permission.replaceChildren();
      add(permission,"option","不登记联系许可").value="";
      for (const [channel,label] of [["顾问电话","允许顾问打电话"],["门店微信","允许门店顾问加微信（按客户同意的用途）"]]) {
        const owner=structure.permissionOwners.get(channel);
        const taken=owner && owner!==action?.name;
        const option=add(permission,"option",label+(taken?"（已用于 "+owner+"）":""));
        option.value=channel;
        option.disabled=!!taken;
      }
      if (action?.permissions.length>1) add(permission,"option","保留原有电话、微信两条许可").value="both";
      permission.value=action?.permissions.length>1?"both":action?.permissions[0]??"";
    }
    function resetMessage() {
      if (!editing) return;
      editing.confirmedName=undefined;
      editing.resolutions=undefined;
      message.replaceChildren();
      submit.textContent="应用到当前草稿";
    }
    fields.addEventListener("input",resetMessage);
    function start(action,card,trigger) {
      if (editing && !editor.hidden) {
        editor.querySelector("input").focus();
        return;
      }
      editing={from:action?.name,text:input.value,trigger};
      resetMessage();
      editor.hidden=false;
      feedback.textContent="";
      name.value=action?.name??"";
      question.value=action?.question??"";
      rows.replaceChildren();
      for (const rule of action?.conditions??[]) {
        const explanation=action.explanations.find(note=>note.name===rule.name)?.text;
        condition({...rule,explanation});
      }
      renderPermissions(action);
      editorTitle.textContent=action?"正在编辑「"+action.name+"」":"新增一项征询";
      (card??create.parentElement).insertBefore(editor,card?null:feedback);
      toggle.open=true;
      (action?question:name).focus();
    }
    function close() {
      const trigger=editing?.trigger;
      editing=undefined;
      editor.hidden=true;
      body.insertBefore(editor,feedback);
      (trigger?.isConnected?trigger:create).focus();
    }
    function resolveReferences(action,lines) {
      add(message,"p","发现以下决策文字还用了旧称呼。你可以在这里改，也可以按原意保留。");
      editing.resolutions=lines.map(({line,text})=>{
        const control=field(message,"第 "+line+" 行的决策文字","input");
        control.value=text;
        return {line,text,control};
      });
      editing.confirmedName=action;
      submit.textContent="确认这些文字并应用";
      editing.resolutions[0]?.control.focus();
    }
    function jump(parent,line) {
      button(parent,"定位第 "+line.number+" 行",()=>locate(line.start,line.end));
    }
    function block(group,action,kind,title) {
      const cell=add(group,"div",null,"reference-cell");
      add(cell,"strong",title);
      if (!action[kind].length) {
        add(cell,"p",kind==="offer"?"还没有配对的问法":"未设置适用情况", "reference-muted");
        return;
      }
      for (const {line,body} of action[kind]) {
        const first=body[0]?.text.trim()??"";
        if (kind==="criteria" && (body.length>1 || first.length>76)) {
          add(cell,"p",first.length>76?first.slice(0,76)+"…":first);
          const more=add(cell,"details",null,"reference-full");
          add(more,"summary",body.length>1?"查看全部 "+body.length+" 条适用情况":"查看完整适用情况");
          for (const item of body) add(more,"p",item.text.trim());
        } else for (const item of body) add(cell,"p",item.text.trim());
        jump(cell,line);
      }
    }
    function refresh() {
      state=read(input.value);
      structure=config.inspect(input.value);
      refreshDecision();
      count.textContent=state.offers+" 项征询"+(state.issues.length?" · "+state.issues.length+" 处需核对":"");
      count.classList.toggle("reference-warning",!!state.issues.length);
      issues.replaceChildren();
      issues.hidden=!state.issues.length;
      for (const issue of state.issues) {
        const item=add(issues,"li");
        add(item,"span",issue.message);
        jump(item,issue.line);
        if (issue.first) jump(item,issue.first);
      }
      cards.replaceChildren();
      for (const action of state.actions.values()) {
        const card=add(cards,"article",null,"reference-action");
        const actionData=structure.actions.get(action.name);
        const head=add(card,"div",null,"reference-action-head");
        add(head,"h3",action.name);
        if (actionData?.editable) {
          const actionLabel=action.offer.length?"编辑征询":"补写同名征询";
          const edit=button(head,actionLabel,()=>start(actionData,card,edit));
        } else add(head,"span","请先核对标题或重复配置","reference-count");
        const columns=add(card,"div",null,"reference-pair");
        block(columns,action,"offer","怎么问（征询）");
        block(columns,action,"criteria","什么时候问（行动依据）");
        const consent=add(card,"div",null,"reference-consent");
        add(consent,"strong","客户同意后允许");
        const labels=actionData?.permissions.map(channel=>channel==="顾问电话"?"顾问打电话":"门店顾问加微信");
        add(consent,"span",labels?.join("、")||"未登记联系许可");
        if (editing?.from===action.name) card.append(editor);
      }
      if (editing && !editor.isConnected) body.insertBefore(editor,feedback);
    }

    editor.onsubmit=event=>{
      event.preventDefault();
      if (editing.text!==input.value) {
        message.textContent="原文在编辑期间发生了变化。请取消后重新打开卡片，以免覆盖新内容。";
        return;
      }
      const action=name.value.trim();
      const conditions=[],explanations=[];
      for (const item of rows.children) {
        const category=item.querySelector(".reference-condition-name").value.trim();
        const text=item.querySelector(".reference-condition-text").value.trim().replace(/\s*\n\s*/gu," ");
        const note=item.querySelector(".reference-condition-note").value.trim();
        if (category || text || note) conditions.push({name:category,text});
        if (note) explanations.push({name:category,text:note});
      }
      const scopes=permission.value==="both"?structure.actions.get(editing.from).permissions:permission.value;
      const resolutions=Object.fromEntries((editing.resolutions??[]).filter(({text,control})=>text!==control.value)
        .map(({line,control})=>[line,control.value]));
      try {
        const result=config.update(input.value,{from:editing.from,name:action,question:question.value.trim(),
          conditions,explanations,permission:scopes,resolutions},limit);
        if (result.unresolved?.length && editing.confirmedName!==action) {
          message.replaceChildren();
          resolveReferences(action,result.unresolved);
          return;
        }
        const renamed=editing.from && editing.from!==action;
        close();
        input.value=result.text;
        input.dispatchEvent(new Event("input",{bubbles:true}));
        feedback.textContent="「"+action+"」已写入当前草稿。"+(renamed?"已同步这项行动的结构化关联和可识别的决策引用。":"");
        const updated=[...cards.children].find(card=>card.querySelector("h3")?.textContent===action);
        updated?.querySelector("button")?.focus();
      } catch (err) {
        const failure=message.querySelector(".reference-failure")??add(message,"p",null,"reference-failure");
        failure.textContent=err.message;
      }
    };
    input.addEventListener("input",refresh);
    refresh();
    toggle.open=!!state.issues.length || !state.offers;
    return {refresh,reveal(){toggle.open=true;}};
  }

  window.tingxuReferenceGuide={mount};
})();
