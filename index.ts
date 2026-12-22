import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"

const ID = "prime-agent"
const PACKAGE = "aisdk:opencode-prime-agent"
const KIND = "x-prime-kind"
const AGENT = "x-prime-agent"
const META = "ai.primeintellect.prime-agent"
const GO = "opencode-go"
const GO_DEFAULT = JSON.stringify([GO, "kimi-k3"])
// This key also opens opencode Zen, which bills per use. Empty, not absent: it must hide a key that the daemon holds.
const ENV = { ...process.env, OPENCODE_API_KEY: "" }

type Run = { stop(): void; steer?(text: string, id: string): Promise<boolean> }
type Saved = { primeID: string; directory: string; model?: string; delivered?: string }
type Choice = { value: string; name: string }

export default {
  id: "opencode-prime-agent",
  async setup(ctx: any) {
    const command: string = ctx.options?.command ?? findPrime()
    const running = new Map<string, Run>()
    const settled = new Map<string, Promise<unknown>>()
    const newest = new Map<string, string>()
    const load = (sessionID: string) => ctx.storage.get(`session:${sessionID}`) as Promise<Saved | undefined>
    const save = (sessionID: string, value: Saved) => ctx.storage.set(`session:${sessionID}`, value)
    const forget = (sessionID: string) => ctx.storage.remove(`session:${sessionID}`)
    let choices = ((await ctx.storage.get("models")) ?? []) as Choice[]
    let offered: Choice[] = []

    await ctx.provider.transform((editor: any) => {
      const go = editor.get(GO)?.models
      offered = choices.flatMap((choice) => {
        const [provider, id] = JSON.parse(choice.value)
        if (provider !== GO || !go?.size) return [choice]
        // Prime still lists Go models that opencode has retired.
        return go.has(id) ? [{ ...choice, name: go.get(id).name }] : []
      })
      editor.add({
        info: { id: ID, name: "Prime Agent", activation: "enabled", package: PACKAGE },
        models: [{ value: "default", name: "Prime Agent" }, ...offered].map(toModel),
      })
    })
    await ctx.aisdk.hook(
      "sdk",
      (event: any) => {
        event.sdk = { languageModel }
      },
      { providerID: ID },
    )
    await ctx.session.hook(
      "model.request",
      (event: any) => {
        event.headers[KIND] = event.kind
        event.headers[AGENT] = event.agent
      },
      { providerID: ID },
    )
    // A replayed turn would repeat side effects, and Prime already retries its own model calls.
    await ctx.session.hook("retry", (event: any) => void (event.decision = { retry: false }), { providerID: ID })
    await ctx.session.hook(
      "title",
      (event: any) => {
        const text = textOf(event.messages.find((message: any) => message.role === "user")?.content)
        event.result = /<(?:message|conversation)>\s*([^\n]{1,60})/.exec(text)?.[1] ?? "Prime Agent"
      },
      { providerID: ID },
    )
    await ctx.session.hook(
      "compaction",
      async (event: any) => {
        event.result = { summary: "Prime Agent keeps the full context of this session." }
        // The summary replaces the delivered message, which must not look like an undo to the context hook.
        const saved = await load(event.sessionID)
        if (saved) await save(event.sessionID, { ...saved, delivered: "" })
      },
      { providerID: ID },
    )
    // opencode holds a steer until the next model step, but a whole Prime run is one step.
    await ctx.session.hook("prompt", async (event: any) => {
      const run = running.get(event.sessionID)
      const { text, files, agents, skills } = event.prompt
      if (!run?.steer || event.delivery !== "steer" || files?.length || agents?.length || skills?.length) return
      if (await run.steer(text, event.messageID)) event.metadata = { ...event.metadata, primeSteered: true }
    })
    await ctx.session.hook(
      "context",
      async (event: any) => {
        const saved = await load(event.sessionID)
        let seen = saved ? event.messages.findIndex((message: any) => message.id === saved.delivered) : -1
        const { directory } = (await ctx.session.get({ sessionID: event.sessionID })).location
        // After an undo or a move, the Prime session no longer matches this one. A new one gets the history again.
        if (saved && (saved.directory !== directory || (saved.delivered && seen < 0))) {
          await forget(event.sessionID)
          seen = -1
        }
        const user = event.messages.findLast((message: any) => message.role === "user" && message.id)
        if (user) newest.set(event.sessionID, user.id)
        event.messages = event.messages.slice(seen + 1).filter((message: any) => !message.metadata?.primeSteered)
      },
      { providerID: ID },
    )
    await ctx.command.transform((editor: any) =>
      editor.add({
        name: "prime",
        description: "Run a Prime Agent command: goal <objective>, autonomous on, refine, heartbeat",
        execute: async ({ sessionID, prompt, delivery }: any) => {
          const session = await ctx.session.get({ sessionID })
          const current = JSON.stringify([session.model?.providerID, session.model?.id])
          const id = offered.some((choice) => choice.value === current) ? current : "default"
          if (session.model?.providerID !== ID)
            await ctx.session.switchModel({ sessionID, model: { providerID: ID, id } })
          await ctx.session.prompt({ sessionID, ...prompt, text: `/${prompt.text.trim()}`, delivery })
        },
      }),
    )


    // Does what /login in Prime does, with the Go key that opencode already has.
    const shareLogin = async (tries = 10): Promise<boolean> => {
      const connection = await ctx.integration.connection.active(GO)
      const login = connection?.type === "credential" && (await ctx.integration.connection.resolve(connection))
      if (!login || login.type !== "key") return false
      try {
        if (writeLogin(login.key, await ctx.storage.get("goKey"))) await ctx.storage.set("goKey", hash(login.key))
      } catch (error: any) {
        // Prime or a virus scanner can hold the file for a few milliseconds.
        if (!["EEXIST", "EPERM", "EACCES", "EBUSY"].includes(error.code) || tries === 0) throw error
        return sleep(20).then(() => shareLogin(tries - 1))
      }
      return true
    }
    let ready = Promise.resolve()
    const sync = () =>
      (ready = ready
        .then(async () => {
          const go = await shareLogin()
          if (choices.length === 0 || (go && !choices.some(isGo))) await rememberModels(await listModels(command))
        })
        .catch((error) => console.error("Prime Agent plugin could not share the opencode Go login:", error.message)))
    void sync()

    // opencode closes the stream only at its next chunk, so a stop during a silent tool must come from the event.
    const watch = async () => {
      const types = ["session.execution.interrupted", "credential.updated", "credential.switched"]
      for await (const event of ctx.event.subscribe({ types }))
        if (event.type === "session.execution.interrupted") running.get(event.data.sessionID)?.stop()
        else void sync()
    }
    watch().catch((error) => console.error("Prime Agent plugin stopped listening for events:", error))

    async function run(modelID: string, options: any, emit: (part: any) => void, entry: Run, signal: AbortSignal) {
      signal.throwIfAborted()
      const sessionID: string = options.headers["x-opencode-session-id"]
      const last = options.prompt.findLastIndex((message: any) => message.role !== "user" && message.role !== "system")
      const fresh = options.prompt.slice(last + 1).filter((message: any) => message.role === "user")
      const finish = (reason = "stop", used?: number) =>
        emit({
          type: "finish",
          finishReason: { unified: reason, raw: reason },
          usage: { inputTokens: { total: used }, outputTokens: { total: used === undefined ? undefined : 0 } },
        })
      if (fresh.length === 0) {
        const convert = makeConverter(emit)
        convert.note("Prime Agent received this message during its last run.")
        convert.end()
        return finish()
      }

      const directory: string = (await ctx.session.get({ sessionID })).location.directory
      const dismiss = async () => {
        for (const { id } of await ctx.permission.list({ sessionID }))
          // The user can answer at the same moment, and then the request is gone.
          await ctx.permission.reply({ sessionID, requestID: id, decision: "reject" }).catch(() => {})
      }
      signal.addEventListener("abort", dismiss, { once: true })
      // Prime runs tools without asking, so the session's own edit and shell rules decide if it may start.
      for (const action of ["edit", "shell"])
        await ctx.permission
          .assert({
            sessionID,
            agent: options.headers[AGENT],
            action,
            resources: ["*"],
            save: ["*"],
            metadata: { reason: "Prime Agent edits files and runs commands without further prompts." },
          })
          .catch((error: Error) => {
            if (error.message && !error.message.startsWith("Permission denied")) throw error
            throw new Error(
              `Prime Agent did not start, because it has no ${action} access here. Allow it, or use the build agent.`,
            )
          })
      signal.removeEventListener("abort", dismiss)
      signal.throwIfAborted()

      await sync()
      const convert = makeConverter(emit)
      const delivered = newest.get(sessionID)
      let saved = await load(sessionID)
      signal.throwIfAborted()
      let live = false
      let admitted = false
      // Without --resume, each connection leaves an idle Prime session behind.
      const resume = saved ? ["--resume", saved.primeID] : []
      const acp = connect(command, ["--mode", "acp", "--cwd", directory, ...resume], directory, (update) => {
        if (!live) return
        if (!admitted) void save(sessionID, { ...saved!, delivered })
        admitted = true
        convert.update(update)
      })
      const cancel = () => {
        entry.steer = undefined
        if (!live) return acp.kill()
        acp.notify("session/cancel", { sessionId: saved!.primeID })
        setTimeout(acp.kill, 5000).unref()
      }
      signal.addEventListener("abort", cancel, { once: true })
      try {
        await acp.call("initialize", { protocolVersion: 1, clientCapabilities: {} }).catch(async (error: Error) => {
          if (!error.message.includes("No session found")) throw error
          await forget(sessionID)
          throw new Error("Prime Agent no longer has this session. Send the message again to continue in a new one.")
        })
        const opened = await acp.call("session/new", { cwd: directory, mcpServers: [] })
        const picker = opened.configOptions?.find((option: any) => option.id === "model")
        await rememberModels(picker?.options)
        if (!saved) {
          saved = { primeID: opened.sessionId, directory, model: picker?.currentValue }
          await save(sessionID, saved)
        }
        const { primeID } = saved
        const wanted = modelID === "default" ? usable(saved.model) : modelID
        if (wanted && wanted !== picker?.currentValue)
          await acp.call("session/set_config_option", { sessionId: primeID, configId: "model", value: wanted })

        // Prime only reads a slash command at the start of a prompt, so anything before it goes in its own turn.
        const isCommand = textOf(fresh.at(-1).content.slice(-1)).startsWith("/")
        const task = isCommand ? fresh.slice(-1).map((message: any) => ({ content: message.content.slice(-1) })) : fresh
        const unseen = options.prompt
          .slice(0, isCommand ? -1 : last + 1)
          .filter((message: any) => message.role !== "user" || !textOf(message.content).startsWith("<system-update>"))
        const blocks = task.flatMap((message: any) => message.content.map(toBlock))
        if (unseen.some((message: any) => message.role === "user")) {
          const history = { type: "text", text: transcript(unseen) }
          if (isCommand)
            await acp.call("session/prompt", {
              sessionId: primeID,
              prompt: [history, { type: "text", text: "The user sends the task next. Reply with only: OK" }],
            })
          else blocks.unshift(history)
        }
        signal.throwIfAborted()
        live = true
        const answer = acp.call("session/prompt", { sessionId: primeID, prompt: blocks })
        entry.steer = (text, messageId) =>
          acp
            .call("_session/steering", { sessionId: primeID, prompt: [{ type: "text", text }], messageId })
            .then((result) => result.outcome === "injected")
            .catch(() => false)
        const { stopReason } = await answer
        // opencode asks the model again after a reply without text, and some Prime commands have none.
        if (!convert.wrote()) convert.note("Prime Agent finished without a text reply.")
        convert.end()
        finish(stopReason === "max_tokens" ? "length" : "stop", convert.used())
      } finally {
        live = false
        entry.steer = undefined
        signal.removeEventListener("abort", cancel)
        acp.close()
      }
    }

    function languageModel(modelID: string) {
      return {
        specificationVersion: "v3",
        provider: ID,
        modelId: modelID,
        supportedUrls: {},
        async doGenerate() {
          throw new Error("Prime Agent only supports streaming.")
        },
        async doStream(options: any) {
          if (options.headers?.[KIND] !== "primary")
            throw new Error("Prime Agent cannot answer this request. For a goal, use /prime goal <objective>.")
          const abort = new AbortController()
          const entry: Run = { stop: () => abort.abort() }
          const sessionID = options.headers["x-opencode-session-id"]
          let open = true
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "stream-start", warnings: [] })
                running.set(sessionID, entry)
                const work = (settled.get(sessionID) ?? Promise.resolve())
                  .catch(() => {})
                  .then(() => run(modelID, options, (part) => open && controller.enqueue(part), entry, abort.signal))
                  .finally(() => running.get(sessionID) === entry && running.delete(sessionID))
                settled.set(sessionID, work)
                work.then(
                  () => open && controller.close(),
                  (error) => open && controller.error(error),
                )
              },
              cancel() {
                open = false
                abort.abort()
              },
            }),
          }
        },
      }
    }

    async function rememberModels(next: Choice[] = []) {
      if (next.length === 0 || JSON.stringify(next) === JSON.stringify(choices)) return
      choices = next.map(({ value, name }) => ({ value, name }))
      await ctx.storage.set("models", choices)
      await ctx.provider.reload()
    }

    function usable(model?: string) {
      if (!model || offered.some((choice) => choice.value === model)) return model
      const go = isGo({ value: model }) ? offered.filter(isGo) : []
      return (go.find((choice) => choice.value === GO_DEFAULT) ?? go[0])?.value
    }

    return () => running.forEach((run) => run.stop())
  },
}

function findPrime() {
  const name = process.platform === "win32" ? "prime-agent.exe" : "prime-agent"
  const installed = join(homedir(), ".local", "share", "prime-agent", name)
  return existsSync(installed) ? installed : "prime-agent"
}

const isGo = ({ value }: { value: string }) => JSON.parse(value)[0] === GO
const hash = (text: string) => createHash("sha256").update(text).digest("hex")

// Writes the way Prime does: a lock directory, then an atomic rename. A login that the user made in Prime stays.
export function writeLogin(key: string, ours?: string) {
  const folder = (process.env.PRIME_AGENT_CODING_AGENT_DIR || "~/.prime/agent").replace(/^~(?=[\\/]|$)/, () => homedir())
  const file = join(folder, "auth.json")
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  mkdirSync(`${file}.lock`)
  try {
    const logins = readLogins(file)
    const old = logins[GO]
    if (old && (old.key === key || hash(old.key ?? "") !== ours)) return false
    const next = JSON.stringify({ ...logins, [GO]: { type: "api_key", key } }, null, 2)
    writeFileSync(`${file}.tmp`, next, { mode: 0o600 })
    renameSync(`${file}.tmp`, file)
    return true
  } finally {
    rmSync(`${file}.tmp`, { force: true })
    rmdirSync(`${file}.lock`)
  }
}

function readLogins(file: string) {
  const text = existsSync(file) ? readFileSync(file, "utf8") : ""
  try {
    return JSON.parse(text || "{}")
  } catch {
    // The original error can quote a part of a key.
    throw new Error(`${file} is not valid JSON. Correct the file, or delete it and log in to Prime Agent again.`)
  }
}

async function listModels(command: string): Promise<Choice[]> {
  const { stdout } = await promisify(execFile)(command, ["model", "list"], { env: ENV, windowsHide: true })
  const rows = stdout.split("\n").slice(1).map((line) => line.trim().split(/\s+/))
  return rows
    .filter((row) => row.length === 6)
    .map(([provider, id]) => ({ value: JSON.stringify([provider, id]), name: `${id} (${provider})` }))
}

function toModel({ value, name }: Choice) {
  return {
    id: value,
    modelID: value,
    providerID: ID,
    name,
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    variants: [],
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    // 0 means unknown, which turns off opencode's compaction. Prime compacts its own context.
    limit: { context: 0, output: 0 },
  }
}

function connect(command: string, args: string[], cwd: string, onUpdate: (update: any) => void) {
  const child = spawn(command, args, { cwd, env: ENV, windowsHide: true })
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>()
  let next = 0
  let errors = ""
  let failure: Error | undefined
  const fail = (error: Error) => {
    failure = error
    pending.forEach((entry) => entry.reject(error))
    pending.clear()
    child.stdout.destroy()
    child.stderr.destroy()
  }
  child.on("error", (error: NodeJS.ErrnoException) =>
    fail(
      error.code === "ENOENT"
        ? new Error(`Prime Agent was not found at "${command}". Install it, or set "command" in the plugin options.`)
        : error,
    ),
  )
  // The Prime daemon can hold these pipes open, so "close" may never come. The delay lets the last stderr text arrive.
  child.on("exit", () =>
    setTimeout(() => fail(new Error(`Prime Agent stopped before the turn ended. ${errors.trim()}`.trim())), 200),
  )
  child.stdin.on("error", () => {})
  child.stderr.on("data", (chunk) => (errors = (errors + chunk).slice(-1000)))
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (!line.startsWith("{")) return
    const message = JSON.parse(line)
    if (message.method === "session/update") return onUpdate(message.params.update)
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (!message.error) return entry.resolve(message.result)
    const { data } = message.error
    entry.reject(new Error(data?.reason ?? data?.details ?? data?.message ?? message.error.message))
  })
  const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
  return {
    call: (method: string, params: object) =>
      new Promise<any>((resolve, reject) => {
        if (failure) return reject(failure)
        pending.set(++next, { resolve, reject })
        send({ id: next, method, params })
      }),
    notify: (method: string, params: object) => void send({ method, params }),
    close: () => void child.stdin.end(),
    kill: () => void child.kill(),
  }
}

export function makeConverter(emit: (part: any) => void) {
  let open: { kind: "text" | "reasoning"; source: string; id: string } | undefined
  let count = 0
  let wrote = false
  let used: number | undefined
  let goal: string | undefined
  const tools = new Map<string, string>()
  const end = () => {
    if (open) emit({ type: `${open.kind}-end`, id: open.id })
    open = undefined
  }
  const write = (kind: "text" | "reasoning", source: string, delta: string) => {
    wrote ||= kind === "text"
    if (open?.kind !== kind || open.source !== source) {
      end()
      open = { kind, source, id: `prime-${++count}` }
      emit({ type: `${kind}-start`, id: open.id })
    }
    emit({ type: `${kind}-delta`, id: open.id, delta })
  }
  return {
    end,
    used: () => used,
    wrote: () => wrote,
    note: (value: string) => write("text", "note", value),
    update(update: any) {
      switch (update.sessionUpdate) {
        case "agent_message_chunk":
          return write("text", update.messageId, update.content.text)
        case "agent_thought_chunk":
          return write("reasoning", update.messageId, update.content.text)
        case "tool_call": {
          end()
          const toolName = update.title.toLowerCase().replace(/\W+/g, "_")
          tools.set(update.toolCallId, toolName)
          return emit({
            type: "tool-call",
            toolCallId: update.toolCallId,
            toolName,
            input: JSON.stringify(update.rawInput ?? {}),
            providerExecuted: true,
          })
        }
        case "tool_call_update": {
          const toolName = tools.get(update.toolCallId)
          if (!toolName || (update.status !== "completed" && update.status !== "failed")) return
          tools.delete(update.toolCallId)
          const value = (update.content ?? []).map((item: any) => item.content?.text ?? "").join("\n")
          return emit({
            type: "tool-result",
            toolCallId: update.toolCallId,
            toolName,
            result: { type: update.status === "failed" ? "error" : "text", value },
            isError: update.status === "failed",
          })
        }
        case "usage_update":
          used = update.used
          return
        case "session_info_update": {
          const next = update._meta?.[META]?.goal
          if (!next || next.status === goal) return
          goal = next.status
          return write("text", `goal-${goal}`, `\n\nGoal ${goal}: ${next.objective} (${next.tokensUsed} tokens used)\n\n`)
        }
      }
    },
  }
}

function toBlock(part: any) {
  if (part.type === "text") return { type: "text", text: part.text }
  if (part.type === "file" && part.mediaType?.startsWith("image/") && !(part.data instanceof URL))
    return {
      type: "image",
      mimeType: part.mediaType,
      data: typeof part.data === "string" ? part.data : Buffer.from(part.data).toString("base64"),
    }
  return { type: "text", text: `[Attachment ${part.filename ?? part.mediaType} was left out: Prime cannot read it.]` }
}

function textOf(content: any): string {
  if (typeof content === "string") return content
  return (content ?? []).flatMap((part: any) => (part.type === "text" ? [part.text] : [])).join("\n")
}

function transcript(messages: any[]) {
  const turns = messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => `<${message.role}>\n${textOf(message.content)}\n</${message.role}>`)
  // ponytail: keeps the newest 100k characters, so a long session cannot overflow the first Prime turn.
  return `Earlier conversation in this session, for context only:\n${turns.join("\n").slice(-100_000)}\n\nNew message:`
}
