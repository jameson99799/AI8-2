"use strict";

// Regression: Cherry Studio sends temperature=0.69 by default, while reasoning
// models that only accept the provider default (1) reject it with a 400.
// The admin test panel sends no temperature, so it worked. The proxy must
// retry once without temperature for such models and leave other 400s alone.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const HUB_DIR = path.join(__dirname, "..");
const HUB_PORT = 18796;

const mockState = { requests: [], nextRid: 1 };
let MOCK_PORT = 0;

function requestBody(req) {
    return new Promise(resolve => {
        let raw = "";
        req.on("data", chunk => (raw += chunk));
        req.on("end", () => {
            try {
                resolve(JSON.parse(raw || "{}"));
            } catch {
                resolve({});
            }
        });
    });
}

const mockUpstream = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");

    if (url.pathname === "/mock/records") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify(mockState.requests));
    }

    if (url.pathname === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ object: "list", data: [{ id: "reasoning-model" }, { id: "billing-model" }] }));
    }

    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
        const body = await requestBody(req);
        mockState.requests.push({
            rid: mockState.nextRid++,
            model: body.model,
            hasTemperature: Object.prototype.hasOwnProperty.call(body, "temperature"),
            temperature: body.temperature,
            hasTopP: Object.prototype.hasOwnProperty.call(body, "top_p"),
            topP: body.top_p,
            stream: Boolean(body.stream),
        });

        if (body.model === "billing-model") {
            res.writeHead(400, { "content-type": "application/json" });
            return res.end(JSON.stringify({
                error: { message: "You exceeded your current quota", type: "insufficient_quota" },
            }));
        }

        if (String(body.model || "").startsWith("reasoning") && body.temperature !== undefined && Number(body.temperature) !== 1) {
            res.writeHead(400, { "content-type": "application/json" });
            return res.end(JSON.stringify({
                error: {
                    message: `Unsupported value: 'temperature' does not support ${body.temperature} with this model. Only the default (1) value is supported.`,
                    type: "invalid_request_error",
                    param: "temperature",
                    code: "unsupported_value",
                },
            }));
        }

        if (String(body.model || "").startsWith("reasoning") && Object.prototype.hasOwnProperty.call(body, "top_p")) {
            res.writeHead(400, { "content-type": "application/json" });
            return res.end(JSON.stringify({
                error: {
                    message: "Unsupported parameter: 'top_p' is not supported with this model.",
                    type: "invalid_request_error",
                    param: "top_p",
                    code: "unsupported_parameter",
                },
            }));
        }

        if (body.stream) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({
                id: "chatcmpl-stream",
                object: "chat.completion.chunk",
                model: "reasoning-model",
                choices: [{ index: 0, delta: { role: "assistant", content: "stream-ok" }, finish_reason: null }],
            })}\n\n`);
            res.write("data: [DONE]\n\n");
            return res.end();
        }

        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({
            id: "chatcmpl-mock",
            object: "chat.completion",
            model: "reasoning-model",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }));
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 404 }));
});

function waitForHub(deadlineMs = 20000) {
    return new Promise((resolve, reject) => {
        const deadline = Date.now() + deadlineMs;
        const tick = async () => {
            try {
                const response = await fetch(`http://127.0.0.1:${HUB_PORT}/health`);
                if (response.ok) return resolve();
            } catch {}
            if (Date.now() > deadline) return reject(new Error("hub did not start"));
            setTimeout(tick, 250);
        };
        tick();
    });
}

async function chat(body) {
    const response = await fetch(`http://127.0.0.1:${HUB_PORT}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
    const text = await response.text();
    let payload = null;
    try { payload = JSON.parse(text); } catch {}
    return { status: response.status, text, payload };
}

async function records() {
    return (await fetch(`http://127.0.0.1:${MOCK_PORT}/mock/records`)).json();
}

test("custom channel drops unsupported temperature once and keeps other errors intact", { concurrency: false }, async (t) => {
    MOCK_PORT = await new Promise(resolve => {
        mockUpstream.listen(0, "127.0.0.1", () => resolve(mockUpstream.address().port));
    });
    t.after(() => new Promise(resolve => mockUpstream.close(resolve)));

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai8-temperature-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    const configPath = path.join(tempDir, "config.json");
    fs.writeFileSync(configPath, JSON.stringify({
        adminToken: "test-admin",
        ai8Enabled: false,
        ai8AuthToken: "unused-dummy",
        ai8BaseUrl: `http://127.0.0.1:${MOCK_PORT}/api`,
        apiKeys: "",
        customChannels: [{
            name: "chan",
            baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
            apiKey: "key-1",
            protocol: "both",
            enabled: true,
            customModels: [],
            blacklistedModels: [],
        }],
        gptallEnabled: false,
        freegptEnabled: false,
        lsshirtaiEnabled: false,
    }));

    const hub = spawn(process.execPath, ["server.js"], {
        cwd: HUB_DIR,
        env: {
            ...process.env,
            AI8_CONFIG_PATH: configPath,
            AI8_LOG_PATH: path.join(tempDir, "hub.log"),
            PORT: String(HUB_PORT),
        },
        stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => hub.kill());
    await waitForHub();

    await t.test("request without temperature (admin test) succeeds in one call", async () => {
        mockState.requests = [];
        const response = await chat({
            model: "reasoning-model【chan】",
            messages: [{ role: "user", content: "hi" }],
        });
        assert.equal(response.status, 200);
        assert.equal(response.payload.choices[0].message.content, "ok");
        const calls = (await records()).slice();
        assert.equal(calls.length, 1);
        assert.equal(calls[0].hasTemperature, false);
    });

    await t.test("Cherry Studio temperature 0.69 is retried without temperature", async () => {
        mockState.requests = [];
        const response = await chat({
            model: "reasoning-temp【chan】",
            temperature: 0.69,
            messages: [{ role: "user", content: "hi" }],
        });
        assert.equal(response.status, 200);
        assert.equal(response.payload.choices[0].message.content, "ok");
        const calls = await records();
        assert.equal(calls.length, 2, "expected one retry after the temperature rejection");
        assert.equal(calls[0].temperature, 0.69);
        assert.equal(calls[1].hasTemperature, false, "retry must omit the unsupported temperature");
    });

    await t.test("streaming request also recovers from an unsupported temperature", async () => {
        mockState.requests = [];
        const result = await chat({
            model: "reasoning-stream【chan】",
            temperature: 0.69,
            stream: true,
            messages: [{ role: "user", content: "hi" }],
        });
        assert.equal(result.status, 200);
        assert.match(result.text, /stream-ok/);
        const calls = await records();
        assert.equal(calls.length, 2);
        assert.equal(calls[1].hasTemperature, false);
    });

    await t.test("Cherry Studio top_p is dropped and retried", async () => {
        mockState.requests = [];
        const response = await chat({
            model: "reasoning-topp【chan】",
            top_p: 0.95,
            messages: [{ role: "user", content: "hi" }],
        });
        assert.equal(response.status, 200);
        const calls = await records();
        assert.equal(calls.length, 2);
        assert.equal(calls[0].topP, 0.95);
        assert.equal(calls[1].hasTopP, false);
    });

    await t.test("temperature and top_p are both removed sequentially", async () => {
        mockState.requests = [];
        const response = await chat({
            model: "reasoning-both【chan】",
            temperature: 0.69,
            top_p: 0.95,
            messages: [{ role: "user", content: "hi" }],
        });
        assert.equal(response.status, 200);
        const calls = await records();
        assert.equal(calls.length, 3);
        assert.equal(calls[0].hasTemperature, true);
        assert.equal(calls[1].hasTemperature, false);
        assert.equal(calls[2].hasTemperature, false);
        assert.equal(calls[2].hasTopP, false);
    });

    await t.test("learned unsupported parameters are omitted on subsequent requests", async () => {
        mockState.requests = [];
        // First request teaches the proxy that reasoning-learn【chan】 rejects
        // temperature and top_p.
        await chat({
            model: "reasoning-learn【chan】",
            temperature: 0.69,
            top_p: 0.95,
            messages: [{ role: "user", content: "hi" }],
        });
        mockState.requests = [];
        const response = await chat({
            model: "reasoning-learn【chan】",
            temperature: 0.69,
            top_p: 0.95,
            messages: [{ role: "user", content: "hi again" }],
        });
        assert.equal(response.status, 200);
        const calls = await records();
        assert.equal(calls.length, 1, "remembered parameters must be dropped before the first attempt");
        assert.equal(calls[0].hasTemperature, false);
        assert.equal(calls[0].hasTopP, false);
    });

    await t.test("unrelated 400 errors are returned as-is without retry", async () => {
        mockState.requests = [];
        const response = await chat({
            model: "billing-model【chan】",
            temperature: 0.69,
            messages: [{ role: "user", content: "hi" }],
        });
        assert.equal(response.status, 400);
        assert.match(response.text, /exceeded your current quota/);
        const calls = await records();
        assert.equal(calls.length, 1, "only temperature errors should trigger the retry");
    });
});
