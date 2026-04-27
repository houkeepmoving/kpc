# KPC 组件库 SFT 数据集构造流程

本文说明如何基于 KPC 组件库文档、API 表和 demo，构造用于大模型监督微调（SFT, Supervised Fine-Tuning）的训练数据集。

## 核心结论

不要直接把 Markdown 文档拿去微调，也不要只靠固定脚本模板生成最终数据集。推荐链路是：

```text
Markdown / API / demos
  -> 脚本抽取结构化事实
  -> 脚本生成 teacher prompts
  -> 强 LLM 扩写多样化 SFT 样本
  -> 脚本校验 API 合法性
  -> 人工抽检和去重
  -> 得到最终训练集
```

这里的 LLM 是 teacher model，例如 `gpt-5.5`。它负责把组件事实扩写成真实用户场景；脚本负责事实抽取、格式约束和 API 幻觉校验。

## 总体流程图

```mermaid
flowchart TD
    A[组件 Markdown 文档] --> B[prepare: 抽取 component_spec.json]
    C[组件 demo Markdown] --> B
    B --> D[validate: 校验结构化事实]
    D --> E[prompt: 生成 component_teacher_prompts.jsonl]
    E --> F{synthesize: 逐条调用 teacher LLM}
    F --> G[component_sft_generated.jsonl]
    G --> H[validate-dataset: 校验组件/API/枚举值]
    H --> I{是否有 error}
    I -- 有 --> J[修正 prompt / spec / 过滤坏样本]
    J --> F
    I -- 无 --> K[去重、抽样人工检查]
    K --> L[最终 SFT 训练集]
```

## 文件角色

| 文件 | 作用 | 是否训练集 |
| --- | --- | --- |
| `scripts/sft/output/component_spec.json` | 从 `components/*/index.md` 和 demos 中抽取出的组件事实库 | 否 |
| `scripts/sft/output/component_teacher_prompts.jsonl` | 给 teacher LLM 的任务队列，一行一个组件扩写任务 | 否 |
| `scripts/sft/output/component_sft_seed.jsonl` | 脚本模板生成的种子样本，用于调试和 baseline | 可选 |
| `scripts/sft/output/component_sft_generated.jsonl` | LLM 扩写后的 SFT 样本 | 是 |
| `scripts/sft/output/component_sft_validation_report.json` | 数据集合法性校验报告 | 否 |

`component_teacher_prompts.jsonl` 不应该整体一次性发给 LLM。正确方式是逐行读取，一行一次请求。

## 命令流程

### 1. 抽取组件事实

```bash
npm run sft:component
```

输出：

```text
scripts/sft/output/component_spec.json
```

该文件包含组件名、属性、事件、方法、静态方法、扩展点、枚举值和 demo 代码。

### 2. 校验组件事实

```bash
npm run sft:component:validate
```

如果这里失败，说明 Markdown 解析结果有结构性问题，应先修脚本或文档格式。

### 3. 生成 teacher prompts

```bash
npm run sft:component:prompt
```

输出：

```text
scripts/sft/output/component_teacher_prompts.jsonl
```

每一行都是一个给 teacher LLM 的任务，例如：基于 Button 的 API 和 demos，生成若干条多样化 SFT 样本。

可以控制 prompt 大小：

```bash
npm run sft:component:prompt -- --recordsPerPrompt 4 --maxDemosPerComponent 1 --maxCodeChars 800 --maxPromptChars 16000
```

参数含义：

| 参数 | 作用 |
| --- | --- |
| `recordsPerPrompt` | 每个组件让 LLM 生成多少条 SFT 样本 |
| `maxDemosPerComponent` | 每个组件最多带几个 demo 给 LLM |
| `maxCodeChars` | 单个 demo 代码最多保留多少字符 |
| `maxDescriptionChars` | 单个 demo 描述最多保留多少字符 |
| `maxPromptChars` | 单个组件 prompt 的目标最大字符数 |

### 4. 调用 LLM 扩写数据集

先设置 API Key：

```bash
export OPENAI_API_KEY=你的_key
```

小规模试跑：

```bash
npm run sft:component:synthesize -- --model gpt-5.5 --limit 3
```

全量生成：

```bash
npm run sft:component:synthesize -- --model gpt-5.5
```

输出：

```text
scripts/sft/output/component_sft_generated.jsonl
```

`synthesize` 会逐条读取 `component_teacher_prompts.jsonl`，每条 prompt 单独调用一次 LLM，然后合并 LLM 返回的 JSONL。

### 5. 校验 LLM 生成结果

```bash
npm run sft:component:validate-dataset -- --dataset scripts/sft/output/component_sft_generated.jsonl
```

校验内容包括：

- 是否导入了不存在的 KPC 组件
- 代码中是否使用了不存在的 KPC 组件标签
- 是否使用了不存在的 prop、事件或 slot
- 枚举属性是否使用了非法取值
- JSONL 格式是否可解析

如果有 error，不要直接拿去训练。应先回到 prompt、spec 或样本过滤环节修正。

## 数据集生成链路图

```mermaid
sequenceDiagram
    participant MD as Markdown/API/Demo
    participant Script as 本地脚本
    participant LLM as Teacher LLM gpt-5.5
    participant Check as 校验器
    participant Human as 人工抽检

    MD->>Script: prepare
    Script-->>Script: 生成 component_spec.json
    Script->>Script: validate spec
    Script->>Script: prompt
    Script-->>Script: 生成 component_teacher_prompts.jsonl

    loop 每个组件一条 prompt
        Script->>LLM: 发送单个组件 API + demo + 生成约束
        LLM-->>Script: 返回多条 SFT JSONL
    end

    Script-->>Script: 合并为 component_sft_generated.jsonl
    Script->>Check: validate-dataset
    Check-->>Script: 输出 validation report
    Script->>Human: 抽样检查高风险样本
    Human-->>Script: 保留、修正或删除样本
```

## 为什么不只用脚本生成

纯脚本生成的问题：

- 问法固定，模型容易学到模板
- 代码结构固定，缺少真实业务变化
- 很难覆盖错误修正、多组件组合、约束推理
- 很难生成自然的用户需求表达

脚本应该做确定性工作：

- 从文档抽取事实
- 生成 LLM 任务
- 校验 LLM 输出
- 做格式转换和报告

LLM 应该做非确定性扩写：

- 生成真实业务场景
- 改写多种用户问法
- 组合多个组件
- 构造错误用法和修正答案
- 输出更自然的解释和代码

## 推荐样本比例

| 类型 | 建议比例 | 示例 |
| --- | --- | --- |
| API 问答 | 20% | “Button 的 type 支持哪些值？” |
| 单组件需求转代码 | 30% | “写一个带 loading 的提交按钮” |
| 多组件业务场景 | 25% | “用 Dialog + Form + Select 做一个编辑弹窗” |
| 错误代码修正 | 15% | “这段 Select 代码为什么属性不生效？” |
| 组件选择/设计建议 | 10% | “这个场景应该用 Dropdown 还是 Select？” |

## 质量门禁

生成数据集后至少做三层检查：

1. **脚本校验**：跑 `validate-dataset`，error 必须为 0。
2. **去重检查**：删除高度重复的 user 问法和 assistant 代码。
3. **人工抽检**：每类组件抽 5-10 条，重点看是否发明 API、框架是否混用、代码是否有业务价值。

## 常见误区

### 误区 1：把 Markdown 直接微调

Markdown 是知识源，不是理想回答。直接微调会让模型学会复述文档，而不是学会解决用户问题。

### 误区 2：把 teacher prompts 当训练集

`component_teacher_prompts.jsonl` 是发给 LLM 的任务队列，不是训练集。真正训练集是 LLM 输出后的 `component_sft_generated.jsonl`。

### 误区 3：完全相信 LLM 输出

即使用 `gpt-5.5`，也可能生成不存在的 prop 或混用框架。必须用 `validate-dataset` 和人工抽检兜底。

### 误区 4：一次性请求所有组件

不要把所有组件拼成一个超大 prompt。应该按组件或主题拆分，逐条请求，便于控制上下文、成本和错误定位。

## 最小可行流程

如果只是先验证方案，建议先跑小样本：

```bash
npm run sft:component
npm run sft:component:prompt -- --recordsPerPrompt 4 --maxDemosPerComponent 1 --maxCodeChars 800
export OPENAI_API_KEY=你的_key
npm run sft:component:synthesize -- --model gpt-5.5 --limit 5
npm run sft:component:validate-dataset -- --dataset scripts/sft/output/component_sft_generated.jsonl
```

确认生成质量后，再去掉 `--limit 5` 做全量生成。
