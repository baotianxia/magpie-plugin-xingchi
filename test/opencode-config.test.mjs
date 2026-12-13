import { expect, test } from "bun:test"

import { XingchiPlugin } from "../index.mjs"
import { buildOpenCodeConfig, fetchOpenCodeConfig } from "../opencode-config.mjs"
import { parseArgs, pluginModelLimits } from "../scripts/export-opencode-config.mjs"

test("GPT-6.3 Astra exports the full template window without a synthetic input cap", () => {
  const config = buildOpenCodeConfig([{ id: "gpt-6.2-sol" }, { id: "gpt-6.3-astra" }])
  const entry = config.providers.xingchi.models["gpt-6.3-astra"]

  expect(config.model).toBe("xingchi/gpt-6.3-astra")
  expect(entry.limit).toStrictEqual({ context: 1050000, output: 128000 })
  expect(entry.body).toEqual({ store: false })
  expect(entry.capabilities.reasoning.effort).toEqual(["low", "medium", "high", "xhigh", "max"])
})

test("OpenCode import includes only text models from the input API key", () => {
  const config = buildOpenCodeConfig([
    { id: "gpt-6.3-astra", display_name: "Astra", modalities: { input: ["text"], output: ["text"] } },
    { id: "gpt-image-2", display_name: "Image", modalities: { input: ["text"], output: ["image"] } },
    { id: "gpt-audio-only", modalities: { input: ["audio"], output: ["audio"] } },
    { id: "sample/coder", display_name: "Custom coder", modalities: { input: ["text"] } },
    { id: "sample/coder", display_name: "Duplicate" },
  ])

  expect(Object.keys(config.providers.xingchi.models)).toEqual(["gpt-6.3-astra", "sample/coder"])
  expect(config.providers.xingchi.models["sample/coder"].name).toBe("Custom coder")
  expect(config.providers.xingchi.models["sample/coder"].limit).toEqual({
    context: 128000, output: 32768,
  })
  expect(JSON.stringify(config)).not.toContain("gpt-image-2")
})

test("OpenCode V2 can select a returned model when this key has no Astra", () => {
  const config = buildOpenCodeConfig(["gpt-6-sol"])
  const provider = config.providers.xingchi
  expect(config.model).toBe("xingchi/gpt-6-sol")
  expect(provider.package).toBe("@opencode/ai/providers/openai/responses")
  expect(provider.env).toEqual(["XINGCHI_API_KEY"])
  expect(provider.settings).toEqual({ baseURL: "https://api.xingchiapi.com/v1" })
  expect(provider.headers["User-Agent"]).toMatch(/^opencode\//)
  expect(provider.models["gpt-6-sol"].capabilities.reasoning.toggle).toBe(true)
})

test("model limit overrides are validated and fit the input/output budget", () => {
  const config = buildOpenCodeConfig(["gpt-6.3-astra"], {
    modelLimits: { "gpt-6.3-astra": { context: 500000, output: 64000 } },
  })
  expect(config.providers.xingchi.models["gpt-6.3-astra"].limit).toEqual({
    context: 500000, output: 64000,
  })
  expect(() => buildOpenCodeConfig(["gpt-6.3-astra"], {
    modelLimits: { "gpt-6.3-astra": { context: 100, input: 80, output: 80 } },
  })).toThrow("input + output <= context")
  expect(() => buildOpenCodeConfig(["new-model"], { modelLimits: { "new-model": { output: -1 } } }))
    .toThrow("positive safe integers")
  expect(() => buildOpenCodeConfig(["new-model"], { modelLimits: { "new-model": { context: 32768 } } }))
    .toThrow("output < context")
})

test("a live Astra listing only limits the input window when the user specifies it", async () => {
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async (url) => String(url).endsWith("/models")
      ? Response.json({ data: [{ id: "gpt-6.3-astra" }] })
      : Response.json({ output: [] })
    const id = "gpt-6.3-astra"
    const auth = { type: "api", key: "offline-astra-fixture" }
    for (const override of [{}, { input: 922000 }]) {
      const plugin = await XingchiPlugin({}, { modelLimits: { [id]: override } })
      const models = await plugin.provider.models({ models: {} }, { auth })
      expect(models[id].limit).toStrictEqual({ context: 1050000, output: 128000, ...override })
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("invalid rows and OpenCode placeholders are not copied into the config", () => {
  const config = buildOpenCodeConfig([
    null, { id: 123 }, "__proto__", "constructor", "{env:OTHER}",
    { id: "custom:run", display_name: "{file:example.txt}", tool_call: false },
  ])
  expect(Object.keys(config.providers.xingchi.models)).toEqual(["custom:run"])
  expect(config.providers.xingchi.models["custom:run"].name).toBe("custom:run")
  expect(config.providers.xingchi.models["custom:run"].capabilities.tools).toBe(false)
})

test("API-key config export requests the real model list without saving or returning the key", async () => {
  const calls = []
  const config = await fetchOpenCodeConfig("sk-private-test", {
    fetchImpl: async (url, init) => {
      const headers = new Headers(init.headers)
      calls.push({ url: String(url), authorization: headers.get("authorization"), ua: headers.get("user-agent") })
      return Response.json({ data: [{ id: "gpt-6.3-astra" }, { id: "gpt-image-2" }] })
    },
  })

  expect(calls).toEqual([{
    url: "https://api.xingchiapi.com/v1/models", authorization: "Bearer sk-private-test", ua: expect.stringMatching(/^opencode\//),
  }])
  expect(Object.keys(config.providers.xingchi.models)).toEqual(["gpt-6.3-astra"])
  expect(JSON.stringify(config)).not.toContain("sk-private-test")
})

test("API-key config export returns actionable auth, response, and empty-catalog errors", async () => {
  await expect(fetchOpenCodeConfig("bad-key", {
    fetchImpl: async () => new Response("secret should not be returned", { status: 401 }),
  })).rejects.toThrow("HTTP 401")
  await expect(fetchOpenCodeConfig("sk-key", {
    fetchImpl: async () => Response.json({ data: [] }),
  })).rejects.toThrow("no usable text models")
  await expect(fetchOpenCodeConfig("sk-key", {
    fetchImpl: async () => Response.json({ data: {} }),
  })).rejects.toThrow("invalid model list")
  await expect(fetchOpenCodeConfig("sk-key", {
    fetchImpl: async () => new Response("not JSON"),
  })).rejects.toThrow("invalid model-list response")
})

test("Magpie and direct export apply the same overrides; only Magpie probes tools, once per id", async () => {
  const originalFetch = globalThis.fetch
  const rows = [{ id: "gpt-6.3-astra" }, { id: "gpt-6.3-astra" }, { id: "gpt-image-2" }, { id: "other" }]
  const options = {
    baseUrl: "https://example.test/v1",
    modelLimits: { "gpt-6.3-astra": { context: 500000, output: 64000 }, other: { context: 220000, input: 160000 } },
  }
  const probes = []
  try {
    globalThis.fetch = async (url, init) => {
      if (url === `${options.baseUrl}/models`) return Response.json({ data: rows })
      if (url === `${options.baseUrl}/responses`) {
        probes.push(JSON.parse(init.body).model)
        return Response.json({ output: [] })
      }
      throw new Error(`Unexpected request ${String(url)}`)
    }
    const plugin = await XingchiPlugin({}, options)
    const provider = {}
    await plugin.config({ provider })
    expect(provider.xingchi.models["gpt-6.3-astra"].limit).toEqual({
      context: 500000, output: 64000,
    })

    const models = await plugin.provider.models(provider.xingchi, { auth: { type: "api", key: "sk-test" } })
    const exported = buildOpenCodeConfig(rows, options).providers.xingchi.models
    expect(Object.keys(models)).toEqual(["gpt-6.3-astra", "other"])
    expect(probes.sort()).toEqual(["gpt-6.3-astra", "other"])
    expect(models.other.limit).toEqual({ context: 220000, input: 160000, output: 32768 })
    for (const id of Object.keys(models)) expect(models[id].limit).toEqual(exported[id].limit)
    globalThis.fetch = async () => new Response(null, { status: 503 })
    expect(await plugin.provider.models(provider.xingchi, { auth: { type: "api", key: "sk-test" } }))
      .toBe(provider.xingchi.models)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("Magpie keeps the existing GPT-5 models and adds the new Astra aliases", async () => {
  const plugin = await XingchiPlugin({}, {})
  const provider = {}
  await plugin.config({ provider })
  const { models } = provider.xingchi
  for (const id of ["gpt-6", "gpt-6-astra", "gpt-6.2-astra", "gpt-6.3-astra", "gpt-5.4", "gpt-5.5"]) {
    expect(models[id].limit).toStrictEqual({ context: 1050000, output: 128000 })
  }
  expect(models["gpt-5.4"].variants).not.toHaveProperty("max")
  expect(models["gpt-5.4-mini"].limit).toEqual({ context: 400000, output: 128000 })
  expect(models["gpt-5.3-codex-spark"].limit).toEqual({ context: 128000, output: 32000 })
})

test("config exporter accepts a password prompt and a path, never a command-line key", () => {
  expect(parseArgs([])).toEqual({ output: undefined })
  expect(parseArgs(["--output", "opencode.xingchi.jsonc"])).toEqual({ output: "opencode.xingchi.jsonc" })
  expect(parseArgs(["--help"])).toEqual({ help: true })
  expect(() => parseArgs(["--key", "sk-secret"])).toThrow("Unknown argument")
})

test("config exporter honors only the installed Xingchi plugin's model limits", () => {
  const pluginPath = "./local-checkout"
  expect(pluginModelLimits({ plugins: [
    { spec: "some-other-provider", options: { modelLimits: { "gpt-6.3-astra": { context: 1 } } } },
    { spec: "fork/magpie-plugin-xingchi", options: { modelLimits: { "gpt-6.3-astra": { context: 777000 } } } },
    { spec: pluginPath, options: { modelLimits: { "gpt-6.3-astra": { context: 640000 } } } },
  ] }, pluginPath)).toEqual({ "gpt-6.3-astra": { context: 640000 } })
  expect(pluginModelLimits({ plugins: [
    { spec: "postdare/magpie-plugin-xingchi", off: true, options: { modelLimits: { "gpt-6.3-astra": { context: 2 } } } },
    { spec: "fork/magpie-plugin-xingchi", options: { modelLimits: { "gpt-6.3-astra": { context: 777000 } } } },
  ] }, pluginPath)).toEqual({ "gpt-6.3-astra": { context: 777000 } })
})
