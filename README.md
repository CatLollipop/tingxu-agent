# 听序 Tingxu

**[观看听序推广视频](media/tingxu-poc-demo.mp4)** · 约 74 秒，使用虚构资料和合成语音。

听序是一个可以在本机对练的**语音智能体原型**。你可以在购车咨询和家电售后回访里扮演客户，试试说到一半停下来、临时插问，或只拒绝电话联系但还想收资料。看听序什么时候接话、还有什么问题没答，以及客户究竟同意了什么。

仓库里的车型、门店、价格和通话样例均为虚构。两个体验入口都在浏览器里运行，电话和微信均为模拟操作。

[看看能体验什么](#可以体验什么) · [在本机跑起来](#本机快速开始)

## 可以体验什么

| 场景 | 可以观察什么 |
| --- | --- |
| 中途改口 | 客户把想看的门店从武汉改到杭州，听序跟进新的地点，旧答复不会标成已完成。 |
| 插问后补答 | 客户问门店时插问价格，听序先答价格，再回到门店问题。 |
| 等客户说完 | 客户只说了半句，或明确说「稍等」，听序分别处理短暂停顿和等待请求。 |
| 环境声误停 | 疑似有人插话时暂缓播放，确认是噪声后恢复原来的答复。 |
| 查不到现车 | 手头没有库存信息时，说明有哪些情况仍需核实。 |
| 拒绝回电 | 客户拒绝电话联系后仍问营业时间，听序答完当前问题就收口。 |
| 预测落空 | 临时识别为「星野」，正式识别为「云舟」，只播出按终稿确认的答复。 |

## 本机快速开始

### 离线演练 · 无需安装或模型账号

1. [下载 ZIP](https://github.com/CatLollipop/tingxu-agent/archive/refs/heads/main.zip)，完整解压，保留 `index.html` 和同级的 `src/` 文件夹。
2. 在本机双击 `index.html`。在 GitHub 上点击这个文件会打开源码预览。
3. 默认停在「中途改口」。点「下一步」看客户改选杭州后，右侧「工作记忆」里的待回答事项如何更新。也可以切换场景、点「自动演练」，或自己扮演客户输入一句话。

离线页面用文字和模拟事件展示通话过程。页面时间来自预置事件，真实电话的响应速度需要另行测量。

### 实时语音对练 · 使用自己的模型账号

1. 安装 Node.js 20 或以上。在仓库根目录运行 `npm ci`。如果还没下载，可以运行以下命令。

   ```sh
   git clone https://github.com/CatLollipop/tingxu-agent.git
   cd tingxu-agent
   npm ci
   ```

2. 按[本机模型连接说明](docs/voice-lab.md#连接配置)配置阿里云语音识别、DeepSeek 或 Qwen，以及 MiniMax 语音合成和音色。配置含密钥，请保存在仓库外。
3. 运行 `npm run studio`，打开[本机运营工作台](http://127.0.0.1:18764/#settings)。选择「购车意向回访 · 示例」或「售后回访 · 维修跟进」，点击「开始通话」。听序先开场，你可以用麦克风或打字接话。在终端按 `Ctrl+C` 停止本机服务。

在购车岗位试试「不用打电话，刚说的内饰图我想看」，观察听序是否记住电话拒绝，以及微信征询是否只限这张图。要体验车型价格或配置，先按[岗位配置示例](docs/voice-lab.md#配置一个岗位)填入虚构资料。想看看某句话是怎么生成的，可以打开该轮详情查看实际模型请求。

语音对练会把音频、转写、对话上下文和待合成文本发给相应的模型服务商，可能产生费用。请继续用虚构信息对练。

## 开发与排查入口

先看[提示词与代码对照](PROMPTS.md)。调整岗位目标时，打开工作台的岗位稿件。调整默认值或系统行为时，按模块查看同名 JS 和 YAML。

| 从哪里查 | 所在目录 |
|---|---|
| 通话动作、诉求、许可、预测、事实核对 | [src/agent](src/agent/) |
| 岗位、对练参数、对话培养 | [src/studio](src/studio/) 和 [默认岗位](src/studio/roles/) |
| 客户端、麦克风、通话记录和工作台页面 | [src/client](src/client/) |
| 接通、录音、话轮交接与播放回执 | [src/session](src/session/) |
| 弱声、缓存和合成播放 | [src/media](src/media/) |
| 服务配置、模型调用、流式解析和观测 | [src/services](src/services/) |
| 提示词读取与校验 | [src/shared](src/shared/) |
| 旧版语音对照和静态演练 | [src/legacy](src/legacy/) 和 [src/replay](src/replay/) |
| 命令行及服务入口 | [tools](tools/) 和 [本机服务](tools/voice-lab/server.js) |

在 VS Code 里单独打开听序目录，使用 [Folder Alias](https://github.com/Muromi-Rikka/folder-alias) 读取[中文别名](.vscode/folder-alias.json)。文件名保持英文，鼠标悬停可看配对文件。若刚载入的配置没有显示，在命令面板执行 `Refresh Aliases`。在外层项目打开时，扩展读取外层的工作区配置。没有安装扩展也可直接使用对照表。

录音、转写、实际模型请求、企业提示词、连接凭据和用量记录均应保存在仓库外。

## 命令行回放与测试

完成 `npm ci` 后，在仓库根目录运行。

```sh
npm test
npm run adversarial
npm run benchmark
npm run mission
npm run replay
npm run replay -- insert
node tools/replay.js discard --cold
node tools/replay.js change --json
```

浏览器点击「导出记录」后，可从事件重建一次完整交互。把下方文件路径换成实际下载路径。

```sh
node tools/replay.js --file ~/Downloads/tingxu-change.json --json
```

`--cold` 禁用临时识别的资料预备。比较两次回放时先看正式回复、待回答、完播和未知项是否一致，再看预备命中或丢弃。模拟事件的时间已固定，不能用这个开关推断能节省多少毫秒。

## 设计与验收

- [邀约任务与本机对练](docs/mission.md) · 业务指定到店或试驾目标，按授权选动作。运行 `npm run mission` 离线复现八通虚构对练，语音入口使用同一岗位内核。
- [下一代员工型智能体的设计与实验边界](docs/design.md)
- [本机验证范围与复现命令](docs/validation.md)
- [用真实识别流和可更换的目录回放找店任务](docs/store-guide.md)
- [单次话轮理解实验及启停方式](docs/store-guide.md#单次话轮理解) · [本地模型输出校验与会话测试](test/turn-reader.test.js)
- [后续真实通话盲测协议](docs/evaluation.md)
- [运行内核](src/replay/agent.js) · [中文输入解析](src/replay/interpret.js) · [合成场景](src/replay/scenarios.js) · [边界测试](test/guard.test.js)

导出的 JSON 包含逐字输入和生成内容。分享回放文件前，请检查里面是否还有个人信息或企业资料。
