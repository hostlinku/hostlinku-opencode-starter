import assert from "node:assert/strict";
import { test } from "node:test";
import plugin from "./index.js";

function item(id, serviceMode, input) {
  return {
    id,
    display_name: id,
    context_window: 131072,
    max_output_tokens: 8192,
    capabilities: ["text", "streaming", "tool-calling"],
    service_mode: serviceMode,
    base_pricing: { input, output: 1.6, cache_read: 0.008, unit: "1M_tokens", currency: "USD" },
    pricing: { input: input / 2, output: 0.8, cache_read: 0.004, unit: "1M_tokens", currency: "USD" },
  };
}

test("loads both model groups with either active key and clears rejected credentials", async () => {
  const first = { type: "credential", id: "legacy-key" };
  const second = { type: "credential", id: "new-key" };
  const data = [
    item("performance-chat", "performance", 0.1),
    item("dedicated-chat", "dedicated", 0.4),
  ];
  let active = first;
  let providerTransform;
  const plainFetch = globalThis.fetch;
  let publish;
  const stream = new ReadableStream({ start(controller) { publish = controller; } });
  const notifications = [];
  let resolved;
  const nextReload = () => notifications.length ? Promise.resolve(notifications.shift()) :
    new Promise((resolve) => { resolved = resolve; });
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, auth: options.headers.Authorization });
    if (options.headers.Authorization === "Bearer rejected") return new Response(null, { status: 401 });
    const serviceMode = options.headers.Authorization === "Bearer legacy-key" ? "dedicated" : "performance";
    return Response.json({ data, service_mode: serviceMode });
  };
  const context = {
    integration: {
      transform(fn) { fn({ update() {}, method: { update() {} } }); },
      connection: { async active() { return active; }, async resolve(conn) { return { type: "key", key: conn.id }; } },
    },
    provider: {
      transform(fn) { providerTransform = fn; },
      reload() {
        let inventory;
        providerTransform({
          get: () => ({ provider: { id: "hostlinku" }, models: new Map([["static-only", {}]]) }),
          add: (value) => { inventory = value; },
        });
        if (resolved) { const resolve = resolved; resolved = undefined; resolve(inventory); }
        else notifications.push(inventory);
      },
    },
    event: { subscribe: () => stream },
  };
  let cleanup;
  try {
    cleanup = await plugin.setup(context);
    const initial = await nextReload();
    assert.deepEqual(initial.models.map((model) => model.id), ["performance-chat", "dedicated-chat"]);
    assert.equal(initial.sourceConnection, first);
    assert.deepEqual(initial.models[0].cost, [
      { input: 0.1, output: 1.6, cache: { read: 0.008, write: 0 } },
    ]);

    active = second;
    publish.enqueue({ data: { integrationID: "hostlinku" } });
    assert.deepEqual((await nextReload()).models, []);
    const refreshed = await nextReload();
    assert.deepEqual(refreshed.models.map((model) => [model.id, model.cost[0].input]), [
      ["performance-chat", 0.1],
      ["dedicated-chat", 0.4],
    ]);
    assert.equal(refreshed.sourceConnection, second);

    active = { type: "credential", id: "rejected" };
    publish.enqueue({ data: { integrationID: "hostlinku" } });
    await nextReload();
    assert.deepEqual((await nextReload()).models, []);
    assert.deepEqual(requests.map(({ url }) => url), Array(3).fill("https://api.hostlinku.com/v1/models"));
    assert.deepEqual(requests.map(({ auth }) => auth), ["Bearer legacy-key", "Bearer new-key", "Bearer rejected"]);
  } finally {
    cleanup?.();
    publish.close();
    globalThis.fetch = plainFetch;
  }
});

test("refresh without base_pricing clears stale cost from previous model metadata", async (t) => {
  const modelID = "deepseek-v4-1-flash-hyper";
  const pricing = { input: 0.21, output: 0.83, cache_read: 0.0042, unit: "1M_tokens", currency: "USD" };
  const catalog = (basePricing) => ({
    data: [{
      id: modelID,
      display_name: "DeepSeek V4.1 Flash Hyper",
      context_window: 131_072,
      max_output_tokens: 8_192,
      capabilities: ["text", "streaming", "tool-calling"],
      pricing,
      ...(basePricing ? { base_pricing: basePricing } : {}),
    }],
  });
  let current = catalog({ input: 0.42, output: 1.65, cache_read: 0.0083, unit: "1M_tokens", currency: "USD" });
  t.mock.method(globalThis, "fetch", async () => Response.json(current));
  let transform;
  let previousModels = new Map();
  let publish;
  const stream = new ReadableStream({ start(controller) { publish = controller; } });
  const reloads = [];
  let waiting;
  const nextReload = () => reloads.length ? Promise.resolve(reloads.shift()) :
    new Promise((resolve) => { waiting = resolve; });
  const cleanup = await plugin.setup({
    integration: {
      transform() {},
      connection: {
        async active() { return { type: "credential", id: "fixture" }; },
        async resolve() { return { type: "key", key: "fixture" }; },
      },
    },
    provider: {
      transform(fn) { transform = fn; },
      reload() {
        transform({
          get: () => ({ provider: { id: "hostlinku" }, models: previousModels }),
          add: (value) => {
            previousModels = new Map(value.models.map((model) => [model.id, model]));
            if (waiting) { const resolve = waiting; waiting = undefined; resolve(value); }
            else reloads.push(value);
          },
        });
      },
    },
    event: { subscribe: () => stream },
  });
  t.after(() => {
    cleanup?.();
    publish.close();
  });

  const initial = await nextReload();
  assert.deepEqual(initial.models[0].cost, [
    { input: 0.42, output: 1.65, cache: { read: 0.0083, write: 0 } },
  ]);

  current = catalog(undefined);
  publish.enqueue({ data: { integrationID: "hostlinku" } });
  const refreshed = await nextReload();
  assert.deepEqual(refreshed.models[0].cost, []);
});
