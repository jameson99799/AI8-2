"use strict";

// E2E: multi-key rotation for custom channels.
//  - a rejected key automatically retries with the next key in the same request
//  - a success leaves the rotation on the following key for the next request
//  - when every key fails, the last upstream error is returned
//  - with rotation disabled, only the first key is ever used

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const HUB_DIR = path.join(__dirname, "..");
const HUB_PORT = 18795;

const mockState = {
    failOnce: { "key-a": 1, "key-b": 1, "key-c": 1 },
    alwaysFail: new Set(["key-x", "key-y"]),
    records: [],
    nextRid: 1,
};

function keyOf(req) {
    const auth = String(req.headers.authorization || "");
    return auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : auth;
}

function record(rid, pathname, key, ok) {
    mockState.records.push({ rid, path: pathname, key, ok });
}

const mockUpstream = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const rid = mockState.nextRid++;
    const key = keyOf(req);

    if (url.pathname === "/mock/reset") {
        let body = "";
        req.on("data", chunk => (body += chunk));
        req.on("end", () => {
            const parsed = JSON.parse(body || "{}");
            if (parsed.failOnce) mockState.failOnce = { ...parsed.failOnce };
            mockState.records = [];
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
        });
        return;
    }

    if (url.pathname === "/mock/records") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify(mockState.records));
    }

    if (url.pathname === "/v1/models") {
        record(rid, "models", key, true);
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ object: "list", data: [{ id: "test-model" }] }));
    }

    if (url.pathname === "/v1/chat/completions") {
        let body = "";
        req.on("data", chunk => (body += chunk));
        req.on("end", () => {
            const rejected = mockState.alwaysFail.has(key) || (mockState.failOnce[key] || 0) > 0;
            if (rejected) {
                if (mockState.failOnce[key] > 0) mockState.failOnce[key] -= 1;
                record(rid, "chat", key, false);
                res.writeHead(429, { "content-type": "application/json" });
                return res.end(JSON.stringify({ error: { message: `rate limited on ${key}` } }));
            }

            record(rid, "chat", key, true);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "chatcmpl-mock",
                object: "chat.completion",
                model: "test-model",
                choices: [{ index: 0, message: { role: "assistant", content: `ok-${key}` }, finish_reason: "stop" }],
                mock_key: key,
            }));
        });
        return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 404 }));
});

function waitForHub(deadlineMs = 20000) {
    return new Promise((resolve, reject) => {
        const deadline = Date.now() + deadlineMs;
        const tick = async () => {
            try {
                const r = await fetch(`http://127.0.0.1:${HUB_PORT}/health`);
                if (r.ok) return resolve();
            } catch {}
            if (Date.now() > deadline) return reject(new Error("hub did not start"));
            setTimeout(tick, 250);
        };
        tick();
    });
}

function makeChannel(name, keys, rotation) {
    return {
        name,
        baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
        apiKey: keys[0] || "",
        apiKeys: keys,
        keyRotationEnabled: rotation,
        protocol: "both",
        enabled: true,
        customModels: [],
        blacklistedModels: [],
    };
}

let MOCK_PORT = 0;

async function chat(model) {
    const response = await fetch(`http://127.0.0.1:${HUB_PORT}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
    });
    const text = await response.text();
    let payload = null;
    try { payload = JSON.parse(text); } catch {}
    return { status: response.status, text, payload };
}

const ROT_KEYS = ["key-a", "key-b", "key-c"];
const ROT2_KEYS = ["key-x", "key-y"];
const nextKey = key => ROT_KEYS[(ROT_KEYS.indexOf(key) + 1) % ROT_KEYS.length];
const nextRot2Key = key => ROT2_KEYS[(ROT2_KEYS.indexOf(key) + 1) % ROT2_KEYS.length];

test("custom channel multi-key rotation end to end", { concurrency: false }, async (t) => {
    MOCK_PORT = await new Promise(resolve => {
        mockUpstream.listen(0, "127.0.0.1", () => resolve(mockUpstream.address().port));
    });
    t.after(() => new Promise(resolve => mockUpstream.close(resolve)));

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai8-key-rotation-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    const configPath = path.join(tempDir, "config.json");
    fs.writeFileSync(configPath, JSON.stringify({
        adminToken: "test-admin",
        ai8Enabled: false,
        ai8AuthToken: "unused-dummy",
        ai8BaseUrl: `http://127.0.0.1:${MOCK_PORT}/api`,
        apiKeys: "",
        customChannels: [
            makeChannel("rot", ["key-a", "key-b", "key-c"], true),
            makeChannel("rot2", ["key-x", "key-y"], true),
            makeChannel("fixed", ["key-fa", "key-fb", "key-fc"], false),
        ],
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
    await new Promise(resolve => setTimeout(resolve, 800)); // let prewarm listings settle

    const reset = await fetch(`http://127.0.0.1:${MOCK_PORT}/mock/reset`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ failOnce: { "key-c": 1 } }),
    });
    assert.equal(reset.status, 200);

    await t.test("rejected key retries with the next key; success advances rotation", async () => {
        const responseKeys = [];
        for (let i = 0; i < 3; i++) {
            const response = await chat("test-model【rot】");
            assert.equal(response.status, 200);
            assert.equal(response.payload.choices[0].message.content, `ok-${response.payload.mock_key}`);
            responseKeys.push(response.payload.mock_key);
        }

        // The rotation cursor advances by exactly one on EVERY attempt, so
        // the ordered chat attempts form a single chain over the key cycle.
        // That single property covers both required behaviours: a rejected
        // key retries with the next one, and a success leaves the rotation on
        // the following key for the next request.
        const records = await (await fetch(`http://127.0.0.1:${MOCK_PORT}/mock/records`)).json();
        const chain = records.filter(r => r.path === "chat" && ROT_KEYS.includes(r.key));
        assert.ok(chain.length >= 3, `expected the 3 chat calls to be recorded, got ${chain.length}`);

        for (let i = 1; i < chain.length; i++) {
            assert.equal(
                chain[i].key,
                nextKey(chain[i - 1].key),
                `every attempt must move to the next key in the cycle (${chain[i - 1].key} -> ${chain[i].key})`
            );
        }

        // At least one attempt must have been rejected and retried, and the
        // successful attempts line up with the chat responses in order.
        assert.ok(chain.some(r => !r.ok), "expected at least one rejected key during the chats");
        const successfulKeys = chain.filter(r => r.ok).map(r => r.key);
        assert.deepEqual(successfulKeys, responseKeys);
    });

    await t.test("all keys failing returns the last upstream error", async () => {
        const response = await chat("test-model【rot2】");
        assert.equal(response.status, 429);
        assert.match(response.text, /rate limited on key-[xy]/);

        // Exactly one attempt per key, in rotation order, all rejected.
        const records = await (await fetch(`http://127.0.0.1:${MOCK_PORT}/mock/records`)).json();
        const attempts = records.filter(r => r.path === "chat" && ROT2_KEYS.includes(r.key));
        assert.equal(attempts.length, 2);
        assert.deepEqual(attempts.map(r => r.key).sort(), ["key-x", "key-y"]);
        assert.ok(attempts.every(r => !r.ok), "every key must have been attempted and rejected");
        assert.equal(attempts[1].key, nextRot2Key(attempts[0].key), "the retry must use the other key");
    });

    await t.test("rotation disabled sticks to the first key", async () => {
        const response = await chat("test-model【fixed】");
        assert.equal(response.status, 200);
        assert.equal(response.payload.mock_key, "key-fa");

        const second = await chat("test-model【fixed】");
        assert.equal(second.status, 200);
        assert.equal(second.payload.mock_key, "key-fa");
    });
});
