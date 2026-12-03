"use strict";

// E2E for the native UnlimitedAI channel: model pool, non-stream and stream
// chat via the site's NDJSON protocol, cookie rotation, and session-expiry
// error relay.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const HUB_DIR = path.join(__dirname, "..");
const HUB_PORT = 18797;

const mockState = { requests: [] };

const mockSite = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");

    if (url.pathname !== "/api/chat" || req.method !== "POST") {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ code: 404 }));
    }

    let body = "";
    req.on("data", chunk => (body += chunk));
    req.on("end", () => {
        const cookie = String(req.headers.cookie || "");
        const payload = JSON.parse(body || "{}");
        mockState.requests.push({ cookie, payload });

        if (!cookie.includes("__Secure-authjs.session-token=token-good")) {
            res.writeHead(401, { "content-type": "text/plain" });
            return res.end("unauthorized");
        }

        res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
        res.write(JSON.stringify({ type: "delta", delta: "你好" }) + "\n");
        res.write(JSON.stringify({ type: "delta", delta: "世界" }) + "\n");
        res.write(JSON.stringify({ type: "complete" }) + "\n");
        res.end();
    });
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

test("UnlimitedAI native channel end to end", { concurrency: false }, async (t) => {
    const mockPort = await new Promise(resolve => {
        mockSite.listen(0, "127.0.0.1", () => resolve(mockSite.address().port));
    });
    t.after(() => new Promise(resolve => mockSite.close(resolve)));

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai8-unlimitedai-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    const configPath = path.join(tempDir, "config.json");
    fs.writeFileSync(configPath, JSON.stringify({
        adminToken: "test-admin",
        ai8Enabled: false,
        ai8AuthToken: "unused-dummy",
        ai8BaseUrl: `http://127.0.0.1:${mockPort}/api`,
        apiKeys: "",
        customChannels: [],
        gptallEnabled: false,
        freegptEnabled: false,
        lsshirtaiEnabled: false,
        unlimitedaiEnabled: true,
        unlimitedaiBaseUrl: `http://127.0.0.1:${mockPort}`,
        unlimitedaiCookies: [
            "_ga=GA1.1.1; __Secure-authjs.session-token=token-bad; _clck=abc",
            "_ga=GA1.1.1; __Secure-authjs.session-token=token-good; _clck=abc",
        ].join("\n"),
        unlimitedaiDefaultModel: "chat-model",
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

    const post = body =>
        fetch(`http://127.0.0.1:${HUB_PORT}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
        });

    await t.test("the model pool exposes the built-in models", async () => {
        const payload = await (await fetch(`http://127.0.0.1:${HUB_PORT}/v1/models`)).json();
        const ids = payload.data.map(item => item.id);
        assert.ok(ids.includes("chat-model【unlimitedai】"), `missing chat-model: ${ids.slice(0, 8)}`);
        assert.ok(ids.includes("chat-model-reasoning【unlimitedai】"));
    });

    await t.test("non-stream chat aggregates the NDJSON deltas and rotates cookies", async () => {
        mockState.requests.length = 0;
        const response = await post({
            model: "chat-model【unlimitedai】",
            messages: [
                { role: "system", content: "be terse" },
                { role: "user", content: "你好" },
            ],
        });
        assert.equal(response.status, 200);
        const payload = await response.json();
        assert.equal(payload.choices[0].message.content, "你好世界");
        assert.equal(payload.model, "chat-model【unlimitedai】");

        assert.equal(mockState.requests.length, 2);
        // Full browser cookies are reduced to the auth pair before sending.
        assert.equal(mockState.requests[0].cookie, "__Secure-authjs.session-token=token-bad");
        assert.equal(mockState.requests[1].cookie, "__Secure-authjs.session-token=token-good");

        const sent = mockState.requests[1].payload;
        assert.equal(sent.selectedChatModel, "chat-model");
        assert.equal(sent.messages.at(-1).content, "[System]\nbe terse\n\n你好");
        assert.deepEqual(sent.messages.map(message => message.role), ["user"]);
    });

    await t.test("stream chat emits OpenAI SSE deltas with a finish reason", async () => {
        const response = await post({
            model: "chat-model【unlimitedai】",
            stream: true,
            messages: [{ role: "user", content: "hi" }],
        });
        assert.equal(response.status, 200);
        assert.match(String(response.headers.get("content-type")), /text\/event-stream/);

        const body = await response.text();
        const frames = body
            .split("\n\n")
            .map(block => block.split("\n").find(line => line.startsWith("data: ")))
            .filter(Boolean)
            .map(line => line.slice("data: ".length))
            .filter(raw => raw !== "[DONE]")
            .map(raw => JSON.parse(raw));

        const text = frames
            .map(frame => frame.choices?.[0]?.delta?.content || "")
            .join("");
        assert.equal(text, "你好世界");
        assert.ok(frames.some(frame => frame.choices?.[0]?.finish_reason === "stop"));
        assert.ok(body.trimEnd().endsWith("data: [DONE]"));
    });

    await t.test("an expired session surfaces the real error with a 401", async () => {
        await fetch(`http://127.0.0.1:${HUB_PORT}/admin/api/config?token=test-admin`, {
            method: "PUT",
            headers: { "content-type": "application/json", authorization: "Bearer test-admin" },
            body: JSON.stringify({ unlimitedaiCookies: "_ga=1; __Secure-authjs.session-token=token-expired; _clck=2" }),
        });

        const response = await post({
            model: "chat-model【unlimitedai】",
            messages: [{ role: "user", content: "hello" }],
        });
        assert.equal(response.status, 401);
        const payload = await response.json();
        assert.match(payload.error.message, /Cookie/);
    });
});
