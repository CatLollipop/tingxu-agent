"use strict";

// 仅在外部依赖与返回值校验边界标记故障。调度、状态机和回放匹配异常应原样抛出。
class ServiceFailure extends Error {
  constructor(stage, cause) {
    super("服务未完成：" + stage, {cause});
    this.stage = stage;
  }
}

function serviceCalls({timeoutMs, recover, trace}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)
    throw RangeError("请求超时必须为有效毫秒数");
  const pending = new Set();
  let closed = false;
  async function call(stage, work) {
    if (closed) throw new ServiceFailure(stage, Error("通话已结束"));
    const controller = new AbortController();
    const {signal} = controller;
    pending.add(controller);
    let timer;
    try {
      const deadline = new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {once:true});
        timer = setTimeout(() => controller.abort(Error("请求超时")), timeoutMs);
      });
      return await Promise.race([work(signal), deadline]);
    } catch (cause) {
      if (!recover || cause?.code === "ERR_ASSERTION") throw cause;
      trace("serviceFailure", {stage, aborted:signal.aborted});
      throw new ServiceFailure(stage, cause);
    } finally {
      clearTimeout(timer);
      pending.delete(controller);
    }
  }
  function close() {
    closed = true;
    for (const controller of pending) controller.abort(Error("通话已结束"));
  }
  return {call, close};
}

// 兜底措辞只能复述已确认的业务动作，地址必须来自本通目录选中的记录。
function localPhrase(mode, store) {
  switch (mode) {
    case "askCity": return "您想查哪个城市的门店？";
    case "askDistrict": return "您在哪个区方便？不限区域也可以。";
    case "clarify": return "您想查的是哪个城市、哪个区呢？";
    case "missing": return "我这边暂时没查到符合条件的门店。";
    case "share": return "您可以去" + store.name + "，地址是" + store.address + "。";
    default: throw Error("缺少对应的业务动作");
  }
}

function failureNotice(stage, parsed) {
  if (stage === "lookup") return "门店资料暂时查不到，我还不能确认地址。";
  if (parsed.topics.includes("stock") && parsed.topics.includes("delivery"))
    return "现车和提车时间这两件事，我暂时都没法确认。";
  if (parsed.topics.includes("delivery")) return "提车时间我暂时还不能确认。";
  if (parsed.topics.includes("stock")) return "您问的车辆供应情况，我暂时还不能确认。";
  if (parsed.topics.includes("price")) return "您问的价格我暂时还不能确认。";
  if (parsed.topics.includes("store")) return "门店位置我暂时还不能确认。";
  return "您刚才说的我听到了，我这边暂时没能处理好。";
}
module.exports = {ServiceFailure, serviceCalls, localPhrase, failureNotice};
