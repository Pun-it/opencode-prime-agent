import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { makeConverter, writeLogin } from "./index.ts"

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
  convert.update({ sessionUpdate: "usage_update", used: 42 })
  convert.end()

  assert.deepEqual(
    parts.map((part) => part.type),
    ["text-start", "text-delta", "text-delta", "text-end", "tool-call", "tool-result", "text-start", "text-delta", "text-end"],
  )
  assert.notEqual(parts[0].id, parts[6].id)
  assert.equal(parts[4].toolName, "python_cell")
  assert.deepEqual(parts[5].result, { type: "error", value: "boom" })
  assert.equal(convert.used(), 42)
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

test("the Go login reaches Prime without a change to other logins or to the user's own", () => {
  const folder = mkdtempSync(join(tmpdir(), "prime-login-"))
  process.env.PRIME_AGENT_CODING_AGENT_DIR = folder
  const file = join(folder, "auth.json")
  const read = () => JSON.parse(readFileSync(file, "utf8"))
  const sha = (text: string) => createHash("sha256").update(text).digest("hex")
  const other = { type: "oauth", access: "a", refresh: "r", expires: 1 }

  writeFileSync(file, JSON.stringify({ anthropic: other }))
  assert.equal(writeLogin("one"), true)
  assert.deepEqual(read(), { anthropic: other, "opencode-go": { type: "api_key", key: "one" } })
  assert.equal(writeLogin("one", sha("one")), false)
  assert.equal(writeLogin("two", sha("one")), true)
  assert.equal(read()["opencode-go"].key, "two")
  assert.equal(writeLogin("three", sha("one")), false)
  assert.equal(read()["opencode-go"].key, "two")

  mkdirSync(`${file}.lock`)
  assert.throws(() => writeLogin("four", sha("two")), /EEXIST/)
  rmdirSync(`${file}.lock`)
  writeFileSync(file, '{ "x": secret }')
  assert.throws(() => writeLogin("four", sha("two")), (error: Error) => !error.message.includes("secret"))
  assert.equal(readFileSync(file, "utf8"), '{ "x": secret }')
  assert.deepEqual(readdirSync(folder), ["auth.json"])
  rmSync(folder, { recursive: true })
})
