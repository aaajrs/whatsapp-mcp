import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import JSON5 from "json5"

const root = fileURLToPath(new URL("..", import.meta.url))
const [read, write, voice, privateChat] = ["1001@g.us", "1002@g.us", "1003@g.us", "1004@g.us"]

async function localWorker(t, secret) {
  const directory = await mkdtemp(join(tmpdir(), "whatsapp-scoped-"))
  const config = JSON5.parse(await readFile(join(root, "wrangler.jsonc"), "utf8"))
  config.main = join(directory, "worker.ts")
  config.vars = { ...config.vars, AUTH_MODE: "both" }
  const configPath = join(directory, "wrangler.json")
  await writeFile(configPath, JSON.stringify(config))
  await writeFile(join(directory, ".dev.vars"), "SECRET=" + secret + "\n", { mode: 0o600 })
  await writeFile(
    config.main,
    `
    import { WhatsAppAccount as Account } from ${JSON.stringify(join(root, "src/index.ts"))}
    export { default } from ${JSON.stringify(join(root, "src/index.ts"))}
    export class WhatsAppAccount extends Account {
      constructor(ctx, env) {
        super(ctx, env)
        for (const chat of ${JSON.stringify([read, write, voice, privateChat])}) {
          ctx.storage.sql.exec("INSERT OR IGNORE INTO chats (jid) VALUES (?)", chat)
          ctx.storage.sql.exec(
            "INSERT OR IGNORE INTO messages (chat_jid, id, from_me, sent_at, kind, text) VALUES (?, ?, 0, 1, 'text', ?)",
            chat, "same-id", chat === "${privateChat}" ? "fixture private" : "fixture permitted"
          )
        }
      }
      async send({ to }) { return { chatJid: to, id: "synthetic-send", deduplicated: false } }
      connectedSocket() {
        return {
          async sendMessage(to, content) {
            if (to !== "${write}" || new TextDecoder().decode(content.document) !== "fixture" ||
                content.fileName !== "test.txt" || content.mimetype !== "text/plain" ||
                content.caption !== "Synthetic caption") throw new Error("Unexpected document")
            return { key: { id: "synthetic-file" } }
          }
        }
      }
      async transcribeGrantedChat(chat, id) { return { chat, message_id: id, transcript: "synthetic transcript" } }
    }
  `,
  )
  const child = spawn(
    join(root, "node_modules/.bin/wrangler"),
    [
      "dev",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      "0",
      "--config",
      configPath,
      "--persist-to",
      directory,
      "--show-interactive-dev-session",
      "false",
    ],
    {
      cwd: root,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "true" },
    },
  )
  const closed = new Promise((resolve) => child.once("close", resolve))
  t.after(async () => {
    if (child.exitCode === null) process.kill(-child.pid, "SIGTERM")
    await closed
    await rm(directory, { recursive: true, force: true })
  })
  return new Promise((resolve, reject) => {
    let output = ""
    function receive(bytes) {
      output += bytes.toString()
      const listen = /Ready on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)
      if (listen) resolve(listen[1])
    }
    child.stdout.on("data", receive)
    child.stderr.on("data", receive)
    child.on("error", reject)
    child.on("exit", () => reject(new Error(output.replaceAll(secret, "[fixture secret]"))))
  })
}

test(
  "scoped OAuth consent, per-chat tool checks and revocation",
  {
    skip: process.env.RUN_OFFLINE_WORKERD !== "1",
    timeout: 45_000,
  },
  async (t) => {
    const secret = randomBytes(24).toString("hex")
    const origin = await localWorker(t, secret)
    const accountPath = "/accounts/personal"
    const scopedPath = accountPath + "/scoped"
    const resource = origin + scopedPath + "/mcp"
    let cookie = ""

    async function postForm(url, fields) {
      const result = await fetch(url, {
        method: "POST",
        body: new URLSearchParams(fields),
        redirect: "manual",
        headers: { cookie, origin },
      })
      cookie += result.headers
        .getSetCookie()
        .map((header) => "; " + header.split(";")[0])
        .join("")
      return result
    }
    async function mcp(path, token, method, params = {}) {
      const response = await fetch(origin + path, {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      })
      if (response.status !== 200) return { status: response.status }
      const text = await response.text()
      const data = text.startsWith("{") ? text : /^data: (.+)$/m.exec(text)?.[1]
      return JSON.parse(data)
    }
    async function call(token, name, args) {
      return mcp(scopedPath + "/mcp", token, "tools/call", { name, arguments: args })
    }
    function body(result) {
      return JSON.parse(result.result.content[0].text)
    }
    function denied(result) {
      assert.ok(result.error || result.result?.isError, JSON.stringify(result))
    }

    const metadata = await fetch(
      origin + "/.well-known/oauth-protected-resource" + scopedPath + "/mcp",
    ).then((response) => response.json())
    assert.equal(metadata.resource, resource)
    const issuer = await fetch(
      origin + "/.well-known/oauth-authorization-server" + scopedPath,
    ).then((response) => response.json())
    assert.equal(issuer.issuer, origin + scopedPath)
    const redirect = "http://127.0.0.1:9990/callback"
    const registration = await fetch(issuer.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Scoped MCP fixture",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
      }),
    })
    assert.equal(registration.status, 201)
    const { client_id } = await registration.json()
    async function begin(endpoint, audience, scope) {
      const verifier = randomBytes(48).toString("base64url")
      const auth = new URL(endpoint.authorization_endpoint)
      auth.search = new URLSearchParams({
        client_id,
        redirect_uri: redirect,
        response_type: "code",
        resource: audience,
        scope,
        code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      })
      if (!cookie)
        assert.equal(
          (
            await postForm(origin + accountPath + "/login", {
              secret,
              next: auth.pathname + auth.search,
            })
          ).status,
          303,
        )
      const consent = await fetch(auth, { headers: { cookie } })
      const markup = await consent.text()
      cookie += consent.headers
        .getSetCookie()
        .map((header) => "; " + header.split(";")[0])
        .join("")
      const handle = /name="handle" value="([^"]+)"/.exec(markup)?.[1]
      assert.ok(handle)
      return {
        auth,
        handle,
        markup,
        async approve(choices) {
          const approved = await postForm(auth, { decision: "approve", handle, ...choices })
          assert.equal(approved.status, 302)
          const code = new URL(approved.headers.get("location")).searchParams.get("code")
          assert.ok(code)
          const exchange = await postForm(endpoint.token_endpoint, {
            grant_type: "authorization_code",
            code,
            code_verifier: verifier,
            client_id,
            redirect_uri: redirect,
            resource: audience,
          })
          assert.equal(exchange.status, 200)
          return exchange.json()
        },
      }
    }

    const { auth, handle, markup, approve } = await begin(issuer, resource, "whatsapp:chats")
    assert.match(markup, /name="chat:1001@g.us"/)
    assert.equal(
      (await postForm(auth, { decision: "approve", handle, "chat:9999@g.us": "read_only" })).status,
      400,
    )
    assert.equal((await postForm(auth, { decision: "approve", handle })).status, 400)
    const { access_token: token, refresh_token } = await approve({
      ["chat:" + read]: "read_only",
      ["chat:" + write]: "read_write",
      ["chat:" + voice]: "read_transcribe",
    })
    assert.ok(token)
    assert.equal((await mcp(accountPath + "/mcp", token, "tools/list")).status, 401)
    assert.equal((await mcp("/accounts/other/scoped/mcp", token, "tools/list")).status, 401)
    assert.equal((await mcp(scopedPath + "/mcp", secret, "tools/list")).status, 401)
    assert.ok((await mcp(accountPath + "/mcp", secret, "tools/list")).result)
    const fullIssuer = await fetch(
      origin + "/.well-known/oauth-authorization-server" + accountPath,
    ).then((response) => response.json())
    const full = await begin(fullIssuer, origin + accountPath + "/mcp", "whatsapp")
    const { access_token: ownerToken } = await full.approve({})
    assert.equal((await mcp(scopedPath + "/mcp", ownerToken, "tools/list")).status, 401)
    const ownerTools = await mcp(accountPath + "/mcp", ownerToken, "tools/list")
    assert.ok(ownerTools.result.tools.some(({ name }) => name === "send_file"))
    const ownerTranscript = await mcp(accountPath + "/mcp", ownerToken, "tools/call", {
      name: "transcribe_audio",
      arguments: { chat: privateChat, message_id: "same-id" },
    })
    assert.equal(body(ownerTranscript).transcript, "synthetic transcript")
    const inventory = await mcp(scopedPath + "/mcp", token, "tools/list")
    assert.deepEqual(inventory.result.tools.map(({ name }) => name).sort(), [
      "get_message_context",
      "get_messages",
      "list_chats",
      "search_messages",
      "send_file",
      "send_message",
      "transcribe_audio",
    ])
    const chats = body(await call(token, "list_chats", {})).chats
    assert.deepEqual(chats.map(({ jid }) => jid).sort(), [read, write, voice])
    assert.equal(
      body(await call(token, "get_messages", { chat: read })).messages[0].text,
      "fixture permitted",
    )
    assert.equal(
      body(await call(token, "search_messages", { chat: read, query: "fixture" })).results.length,
      1,
    )
    assert.equal(
      body(await call(token, "send_message", { to: write, text: "fixture" })).chatJid,
      write,
    )
    const fileTool = inventory.result.tools.find(({ name }) => name === "send_file")
    assert.deepEqual(fileTool._meta["openai/fileParams"], ["file"])
    const attachment = {
      file_name: "test.txt",
      mime_type: "text/plain",
      content_base64: Buffer.from("fixture").toString("base64"),
      caption: "Synthetic caption",
    }
    assert.deepEqual(body(await call(token, "send_file", { to: write, ...attachment })), {
      chatJid: write,
      id: "synthetic-file",
      deduplicated: false,
    })
    assert.equal(
      body(await call(token, "send_file", { to: write, ...attachment })).deduplicated,
      true,
    )
    for (const to of [read, voice, privateChat]) {
      denied(await call(token, "send_file", { to, ...attachment }))
    }
    assert.equal(
      body(await call(token, "transcribe_audio", { chat: voice, message_id: "same-id" })).chat,
      voice,
    )
    denied(await call(token, "get_messages", { chat: privateChat }))
    denied(await call(token, "get_message_context", { chat: privateChat, message_id: "same-id" }))
    denied(await call(token, "search_messages", { query: "fixture" }))
    denied(await call(token, "send_message", { to: read, text: "fixture" }))
    denied(await call(token, "send_message", { to: voice, text: "fixture" }))
    denied(await call(token, "transcribe_audio", { chat: write, message_id: "same-id" }))
    denied(await call(token, "transcribe_audio", { chat: privateChat, message_id: "same-id" }))

    const grantsUrl = origin + scopedPath + "/grants"
    const grants = await fetch(grantsUrl, { headers: { cookie } }).then((response) =>
      response.text(),
    )
    const grant = /name="grant" value="([^"]+)"/.exec(grants)?.[1]
    assert.ok(grant)

    const second = await begin(issuer, resource, "whatsapp:chats")
    const { access_token: secondToken } = await second.approve({
      ["chat:" + privateChat]: "read_only",
    })
    const secondTools = await mcp(scopedPath + "/mcp", secondToken, "tools/list")
    assert.deepEqual(secondTools.result.tools.map(({ name }) => name).sort(), [
      "get_message_context",
      "get_messages",
      "list_chats",
      "search_messages",
    ])
    denied(await call(secondToken, "get_messages", { chat: read }))

    assert.ok(refresh_token)
    const refresh = await postForm(issuer.token_endpoint, {
      grant_type: "refresh_token",
      refresh_token,
      client_id,
      resource,
    })
    assert.equal(refresh.status, 200)
    const { access_token: refreshed } = await refresh.json()
    denied(await call(refreshed, "get_messages", { chat: privateChat }))
    assert.equal(body(await call(refreshed, "list_chats", {})).chats.length, 3)

    assert.equal((await postForm(grantsUrl, { grant })).status, 303)
    assert.equal((await mcp(scopedPath + "/mcp", refreshed, "tools/list")).status, 401)
    assert.equal(body(await call(secondToken, "list_chats", {})).chats[0].jid, privateChat)
  },
)
