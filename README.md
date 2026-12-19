<p align="center">
  <img src="assets/icon.png" width="96" alt="">
</p>

<h1 align="center">Spacedive</h1>

<p align="center">
  <b>Say it. Watch it happen.</b><br>
  Claude sees your screen and clicks, types and draws on your own computer. You just talk to Claude.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-1f6feb" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/macOS-Apple%20silicon-1f6feb" alt="Tested on macOS with Apple silicon">
  <img src="https://img.shields.io/badge/MCP-server%20%2B%20skill-1f6feb" alt="MCP server and skill">
  <img src="https://img.shields.io/badge/price-free-1f6feb" alt="Free">
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#what-it-can-do">What it can do</a> ·
  <a href="#connect-your-ai">Connect your AI</a> ·
  <a href="#two-ways-to-talk">Two ways to talk</a> ·
  <a href="#privacy-and-control">Privacy and control</a> ·
  <a href="docs/mcp.md">MCP</a> ·
  <a href="#status">Status</a>
</p>

<p align="center">
  <img src="docs/media/connect.webp" width="860" alt="Spacedive setup: moons with the marks of AI services circle the Spacedive planet while an astronaut drives a space car below. Claude is picked, the car flies to its world, and it is connected.">
</p>

Spacedive is a free, open-source desktop app plus an MCP server and a skill. Install it once, then in any Claude chat say "Use Spacedive to …". Claude looks at your screen and works on it with its own pointer, so you keep your mouse. Ordinary steps just run. Anything that sends, deletes, buys or submits waits for your OK in the Spacedive bar.

- **One paste to install.** Claude reads the code, asks you once and sets everything up. You press three buttons.
- **Its own pointer.** A small tag on the pointer shows the step it is doing. An amber ring means it is waiting for you.
- **Fast on your side.** One click takes 36 ms, typing 30 characters 38 ms. Claude's own thinking time comes on top.
- **Works with the AI you have.** Built for Claude; Codex, Cursor, OpenCode and others can connect too.

## Install

### With Claude, in one paste

Open the **Code** tab of the Claude app, or Claude Code in a terminal. Copy this and send it:

```text
Install Spacedive for me: https://github.com/aniklavida/spacedive. Follow docs/install-with-ai.md there. Check the code first and tell me if anything looks unsafe, ask me once before you install, and tell me which buttons to press.
```

Claude reads the code, asks you once, installs Spacedive and connects it to itself. Then you press three buttons:

1. **Allow.** Spacedive opens. Press **Allow everything**, turn on Spacedive in the windows macOS shows, then **Continue**.
2. **Start.** The small bar appears at the top of your screen.
3. **Reopen Claude.** Quit the Claude app and open it again, or start a new Claude Code session.

Now, in any Claude chat, type or say:

> Use Spacedive to open Chrome and find flights to Rome

The first time, Claude asks whether it may use Spacedive. Choose **Always allow**. Spacedive does not use your microphone: you talk to Claude, and Claude uses your screen.

The same text works in Codex, Cursor, OpenCode and Antigravity. An AI that can only chat, without running commands, cannot install it.

### What gets installed

| Part      | What it does                                                                                                                                                     |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **App**   | The small bar at the top of your screen. It sees the screen, clicks and types, asks before risky steps and stops on <kbd>Esc</kbd>.                              |
| **Tools** | An MCP server that lets Claude, Codex, OpenCode, Cursor, Antigravity or Gemini CLI use the app. If Spacedive is closed when you ask, it opens in the background. |
| **Skill** | Tells Claude and Codex when and how to use the tools: quickly, with shortcuts, and carefully before sending anything. Setup adds it with the tools.              |

You connect your AI once, give macOS permission once, and from then on just say "Use Spacedive to …" in the app you already use.

### Or do it yourself

You need [Node.js](https://nodejs.org) 22.12 or newer.

```sh
git clone https://github.com/aniklavida/spacedive.git
cd spacedive
npm run setup -- --claude
```

`--claude` connects the Claude app and Claude Code. Leave it out to choose your AI in Spacedive instead.

On a Mac this makes **Spacedive.app** in the Applications folder of your home folder, so you can open it like any other app. Setup also makes a certificate that exists only on your Mac and signs the app with it, so macOS remembers the permissions you give once, also after updates. The certificate sits in a keychain of its own in `~/Library/Application Support/Spacedive/signing`, not in your login keychain. Elsewhere, start it with `npm start`.

### Talk to Spacedive itself

Spacedive can also decide the steps on its own, with your Claude or ChatGPT account or an API key, so you type or speak in its bar. Choose your AI under **All AIs**, allow the screen, mouse and keyboard and, to speak to Spacedive itself, the microphone. Then press **Share my screen and start**.

## What it can do

Real runs on one Mac, in an empty browser profile, with Claude driving Spacedive:

| Ask Claude                                          | What happened                                                                                          |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| "Take a typing test on monkeytype.com"              | 541 WPM, 100% accuracy, 1352 characters, 0 errors. Monkeytype marks it invalid: a bot run, not a record |
| "Draw a flowchart of how Spacedive works"           | Three boxes, two arrows and a title in Excalidraw, in about six Claude calls                           |
| "Play 2048"                                         | Arrow-key moves in play2048.co, about 110 ms apart                                                     |
| "Show me where to clear my browsing history"        | Opens History in Chrome's menu bar and draws a mark on "Delete browsing data". Nothing is deleted     |
| "Attach this meme and post it"                      | Picks the file in the macOS file window, which a browser-only agent cannot reach, then waits for your OK |

Spacedive's own steps are fast: a click 36 ms, a key 3 ms, opening an app 71 ms. Each Claude call adds its own thinking time, so a whole task takes seconds, not milliseconds.

## Connect your AI

| AI                       | With your account                                     | With an API key                                  | From its own app               |
| ------------------------ | ----------------------------------------------------- | ------------------------------------------------ | ------------------------------ |
| **Claude**               | Yes, through Claude Code                              | Yes                                              | Claude app, Claude Code        |
| **OpenAI**               | Yes, through Codex and a ChatGPT sign-in              | Yes                                              | Codex                          |
| **OpenCode**             | Yes, with any model you set up there that sees images | –                                                | OpenCode, also its free models |
| **DeepSeek**             | –                                                     | Yes                                              | Through OpenCode               |
| **Cursor**               | –                                                     | –                                                | Cursor                         |
| **Gemini**               | –                                                     | Yes                                              | Antigravity, Gemini CLI        |
| **OpenRouter**           | –                                                     | Yes                                              | –                              |
| **Ollama and LM Studio** | Runs on your computer, no key                         | –                                                | –                              |
| **Other**                | –                                                     | Any service that speaks the OpenAI Responses API | –                              |

**With your account** means Spacedive starts the program you installed, with its tools switched off, and reads its answer. It never sees your password and does not read or store the sign-in. Use counts toward your own plan, and the terms of that service apply.

**Without paying anything:** install [OpenCode](https://opencode.ai), choose one of its free models there and connect OpenCode **From its app**. Free models have limits and their own privacy terms, so read those first.

**Speed.** In our tests on one Mac, one look at the screen and an answer took about 2 seconds with Claude Opus 5.5 through Claude Code or DeepSeek Flash through OpenCode, and 5 to 11 seconds through Codex.

## Two ways to talk

**In your AI's own app (recommended).** Open Claude, Codex, OpenCode or Cursor and just tell it to use Spacedive: "Use Spacedive to open my browser and find flights to Rome". Type it, or use the voice input of that app if it has one. Apps like these usually understand speech better than the small speech pack here, and in more languages. The app sees the screen through Spacedive, and the steps go through the same approval.

**In Spacedive.** Press <kbd>Option</kbd> <kbd>Space</kbd> and speak, or type. On macOS 26 the bar uses the English speech of your Mac, with no download. It needs the Xcode command line tools, which compile a small helper once. Elsewhere a speech pack (134 MB, once) does it, in English and Chinese. For any other language, such as Bangla, type it or speak in the app of your AI.

### Shortcuts

| Keys                                                                   | What happens              |
| ---------------------------------------------------------------------- | ------------------------- |
| <kbd>Control</kbd> <kbd>Space</kbd>                                    | Show or hide the bar      |
| <kbd>Option</kbd> <kbd>Space</kbd>, or <kbd>Alt</kbd> <kbd>Space</kbd> | Start speaking            |
| <kbd>Esc</kbd>                                                         | Stop                      |
| <kbd>Esc</kbd> twice                                                   | Stop and put the bar away |

Drag the bar to the left, center or right. It stays there next time.

## How it works

<p align="center">
  <img src="docs/media/bar-review.png" width="600" alt="Spacedive waits for a yes before it clicks Send">
</p>

1. You give a request by voice or text.
2. Spacedive takes one image of your main screen and covers its own bar.
3. Your AI answers with a short list of actions, such as click, type, scroll or mark.
4. Spacedive acts, looks again and continues until the task is done. It stops to ask only before an important step.

If you type while it works, your words steer the same task.

## Privacy and control

- **Where images go.** While a task runs, the AI service you chose receives images of your main screen, your request and the recent steps. Setup names it before anything is shared. With a local model, they stay on your computer.
- **Voice.** Recognition in the bar runs on your computer. Audio is not uploaded. Speech in another app is handled by that app.
- **How much it may do.** Choose between doing what you ask, asking before risky steps and asking every time. Terminals, system settings and password apps ask in every case.
- **Its own pointer.** On macOS you keep your mouse. Spacedive borrows the cursor for a few hundredths of a second per click and puts it back. On Windows and Linux, moving the mouse takes over.
- **Keys.** An API key is checked once and goes into the encrypted storage of your system. Untick the box to keep it for one session only.
- **OpenCode keeps sessions.** Spacedive deletes its own after every answer.
- **No silent switching.** When one service fails, Spacedive does not try another. Hosted click checking is off unless you turn it on.
- **Mistakes happen.** A model can misread a screen or press the wrong thing. Close private windows, keep **Ask every time** on for anything that matters, and do not leave it alone with accounts or payments.

## Status

Spacedive is early software.

| Part                                | State                                                                               |
| ----------------------------------- | ----------------------------------------------------------------------------------- |
| Setup, bar, approvals               | Tested on macOS with Apple silicon                                                  |
| Claude Code                         | Tested with Claude Opus 5.5                                                         |
| Codex, OpenCode                     | Tested with real requests on one test picture                                       |
| API keys, Gemini, Ollama, LM Studio | Implemented and covered by automated tests. Not yet tried with a real key or server |
| From the Claude app and Claude Code | Looking and marking are tested. Clicking and typing in other apps is experimental   |
| From OpenCode                       | A free model reached the tools. Full tasks are not tested                           |
| From Codex, Antigravity, Gemini CLI | Connecting is tested. Full tasks are not                                            |
| From Cursor                         | Writes the settings file that Cursor reads. Not tried with Cursor itself            |
| Windows and Linux (X11)             | Experimental. The code is there, but this version has not been tried on them        |
| Wayland desktop control             | Unsupported                                                                         |
| Signed installers                   | Not available yet. Install from source                                              |

## Development

```sh
npm test             # unit tests
npm run test:ui      # interface checks in a browser
npm run test:desktop # a practice page inside the real app
npm run test:setup   # connections and saved settings
npm run health       # what works on this computer
npm run dev          # the plain runtime, without Spacedive.app
```

To add an AI service with a compatible API, add an entry in [ui/providers.mjs](ui/providers.mjs) and its address in [desktop/connections.mjs](desktop/connections.mjs).

The app is plain JavaScript with no build step. `core/` holds the task logic, `desktop/` the Electron side and the model connections, `ui/` the interface, and `tools/` the checks and packaging. The interface checks need a browser: run `npx playwright-core install chromium`, or point `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` at one you have. [.env.example](.env.example) lists every setting.

See [CONTRIBUTING.md](CONTRIBUTING.md) to help and [SECURITY.md](SECURITY.md) to report a vulnerability.

## Who made this

Spacedive is created by **MD AnikLaVida** (Md Habibur Rahman).

[GitHub](https://github.com/aniklavida) · [YouTube](https://www.youtube.com/@aniklavida) · [Website](https://aniklavida.com) · [Instagram](https://www.instagram.com/aniklavida/) · [Facebook](https://www.facebook.com/aniklavida/) · [LinkedIn](https://www.linkedin.com/in/aniklavida/)

Speech recognition uses [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx). [NOTICE](NOTICE) lists the third-party parts.

Spacedive is an independent project. It is not affiliated with or endorsed by Anthropic, OpenAI or any other company named here. Names and logos belong to their owners and only show which service you connect to.

## License

[MIT](LICENSE)
