# opencode-prime-agent

![Prime Agent in your opencode chat. A message goes from your phone through the plugin in opencode to Prime Agent, which works on your project. Model requests go through opencode, which holds your key.](assets/hero.png)

This opencode plugin adds [Prime Agent](https://github.com/PrimeIntellect-ai/prime-agent) as an agent, next to Build and Plan. The chat keeps its model, its login, and its place in every opencode client. Prime Agent does the work. Use it for long goals that you follow, steer, and stop from opencode.

This is a community plugin. The opencode team and Prime Intellect did not build it, and the plugin is not affiliated with them.

## Read this first

- **Prime Agent edits files and runs commands without a question for each action.** It is not a sandbox. The plugin checks the `edit` and `shell` permissions of the chat one time, before each run. If a rule says "ask", opencode asks you first. If a rule says "deny", the run does not start. Use the plugin only in projects where you accept this.
- The plugin uses experimental opencode features. An opencode update can break it. GitHub Actions tests the newest versions of opencode and Prime Agent each week.

## How it works

![Animation. A message goes from the chat through the plugin to Prime Agent. Prime Agent asks the gateway in opencode for the model. The gateway adds the API key and sends the request to the model provider. The answer goes back to Prime Agent, which edits files and runs commands. The work streams back to the chat.](assets/how-it-works.gif)

1. You send `/prime` in a chat, or you select the Prime agent.
2. The plugin gives your message to Prime Agent, which runs on the same computer as opencode.
3. Prime Agent edits files and runs commands in your project.
4. The text, the tool calls, and the cost stream back to the chat.

Prime Agent does not call the model provider. It sends each model request to a gateway in the plugin, on `127.0.0.1`, with a local token. The gateway adds your API key and sends the request to the provider.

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

## Use

![One chat, from the first message to the last check. Start: send /prime. Steer: send a message during the run. Undo: Prime goes on from that point. Restart: the run continues when opencode opens the folder. Repeat: each result of a check is a reply.](assets/long-run.png)

- Send `/prime` to switch the chat to the Prime agent, or select **Prime** in the agent list. Then write as in any other chat.
- Send `/prime <task>` to switch and start in one step.
- Send `/prime goal <objective>` to start a goal. Prime Agent continues until the goal is complete, paused, or out of budget. A new goal gets a budget of 200000 tokens when you do not set one. Change it with the `goalBudget` option, or set 0 for no default.
- The plugin pauses a goal after 3 goal replies in a row that use no tool. Change it with the `goalStallLimit` option, or set 0 to turn it off.
- Stop pauses an active goal, so it does not continue when you come back.
- Send `/prime autonomous on --max-turns 40 --timeout-ms unlimited --gate "npm test"` to set limits and a quality gate. Then send the task. The default limits are 3 continuations, 12 turns, 80000 tokens, and 30 minutes.
- Send `/prime refine` to let Prime Agent update its own notes.
- Ask Prime Agent to do something at an interval, such as "check the build every 10 minutes". Each time, the work shows as a new reply in the chat.
- Send a message during a run to steer the run. It shows as waiting until Prime Agent reads it. A message with an image waits for the end of the run.
- Press stop to cancel the run.
- Undo a message or move the chat to a different folder as usual. Prime Agent continues from that point with its own history.
- Select the Build agent to continue without Prime Agent.

If opencode stops during a run, the run continues when opencode opens the folder again.

Do not use the opencode `/goal` command with the Prime agent. Use `/prime goal`.

## Models and keys

A Prime Agent login is not necessary. The Prime agent uses the model that you selected in the chat, with the API key or the OpenCode account that opencode already has.

- The key stays in opencode. Prime Agent calls a local address, and the plugin adds the key to each request in memory. The plugin does not write the key to a file.
- Prime Agent can use only the models that you selected in a Prime chat. Its subagents cannot select a different one.
- Prime Agent and its commands do not get the values of environment variables that end in `_API_KEY`.
- The model must use the OpenAI chat, OpenAI responses, or Anthropic messages format. This includes most OpenCode Go models. For other models, the chat shows an error.
- An OpenCode account works. A different account login, such as a ChatGPT or GitHub Copilot subscription, does not work. These providers need an API key.
- The free OpenCode Zen models do not work. OpenCode accepts them only from its own agents.

The plugin keeps the sessions and settings of Prime Agent in `~/.local/share/opencode-prime-agent`. If you also use Prime Agent in a terminal, its files in `~/.prime` do not change.

## Limits

- Work at an interval needs opencode. After an opencode restart, open the folder one time to start it again.
- opencode unloads a folder after 60 minutes without activity. For work at a longer interval, set `"experimental": { "location_idle_timeout": false }` in `opencode.jsonc`.
- After an undo, Python variables keep their last values. Prime Agent also keeps a message that you sent to steer a run.
- After a stop, the cost of the stopped run shows with the next reply.
- opencode has no field for a cost that a plugin reports. The plugin shows the correct cost, but it counts it as "cache write" tokens.

Tested with opencode 2.6.6 and Prime Agent 0.10.10 on Windows 11. GitHub Actions runs the smoke test on Windows, macOS, and Linux.

## Development

- `npm test` runs the unit tests.
- `npm run smoke` runs the installed opencode and Prime Agent in a temporary home, with a fake key and a fake model server. It does not use your login or your sessions.
- `assets` holds the pictures and videos. `assets/source.html` draws them.
