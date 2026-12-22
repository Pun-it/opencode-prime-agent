// Runs the real opencode and the real Prime Agent in a temporary home, with a fake key and a fake model server.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

const windows = process.platform === "win32"
const installed = join(homedir(), ".local", "share", "prime-agent", windows ? "prime-agent.exe" : "prime-agent")
const prime = process.env.PRIME_BIN ?? (existsSync(installed) ? installed : "prime-agent")
const opencode = process.env.OPENCODE_BIN ?? "opencode"
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)))

const calls = []
const model = createServer(async (request, response) => {
  let body = ""
  for await (const chunk of request) body += chunk
  const { model, messages = [] } = JSON.parse(body || "{}")
  const turns = messages.filter((message) => message.role === "user").length
  calls.push({ key: request.headers.authorization, model, turns })
  const usage = { prompt_tokens: 100, completion_tokens: 0, total_tokens: 100 }
  const chunk = (delta, finish_reason = null) =>
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason }], usage })}\n\n`
  response.writeHead(200, { "content-type": "text/event-stream" })
  response.end(chunk({ role: "assistant", content: `turns=${turns} model=${model}` }) + chunk({}, "stop") + "data: [DONE]\n\n")
})
const modelPort = await listen(model)
const probe = createServer()
const port = await listen(probe)
await new Promise((resolve) => probe.close(resolve))

// Short path: macOS limits a socket path to 104 characters.
const home = mkdtempSync(join(windows ? tmpdir() : "/tmp", "prime-smoke-"))
const project = join(home, "project")
const config = join(home, "config", "opencode")
for (const folder of [join(home, "real"), config]) mkdirSync(folder, { recursive: true })
// Prime saves the real path of a linked folder, and opencode saves the link.
symlinkSync(join(home, "real"), project, "junction")
const cost = [{ input: 1000, output: 0, cache: { read: 0, write: 0 } }]
const settings = {
  plugins: [{ package: import.meta.dirname, options: { command: prime } }],
  providers: {
    fake: {
      name: "Fake",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: `http://127.0.0.1:${modelPort}/v1` },
      models: { one: { name: "One", cost }, two: { name: "Two", modelID: "real-two", cost } },
    },
  },
}
writeFileSync(join(config, "opencode.json"), JSON.stringify(settings))

const env = {
  // Real settings and keys of the person who runs this must not reach the test.
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(OPENCODE|PRIME)|KEY|TOKEN|SECRET|PASSWORD|AUTH|CRED/i.test(name)),
  ),
  HOME: home,
  USERPROFILE: home,
  OPENCODE_TEST_HOME: home,
  XDG_CONFIG_HOME: join(home, "config"),
  XDG_DATA_HOME: join(home, "data"),
  XDG_STATE_HOME: join(home, "state"),
  XDG_CACHE_HOME: join(home, "cache"),
  OPENCODE_PASSWORD: "smoke",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  // Otherwise Prime downloads a Python in the background while the test deletes the folder. No step here needs it.
  PRIME_AGENT_KERNEL_PYTHON: join(home, "no-python"),
  DO_NOT_TRACK: "1",
}
Object.assign(process.env, { HOME: home, USERPROFILE: home })
const { ENV } = await import("./index.ts")
const shutdown = () => spawnSync(prime, ["shutdown", "--force"], { env: { ...env, ...ENV }, stdio: "ignore" })
const server = spawn(opencode, ["serve", "--port", String(port), "--hostname", "127.0.0.1"], {
  cwd: project,
  env,
  shell: windows && !process.env.OPENCODE_BIN,
  windowsHide: true,
})
let log = ""
for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => (log += chunk))
server.on("error", (error) => (log += error.message))

const place = `?${new URLSearchParams({ "location[directory]": project })}`
const api = async (method, path, body) => {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: `Basic ${btoa("opencode:smoke")}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  })
  const text = await response.text()
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text.slice(0, 300)}`)
  const value = text ? JSON.parse(text) : undefined
  return value?.data ?? value
}
const until = async (what, check) => {
  for (let tries = 0; tries < 240; tries++) {
    const value = await check().catch(() => undefined)
    if (value) return value
    await sleep(250)
  }
  throw new Error(`Timed out: ${what}`)
}

try {
  await until("opencode starts", () => api("GET", "/api/info"))
  await until("the provider loads", async () =>
    (await api("GET", `/api/integration${place}`)).some((item) => item.id === "fake"),
  )
  await api("POST", `/api/integration/fake/connect/key${place}`, { key: "fake-key" })
  await until("the Prime agent loads", async () =>
    (await api("GET", `/api/agent${place}`)).some((agent) => agent.id === "prime"),
  )
  const models = await until("the model list fills", async () => {
    const list = (await api("GET", `/api/model${place}`)).filter((item) => item.providerID === "fake")
    return list.length > 0 && list
  })
  assert.deepEqual(models.map((item) => item.id).sort(), ["one", "two"])

  const create = () =>
    api("POST", "/api/session", {
      agent: "prime",
      model: { providerID: "fake", id: "one" },
      location: { directory: project },
    })
  let session = await create()
  const messages = () => api("GET", `/api/session/${session.id}/message?limit=100`)
  const say = async (text, reply) => {
    const { id } = await api("POST", `/api/session/${session.id}/prompt`, { text })
    let seen = []
    await until(`the reply "${reply}"`, async () => {
      seen = await messages()
      const after = seen.slice(0, seen.findIndex((item) => item.id === id))
      return after.some((item) => item.type === "idle") && JSON.stringify(after).includes(reply)
    }).catch((error) => {
      throw new Error(`${error.message}\nMessages: ${JSON.stringify(seen)}\nModel calls: ${JSON.stringify(calls)}`)
    })
    return id
  }
  // Prime adds one message of its own.
  await say("first", "turns=2 model=one")
  const undone = await say("second", "turns=3 model=one")
  await api("POST", `/api/session/${session.id}/revert/stage`, { messageID: undone })
  await api("POST", `/api/session/${session.id}/model`, { model: { providerID: "fake", id: "two" } })
  await say("third", "turns=3 model=real-two")
  assert.ok(calls.length >= 3)
  for (const call of calls) assert.equal(call.key, "Bearer fake-key")
  const replies = (await messages()).filter((item) => item.type === "assistant")
  assert.deepEqual(replies.map((item) => Number(item.cost.toFixed(4))), [0.1, 0.1])

  // A changed option reloads the plugin. A new chat must reach the new copy of it.
  settings.plugins[0].options.reload = true
  writeFileSync(join(config, "opencode.json"), JSON.stringify(settings))
  await sleep(3000)
  session = await create()
  await say("after the reload", "turns=2 model=one")

  // Prime locks some of its files until it stops.
  shutdown()
  await sleep(1000)
  const folder = ENV.PRIME_AGENT_CODING_AGENT_DIR
  for (const item of readdirSync(folder, { recursive: true, withFileTypes: true }))
    if (item.isFile())
      assert.ok(!readFileSync(join(item.parentPath, item.name)).includes("fake-key"), `${item.name} holds the key`)
  console.log(`Passed with ${calls.length} model calls.`)
} catch (error) {
  console.error(log.slice(-3000))
  console.error(error)
  process.exitCode = 1
} finally {
  if (windows) spawnSync("taskkill", ["/F", "/T", "/PID", String(server.pid)], { stdio: "ignore" })
  else server.kill()
  shutdown()
  model.close()
  model.closeAllConnections()
  await sleep(1000)
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
}
