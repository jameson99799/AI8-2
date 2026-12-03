# UnlimitedAI 原生渠道适配 Implementation Plan

> 面向执行者：按任务顺序实现，每个任务结束跑对应测试并提交。

**Goal:** 把 app.unlimitedai.chat 作为原生渠道（`unlimitedai`）接入 hub，支持模型池/白名单/黑名单/手动模型，OpenAI 兼容输入输出。

**Architecture:** 新增 `lib/unlimitedai-client.js`（Cookie 鉴权、OpenAI→站点消息映射、NDJSON→回调流、多 Cookie 轮换）；`channel-manager` 负责模型聚合/过滤/路由；`server.js` 增加 `/v1/chat/completions` 分支；后台沿用 lsshirtai 的设置区+虚拟渠道卡片+模型池。站点无模型列表接口，模型内置为 `chat-model`、`chat-model-reasoning`。

**Tech Stack:** Node 24（全局 fetch/ReadableStream）、node:test。

**Spec:** 本次对话中用户批准的方案 A（专属适配器，风格与原生 AI8/lsshirtai 一致）。

## Global Constraints

- 不改动原生 AI8 / gpt-all / freegpt / lsshirtai 的既有行为。
- 渠道标识：`unlimitedai`，模型后缀 `【unlimitedai】`。
- 认证：`Cookie` 请求头（`__Secure-authjs.session-token=<jwt>`），可多行配置，多 Cookie 轮换。
- 站点协议：`POST /api/chat`，响应 `application/x-ndjson`，行格式 `{"type":"delta","delta":"..."}`、`{"type":"complete"}`。
- 请求体：`{chatId, messages[{id,role,content,parts,createdAt}], selectedChatModel, selectedCharacterId:null, selectedStoryId:null, deviceId, locale:"zh"}`。
- 错误必须透传真实原因（会话失效提示重新复制 Cookie）。

## Review Focus

- 会话 Cookie 过期/被踢：返回 401 + 明确提示，不得静默空响应。
- 多 Cookie 轮换：失败换下一个，成功推进游标。
- 系统提示词：站点无 system 角色，必须折叠进首条 user 消息且不丢失。
- 流式中间断行：NDJSON 可能被 chunk 切断，必须按行缓冲。
- 工具消息：该渠道不支持 tools，`tool` 消息降级为 user 文本而非丢弃。

---

### Task 1: UnlimitedAI 客户端

**Files:** Create `AI8-Hub/lib/unlimitedai-client.js`, `AI8-Hub/tests/unlimitedai-client.test.js`

**Interfaces:**
- `new UnlimitedAIClient({ baseUrl, cookies, defaultModel, requestTimeoutMs })`
- `client.fetchModels() -> [{ value, label, reasoning }]`
- `client.streamChatCompletion({ messages, model, signal, timeoutMs }, { onText(text), onReasoning(text) }) -> { text, reasoning }`
- 导出 `UNLIMITAI_MODELS`、`buildSiteMessages(messages)`

**Steps:**
- [ ] 写失败测试：消息映射（system 折叠/多轮/tool→user）、NDJSON 跨 chunk 解析、401 映射、Cookie 轮换
- [ ] 实现客户端，跑 `node --test tests/unlimitedai-client.test.js` 通过
- [ ] 提交

### Task 2: 配置字段

**Files:** Modify `AI8-Hub/lib/runtime-config.js`

- [ ] `EDITABLE_FIELDS` / `getEditableConfig` / `_buildBaseRawConfig` / `normalizeConfig` 增加
      `unlimitedaiEnabled|BaseUrl|Cookies|DefaultModel|AllowedModels|BlacklistedModels|CustomModels|RequestTimeoutMs`（Cookies 为数组，编辑态按换行拼接）
- [ ] `node --test tests/config-blacklist.test.js tests/config-recovery.test.js` 通过
- [ ] 提交

### Task 3: 聚合/过滤/路由/手动模型

**Files:** Modify `AI8-Hub/lib/channel-manager.js`

- [ ] `toUnlimitedAiAggregatedModel`、`buildUnlimitedAiClient`、`unlimitedaiModelIdMatches`
- [ ] `aggregateUpstreamModels`：lss 之后加入任务并消费 `offset`；模型去重后加入池
- [ ] `filterCachedModels`、`isBlacklisted`、`resolveTargetChannelUncached`（后缀+缓存两处）、`withCustomModels` 源列表、`customModelConfigList`、`buildCustomModelEntry`、`isChannelCustomModel`、`findCustomModelRoute`
- [ ] 跑 `node --test tests/channel-blacklist.test.js tests/channel-custom-models.test.js` 通过
- [ ] 提交

### Task 4: 服务端路由

**Files:** Modify `AI8-Hub/server.js`

- [ ] `getUnlimitedAiClient()`（按配置签名缓存）
- [ ] `handleChatCompletion` 增加 `protocol === "unlimitedai"` 分支
- [ ] `handleUnlimitedAiChatCompletion`：流式/非流式、错误透传、`[DONE]`
- [ ] `CUSTOM_MODEL_KEYS` 增加 `unlimitedaiCustomModels`；runtime/effective 摘要增加字段
- [ ] 提交

### Task 5: 后台 UI

**Files:** Modify `AI8-Hub/admin/index.html`, `AI8-Hub/admin/app.js`

- [ ] 设置区新增 UnlimitedAI 字段（启用/BaseUrl/Cookie 多行/默认模型/超时/白名单/黑名单）
- [ ] 渠道卡片 + 启用开关 `toggleUnlimitedai`
- [ ] 模型池：过滤/选择/手动模型/白名单黑名单保存/渠道命名
- [ ] `app.js?v=11`
- [ ] `node --check admin/app.js`
- [ ] 提交

### Task 6: 端到端验证

**Files:** Create `AI8-Hub/tests/unlimitedai-channel.test.js`

- [ ] mock 站点（NDJSON）+ hub：`/v1/models` 含 `chat-model【unlimitedai】`；非流式聚合；流式 SSE；Cookie 401→下一个 Cookie 重试；会话失效错误透传
- [ ] `npm test` 全量通过；`node --test tests/unlimitedai-channel.test.js` 通过
- [ ] 提交并推送
