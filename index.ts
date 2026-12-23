import { execFile, spawn } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { homedir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { json } from "node:stream/consumers"
import { pipeline } from "node:stream/promises"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"

const AGENT = "prime"
const TWIN = "prime:"
const PACKAGE = "opencode-prime-agent"
const META = "ai.primeintellect.prime-agent"
// opencode has no field for a cost that a plugin reports. One "cache write" token stands for this many dollars.
const DOLLARS = 0.0001
const COMMAND = /^(goal|autonomous|refine|compact)\b/

// Its own folder and daemon, so the user's own Prime Agent login, settings, and sessions stay untouched.
const HOME = join(homedir(), ".local", "share", PACKAGE)
const NAME = `${PACKAGE}-${createHash("sha256").update(HOME).digest("hex").slice(0, 12)}`
export const ENV = {
  // With a key from the environment, Prime could use a provider that the user did not select.
  ...Object.fromEntries(Object.entries(process.env).map(([name, value]) => [name, /_API_KEY$/i.test(name) ? "" : value])),
  PRIME_AGENT_CODING_AGENT_DIR: HOME,
  PRIME_AGENT_DAEMON_SOCKET: process.platform === "win32" ? `\\\\.\\pipe\\${NAME}` : join(HOME, "daemon.sock"),
  PRIME_AGENT_TELEMETRY: "0",
}

type Run = {
  since: number
  stop(): void
  signal: AbortSignal
  steer?(text: string, id: string): Promise<boolean>
  // The messages that Prime got and that opencode still shows as waiting.
  waiting: Set<string>
  // The output of the run. A function ends one step of opencode, and the next step reads on.
  parts: Readable
  reader: AsyncIterator<any>
  // False between two steps, and while a message waits for the end of the run.
  open: boolean
  // The size of the Prime session at the end of the last step.
  at: number
}
type Mark = { id: string; at: number }
type Saved = {
  primeID: string
  directory: string
  marks: Mark[]
  cost: number
  // What Prime does now, and the opencode process that shows it.
  state?: "running" | "waiting"
  owner?: number
}
type Api = { name: string; path: string; url?: string }
type Idle = { acp: ReturnType<typeof connect>; updates: any[]; primeID: string; at: number; notify?: () => void }

// opencode loads the plugin once for each project folder. All of them share one gateway and one Prime daemon.
const hosts = new Set<any>()
let gateway: ReturnType<typeof openGateway> | undefined

export default {
  id: PACKAGE,
  async setup(ctx: any) {
    const command: string = ctx.options?.command ?? findPrime()
    const goalBudget: number = ctx.options?.goalBudget ?? 200_000
    const goalStallLimit: number = ctx.options?.goalStallLimit ?? 3
    const running = new Map<string, Run>()
    const settled = new Map<string, Promise<unknown>>()
    // The messages that Prime got during its runs. A stop clears them, because Prime may not have read the last ones.
    const given = new Map<string, Set<string>>()
    const idle = new Map<string, Idle>()
    const newest = new Map<string, { id: string; wake: boolean }>()
    const chosen = new Map<string, { providerID: string; id: string; variant?: string }>()
    hosts.add(ctx)
    let closing = false
    const load = (sessionID: string) => ctx.storage.get(`chat:${sessionID}`) as Promise<Saved | undefined>
    const save = (sessionID: string, value: Saved) => ctx.storage.set(`chat:${sessionID}`, value)
    const claim = async (sessionID: string, state: Saved["state"]) => {
      const saved = await load(sessionID)
      if (saved) await save(sessionID, { ...saved, state, owner: process.pid })
    }
    const mark = async (sessionID: string, mark: Mark) => {
      const saved = await load(sessionID)
      if (saved) await save(sessionID, { ...saved, marks: [...saved.marks, mark] })
    }
    const forget = (sessionID: string) => ctx.storage.remove(`chat:${sessionID}`)

    await ctx.agent.transform((editor: any) =>
      editor.update(AGENT, (agent: any) => {
        agent.name = "Prime"
        agent.description = "Prime Agent works on long goals. It edits files and runs commands without a question."
        agent.mode = "primary"
      }),
    )
    // opencode can switch a request only to a model of the same provider, so each model gets a hidden twin.
    // opencode caches the language model by these settings. A reloaded plugin must not get the one of its old copy.
    const copy = randomUUID()
    await ctx.model.transform((editor: any) => {
      for (const model of editor.list())
        editor.update(model.providerID, TWIN + model.id, (twin: any) => Object.assign(twin, toTwin(model, copy)))
    })
    await ctx.session.hook("experimental.model.resolve", (event: any) => {
      if (event.agent !== AGENT || event.kind !== "primary") return
      chosen.set(event.sessionID, event.model)
      event.model = { providerID: event.model.providerID, id: TWIN + event.model.id }
    })
    await ctx.aisdk.hook("sdk", (event: any) => {
      if (event.package === PACKAGE) event.sdk = { languageModel }
    })
    // A replayed turn would repeat side effects, and Prime already retries its own model calls.
    await ctx.session.hook("retry", (event: any) => {
      if (event.agent === AGENT) event.decision = { retry: false }
    })
    await ctx.session.hook("compaction", async (event: any) => {
      // The summary replaces the marked messages, which must not look like an undo to the context hook.
      const saved = await load(event.sessionID)
      if (saved) await save(event.sessionID, { ...saved, marks: [] })
    })
    // opencode holds a steer until the next model step, but Prime must get it during its run.
    await ctx.session.hook("prompt", async (event: any) => {
      const run = running.get(event.sessionID)
      const { text, files, agents, skills } = event.prompt
      if (!run?.steer || event.delivery !== "steer" || files?.length || agents?.length || skills?.length) return
      if ((await ctx.session.get({ sessionID: event.sessionID })).agent !== AGENT) return
      if ((await run.steer(text, event.messageID)) && !run.signal.aborted) given.get(event.sessionID)!.add(event.messageID)
    })
    await ctx.session.hook("context", async (event: any) => {
      if (event.agent !== AGENT) return
      const { sessionID, messages } = event
      const { directory } = (await ctx.session.get({ sessionID })).location
      let saved = await load(sessionID)
      const ids = new Set(messages.map((message: any) => message.id))
      const undone = saved?.marks.findIndex((mark) => !ids.has(mark.id)) ?? -1
      const gone = saved && !existsSync(sessionFile(saved.primeID))
      // After an undo or a move, the Prime session no longer matches this one. It continues in a corrected copy.
      if (saved && (gone || undone >= 0 || saved.directory !== directory)) {
        leave(sessionID)
        saved = undone === 0 ? undefined : await fork(saved, directory, undone > 0 ? undone : undefined)
        await (saved ? save(sessionID, saved) : forget(sessionID))
      }
      const seen = messages.findIndex((message: any) => message.id === saved?.marks.at(-1)?.id)
      const user = messages.findLast((message: any) => message.role === "user" && message.id)
      if (user) newest.set(sessionID, { id: user.id, wake: Boolean(user.metadata?.primeWake) })
      ids.forEach((id: any) => running.get(sessionID)?.waiting.delete(id))
      event.messages = messages.slice(seen + 1).filter((message: any) => !given.get(sessionID)?.has(message.id))
    })
    await ctx.command.transform((editor: any) =>
      editor.add({
        name: "prime",
        description: "Switch to the Prime agent. Optional: a task, goal <objective>, autonomous on, or refine",
        execute: async ({ sessionID, prompt, delivery }: any) => {
          const text = goalText(prompt.text.trim(), goalBudget)
          await ctx.session.switchAgent({ sessionID, agent: AGENT })
          if (text) await ctx.session.prompt({ sessionID, ...prompt, text: COMMAND.test(text) ? `/${text}` : text, delivery })
        },
      }),
    )

    // Prime gets only the models that the user selected in a Prime chat, so a subagent cannot select an expensive one.
    const publish = async (id?: string) => {
      const used = new Set(((await ctx.storage.get("models")) ?? []) as string[])
      if (id && !used.has(id)) await ctx.storage.set("models", [...used.add(id)])
      const { url, token } = await (gateway ??= startGateway().catch((error) => {
        gateway = undefined
        throw error
      }))
      const providers: Record<string, any> = {}
      for (const id of used) {
        const { model, api } = await findModel(id)
        if (!model || !api) continue
        providers[model.providerID] ??= { baseUrl: url, apiKey: token, api: api.name, models: [] }
        providers[model.providerID].models.push(toPrimeModel(model, api, `${url}/${encodeURIComponent(id)}`))
      }
      writeChanged(join(HOME, "models.json"), JSON.stringify({ providers }, null, 2))
      // Prime must not move to a different model by itself, because that model can cost more.
      const settings = join(HOME, "settings.json")
      if (!existsSync(settings)) writeChanged(settings, JSON.stringify({ retry: { failover: { enabled: false } } }, null, 2))
    }

    // opencode closes the stream only at its next chunk, so a stop during a silent tool must come from the event.
    const watch = async () => {
      const ends = ["session.execution.interrupted", "session.execution.failed", "session.execution.succeeded"]
      const moves = ["session.inbox.enqueued", "session.inbox.cancelled", "session.inbox.delivery.changed"]
      for await (const { type, created, data } of ctx.event.subscribe({ types: [...ends, ...moves] })) {
        const run = running.get(data.sessionID)
        if (!run) continue
        if (type === "session.inbox.enqueued") given.get(data.sessionID)!.has(data.inboxID) && run.waiting.add(data.inboxID)
        else if (moves.includes(type)) run.waiting.delete(data.inboxID)
        // After a stop, the next run can start before this event arrives.
        else if (run.since <= created) run.stop()
      }
    }
    watch().catch((error) => console.error("Prime Agent plugin stopped listening for events:", error))

    const ask = async (...args: string[]) =>
      JSON.parse(
        (await promisify(execFile)(command, [...args, "--json"], { env: ENV, windowsHide: true, timeout: 10_000 })).stdout,
      )
    // Prime can start work by itself, from a schedule or a background command. An open connection shows it in the chat.
    const listen = async (sessionID: string, primeID: string, acp: Idle["acp"]) => {
      idle.set(sessionID, { acp, updates: [], primeID, at: 0 })
      const [{ jobs }, { sessions }] = await Promise.all([ask("schedule", "list", primeID), ask("list")])
      if (jobs.some((job: any) => job.status === "active")) return true
      if (sessions.some((item: any) => item.sessionId === primeID && item.hasBackgroundWakeWork)) return true
      return false
    }
    const wake = async (sessionID: string, text: string, metadata: object) => {
      const { agent } = await ctx.session.get({ sessionID })
      // Without the Prime agent, a different model would answer this message.
      await ctx.session.synthetic({ sessionID, text, description: text, metadata, resume: agent === AGENT })
    }
    const hear = (sessionID: string, update: any) => {
      const waiting = idle.get(sessionID)
      if (!waiting) return
      waiting.updates.push(update)
      if (waiting.notify) return waiting.notify()
      if (!["agent_message_chunk", "agent_thought_chunk", "tool_call"].includes(update.sessionUpdate)) return
      waiting.notify = () => {}
      waiting.at = sizeOf(waiting.primeID)
      wake(sessionID, "Prime Agent started work by itself.", { primeWake: true }).catch((error) =>
        console.error("Prime Agent plugin could not show its work:", error.message),
      )
    }
    const disconnect = (sessionID: string, acp?: Idle["acp"]) => {
      idle.delete(sessionID)
      acp?.close()
    }
    const leave = (sessionID: string) => disconnect(sessionID, idle.get(sessionID)?.acp)
    const reconnect = async () => {
      await publish()
      const chats: any[] = []
      for (let page: any = {}; page; page = page.next && { after: page.next }) {
        page = await ctx.storage.scan({ prefix: "chat:", after: page.after })
        chats.push(...page.entries)
      }
      const mine = chats.filter(
        ({ value }: any) =>
          value.state && value.directory === ctx.location.directory && (value.owner === process.pid || !isAlive(value.owner)),
      )
      if (mine.length === 0) return
      // The opencode background service continues its own interrupted chats first.
      await sleep(5000, undefined, { ref: false })
      for (const { key } of mine) {
        const sessionID = key.slice("chat:".length)
        const saved = await load(sessionID)
        if (closing || !saved || running.has(sessionID) || idle.has(sessionID)) continue
        if (saved.state === "running")
          await wake(sessionID, "opencode stopped during your work. Continue, and do not repeat the finished steps.", {})
        if (saved.state !== "waiting") continue
        const acp = open(saved.directory, saved.primeID, (update) => hear(sessionID, update))
        const connect = async () => {
          await acp.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
          await acp.call("session/new", { cwd: saved.directory, mcpServers: [] })
          return listen(sessionID, saved.primeID, acp)
        }
        const kept = await connect().catch((error) => {
          console.error("Prime Agent plugin could not reconnect a chat:", error.message)
          return false
        })
        await claim(sessionID, kept ? "waiting" : undefined)
        if (!kept) disconnect(sessionID, acp)
      }
    }
    reconnect().catch((error) => console.error("Prime Agent plugin could not reconnect:", error.message))

    // Without --resume, each connection leaves an idle Prime session behind.
    // Prime refuses an ID when its folder has a different spelling, such as a link. It accepts the file.
    function open(directory: string, primeID: string | undefined, onUpdate: (update: any) => void) {
      const resume = primeID ? ["--resume", sessionFile(primeID)] : []
      return connect(command, ["--mode", "acp", "--cwd", directory, ...resume], directory, onUpdate)
    }

    // Returns the function that ends the last step.
    async function run(options: any, entry: Run) {
      const { signal } = entry
      signal.throwIfAborted()
      const sessionID: string = options.headers["x-opencode-session-id"]
      const convert = makeConverter((part) => entry.parts.push(part))
      let pausing = false
      let pausedGoal = false
      let pause: (() => Promise<boolean>) | undefined
      const guard = makeGoalGuard(goalStallLimit, () => {
        if (pausing) return
        pausing = true
        convert.note(`Prime Agent made no progress for ${goalStallLimit} turns. Pausing its goal.`)
        entry.stop()
      })
      const finish = async (reason = "stop") => {
        const { used, cost } = convert.usage()
        const saved = await load(sessionID)
        const spent = saved ? Math.max(0, Math.round((cost - saved.cost) / DOLLARS)) : 0
        if (saved && spent) await save(sessionID, { ...saved, cost: saved.cost + spent * DOLLARS })
        const total = Math.max(used, spent)
        return {
          type: "finish",
          finishReason: { unified: reason, raw: reason },
          usage: {
            inputTokens: { total, noCache: total - spent, cacheRead: 0, cacheWrite: spent },
            outputTokens: { total: 0 },
          },
        }
      }
      // opencode moves a waiting message into the chat only between two steps, so a step ends when Prime reads one.
      const show = (update: any, primeID: string) => {
        if (entry.open && entry.waiting.size > 0 && convert.split(update)) {
          entry.open = false
          entry.at = sizeOf(primeID)
          entry.parts.push(finish)
        }
        convert.update(update)
      }

      const latest = newest.get(sessionID)
      const waiting = idle.get(sessionID)
      if (latest?.wake) {
        if (waiting) {
          await mark(sessionID, { id: latest.id, at: waiting.at })
          await follow(waiting, show, entry)
        } else convert.note("The work of Prime Agent ended before opencode could show it.")
        convert.end()
        return finish
      }
      const { last, fresh } = newestOf(options.prompt)
      if (fresh.length === 0) {
        convert.note("Prime Agent received this message during its last run.")
        convert.end()
        return finish
      }

      const { providerID, id: modelID, variant } = chosen.get(sessionID)!
      const id = `${providerID}/${modelID}`
      await target(id)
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
            agent: AGENT,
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

      await publish(id)
      leave(sessionID)
      let saved = await load(sessionID)
      signal.throwIfAborted()
      let live = false
      let at: number | undefined
      let marking: Promise<void> | undefined
      let kept = false
      const acp = open(directory, saved?.primeID, (update) => {
        guard.update(update)
        if (!live) return hear(sessionID, update)
        if (at !== undefined && latest) {
          marking = mark(sessionID, { id: latest.id, at })
          at = undefined
        }
        show(update, saved!.primeID)
      })
      const cancel = () => {
        entry.steer = undefined
        if (!live) return acp.kill()
        // A stopped goal would continue at the next turn, so the stop pauses it too.
        if (guard.active && !closing) pausing = true
        acp.notify("session/cancel", { sessionId: saved!.primeID })
        if (!pausing) setTimeout(acp.kill, 5000).unref()
      }
      signal.addEventListener("abort", cancel, { once: true })
      try {
        await acp.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
        const opened = await acp.call("session/new", { cwd: directory, mcpServers: [] })
        if (!saved) {
          saved = { primeID: opened.sessionId, directory, marks: [], cost: 0 }
          await save(sessionID, saved)
        }
        await claim(sessionID, "running")
        const { primeID } = saved
        pause = async () => {
          const request = acp.call("session/prompt", {
            sessionId: primeID,
            prompt: [{ type: "text", text: "/goal pause" }],
          })
          const done = await Promise.race([
            request.then(() => true, () => false),
            sleep(10_000, undefined, { ref: false }).then(() => false),
          ])
          if (!done) acp.kill()
          return done
        }
        const set = async (configId: string, value?: string) => {
          const option = opened.configOptions?.find((option: any) => option.id === configId)
          if (value && value !== option?.currentValue)
            opened.configOptions = (await acp.call("session/set_config_option", { sessionId: primeID, configId, value }))
              .configOptions
        }
        await set("model", JSON.stringify([providerID, modelID]))
        await set("thought_level", effortOf(variant))

        // Prime only reads a slash command at the start of a prompt, so anything before it goes in its own turn.
        const isCommand = textOf(fresh.at(-1).content.slice(-1)).startsWith("/")
        const task = isCommand ? fresh.slice(-1).map((message: any) => ({ content: message.content.slice(-1) })) : fresh
        const unseen = options.prompt
          .slice(0, isCommand ? -1 : last + 1)
          .filter((message: any) => message.role !== "user" || !textOf(message.content).startsWith("<system-update>"))
        const blocks = task.flatMap((message: any) => message.content.map(toBlock))
        at = sizeOf(primeID)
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
        entry.steer = steering(acp, primeID)
        const { stopReason } = await answer
        guard.end()
        await marking
        if (!closing && pausing && guard.active) {
          pausedGoal = true
          const paused = await pause?.()
          convert.note(paused ? "Prime Agent paused its goal." : "Prime Agent could not pause its goal.")
        }
        // opencode asks the model again after a reply without text, and some Prime commands have none.
        if (!convert.wrote()) convert.note("Prime Agent finished without a text reply.")
        convert.end()
        live = false
        // The reply is complete, so a failure here must not mark it as failed.
        kept =
          !signal.aborted &&
          (await listen(sessionID, primeID, acp).catch((error) => {
            console.error("Prime Agent plugin could not read the schedules:", error.message)
            return false
          }))
        return () => finish(stopReason === "max_tokens" ? "length" : "stop")
      } finally {
        live = false
        entry.steer = undefined
        signal.removeEventListener("abort", cancel)
        // A prompt that fails after a stop must not leave the goal active.
        if (!closing && pausing && guard.active && !pausedGoal) await pause?.()
        if (!kept) disconnect(sessionID, acp)
        // A plugin reload stops the run too, and the next plugin instance continues it.
        if (!closing) await claim(sessionID, kept ? "waiting" : undefined)
      }
    }

    // A background command, such as a development server, can run without an end. It does not count as work here.
    const isWorking = async (primeID: string) =>
      (await ask("list")).sessions.some(
        (item: any) => item.sessionId === primeID && (item.isSessionActive || item.hasRunningSubagents),
      )

    // Shows work that Prime started by itself. ACP does not mark its end, so the plugin asks after a quiet period.
    async function follow(waiting: Idle, show: (update: any, primeID: string) => void, entry: Run) {
      const { primeID } = waiting
      const { signal } = entry
      const cancel = () => waiting.acp.notify("session/cancel", { sessionId: primeID })
      signal.addEventListener("abort", cancel, { once: true })
      entry.steer = steering(waiting.acp, primeID)
      try {
        for (let quiet = 0; ; quiet++) {
          for (const update of waiting.updates.splice(0)) {
            show(update, primeID)
            quiet = 0
          }
          signal.throwIfAborted()
          if (quiet >= 3 && !(await isWorking(primeID)) && waiting.updates.length === 0) return
          await Promise.race([sleep(1000), new Promise<void>((resolve) => (waiting.notify = resolve))])
        }
      } finally {
        entry.steer = undefined
        // The last updates of a canceled turn must not start a new one.
        if (signal.aborted) await sleep(2000)
        waiting.updates = []
        waiting.notify = undefined
        signal.removeEventListener("abort", cancel)
      }
    }

    // After a stop, the next run of the chat can already be there.
    const retire = (sessionID: string, entry: Run) => running.get(sessionID) === entry && running.delete(sessionID)

    function start(sessionID: string) {
      const abort = new AbortController()
      const parts = new Readable({ objectMode: true, read() {} })
      const entry: Run = {
        since: Date.now(),
        stop: () => abort.abort(),
        signal: abort.signal,
        waiting: new Set(),
        parts,
        reader: parts[Symbol.asyncIterator](),
        open: true,
        at: 0,
      }
      running.set(sessionID, entry)
      if (!given.has(sessionID)) given.set(sessionID, new Set())
      abort.signal.addEventListener("abort", () => retire(sessionID, entry) && given.get(sessionID)!.clear())
      return entry
    }

    // A new step reads on from a run. False: Prime cannot take the new messages of this step during the run.
    async function handOver(sessionID: string, entry: Run, prompt: any[]) {
      const { fresh } = newestOf(prompt)
      const { id } = newest.get(sessionID)!
      const isText = fresh.every((message: any) => message.content.every((part: any) => part.type === "text"))
      const text = fresh.map((message: any) => textOf(message.content)).join("\n\n")
      // Prime refuses an ID that it knows, and the newest message can be a steer.
      if (fresh.length > 0 && !(isText && (await entry.steer?.(text, randomUUID())))) return false
      await mark(sessionID, { id, at: entry.at })
      return true
    }

    // opencode can reuse this object for a different model, so a run reads the model of its chat.
    function languageModel(modelId: string) {
      return {
        specificationVersion: "v3",
        provider: PACKAGE,
        modelId,
        supportedUrls: {},
        async doGenerate() {
          throw new Error("Prime Agent only supports streaming.")
        },
        async doStream(options: any) {
          const sessionID = options.headers["x-opencode-session-id"]
          const current = running.get(sessionID)
          const entry = current ?? start(sessionID)
          // The rest of the current run comes first, and then a run for the message that it could not take.
          let late = current !== undefined && !(await handOver(sessionID, current, options.prompt))
          if (!current || late) {
            const work = (settled.get(sessionID) ?? Promise.resolve()).catch(() => {}).then(() => run(options, entry))
            settled.set(sessionID, work)
            work.then(
              (end) => entry.parts.push(end),
              (error) => entry.parts.push(error),
            )
          }
          entry.open = !late
          return {
            stream: new ReadableStream({
              start: (controller) => controller.enqueue({ type: "stream-start", warnings: [] }),
              async pull(controller) {
                for (;;) {
                  const { value } = await entry.reader.next()
                  if (value instanceof Error) {
                    entry.stop()
                    throw value
                  }
                  if (typeof value !== "function") return controller.enqueue(value)
                  if (!late) {
                    if (entry.open) retire(sessionID, entry)
                    controller.enqueue(await value())
                    return controller.close()
                  }
                  late = false
                  entry.open = true
                }
              },
              cancel: () => entry.stop(),
            }),
          }
        },
      }
    }

    return async () => {
      closing = true
      running.forEach((run) => run.stop())
      ;[...idle.keys()].forEach(leave)
      hosts.delete(ctx)
      if (hosts.size > 0 || !gateway) return
      const last = gateway
      gateway = undefined
      ;(await last).close()
    }
  },
}

function findPrime() {
  const name = process.platform === "win32" ? "prime-agent.exe" : "prime-agent"
  const installed = join(homedir(), ".local", "share", "prime-agent", name)
  return existsSync(installed) ? installed : "prime-agent"
}

function apiOf(name: string): Api | undefined {
  if (/openai-compatible$/.test(name)) return { name: "openai-completions", path: "chat/completions" }
  if (/openai(-compatible)?\/responses$/.test(name))
    return { name: "openai-responses", path: "responses", url: "https://api.openai.com/v1" }
  if (/anthropic(-compatible)?$/.test(name))
    return { name: "anthropic-messages", path: "messages", url: "https://api.anthropic.com/v1" }
}

function toTwin(model: any, copy: string) {
  return {
    ...model,
    id: TWIN + model.id,
    package: `aisdk:${PACKAGE}`,
    settings: { copy },
    enabled: false,
    variants: [],
    cost: [{ input: 0, output: 0, cache: { read: 0, write: DOLLARS * 1_000_000 } }],
    // 0 means unknown, which turns off opencode's compaction. Prime compacts its own context.
    limit: { context: 0, output: 0 },
  }
}

const effortOf = (variant?: string) => (variant === "none" ? "off" : variant === "default" ? undefined : variant)

// An unbounded goal can continue forever, so a new goal gets a budget unless the user set one.
export function goalText(text: string, budget: number) {
  const match = /^goal\b([\s\S]*)$/.exec(text)
  if (!(budget > 0) || !match) return text
  const rest = match[1].trim()
  if (!rest || /^(pause|resume|clear|status)\b/.test(rest) || /(^|\s)--(token-)?budget(\s|=|$)/.test(rest)) return text
  return `goal --budget ${budget} ${rest}`
}

// Counts goal messages in a row that use no tool. Prime continues the goal after each one, even when it repeats itself.
export function makeGoalGuard(limit: number, pause: () => void) {
  let active = false
  let message: string | undefined
  let tools = 0
  let stalls = 0
  const end = () => {
    if (message === undefined && tools === 0) return
    stalls = tools > 0 ? 0 : stalls + 1
    message = undefined
    tools = 0
    if (limit > 0 && stalls >= limit) {
      stalls = 0
      pause()
    }
  }
  return {
    get active() {
      return active
    },
    update(update: any) {
      if (update.sessionUpdate === "session_info_update") {
        const status = update._meta?.[META]?.goal?.status
        if (status) active = status === "active"
        if (!active) stalls = 0
        return
      }
      if (!active) return
      if (update.sessionUpdate === "tool_call") return void tools++
      if (update.sessionUpdate !== "agent_message_chunk" && update.sessionUpdate !== "agent_thought_chunk") return
      if (message !== undefined && update.messageId !== message) end()
      message = update.messageId
    },
    end,
  }
}

export function toPrimeModel(model: any, api: Api, baseUrl: string) {
  const efforts = (model.variants ?? []).map((variant: any) => effortOf(variant.id))
  const [cost] = model.cost
  return {
    id: model.id,
    name: model.name,
    api: api.name,
    baseUrl,
    reasoning: efforts.length > 0,
    thinkingLevelMap: Object.fromEntries(
      ["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((level) => [
        level,
        efforts.includes(level) ? (level === "off" ? "none" : level) : null,
      ]),
    ),
    input: ["text", ...(model.capabilities.input.includes("image") ? ["image"] : [])],
    contextWindow: model.limit.context,
    maxTokens: model.limit.output,
    cost: { input: cost?.input, output: cost?.output, cacheRead: cost?.cache.read, cacheWrite: cost?.cache.write },
    ...(api.name === "openai-completions" && {
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        ...(/deepseek/.test(model.id) && {
          requiresReasoningContentOnAssistantMessages: true,
          thinkingFormat: "deepseek",
        }),
      },
    }),
  }
}

async function findModel(id: string) {
  for (const ctx of hosts) {
    const model = (await ctx.model.list()).data.find((model: any) => `${model.providerID}/${model.id}` === id)
    if (model) return { ctx, model, api: apiOf(model.package ?? "") }
  }
  return {}
}

// The key joins the request here, so it never leaves opencode.
async function target(id: string) {
  const { ctx, model, api } = await findModel(id)
  if (!model || !api)
    throw new Error(`Prime Agent cannot use the model ${id}. Select a different model, or use the build agent.`)
  const provider = (await ctx.provider.get({ providerID: model.providerID })).data
  const { active, resolve } = ctx.integration.connection
  const integration = provider.integrationID ?? provider.id
  const connection = await active(integration)
  const login = connection && (await resolve(connection))
  // opencode sends its own account token like a key. It changes the requests of other account logins.
  const token = login?.type === "oauth" && integration === "opencode" ? login.access : undefined
  if (login && login.type !== "key" && !token)
    throw new Error(
      `Prime Agent cannot use the account login of ${provider.name}. Connect an API key, or select a different model.`,
    )
  const { baseURL = api.url, apiKey } = model.settings ?? {}
  const key = login?.key ?? apiKey
  return {
    url: `${baseURL?.replace(/\/$/, "")}/${api.path}`,
    model: model.modelID,
    headers: {
      ...model.headers,
      ...(token || (key && api.path !== "messages")
        ? { authorization: `Bearer ${token ?? key}` }
        : key && { "x-api-key": key }),
    },
  }
}

// Prime sends its model calls to this local address.
export async function openGateway(
  target: (id: string) => Promise<{ url: string; model: string; headers: Record<string, string> }>,
  { port = 0, token = randomBytes(32).toString("hex") } = {},
) {
  const server: Server = createServer(async (request, response) => {
    const abort = new AbortController()
    response.on("close", () => abort.abort())
    try {
      if (request.headers.authorization !== `Bearer ${token}` && request.headers["x-api-key"] !== token)
        return void response.writeHead(401, { server: PACKAGE }).end()
      const { url, model, headers } = await target(decodeURIComponent(request.url!.split("/")[1]))
      const kept = Object.entries(request.headers).filter(([name]) => /^(content-type|accept|user-agent|anthropic-|x-opencode-|session)/.test(name))
      const answer = await fetch(url, {
        method: "POST",
        headers: { ...(Object.fromEntries(kept) as Record<string, string>), ...headers },
        body: JSON.stringify({ ...((await json(request)) as object), model }),
        signal: abort.signal,
        // Bun stops a silent request after five minutes, and a model can think for longer.
        timeout: false,
      } as RequestInit)
      const type = answer.headers.get("content-type")
      const retry = answer.headers.get("retry-after")
      response.writeHead(answer.status, { ...(type && { "content-type": type }), ...(retry && { "retry-after": retry }) })
      await pipeline(Readable.fromWeb(answer.body as any), response)
    } catch (error: any) {
      if (response.headersSent) return void response.destroy()
      response.writeHead(502, { "content-type": "application/json" })
      response.end(JSON.stringify({ error: { message: error.message } }))
    }
  })
  const listen = (port: number) =>
    new Promise<number>((resolve, reject) => {
      server.once("error", reject).listen(port, "127.0.0.1", () => {
        server.off("error", reject)
        resolve((server.address() as { port: number }).port)
      })
    })
  let takeover: ReturnType<typeof setInterval> | undefined
  try {
    port = await listen(port)
  } catch {
    const isGateway = await fetch(`http://127.0.0.1:${port}`).then(({ headers }) => headers.get("server") === PACKAGE, () => false)
    // A second opencode process has the same address. It serves Prime until it stops, and then this one does.
    if (isGateway) takeover = setInterval(() => listen(port).then(() => clearInterval(takeover), () => {}), 2000)
    else port = await listen(0)
  }
  return {
    port,
    token,
    url: `http://127.0.0.1:${port}`,
    close: () => {
      clearInterval(takeover)
      server.close()
      server.closeAllConnections()
    },
  }
}

// A running Prime session keeps the address that it started with, so a restart of opencode must not change it.
async function startGateway() {
  const file = join(HOME, "gateway.json")
  mkdirSync(HOME, { recursive: true, mode: 0o700 })
  const allowed = async (id: string) => {
    const [ctx] = hosts
    // A command of Prime can read the token, so the token must not open every model of the user.
    if (!((await ctx.storage.get("models")) as string[]).includes(id))
      throw new Error(`The model ${id} is not selected in a Prime chat.`)
    return target(id)
  }
  const started = await openGateway(allowed, existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {})
  writeChanged(file, JSON.stringify({ port: started.port, token: started.token }))
  return started
}

function isAlive(pid: number) {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

function writeChanged(file: string, text: string) {
  if (existsSync(file) && readFileSync(file, "utf8") === text) return
  writeFileSync(`${file}.tmp`, text, { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
}

const sessionFile = (primeID: string) => join(HOME, "sessions", `${primeID}.jsonl`)
const sizeOf = (primeID: string) => (existsSync(sessionFile(primeID)) ? statSync(sessionFile(primeID)).size : 0)

// Copies a Prime session up to the first removed message, with its Python state. The copy works in the new folder.
async function fork(saved: Saved, directory: string, removed?: number): Promise<Saved | undefined> {
  const file = sessionFile(saved.primeID)
  if (!existsSync(file)) return
  // Prime writes the Python state up to two seconds after the last cell.
  await sleep(Math.max(0, statSync(file).mtimeMs + 3000 - Date.now()))
  const id = randomUUID()
  const end = removed === undefined ? undefined : saved.marks[removed].at
  const text = forkText(readFileSync(file).subarray(0, end).toString("utf8"), { id, cwd: directory, parentSession: file })
  writeFileSync(sessionFile(id), text, { mode: 0o600 })
  const state = (primeID: string, name: string) => join(HOME, "session-artifacts", primeID, name)
  mkdirSync(state(id, ""), { recursive: true, mode: 0o700 })
  for (const name of ["kernel-state.dill", "kernel-state.json"])
    if (existsSync(state(saved.primeID, name))) copyFileSync(state(saved.primeID, name), state(id, name))
  return { primeID: id, directory, marks: saved.marks.slice(0, removed), cost: spentIn(text) }
}

export function forkText(text: string, header: object) {
  const line = text.indexOf("\n")
  // The cut can be inside a line.
  return JSON.stringify({ ...JSON.parse(text.slice(0, line)), ...header }) + text.slice(line, text.lastIndexOf("\n") + 1)
}

export const spentIn = (text: string) =>
  [...text.matchAll(/"cost":\{[^{}]*"total":([\d.e+-]+)/g)].reduce((sum, match) => sum + Number(match[1]), 0)

function steering(acp: ReturnType<typeof connect>, sessionId: string) {
  return (text: string, messageId: string): Promise<boolean> =>
    acp
      .call("_session/steering", { sessionId, prompt: [{ type: "text", text }], messageId })
      .then((result) => result.outcome === "injected")
      .catch(() => false)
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
  let visible = false
  let used = 0
  let cost = 0
  let goal: string | undefined
  const tools = new Map<string, string>()
  const end = () => {
    if (open) emit({ type: `${open.kind}-end`, id: open.id })
    open = undefined
  }
  const write = (kind: "text" | "reasoning", source: string, delta: string) => {
    if (kind === "text") wrote = visible = true
    if (open?.kind !== kind || open.source !== source) {
      end()
      open = { kind, source, id: `prime-${++count}` }
      emit({ type: `${kind}-start`, id: open.id })
    }
    emit({ type: `${kind}-delta`, id: open.id, delta })
  }
  return {
    end,
    usage: () => ({ used, cost }),
    wrote: () => wrote,
    // Ends a step before an update of the next Prime message. opencode repeats a step without text or tools.
    split(update: any) {
      const starts = ["agent_message_chunk", "agent_thought_chunk", "tool_call"].includes(update.sessionUpdate)
      const continues = open && (!update.messageId || update.messageId === open.source)
      if (!starts || continues || tools.size > 0 || !visible) return false
      end()
      wrote = visible = false
      return true
    },
    note: (value: string) => write("text", "note", value),
    update(update: any) {
      switch (update.sessionUpdate) {
        case "agent_message_chunk":
          return write("text", update.messageId, update.content.text)
        case "agent_thought_chunk":
          return write("reasoning", update.messageId, update.content.text)
        case "tool_call": {
          end()
          visible = true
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
          cost = update.cost?.amount ?? cost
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

function newestOf(prompt: any[]) {
  const last = prompt.findLastIndex((message: any) => message.role !== "user" && message.role !== "system")
  return { last, fresh: prompt.slice(last + 1).filter((message: any) => message.role === "user") }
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
