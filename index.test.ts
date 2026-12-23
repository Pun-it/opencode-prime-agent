import assert from "node:assert/strict"
import { createServer } from "node:http"
import { json } from "node:stream/consumers"
import { test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { forkText, goalText, makeConverter, makeGoalGuard, openGateway, spentIn } from "./index.ts"

test("a Prime turn becomes balanced fragments and settled tool calls", () => {
  const parts: any[] = []
  const convert = makeConverter((part) => parts.push(part))
  const text = (messageId: string, value: string) =>
    convert.update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: value } })
  text("m1", "a")
  text("m1", "b")
  convert.update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Python cell", rawInput: { code: "1" } })
  convert.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress", content: [] })
  const done = { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed" }
  convert.update({ ...done, content: [{ type: "content", content: { type: "text", text: "boom" } }] })
  convert.update(done) // a second result for one call would crash the opencode session step
  text("m1", "c") // the same message continues after the tool, so it needs a new fragment id
  convert.update({ sessionUpdate: "usage_update", used: 42, cost: { amount: 0.5, currency: "USD" } })
  convert.update({ sessionUpdate: "usage_update", used: 43 })
  convert.end()

  assert.deepEqual(
    parts.map((part) => part.type),
    ["text-start", "text-delta", "text-delta", "text-end", "tool-call", "tool-result", "text-start", "text-delta", "text-end"],
  )
  assert.notEqual(parts[0].id, parts[6].id)
  assert.equal(parts[4].toolName, "python_cell")
  assert.deepEqual(parts[5].result, { type: "error", value: "boom" })
  assert.deepEqual(convert.usage(), { used: 43, cost: 0.5 })
})

test("a goal shows only when its status changes", () => {
  const parts: any[] = []
  const convert = makeConverter((part) => parts.push(part))
  for (const [status, tokensUsed] of [["active", 0], ["active", 9], ["complete", 20]] as const)
    convert.update({
      sessionUpdate: "session_info_update",
      _meta: { "ai.primeintellect.prime-agent": { goal: { status, tokensUsed, objective: "x" } } },
    })
  assert.equal(parts.filter((part) => part.type === "text-delta").length, 2)
})

test("the gateway adds the real key and the real model name, and refuses other callers", async () => {
  const seen: any[] = []
  const provider = createServer(async (request, response) => {
    seen.push({ headers: request.headers, body: await json(request) })
    response.writeHead(429, { "content-type": "text/plain", "retry-after": "7" }).end("slow down")
  })
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve))
  const url = `http://127.0.0.1:${(provider.address() as any).port}/v1/chat/completions`
  const target = async (id: string) => ({ url, model: `real-${id}`, headers: { authorization: "Bearer real-key" } })
  const gateway = await openGateway(target)
  const call = (token: string) =>
    fetch(`${gateway.url}/${encodeURIComponent("go/fast")}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "x-opencode-session": "s1" },
      body: JSON.stringify({ model: "fast", messages: [] }),
    })

  assert.equal((await call("wrong")).status, 401)
  assert.equal(seen.length, 0)
  const answer = await call(gateway.token)
  assert.deepEqual([answer.status, answer.headers.get("retry-after"), await answer.text()], [429, "7", "slow down"])
  assert.equal(seen[0].headers.authorization, "Bearer real-key")
  assert.equal(seen[0].headers["x-opencode-session"], "s1")
  assert.deepEqual(seen[0].body, { model: "real-go/fast", messages: [] })

  // A second opencode process takes the address over when the first one stops.
  const second = await openGateway(target, gateway)
  assert.equal(second.url, gateway.url)
  gateway.close()
  let status = 0
  for (let tries = 0; tries < 20 && status !== 429; tries++) {
    await sleep(250)
    status = await call(gateway.token).then((next) => next.status, () => 0)
  }
  assert.equal(status, 429)
  second.close()
  provider.close()
})

test("a copied session gets a new header, drops a half line, and knows its cost", () => {
  const usage = (total: number) => `{"usage":{"input":1,"cost":{"input":0.1,"output":0,"total":${total}}}}\n`
  const text = `{"type":"session","id":"old","cwd":"/a"}\n${usage(0.25)}${usage(1e-7)}{"half":`
  const copy = forkText(text, { id: "new", cwd: "/b" })
  assert.deepEqual(JSON.parse(copy.split("\n")[0]), { type: "session", id: "new", cwd: "/b" })
  assert.ok(copy.endsWith("}}}\n"))
  assert.equal(spentIn(copy), 0.25 + 1e-7)
})

test("a new goal gets a budget unless it has one or is a control command", () => {
  assert.equal(goalText("goal ship the release", 200000), "goal --budget 200000 ship the release")
  assert.equal(goalText("goal --budget 5 ship the release", 200000), "goal --budget 5 ship the release")
  assert.equal(goalText("goal --token-budget=5 ship it", 200000), "goal --token-budget=5 ship it")
  assert.equal(goalText("goal pause", 200000), "goal pause")
  assert.equal(goalText("goal", 200000), "goal")
  assert.equal(goalText("goal ship it", 0), "goal ship it")
  assert.equal(goalText("hello", 200000), "hello")
})

test("a goal that writes without a tool pauses after the limit", () => {
  let paused = 0
  const guard = makeGoalGuard(3, () => paused++)
  const goal = (status: string) => ({
    sessionUpdate: "session_info_update",
    _meta: { "ai.primeintellect.prime-agent": { goal: { status, tokensUsed: 0, objective: "x" } } },
  })
  const text = (messageId: string, value = "blocked") =>
    guard.update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: value } })

  guard.update(goal("active"))
  for (const id of ["a", "b", "c"]) text(id)
  guard.end()
  assert.equal(paused, 1)

  // A tool call is progress.
  text("d")
  guard.update({ sessionUpdate: "tool_call", toolCallId: "t", title: "bash" })
  text("e")
  text("f")
  guard.end()
  assert.equal(paused, 1)

  // A finished goal is not paused.
  guard.update(goal("complete"))
  for (const id of ["g", "h", "i"]) text(id)
  guard.end()
  assert.equal(paused, 1)
})

test("a step ends only before the next Prime message", () => {
  const convert = makeConverter(() => {})
  const text = (messageId: string) => ({ sessionUpdate: "agent_message_chunk", messageId, content: { text: "x" } })
  const tool = { sessionUpdate: "tool_call", toolCallId: "t", title: "bash" }
  const done = { sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" }
  const splits = [
    { ...text("a"), sessionUpdate: "agent_thought_chunk" },
    text("a"),
    text("a"),
    tool,
    tool,
    done,
    { sessionUpdate: "usage_update", used: 1 },
    text("b"),
    text("c"),
  ].map((update) => {
    const split = convert.split(update)
    convert.update(update)
    return split
  })
  assert.deepEqual(splits, [false, false, false, false, false, false, false, true, true])
})
