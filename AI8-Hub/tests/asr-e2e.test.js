"use strict";

// E2E: POST /v1/audio/transcriptions on the hub forwards multipart audio to an
// ASR-capable upstream (e.g. new-api), rotates keys, relays the response and
// reports a clean error when the channel is disabled.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const HUB_DIR = path.join(__dirname, "..");
const HUB_PORT = 18794;

const mockState = { requests: [] };

const mockAsr = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname !== "/v1/audio/transcriptions" || req.method !== "POST") {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ code: 404 }));
    }

    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("latin1");
        const auth = String(req.headers.authorization || "");
        const fieldValue = name => {
            const match = raw.match(new RegExp(`name="${name}"[^]*?\\r\\n\\r\\n([^\\r\\n]*)`));
            return match ? match[1] : "";
        };
        const model = fieldValue("model");
        const language = fieldValue("language");
        const hasFile = /filename="sample\.wav"/.test(raw) && /RIFF/.test(raw);

        mockState.requests.push({ auth, model, language, hasFile });

        if (auth === "Bearer key-bad") {
            res.writeHead(401, { "content-type": "application/json" });
            return res.end(JSON.stringify({ error: { message: "bad key" } }));
        }

        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "你好，这是一段转写。" }));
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

async function transcribe() {
    const form = new FormData();
    form.append("file", new Blob([Buffer.from("RIFF0000WAVE")], { type: "audio/wav" }), "sample.wav");
    form.append("model", "whisper-client");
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
    return { status: response.status, text, payload };
}

test("ASR transcription end to end", { concurrency: false }, async (t) => {
    const mockPort = await new Promise(resolve => {
        mockAsr.listen(0, "127.0.0.1", () => resolve(mockAsr.address().port));
    });
    t.after(() => new Promise(resolve => mockAsr.close(resolve)));

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai8-asr-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    const configPath = path.join(tempDir, "config.json");
    fs.writeFileSync(configPath, JSON.stringify({
        adminToken: "test-admin",
        ai8Enabled: false,
        ai8AuthToken: "unused-dummy",
        ai8BaseUrl: "http://127.0.0.1:9/api",
        apiKeys: "",
        customChannels: [],
        gptallEnabled: false,
        freegptEnabled: false,
        lsshirtaiEnabled: false,
        unlimitedaiEnabled: false,
        asrEnabled: true,
        asrBaseUrl: `http://127.0.0.1:${mockPort}`,
        asrApiKeys: "key-bad\nkey-good",
        asrDefaultModel: "whisper-forced",
        asrRequestTimeoutMs: 20000,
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

    await t.test("audio is forwarded with the forced model and rotates keys", async () => {
        mockState.requests.length = 0;
        const result = await transcribe();

        assert.equal(result.status, 200);
        assert.equal(result.payload.text, "你好，这是一段转写。");

        assert.equal(mockState.requests.length, 2);
        assert.equal(mockState.requests[0].auth, "Bearer key-bad");
        assert.equal(mockState.requests[1].auth, "Bearer key-good");
        assert.equal(mockState.requests[1].model, "whisper-forced");
        assert.equal(mockState.requests[1].language, "zh");
        assert.equal(mockState.requests[1].hasFile, true);
    });

    await t.test("disabling the channel makes the endpoint report it clearly", async () => {
        await fetch(`http://127.0.0.1:${HUB_PORT}/admin/api/config?token=test-admin`, {
            method: "PUT",
            headers: { "content-type": "application/json", authorization: "Bearer test-admin" },
            body: JSON.stringify({ asrEnabled: false }),
        });

        const result = await transcribe();
        assert.equal(result.status, 503);
        assert.match(result.payload.error.message, /Speech-to-text is not enabled/);
    });
});
