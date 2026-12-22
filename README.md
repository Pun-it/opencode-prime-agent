# opencode-prime-agent

This opencode plugin runs [Prime Agent](https://github.com/PrimeIntellect-ai/prime-agent) as a model. An opencode session stays the front end, and Prime Agent does the work. Use it for long goals that you follow, steer, and stop from an opencode client.

This is a community plugin. The opencode team and Prime Intellect did not build it, and the plugin is not affiliated with them.

## Read this first

- **Prime Agent edits files and runs commands without a question for each action.** The plugin checks the `edit` and `shell` permissions of the opencode session one time, before each run. Use it only in projects where you accept this.
- **The plugin copies your OpenCode Go key.** It writes the key as plain text to the login file of Prime Agent, `~/.prime/agent/auth.json`. The section [Login](#login) gives the details.
- The plugin uses experimental opencode features. An opencode update can break it.

## Install

1. Install Prime Agent.

   Windows (PowerShell):

   ```powershell
   irm https://app.primeintellect.ai/prime-agent/install.ps1 | iex
   ```

   macOS and Linux:

   ```sh
   curl -fsSL https://app.primeintellect.ai/prime-agent/install.sh | sh
   ```

2. Add the plugin:

   ```sh
   opencode plugin add github:Pun-it/opencode-prime-agent
   ```

opencode loads the plugin without a restart.

If Prime Agent is in a different location, set the path in `opencode.jsonc`:

```jsonc
"plugins": [
  { "package": "github:Pun-it/opencode-prime-agent", "options": { "command": "/path/to/prime-agent" } }
]
```

## Login

If opencode has an OpenCode Go key, no Prime Agent login is necessary.

- The plugin copies the Go key into `~/.prime/agent/auth.json`. The `/login` command of Prime Agent uses the same file. The key is plain text in that file.
- When the key changes in opencode, the plugin updates the copy.
- The plugin does not change a Go login that you made in Prime Agent.
- The plugin does not share OpenCode Zen, because Zen bills for each use. To use Zen or a different provider, run `prime-agent` and then `/login`.
- If you log in to Zen in Prime Agent, Prime Agent can use Zen when Go fails. To stop this, set `"retry": { "failover": { "enabled": false } }` in `~/.prime/agent/settings.json`.
- If you remove the plugin or disconnect Go in opencode, the copy stays. Run `/logout` in Prime Agent to remove it.
- The plugin copies a saved API key only. It does not copy an OpenCode account sign-in or an environment variable.

## Use

- Select the model **Prime Agent** in a session, or select a specific model below it. The list shows the Go models that opencode and Prime Agent both support. Prime Agent downloads its model list, so new models appear later.
- Send `/prime` in a chat that uses a Go model to keep that model.
- Send `/prime goal <objective>` to start a goal. Prime Agent continues until the goal is complete, paused, or out of budget.
- Send `/prime autonomous on --max-turns 40 --timeout-ms unlimited --gate "npm test"` to set limits and a quality gate. Then send the task. The default limits are 3 continuations, 12 turns, 80000 tokens, and 30 minutes.
- Send `/prime refine` to let Prime Agent update its own notes.
- Send a message during a run to steer the run.
- Press stop to cancel the run.

Do not use the opencode `/goal` command with a Prime Agent model. Use `/prime goal`.

## Safety

Prime Agent does not ask before it edits a file or runs a command. It is not a sandbox. The plugin checks the `edit` and `shell` rules of the session one time before each run. If a rule says "ask", opencode asks you first. If a rule says "deny", the run does not start. The `plan` agent cannot start Prime Agent.

## Limits

- A Prime Agent heartbeat or schedule that runs between two opencode messages does not show in opencode. Use an opencode automation for scheduled work.
- After an undo or a folder move, the plugin starts a new Prime Agent session. It sends the remaining chat as text. The Python state of the old session is lost.
- If the opencode server stops during a run, the run stops. The opencode background service continues the run after it restarts.
- The cost in opencode shows zero. Prime Agent tracks its own cost.
- The plugin uses experimental opencode APIs. Run a short session after each opencode or Prime Agent update.

Tested with opencode 2.6.6 and Prime Agent 0.10.10 on Windows 11. For each change, GitHub Actions also runs the smoke test on Windows, macOS, and Linux with the newest versions.

## Development

- `npm test` runs the unit tests.
- `npm run smoke` runs the installed opencode and Prime Agent in a temporary home, with a fake key and a fake model server. It does not use your login or your sessions.

To publish a version, change the version in `package.json` and create a GitHub release. The workflow uses npm trusted publishing, so the repository holds no npm token.
