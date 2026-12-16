# dsh-retry

[English](README.en.md)

面向 DeepSeekRuntime（DSH）`0.3.0-rc.1` 及同系列版本的 Host 插件：模型请求失败时，按规则匹配错误码，并为每个命中的错误码维护独立的重试次数。

## 功能

- **一个、多个或全部错误码**：每条规则用 `match` 指定一个错误码、一个错误码数组，或 glob 模式；`"*"` 匹配全部错误码。
- **按错误码分别计数**：同一规则匹配多个错误码时，每个错误码各自拥有 `retries` 次预算，不共享次数。
- **包含 `retry=false` 的错误**：命中规则后，本插件不检查上游错误上的 `retry=false` / `retryable=false` 标记，也不要求错误码出现在提供方 `retryPolicy.retryableCodes` 中。即使提供方策略认为它不可重试，本插件仍按规则重试。
- **命中即接管，耗尽即停止**：本插件的监听器注册在 DSH 内置 `dsh-llm-retry` 之前。命中错误码的预算耗尽后直接结束恢复，不会回退到内置重试或后续规则。
- **持久且可观察**：每次重试在等待前写入标准 `llm/retry` 记录，等待结束后、再次请求前写入 `llm/retry-started`。现有 DSH 会话 UI 会像显示内置重试一样显示倒计时与次数。
- **计数可恢复**：每个 `turn/step + 错误码` 的次数从会话日志中的 `llm/retry` 记录折叠得到；插件热重载或会话恢复后不会把已用预算清零。新的步骤或轮次会重新计数。

## 配置

插件配置位于 `dsh-retry` 这一行，可覆盖以下字段；省略的字段使用默认值。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | `false` 时完全透传给下游恢复监听器，等同未启用本策略。 |
| `rules` | 见下方默认规则 | 有序规则数组。 |
| `rules[].match` | 必填 | 一个错误码字符串，或非空字符串数组。每个元素可以是精确错误码，也可以含 `*`（任意长度字符，包括空）或 `?`（恰好一个字符）。`"*"` 匹配全部错误码。区分大小写、全串匹配。 |
| `rules[].retries` | 必填 | 非负安全整数。表示首次请求失败后最多再自动重试几次；`0` 表示命中后禁止重试。 |
| `backoff.initialDelayMs` | `500` | 首次本地退避毫秒数，允许 `0`。 |
| `backoff.maxDelayMs` | `10000` | 本地退避上限，也是可接受的提供方 `Retry-After` 上限。 |
| `backoff.jitterRatio` | `0.1` | 对称抖动比例，范围 `0..1`。 |
| `fallback` | `"downstream"` | 没有任何规则匹配时：`"downstream"` 交给后续恢复监听器（包括内置 `dsh-llm-retry`）；`"stop"` 立即终止恢复。 |

默认规则：

```yaml
rules:
  - match: "*"
    retries: 3
```

默认对**全部错误码**生效：每个错误码各自最多自动重试 3 次，互不共享次数；由于 `"*"` 已匹配所有错误码，默认配置不会走到 `fallback`。

### 完整示例（按错误码分别配置）

在 profile 的用户 patch 中按行 id 覆盖（`config` 会整体替换，但省略的字段仍由配置 schema 补默认值）：

```yaml
- id: dsh-retry
  config:
    enabled: true
    rules:
      # 单个错误码：最多自动重试 5 次
      - match: RATE_LIMIT
        retries: 5

      # 多个错误码：每个错误码各自最多重试 3 次
      - match: [SERVER, TIMEOUT, TRANSPORT, STREAM_CLOSED]
        retries: 3

      # glob：所有 HTTP_* 错误码各自最多重试 2 次
      - match: "HTTP_*"
        retries: 2

      # 内置默认不重试的错误也可以显式重试（retry=false 同样不受限制）
      - match: [AUTH, QUOTA]
        retries: 1

      # 兜底规则：其他所有错误码都匹配，但重试 0 次（命中后不再交给内置重试）
      - match: "*"
        retries: 0

    backoff:
      initialDelayMs: 500
      maxDelayMs: 10000
      jitterRatio: 0.1
    fallback: downstream
```

> YAML 中 `*` 是别名语法，`match: "*"` 和数组里的 `"*"` 必须加引号。
>
> 上例的兜底 `"*"` 规则会让 `fallback` 永远没有机会生效。若希望未列出的错误继续由 DSH 内置策略处理，请删除该兜底规则并保留 `fallback: downstream`；若希望未列出的错误一律立即失败，删除兜底规则并设置 `fallback: stop`。

### 规则优先级

规则按数组顺序求值，**第一条匹配的规则生效**，后续规则不再参与。请把具体错误码或较窄的 glob 放在前面，把 `"*"` 放在最后。例如：

```yaml
rules:
  - match: [RATE_LIMIT, "HTTP_429"]
    retries: 4
  - match: "HTTP_*"
    retries: 2
  - match: "*"
    retries: 1
```

`RATE_LIMIT` 与 `HTTP_429` 命中第一条；其他 `HTTP_*` 命中第二条；其余错误码命中第三条。每个错误码的计数彼此独立：`SERVER` 用了 1 次不会消耗 `TIMEOUT` 的次数。

## 行为细节

### 重试次数如何计算

`retries: N` 表示首次失败后最多再发出 N 次请求。以 `RATE_LIMIT: 2` 为例：

1. 初始请求失败 `RATE_LIMIT` → 第 1 次重试。
2. 重试仍失败 `RATE_LIMIT` → 第 2 次重试。
3. 再次失败 `RATE_LIMIT` → 预算耗尽，轮次以该错误结束，不再调用后续恢复监听器。

若第 2 次失败变成 `SERVER`，则 `SERVER` 从自己的预算重新开始，`RATE_LIMIT` 已消耗的次数保留；之后若又出现 `RATE_LIMIT`，会继续使用它剩余的预算。同一错误码的重试共用同一个 `retryId` 和递增的 `retry` 序号；不同错误码是不同的重试链。

### 退避与 Retry-After

- 第 n 次重试的本地延迟为 `min(initialDelayMs × 2^(n-1), maxDelayMs)`，再乘以对称抖动系数 `1 - jitterRatio + 2 × jitterRatio × random()`，最后再次限制在 `maxDelayMs` 内。`n` 是该错误码自己的重试序号。
- 如果失败携带正的 `providerRetryAfterMs` 且不超过 `maxDelayMs`，直接采用它；否则使用本地退避。
- 等待可被轮次取消或插件卸载立即中止。中止后不会写入 `llm/retry-started`，也不会返回重试决定。

### 与内置 `dsh-llm-retry` 的关系

- 本插件使用 `{ prepend: true }` 注册 `agent/request-error` 监听器，因此对**命中规则**的错误码先于内置执行器取得决定权。
- 命中规则的错误码完全由本插件管理：即使预算为 `0` 或已耗尽，也不会调用 `next()`，所以内置的 normal / always 模式都不会再重试它。
- 未命中任何规则的错误码由 `fallback` 决定：`downstream` 调用 `next()`，内置执行器和其它恢复监听器照常工作；`stop` 不调用 `next()`，立即终止恢复。
- 如果其它插件也使用 `prepend`，最终顺序取决于注册顺序。可在插件列表中调整加载顺序，或使用 `fallback: stop` 让未命中错误也停止。
- `enabled: false` 时始终调用 `next()`，不改变内置行为。

### 上游 `retry=false` / 不可重试错误

DSH 的 `agent/request-error` 载荷包含 `failure.code`、`failure.message`、可选 `failure.status` 等字段，以及提供方解析后的 `retryPolicy`。本插件只根据 `failure.code` 做规则匹配，不使用 `retryPolicy.retryableCodes`、`retryPolicy.maxRetries` 或 `retryPolicy.mode` 过滤错误。因此：

- 错误对象即便带有 `retry: false`、`retryable: false` 等标记，只要 `code` 命中规则仍会重试；
- 提供方 `retryPolicy` 为 `normal` 且错误码不在 `retryableCodes` 中，只要命中规则仍会重试；
- 内置执行器认为不可重试而直接失败的 `AUTH`、`QUOTA`、`HTTP_418` 或任意自定义错误码，都可以用精确值、数组或 glob 显式纳入。

这会绕过提供方的安全判断，请只对确实可恢复的错误配置重试；永久性错误重试仍会失败并产生额外计费。

### 适用范围与限制

- 仅处理 agent loop 的模型请求失败（`agent/request-error`）。直接调用 `ctx.llm.stream()` 不经过此扩展点，工具执行失败也不在此列。
- 每次重试都是一次新的提供方请求，可能重复计费输入 token。
- 计数仅在当前步骤内有效；新步骤、新轮次会重新计数。计数来自持久 `llm/retry` 记录，不写入额外存储。
- 只支持精确错误码和上述小型 glob，不支持正则表达式。
- `llm/retry` 记录的是“已计划重试”；后续成功、耗尽或取消由之后的 `assistant/message`、`step/end`、`turn/end` 等日志事件体现。
- 内置其它专用恢复（例如上下文压缩、图片卸载）监听 `agent/request-error`。把它们的专用错误码（如 `CONTEXT_WINDOW_EXCEEDED`、`IMAGE_OFFLOAD_REQUIRED`）写进规则会让本插件先接管并直接重发原请求；通常不要这样做，除非你明确需要覆盖这些专用恢复。

## 安装

本插件是 DSH bundle，包名为 `dsh-retry`，兼容 `engines.dsh: ^0.3.0-rc.1`。安装后 bundle patch 会插入 id 为 `dsh-retry` 的 Host 插件行，并自动加入 profile 的 bundle 列表。

### 通过 `dsh plugin` 从 GitHub 安装

需要可用的 `git` 与 `pnpm`。把 `<profile>` 换成要安装到的 profile（例如 `web`、`desktop`、`tui` 或 `headless`）：

```bash
# GitHub 简写
dsh plugin --profile <profile> add github:killcerr/dsh-retry

# 或完整仓库地址
dsh plugin --profile <profile> add https://github.com/killcerr/dsh-retry
```

- 默认安装仓库默认分支的最新提交，精确提交会记录在 profile 的 `pnpm-lock.yaml` 中。
- 私有仓库要求当前 git 凭据可读该仓库（例如已执行 `gh auth login`）。
- 需要固定版本时在链接后加提交号：`dsh plugin --profile <profile> add 'github:killcerr/dsh-retry#<commit>'`。
- 安装后 DSH 会把 `dsh-retry` 自动加入 profile 的 `dsh.profile.bundles`；重启 DSH 或新开会话后生效。
- 卸载：`dsh plugin --profile <profile> remove dsh-retry`。若曾在 profile 的用户 patch 中覆盖过 `id: dsh-retry` 的配置，请一并删除该条目。

### 本地安装

在 DSH 的 **Plugins** 页面使用 **Add plugin** 选择本目录，或由 `plugin_manager` 以本地目录安装；开发时也可以用：

```bash
dsh plugin --profile <profile> add link:/absolute/path/to/dsh-retry
```

安装后的效果：

- 默认 `match: "*"` 让全部错误码各自最多自动重试 3 次；
- 未列出的错误码仍由 DSH 内置 `dsh-llm-retry` 按其提供方策略处理；
- 在 profile 的用户 patch 中覆盖 `id: dsh-retry` 的 `config` 即可调整规则，无需改动源码。

## 开发与测试

需要 Node.js 22.19 或更新版本。

```powershell
npm install
npm test
npm run check
```

测试覆盖：配置 schema 与防御性校验、单个/多个/全部与 glob 匹配、首个匹配规则优先、按错误码独立计数、耗尽阻断、`fallback`、`retry=false` 与不可重试策略仍重试、退避/抖动/`Retry-After`、取消、卸载、热重载后的持久计数，以及标准 `llm/retry` / `llm/retry-started` 记录。

## 目录

- [`index.js`](index.js)：插件入口 `apply`、`Config` 与恢复流程。
- [`lib/config.js`](lib/config.js)：配置 schema、默认值、校验与归一化。
- [`lib/matcher.js`](lib/matcher.js)：精确码、glob 与全部错误码匹配。
- [`lib/retry.js`](lib/retry.js)：策略键、退避与延迟选择。
- [`lib/projection.js`](lib/projection.js)：从持久日志折叠的每错误码计数投影。
- [`cordis.patch.yml`](cordis.patch.yml)：bundle 层，插入 `dsh-retry` 插件行。
- [`test/`](test/)：Node 内置测试运行器测试。

## License

[MIT](LICENSE)
