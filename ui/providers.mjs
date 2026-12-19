// Every AI a person can choose on the first screen, and the ways to reach it.
// To add a service with a compatible API, add an entry here and its address in
// desktop/connections.mjs.
//   account  a program on this computer, with its own sign-in
//   key      an API key from the service
//   local    a model server on this computer
//   app      the person talks in that app, and it uses Spacedive as its hands
const claudeModels = [
  ['claude-opus-5-5', 'Opus 5.5, the smartest'],
  ['claude-sonnet-5-5', 'Sonnet 5.5, balanced'],
  ['claude-haiku-5-5', 'Haiku 5.5, the fastest'],
]

export const providers = [
  {
    id: 'claude',
    name: 'Claude',
    tint: '#e08a6a',
    land: 'lava',
    ways: [
      {
        kind: 'account',
        provider: 'claude-code',
        program: 'Claude Code',
        models: claudeModels,
        note: 'Uses the Claude Code on this computer and the plan it is signed in with. Spacedive never sees your password.',
      },
      { kind: 'key', provider: 'anthropic', models: claudeModels, keyPage: 'anthropicKey', hint: 'sk-ant-…' },
      { kind: 'app', apps: ['claude', 'claude-code'] },
    ],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    tint: '#d7e3ea',
    land: 'ocean',
    ways: [
      {
        kind: 'account',
        provider: 'codex',
        program: 'Codex',
        models: [
          ['default', 'Chosen by Codex'],
          ['gpt-6-luna', 'GPT-6 Luna, faster'],
        ],
        note: 'Uses the Codex on this computer and your ChatGPT sign-in. Each step takes about 5 to 10 seconds.',
      },
      { kind: 'key', provider: 'openai', model: 'gpt-6-luna', keyPage: 'openaiKey', hint: 'sk-…' },
      { kind: 'app', apps: ['codex'] },
    ],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    tint: '#f2f2f2',
    land: 'lava',
    ways: [
      {
        kind: 'app',
        apps: ['opencode'],
        note: 'The free way: OpenCode has free models, and they can use Spacedive. Talk in OpenCode and it acts here.',
      },
      {
        kind: 'account',
        provider: 'opencode',
        program: 'OpenCode',
        models: 'listed',
        note: 'Uses a model you set up in OpenCode. Its free models work only inside OpenCode, so pick “From its app” for those.',
      },
    ],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    tint: '#6f8bff',
    land: 'ocean',
    ways: [
      {
        kind: 'key',
        provider: 'deepseek',
        models: [['deepseek-flash', 'DeepSeek Flash, sees the screen']],
        keyPage: 'deepseekKey',
        hint: 'sk-…',
      },
    ],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    tint: '#c9ccd6',
    land: 'ocean',
    ways: [{ kind: 'app', apps: ['cursor'] }],
  },
  {
    id: 'gemini',
    name: 'Gemini',
    tint: '#7fb0ff',
    land: 'jungle',
    ways: [
      {
        kind: 'key',
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        keyPage: 'geminiKey',
        hint: 'Your Gemini API key',
      },
      { kind: 'app', apps: ['antigravity', 'gemini'] },
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    tint: '#a9b4ff',
    land: 'jungle',
    ways: [
      {
        kind: 'key',
        provider: 'openrouter',
        model: 'anthropic/claude-sonnet-5.5',
        keyPage: 'openrouterKey',
        hint: 'sk-or-…',
        note: 'One key for many models. Pick one that can read images.',
      },
    ],
  },
  {
    id: 'ollama',
    name: 'Local model',
    tint: '#f4efe6',
    land: 'lava',
    ways: [
      {
        kind: 'local',
        provider: 'ollama',
        program: 'Ollama',
        model: 'qwen2.5vl',
        address: 'http://127.0.0.1:11434/v1',
      },
      {
        kind: 'local',
        provider: 'lmstudio',
        program: 'LM Studio',
        model: 'qwen2.5-vl-7b-instruct',
        address: 'http://127.0.0.1:1234/v1',
      },
    ],
  },
  {
    id: 'other',
    name: 'Other',
    tint: '#9fd8c8',
    land: 'jungle',
    ways: [
      {
        kind: 'key',
        provider: 'proxy',
        model: '',
        address: '',
        hint: 'API key',
        note: 'Any service that speaks the OpenAI Responses API. The model must read images.',
      },
    ],
  },
]

export const wayNames = {
  account: 'My account',
  key: 'API key',
  local: 'On this computer',
  app: 'From its app',
}
export const wayLabel = (way) => (way.kind === 'local' ? way.program : wayNames[way.kind])
export const findWay = (connected) => {
  for (const provider of providers)
    for (const way of provider.ways) if (way.provider === connected) return { provider, way }
  return null
}
