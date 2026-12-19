# Install Spacedive with your AI

This page is written for an AI agent that can run commands on the person's computer, such as Claude Code, Codex, Cursor, Antigravity or OpenCode. A person can follow it by hand too.

The person pasted a prompt like this one:

> Install Spacedive for me: https://github.com/aniklavida/spacedive. Follow docs/install-with-ai.md there. Check the code first and tell me if anything looks unsafe, ask me once before you install, and tell me which buttons to press.

## Rules for the agent

- Use only the commands on this page. Never use `sudo`, and never turn off a security setting.
- Ask once, at step 3, and wait for a yes. That yes covers step 4 and nothing else.
- macOS permission windows, sign-ins, API keys and passwords belong to the person. Do not click, type or ask for them. Say what will appear and wait.
- If a command fails, show the error in plain words and use the table at the end. Do not work around it.
- Speak the person's language.

## 1. Look, change nothing

```sh
node --version
git --version
uname -sm
```

On Windows, `ver` replaces the last line. You need:

- Node.js 22.12 or newer. If it is missing or older, send the person to https://nodejs.org, let them install it and stop until they are back.
- Git.
- About 700 MB of free space.

macOS on Apple silicon is tested. Windows and Linux with X11 are experimental, so say that before going on. Control of other apps does not work under Wayland.

Check for a folder named `spacedive` in the home folder. If it is already a checkout of this repository, skip the clone in step 2 and run `git pull` there.

## 2. Check the code

The person should not have to take anyone's word for it. Download the source without running it:

```sh
git clone https://github.com/aniklavida/spacedive.git ~/spacedive
cd ~/spacedive
```

Read it as you would read any unknown project. These files matter most:

- `package.json`: the scripts and the packages it installs.
- `tools/setup.mjs` and `tools/connect.mjs`: what setup does and which settings files it changes.
- `desktop/connections.mjs`: every address that requests go to, and how keys are stored.
- `desktop/main.mjs`: when the screen is read and when Spacedive clicks or types.

Tell the person in a few lines what you found, good or bad. If something looks unsafe, stop and show them the file and line. Say plainly that a quick look is not a full security review.

## 3. Ask once

Tell the person, in a few short lines, what is about to happen, and ask for a yes:

- Spacedive stays in `~/spacedive`, or another folder they prefer.
- npm gets its packages and the Electron runtime, about 350 MB.
- On a Mac, `Spacedive.app` is made in the Applications folder of their home folder.
- Spacedive is added as a tool to the AI app they talk to. Its settings file is copied first when Spacedive edits it directly.
- After that, they press a few buttons themselves.

## 4. Install and connect

In the `spacedive` folder, when the person talks to Claude (the Claude app or Claude Code):

```sh
npm run setup -- --claude
```

This gets the parts, makes the app, connects every Claude app on this computer and opens Spacedive. Connecting adds the Spacedive tools (MCP) and the Spacedive skill, which tells Claude when and how to use them. Running it again changes nothing.

For another AI app, name it instead: `npm run setup -- --connect codex`. The names are `claude` (the Claude desktop app), `claude-code`, `codex`, `opencode`, `cursor`, `antigravity` and `gemini`, separated by commas. `npm run connect` lists which of them are found and connected.

On Windows and Linux the command keeps running once Spacedive is open, so start it in the background.

## 5. Hand over to the person

Spacedive opens at **Allow**, because it is connected already. Tell the person these steps and wait:

1. **Allow.** Press **Allow everything** and turn on **Spacedive** in each window that opens. macOS may reopen the app. Setup continues in the same place. Press **Continue**.
2. **Start.** Press **Start**. The small bar appears at the top of the screen. <kbd>Control</kbd> <kbd>Space</kbd> shows or hides it.
3. **Reopen Claude.** Tools are read when the app starts. In the Claude app, quit with <kbd>Cmd</kbd> <kbd>Q</kbd> and open it again. In Claude Code, start a new session. If you are running inside the Claude app, say this last, because quitting ends this chat.

Spacedive does not listen to the microphone. The person talks to Claude, by typing or with the voice input of Claude.

## 6. First request

In a new chat, the person says:

> Use Spacedive to open Chrome and show me where the address bar is.

When Claude asks whether it may use Spacedive, they choose **Always allow** (in Claude Code: **Yes, and don't ask again**). From then on they just say "Use Spacedive to …" in any language. If Spacedive is closed, the first request opens it in the background.

## When something goes wrong

| What you see                                      | What to do                                                                                                                                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Spacedive needs Node.js 22.12 or newer`          | The person updates Node.js from https://nodejs.org. Then repeat step 4.                                                                                       |
| The Electron download stops                       | Check the network and repeat step 4. Finished parts are kept.                                                                                                 |
| `No Claude app was found`                         | Install the Claude app or Claude Code, or name another AI app with `--connect`. Then repeat step 4.                                                           |
| `Another Spacedive.app is already at …`           | An app from somewhere else has that name. Ask the person before moving it.                                                                                    |
| The permission is on, but Spacedive still asks    | The person removes **Spacedive** from that list with the minus button, reopens the app and allows it again. Setup signs the app so this should not come back. |
| `The settings file of that app could not be read` | Nothing was changed. Add the server by hand as [mcp.md](mcp.md) shows.                                                                                        |
| The AI app does not see the tools                 | Start a new session, or quit and reopen the app. Then run `npm run connect` and look for `connected`.                                                         |
| The tools say the app is not open                 | Open Spacedive and press **Start**.                                                                                                                           |
| Something else                                    | `npm run health` shows what works on this computer.                                                                                                           |

## Remove it

Quit Spacedive. Remove the server named `spacedive` from the AI app, for example with `claude mcp remove --scope user spacedive`. Then delete `Spacedive.app`, the `spacedive` folder and, for saved choices, the Spacedive folder in the application data of the system. Ask before each deletion.
