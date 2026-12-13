export const BASE_URL = "https://api.xingchiapi.com/v1"
export const DEFAULT_USER_AGENT = "opencode/1.19.6"
const STANDARD = ["low", "medium", "high", "xhigh"]
const EFFORTS = [...STANDARD, "max"]
const LARGE_WINDOW = { context: 1050000, output: 128000 }
const FALLBACK = { context: 128000, output: 32768 }

// 星驰「使用 API 密钥 → OpenCode」的 OpenAI 模板是静态的，不能据此判断账号权限。
// 登录后只给 /models 返回的 id 补规格。保留原插件的 codex-auto-review 兜底项。
export const MODELS = {
  "gpt-5.6": { name: "GPT-5.6 (Sol)", ...LARGE_WINDOW, efforts: EFFORTS },
  "gpt-5.6-sol": { name: "GPT-5.6 Sol", ...LARGE_WINDOW, efforts: EFFORTS },
  "gpt-5.6-terra": { name: "GPT-5.6 Terra", ...LARGE_WINDOW, efforts: EFFORTS },
  "gpt-5.6-luna": { name: "GPT-5.6 Luna", ...LARGE_WINDOW, efforts: EFFORTS },
  "gpt-6": { name: "GPT-6 (Astra)", ...LARGE_WINDOW, efforts: EFFORTS },
  "gpt-6-astra": { name: "GPT-6 Astra", ...LARGE_WINDOW, efforts: EFFORTS },
  "gpt-6-sol": { name: "GPT-6 Sol", ...LARGE_WINDOW, efforts: EFFORTS, toggle: true },
  "gpt-6-luna": { name: "GPT-6 Luna", ...LARGE_WINDOW, efforts: EFFORTS, toggle: true },
  "gpt-6.1-sol": { name: "GPT-6.1 Sol", ...LARGE_WINDOW, efforts: EFFORTS },
  "gpt-6.1-terra": { name: "GPT-6.1 Terra", ...LARGE_WINDOW, efforts: EFFORTS, toggle: true },
  "gpt-6.2-sol": { name: "GPT-6.2 Sol", ...LARGE_WINDOW, efforts: EFFORTS },
  "gpt-6.2-astra": { name: "GPT-6.2 Astra", ...LARGE_WINDOW, efforts: EFFORTS },
  "gpt-6.3-astra": { name: "GPT-6.3 Astra", ...LARGE_WINDOW, efforts: EFFORTS },
  "gpt-5.5": { name: "GPT-5.5", ...LARGE_WINDOW, efforts: STANDARD },
  "gpt-5.4": { name: "GPT-5.4", ...LARGE_WINDOW, efforts: STANDARD },
  "gpt-5.2": { name: "GPT-5.2", context: 400000, output: 128000, efforts: STANDARD },
  "gpt-5.4-mini": { name: "GPT-5.4 Mini", context: 400000, output: 128000, efforts: STANDARD },
  "gpt-5.3-codex-spark": { name: "GPT-5.3 Codex Spark", context: 128000, output: 32000, efforts: STANDARD },
  "codex-mini-latest": { name: "Codex Mini", context: 200000, output: 100000, efforts: ["low", "medium", "high"] },
  "codex-auto-review": { name: "Codex Auto Review", ...FALLBACK, efforts: STANDARD },
}

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/
const NON_TEXT_MODEL = /^(?:gpt-image|dall-e|text-embedding|embedding|whisper|tts|sora|omni-moderation)(?:-|$)/i

function isTextModel(id, row) {
  if (typeof id !== "string" || !MODEL_ID.test(id) || NON_TEXT_MODEL.test(id)) return false
  if (id === "prototype" || Object.hasOwn(Object.prototype, id)) return false
  return [row?.modalities?.input, row?.modalities?.output].every(
    (types) => !Array.isArray(types) || !types.length || types.includes("text"),
  )
}

// 星驰模板只给总窗和输出。Magpie 会把显式 input 当作 OpenCode 的窗口，
// 因此只在用户指定时传入，避免在 OpenCode 预留压缩缓冲之前再扣一次输出上限。
function modelLimit(id, override = {}) {
  const spec = MODELS[id] ?? FALLBACK
  if (
    !override || typeof override !== "object" || Array.isArray(override) ||
    Object.keys(override).some((key) => !["context", "input", "output"].includes(key))
  ) {
    throw new Error(`modelLimits[${JSON.stringify(id)}] must contain only context, input, output`)
  }
  const { context = spec.context, output = spec.output, input } = override
  const limit = { context, output }
  if (input !== undefined) limit.input = input
  if (!Object.values(limit).every((n) => Number.isSafeInteger(n) && n > 0) || output >= context) {
    throw new Error(`modelLimits[${JSON.stringify(id)}] must use positive safe integers with output < context`)
  }
  if (input !== undefined && input > context - output) {
    throw new Error(`modelLimits[${JSON.stringify(id)}] requires input + output <= context`)
  }
  return limit
}

// Magpie 和直连导出共用过滤、去重、限额和推理档位；只在 Magpie 侧探测工具。
export function modelCatalog(rows, modelLimits = {}) {
  if (!Array.isArray(rows)) throw new Error("Xingchi returned an invalid model list")
  if (!modelLimits || typeof modelLimits !== "object" || Array.isArray(modelLimits)) {
    throw new Error("modelLimits must be an object keyed by model ID")
  }
  const models = {}
  for (const row of rows) {
    const id = typeof row === "string" ? row : row?.id
    if (!isTextModel(id, row) || Object.hasOwn(models, id)) continue
    const spec = MODELS[id]
    // 导出后 OpenCode 会展开 {env:...} / {file:...}，不要把网关提供的占位符写进配置。
    const name = typeof row?.display_name === "string" && !row.display_name.includes("{") ? row.display_name.trim() : ""
    const levels = Array.isArray(row?.reasoning_levels) ? row.reasoning_levels : []
    const efforts = spec?.efforts ?? levels.filter((value) => EFFORTS.includes(value))
    const variants = spec?.toggle ? ["none", ...efforts] : efforts
    const input = Array.isArray(row?.modalities?.input)
      ? row.modalities.input.filter((value) => ["text", "image", "pdf", "audio", "video"].includes(value))
      : []
    models[id] = {
      id,
      name: spec?.name ?? (name || id),
      limit: modelLimit(id, modelLimits[id]),
      reasoning: efforts.length > 0 || row?.reasoning === true,
      tool_call: row?.tool_call !== false,
      modalities: { input: input.length ? input : ["text"] },
      variants: Object.fromEntries(variants.map((level) => [level, {}])),
    }
  }
  return models
}

export function buildOpenCodeConfig(rows, { modelLimits } = {}) {
  const models = {}
  for (const entry of Object.values(modelCatalog(rows, modelLimits))) {
    const { id, name, limit, variants, modalities } = entry
    const effort = Object.keys(variants).filter((level) => level !== "none")
    const reasoning = { supported: entry.reasoning }
    if (variants.none) reasoning.toggle = true
    if (effort.length) reasoning.effort = effort
    models[id] = {
      name,
      limit,
      body: { store: false },
      capabilities: { tools: entry.tool_call, input: modalities.input, output: ["text"], reasoning },
    }
  }
  const ids = Object.keys(models)
  if (!ids.length) throw new Error("This API key has no usable text models in its Xingchi account group")
  const defaultID = ids.includes("gpt-6.3-astra") ? "gpt-6.3-astra" : ids[0]

  return {
    $schema: "https://opencode.ai/config.json",
    model: `xingchi/${defaultID}`,
    providers: {
      xingchi: {
        name: "星驰 Xingchi",
        package: "@opencode/ai/providers/openai/responses",
        env: ["XINGCHI_API_KEY"],
        settings: { baseURL: BASE_URL },
        headers: { "User-Agent": DEFAULT_USER_AGENT },
        models,
      },
    },
  }
}

export async function fetchModelRows(apiKey, { baseUrl = BASE_URL, ua = DEFAULT_USER_AGENT, fetchImpl = fetch } = {}) {
  if (typeof apiKey !== "string" || !/^[\x21-\x7e]+$/.test(apiKey.trim())) {
    throw new Error("Enter a valid Xingchi API key")
  }
  const response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/models`, {
    headers: { authorization: `Bearer ${apiKey.trim()}`, "user-agent": ua },
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  })
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Xingchi rejected the API key (HTTP ${response.status})`)
    }
    throw new Error(`Could not load Xingchi models (HTTP ${response.status})`)
  }
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new Error("Xingchi returned an invalid model-list response")
  }
  if (!Array.isArray(payload?.data)) throw new Error("Xingchi returned an invalid model list")
  return payload.data
}

export async function fetchOpenCodeConfig(apiKey, { fetchImpl, modelLimits } = {}) {
  const rows = await fetchModelRows(apiKey, { fetchImpl })
  return buildOpenCodeConfig(rows, { modelLimits })
}
