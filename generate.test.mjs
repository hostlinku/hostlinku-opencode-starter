import assert from "node:assert/strict";
import { test } from "node:test";
import { buildConfig, fetchCatalog } from "./generate.mjs";

const chat = {
  id: "example-chat",
  display_name: "Example Chat",
  capabilities: ["text", "streaming", "tool-calling"],
  context_window: 128_000,
  max_output_tokens: 16_384,
  base_pricing: { unit: "1M_tokens", currency: "USD", input: 1, output: 3, cache_read: 0.1, cache_write: null },
  pricing: { unit: "1M_tokens", currency: "USD", input: 0.5, output: 1.5, cache_read: 0.05, cache_write: null },
};

test("reads both model groups with one authenticated catalog request and does not export the key", async () => {
  const key = "fixture-key-not-a-secret";
  const catalog = await fetchCatalog(key, async (url, options) => {
    assert.equal(url, "https://api.hostlinku.com/v1/models");
    assert.equal(options.headers.Authorization, `Bearer ${key}`);
    assert.equal(options.redirect, "error");
    assert.equal(options.method ?? "GET", "GET");
    assert.equal(options.body, undefined);
    return Response.json({
      service_mode: "dedicated",
      data: [
        { ...chat, id: "performance-chat", service_mode: "performance" },
        { ...chat, id: "dedicated-chat", service_mode: "dedicated" },
      ],
    });
  });

  const config = buildConfig(catalog);
  assert.deepEqual(Object.keys(config.provider.hostlinku.models), ["performance-chat", "dedicated-chat"]);
  assert.equal(config.provider.hostlinku.options.apiKey, "{env:HOSTLINKU_API_KEY}");
  assert.equal(config.model, undefined);
  assert.ok(!JSON.stringify(config).includes(key));
});

test("maps reasoning and multimodal input capabilities from the catalog", () => {
  const rich = {
    ...chat,
    capabilities: ["text", "streaming", "tool-calling", "vision", "pdf-input", "video", "reasoning"],
  };
  const config = buildConfig({ data: [rich] });
  assert.deepEqual(config.provider.hostlinku.models["example-chat"], {
    name: "Example Chat",
    limit: { context: 128_000, output: 16_384 },
    tool_call: true,
    modalities: { input: ["text", "image", "pdf", "video"], output: ["text"] },
    reasoning: true,
    variants: [
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "high", settings: { reasoningEffort: "high" } },
      { id: "max", settings: { reasoningEffort: "max" } },
    ],
    cost: { input: 1, output: 3, cache_read: 0.1 },
  });
});

test("maps GLM-5.3 Flash Hyper Fast video input from the catalog", () => {
  const config = buildConfig({ data: [{
    ...chat,
    id: "glm-5-3-flash-hyper",
    display_name: "GLM-5.3 Flash Hyper Fast",
    capabilities: ["text", "streaming", "tool-calling", "vision", "video", "reasoning"],
  }] });

  assert.deepEqual(config.provider.hostlinku.models["glm-5-3-flash-hyper"].modalities, {
    input: ["text", "image", "video"],
    output: ["text"],
  });
});

test("preserves limits and valid USD prices and omits non-streaming catalog entries", () => {
  const config = buildConfig({ data: [
    chat,
    { ...chat, id: "example-no-limit", max_output_tokens: null },
    { ...chat, id: "example-image", capabilities: ["image-generation"] },
    { ...chat, id: "example-other-currency", base_pricing: { ...chat.base_pricing, currency: "EUR" } },
  ] }, "example-chat");

  assert.equal(config.model, "hostlinku/example-chat");
  assert.deepEqual(Object.keys(config.provider.hostlinku.models), ["example-chat", "example-other-currency"]);
  assert.deepEqual(config.provider.hostlinku.models["example-chat"], {
    name: "Example Chat",
    limit: { context: 128_000, output: 16_384 },
    tool_call: true,
    cost: { input: 1, output: 3, cache_read: 0.1 },
  });
  assert.equal(config.provider.hostlinku.models["example-other-currency"].cost, undefined);
  assert.throws(() => buildConfig({ data: [chat] }, "missing-model"), /not in the generated catalog/);
});

test("uses Hostlinku Base Prices instead of discounted mode prices", () => {
  const config = buildConfig({ data: [{
    id: "deepseek-v4-1-flash-hyper",
    display_name: "DeepSeek V4.1 Flash Hyper",
    capabilities: ["text", "streaming", "tool-calling"],
    context_window: 131_072,
    max_output_tokens: 8_192,
    base_pricing: { input: 0.42, output: 1.65, cache_read: 0.0083, unit: "1M_tokens", currency: "USD" },
    pricing: { input: 0.21, output: 0.83, cache_read: 0.0042, unit: "1M_tokens", currency: "USD" },
  }] });

  assert.deepEqual(config.provider.hostlinku.models["deepseek-v4-1-flash-hyper"].cost, {
    input: 0.42,
    output: 1.65,
    cache_read: 0.0083,
  });
});

test("omits cost when base_pricing is missing or invalid even if pricing exists", () => {
  const pricingOnly = {
    id: "pricing-only",
    display_name: "Pricing Only",
    capabilities: ["text", "streaming"],
    context_window: 128_000,
    max_output_tokens: 16_384,
    pricing: { unit: "1M_tokens", currency: "USD", input: 0.21, output: 0.83, cache_read: 0.0042 },
  };
  const ids = ["pricing-only", "invalid-base-unit", "invalid-base-currency", "invalid-base-price"];
  const config = buildConfig({ data: [
    pricingOnly,
    { ...pricingOnly, id: "invalid-base-unit", base_pricing: { ...pricingOnly.pricing, unit: "1K_tokens" } },
    { ...pricingOnly, id: "invalid-base-currency", base_pricing: { ...pricingOnly.pricing, currency: "EUR" } },
    { ...pricingOnly, id: "invalid-base-price", base_pricing: { ...pricingOnly.pricing, output: -1 } },
  ] });

  assert.deepEqual(Object.keys(config.provider.hostlinku.models), ids);
  for (const id of ids) {
    assert.equal(config.provider.hostlinku.models[id].cost, undefined, id);
  }
});

test("auth errors omit the response body and credential", async () => {
  const key = "fixture-key-not-a-secret";
  await assert.rejects(fetchCatalog(key, async () => new Response(`No access for ${key}`, { status: 401 })), (error) => {
    assert.match(error.message, /HTTP 401/);
    assert.ok(!error.message.includes(key));
    return true;
  });
});
