// OASIS playground: providers, key detection and model cards.
//
// Pure functions with no DOM access, so they can be tested in Node. The
// playground calls detectProvider() on whatever key the visitor pastes, loads
// that provider's /models list and turns every entry into a card with
// describeModel(): family, maker, tier, speed and capability badges.

export const PROVIDERS = {
  apinex: { label: 'APInex', base: 'https://api.apinex.bond/v1', keyEnv: 'APINEX_API_KEY', provider: 'apinex', usage: true, keyUrl: 'https://apinex.bond', prefer: ['free/deepseek-v4.1-flash', 'free/glm-5.3-flash', 'free/kimi-k3', 'free/qwen-3.8-max', 'deepseek-v4.1-flash', 'glm-5.3-flash'] },
  openrouter: { label: 'OpenRouter', base: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY', provider: 'openrouter', usage: true, keyUrl: 'https://openrouter.ai/keys', prefer: ['openrouter/free', 'openrouter/auto'] },
  openai: { label: 'OpenAI', base: 'https://api.openai.com/v1', keyEnv: 'OPENAI_API_KEY', provider: 'openai', usage: true, keyUrl: 'https://platform.openai.com/api-keys', prefer: ['gpt-6.1-mini', 'gpt-5-mini', 'gpt-4.1-mini', 'gpt-4o-mini'], filter: (id) => /^(gpt|o\d|chatgpt)/i.test(id) && !/(audio|realtime|tts|transcribe|search|image|embedding|moderation|instruct)/i.test(id) },
  groq: { label: 'Groq', base: 'https://api.groq.com/openai/v1', keyEnv: 'GROQ_API_KEY', provider: 'groq', keyUrl: 'https://console.groq.com/keys', prefer: ['llama-3.3-70b-versatile'], filter: (id) => !/(whisper|tts|guard|playai)/i.test(id) },
  gemini: { label: 'Google Gemini', base: 'https://generativelanguage.googleapis.com/v1beta/openai', keyEnv: 'GEMINI_API_KEY', provider: 'gemini', keyUrl: 'https://aistudio.google.com/apikey', prefer: ['gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-3.5-flash', 'gemini-3.8-flash', 'gemini-flash-latest'], filter: (id) => /gemini|gemma/i.test(id) && !/(embedding|aqa|imagen|tts|image|banana|live|transcribe|translate|native-audio|lyria|robotics|computer-use|decision|genie|deep-research|antigravity|omni|customtools)/i.test(id), cleanId: (id) => id.replace(/^models\//, '') },
  xai: { label: 'xAI', base: 'https://api.x.ai/v1', keyEnv: 'XAI_API_KEY', provider: 'xai', keyUrl: 'https://console.x.ai', prefer: ['grok-4-fast', 'grok-3-mini'], filter: (id) => !/(image|vision-beta)/i.test(id) },
  cerebras: { label: 'Cerebras', base: 'https://api.cerebras.ai/v1', keyEnv: 'CEREBRAS_API_KEY', provider: 'cerebras', keyUrl: 'https://cloud.cerebras.ai', prefer: ['llama-3.3-70b', 'qwen-3-32b'] },
  mistral: { label: 'Mistral', base: 'https://api.mistral.ai/v1', keyEnv: 'MISTRAL_API_KEY', provider: 'mistral', keyUrl: 'https://console.mistral.ai/api-keys', prefer: ['mistral-small-latest'], filter: (id) => !/(embed|moderation|ocr)/i.test(id) },
  pollinations: { label: 'Pollinations (free, no key)', short: 'Pollinations', base: 'https://text.pollinations.ai/openai', keyless: true, models: 'https://text.pollinations.ai/models', keyUrl: 'https://enter.pollinations.ai', prefer: ['openai-fast', 'openai'] },
  custom: { label: 'Custom OpenAI-compatible URL', short: 'Custom', base: '', keyEnv: 'OASIS_API_KEY', prefer: [] }
};

// Key prefixes are documented by each provider; the first match wins, so the
// specific ones come before OpenAI's generic "sk-".
const KEY_PATTERNS = [
  [/^sk-apx/i, 'apinex'],
  [/^sk-or-/i, 'openrouter'],
  [/^gsk_/, 'groq'],
  [/^AIza[\w-]{20,}/, 'gemini'],
  // Google AI Studio's newer keys start with "AQ." instead of "AIza".
  [/^AQ\.[\w-]{20,}/, 'gemini'],
  [/^xai-/i, 'xai'],
  [/^csk-/i, 'cerebras'],
  [/^sk-ant-/i, 'anthropic'],
  [/^(sk-proj-|sk-svcacct-|sk-[A-Za-z0-9]{20,})/, 'openai']
];

/** Which provider a pasted key belongs to, or '' when the prefix is unknown. */
export function detectProvider(key) {
  const k = String(key || '').trim();
  if (!k) return '';
  for (const [re, id] of KEY_PATTERNS) if (re.test(k)) return id;
  return '';
}

// Families, matched against the model id (vendor prefixes such as
// "anthropic/" and tier prefixes such as "free/" are stripped first).
const FAMILIES = [
  [/claude|opus|sonnet|haiku/, 'Claude', 'Anthropic', '#D97757'],
  [/^(gpt|o\d\b|o\d-|chatgpt|openai)/, 'GPT', 'OpenAI', '#10A37F'],
  [/gemma/, 'Gemma', 'Google', '#1A73E8'],
  [/gemini/, 'Gemini', 'Google', '#4285F4'],
  [/deepseek/, 'DeepSeek', 'DeepSeek', '#4D6BFE'],
  [/glm|zhipu|chatglm/, 'GLM', 'Zhipu AI', '#3859FF'],
  [/kimi|moonshot/, 'Kimi', 'Moonshot AI', '#8B5CF6'],
  [/qwen|qwq/, 'Qwen', 'Alibaba', '#615CED'],
  [/minimax|abab/, 'MiniMax', 'MiniMax', '#F23F5D'],
  [/mimo/, 'MiMo', 'Xiaomi', '#FF6900'],
  [/grok/, 'Grok', 'xAI', '#9CA3AF'],
  [/llama|maverick|scout/, 'Llama', 'Meta', '#0668E1'],
  [/muse/, 'Muse', 'Meta', '#0668E1'],
  [/mistral|mixtral|codestral|magistral|devstral|ministral|pixtral/, 'Mistral', 'Mistral AI', '#FA520F'],
  [/nemotron/, 'Nemotron', 'NVIDIA', '#76B900'],
  [/^hy\d|hunyuan/, 'Hunyuan', 'Tencent', '#0052D9'],
  [/command|aya/, 'Command', 'Cohere', '#39594D'],
  [/phi-?\d/, 'Phi', 'Microsoft', '#00A4EF'],
  [/drex/, 'Drex', 'Independent', '#14B8A6'],
  [/jev/, 'Jev', 'Independent', '#EAB308']
];

const FAST = /(?:^|[-_.\s/])(flash\w*|mini|nano|haiku|lite|fast|turbo|instant|small|8b|7b|3b|1b|a3b|luna|spark|scout)(?=$|[-_.\s:])/;
const STRONG = /(opus|-pro\b|-max\b|ultra|large|sol|astra|argon|carbon|405b|k3\b|k3\.|v4-pro|sonnet|terra|wonder|maverick|-m4|5\.4)/;
const REASONING = /(reason|think|r1\b|-r1|qwq|o\d\b|o\d-|magistral|deepseek-v4|kimi-k3|glm-5|grok-4)/;
const VISION = /(vision|vl\b|-vl|gemini|gpt-4o|gpt-5|gpt-6|claude|pixtral|llama-4|omni)/;
const CODE = /(coder|code|codestral|devstral)/;

const titleCase = (s) => s.replace(/(^|[\s-])([a-z])/g, (_, a, b) => a + b.toUpperCase());

/** Turns a model-list entry into the data a model card shows. */
export function describeModel(entry, providerId = '') {
  const raw = typeof entry === 'string' ? { id: entry } : entry || {};
  const provider = PROVIDERS[providerId] || {};
  let id = String(raw.id || raw.name || '');
  if (provider.cleanId) id = provider.cleanId(id);
  const lower = id.toLowerCase();
  const tierFree = /^free\//.test(lower) || /:free$/.test(lower) || lower === 'openrouter/free'
    || (raw.pricing && Number(raw.pricing.prompt) === 0 && Number(raw.pricing.completion) === 0)
    || raw.isFree === true || provider.keyless === true;
  const bare = lower.replace(/^free\//, '').replace(/:free$/, '').replace(/^[a-z0-9-]+\//, '');
  const fam = FAMILIES.find(([re]) => re.test(bare)) || [null, raw.owned_by && !/^(openai|system|organization)/i.test(raw.owned_by) ? titleCase(raw.owned_by) : 'Model', raw.owned_by || '', '#7A8E7F'];
  const tags = [];
  const caps = raw.architecture?.input_modalities || raw.input_modalities || [];
  const visionKnown = Array.isArray(caps) && caps.length ? caps.includes('image') : (typeof raw.vision === 'boolean' ? raw.vision : null);
  if (FAST.test(bare)) tags.push('fast');
  if (STRONG.test(bare) && !FAST.test(bare)) tags.push('strong');
  if (raw.reasoning === true || (raw.reasoning !== false && REASONING.test(bare))) tags.push('reasoning');
  if (visionKnown ?? VISION.test(bare)) tags.push('vision');
  if (CODE.test(bare)) tags.push('code');
  if (/uncensored/.test(bare)) tags.push('uncensored');
  const tools = raw.tools === false || /uncensored/.test(bare) ? false : (raw.tools === true || (raw.supported_parameters || []).includes('tools') ? true : null);
  const context = Number(raw.context_length || raw.context_window || raw.top_provider?.context_length || 0) || 0;
  const name = raw.name && raw.name !== id && !/^models\//.test(raw.name) ? String(raw.name).replace(/^[^:]+:\s*/, '') : prettyName(bare);
  return {
    id,
    name,
    family: fam[1],
    maker: fam[2],
    color: fam[3],
    free: Boolean(tierFree),
    tags,
    tools,
    context,
    description: String(raw.description || '').slice(0, 220),
    price: raw.pricing ? priceLabel(raw.pricing) : ''
  };
}

const BRAND = { Deepseek: 'DeepSeek', Minimax: 'MiniMax', Mimo: 'MiMo', Flashx: 'FlashX', Openai: 'OpenAI', Qwq: 'QwQ', Chatgpt: 'ChatGPT' };

export function prettyName(bare) {
  return bare
    .replace(/[-_]/g, ' ')
    .replace(/\b(gpt|glm|hy|vl|ai)\b/gi, (m) => m.toUpperCase())
    .replace(/\b([a-z])/g, (m) => m.toUpperCase())
    .replace(/\b(\d+)b\b/gi, '$1B')
    .replace(/\b[Aa](\d+)b\b/g, 'A$1B')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b(Deepseek|Minimax|Mimo|Flashx|Openai|Qwq|Chatgpt)\b/g, (m) => BRAND[m] || m);
}

function priceLabel(pricing) {
  const p = Number(pricing.prompt) * 1e6, c = Number(pricing.completion) * 1e6;
  if (!Number.isFinite(p) || !Number.isFinite(c)) return '';
  if (p === 0 && c === 0) return 'free';
  const f = (n) => (n >= 10 ? n.toFixed(0) : n >= 1 ? n.toFixed(1) : n.toFixed(2));
  return `$${f(p)} in · $${f(c)} out per 1M`;
}

export const formatContext = (n) => (!n ? '' : n >= 1e6 ? (n / 1e6).toFixed(n % 1e6 ? 1 : 0) + 'M ctx' : Math.round(n / 1000) + 'K ctx');

/** Normalises a /models response into sorted cards. */
export function modelCards(data, providerId = '') {
  const provider = PROVIDERS[providerId] || {};
  const list = Array.isArray(data) ? data : (data?.data || data?.models || []);
  const seen = new Set();
  const cards = [];
  for (const entry of list) {
    const card = describeModel(entry, providerId);
    if (!card.id || seen.has(card.id)) continue;
    if (provider.filter && !provider.filter(card.id)) continue;
    seen.add(card.id);
    cards.push(card);
  }
  // Free first, then by family, newest version first (gemini-3.8 before gemini-2.5).
  const version = (id) => Number(/(\d+(?:\.\d+)?)/.exec(id.replace(/^free\//, ''))?.[1] || 0);
  return cards.sort((a, b) => Number(b.free) - Number(a.free) || a.family.localeCompare(b.family) || version(b.id) - version(a.id) || a.id.localeCompare(b.id));
}

/** The model to start on: the saved one if still listed, then the provider's preference list, then a free fast one. */
export function pickDefaultModel(cards, providerId, saved = '') {
  if (!cards.length) return saved || '';
  const ids = new Set(cards.map((c) => c.id));
  if (saved && ids.has(saved)) return saved;
  for (const id of PROVIDERS[providerId]?.prefer || []) if (ids.has(id)) return id;
  const score = (c) => (c.free ? 4 : 0) + (c.tags.includes('fast') ? 2 : 0) + (c.tools === false ? -3 : 0) + (c.tags.includes('uncensored') ? -5 : 0);
  return [...cards].sort((a, b) => score(b) - score(a))[0].id;
}

/**
 * Pulls the message and type out of an error body. Providers disagree on the
 * shape: OpenAI sends {error:{message,type}}, Google wraps that in an array,
 * some send {message} or {error:"text"}, and some send plain text.
 */
export function parseErrorBody(text) {
  let message = String(text || ''), type = '';
  try {
    let j = JSON.parse(message);
    if (Array.isArray(j)) j = j[0] || {};
    const e = j.error && typeof j.error === 'object' ? j.error : j;
    message = e.message || j.message || (typeof j.error === 'string' ? j.error : message);
    type = String(e.type || e.status || e.code || '');
  } catch { /* plain text */ }
  return { message: String(message), type };
}

/** Classifies an endpoint error so the playground can offer the right fix. */
export function classifyError(status, message = '', type = '') {
  const m = String(message);
  if (/billing|balance|top ?up|subscription|credit|payment|quota exceeded|insufficient_quota/i.test(m + ' ' + type) || status === 402) {
    const url = /(https?:\/\/[^\s"')]+)/.exec(m)?.[1] || '';
    return { kind: 'billing', url: url.replace(/[.,;]+$/, '') };
  }
  if (status === 429 || /rate.?limit|too many requests|resource.?exhausted/i.test(m + ' ' + type)) {
    const wait = /(?:retry|try again)[^\d]{0,20}(\d+(?:\.\d+)?)\s*s/i.exec(m) || /(\d+)\s*seconds?/i.exec(m);
    return { kind: 'rate', retryAfter: wait ? Math.ceil(Number(wait[1])) : 0 };
  }
  if (status === 401 || status === 403) return { kind: 'auth' };
  // Retired or unknown models. Google names the replacement ("use models/X").
  if (status === 404 || /no longer available|deprecated|model.{0,40}(not found|does not exist|invalid|unknown|not supported)|invalid model/i.test(m)) {
    const suggest = /(?:use|switch to|try)\s+(?:the\s+)?(?:models\/)?([A-Za-z0-9][\w.:/-]*[A-Za-z0-9])/i.exec(m)?.[1] || '';
    return { kind: 'model', suggest: /^(the|a|an|it|this)$/i.test(suggest) ? '' : suggest };
  }
  if ((status === 400 || status === 422) && /tool|function/i.test(m)) return { kind: 'tools' };
  if (status === 500 || status === 502 || status === 503 || status === 504 || status === 529 || /overloaded|high demand|temporarily unavailable|try again later|UNAVAILABLE/.test(m + ' ' + type)) return { kind: 'busy' };
  return { kind: 'http' };
}

// Models often answer in LaTeX even when asked not to. The playground has no
// maths renderer, so common LaTeX becomes readable Unicode: $O(\sqrt{n})$ ->
// O(√n), $a \times b \le c^2$ -> a × b ≤ c². Prices such as "$5 and $10" are
// left alone because they contain no LaTeX markers. Code spans and fences are
// never touched.
const TEX = { times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓', le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', equiv: '≡', sim: '∼', propto: '∝', infty: '∞', to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftrightarrow: '⇔', implies: '⇒', iff: '⇔', in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', cup: '∪', cap: '∩', emptyset: '∅', forall: '∀', exists: '∃', neg: '¬', land: '∧', lor: '∨', sum: '∑', prod: '∏', int: '∫', partial: '∂', nabla: '∇', ldots: '…', cdots: '⋯', dots: '…', alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', theta: 'θ', lambda: 'λ', mu: 'μ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', phi: 'φ', varphi: 'φ', omega: 'ω', Delta: 'Δ', Gamma: 'Γ', Theta: 'Θ', Lambda: 'Λ', Sigma: 'Σ', Phi: 'Φ', Omega: 'Ω', Pi: 'Π', log: 'log', ln: 'ln', sin: 'sin', cos: 'cos', tan: 'tan', exp: 'exp', min: 'min', max: 'max', lim: 'lim', mod: 'mod', quad: ' ', qquad: '  ', ',': ' ', ';': ' ', '!': '', ' ': ' ', '%': '%', '$': '$', '{': '{', '}': '}', '_': '_', '&': '&', '#': '#' };
const SUP = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', n: 'ⁿ', i: 'ⁱ', k: 'ᵏ', x: 'ˣ', T: 'ᵀ' };
const SUB = { 0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉', '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎', i: 'ᵢ', j: 'ⱼ', k: 'ₖ', n: 'ₙ', m: 'ₘ', x: 'ₓ' };
const script = (text, map, mark) => ([...text].every((c) => map[c]) ? [...text].map((c) => map[c]).join('') : mark + (text.length > 1 ? '(' + text + ')' : text));

export function texToUnicode(tex) {
  let t = String(tex).trim();
  for (let i = 0; i < 4; i++) {
    t = t
      .replace(/\\(?:text|mathrm|mathbf|mathit|operatorname|textbf|mathcal|mathbb)\s*\{([^{}]*)\}/g, '$1')
      .replace(/\\[dt]?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, (_, a, b) => (/^[\w.]+$/.test(a) ? a : '(' + a + ')') + '/' + (/^[\w.]+$/.test(b) ? b : '(' + b + ')'))
      .replace(/\\sqrt\s*\[([^\]]+)\]\s*\{([^{}]*)\}/g, (_, n, x) => (n === '3' ? '∛' : n === '4' ? '∜' : n + '√') + (/^\w+$/.test(x) ? x : '(' + x + ')'))
      .replace(/\\sqrt\s*\{([^{}]*)\}/g, (_, x) => '√' + (/^\w+$/.test(x) ? x : '(' + x + ')'))
      .replace(/\\(?:left|right|big|Big|bigg|Bigg)\s*([()[\]|.]|\\[{}|])/g, (_, d) => (d === '.' ? '' : d.replace('\\', '')))
      .replace(/\^\s*\{([^{}]*)\}/g, (_, x) => script(x, SUP, '^'))
      .replace(/_\s*\{([^{}]*)\}/g, (_, x) => script(x, SUB, '_'));
  }
  return t
    .replace(/\^([\w+-])/g, (_, x) => script(x, SUP, '^'))
    .replace(/_([\w])/g, (_, x) => script(x, SUB, '_'))
    .replace(/\\([A-Za-z]+|[,;! %${}_&#])/g, (m, name) => (name in TEX ? TEX[name] : m))
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const looksLikeTex = (body) => /\\[A-Za-z]|[\^_]|^[A-Za-z]$/.test(body) && !/^\d+([.,]\d+)?$/.test(body);

/** Rewrites $…$, $$…$$, \(…\) and \[…\] outside code into readable text. */
export function prettifyMath(markdown) {
  return String(markdown || '').split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/).map((part, i) => {
    if (i % 2) return part;
    return part
      .replace(/\$\$([\s\S]+?)\$\$/g, (_, b) => '\n\n' + texToUnicode(b) + '\n\n')
      .replace(/\\\[([\s\S]+?)\\\]/g, (_, b) => '\n\n' + texToUnicode(b) + '\n\n')
      .replace(/\\\((.+?)\\\)/g, (_, b) => texToUnicode(b))
      .replace(/(^|[^\\$\w])\$(?!\s)([^$\n]{1,300}?)(?<!\s)\$(?![\w$])/g, (m, pre, b) => (looksLikeTex(b) ? pre + texToUnicode(b) : m));
  }).join('');
}
