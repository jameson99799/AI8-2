"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const AI8Client = require("../lib/ai8-client");

function createClient() {
    return new AI8Client({
        authToken: "test-token",
        baseUrl: "https://example.com/api",
    });
}

test("createSession uses a pre-resolved model for manually added models", async () => {
    const client = createClient();
    let resolveCalls = 0;
    client.resolveModel = async () => {
        resolveCalls++;
        throw new Error("resolveModel must not be called for pre-resolved models");
    };

    const captured = {};
    client.requestJson = async (reqPath, options) => {
        captured.path = reqPath;
        captured.options = options;
        return { id: 5, model: "my-custom-model", uid: 1 };
    };

    const session = await client.createSession({
        model: "my-custom-model",
        resolvedModel: { value: "my-custom-model" },
        prompt: "hi",
    });

    assert.equal(resolveCalls, 0);
    assert.equal(captured.path, "/chat/session");
    assert.equal(captured.options.method, "POST");
    assert.equal(captured.options.body.model, "my-custom-model");
    assert.equal(captured.options.body.prompt, "hi");
    assert.equal(session.id, 5);
});

test("_fetch sends official web-client headers and the configured proxy dispatcher", async (t) => {
    const originalFetch = global.fetch;
    let captured;
    global.fetch = async (url, options) => {
        captured = { url: String(url), options };
        return new Response(JSON.stringify({ code: 0, data: { ok: true } }), {
            status: 200,
            headers: { "content-type": "application/json" },
        });
    };
    t.after(() => { global.fetch = originalFetch; });

    const client = new AI8Client({
        authToken: "test-token",
        baseUrl: "https://example.com/api",
        proxyUrl: "http://127.0.0.1:7890",
    });
    await client._fetch("/chat/session", { method: "POST", body: { model: "chat::m1" } });

    assert.equal(captured.options.headers["X-APP-VERSION"], "3.5.2");
    assert.equal(captured.options.headers["X-Locale"], "zh-CN");
    assert.match(captured.options.headers["User-Agent"], /Chrome/);
    assert.equal(captured.options.headers.Origin, "https://ai8.rcouyi.com");
    assert.match(captured.options.headers.Referer, /^https:\/\/ai8\.rcouyi\.com\//);
    assert.ok(captured.options.dispatcher);
    assert.equal(captured.options.dispatcher.constructor.name, "ProxyAgent");
});

test("requestJson reports EdgeOne block pages instead of a generic non-JSON error", async () => {
    const client = createClient();
    client._fetch = async () => new Response(
        "<html><title>567</title><body>请求已被站点的安全策略拦截 Tencent Cloud EdgeOne</body></html>",
        { status: 567, headers: { "content-type": "text/html; charset=utf-8" } },
    );

    await assert.rejects(
        client.requestJson("/chat/session", { method: "POST", body: { model: "chat::m1" } }),
        error => {
            assert.match(error.message, /EdgeOne/);
            assert.match(error.message, /AI8_PROXY_URL/);
            assert.equal(error.status, 502);
            return true;
        },
    );
});

test("template fetch retries once on a transient network error", async () => {
    const client = createClient();
    let calls = 0;
    client._fetch = async () => {
        calls++;
        if (calls === 1) throw new TypeError("fetch failed");
        return new Response(JSON.stringify({ code: 0, data: { models: [{ value: "chat::m1" }] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
        });
    };

    assert.deepEqual(await client.fetchModels({ forceRefresh: true }), [{ value: "chat::m1" }]);
    assert.equal(calls, 2);
});

test("template fetch does not retry a caller abort", async () => {
    const client = createClient();
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    client._fetch = async () => {
        calls++;
        throw new TypeError("fetch failed");
    };

    await assert.rejects(client.fetchTemplate({ signal: controller.signal }));
    assert.equal(calls, 1);
});

test("createSession retries without temperature when the model rejects a custom temperature", async () => {
    const client = createClient();
    const seenTemperatures = [];
    client.requestJson = async (reqPath, options) => {
        seenTemperatures.push(options.body.temperature);
        if (Object.prototype.hasOwnProperty.call(options.body, "temperature")) {
            const error = new Error(
                "Unsupported value: 'temperature' does not support 0.69 with this model. Only the default (1) value is supported."
            );
            error.status = 400;
            throw error;
        }
        return { id: 7 };
    };

    const session = await client.createSession({
        resolvedModel: { value: "chat::m1" },
        temperature: 0.69,
    });
    assert.equal(session.id, 7);
    assert.deepEqual(seenTemperatures, [0.69, undefined]);
});

test("createSession remembers rejected sampling parameters for the same model", async () => {
    const client = createClient();
    const calls = [];
    client.requestJson = async (reqPath, options) => {
        calls.push({ ...options.body });
        if (Object.prototype.hasOwnProperty.call(options.body, "temperature")) {
            const error = new Error(
                "Unsupported value: 'temperature' does not support 0.69 with this model. Only the default (1) value is supported."
            );
            error.status = 400;
            throw error;
        }
        return { id: 8 };
    };

    await client.createSession({ resolvedModel: { value: "chat::m2" }, temperature: 0.69 });
    assert.equal(calls.length, 2);
    calls.length = 0;

    await client.createSession({ resolvedModel: { value: "chat::m2" }, temperature: 0.69 });
    assert.equal(calls.length, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(calls[0], "temperature"), false);
});

test("AI8 auth-expired business errors are normalized to 401 even when upstream HTTP status is 200", () => {
    const client = createClient();

    const error = client._normalizeError(
        {
            code: 1001,
            msg: "授权登陆已过期，请重新登陆",
        },
        200
    );

    assert.equal(error.status, 401);
    assert.equal(error.code, 1001);
    assert.equal(error.message, "授权登陆已过期，请重新登陆");
});

test("generic AI8 business errors on HTTP 200 are normalized to 502 and keep upstream payload", () => {
    const client = createClient();

    const error = client._normalizeError(
        {
            code: 3007,
            data: {
                reason: "upstream failed",
            },
            msg: "生成失败",
        },
        200
    );

    assert.equal(error.status, 502);
    assert.equal(error.code, 3007);
    assert.deepEqual(error.upstream, {
        code: 3007,
        data: {
            reason: "upstream failed",
        },
        msg: "生成失败",
    });
});

test("buildSessionUpdatePayload merges returned session with prompt patch", () => {
    const client = createClient();
    const payload = client.buildSessionUpdatePayload(
        {
            contextCount: 8,
            created: "2026-04-14 10:36:58",
            frequencyPenalty: 0,
            icon: "",
            id: 519673,
            localPlugins: null,
            maxToken: 0,
            mcp: [],
            model: "openai_chat::gpt-5.1",
            name: "新对话",
            plugins: null,
            presencePenalty: 0,
            prompt: "",
            rags: [],
            temperature: 0.7,
            topSort: 0,
            uid: 2491,
            updated: "2026-04-14 10:36:58",
            useAppId: 0,
        },
        {
            prompt: "assistant preset",
        }
    );

    assert.equal(payload.id, 519673);
    assert.equal(payload.prompt, "assistant preset");
    assert.equal(payload.model, "openai_chat::gpt-5.1");
    assert.equal(payload.contextCount, 8);
});

test("_splitThinkingChunk streams reasoning until </think> then switches to answer", () => {
    const client = createClient();
    const state = { mode: "answer", buffer: "", reasoning: "", text: "" };

    const open = client._splitThinkingChunk("<think> 首先", state);
    assert.equal(open.reasoning, "");
    assert.equal(open.text, "");
    assert.equal(state.mode, "reasoning");
    assert.equal(state.buffer, " 首先");

    const mid = client._splitThinkingChunk("，然后", state);
    assert.equal(mid.reasoning, "");
    assert.equal(state.mode, "reasoning");
    assert.equal(state.buffer, " 首先，然后");

    const close = client._splitThinkingChunk("\n</think>\n答案是", state);
    assert.equal(close.reasoning, " 首先，然后\n");
    assert.equal(close.text, "\n答案是");
    assert.equal(state.mode, "answer");
    assert.equal(state.reasoning, " 首先，然后\n");

    const after = client._splitThinkingChunk("2", state);
    assert.equal(after.reasoning, "");
    assert.equal(after.text, "2");
});

test("_splitThinkingChunk handles marker split across chunks", () => {
    const client = createClient();
    const state = { mode: "answer", buffer: "", reasoning: "", text: "" };

    const a = client._splitThinkingChunk("<think> think", state);
    assert.equal(a.reasoning, "");

    const b = client._splitThinkingChunk("ing</t", state);
    assert.equal(b.reasoning, " thin");

    const c = client._splitThinkingChunk("hink>\nanswer", state);
    assert.equal(c.reasoning, "king");
    assert.equal(c.text, "\nanswer");
    assert.equal(state.reasoning, " thinking");
    assert.equal(state.mode, "answer");
});

test("_normalizeThinkingRecord strips markers and attaches reasoning_content", () => {
    const client = createClient();
    const state = { mode: "answer", buffer: "", reasoning: "", text: "" };

    const normalized = client._normalizeThinkingRecord(
        {
            aiText: "<think> 推理内容\n</think>\n这是回答",
        },
        state
    );

    assert.equal(normalized.aiText, "\n这是回答");
    assert.equal(normalized.reasoning_content, " 推理内容\n");
});

test("_normalizeThinkingRecord keeps streamed reasoning when record has no aiText markers", () => {
    const client = createClient();
    const state = { mode: "answer", buffer: "", reasoning: "已流式的推理", text: "" };

    const normalized = client._normalizeThinkingRecord({ aiText: "纯回答" }, state);

    assert.equal(normalized.aiText, "纯回答");
    assert.equal(normalized.reasoning_content, "已流式的推理");
});

test("AI8 SSE parser consumes a long stream split across many chunks", async () => {
    const client = createClient();

    const events = [];
    for (let i = 0; i < 2000; i += 1) {
        events.push(`data: {"code":0,"data":"tok${i}"}\n\n`);
    }
    events.push("data: [DONE]\n\n");
    const bodyText = events.join("");

    const fakeHeaders = {
        get(name) {
            const lower = String(name).toLowerCase();
            if (lower === "content-type") return "text/event-stream";
            if (lower === "x-chat-task-id") return null;
            return null;
        },
    };
    const fakeResponse = {
        ok: true,
        status: 200,
        headers: fakeHeaders,
        body: new ReadableStream({
            start(controller) {
                const bytes = new TextEncoder().encode(bodyText);
                for (let i = 0; i < bytes.length; i += 3) {
                    controller.enqueue(bytes.subarray(i, i + 3));
                }
                controller.close();
            },
        }),
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => fakeResponse;
    try {
        const tokens = [];
        await client.streamChatCompletion(
            { text: "hi", sessionId: 1 },
            {
                onText(chunk) { tokens.push(chunk); },
                onDone() {},
            }
        );
        assert.equal(tokens.length, 2000);
        assert.equal(tokens[0], "tok0");
        assert.equal(tokens[1999], "tok1999");
    } finally {
        globalThis.fetch = originalFetch;
    }
});
