// Matches a figure such as "$1,200.50" or "12 kg": optional currency sign, number, optional unit word.
const FIGURE = /^([$£€¥￥])?\s*([+-]?\d{1,12}(?:,\d{3})*(?:\.\d{1,6})?)\s*([\p{L} %]{0,24})$/u
const RANKING_WORDS = /\b(cheapest|lowest|highest|least expensive|most expensive|rank)\b/i
const NUMBER_IN_TEXT = /[+-]?\d+(?:,\d{3})*(?:\.\d+)?/g
const FIELD_NAME = /^[\p{L}][\p{L}\d_ ]{0,39}$/u

const COMPARATORS = Object.fromEntries([
  ['<', (a, b) => b - a > 0],
  ['<=', (a, b) => b - a >= 0],
  ['>', (a, b) => a - b > 0],
  ['>=', (a, b) => a - b >= 0],
  ['=', (a, b) => Object.is(a, b) || a === b],
])

const normalize = (text) => text.normalize('NFKC').trim().toLowerCase()
const stripCommas = (s) => Number(s.replaceAll(',', ''))
const leftEdge = (box) => box.x - box.width / 2
const nonEmptyString = (v) => typeof v === 'string' && v.trim() !== ''

// A cell as { value, unit }, or null when it is not a plain figure.
function readFigure(text) {
  const m = FIGURE.exec(normalize(text))
  if (!m) return null
  const [, currency, digits, tail] = m
  return { value: stripCommas(digits), unit: currency || tail.replace(/s$/, '') }
}

function goalText(goal) {
  return typeof goal === 'string' ? goal : [goal.firstRequest, ...(goal.revisions ?? [])].join(' ')
}

// True when the request asks for a ranking and the screen has at least two numeric rows.
export function asksToCompare(goal, textRows) {
  if (!RANKING_WORDS.test(goalText(goal))) return false
  const numericRows = textRows.filter(
    (row) => row.length >= 3 && row.filter(([, text]) => readFigure(text)).length >= 2,
  )
  return numericRows.length >= 2
}

function reject() {
  throw Error(
    'Comparison needs distinct aligned table columns, complete rows with consistent units, and valid limits',
  )
}

const isPlainRecord = (v) => v && typeof v === 'object' && !Array.isArray(v)

function checkShape({ columns, formulas, limits, order }) {
  const columnsOk =
    Array.isArray(columns) &&
    columns.length >= 2 &&
    columns.length <= 8 &&
    columns.every(nonEmptyString) &&
    new Set(columns.map(normalize)).size === columns.length
  const formulasOk = isPlainRecord(formulas) && Object.keys(formulas).length <= 4
  const limitsOk = Array.isArray(limits) && limits.length <= 6
  const orderOk = Array.isArray(order) && order.length >= 1 && order.length <= 3
  if (!(columnsOk && formulasOk && limitsOk && orderOk)) reject()
}

function checkFormulas(formulas, columns, metrics, allowedNumbers) {
  for (const [fieldLabel, terms] of formulas) {
    if (!FIELD_NAME.test(fieldLabel) || columns.includes(fieldLabel)) reject()
    if (!Array.isArray(terms) || terms.length < 1 || terms.length > 8) reject()
    for (const term of terms) {
      const shaped = Array.isArray(term) && term.length === 2
      if (!shaped || !metrics.includes(term[0])) reject()
      const factor = term[1]
      const factorOk =
        Number.isFinite(factor) && Math.abs(factor) <= 1e6 && (factor === 1 || allowedNumbers.has(factor))
      if (!factorOk) reject()
    }
  }
}

function checkLimitsAndOrder(limits, order, fields, allowedNumbers) {
  limits.forEach((limit) => {
    const ok =
      Array.isArray(limit) &&
      limit.length === 3 &&
      fields.includes(limit[0]) &&
      Object.hasOwn(COMPARATORS, limit[1]) &&
      allowedNumbers.has(limit[2])
    if (!ok) reject()
  })
  for (const entry of order) {
    const ok =
      Array.isArray(entry) &&
      entry.length === 2 &&
      fields.includes(entry[0]) &&
      ['asc', 'desc'].includes(entry[1])
    if (!ok) reject()
  }
}

// Compare rows of an on-screen table according to a model-written spec.
// Every number in the spec must come from the request or be a plain factor of 1.
export function compareTable(spec, targets, textRows, goal) {
  const { columns, calculate: calculated = {}, limits, order } = spec ?? {}
  checkShape({ columns, formulas: calculated, limits, order })

  // Header cells: each column name must match exactly one text box.
  const allBoxes = Object.values(targets)
  const headers = columns.map((name) => {
    const hits = allBoxes.filter((box) => normalize(box.text) === normalize(name))
    if (hits.length !== 1) reject()
    return hits[0]
  })
  const headerRow = textRows.find((row) => headers.every((h) => row.some(([id]) => targets[id] === h)))
  if (!headerRow) reject()
  if (headers.some((h, i) => i > 0 && h.x - headers[i - 1].x < 25)) reject()

  const [keyColumn, ...metrics] = columns
  const formulas = Object.entries(calculated)
  const allowedNumbers = new Set((goalText(goal).match(NUMBER_IN_TEXT) ?? []).map(stripCommas))
  checkFormulas(formulas, columns, metrics, allowedNumbers)
  const fields = [...metrics, ...formulas.map(([name]) => name)]
  checkLimitsAndOrder(limits, order, fields, allowedNumbers)

  // Columns line up by their left edges, which stay put as a number gains digits.
  // A row can share a baseline with labels in another pane, hence the tolerance.
  const usedBoxes = new Set(headers)
  const rowsOut = []
  const unitOfColumn = new Map()

  for (const row of textRows.slice(textRows.indexOf(headerRow) + 1)) {
    const cells = headers.map((header) =>
      row.map(([id]) => targets[id]).filter((box) => Math.abs(leftEdge(box) - leftEdge(header)) <= 12),
    )
    const [nameCells, ...metricCells] = cells
    if (metricCells.every((c) => c.length === 0)) {
      // A row with only a name cell directly under the key header would be a broken row.
      if (nameCells.some((box) => Math.abs(leftEdge(box) - leftEdge(headers[0])) <= 5)) reject()
      continue
    }
    if (cells.some((c) => c.length !== 1)) reject()
    const figures = metricCells.map(([box]) => readFigure(box.text))
    if (!figures.every(Boolean)) reject()

    for (const [box] of cells) usedBoxes.add(box)
    const name = nameCells[0].text
    if (rowsOut.some((c) => normalize(c.name) === normalize(name))) reject()

    const values = {}
    figures.forEach(({ unit, value }, i) => {
      if (unitOfColumn.has(i) && unitOfColumn.get(i) !== unit) reject()
      unitOfColumn.set(i, unit)
      values[metrics[i]] = value
    })
    for (const [fieldName, terms] of formulas) {
      const total = terms.reduce((sum, [column, factor]) => sum + values[column] * factor, 0)
      values[fieldName] = Number(total.toPrecision(13))
    }
    const eligible = limits.every(([field, op, bound]) => COMPARATORS[op](values[field], bound))
    rowsOut.push({ name, values, eligible })
  }
  if (rowsOut.length < 1 || rowsOut.length > 40) reject()

  const ranked = rowsOut
    .filter((c) => c.eligible)
    .sort((a, b) => {
      for (const [column, direction] of order) {
        const diff = a.values[column] - b.values[column]
        if (diff) return direction === 'asc' ? diff : -diff
      }
      return 0
    })

  return {
    key: keyColumn,
    limits,
    order,
    candidates: rowsOut,
    winner: ranked[0]?.name ?? null,
    rowTargets: Object.keys(targets).filter((id) => usedBoxes.has(targets[id])),
  }
}
