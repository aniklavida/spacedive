# Changelog

## 1.0.0

First version of Spacedive.

- Connect with your own account through Claude Code, Codex or OpenCode, with an API key for Claude, OpenAI, DeepSeek, Gemini, OpenRouter and compatible services, or with a local model.
- Install with one paste into Claude. `npm run setup -- --claude` installs Spacedive, connects the Claude app and Claude Code, and opens Spacedive at Allow, which asks only for the screen and the mouse and keyboard. The microphone is asked for only when you choose to speak to Spacedive itself.
- Talk in the app of your AI instead. One click, or `npm run connect`, adds Spacedive to the Claude app, Claude Code, Codex, OpenCode, Cursor, Antigravity or Gemini CLI. The AI can open an app by name on macOS and send up to eight steps at once.
- On macOS Spacedive has its own pointer. Moving the mouse, using another window or sound in the room no longer ends a task.
- The pointer of Spacedive carries a small tag that says what it is doing, leaves a short comet trail when it moves, is circled by a small moon while the next step is planned, and shows an amber ring when it needs your OK.
- A click on the menu bar keeps the cursor on the open menu until the next click, so the menu no longer jumps to another one when the cursor goes back to your mouse.
- Only a control such as Empty Trash asks first, not any label that starts with the word empty.
- Drag the bar by its grip to any place on any display. It stays there, also after a restart. In the lower half of a display it opens upward, so its line does not move.
- The fold button turns the bar into just the planet. A click on the planet opens it again. Folded, it still opens by itself to listen, for a step that needs your OK, a pause or an error.
- Spacedive can speak while it works, like a calm assistant: a few words when it starts, the result, and when it needs your OK. The AI app gets `spacedive_say` and a `say` field on `spacedive_act` for this. English uses a Siri voice of macOS (male or female) or Daniel, Bangla uses Piya. Turn it off or pick the voice in Settings.
- Text is typed one key per character, so games and typing tests that read each key get every letter.
- When the chat app of the AI comes to the front between two calls, Spacedive brings back the app it was working in before the next steps, so a click or text never lands in the chat.
- A wait ends as soon as the screen has changed and settled, so a page that loads in half a second no longer holds the next step for three. A screen that does not change still waits the full time.
- The bar sends predictable steps together, and "open" with the name of an installed app runs at once, without a model.
- With “My request counts as Approve” turned on in Settings, asking for a message in the bar or the Claude chat is enough to send it. It is off at first and never covers terminals, system settings or password apps.
- “Stay unlocked while Spacedive runs” in Settings, off at first, for requests from another device. Claude is told when the screen is locked.
- A repeated request, such as a message every 30 seconds, needs one approval for the whole series and stops if its window is gone.
- Setup in three steps, Connect, Allow and Talk, inside a moving space scene: every AI is a moon with its own mark, and picking one flies the car to its world. One button walks through all macOS permissions. It continues after macOS restarts the app.
- The setup panel shows who does what, and **All AIs** leads back to the start from every step. The Talk step recommends the app of your AI.
- On macOS 26 the microphone uses the English speech of the Mac and needs no download.
- Permissions given once stay: the app is signed with a certificate made on your Mac, so macOS knows it again after updates.
- Asking your AI app to use Spacedive opens it when it is closed and brings the bar back.
- A Spacedive skill for Claude and Codex comes with the tools.
- `npm run setup` installs everything. On a Mac it makes Spacedive.app with its own name, icon and permissions.
- A guide that lets an AI agent check the code and install Spacedive, with a prompt to copy.
- A bar that rests as a small capsule, opens when used and settles at the left, center or right.
- <kbd>Esc</kbd> stops a task. Pressing it twice puts the bar away.
- Ordinary steps run without asking. Sending, deleting, submitting and typing into a terminal wait for a person. Approving every step is still possible.
- New look, name, icon and code naming. The interface is in English.
- Valen-Decision is used only with a server you name in `VALEN_API_URL`.
- MCP tools are named `spacedive_*`.
