// Rasterises assets/icon.svg into the PNG set, an .iconset folder (feed it to iconutil on macOS)
// and a multi-size Windows .ico.
import { chromium } from 'playwright-core'
import { mkdir, readFile, writeFile } from 'node:fs/promises'

const ICONSET = 'out/AppIcon.iconset'
const SIZES = [16, 32, 48, 64, 128, 256, 512, 1024]
const ICO_MAX = 256

async function rasterise(svgText) {
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH })
  const images = {}
  try {
    const page = await browser.newPage()
    await page.setContent(`<body style="margin:0">${svgText}</body>`)
    for (const edge of SIZES) {
      await page.setViewportSize({ width: edge, height: edge })
      await page.evaluate((edge) => {
        const el = document.querySelector('svg')
        el.setAttribute('width', edge)
        el.setAttribute('height', edge)
      }, edge)
      images[edge] = await page.screenshot({ omitBackground: true })
    }
  } finally {
    await browser.close()
  }
  return images
}

// ICO container holding PNG payloads: 6-byte header, 16-byte entries, then the images.
function buildIco(images, edges) {
  const head = Buffer.alloc(6 + 16 * edges.length)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(edges.length, 4)
  let cursor = head.length
  edges.forEach((edge, index) => {
    const at = 6 + 16 * index
    head[at] = head[at + 1] = edge % 256
    head.writeUInt16LE(1, at + 4)
    head.writeUInt16LE(32, at + 6)
    head.writeUInt32LE(images[edge].length, at + 8)
    head.writeUInt32LE(cursor, at + 12)
    cursor += images[edge].length
  })
  return Buffer.concat([head, ...edges.map((edge) => images[edge])])
}

await mkdir(ICONSET, { recursive: true })
const images = await rasterise(await readFile('assets/icon.svg', 'utf8'))

for (const base of [16, 32, 128, 256, 512]) {
  await writeFile(`${ICONSET}/icon_${base}x${base}.png`, images[base])
  await writeFile(`${ICONSET}/icon_${base}x${base}@2x.png`, images[base * 2])
}
await writeFile('assets/icon.png', images[512])
await writeFile(
  'assets/icon.ico',
  buildIco(
    images,
    SIZES.filter((edge) => edge <= ICO_MAX),
  ),
)
