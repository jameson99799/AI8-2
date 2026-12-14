"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const AI8Client = require("../lib/ai8-client");
const pool = require("../lib/channel-manager");

const config = { ai8Enabled: true, gptallEnabled: false, freegptEnabled: false, customChannels: [] };

test("channel refresh skips unrelated upstreams and preserves their model lists", async () => {
    pool.invalidateModelPool();
    let value = "chat::old";
    const client = { fetchModels: async () => [{ value }] };
    const scopedConfig = { ...config, customChannels: [{ name: "slow", enabled: true, baseUrl: "https://slow.invalid", apiKey: "test" }] };
    const original = global.fetch;
    let requests = 0;
    global.fetch = async () => new Response(JSON.stringify({ data: [{ id: "other-model" }] }));
    try {
        await pool.fetchAggregatedModels(client, scopedConfig, true, null, true);
        value = "chat::new";
        global.fetch = async () => { requests++; throw new Error("unrelated"); };
        const models = await pool.fetchAggregatedModels(client, scopedConfig, true, null, true, "ai8");
        assert.equal(requests, 0);
        assert.ok(models.some(m => m.origId === "chat::new"));
        assert.ok(!models.some(m => m.origId === "chat::old"));
        assert.ok(models.some(m => m.value === "other-model【slow】"));
    } finally { global.fetch = original; }
});

test("draw template failures use the last catalog without blocking on website scraping", async () => {
    const client = new AI8Client({ authToken: "test" });
    const previous = [{ model: "mj", version: "mj" }];
    client._drawModelsCache = { models: previous, timestamp: 0 };
    client.requestJson = async () => { throw new Error("timeout"); };
    let scraped = false;
    client._scrapeDrawModels = async () => { scraped = true; return []; };
    assert.deepEqual(await client.fetchDrawModels(true), previous);
    assert.equal(scraped, false);
});

test("invalid or empty chat catalogs do not poison the last valid template", async () => {
    for (const invalid of [{}, { models: [] }, { models: [{ label: "missing id" }] }]) {
        const client = new AI8Client({ authToken: "test" });
        let payload = { models: [{ value: "chat::old" }] };
        client.requestJson = async () => payload;
        await client.fetchModels();
        payload = invalid;
        await assert.rejects(client.fetchModels({ forceRefresh: true }), /模型/);
        assert.deepEqual(await client.fetchModels(), [{ value: "chat::old" }]);
        payload = { models: [{ value: "chat::new" }] };
        assert.deepEqual(await client.fetchModels({ forceRefresh: true }), [{ value: "chat::new" }]);
    }
});

test("AI8 refresh failures keep chat models and expose the upstream error until recovery", async () => {
    pool.invalidateModelPool();
    const client = new AI8Client({ authToken: "test" });
    let fail = false;
    client.requestJson = async () => {
        if (fail) throw new Error("授权登陆已过期，请重新登陆");
        return { models: [{ value: "chat::latest" }] };
    };
    client.fetchDrawModels = async () => [{ model: "mj", version: "mj" }];
    await pool.fetchAggregatedModels(client, config, true, null, true);
    fail = true;
    const models = await pool.fetchAggregatedModels(client, config, true, null, true);
    assert.ok(models.some(m => m.origId === "chat::latest"));
    assert.match(pool.getModelPoolWarnings()[0].message, /授权登陆已过期/);
    fail = false;
    await pool.fetchAggregatedModels(client, config, true, null, true);
    assert.deepEqual(pool.getModelPoolWarnings(), []);
});

test("simultaneous forced refreshes share a request and cannot overwrite newer catalogs", async () => {
    pool.invalidateModelPool();
    const pending = [];
    let count = 0;
    const client = {
        fetchModels: () => {
            count++;
            return new Promise(resolve => { pending.push(resolve); });
        },
    };
    const first = pool.fetchAggregatedModels(client, config, true, null, true);
    const second = pool.fetchAggregatedModels(client, config, true, null, true);
    pending.forEach(resolve => resolve([{ value: "chat::latest" }]));
    const results = await Promise.all([first, second]);
    assert.equal(count, 1);
    assert.ok(results.every(models => models.some(m => m.origId === "chat::latest")));
});
