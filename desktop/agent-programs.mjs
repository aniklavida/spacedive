// Plans with Codex or OpenCode as installed on this computer, with their own
// sign-in. Both run unmodified, with their tools switched off: they read one
// screenshot and answer with a plan. This app alone can move the pointer.
import { execFile, spawn } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readReply } from '../core/actions.mjs'
import { plannerPrompt, buildRequestText, reviewerPrompt } from './responses-model.mjs'
import { planFromWords } from './plan-stream.mjs'
import { findProgram, programEnvironment } from './programs.mjs'

const replyLimit = 4 * 1024 * 1024
const jsonOnly =
  '\nBegin the reply with { and end it with }. Put anything you want to say in the done text. Never call a tool.'

// Names that a version of Codex does not know are ignored by it.
const codexTools = [
  'shell_tool',
  'unified_exec',
  'view_image',
  'apps',
  'plugins',
  'hooks',
  'goals',
  'browser_use',
  'browser_use_external',
  'in_app_browser',
  'computer_use',
  'image_generation',
  'multi_agent',
  'skill_search',
  'tool_suggest',
]

const programs = {
  codex: {
    title: 'Codex',
    signIn: ['login'],
    install: 'https://learn.chatgpt.com/docs/codex/cli',
    files: ({ system }) => ({ 'instructions.md': system }),
    command: ({ model, folder, imageFile }) => [
      ...['exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules'],
      ...['--sandbox', 'read-only', '--image', imageFile],
      ...codexTools.flatMap((name) => ['-c', `features.${name}=false`]),
      ...['-c', 'web_search="disabled"', '-c', 'model_reasoning_effort="low"'],
      ...['-c', 'model_instructions_file=' + JSON.stringify(join(folder, 'instructions.md'))],
      ...(model && model !== 'default' ? ['--model', model] : []),
      '-',
    ],
    read(entry, reply) {
      if (entry.type === 'item.completed' && entry.item?.type === 'agent_message')
        reply.text = entry.item.text
      if (entry.type === 'turn.failed') reply.problem = String(entry.error?.message ?? 'failed')
    },
  },
  opencode: {
    title: 'OpenCode',
    signIn: ['auth', 'login'],
    install: 'https://opencode.ai/docs/',
    files: ({ system }) => ({
      'opencode.json': JSON.stringify({
        $schema: 'https://opencode.ai/config.json',
        share: 'disabled',
        agents: {
          spacedive: {
            description: 'Reads the screen and answers with a plan',
            mode: 'primary',
            system,
            permissions: [{ action: '*', resource: '*', effect: 'deny' }],
          },
        },
      }),
    }),
    // A title of its own saves a second request that would invent one.
    command: ({ model, imageFile }) => [
      ...['run', '--format', 'json', '--agent', 'spacedive', '--title', 'Spacedive'],
      ...['--model', model, '--file', imageFile],
    ],
    read(entry, reply) {
      if (entry.sessionID) reply.session = entry.sessionID
      if (entry.type === 'text') reply.text = (reply.text ?? '') + (entry.part?.text ?? '')
      if (entry.type === 'error') reply.problem = [entry.error?.type, entry.error?.message].join(' ')
    },
    // OpenCode keeps every session. This one holds an image of the screen.
    forget: (session) => ['session', 'delete', session],
  },
}

export const agentPrograms = Object.freeze(Object.keys(programs))
export const describeProgram = (name) => {
  const { title, signIn, install } = programs[name]
  return { title, signIn, install }
}

export const openCodeModel = /^[a-z0-9][a-z0-9._+-]*\/[a-z0-9][a-z0-9._+/:@-]{0,140}(?:#[a-z]{1,16})?$/i
const isQuick = (id) => Number(/flash|haiku|mini|luna|fast|lite/i.test(id))

const capture = (program, args, run, timeout = 15_000) =>
  new Promise((resolve) =>
    run(
      program,
      args,
      { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: programEnvironment(program) },
      (problem, stdout, stderr) =>
        resolve({ ok: !problem, text: String(stdout ?? ''), notes: String(stderr ?? '') }),
    ),
  )

// OpenCode serves its free models only to people who work in OpenCode itself.
// Those people can use Spacedive as a tool there, so free models stay out here.
export function usableModels(reply) {
  const entries = Array.isArray(reply?.data) ? reply.data : []
  return entries
    .filter(
      ({ enabled, status, capabilities, providerID, cost }) =>
        enabled !== false &&
        status !== 'deprecated' &&
        capabilities?.input?.includes('image') &&
        capabilities.output?.includes('text') &&
        !(providerID === 'opencode' && cost?.every(({ input, output }) => !input && !output)),
    )
    .map(({ providerID, id, name, variants }) => {
      // One short step at a time needs little thinking, so take the quickest variant.
      const quick = ['none', 'minimal', 'low'].find((level) => variants?.some((v) => v?.id === level))
      return {
        id: `${providerID}/${id}` + (quick ? '#' + quick : ''),
        name: String(name || id).slice(0, 80),
      }
    })
    .filter(({ id }) => openCodeModel.test(id))
    .sort((a, b) => isQuick(b.id) - isQuick(a.id))
    .slice(0, 60)
}

// Whether it is installed and signed in. No account name leaves this function.
export async function agentStatus(name, { program = findProgram(name), run = execFile } = {}) {
  if (!program) return { installed: false, signedIn: false, models: [] }
  if (name === 'codex') {
    const { ok, text, notes } = await capture(program, ['login', 'status'], run)
    return { installed: true, signedIn: ok && /^logged in/im.test(text + '\n' + notes), models: [] }
  }
  const { text } = await capture(program, ['api', 'GET', '/api/model'], run)
  let models = []
  try {
    models = usableModels(JSON.parse(text))
  } catch {
    // An older version or a stopped server reads as not ready.
  }
  return { installed: true, signedIn: models.length > 0, models }
}

function explain(title, problem) {
  if (/quota|usage limit|rate.?limit|insufficient|credit|429|402/i.test(problem))
    return `${title} has reached a usage limit. Try again later or choose another model.`
  if (/auth|sign.?in|log.?in|401|403|api key/i.test(problem)) return `Sign in to ${title} again, then retry.`
  if (/model/i.test(problem)) return `${title} could not use this model. Choose another one.`
  return `${title} could not answer this request. Try again.`
}

export function createAgentProgram(
  name,
  { find = () => findProgram(name), launch = spawn, environment = programEnvironment, limitMs = 60_000 } = {},
) {
  const { title, files, command, read, forget } = programs[name]

  async function ask({ program, folder, args, text, signal }) {
    const child = launch(program, args, {
      cwd: folder,
      // OpenCode looks for its settings where PWD says it was started.
      env: { ...environment(program), PWD: folder },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const { promise, resolve, reject } = Promise.withResolvers()
    const reply = {}
    let pending = '',
      received = 0
    const stop = () => {
      child.kill()
      reject(signal.reason)
    }
    signal.addEventListener('abort', stop, { once: true })
    child.on('error', () =>
      reject(Error(`${title} did not start. Check that it is installed and up to date.`)),
    )
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      received += chunk.length
      if (received > replyLimit) {
        child.kill()
        return reject(Error(`${title} sent an answer that is too long.`))
      }
      pending += chunk
      const lines = pending.split('\n')
      pending = lines.pop()
      for (const line of lines) {
        try {
          read(JSON.parse(line), reply)
        } catch {
          // Notices that are not JSON carry no answer.
        }
      }
    })
    child.once('close', () => {
      try {
        if (pending.trim()) read(JSON.parse(pending), reply)
      } catch {}
      resolve(reply)
    })
    child.stdin.end(text)
    try {
      return await promise
    } finally {
      signal.removeEventListener('abort', stop)
      if (reply.session && forget)
        launch(program, forget(reply.session), {
          cwd: tmpdir(),
          env: environment(program),
          windowsHide: true,
          stdio: 'ignore',
        }).on?.('error', () => {})
    }
  }

  return async function plan(provider, task, image, signal) {
    signal?.throwIfAborted()
    const program = find()
    if (!program) throw Error(`${title} is not installed on this computer.`)
    const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+=*)$/.exec(String(image || ''))
    if (!m) throw Error('Invalid screenshot for ' + title + '.')
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'spacedive-' + name + '-')))
    const limit = AbortSignal.timeout(limitMs)
    const joined = signal ? AbortSignal.any([signal, limit]) : limit
    try {
      const imageFile = join(folder, 'screen.' + m[1])
      writeFileSync(imageFile, Buffer.from(m[2], 'base64'), { mode: 0o600 })
      const system = (task.reviewing ? reviewerPrompt : plannerPrompt) + jsonOnly
      for (const [file, content] of Object.entries(files({ system })))
        writeFileSync(join(folder, file), content, { mode: 0o600 })
      const reply = await ask({
        program,
        folder,
        args: command({ model: provider.model, folder, imageFile }),
        text: buildRequestText(task),
        signal: joined,
      })
      if (!reply.text?.trim()) throw Error(explain(title, reply.problem ?? ''))
      let actions
      try {
        actions = readReply(planFromWords(reply.text), task.controls)
      } catch (cause) {
        throw Error(`${title} gave an answer that could not be used. Please ask again.`, { cause })
      }
      return actions
    } catch (error) {
      signal?.throwIfAborted()
      if (limit.aborted) throw Error(`${title} did not respond within ${limitMs / 1000} seconds.`)
      throw error
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  }
}
