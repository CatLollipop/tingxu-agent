"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {promptFor}=require("../src/shared/prompt");
const root=path.resolve(__dirname,"..");

// 新增提示词时，编辑器、查阅入口和运行中的 JS 应指向同一份文件。
test("每份提示词有同目录同名的唯一读取模块、索引链接和中文别名",()=>{
  const index=fs.readFileSync(path.join(root,"PROMPTS.md"),"utf8");
  const aliases=JSON.parse(fs.readFileSync(path.join(root,".vscode/folder-alias.json"),"utf8"));
  const paths=["src","tools"].flatMap(dir=>fs.readdirSync(path.join(root,dir),{recursive:true})
    .map(file=>dir+"/"+file.split(path.sep).join("/")));
  const bound=[],files=[];
  for (const file of paths) {
    if (file.endsWith(".yaml")) files.push(file);
    if (!file.endsWith(".js")) continue;
    const js=fs.readFileSync(path.join(root,file),"utf8");
    if (!js.includes(".promptFor(")) continue;
    const yaml=file.slice(0,-3)+".yaml";
    assert.equal(js.match(/\.promptFor\(__filename\)/g)?.length,1,file);
    const read=promptFor(path.join(root,file));
    for (const [,key] of js.matchAll(/\bprompt\("([^"]+)"\)/g)) read(key);
    for (const p of [file,yaml]) {
      assert.ok(index.includes("]("+p+")"),"索引缺少 "+p);
      assert.match(aliases[p]?.description??"",/\p{Script=Han}/u,p);
      assert.ok(aliases[p].tooltip.includes(path.basename(p===file?yaml:file)),p);
    }
    bound.push(yaml);
  }
  assert.ok(files.length>0);
  assert.deepEqual(bound.sort(),files.sort());
});
