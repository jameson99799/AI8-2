"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const UnlimitedAIClient = require("../lib/unlimitedai-client");
const { buildSiteMessages, normalizeCookieList } = require("../lib/unlimitedai-client");

function ndjsonStream(chunks) {
    const encoder = new TextEncoder();
    return new ReadableStream({
        start(controller) {
            for (const chunk of chunks) {
                controller.enqueue(encoder.encode(chunk));
            }
            controller.close();
        },
    });
}

function withMockFetch(t, handler) {
    const originalFetch = global.fetch;
    const calls = [];
    global.fetch = async (url, options = {}) => {
        calls.push({ url: String(url), options, body: options.body ? JSON.parse(options.body) : null });
        return handler(String(url), options);
    };
    t.after(() => {
        global.fetch = originalFetch;
    });
    return calls;
}

test("system prompts are folded into the last user message", () => {
    const messages = buildSiteMessages([
        { role: "system", content: "You are terse." },
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: [{ type: "text", text: "next" }] },
    ]);

    assert.deepEqual(messages.map(m => m.role), ["user", "assistant", "user"]);
    assert.equal(messages[0].content, "hi");
    assert.equal(messages[2].content, "[System]\nYou are terse.\n\nnext");
    assert.deepEqual(messages[2].parts, [{ type: "text", text: "[System]\nYou are terse.\n\nnext" }]);
    assert.ok(messages.every(m => typeof m.id === "string" && m.id.length > 0));
});

test("tool messages are demoted to user text instead of dropped", () => {
    const messages = buildSiteMessages([
        { role: "user", content: "run it" },
        { role: "tool", content: "exit code 0" },
    ]);
    assert.deepEqual(messages.map(m => m.role), ["user", "user"]);
    assert.match(messages[1].content, /exit code 0/);
});

test("empty messages yield an empty conversion", () => {
    assert.deepEqual(buildSiteMessages([]), []);
    assert.deepEqual(buildSiteMessages([{ role: "user", content: "   " }]), []);
});

test("cookie lists are trimmed, split on newlines and deduplicated", () => {
    assert.deepEqual(normalizeCookieList(" a=1 \nb=2\n\na=1\n"), ["a=1", "b=2"]);
    assert.deepEqual(normalizeCookieList(["x=1", " x=1 ", ""]), ["x=1"]);
});

test("a full browser cookie header is reduced to the auth pairs", () => {
    const header =
        "_ga=GA1.1.123; _clck=abc; NEXT_LOCALE=zh; " +
        "__Host-authjs.csrf-token=csrf%7Cextra; " +
        "__Secure-authjs.session-token=eyJhbGciOi.payload.tag; " +
        "_clsk=xyz; _ga_BB7FNJV4KQ=GS2.1.s123";
    assert.deepEqual(normalizeCookieList(header), [
        "__Host-authjs.csrf-token=csrf%7Cextra; __Secure-authjs.session-token=eyJhbGciOi.payload.tag",
    ]);
});

test("a pasted 'Cookie:' header name is ignored and accounts are deduplicated", () => {
    const full = "_ga=1; __Secure-authjs.session-token=token-a; _clck=2";
    const tokenOnly = "__Secure-authjs.session-token=token-a";
    assert.deepEqual(normalizeCookieList(`${full}\nCookie: ${tokenOnly}`), [
        "__Secure-authjs.session-token=token-a",
    ]);
});

test("a cookie string without any auth pair is kept as-is", () => {
    assert.deepEqual(normalizeCookieList("custom=value; other=thing"), ["custom=value; other=thing"]);
});

test("NDJSON deltas split across chunks are reassembled", async (t) => {
    const client = new UnlimitedAIClient({ cookies: ["c=1"], baseUrl: "https://site.test" });
    withMockFetch(t, () =>
        new Response(
            ndjsonStream([
                '{"type":"delta","del',
                'ta":"你"}\n{"type":"delta","del',
                'ta":"好"}\n{"type":"complete"}\n',
            ]),
            { status: 200, headers: { "content-type": "application/x-ndjson" } }
        )
    );

    const chunks = [];
    const result = await client.streamChatCompletion(
        { messages: [{ role: "user", content: "hi" }] },
        { onText: chunk => chunks.push(chunk) }
    );

    assert.deepEqual(chunks, ["你", "好"]);
    assert.equal(result.text, "你好");
});

test("stream error events surface the upstream message", async (t) => {
    const client = new UnlimitedAIClient({ cookies: ["c=1"] });
    withMockFetch(t, () =>
        new Response(ndjsonStream(['{"type":"error","message":"quota exhausted"}\n']), { status: 200 })
    );

    await assert.rejects(
        client.streamChatCompletion({ messages: [{ role: "user", content: "hi" }] }),
        /quota exhausted/
    );
});

test("an expired session is reported as 401 with a re-login hint", async (t) => {
    const client = new UnlimitedAIClient({ cookies: ["c=expired"] });
    withMockFetch(t, () => new Response("unauthorized", { status: 401 }));

    await assert.rejects(
        client.streamChatCompletion({ messages: [{ role: "user", content: "hi" }] }),
        error => error.status === 401 && /重新复制浏览器 Cookie/.test(error.message)
    );
});

test("a rejected cookie is retried with the next configured cookie", async (t) => {
    const client = new UnlimitedAIClient({ cookies: ["c=first", "c=second"] });
    const cookiesSeen = [];
    withMockFetch(t, (url, options) => {
        cookiesSeen.push(options.headers.cookie);
        if (options.headers.cookie === "c=first") {
            return new Response("rate limited", { status: 429 });
        }
        return new Response(ndjsonStream(['{"type":"delta","delta":"ok"}\n{"type":"complete"}\n']), { status: 200 });
    });

    const result = await client.streamChatCompletion({ messages: [{ role: "user", content: "hi" }] });
    assert.equal(result.text, "ok");
    assert.deepEqual(cookiesSeen, ["c=first", "c=second"]);
});

test("the cookie cursor advances so the next call starts with the following cookie", async (t) => {
    const client = new UnlimitedAIClient({ cookies: ["c=a", "c=b"] });
    const cookiesSeen = [];
    withMockFetch(t, (url, options) => {
        cookiesSeen.push(options.headers.cookie);
        return new Response(ndjsonStream(['{"type":"delta","delta":"x"}\n{"type":"complete"}\n']), { status: 200 });
    });

    await client.streamChatCompletion({ messages: [{ role: "user", content: "1" }] });
    await client.streamChatCompletion({ messages: [{ role: "user", content: "2" }] });
    assert.deepEqual(cookiesSeen, ["c=a", "c=b"]);
});

test("the request body matches the site protocol", async (t) => {
    const client = new UnlimitedAIClient({ cookies: ["c=1"], baseUrl: "https://site.test", defaultModel: "chat-model" });
    const calls = withMockFetch(t, () =>
        new Response(ndjsonStream(['{"type":"delta","delta":"hi"}\n{"type":"complete"}\n']), { status: 200 })
    );

    await client.streamChatCompletion({ messages: [{ role: "user", content: "hello" }] });

    assert.equal(calls[0].url, "https://site.test/api/chat");
    const body = calls[0].body;
    assert.equal(body.selectedChatModel, "chat-model");
    assert.equal(body.locale, "zh");
    assert.equal(typeof body.chatId, "string");
    assert.equal(typeof body.deviceId, "string");
    assert.deepEqual(body.messages.map(m => m.role), ["user"]);
    assert.equal(body.messages[0].content, "hello");
});
