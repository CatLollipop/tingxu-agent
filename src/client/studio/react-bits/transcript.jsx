import {createRoot} from "react-dom/client";
import TextType from "./TextType.jsx";
import "./transcript.css";

export function transcriptAnimation(motion) {
  const active=new Map();
  const segmenter=typeof Intl.Segmenter==="function"?new Intl.Segmenter(undefined,{granularity:"grapheme"}):null;
  const characters=text=>segmenter?Array.from(segmenter.segment(text),part=>part.segment):Array.from(text);

  function finish(element,text=active.get(element)?.text??element.textContent) {
    const entry=active.get(element);
    if (entry) {
      active.delete(element);
      clearTimeout(entry.timer);
      entry.observer.disconnect();
      entry.root.unmount();
    }
    element.classList.remove("typing-bubble");
    delete element.dataset.typingText;
    element.textContent=text;
  }

  // 官方组件的可视层末尾有一个零宽光标锚点，独立于读屏使用的全文。
  function visible(element) {
    return element.querySelector(".text-type__content")?.textContent.slice(0,-1)??"";
  }

  function prefixOf(element,text) {
    const shown=characters(visible(element)),complete=characters(text);
    let length=0;
    while (length<shown.length && shown[length]===complete[length]) length++;
    return shown.slice(0,length).join("");
  }

  function show(element,text,{live=false,prefix=""}={}) {
    if (!text || motion.matches || text===prefix) return finish(element,text);
    let entry=active.get(element);
    if (entry?.text===text) return;
    if (!entry) {
      const observer=new MutationObserver(()=>{
        if (live) element.scrollTop=element.scrollHeight;
        else if (visible(element)===entry.text && entry.timer===undefined)
          entry.timer=setTimeout(()=>finish(element),220);
      });
      entry={root:createRoot(element),observer,text};
      active.set(element,entry);
      observer.observe(element,{subtree:true,childList:true,characterData:true});
    }
    entry.text=text;
    if (!live) {
      element.classList.add("typing-bubble");
      element.dataset.typingText=text;
    }
    const remaining=text.slice(prefix.length);
    const interval=live?5:Math.min(19,Math.max(4,Math.floor(680/characters(remaining).length)));
    entry.root.render(<TextType as="span" text={remaining} prefix={prefix} typingSpeed={interval}
      loop={false} cursorStyle="bar" cursorBlinkDuration={0.45} cursorGlide={!live} typeEffect="fade"/>);
  }

  function clear(container) {
    for (const element of active.keys()) if (container.contains(element)) finish(element);
  }

  motion.addEventListener("change",()=>{
    if (motion.matches) for (const element of active.keys()) finish(element);
  });
  return {show,finish,prefixOf,clear};
}
