"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { AsrClient, buildTranscriptionEndpoint, normalizeKeyList } = require("../lib/asr-client");

function withMockFetch(t, handler) {
    const originalFetch = global.fetch;
    const calls = [];
    global.fetch = async (url, options = {}) => {
        calls.push({ url: String(url), options });
        return handler(String(url), options);
    };
    t.after(() => {
        global.fetch = originalFetch;
    });
    return calls;
}

const FILE = { data: Buffer.from("RIFF0000WAVE"), filename: "a.wav", mimeType: "audio/wav" };

test("endpoint building handles host, /v1 and full paths", () => {
    assert.equal(buildTranscriptionEndpoint("https://api.example.com"), "https://api.example.com/v1/audio/transcriptions");
    assert.equal(buildTranscriptionEndpoint("https://api.example.com/"), "https://api.example.com/v1/audio/transcriptions");
    assert.equal(buildTranscriptionEndpoint("https://api.example.com/v1"), "https://api.example.com/v1/audio/transcriptions");
    assert.equal(
        buildTranscriptionEndpoint("https://api.example.com/v1/audio/transcriptions"),
        "https://api.example.com/v1/audio/transcriptions"
    );
    assert.throws(() => buildTranscriptionEndpoint(""), /base URL is required/);
});

test("key lists are trimmed, split and deduplicated", () => {
    assert.deepEqual(normalizeKeyList("k1\nk2\n\nk1"), ["k1", "k2"]);
    assert.deepEqual(normalizeKeyList(["k1", " k1 ", ""]), ["k1"]);
});

test("the configured model overrides the client model and fields/files survive", async (t) => {
    const client = new AsrClient({
        baseUrl: "https://asr.example.com",
        apiKeys: ["secret-1"],
        defaultModel: "whisper-forced",
    });
    const calls = withMockFetch(t, () =>
        new Response(JSON.stringify({ text: "hello" }), {
            status: 200,
            headers: { "content-type": "application/json" },
        })
    );

    const result = await client.transcribe({
        fields: { model: "client-model", language: "zh" },
        files: { file: FILE },
    });

    assert.equal(result.ok, true);
    assert.deepEqual(JSON.parse(result.body.toString()), { text: "hello" });

    const request = calls[0];
    assert.equal(request.url, "https://asr.example.com/v1/audio/transcriptions");
    assert.equal(request.options.headers.Authorization, "Bearer secret-1");
    assert.ok(request.options.body instanceof FormData);

    assert.equal(request.options.body.get("model"), "whisper-forced");
    assert.equal(request.options.body.get("language"), "zh");
    const file = request.options.body.get("file");
    assert.ok(file instanceof Blob);
    assert.equal(file.name, "a.wav");
    assert.equal(Buffer.from(await file.arrayBuffer()).toString(), "RIFF0000WAVE");
});

test("a rejected key retries with the next one", async (t) => {
    const client = new AsrClient({ baseUrl: "https://asr.example.com", apiKeys: ["bad", "good"] });
    const keysSeen = [];
    withMockFetch(t, (url, options) => {
        keysSeen.push(options.headers.Authorization);
        if (options.headers.Authorization === "Bearer bad") {
            return new Response("unauthorized", { status: 401, headers: { "content-type": "text/plain" } });
        }
        return new Response(JSON.stringify({ text: "ok" }), {
            status: 200,
            headers: { "content-type": "application/json" },
        });
    });

    const result = await client.transcribe({ fields: {}, files: { file: FILE } });
    assert.equal(result.ok, true);
    assert.deepEqual(keysSeen, ["Bearer bad", "Bearer good"]);
});

test("a client error such as 400 is returned without rotating keys", async (t) => {
    const client = new AsrClient({ baseUrl: "https://asr.example.com", apiKeys: ["k1", "k2"] });
    const calls = withMockFetch(
        t,
        () =>
            new Response(JSON.stringify({ error: { message: "unsupported format" } }), {
                status: 400,
                headers: { "content-type": "application/json" },
            })
    );

    const result = await client.transcribe({ fields: {}, files: { file: FILE } });
    assert.equal(result.ok, false);
    assert.equal(result.failure.status, 400);
    assert.match(result.failure.body, /unsupported format/);
    assert.equal(calls.length, 1);
});
