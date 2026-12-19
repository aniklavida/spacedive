// Test launches stay inside the offline sandbox unless a caller sets up a throwaway desktop itself.
export async function openSandbox(page) {
  await page.waitForSelector('body[data-ready=yes]')
  const toggle = page.locator('#openSandbox')
  if (await toggle.isVisible()) await toggle.click()
  await page.locator('#command').waitFor({ state: 'visible' })
}
