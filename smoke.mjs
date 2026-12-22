// Runs the real opencode and the real Prime Agent in a temporary home, with a fake key and a fake model server.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
  calls.push({ key: request.headers.authorization, session: request.headers["x-opencode-session"], model })
  const chunk = (delta, finish_reason = null) =>
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`
  response.writeHead(200, { "content-type": "text/event-stream" })
  response.end(chunk({ role: "assistant", content: `turns=${turns}` }) + chunk({}, "stop") + "data: [DONE]\n\n")
})
const modelPort = await listen(model)
const probe = createServer()
const port = await listen(probe)
await new Promise((resolve) => probe.close(resolve))

// Short path: macOS limits a socket path to 104 characters. Own folder: Prime needs a private one.
const home = mkdtempSync(join(windows ? tmpdir() : "/tmp", "prime-smoke-"))
const socket = windows ? `\\\\.\\pipe\\prime-smoke-${process.pid}` : join(home, "daemon.sock")
const agent = join(home, "agent")
const project = join(home, "project")
const config = join(home, "config", "opencode")
for (const folder of [agent, project, config]) mkdirSync(folder, { recursive: true })
const plugins = [{ package: import.meta.dirname, options: { command: prime } }]
writeFileSync(join(config, "opencode.json"), JSON.stringify({ plugins }))
const baseUrl = `http://127.0.0.1:${modelPort}/v1`
writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { "opencode-go": { baseUrl } } }))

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
  PRIME_AGENT_CODING_AGENT_DIR: agent,
  PRIME_AGENT_DAEMON_SOCKET: socket,
  // Otherwise Prime downloads a Python in the background while the test deletes the folder. No step here needs it.
  PRIME_AGENT_KERNEL_PYTHON: join(home, "no-python"),
  PRIME_AGENT_TELEMETRY: "0",
  DO_NOT_TRACK: "1",
}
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
  await until("opencode knows Go", async () =>
    (await api("GET", `/api/integration${place}`)).some((item) => item.id === "opencode-go"),
  )
  await api("POST", `/api/integration/opencode-go/connect/key${place}`, { key: "fake-key" })
  const models = await until("the model list fills", async () => {
    const list = (await api("GET", `/api/model${place}`)).filter((item) => item.providerID === "prime-agent")
    return list.length > 1 && list
  })
  assert.ok(!models.some((item) => item.id.startsWith('["opencode",')), "Zen models must stay hidden")

  const session = await api("POST", "/api/session", {
    model: { providerID: "prime-agent", id: "default" },
    location: { directory: project },
  })
  const say = async (text, reply) => {
    await api("POST", `/api/session/${session.id}/prompt`, { text })
    let seen = ""
    await until(`the reply "${reply}"`, async () => {
      seen = JSON.stringify(await api("GET", `/api/session/${session.id}/message?limit=100`))
      return seen.includes(reply)
    }).catch((error) => {
      throw new Error(`${error.message}\nMessages: ${seen}\nModel calls: ${JSON.stringify(calls)}`)
    })
  }
  await say("first", "turns=2")
  await say("second", "turns=3")
  for (const call of calls) {
    assert.equal(call.key, "Bearer fake-key")
    assert.ok(call.session, "Go needs a session header")
  }
  console.log(`Passed with ${models.length - 1} Go models, default ${calls[0].model}.`)
} catch (error) {
  console.error(log.slice(-3000))
  console.error(error)
  process.exitCode = 1
} finally {
  if (windows) spawnSync("taskkill", ["/F", "/T", "/PID", String(server.pid)], { stdio: "ignore" })
  else server.kill()
  spawnSync(prime, ["shutdown", "--force"], { env, stdio: "ignore" })
  model.close()
  model.closeAllConnections()
  await sleep(1000)
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
}
