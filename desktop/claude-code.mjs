// Plans with the Claude Code that is already installed on this computer, so no
// API key is needed here. Claude Code runs unmodified and owns its sign-in: no
// password, token or account name ever reaches this app.
import { execFile, spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CLAUDE_DEFAULT_MODEL, runClaude } from './claude.mjs'
import { findProgram, programEnvironment } from './programs.mjs'

const spareLifetimeMs = 5 * 60_000
const replyLimit = 4 * 1024 * 1024

export const findClaudeCode = ({ env = process.env, ...options } = {}) =>
  findProgram('claude', { env, path: env.SPACEDIVE_CLAUDE_PATH, ...options })

// Only these three facts leave this function. The command also prints an email.
export function claudeCodeStatus({ program = findClaudeCode(), run = execFile } = {}) {
  if (!program) return Promise.resolve({ installed: false, signedIn: false, plan: '' })
  return new Promise((resolve) => {
    run(
      program,
      ['auth', 'status', '--json'],
      { timeout: 10_000, windowsHide: true, env: programEnvironment(program) },
      (_problem, stdout) => {
        let status = {}
        try {
          status = JSON.parse(stdout)
        } catch {
          // An older or broken install reads as signed out.
        }
        const plan = /^[a-z][a-z _-]{1,20}$/i.test(status.subscriptionType ?? '')
          ? status.subscriptionType
          : ''
        resolve({ installed: true, signedIn: status.loggedIn === true, plan })
      },
    )
  })
}

function launchArguments({ model, system, output_config: output }) {
  return [
    ...['-p', '--input-format', 'stream-json', '--output-format', 'stream-json'],
    ...['--verbose', '--include-partial-messages', '--no-session-persistence'],
    // No tools, plugins, hooks or MCP servers: Claude only reads the screen and
    // answers with a plan. This app alone can move the pointer.
    ...['--tools', '', '--safe-mode', '--strict-mcp-config', '--disable-slash-commands'],
    ...['--model', model, '--system-prompt', system],
    ...(output?.effort ? ['--effort', output.effort] : []),
  ]
}

const failureStatus = {
  authentication_failed: 401,
  billing_error: 402,
  rate_limit: 429,
  invalid_request: 400,
}

// One process answers one request. A started spare waits for the next one, so
// the start-up time is spent before the person asks.
export function createClaudeCode({
  find = findClaudeCode,
  launch = spawn,
  environment = programEnvironment,
} = {}) {
  let workFolder,
    spare = null

  function open(request) {
    const program = find()
    if (!program) throw Error('Claude Code is not installed on this computer.')
    workFolder ??= mkdtempSync(join(tmpdir(), 'spacedive-claude-'))
    const child = launch(program, launchArguments(request), {
      cwd: workFolder,
      env: environment(program),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    child.on('error', () => {})
    child.stdin.on('error', () => {})
    return child
  }

  function dropSpare() {
    clearTimeout(spare?.timer)
    spare?.child.kill()
    spare = null
  }

  function keepSpare(request) {
    dropSpare()
    const child = open(request)
    const entry = { child, key: JSON.stringify(launchArguments(request)), timer: null }
    entry.timer = setTimeout(() => spare === entry && dropSpare(), spareLifetimeMs)
    entry.timer.unref?.()
    child.once('exit', () => {
      clearTimeout(entry.timer)
      if (spare === entry) spare = null
    })
    spare = entry
  }

  function takeChild(request) {
    if (spare?.key !== JSON.stringify(launchArguments(request))) {
      dropSpare()
      return open(request)
    }
    const { child, timer } = spare
    clearTimeout(timer)
    spare = null
    return child
  }

  // Speaks the same interface as fetch on the Messages API, so one planner
  // reads both. Claude Code forwards the original stream events unchanged.
  function send(_url, { body, signal }) {
    const request = JSON.parse(body)
    signal?.throwIfAborted()
    const child = takeChild(request)
    const { promise, resolve, reject } = Promise.withResolvers()
    const encoder = new TextEncoder()
    let events,
      settled = false,
      answered = false,
      received = 0,
      pending = ''
    const replies = new ReadableStream({
      start(controller) {
        events = controller
      },
      cancel: () => finish(),
    })

    function finish(problem) {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      child.kill()
      if (problem) {
        reject(problem)
        events.error(problem)
        return
      }
      events.close()
      // The next step of a task almost always follows within seconds.
      try {
        keepSpare(request)
      } catch {
        // A missing spare only costs the start-up time of the next request.
      }
    }
    const onAbort = () => finish(signal.reason)
    signal?.addEventListener('abort', onAbort, { once: true })

    function readLine(line) {
      const entry = JSON.parse(line)
      if (entry.type === 'stream_event') {
        if (!request.stream) return
        if (!answered) resolve(new Response(replies, { headers: { 'content-type': 'text/event-stream' } }))
        answered = true
        events.enqueue(encoder.encode('data: ' + JSON.stringify(entry.event) + '\n\n'))
        if (entry.event.type === 'message_stop') finish()
      } else if (entry.type === 'assistant' && entry.error) {
        resolve(new Response(null, { status: failureStatus[entry.error] ?? 500 }))
        finish()
      } else if (entry.type === 'result') {
        resolve(
          entry.is_error
            ? new Response(null, { status: 500 })
            : Response.json({
                content: [{ type: 'text', text: String(entry.result ?? '') }],
                stop_reason: entry.stop_reason,
                usage: entry.usage,
              }),
        )
        finish()
      }
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (settled) return
      try {
        received += chunk.length
        if (received > replyLimit) throw Error('The reply is too long.')
        pending += chunk
        const lines = pending.split('\n')
        pending = lines.pop()
        for (const line of lines) if (line.trim() && !settled) readLine(line)
      } catch (problem) {
        finish(problem)
      }
    })
    child.once('error', finish)
    child.once('close', () => finish(Error('Claude Code stopped before it answered.')))
    child.stdin.end(JSON.stringify({ type: 'user', message: request.messages[0] }) + '\n')
    return promise
  }

  const problems = {
    slow: 'Claude did not respond within 45 seconds.',
    unreachable: 'Claude Code did not answer. Check that it is installed and up to date.',
    status: (code) =>
      code === 401
        ? 'Sign in to Claude Code again, then retry.'
        : code === 402 || code === 429
          ? 'Your Claude plan has reached its limit for now. Try again later.'
          : 'Claude could not answer this request. Try again.',
  }

  return {
    async plan(provider, task, image, signal) {
      if (!find()) throw Error('Claude Code is not installed on this computer.')
      const model = provider.model || CLAUDE_DEFAULT_MODEL
      return runClaude({ model, task, image, signal, send, problems })
    },
    close: dropSpare,
  }
}

export const claudeCode = createClaudeCode()
