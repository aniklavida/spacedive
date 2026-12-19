import { namesJev, createJevClient, askJev } from './jev.mjs'
import { askValen } from './valen.mjs'

// Wrap a judge so callers only get a plain descriptor plus a query function.
function describeJudge(name, model, endpoint, run) {
  return { name, model, endpoint, query: run }
}

export function jevJudge(client) {
  if (!client) return null
  return describeJudge(client.name, client.model, client.endpoint, (req, signal, transport) =>
    askJev(client, req, signal, transport),
  )
}

export function decisionsJudge(name, address, apiKey, model) {
  if (!address || !model || namesJev(model)) return null
  const settings = { valenAddress: address, valenApiKey: apiKey, model }
  return describeJudge(name, model, address.origin, (req, signal, transport) =>
    askValen(settings, req, signal, transport),
  )
}

export function selectJudge(config) {
  const kind = config.clickJudge
  if (kind === 'valen')
    return decisionsJudge('Valen', config.valenAddress, config.valenApiKey, config.valenCheckModel)
  if (kind === 'decisions')
    return decisionsJudge('Decisions', config.judgeUrl, config.judgeKey, config.judgeModel)
  if (kind === 'jev') return jevJudge(createJevClient(config))
  return null
}
