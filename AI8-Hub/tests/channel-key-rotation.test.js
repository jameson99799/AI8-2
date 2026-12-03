"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    getChannelKeys,
    pickChannelKey,
    isChannelKeyRotationEnabled,
} = require("../lib/channel-manager");

function makeChannel(overrides = {}) {
    return {
        name: "rot-channel",
        apiKey: "key-a",
        apiKeys: ["key-a", "key-b", "key-c"],
        keyRotationEnabled: true,
        ...overrides,
    };
}

test("rotation walks the keys in order and wraps around", () => {
    const channel = makeChannel({ name: "order-test" });
    const picked = ["1", "2", "3", "4", "5"].map(() => pickChannelKey(channel));
    assert.deepEqual(picked.map(p => p.key), ["key-a", "key-b", "key-c", "key-a", "key-b"]);
    assert.ok(picked.every(p => p.rotation));
});

test("a successful pick leaves the cursor on the next key", () => {
    const channel = makeChannel({ name: "success-test" });
    // Simulate: A fails (cursor advances), B succeeds — the caller stops
    // retrying after the first success, so the cursor is already on C.
    assert.equal(pickChannelKey(channel).key, "key-a"); // A
    const success = pickChannelKey(channel);            // B succeeds
    assert.equal(success.key, "key-b");
    assert.equal(pickChannelKey(channel).key, "key-c"); // next call starts at C
});

test("rotation disabled always uses the first key and never advances the cursor", () => {
    const channel = makeChannel({ name: "disabled-test", keyRotationEnabled: false });
    for (let i = 0; i < 4; i++) {
        const picked = pickChannelKey(channel);
        assert.equal(picked.key, "key-a");
        assert.equal(picked.rotation, false);
    }
});

test("a single key never rotates even when the toggle is on", () => {
    const channel = makeChannel({ name: "single-test", apiKeys: ["key-only"] });
    assert.equal(isChannelKeyRotationEnabled(channel), false);
    assert.equal(pickChannelKey(channel).key, "key-only");
    assert.equal(pickChannelKey(channel).key, "key-only");
});

test("legacy channels with only apiKey keep working", () => {
    const channel = { name: "legacy-test", apiKey: "legacy-key" };
    assert.deepEqual(getChannelKeys(channel), ["legacy-key"]);
    assert.equal(isChannelKeyRotationEnabled(channel), false);
    assert.equal(pickChannelKey(channel).key, "legacy-key");
});

test("empty keys yield null", () => {
    assert.equal(pickChannelKey({ name: "empty-test", apiKeys: [], apiKey: "  " }), null);
});

test("cursors are tracked per channel name", () => {
    const a = makeChannel({ name: "per-channel-a" });
    const b = makeChannel({ name: "per-channel-b" });
    assert.equal(pickChannelKey(a).key, "key-a");
    assert.equal(pickChannelKey(b).key, "key-a"); // b's own cursor, not a's
    assert.equal(pickChannelKey(a).key, "key-b");
});
