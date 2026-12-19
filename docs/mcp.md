# Spacedive as an MCP server

Any agent that speaks the [Model Context Protocol](https://modelcontextprotocol.io/) can use Spacedive: Claude Code, the Claude app, Codex, Cursor, OpenCode, Antigravity, Gemini CLI and others. The server is one file, `desktop/mcp-server.mjs`. It talks over stdio and needs nothing beyond Node.js.

Through it an agent can take a picture of the screen, draw marks on it, speak a short line, and ask for clicks and typing. Every click and keystroke goes through the Spacedive bar, so the same approval rules apply as when you type a command yourself.

## What you need

- Node.js 22.12 or newer and a copy of this repository.
- macOS: the app that starts the server needs Screen Recording permission.
- Linux: an X11 session, plus ImageMagick (`import`) or `scrot` for screenshots.
- Optional: Tesseract with your languages, if you want screen text read out as labels.

## Connect an app

One command does it for the apps it finds:

```sh
npm run connect                  # shows which AI apps are installed
npm run connect -- claude codex  # adds Spacedive to those two
```

Known names: `claude`, `claude-code`, `codex`, `opencode`, `cursor`, `antigravity`, `gemini`. The Setup screen in the app has the same button. Before Spacedive changes an app's settings file it keeps a copy, and it leaves a file it cannot parse untouched.

To do it yourself, point the app at `node /path/to/spacedive/desktop/mcp-server.mjs`:

| App                | How                                                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Claude Code        | `claude mcp add --scope user spacedive -- node /path/to/spacedive/desktop/mcp-server.mjs`                           |
| OpenCode           | `opencode mcp add --global spacedive -- node /path/to/spacedive/desktop/mcp-server.mjs`                             |
| Antigravity        | `agy mcp add spacedive -- node /path/to/spacedive/desktop/mcp-server.mjs`                                           |
| Gemini CLI         | `gemini mcp add --scope user spacedive node /path/to/spacedive/desktop/mcp-server.mjs`                              |
| Codex              | a `[mcp_servers.spacedive]` table in `~/.codex/config.toml` (below)                                                 |
| Claude app, Cursor | an `mcpServers` entry (below), in Settings, Developer, Edit Config for Claude or in `~/.cursor/mcp.json` for Cursor |

```toml
[mcp_servers.spacedive]
command = "node"
args = ["/path/to/spacedive/desktop/mcp-server.mjs"]
```

```json
{
  "mcpServers": {
    "spacedive": { "command": "node", "args": ["/path/to/spacedive/desktop/mcp-server.mjs"] }
  }
}
```

Restart the Claude app after editing its config.

## Turn on live control

Without the app the server only looks and checks: actions come back as a dry run. To let an agent act:

1. Open Spacedive.
2. In Settings, switch on **Use from your AI app**.

Spacedive then writes a loopback port and a fresh random token to `~/.spacedive/link.json`, readable by your account only. The server reads that file on its own. The token is new on every start, and the file is deleted when you switch the option off or quit. Requests without the token, or from anywhere but `127.0.0.1`, are refused.

Ordinary steps run straight away. Steps that send, delete, submit or change an account wait in the bar for your approval. `Esc` stops a step; on Windows and Linux moving the mouse stops it too. After each step the agent gets a fresh picture of the screen. **Marks only, no clicks** in Settings limits agents to drawing.

## Tools

- **`spacedive_observe`**: a picture of the main display (or of `image_path` / `image_url`). With `include_ocr: true` it adds text labels read by Tesseract on this computer.
- **`spacedive_act`**: steps such as `openApp`, `click`, `doubleClick`, `rightClick`, `move`, `drag`, `scroll`, `type`, `key` and `wait`, or a plain-language `command`. It is a dry run unless `live: true` is set and the app is linked. `person_agreed` passes on a yes the person gave in chat; it replaces the question in the bar only when **My request counts as Approve** is on. `repeat` runs the same steps several times after a single approval that shows the text, the count and the pace. `say` speaks a few words when the step starts.
- **`spacedive_say`**: speaks one short line aloud in the voice chosen in Settings.
- **`spacedive_annotate`**: draws `mark`, `arrow` or `draw` overlays, or `clear`s them. Clicks pass through the overlays.
- **`spacedive_locate`** and **`spacedive_decide`**: find an element by description, or answer one to eight typed questions about the screen, using a Valen-Decision server that you run yourself. Both are off until you set `VALEN_API_URL`; while off, nothing is sent. Agents that read images themselves do not need them.
- **`spacedive_stop`**: cancels what is waiting, stops the running task and clears overlays.

The picture from `spacedive_observe` goes to your AI app, which may pass it to its own model.

## Settings by environment

| Variable                                    | Default                  | Use                                                                                       |
| ------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------- |
| `SPACEDIVE_LINK_FILE`                       | `~/.spacedive/link.json` | Where the app and the server find each other.                                             |
| `SPACEDIVE_MCP_PORT`, `SPACEDIVE_MCP_TOKEN` | not set                  | Fix the loopback port and token yourself; give the same values to the app and the server. |
| `SPACEDIVE_TEXT_LANGUAGE`                   | `eng`                    | Tesseract languages, for example `eng+ben`.                                               |
| `VALEN_API_URL`                             | not set                  | Your own Valen-Decision server; setting it turns the two tools on.                        |
| `VALEN_MODEL`                               | `valen-2b`               | Model id for those calls.                                                                 |
| `VALEN_API_KEY`                             | not set                  | Bearer token, if your Valen server needs one.                                             |
