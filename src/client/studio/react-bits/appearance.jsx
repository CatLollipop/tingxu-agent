import {createRoot} from "react-dom/client";
import Aurora from "./Aurora.jsx";
import DotGrid from "./DotGrid.jsx";
import GlareHover from "./GlareHover.jsx";
import GradientText from "./GradientText.jsx";
import SplitText from "./SplitText.jsx";
import {transcriptAnimation} from "./transcript.jsx";

const motion=matchMedia("(prefers-reduced-motion: reduce)");
const wide=matchMedia("(min-width: 900px)");
const tablet=matchMedia("(min-width: 680px)");
window.tingxuTextType=transcriptAnimation(motion);

for (const element of document.querySelectorAll("[data-react-bits-word]")) {
  const root=createRoot(element);
  const render=()=>root.render(motion.matches?element.dataset.reactBitsWord:
    <GradientText colors={["#e8fdff","#79e9f6","#adb9ff"]} animationSpeed={13}>
      {element.dataset.reactBitsWord}
    </GradientText>);
  render();
  motion.addEventListener("change",render);
}

for (const element of document.querySelectorAll("[data-react-bits-heading]")) {
  const root=createRoot(element);
  const text=element.dataset.reactBitsHeading;
  const render=()=>root.render(motion.matches?text:
    <SplitText text={text} tag="span" effect="fade" trigger="load" delay={42} duration={0.38}
      textAlign="left" staggerFrom="start"/>);
  render();
  motion.addEventListener("change",render);
}

for (const element of document.querySelectorAll("[data-react-bits-signal]")) {
  const root=createRoot(element);
  const render=()=>root.render(motion.matches || !tablet.matches?null:
    <>
      {wide.matches?
        <Aurora colorStops={["#3021a0","#3359aa","#237480","#60eff4"]} speed={0.58} amplitude={1.18}
          height={0.51} scale={1.28} blend={0.64} glow={0.85} brightness={0.82} layers={2} dpr={1}/>:
        <DotGrid dotSize={2} gap={17} baseColor="#527292" activeColor="#a9f6ff" proximity={98}
          shockRadius={115} dpr={1} opacity={0.54} intro={false}/>}
      {wide.matches && <GlareHover className="sound-glare" width="100%" height="100%" borderRadius="inherit"
        glareColor="#a3ecff" glareOpacity={0.15} glareSize={22} transitionDuration={560} rimGlint={false}/>}
    </>);
  render();
  motion.addEventListener("change",render);
  wide.addEventListener("change",render);
  tablet.addEventListener("change",render);
}
