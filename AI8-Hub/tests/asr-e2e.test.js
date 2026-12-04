"use strict";

// E2E: speech-to-text routed per channel. The model id comes from /v1/models
// (e.g. "whisper-large-v3-turbo【Grop】"); both the suffixed id and the bare id
// must reach the right custom channel. Also verifies CORS preflight, which
// browser extensions need before any cross-origin request can succeed.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const HUB_DIR = path.join(__dirname, "..");
const HUB_PORT = 18794;

const mockState = { transcriptions: [] };

const mockUpstream = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");

    if (url.pathname === "/v1/models") {
        if (String(req.headers.authorization || "") === "Bearer bad-key") {
            res.writeHead(401, { "content-type": "application/json" });
            return res.end(JSON.stringify({ error: { message: "bad key" } }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({
            object: "list",
            data: [{ id: "chat-model" }, { id: "whisper-large-v3-turbo" }],
        }));
    }

    if (url.pathname === "/v1/audio/transcriptions" && req.method === "POST") {
        const chunks = [];
        req.on("data", chunk => chunks.push(chunk));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("latin1");
            const auth = String(req.headers.authorization || "");
            const fieldValue = name => {
                const match = raw.match(new RegExp(`name="${name}"[^]*?\\r\\n\\r\\n([^\\r\\n]*)`));
                return match ? match[1] : "";
            };

            mockState.transcriptions.push({
                auth,
                model: fieldValue("model"),
                language: fieldValue("language"),
                hasFile: /filename="sample\.ogg"/.test(raw) && /OggS/.test(raw),
            });

            if (auth === "Bearer bad-key") {
                res.writeHead(401, { "content-type": "application/json" });
                return res.end(JSON.stringify({ error: { message: "bad key" } }));
            }

            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ text: "转写结果" }));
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

async function transcribe(model) {
    const form = new FormData();
    form.append("file", new Blob([Buffer.from("OggS0000")], { type: "audio/ogg" }), "sample.ogg");
    form.append("model", model);
    form.append("language", "zh");

    const response = await fetch(`http://127.0.0.1:${HUB_PORT}/v1/audio/transcriptions`, {
        method: "POST",
        body: form,
    });
    const text = await response.text();
    let payload = null;
    try {
        payload = JSON.parse(text);
    } catch {}
    return { status: response.status, payload, text };
}

test("ASR routes through the channel that owns the model", { concurrency: false }, async (t) => {
    const mockPort = await new Promise(resolve => {
        mockUpstream.listen(0, "127.0.0.1", () => resolve(mockUpstream.address().port));
    });
    t.after(() => new Promise(resolve => mockUpstream.close(resolve)));

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai8-asr-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    const configPath = path.join(tempDir, "config.json");
    fs.writeFileSync(configPath, JSON.stringify({
        adminToken: "test-admin",
        ai8Enabled: false,
        ai8AuthToken: "unused-dummy",
        ai8BaseUrl: "http://127.0.0.1:9/api",
        apiKeys: "",
        customChannels: [
            {
                name: "Grop",
                baseUrl: `http://127.0.0.1:${mockPort}/v1`,
                apiKey: "bad-key",
                apiKeys: ["bad-key", "good-key"],
                keyRotationEnabled: true,
                protocol: "openai",
                enabled: true,
                customModels: [],
                blacklistedModels: [],
            },
        ],
        gptallEnabled: false,
        freegptEnabled: false,
        lsshirtaiEnabled: false,
        unlimitedaiEnabled: false,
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

    await t.test("the transcription model is discoverable through /v1/models", async () => {
        const payload = await (await fetch(`http://127.0.0.1:${HUB_PORT}/v1/models`)).json();
        const ids = payload.data.map(item => item.id);
        assert.ok(ids.includes("whisper-large-v3-turbo【Grop】"), `missing model: ${ids.slice(0, 10)}`);
    });

    await t.test("a suffixed model is routed to its channel with the bare model name", async () => {
        mockState.transcriptions.length = 0;
        const result = await transcribe("whisper-large-v3-turbo【Grop】");

        assert.equal(result.status, 200);
        assert.equal(result.payload.text, "转写结果");

        assert.equal(mockState.transcriptions.length, 2);
        assert.equal(mockState.transcriptions[0].auth, "Bearer bad-key");
        assert.equal(mockState.transcriptions[1].auth, "Bearer good-key");
        assert.equal(mockState.transcriptions[1].model, "whisper-large-v3-turbo");
        assert.equal(mockState.transcriptions[1].language, "zh");
        assert.equal(mockState.transcriptions[1].hasFile, true);
    });

    await t.test("a bare model id resolves to the same channel", async () => {
        mockState.transcriptions.length = 0;
        const result = await transcribe("whisper-large-v3-turbo");

        assert.equal(result.status, 200);
        assert.equal(mockState.transcriptions.at(-1).model, "whisper-large-v3-turbo");
    });

    await t.test("unknown models and channels without a transcription endpoint are reported", async () => {
        const missing = await transcribe("whisper-does-not-exist");
        assert.equal(missing.status, 404);
        assert.match(missing.payload.error.message, /No enabled channel provides/);

        const native = await transcribe("whisper-x【AI8直连】");
        assert.equal(native.status, 501);
        assert.match(native.payload.error.message, /does not expose an audio transcription endpoint/);
    });

    await t.test("CORS preflight is answered for browser clients", async () => {
        const response = await fetch(`http://127.0.0.1:${HUB_PORT}/v1/audio/transcriptions`, {
            method: "OPTIONS",
            headers: {
                origin: "https://web.whatsapp.com",
                "access-control-request-method": "POST",
                "access-control-request-headers": "authorization,content-type",
            },
        });
        assert.equal(response.status, 204);
        assert.equal(response.headers.get("access-control-allow-origin"), "*");
        assert.match(String(response.headers.get("access-control-allow-headers")), /Authorization/i);
        assert.match(String(response.headers.get("access-control-allow-methods")), /POST/);
    });
});
