"use strict";
const {LabError}=require("../services/config");

function referenceMessage(section,reason,{name,firstLine},line) {
  const heading="「"+section+(name?"｜"+name:"")+"」";
  const location=line?"第 "+line+" 行"+heading:heading;
  const duplicate=firstLine?(line?"重复，首次写在第 "+firstLine+" 行。":"重复。"):"";
  return location+duplicate+reason;
}

// 只携带可以向运营展示的校验信息，行号对应去除首尾空白后的参考话术。
class ReferenceConfigError extends LabError {
  constructor(message,section,line,details) {
    // 试跑等入口也会显示具体名称。只有拿到原稿时才标编辑器行号。
    super(details?referenceMessage(section,message,details):message);
    this.field="references";
    this.section=section;
    this.line=line;
    this.reason=message;
    this.details=details;
  }

  forEditor(offset) {
    const line=this.line+offset;
    const result={message:this.message,field:this.field,section:this.section,line};
    if (!this.details) return result;
    const details={...this.details};
    if (details.firstLine) details.firstLine+=offset;
    return {...result,...details,message:referenceMessage(this.section,this.reason,details,line)};
  }
}

module.exports={ReferenceConfigError};
