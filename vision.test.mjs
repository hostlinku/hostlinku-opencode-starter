import assert from "node:assert/strict";
import { test } from "node:test";
import plugin from "./index.js";

test("catalog vision controls image input even when previous model metadata disagrees", async (t) => {
  const models = [
    ["deepseek-v4-1-flash-hyper", ["vision", "tool-calling", "reasoning"]],
    ["another-vision-model", ["vision"]],
    ["text-only", []],
    ["image-generator", ["image-generation"]],
    ["pdf-reasoning-model", ["pdf-input", "reasoning"]],
  ];
  const data = models.map(([id, flags]) => ({
    id, capabilities: ["text", "streaming", ...flags],
    context_window: 131072, max_output_tokens: 8192,
  }));
  t.mock.method(globalThis, "fetch", async () => Response.json({ data }));
  let transform;
  const ready = Promise.withResolvers();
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
          get: () => ({ models: new Map([
            ["deepseek-v4-1-flash-hyper", { capabilities: { input: ["text"] } }],
            ["text-only", { capabilities: { input: ["text", "image"] } }],
          ]) }),
          add: ready.resolve,
        });
      },
    },
    event: { subscribe: () => new ReadableStream({ start(controller) { controller.close(); } }) },
  });
  t.after(cleanup);
  const inventory = await ready.promise;
  assert.deepEqual(inventory.models.map(m => m.capabilities.input), [
    ["text", "image"], ["text", "image"], ["text"], ["text"], ["text", "pdf"],
  ]);
  assert.equal(inventory.models[0].capabilities.tools, true);
  assert.equal(inventory.models[0].capabilities.reasoning, true);
  assert.equal(inventory.models[1].capabilities.reasoning, undefined);
  assert.equal(inventory.models[4].capabilities.reasoning, true);
  assert.deepEqual(inventory.models[0].variants, [
    { id: "low", settings: { reasoningEffort: "low" } },
    { id: "high", settings: { reasoningEffort: "high" } },
    { id: "max", settings: { reasoningEffort: "max" } },
  ]);
  assert.deepEqual(inventory.models[1].variants, []);
  assert.deepEqual(inventory.models[4].variants.map((variant) => variant.id), ["low", "high", "max"]);
  assert.deepEqual(inventory.models[0].capabilities.output, ["text"]);
});
