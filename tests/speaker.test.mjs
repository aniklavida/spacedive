import test from 'node:test'
import assert from 'node:assert/strict'
import { openMcpBridge } from '../desktop/mcp-bridge.mjs'
import { connectLiveApp, createSpacediveServer } from '../desktop/mcp-server.mjs'
import { Speaker, forSpeech } from '../desktop/speaker.mjs'

function setup() {
  const said = []
  let time = 0
  const speaker = new Speaker({
    play: () => {},
    hush: () => {},
    render: async (text, voice) => (said.push([voice, text]), Buffer.alloc(44100)),
    now: () => time,
  })
  speaker.setEnabled(true)
  return { speaker, said, pass: (ms) => (time += ms) }
}

test('greets a request once and then says the answer', async () => {
  const { speaker, said } = setup()
  const task = { goal: 'Open Facebook' }
  await speaker.onState({ phase: 'thinking', text: 'Open Facebook' }, task)
  await speaker.onState({ phase: 'thinking', text: 'Open Facebook' }, task)
  await speaker.onState({ phase: 'done', text: 'Facebook is open.' }, task)
  assert.deepEqual(said, [
    ['Aman (English (India))', 'Right away.'],
    ['Aman (English (India))', 'Facebook is open.'],
  ])
})

test('leaves the result of steps from Claude to Claude', async () => {
  const { speaker, said } = setup()
  const task = { goal: 'MCP action', external: true }
  await speaker.onState({ phase: 'thinking' }, task)
  await speaker.onState({ phase: 'done', text: 'Done' }, task)
  assert.equal(said.length, 0)
  assert.equal(await speaker.say('ফেসবুক খুলে দিয়েছি।'), true)
  assert.deepEqual(said, [['Piya', 'ফেসবুক খুলে দিয়েছি।']])
})

test('uses the Bangla voice for Bangla', async () => {
  const { speaker, said } = setup()
  await speaker.onState({ phase: 'thinking' }, { goal: 'ফেসবুক খোলো' })
  assert.equal(said[0][0], 'Piya')
})

test('speaks English with the chosen voice and falls back to Daniel', async () => {
  const said = []
  const speaker = new Speaker({
    play: () => {},
    hush: () => {},
    render: async (text, voice) => {
      said.push(voice)
      if (voice.startsWith('Tara')) throw Error('voice not installed')
      return Buffer.alloc(4410)
    },
  })
  speaker.setEnabled(true)
  assert.equal(speaker.setVoice('nobody'), 'siri')
  assert.equal(speaker.setVoice('siriFemale'), 'siriFemale')
  assert.equal(await speaker.say('Chrome is open.'), true)
  assert.deepEqual(said, ['Tara (English (India))', 'Daniel'])
})

test('stays silent when turned off', async () => {
  const { speaker, said } = setup()
  speaker.setEnabled(false)
  await speaker.onState({ phase: 'done', text: 'Ready.' }, null)
  assert.equal(said.length, 0)
})

test('recognises its own voice but lets other words through', async () => {
  const { speaker, pass } = setup()
  await speaker.say('Facebook is open in Chrome.')
  assert.equal(speaker.isEcho('facebook is open'), true)
  assert.equal(speaker.isEcho('stop'), false)
  pass(5000)
  assert.equal(speaker.isEcho('facebook is open'), false)
})

test('shortens long answers and removes speech commands', () => {
  assert.equal(forSpeech('[[volm 0]] **Done**'), 'volm 0 Done')
  const long = forSpeech('This is one sentence. '.repeat(40))
  assert.ok(long.length <= 260 && long.endsWith('.'))
  assert.equal(forSpeech('See https://example.com/a?b=1 now'), 'See the link now')
})

test('Claude can speak with its steps and after them', async () => {
  const said = []
  const token = 'voice-test-token'
  const bridge = await openMcpBridge({
    token,
    act: async () => ({ phase: 'done' }),
    say: async (line) => (said.push(line), true),
    observe: async () => {
      throw Error('No screen in this test')
    },
  })
  const server = createSpacediveServer({
    env: {},
    bridge: connectLiveApp({ url: `http://127.0.0.1:${bridge.port}`, token }),
  })
  const use = (name, args) =>
    server.onMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  try {
    const acted = await use('spacedive_act', {
      actions: [{ name: 'wait', ms: 60 }],
      live: true,
      say: 'Opening Facebook.',
    })
    assert.ok(!acted.result.isError, acted.result.content[0].text)
    const answer = await use('spacedive_say', { text: 'Facebook is open.' })
    assert.deepEqual(said, ['Opening Facebook.', 'Facebook is open.'])
    assert.match(answer.result.content[0].text, /"spoken":true/)
    const long = await use('spacedive_say', { text: 'a'.repeat(301) })
    assert.ok(long.error || long.result.isError)
    assert.equal(said.length, 2)
  } finally {
    await bridge.close()
  }
})
