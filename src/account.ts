// One Durable Object per WhatsApp account. An open outbound WebSocket pins it for
// at most 15 minutes and an idle object is evicted after 70-140s, so a 30s alarm
// keeps it in memory and rebuilds the socket after evictions and deploys.
import {
  createAuthenticationState,
  DisconnectReason,
  type HostConnectionUpdate,
} from "@oxidezap/baileyrs/host"
import { isBoom } from "@oxidezap/baileyrs/lib/Utils/boom.js"
import { jidNormalizedUser } from "@oxidezap/baileyrs/lib/WABinary/jid-utils.js"
import { BufferRuntime } from "@oxidezap/baileyrs/lib/Runtime/buffer.js"
import { DurableObject } from "cloudflare:workers"
import { renderSVG } from "uqr"
import { z } from "zod"

import {
  Archive,
  type ArchivedMessage,
  type ArchiveStats,
  type ChatListQuery,
  type ChatSummary,
  type MessageQuery,
  type Match,
  type SearchHit,
  type SearchQuery,
} from "./store/archive"
import { durableKvStore } from "./store/durable-kv"
import type { Identity } from "./store/names"
import { fetchWaWebVersion } from "./wa-version"
import { type ContactName, removeContact, resolveAddress, saveContact } from "./whatsapp/contacts"
import { decodeRaw, type KeyedMessage } from "./whatsapp/raw"
import { readScopedMedia, type MediaPolicy, type MediaPurpose } from "./whatsapp/media-read"
import { parseMediaPolicy } from "./whatsapp/media-policy"
import { reserveMediaAttempt } from "./whatsapp/media-budget"
import { MediaDownloadError } from "./whatsapp/bounded-http"
import { captureRecruitmentTest } from "./whatsapp/recruitment-test"
import { captureRecruitmentIntake } from "./whatsapp/recruitment-intake"
import { RecruitmentEvents, EventError, type EventAuthority } from "./mcp/recruitment-events"
import { recruitmentEventAccess } from "./auth/oauth"
import { makeSocket, type Socket } from "./whatsapp/socket"
import { type FileUpload, loadFileUpload } from "./whatsapp/upload"
import { refreshGroupNames, syncArchive } from "./whatsapp/sync"
import "./wasm"

const HEARTBEAT_MS = 30_000
const WANTS_CONNECTION = "wants_connection"
const IMPLICIT_DEDUP_SECONDS = 120
const EXPLICIT_DEDUP_SECONDS = 24 * 60 * 60
const HISTORY_WAIT_MS = 20_000
const GROUPS_REFRESHED_AT = "groups_refreshed_at"
const GROUP_REFRESH_MS = 6 * 60 * 60 * 1000
// The phone sends history in batches; a pause this long means it is done or stalled.
const HISTORY_IDLE_MS = 45_000

// The library types USync results as `unknown`.
const AboutResult = z.object({ status: z.object({ status: z.string().nullish() }) })

export type ConnectionState = "idle" | "connecting" | "pairing" | "open" | "closed" | "logged_out"

export interface HistorySync {
  readonly active: boolean
  readonly progress: number | null
}

export interface AccountStatus {
  readonly state: ConnectionState
  readonly me: string | null
  readonly myName: string | null
  readonly qrSvg: string | null
  readonly lastError: string | null
  readonly startedAt: number
  readonly history: HistorySync
}

export interface Overview extends AccountStatus {
  readonly archive: ArchiveStats
}

export interface SendRequest {
  readonly to: string
  readonly text: string
  readonly replyTo?: string | undefined
  readonly mentions?: readonly string[] | undefined
  readonly idempotencyKey?: string | undefined
}

export interface SendResult {
  readonly chatJid: string
  readonly id: string
  readonly deduplicated: boolean
}

export interface NumberCheck {
  readonly phone: string
  readonly onWhatsApp: boolean
  readonly jid: string | null
}

export interface GroupInfo {
  readonly jid: string
  readonly subject: string
  readonly description: string | null
  readonly owner: string | null
  readonly createdAt: number | null
  readonly size: number
  readonly announceOnly: boolean
  readonly restricted: boolean
  readonly participants: readonly {
    readonly jid: string
    readonly name: string | null
    readonly phone: string | null
    readonly admin: "admin" | "superadmin" | null
  }[]
}

export interface Profile {
  readonly jid: string
  readonly name: string | null
  readonly phone: string | null
  readonly aliases: readonly string[]
  readonly about: string | null
  readonly pictureUrl: string | null
}

async function digest(parts: readonly string[]): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(parts.join("\u0000")),
  )
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

function encodeMediaBase64(data: Uint8Array): string {
  let binary = ""
  for (const byte of data) binary += String.fromCharCode(byte)
  return btoa(binary)
}

export class WhatsAppAccount extends DurableObject<Env> {
  private readonly store = durableKvStore(this.ctx.storage)
  private readonly archive = new Archive(this.ctx.storage)
  private readonly recruitmentEvents = new RecruitmentEvents(this.ctx.storage, {
    runtime: () => ({
      rawPolicy: this.env.RECRUITMENT_INTAKE_POLICY_JSON,
      accountJid: this.status().me,
      connected: this.state === "open",
    }),
    authorized: (authority) => recruitmentEventAccess(this.env, authority),
  })
  private socket: Socket | null = null
  private opening: Promise<void> | null = null
  private state: ConnectionState = "idle"
  private qrSvg: string | null = null
  private lastError: string | null = null
  private readonly startedAt = Date.now()
  private readonly historyWaiters = new Map<string, () => void>()
  private historyProgress: number | null = null
  private historyBatchAt = 0

  async start(): Promise<AccountStatus> {
    await this.ctx.storage.put(WANTS_CONNECTION, true)
    await this.keepAlive()
    return this.status()
  }

  async logout(): Promise<AccountStatus> {
    await this.ctx.storage.put(WANTS_CONNECTION, false)
    await this.ctx.storage.deleteAlarm()
    // Unlinking needs a paired session; while still pairing only the socket goes.
    if (this.socket?.user) await this.socket.logout()
    else await this.socket?.end(undefined)
    this.forgetDevice()
    return this.status()
  }

  status(): AccountStatus {
    const user = this.socket?.user
    return {
      state: this.state,
      me: user?.id ? jidNormalizedUser(user.id) : null,
      myName: user?.name || null,
      qrSvg: this.state === "pairing" ? this.qrSvg : null,
      lastError: this.lastError,
      startedAt: this.startedAt,
      history: {
        active: Date.now() - this.historyBatchAt < HISTORY_IDLE_MS && this.historyProgress !== 100,
        progress: this.historyProgress,
      },
    }
  }

  // Also wakes a connection that should be up, instead of waiting for the next alarm.
  async overview(): Promise<Overview> {
    if (this.state === "idle" && (await this.ctx.storage.get<boolean>(WANTS_CONNECTION))) {
      void this.keepAlive()
    }
    return { ...this.status(), archive: this.archive.stats() }
  }

  async alarm(): Promise<void> {
    if (await this.ctx.storage.get<boolean>(WANTS_CONNECTION)) await this.keepAlive()
    await this.recruitmentEvents.flush().catch(() => {
      console.warn("recruitment notification retry unavailable")
    })
  }

  async recruitmentEventRequest(method: string, authority: EventAuthority, params: unknown) {
    try {
      if (method === "events/subscribe")
        return { ok: true, result: await this.recruitmentEvents.subscribe(authority, params) }
      if (method === "events/unsubscribe")
        return { ok: true, result: await this.recruitmentEvents.unsubscribe(authority, params) }
      if (method === "test")
        return { ok: true, result: await this.recruitmentEvents.test(authority) }
      if (method === "status") return { ok: true, result: this.recruitmentEvents.status() }
      throw new EventError(-32601, "unknown_method")
    } catch (error) {
      return {
        ok: false,
        code: error instanceof EventError ? error.code : -32015,
        reason: error instanceof EventError ? error.reason : "request_failed",
      }
    }
  }

  recruitmentNotificationStatus() {
    return this.recruitmentEvents.status()
  }

  // Serialize bounded downloads across callers sharing this account.
  private mediaReadInFlight = false

  async readMessageMedia(chat: string, messageId: string) {
    const policy = parseMediaPolicy(this.env.MEDIA_POLICY_JSON)
    if (!policy) throw new Error("MEDIA_DISABLED")
    const result = await this.downloadApprovedMedia(policy, this.resolveChat(chat), messageId)
    const { mimetype } = result
    if (mimetype === "audio/ogg") throw new Error("UNSUPPORTED_TYPE")
    return {
      chat: result.chat,
      message_id: result.message_id,
      mimetype,
      source: result.source,
      bytes: result.data.byteLength,
      base64: encodeMediaBase64(result.data),
    }
  }

  async transcribeAudio(chat: string, messageId: string) {
    return this.transcribeGrantedChat(this.resolveChat(chat), messageId)
  }

  async transcribeGrantedChat(chat: string, messageId: string) {
    const jid = this.chatTarget(chat, true)
    const phone = this.archive.phoneJidOf(jid)
    return this.transcribeApprovedAudio(
      {
        groupJid: jid,
        ownerJids: [],
        chatAliases: phone ? [phone] : [],
        maxBytes: 2 * 1024 * 1024,
        notBefore: 0,
      },
      jid,
      messageId,
      "delegated-voice",
    )
  }

  private async transcribeApprovedAudio(
    policy: MediaPolicy,
    jid: string,
    messageId: string,
    purpose: MediaPurpose,
  ) {
    const ai = this.env.AI
    if (!ai) throw new Error("TRANSCRIPTION_DISABLED")
    const { data } = await this.downloadApprovedMedia(policy, jid, messageId, purpose)
    let transcript: string
    try {
      const result = await ai.run("@cf/openai/whisper-large-v3-turbo", {
        audio: encodeMediaBase64(data),
        vad_filter: true,
      })
      transcript = result.text.trim()
    } catch {
      throw new Error("TRANSCRIPTION_FAILED")
    }
    if (this.archive.getMessage(jid, messageId)?.deleted !== false)
      throw new Error("MEDIA_UNAVAILABLE")
    return { chat: jid, message_id: messageId, transcript }
  }

  private async downloadApprovedMedia(
    policy: MediaPolicy,
    jid: string,
    messageId: string,
    purpose: MediaPurpose = "attachment",
  ) {
    if (this.mediaReadInFlight) throw new Error("MEDIA_BUSY")
    this.mediaReadInFlight = true
    try {
      if (jid !== policy.groupJid) throw new Error("OUT_OF_SCOPE")
      const record = this.archive.getMessage(jid, messageId)
      if (!record || record.deleted || (purpose !== "delegated-voice" && !record.fromMe))
        throw new Error("MEDIA_UNAVAILABLE")
      const raw = this.rawMessage(jid, messageId)
      return await readScopedMedia(
        policy,
        { chat: jid, message_id: messageId },
        record,
        raw,
        async (directPath, maxEncryptedBytes) => {
          if (this.state !== "open") throw new MediaDownloadError("MEDIA_SOCKET_UNAVAILABLE")
          const socket = this.connectedSocket()
          try {
            reserveMediaAttempt(this.ctx.storage)
          } catch (error) {
            throw new MediaDownloadError(
              error instanceof Error && error.message === "MEDIA_RATE_LIMITED"
                ? "MEDIA_RATE_LIMITED"
                : "MEDIA_BUDGET_UNAVAILABLE",
            )
          }
          // The bridge requires the url field even though it downloads by directPath.
          const audio = raw.message?.audioMessage
          if (audio && audio.url == null) audio.url = null
          const mediaConnection = await socket.refreshMediaConn().catch(() => {
            throw new MediaDownloadError("MEDIA_CDN_DISCOVERY_FAILED")
          })
          return socket.withBoundedMedia(
            directPath,
            maxEncryptedBytes,
            async () => new Uint8Array(await socket.downloadMedia(raw, "buffer", {})),
            mediaConnection.hosts.map(({ hostname }) => hostname),
          )
        },
        () => this.archive.getMessage(jid, messageId),
        purpose,
      )
    } finally {
      this.mediaReadInFlight = false
    }
  }

  listChats(query: ChatListQuery): ChatSummary[] {
    return this.archive.listChats(query)
  }

  getGrantableChats(chats: string[]): ChatSummary[] {
    return chats.flatMap((jid) => {
      const summary = this.resolveChat(jid) === jid ? this.archive.getChat(jid) : null
      return summary ? [summary] : []
    })
  }

  findChats(text: string, limit: number): Match<ChatSummary>[] {
    return this.archive.findChats(text, limit)
  }

  findPeople(text: string, limit: number): Match<Identity>[] {
    return this.archive.findPeople(text, limit)
  }

  getMessages(query: MessageQuery, exactChat = false): ArchivedMessage[] {
    const senderJid = query.senderJid === undefined ? undefined : this.resolveChat(query.senderJid)
    return this.archive.getMessages({
      ...query,
      chatJid: this.chatTarget(query.chatJid, exactChat),
      senderJid,
    })
  }

  getMessageContext(
    chatJid: string,
    id: string,
    around: number,
    exactChat = false,
  ): ArchivedMessage[] {
    return this.archive.getMessageContext(this.chatTarget(chatJid, exactChat), id, around)
  }

  searchMessages(query: SearchQuery, exactChat = false): SearchHit[] {
    if (exactChat && !query.chatJid) throw new Error("CHAT_ACCESS_DENIED")
    const chatJid =
      query.chatJid === undefined ? undefined : this.chatTarget(query.chatJid, exactChat)
    const senderJid = query.senderJid === undefined ? undefined : this.resolveChat(query.senderJid)
    return this.archive.searchMessages({ ...query, chatJid, senderJid })
  }

  async send(request: SendRequest, exactChat = false): Promise<SendResult> {
    const socket = this.connectedSocket()
    const chatJid = this.chatTarget(request.to, exactChat)
    const mentions = (request.mentions ?? []).map((jid) => this.resolveChat(jid))
    const requestKey =
      request.idempotencyKey ??
      (await digest([chatJid, request.text, request.replyTo ?? "", ...mentions]))
    const window = request.idempotencyKey ? EXPLICIT_DEDUP_SECONDS : IMPLICIT_DEDUP_SECONDS
    const previous = this.archive.findSend(requestKey, window)
    if (previous) return { chatJid, id: previous, deduplicated: true }

    const quoted = request.replyTo ? this.rawMessage(chatJid, request.replyTo) : undefined
    const sent = await socket.sendMessage(chatJid, { text: request.text, mentions }, { quoted })
    const id = sent?.key.id
    if (!id) throw new Error("WhatsApp did not return a message id")
    this.archive.rememberSend(requestKey, id)
    return { chatJid, id, deduplicated: false }
  }

  private fileSendInFlight = false

  async sendFile(request: FileUpload & { to: string }, exactChat = false): Promise<SendResult> {
    const chatJid = this.chatTarget(request.to, exactChat)
    this.connectedSocket()
    if (this.fileSendInFlight) throw new Error("FILE_SEND_BUSY")
    this.fileSendInFlight = true
    try {
      const { bytes, fileName, mimeType } = await loadFileUpload(request)
      const checksum = encodeMediaBase64(
        new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      )
      const requestKey = await digest([
        JSON.stringify(["file", chatJid, fileName, mimeType, request.caption ?? "", checksum]),
      ])
      const previous = this.archive.findSend(requestKey, IMPLICIT_DEDUP_SECONDS)
      if (previous) return { chatJid, id: previous, deduplicated: true }

      const socket = this.connectedSocket()
      // The address may have changed in the archive while the file was downloading.
      if (this.chatTarget(request.to, exactChat) !== chatJid) throw new Error("CHAT_ACCESS_DENIED")
      let id: string | null | undefined
      try {
        const sent = await socket.sendMessage(chatJid, {
          document: BufferRuntime.from(bytes),
          fileName,
          mimetype: mimeType,
          ...(request.caption ? { caption: request.caption } : {}),
        })
        id = sent?.key.id
      } catch {
        throw new Error("FILE_SEND_FAILED")
      }
      if (!id) throw new Error("FILE_SEND_FAILED")
      this.archive.rememberSend(requestKey, id)
      return { chatJid, id, deduplicated: false }
    } finally {
      this.fileSendInFlight = false
    }
  }

  async react(chatJid: string, messageId: string, emoji: string): Promise<void> {
    const socket = this.connectedSocket()
    const jid = this.resolveChat(chatJid)
    const { key } = this.rawMessage(jid, messageId)
    await socket.sendMessage(jid, { react: { text: emoji, key } })
    this.archive.saveReaction(jid, messageId, null, emoji, Date.now())
  }

  async editMessage(chatJid: string, messageId: string, text: string): Promise<void> {
    const socket = this.connectedSocket()
    const jid = this.resolveChat(chatJid)
    const { key } = this.rawMessage(jid, messageId)
    if (!key.fromMe) throw new Error("only messages sent by this account can be edited")
    await socket.sendMessage(jid, { text, edit: key })
    this.archive.applyEdit(jid, messageId, text)
  }

  async deleteMessage(chatJid: string, messageId: string): Promise<void> {
    const socket = this.connectedSocket()
    const jid = this.resolveChat(chatJid)
    const { key } = this.rawMessage(jid, messageId)
    await socket.sendMessage(jid, { delete: key })
    this.archive.applyRevoke(jid, messageId)
  }

  async markRead(chatJid: string): Promise<number> {
    const socket = this.connectedSocket()
    const jid = this.resolveChat(chatJid)
    const unread = Math.max(this.archive.getChat(jid)?.unreadCount ?? 0, 1)
    const keys = this.archive
      .latestIncoming(jid, unread)
      .flatMap(({ id }) => this.archive.getRaw(jid, id) ?? [])
      .map((raw) => decodeRaw(raw).key)
    if (keys.length > 0) await socket.readMessages(keys)
    this.archive.saveChats([{ jid, unreadCount: 0 }])
    return keys.length
  }

  async saveContact(target: string, name: ContactName): Promise<Identity> {
    return saveContact(this.connectedSocket(), this.archive, target, name)
  }

  async removeContact(target: string): Promise<Identity> {
    return removeContact(this.connectedSocket(), this.archive, target)
  }

  async checkNumbers(phones: readonly string[]): Promise<NumberCheck[]> {
    const socket = this.connectedSocket()
    const results =
      (await socket.onWhatsApp(...phones.map((phone) => `${phone}@s.whatsapp.net`))) ?? []
    return phones.map((phone) => {
      const found = results.find((result) => result.jid.startsWith(`${phone}@`))
      return { phone, onWhatsApp: found?.exists ?? false, jid: found?.exists ? found.jid : null }
    })
  }

  async getGroupInfo(groupJid: string): Promise<GroupInfo> {
    const socket = this.connectedSocket()
    const group = await socket.groupMetadata(jidNormalizedUser(groupJid))
    return {
      jid: group.id,
      subject: group.subject,
      description: group.desc ?? null,
      owner: group.ownerPn ?? group.owner ?? null,
      createdAt: group.creation ?? null,
      size: group.size ?? group.participants.length,
      announceOnly: group.announce ?? false,
      restricted: group.restrict ?? false,
      participants: group.participants.map((participant) => {
        const person = this.archive.getPerson(jidNormalizedUser(participant.id))
        return {
          jid: person.jid,
          name: person.name ?? participant.notify ?? null,
          phone: person.phone,
          admin: participant.admin ?? null,
        }
      }),
    }
  }

  async getProfile(jid: string): Promise<Profile> {
    const socket = this.connectedSocket()
    const target = this.resolveChat(jid)
    // Both lookups fail when the contact hides them from us; that is not an error.
    const [picture, statuses] = await Promise.all([
      socket.profilePictureUrl(target, "image").catch(() => undefined),
      socket.fetchStatus(target).catch(() => undefined),
    ])
    const person = this.archive.getPerson(target)
    return {
      jid: target,
      name: person.name,
      phone: person.phone,
      aliases: person.aliases,
      about: AboutResult.safeParse(statuses?.[0]).data?.status.status ?? null,
      pictureUrl: picture ?? null,
    }
  }

  // Returns how many messages the phone sent back within HISTORY_WAIT_MS.
  async loadOlderMessages(chatJid: string, count: number): Promise<number> {
    const socket = this.connectedSocket()
    const jid = this.resolveChat(chatJid)
    const oldest = this.archive.oldestMessage(jid)
    if (!oldest) throw new Error(`no archived messages in ${jid} to page back from`)
    const { key } = this.rawMessage(jid, oldest.id)
    const before = this.archive.stats().messages
    const arrived = new Promise<void>((resolve) => {
      this.historyWaiters.set(jid, resolve)
      setTimeout(resolve, HISTORY_WAIT_MS)
    })
    await socket.fetchMessageHistory(count, key, oldest.sentAt)
    await arrived
    this.historyWaiters.delete(jid)
    return this.archive.stats().messages - before
  }

  private async keepAlive(): Promise<void> {
    await this.ensureConnected()
    await this.ctx.storage.setAlarm(Date.now() + HEARTBEAT_MS)
  }

  // Concurrent callers share one attempt.
  private ensureConnected(): Promise<void> {
    if (this.socket) return Promise.resolve()
    this.opening ??= this.openSocket().finally(() => {
      this.opening = null
    })
    return this.opening
  }

  private async openSocket(): Promise<void> {
    this.state = "connecting"
    const [auth, version] = await Promise.all([
      createAuthenticationState(this.store),
      fetchWaWebVersion(),
    ])
    // The socket connects on creation; progress arrives as `connection.update`.
    const socket = makeSocket(
      { auth, version },
      Boolean(this.env.AI) || parseMediaPolicy(this.env.MEDIA_POLICY_JSON) !== null,
    )
    socket.ev.on("connection.update", (update) => this.onConnectionUpdate(update))
    syncArchive(socket, this.archive, {
      onMessages: (messages, source) => {
        if (source === "live" && this.env.RECRUITMENT_INTAKE_POLICY_JSON) {
          this.ctx.waitUntil(
            captureRecruitmentIntake(
              this.ctx.storage,
              this.env.RECRUITMENT_INTAKE_POLICY_JSON,
              this.env.RECRUITMENT_WEBHOOK_TOKEN,
              messages,
              source,
              socket.user?.id ? jidNormalizedUser(socket.user.id) : null,
              undefined,
              undefined,
              async (event) => {
                await this.recruitmentEvents.enqueue(event)
                await this.recruitmentEvents.flush()
              },
            ).catch(() => {
              console.warn("recruitment intake unavailable")
            }),
          )
        }
        if (source === "live" && this.env.RECRUITMENT_TEST_POLICY_JSON) {
          this.ctx.waitUntil(
            captureRecruitmentTest(
              this.ctx.storage,
              this.env.RECRUITMENT_TEST_POLICY_JSON,
              this.env.RECRUITMENT_WEBHOOK_TOKEN,
              messages,
              source,
              socket.user?.id ? jidNormalizedUser(socket.user.id) : null,
            ).catch(() => {
              console.warn("recruitment test capture unavailable")
            }),
          )
        }
        if (source !== "history") return
        for (const chat of new Set(messages.map((message) => message.chatJid))) {
          this.historyWaiters.get(chat)?.()
        }
      },
      onHistoryBatch: (progress) => {
        this.historyBatchAt = Date.now()
        if (progress !== null) this.historyProgress = progress
      },
    })
    this.socket = socket
  }

  private onConnectionUpdate(update: HostConnectionUpdate): void {
    if (update.qr) {
      this.state = "pairing"
      this.qrSvg = renderSVG(update.qr)
      this.lastError = null
    }
    if (update.connection === "open") {
      this.state = "open"
      this.qrSvg = null
      this.lastError = null
      this.ctx.waitUntil(this.refreshGroups())
    } else if (update.connection === "close") {
      // `close` is terminal for this socket; the next heartbeat builds a new one,
      // unless the device was unlinked.
      const error = update.lastDisconnect?.error
      this.lastError = error?.message ?? "connection closed"
      if (isBoom(error, DisconnectReason.loggedOut)) {
        this.forgetDevice()
        void this.ctx.storage.put(WANTS_CONNECTION, false)
      } else {
        this.socket = null
        this.state = "closed"
      }
    }
  }

  // Reconnects are frequent and subjects rarely change, so this is throttled.
  private async refreshGroups(): Promise<void> {
    const last = (await this.ctx.storage.get<number>(GROUPS_REFRESHED_AT)) ?? 0
    if (!this.socket || Date.now() - last < GROUP_REFRESH_MS) return
    await this.ctx.storage.put(GROUPS_REFRESHED_AT, Date.now())
    await refreshGroupNames(this.socket, this.archive).catch((error: Error) => {
      console.warn("group refresh failed:", error.message)
    })
  }

  private forgetDevice(): void {
    this.socket = null
    // A new pairing starts from an empty archive, so it should not wait for the throttle.
    void this.ctx.storage.delete(GROUPS_REFRESHED_AT)
    this.store.clear()
    this.archive.clear()
    this.state = "logged_out"
  }

  private connectedSocket(): Socket {
    if (!this.socket || this.state !== "open") {
      throw new Error(`WhatsApp is not connected (${this.state})`)
    }
    return this.socket
  }

  private resolveChat(to: string): string {
    return resolveAddress(this.archive, to)
  }

  private chatTarget(to: string, exact: boolean): string {
    const jid = this.resolveChat(to)
    if (exact && (jid !== to || !this.archive.getChat(jid))) throw new Error("CHAT_ACCESS_DENIED")
    return jid
  }

  // Edits, reactions, receipts and history requests must reference the key with
  // the JIDs WhatsApp addressed the message with, not the canonical ones.
  private rawMessage(chatJid: string, messageId: string): KeyedMessage {
    const raw = this.archive.getRaw(chatJid, messageId)
    if (!raw) throw new Error(`message ${messageId} not found in ${chatJid}`)
    return decodeRaw(raw)
  }
}
