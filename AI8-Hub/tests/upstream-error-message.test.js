"use strict";

// Regression: Cherry Studio renders an empty AI_APICallError message when the
// upstream 400 body is not in the standard { error: { message } } shape
// (some relays return { code, msg } or plain text). The proxy must always
// surface a non-empty message in the client-standard error format.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const HUB_DIR = path.join(__dirname, "..");
const HUB_PORT = 18798;

let MOCK_PORT = 0;
const mockState = { mode: "relay" };

const mockUpstream = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");

    if (url.pathname === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ object: "list", data: [{ id: "err-model" }] }));
    }

    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
        let raw = "";
        req.on("data", chunk => (raw += chunk));
        req.on("end", () => {
            if (mockState.mode === "relay") {
                // Common non-OpenAI relay error shape.
                res.writeHead(400, { "content-type": "application/json" });
                return res.end(JSON.stringify({ code: 400, msg: "上下文长度超过限制" }));
            }
            if (mockState.mode === "plain") {
                res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
                return res.end("context length exceeded");
            }
            if (mockState.mode === "empty") {
                res.writeHead(400);
                return res.end("");
            }
            if (mockState.mode === "openai") {
                res.writeHead(400, { "content-type": "application/json" });
                return res.end(JSON.stringify({
                    error: { message: "bad model request", type: "invalid_request_error", code: "bad_request" },
                }));
            }
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "unknown mode" } }));
        });
        return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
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

test("custom channel upstream 400 always yields a non-empty OpenAI error message", { concurrency: false }, async (t) => {
    MOCK_PORT = await new Promise(resolve => {
        mockUpstream.listen(0, "127.0.0.1", () => resolve(mockUpstream.address().port));
    });
    t.after(() => new Promise(resolve => mockUpstream.close(resolve)));

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai8-error-msg-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    const configPath = path.join(tempDir, "config.json");
    fs.writeFileSync(configPath, JSON.stringify({
        adminToken: "test-admin",
        ai8Enabled: false,
        ai8AuthToken: "unused-dummy",
        ai8BaseUrl: `http://127.0.0.1:${MOCK_PORT}/api`,
        apiKeys: "",
        customChannels: [{
            name: "relay",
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

    const request = { model: "err-model【relay】", messages: [{ role: "user", content: "hi" }] };

    await t.test("relay { code, msg } error is converted to error.message", async () => {
        mockState.mode = "relay";
        const result = await chat(request);
        assert.equal(result.status, 400);
        assert.equal(result.payload?.error?.message, "上下文长度超过限制");
    });

    await t.test("plain text error becomes error.message", async () => {
        mockState.mode = "plain";
        const result = await chat(request);
        assert.equal(result.status, 400);
        assert.equal(result.payload?.error?.message, "context length exceeded");
    });

    await t.test("empty error body still produces a meaningful message", async () => {
        mockState.mode = "empty";
        const result = await chat(request);
        assert.equal(result.status, 400);
        const message = result.payload?.error?.message;
        assert.ok(typeof message === "string" && message.trim().length > 0, "message must not be empty");
        assert.match(message, /400/);
    });

    await t.test("standard OpenAI error keeps its message", async () => {
        mockState.mode = "openai";
        const result = await chat(request);
        assert.equal(result.status, 400);
        assert.equal(result.payload?.error?.message, "bad model request");
    });
});
