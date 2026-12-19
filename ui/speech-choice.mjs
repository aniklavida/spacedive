// The two ways Spacedive can hear, and the languages of the larger one.
export const macHelp = 'Uses the English speech of this Mac. No download, and it stays here.'
export const speechPacks = {
  quick: { size: 134, help: 'For clear English. Typing works in any language.' },
  many: { size: 564, help: 'Writes after you pause. Runs on this computer.' },
}

const codes =
  'en bn hi ur ar fa tr id ms vi th ta te mr gu pa ne si zh ja ko es pt fr de it nl pl ru uk ro el cs hu sv da no fi he sw'
export function fillLanguages(list) {
  const names = new Intl.DisplayNames(['en'], { type: 'language' })
  const named = codes.split(' ').map((code) => [names.of(code), code])
  named.sort(([a], [b]) => a.localeCompare(b))
  list.replaceChildren(new Option('Detect it', ''), ...named.map(([name, code]) => new Option(name, code)))
}
