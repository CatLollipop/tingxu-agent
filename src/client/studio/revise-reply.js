"use strict";

(()=>{
  const el=id=>document.getElementById(id);
  const panel=el("reviseReply"),form=el("reviseReplyForm"),reply=el("revisedReply"),rule=el("revisedRule"),scene=el("revisedScene");
  const derive=el("deriveReplyRule"),apply=el("applyReplyRevision"),targets=el("reviseDestinations");
  const status=el("reviseReplyStatus");
  const thinking=el("reviseThinking"),thinkingTitle=el("reviseThinkingTitle"),cancelDerivation=el("cancelReplyDerivation");
  const thinkingText="深度思考中";
  let turn,sourceDialog,request,applying=false,applied=false;

  function report(value,error=false) {
    status.textContent=value;
    status.dataset.error=String(error);
  }

  function controls() {
    const busy=Boolean(request)||applying;
    const hasExample=Boolean(turn && reply.value.trim());
    reply.readOnly=rule.readOnly=scene.readOnly=busy||applied;
    rule.setAttribute("aria-busy",String(Boolean(request)));
    derive.disabled=busy||applied||!hasExample||Boolean(rule.value.trim());
    apply.disabled=busy||applied||!hasExample||!scene.value.trim()||!rule.value.trim();
    el("closeReviseReply").disabled=applying;
    apply.hidden=applied;
    targets.hidden=!applied;
  }

  function showThinking(visible) {
    thinking.hidden=!visible;
    const animation=window.tingxuTextType;
    if (visible) animation?.show(thinkingTitle,thinkingText);
    else animation?.finish(thinkingTitle,thinkingText);
  }

  function stopDerivation() {
    const pending=request;
    request=undefined;
    pending?.abort();
    showThinking(false);
    controls();
  }

  function failureMessage(code) {
    if (code===504) return "深度思考超时，示范已保留。可以重试或手动填写。";
    if (code===502 || code===503) return "暂时没收到模型的可用结果，示范已保留。可以重试或手动填写。";
    return "本次提炼未完成，示范已保留。可以重试或手动填写。";
  }

  function showContext(name,text) {
    const value=el("revise"+name);
    el("revise"+name+"Label").hidden=value.hidden=!text;
    value.textContent=text||"";
  }

  function open(context,source) {
    if (panel.open || !context?.roleId || typeof context.original!=="string" || !context.original.trim()) return;
    turn=context;
    sourceDialog=source;
    applied=false;
    rule.value="";
    reply.value=scene.value="";
    showContext("Previous",context.previousAssistant);
    showContext("Customer",context.customer);
    el("reviseOriginal").textContent=context.original;
    report("写入后可在原输入框核对，再保存草稿。");
    controls();
    panel.showModal();
    reply.focus();
  }

  derive.onclick=async()=>{
    if (derive.disabled) return;
    const pending=new AbortController();
    request=pending;
    report("深度思考中，正在提炼适用场景和应答规则。");
    showThinking(true);
    controls();
    cancelDerivation.focus();
    try {
      const {customer,previousAssistant,original}=turn;
      const response=await fetch("/reply-revision",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({customer,previousAssistant,original,reply:reply.value.trim()}),signal:pending.signal});
      let result;
      try {result=await response.json();}
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      if (request!==pending) return;
      if (!response.ok) throw new Error(typeof result?.error==="string" && result.error.trim() || failureMessage(response.status));
      if (typeof result?.rule!=="string" || !result.rule.trim() || result.rule.length>rule.maxLength ||
          typeof result.scene!=="string" || !result.scene.trim() || result.scene.length>scene.maxLength)
        throw new Error("本次没有提炼出可用规则，请手工填写。");
      rule.value=result.rule;
      if (!scene.value.trim()) scene.value=result.scene;
      report("已提炼规则和场景，可以先修改再写入草稿。");
    } catch (error) {
      if (request===pending) report(error instanceof TypeError?"无法连接本机服务，示范已保留。可以重试或手动填写。":error.message,true);
    } finally {
      if (request===pending) {
        request=undefined;
        showThinking(false);
        controls();
        if (derive.disabled) rule.focus();
        else derive.focus();
      }
    }
  };

  form.onsubmit=async event=>{
    event.preventDefault();
    controls();
    if (apply.disabled) return;
    applying=true;
    controls();
    try {
      const payload={roleId:turn.roleId,scene:scene.value.trim(),rule:rule.value.trim(),reply:reply.value.trim()};
      const result=await window.tingxuStudio?.applyReplyRevision(payload);
      if (result?.cancelled) return;
      if (!result?.ok) throw new Error("没能写入当前岗位，请检查是否切换了岗位。");
      applied=true;
      if (sourceDialog?.open) sourceDialog.close();
      report("规则和示范已写入输入框。核对后点页面上的「保存草稿」。");
    } catch (error) {report(error.message,true);}
    finally {
      applying=false;
      controls();
      if (applied) targets.querySelector("button").focus();
    }
  };

  cancelDerivation.onclick=()=>{
    if (!request) return;
    stopDerivation();
    report("已取消提炼，示范已保留。");
    derive.focus();
  };
  for (const field of [reply,rule,scene]) field.addEventListener("input",controls);
  targets.onclick=event=>{
    const page=event.target.closest("button")?.dataset.revisePage;
    if (!page) return;
    panel.close();
    document.querySelector(`[data-page="${page}"]`)?.click();
    document.getElementById(page==="catalog"?"doc-policy":"doc-references")?.focus();
  };
  el("closeReviseReply").onclick=()=>panel.close();
  panel.addEventListener("cancel",event=>{if (applying) event.preventDefault();});
  panel.addEventListener("close",()=>{
    stopDerivation();
    turn=undefined;
    sourceDialog=undefined;
  });
  window.replyRevision={open};
})();
