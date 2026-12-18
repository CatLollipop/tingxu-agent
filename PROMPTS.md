# 听序提示词与代码对照

在工作台展开「模型记录」，先核对正式转写、实际播报、岗位稿和这一次请求的内容，再从下表打开同一行的两份文件。改表达和判断要求看 YAML，改状态、校验或执行时机看 JS。目录与主文件名相同，浏览器、音频和会话模块不需要空白提示词。

## 从一通电话开始

[本机入口](tools/voice-lab/server.js) → [通话调度](src/session/studio-session.js) → [语音终稿](src/session/voice-input.js) → [对话决策](src/agent/decision.js) → [模型服务](src/services/providers.js) → [播放与回执](src/client/client.js)

- 说到一半 AI 抢答，先查 [发声检测](src/client/vad.js) 和 [附和与打断](src/session/turn.js)，再查决策中的等待与半句判断。
- 应声后出现冷场，核对 [交接提示](src/agent/decision.yaml) 中的 `handoff` 和模型返回的 `action`。长等待 `wait` 必须能在本句找到 `waitQuote` 原文。是否热情、怎样追问由岗位的 `style` 和 `references` 引导。
- 答过的事又说、取消了还追问，先查“客户诉求与进度”。看到重复征询或客户同意后还问，要同时查“表态与授权”和实际播放回执。
- 资料有数字却出现兜底，先核对这通电话使用的资料版本，再看“资料与数字核验”和决策模块的重拟理由。
- 工作台把按岗位配置的目标交给通用决策。对照版与离线回放的指令只在相应入口使用。

## 实时对话决策

| 模块 | 执行代码 | 提示词 | 核对内容 |
|---|---|---|---|
| 复听与收口 | [hearing.js](src/agent/hearing.js) | [hearing.yaml](src/agent/hearing.yaml) | 判断是否保留原答、收口或只问分歧。复听本身不提供授权或新邀约 |
| 本轮决策与回复 | [decision.js](src/agent/decision.js) | [decision.yaml](src/agent/decision.yaml) | 核对识别修订、收口边界、问后陈述与征询依据，正式终稿后提交 |
| 口语与声音表达 | [expression.js](src/agent/expression.js) | [expression.yaml](src/agent/expression.yaml) | 工作台快答在同一请求选择交流状态、语气和句中停顿，性格沿用运营稿 |
| 客户诉求与进度 | [thread.js](src/agent/thread.js) | [thread.yaml](src/agent/thread.yaml) | 分项记录待答来源、撤销与已答，把关联需求合成一次征询 |
| 表态与授权 | [intent.js](src/agent/intent.js) | [intent.yaml](src/agent/intent.yaml) | 区分附和、纠正、限制和许可，用实际播完的问句核对短答 |
| 资料与数字核验 | [evidence.js](src/agent/evidence.js) | [evidence.yaml](src/agent/evidence.yaml) | 区分数字、客户提及的代号与可独立保留的末问 |
| 业务动作与分项记忆 | [mandate.js](src/agent/mandate.js) | [mandate.yaml](src/agent/mandate.yaml) | ledger 模式独立核对需求、限制、授权范围和已问事项 |
| 征询末问 | [wording.js](src/agent/wording.js) | [wording.yaml](src/agent/wording.yaml) | 按岗位参考话术中的操作名组装，业务内容由运营稿管理 |
| 条件修订、暂缓与自主决策 | [work-memory.js](src/agent/work-memory.js) | [work-memory.yaml](src/agent/work-memory.yaml) | ledger 模式保留原有工作记忆 |
| 独立待办、补全与纠正 | [work-memory-next.js](src/agent/work-memory-next.js) | [work-memory-next.yaml](src/agent/work-memory-next.yaml) | 仅用于 memory 隔离实验 |
| 任务进展与机会判断 | [mission.js](src/agent/mission.js) | [mission.yaml](src/agent/mission.yaml) | 按原话核对需求变化，在关键变化时提供可撤销的条件建议 |
| 下一问预判 | [question.js](src/agent/question.js) | [question.yaml](src/agent/question.yaml) | 准备候选追问，检查通话进度与复用条件 |

## 运营工作台

| 模块 | 执行代码 | 提示词 | 核对内容 |
|---|---|---|---|
| 通话设置与身份 | [settings.js](src/studio/settings.js) | [settings.yaml](src/studio/settings.yaml) | 装配岗位和资料，配置静默提醒、身份、等待与结束语 |
| 对话培养 | [coach.js](src/studio/coach.js) | [coach.yaml](src/studio/coach.yaml) | 把运营指导整理成一项待确认的岗位修改建议 |
| 逐轮评分 | [judge.js](src/studio/judge.js) | [judge.yaml](src/studio/judge.yaml) | 先独立判定本轮可接受的业务动作，再按实际播出或静听核对。验收标准仅进入评审 |
| 纠正这一轮 | [turn-correction.js](src/studio/turn-correction.js) | [turn-correction.yaml](src/studio/turn-correction.yaml) | 根据本轮证据定位偏离，提出一项岗位规则修改及一个相近反例 |
| 修订话术 | [reply-revision.js](src/studio/reply-revision.js) | [reply-revision.yaml](src/studio/reply-revision.yaml) | 结合历史实播和运营的下次接法示范，提炼场景与应答要求 |
| 排查回复原因 | [reply-explanation.js](src/studio/reply-explanation.js) | [reply-explanation.yaml](src/studio/reply-explanation.yaml) | 人工触发后对照本轮实发提示词、候选与最终回复，只保留可逐字核对的线索 |

## 默认岗位

| 模块 | 执行代码 | 提示词 | 核对内容 |
|---|---|---|---|
| 购车意向回访 · 示例 | [outbound.js](src/studio/roles/outbound.js) | [outbound.yaml](src/studio/roles/outbound.yaml) | 默认开场、联系目标、边界和参考话术 |
| 家电售后回访 | [callback.js](src/studio/roles/callback.js) | [callback.yaml](src/studio/roles/callback.yaml) | 默认开场、售后回访目标与跟进方式 |
| 自定义岗位 | [custom.js](src/studio/roles/custom.js) | [custom.yaml](src/studio/roles/custom.yaml) | 新业务的初始设定与演练示例 |

每个岗位的 JS 注册岗位标题、资料来源和对练样例。YAML 的 `name`、`opening`、`goal`、`style`、`boundary`、`examples` 对应角色名称、开场、目标、风格、边界和示范。开场中的 `{{角色名称}}` 在接通时替换为本通称呼。`knowledge`、`policy`、`references` 对应资料、应答要求和参考话术。显式加载本机资料时，可用该资料作为岗位知识。浏览器保存的稿件和当前编辑优先，接通时固定本通版本。不要把客户资料或服务密钥写进提示词。

## 模型接入与旧版兼容

| 模块 | 执行代码 | 提示词 | 核对内容 |
|---|---|---|---|
| 语音与模型服务 | [providers.js](src/services/providers.js) | [providers.yaml](src/services/providers.yaml) | 连接识别、快答和合成，配套指令用于旧版合并理解 |
| 旧版话术快照 | [profile.js](src/services/profile.js) | [profile.yaml](src/services/profile.yaml) | 加载旧版租户快照与兼容说明 |

## 旧版对练

| 模块 | 执行代码 | 提示词 | 核对内容 |
|---|---|---|---|
| 旧版外呼任务 | [outbound.js](src/legacy/outbound.js) | [outbound.yaml](src/legacy/outbound.yaml) | 旧版到店、试驾与只答咨询的不同话术 |
| 旧版顾问回答 | [advisor.js](src/legacy/advisor.js) | [advisor.yaml](src/legacy/advisor.yaml) | 整理顾虑与可说的资料，校验回答是否偏题 |
| 购车意向与联系 | [lead.js](src/legacy/lead/lead.js) | [lead.yaml](src/legacy/lead/lead.yaml) | 判断是否征询联系及结束，约束跟进渠道 |
| 产品事实核查 | [facts.js](src/legacy/lead/facts.js) | [facts.yaml](src/legacy/lead/facts.yaml) | 检查报价、配置、权益与来源是否相符 |

## 离线演练

| 模块 | 执行代码 | 提示词 | 核对内容 |
|---|---|---|---|
| 整通对话理解 | [conversation.js](src/replay/conversation.js) | [conversation.yaml](src/replay/conversation.yaml) | 复查上下文、客户纠正和未完成的事项 |
| 单次话轮理解 | [turn-reader.js](src/replay/turn-reader.js) | [turn-reader.yaml](src/replay/turn-reader.yaml) | 在一次请求中核对主题、事项和邀约 |
| 上文指代与范围 | [references.js](src/replay/references.js) | [references.yaml](src/replay/references.yaml) | 核对具体对象、否定范围及原始依据 |
| 诉求归属 | [responsibilities.js](src/replay/responsibilities.js) | [responsibilities.yaml](src/replay/responsibilities.yaml) | 判断客户修订了需求还是指出了回答错误 |
| 任务阶段与邀约 | [mission.js](src/replay/mission.js) | [mission.yaml](src/replay/mission.yaml) | 根据任务目标选择下一步，跟踪邀请是否播出 |
| 业务资料选择 | [materials.js](src/replay/materials.js) | [materials.yaml](src/replay/materials.yaml) | 判断资料类别并选择可答的材料 |
| 门店咨询 | [store-guide.js](src/replay/store-guide.js) | [store-guide.yaml](src/replay/store-guide.yaml) | 理解查询条件并组织门店答复 |

## 复核工具

| 模块 | 执行代码 | 提示词 | 核对内容 |
|---|---|---|---|
| 主题分类基准 | [benchmark.js](tools/benchmark.js) | [benchmark.yaml](tools/benchmark.yaml) | 生成离线分类输入并复核模型输出 |
| 历史电话复核 | [context-review.js](tools/context-review.js) | [context-review.yaml](tools/context-review.yaml) | 从历史回答中提取可复查的原话 |

## 维护方法

1. 在同一目录创建同名的 `xxx.js` 和 `xxx.yaml`。JS 引用[提示词读取器](src/shared/prompt.js)，用 `promptFor(__filename)` 绑定自身，使用方只传字段名。多个模块协作时，由各自的 JS 导出约定内容。新岗位还要加入[岗位列表](src/studio/settings.js)。
2. YAML 使用单层文本键值。多行文本用 `|-`，保留既有占位符。重复键、缺少字段、无效类型及未声明可空的空值都会报错。当前进程按文件绝对路径缓存，改完要重启对应本机服务并新开对练。检查默认值时可用独立浏览器会话，不用清空运营草稿。
3. 在本表和 [Folder Alias 目录配置](.vscode/folder-alias.json) 补充对应的两条路径。执行 `node --test test/module-layout.test.js test/voice-prompt-files.test.js test/replay-prompts.test.js test/voice-studio-*.test.js`，再检查工作台实际发出的请求。首次安装先在听序根目录执行 `npm ci`。

恢复某条提示词时，恢复对应 YAML 并重启。浏览器运营稿单独恢复。涉及输出协议时同步核对同名 JS 的解析和校验。
