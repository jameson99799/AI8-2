"use strict";

const os = require("os");
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, ".env") });

const express = require("express");
const compression = require("compression");

const packageJson = require("./package.json");
const AI8Client = require("./lib/ai8-client");
const { sizeToAspectRatio } = require("./lib/ai8-client");
const { splitPreparedMessages } = require("./lib/message-layout");
const RuntimeConfigStore = require("./lib/runtime-config");
const RuntimeLogger = require("./lib/runtime-logger");
const { resolveSessionPrompt } = require("./lib/request-prompt");
const {
    contentPartToAi8File,
    extractAi8Images,
    isProbablyImageFile,
    normalizeAi8FileInput,
} = require("./lib/media-utils");
const {
    buildAdminModelsList,
    buildChatCompletion,
    buildChatCompletionChunk,
    buildErrorPayload,
    buildImageGeneration,
    buildModelsList,
    normalizeUsage,
    randomId,
    toDisplayModelId,
} = require("./lib/openai-format");
const {
    anthropicToOpenAiRequest,
    estimateInputTokens,
    openAiToAnthropicChunk,
    openAiToAnthropicResponse,
} = require("./lib/anthropic-format");
const { buildFreeGptClient, buildGptAllClient, buildLssClient, buildUnlimitedAiClient, fetchAggregatedModels, getModelPoolWarnings, invalidateModelPool, isChannelCustomModel, isLssChatModel, proxyToCustomChannel, resolveTargetChannel, isBlacklisted, getChannelKeys, UNLIMITAI_CHANNEL_NAME } = require("./lib/channel-manager");
const toolMarker = require("./lib/tool-marker");
const { initHttpPool } = require("./lib/http-pool");
const { AsrClient } = require("./lib/asr-client");

const APP_NAME = "ai8-adapter";
const STARTED_AT = new Date();
const ADMIN_DIR = path.resolve(__dirname, "admin");
const STREAM_TIMEOUT_MS = 30 * 60 * 1000;

const configStore = new RuntimeConfigStore({
    envPath: path.resolve(__dirname, ".env"),
    storePath: process.env.AI8_CONFIG_PATH || path.resolve(__dirname, "data", "config.json"),
});

const logger = new RuntimeLogger({
    logPath: process.env.AI8_LOG_PATH || path.resolve(__dirname, "logs", "ai8-adapter.log"),
});

const clientState = {
    instance: null,
    signature: "",
};

const gptallClientState = {
    instance: null,
    signature: "",
};

const freegptClientState = {
    instance: null,
    signature: "",
};

const lssClientState = {
    instance: null,
    signature: "",
};

const unlimitedaiClientState = {
    instance: null,
    signature: "",
};

const asrChannelClients = new Map();

registerProcessLogging();
announceAdminAccess("startup");

const app = express();
app.disable("x-powered-by");

initHttpPool();

app.use(compression({
    threshold: 1024,
    filter(req, res) {
        const contentType = String(res.getHeader("Content-Type") || res.getHeader("content-type") || "");
        if (contentType.startsWith("text/event-stream")) {
            return false;
        }
        return compression.filter(req, res);
    },
}));

// Browser-based clients (extensions, web UIs) call this hub cross-origin.
// Without these headers the browser rejects every response with
// "TypeError: Failed to fetch"; preflight requests need an explicit answer.
app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, Accept, x-api-key, anthropic-version, anthropic-beta, x-stainless-lang, *"
    );
    res.setHeader("Access-Control-Expose-Headers", "x-ai8-session-id, x-ai8-task-id, x-request-id");
    res.setHeader("Access-Control-Max-Age", "86400");
    if (req.method === "OPTIONS") {
        res.status(204).end();
        return;
    }
    next();
});

app.use(dynamicJsonBodyParser);
app.use(requestLoggerMiddleware);

app.get("/", (req, res) => {
    const runtime = buildRuntimeSnapshot(req);
    res.json({
        admin_path: "/admin",
        endpoints: ["/health", "/admin", "/admin/api/runtime", "/v1/models", "/v1/chat/completions", "/v1/messages", "/v1/images/generations", "/v1/images/edits", "/v1/audio/transcriptions", "/ai8/sessions", "/ai8/records/:sessionId"],
        name: APP_NAME,
        runtime,
        status: "ok",
        version: packageJson.version,
    });
});

app.get("/health", (req, res) => {
    const config = getConfig();
    const preferredBaseUrl = buildBaseUrlCandidates(req, config)[0] || "";

    res.json({
        admin_auth_mode: configStore.getAdminAuthMode(),
        api_keys_configured: config.apiKeys.length,
        ok: true,
        openai_base_url: preferredBaseUrl ? `${preferredBaseUrl}/v1` : "",
        started_at: STARTED_AT.toISOString(),
        upstream_ready: Boolean(config.ai8AuthToken),
        version: packageJson.version,
    });
});

app.get("/admin/api/runtime", requireAdminAuth, (req, res) => {
    res.json(buildRuntimeSnapshot(req));
});

app.get("/admin/api/config", requireAdminAuth, (req, res) => {
    res.json({
        config: configStore.getEditableConfig(),
        effective: buildEffectiveConfigSummary(getConfig()),
    });
});

app.put("/admin/api/config", requireAdminAuth, (req, res) => {
    const patch = req.body || {};
    const changedKeys = Object.keys(patch || {}).filter(Boolean);
    const previousToken = extractAdminToken(req);
    const nextConfig = configStore.updateConfig(patch);

    invalidateClient();
    // Manual model lists and channels change which models exist in the
    // aggregated pool, so that cache cannot be reused after such a change.
    const CUSTOM_MODEL_KEYS = new Set([
        "ai8CustomModels",
        "gptallCustomModels",
        "freegptCustomModels",
        "lsshirtaiCustomModels",
        "unlimitedaiCustomModels",
        "unlimitedaiEnabled",
        "customChannels",
    ]);
    if (changedKeys.some(key => CUSTOM_MODEL_KEYS.has(key))) {
        invalidateModelPool();
    }
    setImmediate(prewarmCaches);
    announceAdminAccess("config_update");

    logger.info("Runtime config updated", {
        adminAuthMode: configStore.getAdminAuthMode(),
        apiKeyCount: nextConfig.apiKeys.length,
        changedKeys,
        publicBaseUrlConfigured: Boolean(nextConfig.publicBaseUrl),
        upstreamReady: Boolean(nextConfig.ai8AuthToken),
    });

    const currentAdminTokens = configStore.getAdminTokens();
    res.json({
        config: configStore.getEditableConfig(),
        effective: buildEffectiveConfigSummary(nextConfig),
        ok: true,
        token_still_valid: Boolean(previousToken && currentAdminTokens.includes(previousToken)),
    });
});

app.get("/admin/api/channels", requireAdminAuth, (req, res) => {
    res.json({
        data: getConfig().customChannels || [],
        ok: true
    });
});

app.put("/admin/api/channels", requireAdminAuth, (req, res) => {
    const channels = req.body;
    if (Array.isArray(channels)) {
        configStore.updateConfig({ customChannels: channels });
        invalidateClient();
        invalidateModelPool();
        setImmediate(prewarmCaches);
    }
    res.json({ ok: true, data: getConfig().customChannels });
});

app.get("/admin/api/export", requireAdminAuth, (req, res) => {
    // Merge the raw override file with the complete editable config so that
    // every channel setting (including gpt-all and any future channels) is
    // exported regardless of whether it originated from env vars or config.json.
    const raw = configStore._readOverrideFile();
    const editable = configStore.getEditableConfig();
    res.json({
        ...raw,
        ...editable,
        updatedAt: raw.updatedAt || new Date().toISOString(),
    });
});

app.post("/admin/api/import", requireAdminAuth, (req, res) => {
    const parsed = req.body;
    if (typeof parsed === "object") {
        configStore.updateConfig(parsed); 
        res.json({ ok: true, message: "Import success" });
    } else {
        res.status(400).json({ ok: false, message: "Invalid payload" });
    }
});

app.get("/admin/api/models", requireAdminAuth, asyncHandler(async (req, res) => {
    const config = getConfig();
    const client = getClient();
    const forceRefresh = parseBoolean(req.query.refresh, false);
    const source = typeof req.query.source === "string" ? req.query.source : null;
    if (source && !["ai8", "gptall", "freegpt", "lsshirtai", "unlimitedai", ...(config.customChannels || []).map(channel => channel.name)].includes(source)) {
        throw createHttpError(400, "未知模型渠道");
    }
    const models = await fetchAggregatedModels(client, config, forceRefresh, logger, true, source);

    res.json({
        count: models.length,
        data: buildAdminModelsList(models),
        warnings: getModelPoolWarnings(),
        default_model: toDisplayModelId(config.ai8DefaultModel),
        object: "list",
        openai: buildModelsList(models),
    });
}));

app.post("/admin/api/test-upstream", requireAdminAuth, asyncHandler(async (req, res) => {
    const startedAt = Date.now();
    const config = getConfig();
    const client = getClient();
    const models = await fetchAggregatedModels(client, config, true, logger, true);

    let resolvedDefaultModel = null;
    let resolvedDefaultModelError = null;

    try {
        const agMatch = models.find(m => String(m.value) === String(config.ai8DefaultModel));
        if (agMatch) {
            resolvedDefaultModel = agMatch.value;
        } else {
            // Also attempt to check if it resolves cleanly as a direct string for legacy checks
            resolvedDefaultModel = (await client.resolveModel(config.ai8DefaultModel)).value;
        }
    } catch (error) {
        resolvedDefaultModelError = error.message;
    }

    res.json({
        ai8_base_url: config.ai8BaseUrl,
        latency_ms: Date.now() - startedAt,
        model_count: models.length,
        ok: true,
        resolved_default_model: resolvedDefaultModel,
        resolved_default_model_error: resolvedDefaultModelError,
        sample_models: models.slice(0, 20).map(model => ({
            label: model?.label || model?.value || "",
            provider: model?.attr?.providerName || "ai8",
            value: toDisplayModelId(model?.value || ""),
        })),
        upstream_ready: Boolean(config.ai8AuthToken),
    });
}));

app.get("/admin/api/logs", requireAdminAuth, (req, res) => {
    const limit = parseNumber(req.query.limit, 200);
    res.json({
        buffered_entries: logger.getEntries(limit),
        log_path: logger.getLogPath(),
        ok: true,
        tail_lines: logger.readFileTail(limit),
    });
});

app.use("/admin", express.static(ADMIN_DIR, {
    index: "index.html",
    maxAge: 0,
    etag: false,
    lastModified: false,
    setHeaders(res) {
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
        res.setHeader("Pragma", "no-cache");
        res.setHeader("Expires", "0");
    },
}));

app.use("/v1", requireLocalApiAuth);
app.use("/ai8", requireLocalApiAuth);

app.get("/ai8/sessions", asyncHandler(async (req, res) => {
    const sessions = await getClient().listSessions({
        page: req.query.page || 1,
        search: req.query.search || undefined,
    });

    res.json(sessions);
}));

app.post("/ai8/sessions", asyncHandler(async (req, res) => {
    const body = req.body || {};
    const config = getConfig();
    const session = await getClient().createSession({
        contextCount: body.context_count,
        maxToken: resolveSessionMaxToken(body.max_tokens, config),
        mcp: body.mcp,
        model: body.model || config.ai8DefaultModel,
        name: body.name,
        plugins: body.plugins,
        prompt: body.prompt,
        rags: body.rags,
        temperature: body.temperature,
    });

    res.status(201).json(session);
}));

app.get("/ai8/records/:sessionId", asyncHandler(async (req, res) => {
    const records = await getClient().listRecords(req.params.sessionId, {
        page: req.query.page || 1,
    });

    res.json(decorateRecordsPayload(records));
}));

app.get("/v1/models", asyncHandler(async (req, res) => {
    const config = getConfig();
    const client = getClient();
    const models = await fetchAggregatedModels(client, config, false, logger, false);
    res.json(buildModelsList(models));
}));

app.post("/v1/messages/count_tokens", (req, res) => {
    res.json({ input_tokens: estimateInputTokens(req.body) });
});

app.post("/v1/messages", asyncHandler(async (req, res) => {
    const body = req.body || {};
    const config = getConfig();
    const client = getClient();
    
    let requestModel = String(body.model || config.ai8DefaultModel).trim();
    const resolved = await resolveTargetChannel(requestModel, config, client);
    const targetChannel = resolved.targetChannel;
    if (config.blacklistedModels.includes(requestModel)) {
        throw createHttpError(403, `Model "${requestModel}" is blacklisted and cannot be used.`);
    }
    if (isBlacklisted(resolved.actualModel, config, resolved.targetChannel)) {
        throw createHttpError(403, `Model "${resolved.actualModel}" is blacklisted and cannot be used.`);
    }

    if (targetChannel && targetChannel.protocol === "claude") {
        return proxyToCustomChannel(req, res, targetChannel, resolved.actualModel, body, buildErrorPayload, true, logger);
    }

    // Anthropic to OpenAI forwarder. The transformed request is handed
    // directly to the chat/completions handler instead of re-entering the
    // Express middleware stack (req.app.handle), which would re-run
    // compression, body parsing and request logging for every request.
    const openaiBody = anthropicToOpenAiRequest(req.body);
    
    if (!openaiBody.stream) {
        const originalJson = res.json.bind(res);
        res.json = function(data) {
            return originalJson(openAiToAnthropicResponse(data));
        };
    } else {
        wrapAnthropicStreamResponse(res);
    }

    await handleChatCompletion(req, res, openaiBody);
}));

/**
 * Intercept SSE writes produced by the OpenAI chat handler and translate them
 * into the Anthropic Messages stream protocol.
 */
function wrapAnthropicStreamResponse(res) {
    const originalWrite = res.write.bind(res);
    let isInitial = true;
    let buf = "";
    let streamState = { inThink: false };
    res.write = function(chunk) {
        if (res.statusCode !== 200) {
            return originalWrite(chunk);
        }
        const chunkStr = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        buf += chunkStr;
        const lines = buf.split(/\r?\n\r?\n/);
        buf = lines.pop(); // keep last incomplete
        
        let anthropicStream = "";
        for (const block of lines) {
            if (block.startsWith("data: ")) {
                const data = block.slice(6).trim();
                if (data === "[DONE]") {
                    anthropicStream += "event: message_stop\ndata: {\"type\": \"message_stop\"}\n\n";
                    continue;
                }
                try {
                    const parsed = JSON.parse(data);
                    const converted = openAiToAnthropicChunk(parsed, streamState);
                    if (isInitial) {
                        const anthroModel = parsed.model || "unknown";
                        anthropicStream += `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_${Date.now()}","type":"message","role":"assistant","content":[],"model":"${anthroModel}","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0}}}\n\n`;
                        isInitial = false;
                    }
                    if (converted) {
                        if (Array.isArray(converted)) {
                            for(const item of converted) anthropicStream += `event: ${item.type}\ndata: ${JSON.stringify(item)}\n\n`;
                        } else {
                            anthropicStream += `event: ${converted.type}\ndata: ${JSON.stringify(converted)}\n\n`;
                        }
                    }
                } catch(e) {}
            }
        }
        if (anthropicStream) {
            return originalWrite(anthropicStream);
        }
    };

    const originalEnd = res.end.bind(res);
    res.end = function(chunk, encoding, callback) {
        if (res.statusCode !== 200) {
            return originalEnd(chunk, encoding, callback);
        }
        if (chunk && typeof chunk !== "function") {
            const chunkStr = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
            buf += chunkStr;
        }
        if (buf.trim().length > 0 && buf.includes("[DONE]")) {
            originalWrite("event: message_stop\ndata: {\"type\": \"message_stop\"}\n\n");
        }
        originalEnd(chunk, encoding, callback);
    };
}

app.post("/v1/chat/completions", asyncHandler(async (req, res) => {
    await handleChatCompletion(req, res, req.body && typeof req.body === "object" ? req.body : {});
}));

async function handleChatCompletion(req, res, body) {
    const config = getConfig();
    const client = getClient();

    if (body.n && Number(body.n) !== 1) {
        throw createHttpError(400, "AI8 adapter currently supports only n=1.");
    }

    let requestModel = String(body.model || config.ai8DefaultModel).trim();
    const resolved = await resolveTargetChannel(requestModel, config, client);
    let targetChannel = resolved.targetChannel;
    let actualModel = resolved.actualModel;
    if (config.blacklistedModels.includes(requestModel)) {
        throw createHttpError(403, `Model "${requestModel}" is blacklisted and cannot be used.`);
    }
    if (isBlacklisted(actualModel, config, resolved.targetChannel)) {
        throw createHttpError(403, `Model "${actualModel}" is blacklisted and cannot be used.`);
    }
    
    if (targetChannel?.protocol === "gptall") {
        return handleGptAllChatCompletion(req, res, actualModel, body, config, resolved.toolSupported);
    }

    if (targetChannel?.protocol === "freegpt") {
        return handleFreeGptChatCompletion(req, res, actualModel, body, config);
    }

    if (targetChannel?.protocol === "lsshirtai") {
        // lsshirtai is a text-only channel: tools are deliberately ignored,
        // and no tool-marker prompt or tool_calls output is produced.
        return handleLssChatCompletion(req, res, actualModel, body, config);
    }

    if (targetChannel?.protocol === UNLIMITAI_CHANNEL_NAME) {
        // UnlimitedAI is driven through its web session protocol; tools are
        // not available on that endpoint.
        return handleUnlimitedAiChatCompletion(req, res, actualModel, body, config);
    }

    if (targetChannel) {
        return proxyToCustomChannel(req, res, targetChannel, actualModel, body, buildErrorPayload, false, logger);
    }

    const chatBareModel = String(actualModel || "").replace(/【AI8直连】$/, "").trim();
    const chatDrawModel = client.getDrawModel(chatBareModel);
    if (chatDrawModel) {
        return handleAi8DrawChatCompletion(req, res, body, config, client, chatDrawModel, chatBareModel);
    }

    const resolvedModel = await resolveAi8ModelWithCustomFallback(client, actualModel, config);
    const requestedTools = Array.isArray(body.tools) ? body.tools.filter(Boolean) : [];
    const toolSupported = resolvedModel?.attr?.capabilities?.tools === true;
    if (requestedTools.length > 0 && !toolSupported) {
        logger.info("Ignoring tools for non-tool model", {
            model: actualModel,
            toolCount: requestedTools.length,
        });
    }
    const toolMode = requestedTools.length > 0 && toolSupported;

    const existingSessionId = null;
    const preparedMessages = await prepareMessages(body.messages, false, {
        injectSystemPromptOnReuse: config.ai8ReuseSessionInjectSystemPrompt,
        mediaFetchTimeoutMs: config.mediaFetchTimeoutMs,
    });
    if (toolMode) {
        const instruction = toolMarker.buildToolInstructionBlock(requestedTools);
        if (instruction) {
            const parts = [preparedMessages.text, instruction];
            const hasToolResults = Array.isArray(body.messages) && body.messages.some(message => message?.role === "tool");
            if (hasToolResults) {
                parts.push("此前工具调用的结果已经包含在对话历史中，请直接依据这些结果回答用户，不要重复调用已经执行过的工具。");
            }
            preparedMessages.text = parts.filter(Boolean).join("\n\n");
        }
    }
    const sessionPrompt = resolveSessionPrompt(body, preparedMessages);
    const created = Math.floor(Date.now() / 1000);
    const completionId = randomId("chatcmpl");
    const thinking = resolveThinking(req, body, config.ai8DefaultThinking);

    const isEphemeralSession = true;
    const deleteSessionAfterResponse = Boolean(config.ai8DeleteSessionAfterResponse && isEphemeralSession);

    if (body.stream) {
        // Streaming sends the SSE head before session creation so the client
        // (and any front proxy with an aggressive first-byte timeout) receives
        // bytes immediately; session setup then happens while the stream is open.
        await handleStreamingChatCompletion(req, res, {
            client,
            completionId,
            created,
            deleteSessionAfterResponse,
            maxToken: resolveSessionMaxToken(body.max_tokens, config),
            model: resolvedModel.value,
            preparedMessages,
            resolvedModel,
            sessionPrompt,
            streamIncludeUsage: Boolean(body?.stream_options?.include_usage),
            temperature: body.temperature,
            thinking,
            toolMode,
        });
        return;
    }

    let session = await client.createSession({
        maxToken: resolveSessionMaxToken(body.max_tokens, config),
        model: resolvedModel.value,
        prompt: sessionPrompt.value,
        resolvedModel,
        temperature: body.temperature,
    });

    if (sessionPrompt.value) {
        session = await client.updateSession(session, {
            prompt: sessionPrompt.value,
        });
    }

    res.setHeader("x-ai8-session-id", String(session.id));
    res.setHeader("x-ai8-session-prompt-source", String(sessionPrompt.source || "none"));
    res.setHeader("x-ai8-session-prompt-present", sessionPrompt.value ? "true" : "false");

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    let content = "";
    let finalRecord = null;
    let reasoningContent = "";

    try {
        const streamResult = await client.streamChatCompletion(
            {
                files: preparedMessages.files,
                sessionId: session.id,
                signal: abortController.signal,
                text: preparedMessages.text,
                thinking,
                timeoutMs: STREAM_TIMEOUT_MS,
            },
            {
                onObject(record) {
                    finalRecord = record;
                    if (typeof record?.aiText === "string" && record.aiText) {
                        content = record.aiText;
                    }
                },
                onReasoning(chunk) {
                    reasoningContent += chunk;
                },
                onText(chunk) {
                    content += chunk;
                },
            }
        );

        if (streamResult?.taskId) {
            res.setHeader("x-ai8-task-id", String(streamResult.taskId));
        }

        let finalContent = resolveFinalContent(finalRecord || streamResult?.record, content);
        let toolCalls = null;
        if (toolMode) {
            const parsed = toolMarker.parseToolCallsFromText(finalContent);
            finalContent = parsed.text;
            if (parsed.calls.length > 0) {
                toolCalls = parsed.calls;
            }
        }
        const images = extractAi8Images(finalContent);
        if (images.length > 0) {
            res.setHeader("x-ai8-image-count", String(images.length));
        }

        res.json(
            buildChatCompletion({
                content: finalContent,
                created,
                id: completionId,
                images,
                metadata: buildAi8Metadata({
                    imageCount: images.length,
                    sessionId: session.id,
                    taskId: streamResult?.taskId || null,
                }),
                model: resolvedModel.value,
                reasoningContent: reasoningContent || finalRecord?.reasoning_content || null,
                toolCalls,
                usage: normalizeUsage(finalRecord || streamResult?.record),
            })
        );
    } finally {
        if (config.ai8DeleteSessionAfterResponse && isEphemeralSession) {
            scheduleSessionDeletion(
                client,
                session.id,
                abortController.signal.aborted ? "non_stream_abort" : "non_stream_response"
            );
        }
    }
}

async function runAi8DrawTask(client, { drawModel, bareModel, prompt, images = [], size, n, quality, isAborted }) {
    let submitData;
    try {
        submitData = await client.submitDraw({
            model: drawModel.model,
            version: drawModel.version,
            prompt,
            images,
            size,
            outputMax: n,
            quality,
        });
    } catch (error) {
        const message = String(error?.message || "");
        if (/绘图任务数量已达到上限/.test(message)) {
            logger.warn("AI8 draw slot busy", { model: bareModel });
            throw createHttpError(
                429,
                "AI8 账号当前已有绘图任务在进行（该账号同时只允许 1 个绘图任务）。" +
                "请等待上一条完成后再试，或到 AI8 网页版画图页取消/查看该任务。上游返回：" + message
            );
        }
        logger.warn("AI8 draw submission failed", { model: bareModel, error: message });
        throw error;
    }

    const taskId = submitData?.taskId || submitData?.id || submitData?.task_id;
    if (!taskId) {
        logger.warn("AI8 draw submission returned no task id", { response: JSON.stringify(submitData ?? null).slice(0, 200) });
        throw createHttpError(502, "AI8 draw submission returned no task id.");
    }
    logger.info("AI8 draw task submitted", { taskId, model: bareModel, size, n, images: images.length });

    const deadline = Date.now() + 300000;
    let status = null;
    while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 3000));
        if (typeof isAborted === "function" && isAborted()) {
            throw createHttpError(499, "Request aborted.");
        }
        status = await client.getDrawStatus(taskId).catch(error => {
            logger.warn("AI8 draw status poll failed", { taskId, error: error.message });
            return null;
        });
        if (status && (status.end === true || status.fail === true)) break;
    }

    if (!status || (status.end !== true && status.fail !== true)) {
        logger.warn("AI8 draw task timed out", { taskId });
        throw createHttpError(504, `AI8 draw task ${taskId} timed out.`);
    }
    if (status.fail === true) {
        logger.warn("AI8 draw task failed", { taskId, error: status.error });
        throw createHttpError(502, `AI8 draw failed: ${String(status.error || "unknown error").slice(0, 200)}`);
    }

    const urls = [status.imgUrl, status.smallImgUrl]
        .filter(Boolean)
        .filter((url, index, arr) => arr.indexOf(url) === index);
    if (urls.length === 0) {
        throw createHttpError(502, "AI8 draw completed but returned no image url.");
    }
    return urls.slice(0, n);
}

async function handleAi8DrawGeneration(req, res, body, config, client, drawModel, bareModel, created) {
    const prompt = String(body.prompt || "").trim();
    if (!prompt) {
        throw createHttpError(400, "prompt is required for image generation.");
    }
    const size = String(body.size || "1024x1024").trim() || "1024x1024";
    const n = Math.min(Math.max(Number(body.n) || 1, 1), 4);
    const qualityInput = String(body.quality || "high").toLowerCase();
    const quality = ["high", "medium", "low", "auto"].includes(qualityInput) ? qualityInput : "high";

    let clientAborted = false;
    req.on("close", () => { clientAborted = true; });

    const urls = await runAi8DrawTask(client, {
        drawModel,
        bareModel,
        prompt,
        size,
        n,
        quality,
        isAborted: () => clientAborted,
    });

    const imagePayload = await resolveImagesToBase64(
        urls.map(url => ({ url })),
        { timeoutMs: config.mediaFetchTimeoutMs }
    );
    res.json(buildImageGeneration({ created, images: imagePayload }));
}

async function handleAi8DrawEdit(req, res, body, drawImages, config, client, drawModel, bareModel, created) {
    const prompt = String(body.prompt || "").trim();
    if (!prompt) {
        throw createHttpError(400, "prompt is required for image editing.");
    }
    const hasInputImage = drawImages.filter(Boolean).length > 0;
    const size = String(body.size || (hasInputImage ? "auto" : "1024x1024")).trim() || "1024x1024";
    const n = Math.min(Math.max(Number(body.n) || 1, 1), 4);
    const qualityInput = String(body.quality || "high").toLowerCase();
    const quality = ["high", "medium", "low", "auto"].includes(qualityInput) ? qualityInput : "high";

    let clientAborted = false;
    req.on("close", () => { clientAborted = true; });

    const editImages = drawImages.filter(Boolean).slice(0, 3);
    logger.info("AI8 draw edit received", {
        model: bareModel,
        imageCount: editImages.length,
        imageBytes: editImages.map(data => Buffer.byteLength(String(data), "utf8")),
        promptLength: prompt.length,
    });

    const urls = await runAi8DrawTask(client, {
        drawModel,
        bareModel,
        prompt,
        images: editImages,
        size,
        n,
        quality,
        isAborted: () => clientAborted,
    });

    const imagePayload = await resolveImagesToBase64(
        urls.map(url => ({ url })),
        { timeoutMs: config.mediaFetchTimeoutMs }
    );
    res.json(buildImageGeneration({ created, images: imagePayload }));
}

async function collectDrawChatImagesFromText(text, inputImages) {
    const value = String(text || "");
    const dataUrls = value.match(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi) || [];
    for (const dataUrl of dataUrls) {
        if (inputImages.length >= 3) return;
        inputImages.push(dataUrl);
    }
    const markdownUrls = [...value.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g)].map(match => match[1]);
    for (const url of markdownUrls) {
        if (inputImages.length >= 3) return;
        try {
            const file = await normalizeAi8FileInput({ url, prefix: "draw-input" });
            inputImages.push(file.data);
        } catch (error) {
            logger.warn("Failed to fetch draw chat markdown image", { url: url.slice(0, 120), error: error.message });
        }
    }
}

async function handleAi8DrawChatCompletion(req, res, body, config, client, drawModel, bareModel) {
    const created = Math.floor(Date.now() / 1000);

    let prompt = "";
    const inputImages = [];
    for (const message of (Array.isArray(body.messages) ? body.messages : [])) {
        if (!message || message.role !== "user") continue;
        if (typeof message.content === "string") {
            prompt = String(message.content || "").trim();
            await collectDrawChatImagesFromText(prompt, inputImages);
            continue;
        }
        if (Array.isArray(message.content)) {
            const textParts = [];
            for (const part of message.content) {
                if (!part) continue;
                if (part.type === "text" && part.text) {
                    textParts.push(String(part.text));
                } else if (["image_url", "input_image", "image"].includes(part.type)) {
                    try {
                        const file = await contentPartToAi8File(part, { prefix: "draw-input" });
                        inputImages.push(file.data);
                    } catch (error) {
                        logger.warn("Failed to normalize draw chat image input", { type: part.type, error: error.message });
                    }
                } else if (part.type === "file") {
                    const fileData = part.file?.file_data || part.file_data || "";
                    if (typeof fileData === "string" && /^data:image\//i.test(fileData)) {
                        inputImages.push(fileData);
                    } else {
                        logger.warn("Unsupported draw chat file part", { filename: part.file?.filename || null });
                    }
                }
            }
            if (textParts.length > 0) {
                prompt = textParts.join("\n").trim();
                await collectDrawChatImagesFromText(prompt, inputImages);
            }
        }
    }

    if (inputImages.length === 0) {
        const partTypes = [];
        for (const message of (Array.isArray(body.messages) ? body.messages : [])) {
            if (Array.isArray(message?.content)) {
                partTypes.push(...message.content.map(part => part?.type || typeof part));
            } else if (message?.content) {
                partTypes.push("string");
            }
        }
        logger.info("AI8 draw chat received without reference images", { model: bareModel, partTypes });
    }

    logger.info("AI8 draw chat prepared", { model: bareModel, imageCount: inputImages.length, promptLength: prompt.length });

    if (!prompt && inputImages.length === 0) {
        throw createHttpError(400, "A text prompt or image input is required.");
    }

    let clientAborted = false;
    req.on("close", () => { clientAborted = true; });

    const urls = await runAi8DrawTask(client, {
        drawModel,
        bareModel,
        prompt: prompt || "Edit this image.",
        images: inputImages.slice(0, 3),
        size: inputImages.length > 0 ? "auto" : "1024x1024",
        n: 1,
        quality: "high",
        isAborted: () => clientAborted,
    });

    const content = urls.map(url => `![generated image](${url})`).join("\n\n");
    const completionId = randomId("chatcmpl");

    if (body.stream) {
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders();

        const sendChunk = delta => {
            res.write(`data: ${JSON.stringify(buildChatCompletionChunk({
                id: completionId,
                model: bareModel,
                delta,
            }))}\n\n`);
        };

        sendChunk({ role: "assistant" });
        sendChunk({ content });
        sendChunk({});
        res.write("data: [DONE]\n\n");
        res.end();
        return;
    }

    res.json(buildChatCompletion({
        id: completionId,
        created,
        model: bareModel,
        content,
    }));
}

app.post("/v1/images/generations", asyncHandler(async (req, res) => {
    const body = req.body || {};
    const config = getConfig();
    const client = getClient();
    const created = Math.floor(Date.now() / 1000);

    const requestModel = String(body.model || config.ai8DefaultModel).trim();
    const resolved = await resolveTargetChannel(requestModel, config, client);
    const targetChannel = resolved.targetChannel;
    const actualModel = resolved.actualModel;
    if (config.blacklistedModels.includes(requestModel)) {
        throw createHttpError(403, `Model "${requestModel}" is blacklisted and cannot be used.`);
    }
    if (isBlacklisted(actualModel, config, resolved.targetChannel)) {
        throw createHttpError(403, `Model "${actualModel}" is blacklisted and cannot be used.`);
    }
    
    if (targetChannel) {
        throw createHttpError(400, "Native image generation proxying for custom channels is not supported yet.");
    }

    const bareModel = String(actualModel || "").replace(/【AI8直连】$/, "").trim();
    const drawModel = client.getDrawModel(bareModel);
    if (targetChannel === null && drawModel) {
        return handleAi8DrawGeneration(req, res, body, config, client, drawModel, bareModel, created);
    }

    const resolvedModel = await client.resolveModel(actualModel);
    
    // Construct a single message for image generation
    const messages = [{ role: "user", content: body.prompt }];
    const preparedMessages = await prepareMessages(messages, false, {
        mediaFetchTimeoutMs: config.mediaFetchTimeoutMs,
    });
    
    const sessionPrompt = resolveSessionPrompt(body, preparedMessages);
    let session = await client.createSession({
        model: resolvedModel.value,
        prompt: sessionPrompt.value,
        temperature: body.temperature,
    });

    if (sessionPrompt.value) {
        session = await client.updateSession(session, {
            prompt: sessionPrompt.value,
        });
    }

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    let content = "";
    let finalRecord = null;

    try {
        const streamResult = await client.streamChatCompletion(
            {
                files: preparedMessages.files,
                sessionId: session.id,
                signal: abortController.signal,
                text: preparedMessages.text,
                timeoutMs: STREAM_TIMEOUT_MS,
            },
            {
                onObject(record) {
                    finalRecord = record;
                    if (typeof record?.aiText === "string" && record.aiText) {
                        content = record.aiText;
                    }
                },
                onText(chunk) {
                    content += chunk;
                },
            }
        );

        const finalContent = resolveFinalContent(finalRecord || streamResult?.record, content);
        let images = extractAi8Images(finalContent);
        images = await resolveImagesToBase64(images, { timeoutMs: config.mediaFetchTimeoutMs });

        res.json(buildImageGeneration({ created, images }));
    } finally {
        if (config.ai8DeleteSessionAfterResponse) {
            scheduleSessionDeletion(
                client,
                session.id,
                abortController.signal.aborted ? "image_generation_abort" : "image_generation"
            );
        }
    }
}));

app.post("/v1/images/edits", asyncHandler(async (req, res) => {
    let body = req.body || {};
    let files = [];
    let drawImages = [];

    if (req.headers["content-type"]?.includes("multipart/form-data")) {
        const parts = await simpleMultipartParser(req);
        body = parts.fields;

        for (const [fieldName, filePart] of Object.entries(parts.files)) {
            if (!filePart) continue;
            const normalized = await normalizeAi8FileInput({
                data: filePart.data.toString("base64"),
                mimeType: filePart.mimeType,
                name: filePart.filename,
                prefix: fieldName
            });
            files.push(normalized);
            if (!/^mask(\[\])?$/i.test(fieldName)) {
                drawImages.push(normalized.data);
            }
        }
    } else {
        // Handle JSON case
        if (body.image) {
            const normalized = await contentPartToAi8File({ type: "input_image", data: body.image }, { prefix: "image" });
            files.push(normalized);
            drawImages.push(normalized.data);
        }
        if (body.mask) {
            files.push(await contentPartToAi8File({ type: "input_image", data: body.mask }, { prefix: "mask" }));
        }
    }

    const config = getConfig();
    const client = getClient();
    const created = Math.floor(Date.now() / 1000);

    const requestModel = String(body.model || config.ai8DefaultModel).trim();
    const resolved = await resolveTargetChannel(requestModel, config, client);
    const targetChannel = resolved.targetChannel;
    const actualModel = resolved.actualModel;
    if (config.blacklistedModels.includes(requestModel)) {
        throw createHttpError(403, `Model "${requestModel}" is blacklisted and cannot be used.`);
    }
    if (isBlacklisted(actualModel, config, resolved.targetChannel)) {
        throw createHttpError(403, `Model "${actualModel}" is blacklisted and cannot be used.`);
    }
    
    if (targetChannel) {
        throw createHttpError(400, "Native image edit proxying for custom channels is not supported yet.");
    }

    const editsBareModel = String(actualModel || "").replace(/【AI8直连】$/, "").trim();
    const editsDrawModel = client.getDrawModel(editsBareModel);
    if (editsDrawModel) {
        return handleAi8DrawEdit(req, res, body, drawImages, config, client, editsDrawModel, editsBareModel, created);
    }

    const resolvedModel = await client.resolveModel(actualModel);

    const preparedMessages = {
        files,
        text: body.prompt || "Edit this image per instructions.",
    };

    let session = await client.createSession({
        model: resolvedModel.value,
        temperature: body.temperature,
    });

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    let content = "";
    let finalRecord = null;

    try {
        const streamResult = await client.streamChatCompletion(
            {
                files: preparedMessages.files,
                sessionId: session.id,
                signal: abortController.signal,
                text: preparedMessages.text,
                timeoutMs: STREAM_TIMEOUT_MS,
            },
            {
                onObject(record) {
                    finalRecord = record;
                    if (typeof record?.aiText === "string" && record.aiText) {
                        content = record.aiText;
                    }
                },
                onText(chunk) {
                    content += chunk;
                },
            }
        );

        const finalContent = resolveFinalContent(finalRecord || streamResult?.record, content);
        let images = extractAi8Images(finalContent);
        images = await resolveImagesToBase64(images, { timeoutMs: config.mediaFetchTimeoutMs });

        res.json(buildImageGeneration({ created, images }));
    } finally {
        if (config.ai8DeleteSessionAfterResponse) {
            scheduleSessionDeletion(
                client,
                session.id,
                abortController.signal.aborted ? "image_edit_abort" : "image_edit"
            );
        }
    }
}));

// Speech-to-text is routed per channel: the request model identifies the
// channel either by its 【channel】 suffix (as shown in /v1/models) or by the
// bare model id, which is looked up in the aggregated pool.
app.post(["/v1/audio/transcriptions", "/audio/transcriptions"], asyncHandler(async (req, res) => {
    const config = getConfig();

    const contentType = String(req.headers["content-type"] || "");
    if (!contentType.toLowerCase().includes("multipart/form-data")) {
        throw createHttpError(
            400,
            "Only multipart/form-data transcription requests are supported (file/model/language fields)."
        );
    }

    const parts = await simpleMultipartParser(req);
    const files = parts.files || {};
    if (Object.keys(files).length === 0) {
        throw createHttpError(400, 'The "file" field with the audio payload is required.');
    }

    const requestModel = String(parts.fields?.model || "").trim();
    if (!requestModel) {
        throw createHttpError(
            400,
            'The "model" field is required, e.g. "whisper-large-v3-turbo【your-channel】". Model ids are listed in /v1/models.'
        );
    }

    const target = await resolveTranscriptionChannel(requestModel, config);
    if (!target) {
        throw createHttpError(
            404,
            `No enabled channel provides the transcription model "${requestModel}". ` +
            "Use the exact id from /v1/models (including the 【channel】 suffix)."
        );
    }
    if (!target.channel) {
        throw createHttpError(
            501,
            `Channel "${target.channelName}" does not expose an audio transcription endpoint. ` +
            "Add an OpenAI-compatible channel (e.g. Groq, new-api) and use its model id."
        );
    }

    const client = getAsrChannelClient(target.channel);
    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    const result = await client.transcribe({
        fields: { ...parts.fields, model: target.model },
        files,
        signal: abortController.signal,
    });

    if (abortController.signal.aborted) {
        res.end();
        return;
    }

    if (result.ok) {
        res.status(result.status);
        res.setHeader("content-type", result.contentType);
        res.send(result.body);
        return;
    }

    const failure = result.failure || {};
    logger.warn("ASR upstream failed", {
        status: failure.status,
        network: failure.network === true,
        channel: target.channelName,
        model: target.model,
        body: String(failure.body || "").slice(0, 300),
    });

    if (failure.network) {
        throw createHttpError(502, `ASR upstream request failed: ${failure.body}`);
    }

    res.status(failure.status || 502);
    res.setHeader("content-type", failure.contentType || "application/json");
    res.send(failure.body || "");
}));

app.use((error, req, res, next) => {
    const normalizedError = normalizeRequestError(error);
    const status = normalizedError.status;
    const message = normalizedError.message;

    logger[status >= 500 ? "error" : "warn"]("Request failed", {
        message,
        method: req.method,
        path: req.originalUrl,
        stack: status >= 500 ? error?.stack || null : null,
        status,
    });

    if (res.headersSent) {
        res.end();
        return;
    }

    res
        .status(status)
        .json(
            buildErrorPayload(
                status,
                message,
                status === 401 ? "authentication_error" : status >= 500 ? "server_error" : "invalid_request_error",
                normalizedError.code,
                normalizedError.details
            )
        );
});

const port = getConfig().port;
app.listen(port, "0.0.0.0", () => {
    logger.info("AI8 adapter listening", {
        adminUrl: "/admin",
        bind: `0.0.0.0:${port}`,
        port,
    });
    prewarmCaches();
});

async function handleStreamingChatCompletion(req, res, options) {
    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    const {
        client,
        completionId,
        created,
        deleteSessionAfterResponse,
        maxToken,
        model,
        preparedMessages,
        resolvedModel,
        sessionPrompt,
        streamIncludeUsage,
        temperature,
        thinking,
        toolMode = false,
    } = options;

    let finalRecord = null;
    let streamedContent = "";
    const markerParser = toolMode ? toolMarker.createToolStreamParser() : null;
    let toolCalls = [];

    res.status(200);
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    if (typeof res.socket?.setNoDelay === "function") {
        res.socket.setNoDelay(true);
    }
    if (typeof res.flushHeaders === "function") {
        res.flushHeaders();
    }

    // Track real writes so a heartbeat can keep the connection (and any front
    // proxy with an aggressive idle timeout) alive while AI8 is silent.
    const originalWrite = res.write.bind(res);
    let lastWriteAt = Date.now();
    res.write = function(chunk, ...rest) {
        lastWriteAt = Date.now();
        return originalWrite(chunk, ...rest);
    };

    writeSse(
        res,
        buildChatCompletionChunk({
            created,
            delta: {
                content: "",
                role: "assistant",
            },
            id: completionId,
            model,
        })
    );

    const heartbeat = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
            return;
        }
        if (Date.now() - lastWriteAt >= 2500) {
            res.write(": keep-alive\n\n");
            lastWriteAt = Date.now();
        }
    }, 1000);
    if (typeof heartbeat.unref === "function") {
        heartbeat.unref();
    }

    let sessionId = null;
    try {
        const session = await client.createSession({
            maxToken,
            model,
            prompt: sessionPrompt.value,
            resolvedModel,
            temperature,
        });
        sessionId = session?.id ?? null;
        if (sessionPrompt.value && sessionId !== null) {
            await client.updateSession(session, {
                prompt: sessionPrompt.value,
            });
        }
    } catch (error) {
        clearInterval(heartbeat);
        if (abortController.signal.aborted) {
            res.end();
            return;
        }
        logger.warn("AI8 stream session creation failed", {
            error: error?.message || String(error),
            model,
        });
        // The SSE head is already sent, so the real upstream failure has to
        // travel inside the stream; a bare end would leave the client with an
        // empty answer and no finish reason.
        if (!res.writableEnded) {
            res.write(buildSseErrorEvent(error, model));
            res.write("data: [DONE]\n\n");
            res.end();
        }
        return;
    }

    try {
        const streamResult = await client.streamChatCompletion(
            {
                files: preparedMessages.files,
                sessionId,
                signal: abortController.signal,
                text: preparedMessages.text,
                thinking,
                timeoutMs: STREAM_TIMEOUT_MS,
            },
            {
                onObject(record) {
                    finalRecord = record;
                },
                onReasoning(chunk) {
                    writeSse(
                        res,
                        buildChatCompletionChunk({
                            created,
                            delta: {
                                reasoning_content: chunk,
                            },
                            id: completionId,
                            model,
                        })
                    );
                },
                onText(chunk) {
                    if (markerParser) {
                        const parsed = markerParser.processChunk(chunk);
                        if (parsed.calls.length > 0) {
                            toolCalls = toolCalls.concat(parsed.calls);
                        }
                        if (!parsed.text) {
                            return;
                        }
                        chunk = parsed.text;
                    }
                    streamedContent += chunk;
                    writeSse(
                        res,
                        buildChatCompletionChunk({
                            created,
                            delta: {
                                content: chunk,
                            },
                            id: completionId,
                            model,
                        })
                    );
                },
            }
        );

        finalRecord = finalRecord || streamResult?.record || null;
    } catch (error) {
        clearInterval(heartbeat);
        if (deleteSessionAfterResponse && sessionId !== null) {
            scheduleSessionDeletion(
                client,
                sessionId,
                abortController.signal.aborted ? "stream_abort" : "stream_error"
            );
        }

        if (abortController.signal.aborted) {
            res.end();
            return;
        }

        // Headers are already sent, so rethrowing would just truncate the
        // stream (clients then only see "stream ended without a finish
        // reason") while the real upstream message stays in the log. Relay it
        // inside the stream instead.
        logger.warn("AI8 stream failed", {
            error: error?.message || String(error),
            model,
            status: error?.status,
        });
        if (!res.writableEnded) {
            res.write(buildSseErrorEvent(error, model));
            res.write("data: [DONE]\n\n");
            res.end();
        }
        return;
    }

    let finalContent = resolveFinalContent(finalRecord, streamedContent);
    if (markerParser) {
        const parsed = toolMarker.parseToolCallsFromText(finalContent);
        finalContent = parsed.text;
        for (const call of parsed.calls) {
            const alreadyEmitted = toolCalls.some(
                existing => existing.function.name === call.function.name && existing.function.arguments === call.function.arguments
            );
            if (!alreadyEmitted) {
                toolCalls.push(call);
            }
        }
    }
    const finalDelta = computeStreamFinalDelta(streamedContent, finalContent);
    if (finalDelta) {
        streamedContent += finalDelta;
        writeSse(
            res,
            buildChatCompletionChunk({
                created,
                delta: {
                    content: finalDelta,
                },
                id: completionId,
                model,
            })
        );
    }

    if (toolCalls.length > 0) {
        writeSse(
            res,
            buildChatCompletionChunk({
                created,
                delta: {
                    tool_calls: toolCalls,
                },
                id: completionId,
                model,
            })
        );
    }

    writeSse(
        res,
        buildChatCompletionChunk({
            created,
            delta: {},
            finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
            id: completionId,
            model,
        })
    );

    if (streamIncludeUsage) {
        writeSse(
            res,
            buildChatCompletionChunk({
                created,
                delta: {},
                finishReason: null,
                id: completionId,
                model,
                usage: normalizeUsage(finalRecord),
            })
        );
    }

    clearInterval(heartbeat);
    res.write("data: [DONE]\n\n");
    res.end();

    if (deleteSessionAfterResponse && sessionId !== null) {
        scheduleSessionDeletion(client, sessionId, "stream_response");
    }
}

function getGptAllClient() {
    const config = getConfig();
    const signature = JSON.stringify([
        config.gptallEnabled,
        config.gptallBaseUrl,
        config.gptallAuthToken,
        config.gptallCookie,
        config.gptallFingerprint,
        config.gptallDefaultModel,
        config.gptallRequestTimeoutMs,
        config.gptallDeleteGroupAfterResponse,
    ]);
    if (!gptallClientState.instance || gptallClientState.signature !== signature) {
        if (!config.gptallAuthToken) {
            throw createHttpError(502, "gpt-all channel is not configured: GPTALL_AUTH_TOKEN is missing.");
        }
        gptallClientState.instance = buildGptAllClient(config);
        gptallClientState.signature = signature;
    }
    return gptallClientState.instance;
}

function getFreeGptClient() {
    const config = getConfig();
    const signature = JSON.stringify([
        config.freegptEnabled,
        config.freegptBaseUrl,
        config.freegptUuid,
        config.freegptClientIp,
        config.freegptDefaultModel,
        config.freegptRequestTimeoutMs,
    ]);
    if (!freegptClientState.instance || freegptClientState.signature !== signature) {
        if (!config.freegptUuid) {
            throw createHttpError(502, "freegpt channel is not configured: FREEGPT_UUID is missing.");
        }
        freegptClientState.instance = buildFreeGptClient(config);
        freegptClientState.signature = signature;
    }
    return freegptClientState.instance;
}

async function handleFreeGptChatCompletion(req, res, model, body, config) {
    const freegptClient = getFreeGptClient();
    const created = Math.floor(Date.now() / 1000);
    const completionId = randomId("chatcmpl");
    const requestModel = String(body.model || model || config.freegptDefaultModel || "").trim();

    const preparedMessages = await prepareMessages(body.messages, false, {
        mediaFetchTimeoutMs: config.mediaFetchTimeoutMs,
    });

    const systemPrompt = String(preparedMessages.systemPrompt || "").trim();
    const promptParts = [];
    if (systemPrompt) {
        promptParts.push(`System prompt:\n${systemPrompt}`);
    }
    promptParts.push(preparedMessages.text);
    const prompt = promptParts.filter(Boolean).join("\n\n");

    const actualModel = String(model || requestModel).trim();
    const freegptResolvedModel = isChannelCustomModel(config, "freegpt", actualModel)
        ? { value: actualModel }
        : undefined;

    if (body.stream) {
        const abortController = new AbortController();
        req.on("close", () => abortController.abort());

        let streamedContent = "";

        res.status(200);
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        if (typeof res.flushHeaders === "function") {
            res.flushHeaders();
        }

        writeSse(
            res,
            buildChatCompletionChunk({
                created,
                delta: {
                    content: "",
                    role: "assistant",
                },
                id: completionId,
                model: requestModel,
            })
        );

        try {
            await freegptClient.streamChatCompletion(
                {
                    model: actualModel,
                    resolvedModel: freegptResolvedModel,
                    text: prompt,
                    signal: abortController.signal,
                    timeoutMs: STREAM_TIMEOUT_MS,
                },
                {
                    onText(chunk) {
                        streamedContent += chunk;
                        writeSse(
                            res,
                            buildChatCompletionChunk({
                                created,
                                delta: {
                                    content: chunk,
                                },
                                id: completionId,
                                model: requestModel,
                            })
                        );
                    },
                }
            );
        } catch (error) {
            if (abortController.signal.aborted) {
                res.end();
                return;
            }
            logger.warn("freegpt stream failed", {
                model: actualModel,
                status: error.status,
                error: error.message,
            });
            res.write(buildSseErrorEvent(error, requestModel));
            res.end();
            return;
        }

        if (!streamedContent) {
            logger.warn("freegpt returned an empty response", { model: actualModel });
            res.write(buildSseErrorEvent(new Error("freegpt returned an empty response."), requestModel));
            res.end();
            return;
        }

        writeSse(
            res,
            buildChatCompletionChunk({
                created,
                delta: {},
                finishReason: "stop",
                id: completionId,
                model: requestModel,
            })
        );

        if (body?.stream_options?.include_usage) {
            writeSse(
                res,
                buildChatCompletionChunk({
                    created,
                    delta: {},
                    finishReason: null,
                    id: completionId,
                    model: requestModel,
                    usage: normalizeUsage({ useTokens: streamedContent.length }),
                })
            );
        }

        res.write("data: [DONE]\n\n");
        res.end();
        return;
    }

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    let streamResult;
    try {
        streamResult = await freegptClient.streamChatCompletion(
            {
                model: actualModel,
                resolvedModel: freegptResolvedModel,
                text: prompt,
                signal: abortController.signal,
                timeoutMs: STREAM_TIMEOUT_MS,
            }
        );
    } catch (error) {
        if (abortController.signal.aborted) {
            throw createHttpError(499, "Request aborted.");
        }
        logger.warn("freegpt request failed", {
            model: actualModel,
            status: error.status,
            error: error.message,
        });
        throw error;
    }

    const finalContent = String(streamResult?.content || "").trim();
    if (!finalContent) {
        logger.warn("freegpt returned an empty response", { model: actualModel });
        throw createHttpError(502, "freegpt returned an empty response.");
    }
    const images = extractAi8Images(finalContent);

    res.json(
        buildChatCompletion({
            content: finalContent,
            created,
            id: completionId,
            images,
            metadata: buildAi8Metadata({
                imageCount: images.length,
                channel: "freegpt",
            }),
            model: requestModel,
            usage: normalizeUsage(streamResult?.record),
        })
    );
}

function getUnlimitedAiClient() {
    const config = getConfig();
    const signature = JSON.stringify([
        config.unlimitedaiBaseUrl,
        config.unlimitedaiCookies,
        config.unlimitedaiDefaultModel,
        config.unlimitedaiRequestTimeoutMs,
    ]);
    if (!unlimitedaiClientState.instance || unlimitedaiClientState.signature !== signature) {
        if (!Array.isArray(config.unlimitedaiCookies) || config.unlimitedaiCookies.length === 0) {
            throw createHttpError(
                502,
                "UnlimitedAI channel is not configured: paste a browser session cookie in the admin settings first."
            );
        }
        unlimitedaiClientState.instance = buildUnlimitedAiClient(config);
        unlimitedaiClientState.signature = signature;
    }
    return unlimitedaiClientState.instance;
}

const NATIVE_CHANNEL_NAMES = new Set([
    "AI8直连",
    "ai8",
    "gpt-all",
    "gptall",
    "freegpt",
    "lsshirtai",
    "lss",
    "unlimitedai",
]);

function splitChannelSuffix(modelId) {
    const match = /^(.*?)【(.*?)】$/.exec(String(modelId || "").trim());
    return match
        ? { model: match[1].trim(), channelName: match[2].trim() }
        : { model: String(modelId || "").trim(), channelName: "" };
}

/**
 * Finds the channel that should receive a transcription request. The model id
 * comes from /v1/models, so it may carry a 【channel】 suffix; bare ids are
 * resolved through the aggregated pool.
 */
async function resolveTranscriptionChannel(requestModel, config) {
    const { model, channelName } = splitChannelSuffix(requestModel);

    if (channelName) {
        const channel = (config.customChannels || []).find(
            candidate => candidate.name === channelName && candidate.enabled
        );
        if (channel) {
            return { channel, channelName: channel.name, model };
        }
        if (NATIVE_CHANNEL_NAMES.has(channelName)) {
            return { channel: null, channelName, model };
        }
        return null;
    }

    let models = [];
    try {
        models = await fetchAggregatedModels(getClient(), config, false, logger, false);
    } catch {
        models = [];
    }

    const entry = models.find(candidate => candidate.value === model || candidate.origId === model);
    if (!entry) {
        return null;
    }

    const channel = (config.customChannels || []).find(
        candidate => candidate.name === entry._source && candidate.enabled
    );
    if (!channel) {
        return { channel: null, channelName: String(entry._source || ""), model: entry.origId || model };
    }
    return { channel, channelName: channel.name, model: entry.origId || model };
}

function getAsrChannelClient(channel) {
    const keys = getChannelKeys(channel);
    const rotationEnabled = channel.keyRotationEnabled === true && keys.length > 1;
    const signature = JSON.stringify([channel.baseUrl, keys, rotationEnabled]);

    const cached = asrChannelClients.get(channel.name);
    if (cached && cached.signature === signature) {
        return cached.instance;
    }

    const instance = new AsrClient({
        baseUrl: channel.baseUrl,
        apiKeys: rotationEnabled ? keys : keys.slice(0, 1),
    });
    asrChannelClients.set(channel.name, { signature, instance });
    return instance;
}

async function handleUnlimitedAiChatCompletion(req, res, model, body, config) {
    const client = getUnlimitedAiClient();
    const created = Math.floor(Date.now() / 1000);
    const completionId = randomId("chatcmpl");
    const requestModel = String(body.model || model || config.unlimitedaiDefaultModel || "").trim();
    const actualModel = String(model || requestModel || config.unlimitedaiDefaultModel || "chat-model").trim();
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (messages.length === 0) {
        throw createHttpError(400, "messages must be a non-empty array.");
    }

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    if (body.stream) {
        let streamedContent = "";

        res.status(200);
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        if (typeof res.flushHeaders === "function") {
            res.flushHeaders();
        }

        writeSse(
            res,
            buildChatCompletionChunk({
                created,
                delta: { content: "", role: "assistant" },
                id: completionId,
                model: requestModel,
            })
        );

        try {
            await client.streamChatCompletion(
                {
                    messages,
                    model: actualModel,
                    signal: abortController.signal,
                    timeoutMs: STREAM_TIMEOUT_MS,
                },
                {
                    onText(chunk) {
                        streamedContent += chunk;
                        writeSse(
                            res,
                            buildChatCompletionChunk({
                                created,
                                delta: { content: chunk },
                                id: completionId,
                                model: requestModel,
                            })
                        );
                    },
                    onReasoning(chunk) {
                        writeSse(
                            res,
                            buildChatCompletionChunk({
                                created,
                                delta: { reasoning_content: chunk },
                                id: completionId,
                                model: requestModel,
                            })
                        );
                    },
                }
            );
        } catch (error) {
            if (abortController.signal.aborted) {
                res.end();
                return;
            }
            logger.warn("UnlimitedAI stream failed", {
                model: actualModel,
                status: error.status,
                error: error.message,
            });
            res.write(buildSseErrorEvent(error, requestModel));
            res.write("data: [DONE]\n\n");
            res.end();
            return;
        }

        writeSse(
            res,
            buildChatCompletionChunk({
                created,
                delta: {},
                finishReason: "stop",
                id: completionId,
                model: requestModel,
            })
        );

        if (body?.stream_options?.include_usage) {
            writeSse(
                res,
                buildChatCompletionChunk({
                    created,
                    delta: {},
                    finishReason: null,
                    id: completionId,
                    model: requestModel,
                    usage: normalizeUsage({ useTokens: streamedContent.length }),
                })
            );
        }

        res.write("data: [DONE]\n\n");
        res.end();
        return;
    }

    let result;
    try {
        result = await client.streamChatCompletion({
            messages,
            model: actualModel,
            signal: abortController.signal,
            timeoutMs: STREAM_TIMEOUT_MS,
        });
    } catch (error) {
        if (abortController.signal.aborted) {
            throw createHttpError(499, "Request aborted.");
        }
        logger.warn("UnlimitedAI request failed", {
            model: actualModel,
            status: error.status,
            error: error.message,
        });
        throw error;
    }

    const content = String(result?.text || "").trim();
    if (!content) {
        logger.warn("UnlimitedAI returned an empty response", { model: actualModel });
        throw createHttpError(502, "UnlimitedAI returned an empty response.");
    }
    const images = extractAi8Images(content);

    res.json(
        buildChatCompletion({
            content,
            created,
            id: completionId,
            images,
            metadata: buildAi8Metadata({
                channel: UNLIMITAI_CHANNEL_NAME,
                imageCount: images.length,
            }),
            model: requestModel,
            reasoningContent: result?.reasoning || null,
            usage: normalizeUsage({ useTokens: content.length }),
        })
    );
}

async function handleLssChatCompletion(req, res, model, body, config) {
    const lssClient = getLssClient();
    const created = Math.floor(Date.now() / 1000);
    const completionId = randomId("chatcmpl");
    const requestModel = String(body.model || model || config.lsshirtaiDefaultModel || "").trim();
    const requestedLssModel = String(model || config.lsshirtaiDefaultModel || "").trim();
    let resolvedModel;
    if (isChannelCustomModel(config, "lsshirtai", requestedLssModel)) {
        // Manually added models are not in the upstream template; skip the
        // catalog lookup and the chat-model filter for them.
        resolvedModel = { value: requestedLssModel };
    } else {
        resolvedModel = await lssClient.resolveModel(requestedLssModel);
        if (!isLssChatModel(resolvedModel)) {
            throw createHttpError(400, `Model "${resolvedModel.value}" is not a lsshirtai text chat model.`);
        }
    }

    // Tools are intentionally not matched for this channel. Claude Code will
    // receive plain assistant text, and any incoming tool definitions are
    // ignored rather than forwarded upstream.
    const preparedMessages = await prepareMessages(body.messages, false, {
        injectSystemPromptOnReuse: false,
        mediaFetchTimeoutMs: config.mediaFetchTimeoutMs,
    });
    const sessionPrompt = resolveSessionPrompt(body, preparedMessages);
    const thinking = resolveThinking(req, body, false);
    const maxToken = resolveSessionMaxToken(body.max_tokens, config);
    const deleteSessionAfterResponse = config.lsshirtaiDeleteSessionAfterResponse !== false;

    if (body.stream) {
        await handleStreamingChatCompletion(req, res, {
            client: lssClient,
            completionId,
            created,
            deleteSessionAfterResponse,
            maxToken,
            model: resolvedModel.value,
            preparedMessages,
            resolvedModel,
            sessionPrompt,
            streamIncludeUsage: Boolean(body?.stream_options?.include_usage),
            temperature: body.temperature,
            thinking,
            toolMode: false,
        });
        return;
    }

    let session = await lssClient.createSession({
        maxToken,
        model: resolvedModel.value,
        prompt: sessionPrompt.value,
        resolvedModel,
        temperature: body.temperature,
    });

    if (sessionPrompt.value) {
        session = await lssClient.updateSession(session, {
            prompt: sessionPrompt.value,
        });
    }

    res.setHeader("x-lsshirtai-session-id", String(session.id));
    res.setHeader("x-lsshirtai-session-prompt-source", String(sessionPrompt.source || "none"));
    res.setHeader("x-lsshirtai-session-prompt-present", sessionPrompt.value ? "true" : "false");

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    let content = "";
    let finalRecord = null;
    let reasoningContent = "";

    try {
        const streamResult = await lssClient.streamChatCompletion(
            {
                files: preparedMessages.files,
                sessionId: session.id,
                signal: abortController.signal,
                text: preparedMessages.text,
                thinking,
                timeoutMs: STREAM_TIMEOUT_MS,
            },
            {
                onObject(record) {
                    finalRecord = record;
                    if (typeof record?.aiText === "string" && record.aiText) {
                        content = record.aiText;
                    }
                },
                onReasoning(chunk) {
                    reasoningContent += chunk;
                },
                onText(chunk) {
                    content += chunk;
                },
            }
        );

        if (streamResult?.taskId) {
            res.setHeader("x-lsshirtai-task-id", String(streamResult.taskId));
        }

        const finalContent = resolveFinalContent(finalRecord || streamResult?.record, content);
        const images = extractAi8Images(finalContent);
        if (images.length > 0) {
            res.setHeader("x-lsshirtai-image-count", String(images.length));
        }

        res.json(
            buildChatCompletion({
                content: finalContent,
                created,
                id: completionId,
                images,
                metadata: buildAi8Metadata({
                    channel: "lsshirtai",
                    imageCount: images.length,
                    sessionId: session.id,
                    taskId: streamResult?.taskId || null,
                }),
                model: requestModel,
                reasoningContent: reasoningContent || finalRecord?.reasoning_content || null,
                usage: normalizeUsage(finalRecord || streamResult?.record),
            })
        );
    } finally {
        if (deleteSessionAfterResponse) {
            scheduleSessionDeletion(
                lssClient,
                session.id,
                abortController.signal.aborted ? "non_stream_abort" : "non_stream_response"
            );
        }
    }
}

function getLssClient() {
    const config = getConfig();
    const signature = JSON.stringify([
        config.lsshirtaiBaseUrl,
        config.lsshirtaiAuthToken,
        config.lsshirtaiDefaultModel,
        config.lsshirtaiRequestTimeoutMs,
        config.lsshirtaiXAppVersion,
    ]);
    if (!lssClientState.instance || lssClientState.signature !== signature) {
        if (!config.lsshirtaiAuthToken) {
            throw createHttpError(502, "lsshirtai channel is not configured: LSSHIRTAI_AUTH_TOKEN is missing.");
        }
        lssClientState.instance = buildLssClient(config);
        lssClientState.signature = signature;
    }
    return lssClientState.instance;
}

async function handleGptAllChatCompletion(req, res, model, body, config, resolvedToolSupported = null) {
    const gptallClient = getGptAllClient();
    const created = Math.floor(Date.now() / 1000);
    const completionId = randomId("chatcmpl");
    const requestModel = String(body.model || model || config.gptallDefaultModel || "").trim();
    const gptallModelName = actualModelForGptAll(model);
    const gptallResolvedModel = isChannelCustomModel(config, "gptall", gptallModelName)
        ? { value: gptallModelName }
        : undefined;

    const requestedTools = Array.isArray(body.tools) ? body.tools.filter(Boolean) : [];
    const toolSupported = resolvedToolSupported === true;
    const toolMode = requestedTools.length > 0 && toolSupported;

    const preparedMessages = await prepareMessages(body.messages, false, {
        mediaFetchTimeoutMs: config.mediaFetchTimeoutMs,
    });

    const systemPrompt = String(preparedMessages.systemPrompt || "").trim();
    const promptParts = [];
    if (systemPrompt) {
        promptParts.push(`System prompt:\n${systemPrompt}`);
    }
    promptParts.push(preparedMessages.text);
    if (toolMode) {
        const instruction = toolMarker.buildToolInstructionBlock(requestedTools);
        if (instruction) {
            promptParts.push(instruction);
            const hasToolResults = Array.isArray(body.messages) && body.messages.some(message => message?.role === "tool");
            if (hasToolResults) {
                promptParts.push("此前工具调用的结果已经包含在对话历史中，请直接依据这些结果回答用户，不要重复调用已经执行过的工具。");
            }
        }
    }
    const prompt = promptParts.filter(Boolean).join("\n\n");

    if (body.stream) {
        const abortController = new AbortController();
        req.on("close", () => abortController.abort());

        let finalRecord = null;
        let streamedContent = "";
        const markerParser = toolMode ? toolMarker.createToolStreamParser() : null;
        let toolCalls = [];

        res.status(200);
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        if (typeof res.flushHeaders === "function") {
            res.flushHeaders();
        }

        writeSse(
            res,
            buildChatCompletionChunk({
                created,
                delta: {
                    content: "",
                    role: "assistant",
                },
                id: completionId,
                model: requestModel,
            })
        );

        try {
            const streamResult = await gptallClient.streamChatCompletion(
                {
                    model: gptallModelName,
                    resolvedModel: gptallResolvedModel,
                    text: prompt,
                    signal: abortController.signal,
                    timeoutMs: STREAM_TIMEOUT_MS,
                },
                {
                    onObject(record) {
                        finalRecord = record;
                    },
                    onText(chunk) {
                        if (markerParser) {
                            const parsed = markerParser.processChunk(chunk);
                            if (parsed.calls.length > 0) {
                                toolCalls = toolCalls.concat(parsed.calls);
                            }
                            if (!parsed.text) {
                                return;
                            }
                            chunk = parsed.text;
                        }
                        streamedContent += chunk;
                        writeSse(
                            res,
                            buildChatCompletionChunk({
                                created,
                                delta: {
                                    content: chunk,
                                },
                                id: completionId,
                                model: requestModel,
                            })
                        );
                    },
                }
            );
            finalRecord = finalRecord || streamResult?.record || null;
        } catch (error) {
            if (abortController.signal.aborted) {
                res.end();
                return;
            }
            res.write(buildSseErrorEvent(error, requestModel));
            res.end();
            return;
        }

        const failureInfo = gptAllFailureInfo(finalRecord);
        if (failureInfo) {
            res.write(buildSseErrorEvent(new Error(failureInfo.message), requestModel));
            res.end();
            return;
        }

        let finalContent = resolveFinalContent(finalRecord, streamedContent);
        if (!finalContent && !finalRecord) {
            res.write(buildSseErrorEvent(new Error("gpt-all returned an empty response."), requestModel));
            res.end();
            return;
        }
        if (markerParser) {
            const recordText =
                typeof finalRecord?.text === "string" && finalRecord.text
                    ? finalRecord.text
                    : typeof finalRecord?.content === "string" && finalRecord.content
                        ? finalRecord.content
                        : "";
            const parsed = toolMarker.parseToolCallsFromText(recordText || finalContent);
            if (recordText) {
                finalContent = parsed.text;
            }
            for (const call of parsed.calls) {
                const alreadyEmitted = toolCalls.some(
                    existing => existing.function.name === call.function.name && existing.function.arguments === call.function.arguments
                );
                if (!alreadyEmitted) {
                    toolCalls.push(call);
                }
            }
        }
        const finalDelta = computeStreamFinalDelta(streamedContent, finalContent);
        if (finalDelta) {
            streamedContent += finalDelta;
            writeSse(
                res,
                buildChatCompletionChunk({
                    created,
                    delta: {
                        content: finalDelta,
                    },
                    id: completionId,
                    model: requestModel,
                })
            );
        }

        if (toolCalls.length > 0) {
            writeSse(
                res,
                buildChatCompletionChunk({
                    created,
                    delta: {
                        tool_calls: toolCalls,
                    },
                    id: completionId,
                    model: requestModel,
                })
            );
        }

        writeSse(
            res,
            buildChatCompletionChunk({
                created,
                delta: {},
                finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
                id: completionId,
                model: requestModel,
            })
        );

        if (body?.stream_options?.include_usage) {
            writeSse(
                res,
                buildChatCompletionChunk({
                    created,
                    delta: {},
                    finishReason: null,
                    id: completionId,
                    model: requestModel,
                    usage: normalizeUsage({ useTokens: finalRecord?.totalTokens }),
                })
            );
        }

        res.write("data: [DONE]\n\n");
        res.end();
        return;
    }

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    let content = "";
    let finalRecord = null;

const streamResult = await gptallClient.streamChatCompletion(
            {
                model: gptallModelName,
                resolvedModel: gptallResolvedModel,
                text: prompt,
                signal: abortController.signal,
                timeoutMs: STREAM_TIMEOUT_MS,
            },
        {
            onObject(record) {
                finalRecord = record;
                if (typeof record?.content === "string" && record.content) {
                    content = record.content;
                }
            },
            onText(chunk) {
                content += chunk;
            },
        }
    );
    finalRecord = finalRecord || streamResult?.record || null;

    const failureInfo = gptAllFailureInfo(finalRecord);
    if (failureInfo) {
        throw createHttpError(502, failureInfo.message);
    }

    let finalContent = resolveFinalContent(finalRecord, content);
    if (!finalContent && !finalRecord) {
        throw createHttpError(502, "gpt-all returned an empty response.");
    }
    let toolCalls = null;
    if (toolMode) {
        const parsed = toolMarker.parseToolCallsFromText(finalContent);
        finalContent = parsed.text;
        if (parsed.calls.length > 0) {
            toolCalls = parsed.calls;
        }
    }
    if (streamResult?.chatId) {
        res.setHeader("x-gptall-chat-id", String(streamResult.chatId));
    }
    if (streamResult?.groupId) {
        res.setHeader("x-gptall-group-id", String(streamResult.groupId));
    }
    const images = extractAi8Images(finalContent);

    res.json(
        buildChatCompletion({
            content: finalContent,
            created,
            id: completionId,
            images,
            metadata: buildAi8Metadata({
                imageCount: images.length,
                ...(streamResult?.chatId ? { session_id: streamResult.chatId } : {}),
                ...(streamResult?.groupId ? { gptall_group_id: streamResult.groupId } : {}),
            }),
            model: requestModel,
            reasoningContent: finalRecord?.reasoning_content || null,
            toolCalls,
            usage: normalizeUsage({ useTokens: finalRecord?.totalTokens }),
        })
    );
}

function actualModelForGptAll(model) {
    return String(model || "").trim();
}

function gptAllFailureInfo(record) {
    if (!record || typeof record !== "object") {
        return null;
    }
    const reason = String(record.finishReason || record.finish_reason || "");
    if (reason === "fallback_failed") {
        const message = String(
            record.fallbackReasonText ||
            record.fallbackNotice ||
            record.fallback_reason_text ||
            record.fallback_notice ||
            ""
        );
        return {
            message: message || "gpt-all upstream request failed.",
        };
    }
    return null;
}

function buildSseErrorEvent(error, model) {
    // Keep this frame error-only: SSE consumers that validate chunks against
    // the OpenAI schema (e.g. Cherry Studio's AI SDK) strip unknown keys from
    // a `choices` frame, which would swallow the message below. An error-only
    // frame is recognized as a stream error and surfaces the message verbatim.
    const detail = error?.message || "Upstream request failed.";
    void model;
    return `data: ${JSON.stringify({
        error: {
            message: `上游异常：${detail}`,
        },
    })}\n\n`;
}

async function prepareMessages(messages, reuseSession, options = {}) {
    if (!Array.isArray(messages) || messages.length === 0) {
        throw createHttpError(400, "messages must be a non-empty array.");
    }

    const normalized = (await Promise.all(messages.map((message, index) => normalizeMessage(message, index, options)))).filter(
        hasMessagePayload
    );
    const {
        assistantPrompt,
        conversation,
        systemPrompt,
    } = splitPreparedMessages(normalized, renderMessageText);
    if (conversation.length === 0) {
        throw createHttpError(400, "At least one non-system message is required.");
    }

    const lastUserMessage = [...conversation].reverse().find(message => message.role === "user");
    if (!lastUserMessage) {
        throw createHttpError(400, "At least one user message is required.");
    }

    const currentUserText = buildCurrentUserPrompt(lastUserMessage);
    if (reuseSession) {
        return {
            assistantPrompt,
            files: lastUserMessage.files,
            systemPrompt,
            text: options.injectSystemPromptOnReuse ? mergeSystemPromptIntoText(systemPrompt, currentUserText) : currentUserText,
        };
    }

    if (conversation.length === 1 && conversation[0].role === "user") {
        return {
            assistantPrompt,
            files: conversation[0].files,
            systemPrompt,
            text: buildCurrentUserPrompt(conversation[0]),
        };
    }

    const transcript = conversation
        .map(message => `${mapRoleLabel(message.role)}:\n${renderMessageText(message)}`)
        .join("\n\n");

    return {
        assistantPrompt,
        files: lastUserMessage.files,
        systemPrompt,
        text: [
            "Use the transcript below as conversation context and answer the final user message naturally.",
            "",
            transcript,
        ].join("\n"),
    };
}

async function normalizeMessage(message, index, options = {}) {
    if (!message || typeof message !== "object") {
        throw createHttpError(400, `messages[${index}] must be an object.`);
    }

    const role = String(message.role || "").trim();
    if (!role) {
        throw createHttpError(400, `messages[${index}].role is required.`);
    }

    const normalizedContent = await normalizeContent(message.content, index, options);

    return {
        files: normalizedContent.files,
        role,
        text: normalizedContent.text,
    };
}

async function normalizeContent(content, index, options = {}) {
    if (typeof content === "string") {
        return {
            files: [],
            text: content.trim(),
        };
    }

    if (content === null || content === undefined) {
        return {
            files: [],
            text: "",
        };
    }

    if (!Array.isArray(content)) {
        throw createHttpError(400, `messages[${index}].content must be a string or an array.`);
    }

    const files = [];
    const parts = [];

    for (let partIndex = 0; partIndex < content.length; partIndex += 1) {
        const part = content[partIndex];
        if (typeof part === "string") {
            parts.push(part);
            continue;
        }

        if (!part || typeof part !== "object") {
            throw createHttpError(400, `messages[${index}] contains an invalid content part.`);
        }

        if (part.type === "text" || part.type === "input_text") {
            parts.push(String(part.text || "").trim());
            continue;
        }

        if (["image_url", "input_image", "input_file"].includes(part.type)) {
            try {
                files.push(
                    await contentPartToAi8File(part, {
                        messageIndex: index,
                        partIndex,
                        timeoutMs: options.mediaFetchTimeoutMs,
                    })
                );
            } catch (error) {
                throw createHttpError(400, `messages[${index}] ${error.message}`);
            }
            continue;
        }

        throw createHttpError(400, `Unsupported content type: ${part.type || "unknown"}`);
    }

    return {
        files,
        text: parts.filter(Boolean).join("\n").trim(),
    };
}

const jsonBodyParserCache = new Map();

function dynamicJsonBodyParser(req, res, next) {
    const limit = getConfig().requestBodyLimit || "50mb";
    let parser = jsonBodyParserCache.get(limit);
    if (!parser) {
        parser = express.json({ limit });
        jsonBodyParserCache.set(limit, parser);
    }
    return parser(req, res, next);
}

function requestLoggerMiddleware(req, res, next) {
    const startedAt = Date.now();
    res.on("finish", () => {
        if (req.path === "/admin/api/logs") {
            return;
        }

        const durationMs = Date.now() - startedAt;
        const threshold = getConfig().logSlowThresholdMs;
        if (threshold > 0 && durationMs < threshold && res.statusCode < 400) {
            return;
        }

        logger.info("HTTP request", {
            duration_ms: durationMs,
            ip: extractRequestIp(req),
            method: req.method,
            path: req.originalUrl,
            status: res.statusCode,
        });
    });
    next();
}

function buildRuntimeSnapshot(req) {
    const config = getConfig();
    const baseUrlCandidates = buildBaseUrlCandidates(req, config);
    const preferredBaseUrl = baseUrlCandidates[0] || "";
    const localAddresses = listLocalIpv4Addresses();

    return {
        adapter: {
            name: APP_NAME,
            pid: process.pid,
            started_at: STARTED_AT.toISOString(),
            uptime_seconds: Math.round(process.uptime()),
            version: packageJson.version,
            node_version: process.version,
        },
        auth: {
            admin_mode: configStore.getAdminAuthMode(),
            api_key_count: config.apiKeys.length,
            local_api_protected: config.apiKeys.length > 0,
            upstream_ready: Boolean(config.ai8AuthToken),
            gptall_ready: Boolean(config.gptallAuthToken) && config.gptallEnabled !== false,
            freegpt_ready: Boolean(config.freegptUuid) && config.freegptEnabled !== false,
            lsshirtai_ready: Boolean(config.lsshirtaiAuthToken) && config.lsshirtaiEnabled === true,
            unlimitedai_ready:
                Array.isArray(config.unlimitedaiCookies) &&
                config.unlimitedaiCookies.length > 0 &&
                config.unlimitedaiEnabled === true,
        },
        config: {
            ai8_base_url: config.ai8BaseUrl,
            ai8_delete_session_after_response: config.ai8DeleteSessionAfterResponse,
            ai8_default_model: toDisplayModelId(config.ai8DefaultModel),
            ai8_request_timeout_ms: config.ai8RequestTimeoutMs,
            ai8_reuse_session_inject_system_prompt: config.ai8ReuseSessionInjectSystemPrompt,
            ai8_use_shared_session: config.ai8UseSharedSession,
            ai8_shared_session_id: config.ai8SharedSessionId,
            media_fetch_timeout_ms: config.mediaFetchTimeoutMs,
            public_base_url: config.publicBaseUrl,
            request_body_limit: config.requestBodyLimit,
            x_app_version: config.ai8XAppVersion,
            gptall_enabled: config.gptallEnabled ?? false,
            gptall_base_url: config.gptallBaseUrl,
            gptall_default_model: config.gptallDefaultModel,
            freegpt_configured: Boolean(config.freegptUuid),
            freegpt_enabled: config.freegptEnabled ?? false,
            freegpt_base_url: config.freegptBaseUrl,
            freegpt_default_model: config.freegptDefaultModel,
            lsshirtai_configured: Boolean(config.lsshirtaiAuthToken),
            lsshirtai_enabled: config.lsshirtaiEnabled ?? false,
            lsshirtai_base_url: config.lsshirtaiBaseUrl,
            lsshirtai_default_model: config.lsshirtaiDefaultModel,
        },
        network: {
            base_url_candidates: baseUrlCandidates,
            hostname: os.hostname(),
            ipv4_candidates: localAddresses,
            openai_base_url: preferredBaseUrl ? `${preferredBaseUrl}/v1` : "",
            preferred_base_url: preferredBaseUrl,
        },
        paths: {
            config_store: configStore.getStorePath(),
            log_file: logger.getLogPath(),
        },
    };
}

function buildEffectiveConfigSummary(config) {
    return {
        admin_auth_mode: configStore.getAdminAuthMode(),
        ai8_auth_configured: Boolean(config.ai8AuthToken),
        ai8_base_url: config.ai8BaseUrl,
        ai8_delete_session_after_response: config.ai8DeleteSessionAfterResponse,
        ai8_default_model: toDisplayModelId(config.ai8DefaultModel),
        ai8_request_timeout_ms: config.ai8RequestTimeoutMs,
        ai8_reuse_session_inject_system_prompt: config.ai8ReuseSessionInjectSystemPrompt,
        ai8_use_shared_session: config.ai8UseSharedSession,
        ai8_shared_session_id: config.ai8SharedSessionId,
        api_key_count: config.apiKeys.length,
        config_store: configStore.getStorePath(),
        log_file: logger.getLogPath(),
        media_fetch_timeout_ms: config.mediaFetchTimeoutMs,
        port: config.port,
        public_base_url: config.publicBaseUrl,
        request_body_limit: config.requestBodyLimit,
        x_app_version: config.ai8XAppVersion,
        gptall_configured: Boolean(config.gptallAuthToken),
        gptall_enabled: config.gptallEnabled ?? false,
        gptall_base_url: config.gptallBaseUrl,
        gptall_default_model: config.gptallDefaultModel,
        lsshirtai_configured: Boolean(config.lsshirtaiAuthToken),
        lsshirtai_enabled: config.lsshirtaiEnabled ?? false,
        lsshirtai_base_url: config.lsshirtaiBaseUrl,
        lsshirtai_default_model: config.lsshirtaiDefaultModel,
        unlimitedai_configured: Array.isArray(config.unlimitedaiCookies) && config.unlimitedaiCookies.length > 0,
        unlimitedai_enabled: config.unlimitedaiEnabled ?? false,
        unlimitedai_base_url: config.unlimitedaiBaseUrl,
        unlimitedai_default_model: config.unlimitedaiDefaultModel,
    };
}

function buildBaseUrlCandidates(req, config) {
    const candidates = [];
    const port = config.port;

    addCandidate(candidates, normalizeBaseUrl(config.publicBaseUrl));

    const forwardedProto = getForwardedValue(req.headers["x-forwarded-proto"]);
    const forwardedHost = getForwardedValue(req.headers["x-forwarded-host"]);
    const host = forwardedHost || String(req.get("host") || "").trim();
    const protocol = forwardedProto || String(req.protocol || "http").trim() || "http";
    if (host) {
        addCandidate(candidates, `${protocol}://${host}`);
    }

    addCandidate(candidates, `http://127.0.0.1:${port}`);
    addCandidate(candidates, `http://localhost:${port}`);

    for (const address of listLocalIpv4Addresses()) {
        addCandidate(candidates, `http://${address}:${port}`);
    }

    return candidates;
}

function addCandidate(list, value) {
    const normalized = normalizeBaseUrl(value);
    if (!normalized || list.includes(normalized)) {
        return;
    }

    list.push(normalized);
}

function normalizeBaseUrl(value) {
    return String(value || "").trim().replace(/\/+$/, "");
}

function listLocalIpv4Addresses() {
    const networkInterfaces = os.networkInterfaces();
    const addresses = [];

    for (const entries of Object.values(networkInterfaces)) {
        if (!Array.isArray(entries)) {
            continue;
        }

        for (const entry of entries) {
            if (!entry || entry.internal || entry.family !== "IPv4") {
                continue;
            }

            if (!addresses.includes(entry.address)) {
                addresses.push(entry.address);
            }
        }
    }

    return addresses;
}

function getForwardedValue(headerValue) {
    return String(headerValue || "")
        .split(",")
        .map(item => item.trim())
        .find(Boolean) || "";
}

function getConfig() {
    return configStore.getConfig();
}

function getClient(options = {}) {
    const config = getConfig();
    if (!config.ai8AuthToken) {
        if (options.optional) {
            return null;
        }

        throw createHttpError(503, "AI8 upstream token is not configured. Open /admin and save AI8_AUTH_TOKEN first.");
    }

    const signature = JSON.stringify({
        ai8AuthToken: config.ai8AuthToken,
        ai8BaseUrl: config.ai8BaseUrl,
        ai8DefaultModel: config.ai8DefaultModel,
        ai8RequestTimeoutMs: config.ai8RequestTimeoutMs,
        ai8XAppVersion: config.ai8XAppVersion,
        ai8ProxyUrl: config.ai8ProxyUrl,
    });

    if (!clientState.instance || clientState.signature !== signature) {
        clientState.instance = new AI8Client({
            authToken: config.ai8AuthToken,
            baseUrl: config.ai8BaseUrl,
            defaultModel: config.ai8DefaultModel,
            requestTimeoutMs: config.ai8RequestTimeoutMs,
            xAppVersion: config.ai8XAppVersion,
            proxyUrl: config.ai8ProxyUrl,
        });
        clientState.signature = signature;

        logger.info("AI8 client refreshed", {
            ai8BaseUrl: config.ai8BaseUrl,
            ai8DefaultModel: config.ai8DefaultModel,
            requestTimeoutMs: config.ai8RequestTimeoutMs,
        });
    }

    return clientState.instance;
}

function invalidateClient() {
    clientState.instance = null;
    clientState.signature = "";
}

function prewarmCaches() {
    try {
        const config = getConfig();
        if (!config.ai8AuthToken) {
            return;
        }
        const client = getClient();
        Promise.allSettled([
            fetchAggregatedModels(client, config, false, logger, false),
            client.fetchTemplate().catch(() => null),
        ]).then(results => {
            results.forEach(result => {
                if (result.status === "rejected" && logger) {
                    logger.warn("Cache prewarm failed", { error: String(result.reason) });
                }
            });
        });
    } catch (error) {
        if (logger) logger.warn("Cache prewarm skipped", { error: String(error) });
    }
}

function announceAdminAccess(reason) {
    if (configStore.getAdminAuthMode() !== "generated_token") {
        return;
    }

    const generatedToken = configStore.getAdminTokens()[0] || "";
    if (!generatedToken) {
        return;
    }

    logger.warn("Admin console is protected by a generated temporary token", {
        adminUrl: "/admin",
        reason,
        token: generatedToken,
    });
}

function requireAdminAuth(req, res, next) {
    const adminTokens = configStore.getAdminTokens();
    const candidate = extractAdminToken(req);

    if (candidate && adminTokens.includes(candidate)) {
        return next();
    }

    res
        .status(401)
        .json(
            buildErrorPayload(
                401,
                "A valid admin token is required. Use ADMIN_TOKEN, one of API_KEYS, or the generated startup token.",
                "authentication_error"
            )
        );
}

function requireLocalApiAuth(req, res, next) {
    const apiKeys = getConfig().apiKeys;
    if (!Array.isArray(apiKeys) || apiKeys.length === 0) {
        return next();
    }

    const candidate = extractLocalApiToken(req);
    if (candidate && apiKeys.includes(candidate)) {
        return next();
    }

    res.status(401).json(buildErrorPayload(401, "A valid local API key is required.", "authentication_error"));
}

function extractAdminToken(req) {
    const bearerToken = extractBearerToken(req.headers.authorization);
    const headerToken = String(req.headers["x-admin-token"] || "").trim();
    const queryToken = String(req.query.token || req.query.admin_token || "").trim();

    return bearerToken || headerToken || queryToken;
}

function extractLocalApiToken(req) {
    const bearerToken = extractBearerToken(req.headers.authorization);
    const headerToken = String(req.headers["x-api-key"] || "").trim();
    const queryToken = String(req.query.key || req.query.api_key || "").trim();

    return bearerToken || headerToken || queryToken;
}

function extractBearerToken(authorizationHeader) {
    const authorization = String(authorizationHeader || "");
    if (!authorization.toLowerCase().startsWith("bearer ")) {
        return "";
    }

    return authorization.slice(7).trim();
}

function extractRequestIp(req) {
    return getForwardedValue(req.headers["x-forwarded-for"]) || req.ip || "";
}

function extractSessionId(req, body, fallbackSessionId = null) {
    const fromHeader = req.headers["x-ai8-session-id"];
    const fromMetadata = body?.metadata?.ai8_session_id;
    const candidate = fromHeader ?? fromMetadata ?? body?.ai8_session_id ?? fallbackSessionId;

    if (candidate === undefined || candidate === null || candidate === "") {
        return null;
    }

    const numericCandidate = Number(candidate);
    if (Number.isFinite(numericCandidate)) {
        return numericCandidate;
    }

    throw createHttpError(400, "x-ai8-session-id must be numeric.");
}

function resolveThinking(req, body, fallback) {
    const headerValue = req.headers["x-ai8-thinking"];
    if (headerValue !== undefined) {
        return parseBoolean(headerValue, fallback);
    }

    if (body?.metadata && Object.prototype.hasOwnProperty.call(body.metadata, "ai8_thinking")) {
        return Boolean(body.metadata.ai8_thinking);
    }

    return fallback;
}

function writeSse(res, payload) {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function mapRoleLabel(role) {
    switch (role) {
        case "assistant":
            return "Assistant";
        case "tool":
            return "Tool";
        case "user":
            return "User";
        default:
            return "System";
    }
}

function hasMessagePayload(message) {
    return Boolean(message?.text) || (Array.isArray(message?.files) && message.files.length > 0);
}

function renderMessageText(message) {
    const parts = [];
    if (message?.text) {
        parts.push(message.text);
    }

    const attachmentNote = buildAttachmentNote(message?.files);
    if (attachmentNote) {
        parts.push(attachmentNote);
    }

    return parts.filter(Boolean).join("\n").trim();
}

function buildCurrentUserPrompt(message) {
    const rendered = renderMessageText(message);
    if (rendered) {
        return rendered;
    }

    if (Array.isArray(message?.files) && message.files.length > 0) {
        return "Please review the attached images or files.";
    }

    return "";
}

function mergeSystemPromptIntoText(systemPrompt, userText) {
    const normalizedSystemPrompt = typeof systemPrompt === "string" ? systemPrompt.trim() : "";
    const normalizedUserText = typeof userText === "string" ? userText.trim() : "";

    if (!normalizedSystemPrompt) {
        return normalizedUserText;
    }

    if (!normalizedUserText) {
        return [
            "请严格遵守以下角色设定和系统提示词：",
            normalizedSystemPrompt,
        ].join("\n\n");
    }

    return [
        "请严格遵守以下角色设定和系统提示词：",
        normalizedSystemPrompt,
        "",
        "用户本次消息：",
        normalizedUserText,
    ].join("\n");
}

function buildAttachmentNote(files) {
    if (!Array.isArray(files) || files.length === 0) {
        return "";
    }

    const label = files.every(isProbablyImageFile) ? "Attached images" : "Attached files";
    const names = files
        .map(file => String(file?.name || "").trim())
        .filter(Boolean);

    return names.length > 0 ? `[${label}: ${names.join(", ")}]` : `[${label}: ${files.length}]`;
}

function resolveSessionMaxToken(clientMaxTokens, config) {
    const requested = Number(clientMaxTokens);
    const floor = Number(config?.ai8MinOutputTokens) || 0;
    if (Number.isFinite(requested) && requested > 0) {
        return Math.max(requested, floor);
    }
    return undefined;
}

/**
 * Resolve an AI8 chat model, falling back to a pass-through entry for models
 * the admin added manually (they may not exist in the upstream template yet).
 * Tool support is treated as unknown (disabled) for such models.
 */
async function resolveAi8ModelWithCustomFallback(client, actualModel, config) {
    try {
        return await client.resolveModel(actualModel);
    } catch (error) {
        if (!isChannelCustomModel(config, "ai8", actualModel)) {
            throw error;
        }
        logger.info("Using manually added AI8 model", { model: actualModel });
        return {
            value: actualModel,
            attr: { capabilities: { tools: false } },
        };
    }
}

function resolveFinalContent(finalRecord, fallbackContent = "") {
    if (typeof finalRecord?.aiText === "string" && finalRecord.aiText) {
        return finalRecord.aiText;
    }

    if (typeof finalRecord?.content === "string" && finalRecord.content) {
        return finalRecord.content;
    }

    if (typeof finalRecord?.text === "string" && finalRecord.text) {
        return finalRecord.text;
    }

    return typeof fallbackContent === "string" ? fallbackContent : "";
}

function computeStreamFinalDelta(streamedContent, finalContent) {
    const liveContent = typeof streamedContent === "string" ? streamedContent : "";
    const resolvedContent = typeof finalContent === "string" ? finalContent : "";

    if (!resolvedContent || resolvedContent === liveContent) {
        return "";
    }

    if (resolvedContent.startsWith(liveContent)) {
        return resolvedContent.slice(liveContent.length);
    }

    return liveContent ? `\n\n${resolvedContent}` : resolvedContent;
}

function decorateRecordsPayload(payload) {
    if (!payload || typeof payload !== "object") {
        return payload;
    }

    if (!Array.isArray(payload.records)) {
        return payload;
    }

    return {
        ...payload,
        records: payload.records.map(decorateRecord),
    };
}

function decorateRecord(record) {
    if (!record || typeof record !== "object") {
        return record;
    }

    return {
        ...record,
        ai8_images: extractAi8Images(record.aiText),
        ai8_input_images: Array.isArray(record.useImages) ? record.useImages : [],
    };
}

function buildAi8Metadata(options = {}) {
    const metadata = {};

    if (Number.isFinite(Number(options.imageCount)) && Number(options.imageCount) > 0) {
        metadata.image_count = Number(options.imageCount);
    }

    if (options.sessionId !== undefined && options.sessionId !== null) {
        metadata.session_id = options.sessionId;
    }

    if (options.taskId) {
        metadata.task_id = options.taskId;
    }

    return Object.keys(metadata).length > 0 ? metadata : null;
}

function scheduleSessionDeletion(client, sessionId, reason) {
    const normalizedSessionId = Number(sessionId);
    if (!Number.isFinite(normalizedSessionId)) {
        return;
    }

    setTimeout(() => {
        client.deleteSession(normalizedSessionId).then(() => {
            logger.info("AI8 session deleted after response", {
                reason,
                sessionId: normalizedSessionId,
            });
        }).catch(error => {
            logger.warn("Failed to delete AI8 session after response", {
                error: error?.message || String(error),
                reason,
                sessionId: normalizedSessionId,
            });
        });
    }, 0);
}

function normalizeRequestError(error) {
    if (error?.type === "entity.too.large") {
        return {
            message: `Request body exceeded REQUEST_BODY_LIMIT (${getConfig().requestBodyLimit}).`,
            status: 413,
        };
    }

    if (error?.type === "entity.parse.failed") {
        return {
            message: "Request body is not valid JSON.",
            status: 400,
        };
    }

    const status = Number.isFinite(Number(error?.status)) ? Number(error.status) : 500;
    const message =
        error?.message ||
        (status >= 500 ? "Unexpected server error." : "Request failed.");

    return {
        code: error?.code || null,
        details: error?.upstream || null,
        message,
        status,
    };
}

function parseBoolean(value, fallback = false) {
    if (value === undefined || value === null || value === "") {
        return fallback;
    }

    if (typeof value === "boolean") {
        return value;
    }

    const normalized = String(value).trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) {
        return true;
    }
    if (["0", "false", "no", "off"].includes(normalized)) {
        return false;
    }

    return fallback;
}

function parseNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function createHttpError(status, message) {
    const error = new Error(message);
    error.status = status;
    return error;
}

function asyncHandler(handler) {
    return (req, res, next) => {
        Promise.resolve(handler(req, res, next)).catch(next);
    };
}

function isImageModel(modelId, config) {
    const displayId = toDisplayModelId(modelId);
    const configuredModels = config.ai8ImageModels || [];
    return configuredModels.some(m => 
        displayId.toLowerCase() === m.toLowerCase() || 
        modelId.toLowerCase() === m.toLowerCase()
    );
}

/**
 * A robust basic multipart/form-data parser since we don't have multer.
 * Handles binary data accurately and supports common field structures.
 */
async function simpleMultipartParser(req) {
    return new Promise((resolve, reject) => {
        const contentType = req.headers["content-type"] || "";
        const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
        if (!boundaryMatch) {
            return reject(new Error("No boundary found in multipart content-type"));
        }
        
        const boundary = "--" + (boundaryMatch[1] || boundaryMatch[2]);
        const chunks = [];
        
        req.on("data", chunk => chunks.push(chunk));
        req.on("end", () => {
            try {
                const buffer = Buffer.concat(chunks);
                const parts = { fields: {}, files: {} };
                
                let cursor = 0;
                while (cursor < buffer.length) {
                    // Find the next boundary
                    const start = buffer.indexOf(boundary, cursor);
                    if (start === -1) break;
                    
                    // Check if it's the end boundary
                    if (buffer.toString("utf8", start + boundary.length, start + boundary.length + 2) === "--") {
                        break;
                    }
                    
                    // Move cursor past boundary and the following CRLF
                    const partStart = start + boundary.length + 2; 
                    
                    // Find end of headers
                    const headerEnd = buffer.indexOf("\r\n\r\n", partStart);
                    if (headerEnd === -1) break;
                    
                    const headerText = buffer.toString("utf8", partStart, headerEnd);
                    const contentStart = headerEnd + 4;
                    
                    // Find the start of the next boundary to determine content end
                    const nextStart = buffer.indexOf(boundary, contentStart);
                    if (nextStart === -1) break;
                    
                    // The boundary is preceded by CRLF
                    const contentEnd = nextStart - 2; 
                    const content = buffer.slice(contentStart, contentEnd);
                    
                    const nameMatch = headerText.match(/name="([^"]+)"/i);
                    const filenameMatch = headerText.match(/filename="([^"]+)"/i);
                    const typeMatch = headerText.match(/Content-Type:\s*([^\r\n]+)/i);

                    if (nameMatch) {
                        const name = nameMatch[1];
                        if (filenameMatch) {
                            parts.files[name] = {
                                data: content,
                                filename: filenameMatch[1],
                                mimeType: typeMatch ? typeMatch[1].trim() : "application/octet-stream"
                            };
                            logger.info("Parsed file part", { name, filename: filenameMatch[1], size: content.length });
                        } else {
                            parts.fields[name] = content.toString("utf8").trim();
                            logger.info("Parsed field part", { name, length: content.length });
                        }
                    }
                    
                    cursor = nextStart;
                }
                
                resolve(parts);
            } catch (err) {
                logger.error("Multipart parsing failed", { error: err.message });
                reject(err);
            }
        });
        req.on("error", reject);
    });
}

/**
 * Ensure image endpoints always provide a base64 version if clients require it.
 */
async function resolveImagesToBase64(images, options = {}) {
    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 60000;
    const resolved = await Promise.all(images.map(async (img) => {
        if (img.url && img.url.startsWith("http")) {
            const abortController = new AbortController();
            const timeout = setTimeout(() => abortController.abort(), timeoutMs);
            try {
                const response = await fetch(img.url, { signal: abortController.signal });
                if (response.ok) {
                    const buffer = Buffer.from(await response.arrayBuffer());
                    const b64 = buffer.toString("base64");
                    const mime = response.headers.get("content-type") || "image/png";
                    return {
                        ...img,
                        url: `data:${mime};base64,${b64}`,
                        original_url: img.url
                    };
                }
            } catch (err) {
                logger.warn("Failed to fetch generated image to base64", { error: err.message, url: img.url });
            } finally {
                clearTimeout(timeout);
            }
        }
        return img;
    }));
    return resolved;
}

function registerProcessLogging() {
    process.on("unhandledRejection", reason => {
        logger.error("Unhandled promise rejection", {
            reason: reason instanceof Error ? reason.stack || reason.message : reason,
        });
    });

    process.on("uncaughtExceptionMonitor", error => {
        logger.error("Uncaught exception", {
            error: error?.stack || error?.message || String(error),
        });
    });
}
