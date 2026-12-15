// OAuth clients choose their own name and redirect address, so escape everything.
import type { ConsentDescription } from "@cloudflare/workers-oauth-provider"

import { escapeHtml, page } from "../page"
import { type Lang, TEXT } from "../text"
import type { ChatSummary } from "../store/archive"
import { CHAT_FIELD } from "./chat-permissions"

const scopedText = {
  en: {
    filter: "Filter by chat name or ID",
    scope: "Select the chats and permissions for this connection.",
    none: "No access",
    read: "Read only",
    write: "Read and send",
    transcribe: "Read and transcribe with Cloudflare AI",
    manage: "Manage chat grants",
    invalid: "Select at least one valid chat and mode, then try again.",
    empty: "No chat grants.",
    revoke: "Revoke",
    next: "Next page",
    auth: "This app can access the chats you select below.",
  },
  pt: {
    filter: "Buscar por nome ou ID do chat",
    scope: "Escolha os chats e as permissões desta conexão.",
    none: "Sem acesso",
    read: "Somente leitura",
    write: "Leitura e envio",
    transcribe: "Leitura e transcrição com IA da Cloudflare",
    manage: "Gerenciar autorizações por chat",
    invalid: "Escolha pelo menos um chat com um modo válido e tente novamente.",
    empty: "Nenhuma autorização por chat.",
    revoke: "Revogar",
    next: "Próxima página",
    auth: "Este aplicativo pode acessar os chats que você selecionar abaixo.",
  },
} as const

export function invalidChatSelection(lang: Lang): string {
  return scopedText[lang].invalid
}

function chatFields(lang: Lang, chats: readonly ChatSummary[], canTranscribe: boolean): string {
  const text = scopedText[lang]
  return `
    <p>${text.scope}</p>
    <label for="chat-filter">${text.filter}</label>
    <input id="chat-filter" type="search" autocomplete="off">
    <div id="chat-permissions" style="max-height:45vh;overflow:auto">
      ${chats
        .map(
          (chat, i) => `
        <div data-chat style="padding:.5rem 0">
          <label for="chat-${i}">${escapeHtml(chat.name ?? chat.jid)} <small>${escapeHtml(chat.jid)}</small></label>
          <select id="chat-${i}" name="${CHAT_FIELD}${escapeHtml(chat.jid)}">
            <option value="">${text.none}</option>
            <option value="read_only">${text.read}</option>
            <option value="read_write">${text.write}</option>
            ${canTranscribe ? `<option value="read_transcribe">${text.transcribe}</option>` : ""}
          </select>
        </div>`,
        )
        .join("")}
    </div>`
}

const filterScript = `<script>
  const filter = document.querySelector("#chat-filter")
  const choices = document.querySelector("#chat-permissions")
  const normalize = (text) => text.normalize("NFD").replace(/\\p{M}/gu, "").toLowerCase()
  function filterChoices() {
    const query = normalize(filter.value.trim())
    for (const row of choices.querySelectorAll("[data-chat]")) {
      row.hidden = !row.querySelector("select").value &&
        !normalize(row.querySelector("label").textContent).includes(query)
    }
  }
  filter.addEventListener("input", filterChoices)
  choices.addEventListener("change", filterChoices)
</script>`

type Message = keyof (typeof TEXT)["en"]["auth"]
type Values = Record<string, string>

const LOCK = `<svg class="glyph" viewBox="0 0 48 48" fill="none" aria-hidden="true"><rect x="11" y="21" width="26" height="20" rx="4" stroke="currentColor" stroke-width="3.5"/><path d="M17 21v-5a7 7 0 0 1 14 0v5" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"/><circle cx="24" cy="31" r="2.6" fill="currentColor"/></svg>`
const ALERT = `<svg class="glyph" viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M24 12v15" stroke="currentColor" stroke-width="5" stroke-linecap="round"/><circle cx="24" cy="36" r="3.2" fill="currentColor"/></svg>`

/** The message as plain text, for the page title. */
function plain(lang: Lang, message: Message, values: Values = {}): string {
  return TEXT[lang].auth[message].replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? "")
}

/** The message as HTML, with each value escaped and in bold. */
function say(lang: Lang, message: Message, values: Values = {}): string {
  return escapeHtml(TEXT[lang].auth[message]).replace(/\{(\w+)\}/g, (_, name: string) => {
    return `<strong>${escapeHtml(values[name] ?? "")}</strong>`
  })
}

// The pairing page's viewfinder, as decoration beside the text; it hides on phones.
function viewfinder(mode: "idle" | "qr" | "alert", content: string): string {
  return `<div class="viewfinder aside" data-mode="${mode}"><div class="visual">${content}</div></div>`
}

export function signInPage(options: {
  lang: Lang
  accountId: string
  next: string
  error?: "wrong" | "tooMany"
}): string {
  const { lang, accountId, next, error } = options
  return page({
    lang,
    title: plain(lang, "signIn"),
    accountId,
    main: `
  <section class="hero">
    <div>
      <h1>${say(lang, "signIn")}</h1>
      <p class="lead">${say(lang, "signInLead", { account: accountId })}</p>
      <form method="post" action="/accounts/${accountId}/login" class="form">
        <input type="hidden" name="next" value="${escapeHtml(next)}">
        <label for="secret">${say(lang, "password")}</label>
        <input id="secret" name="secret" type="password" autocomplete="current-password" required autofocus>
        ${error ? `<p class="detail" role="alert">${say(lang, error)}</p>` : ""}
        <div class="actions"><button class="primary" type="submit">${say(lang, "submit")}</button></div>
      </form>
    </div>
    ${viewfinder("idle", LOCK)}
  </section>`,
  })
}

export function consentPage(options: {
  lang: Lang
  accountId: string
  details: ConsentDescription
  handle: string
  chats?: readonly ChatSummary[] | undefined
  canTranscribe?: boolean | undefined
}): string {
  const { lang, accountId, details, handle, chats, canTranscribe } = options
  const origin = details.clientDomain
    ? say(lang, "publishedBy", { domain: details.clientDomain })
    : say(lang, "selfRegistered")
  const initial = Array.from(details.clientName.trim())[0]?.toUpperCase() ?? "?"
  return page({
    lang,
    title: plain(lang, "allowTitle", { client: details.clientName }),
    accountId,
    main: `
  <section class="hero">
    <div>
      <h1>${say(lang, "allowTitle", { client: details.clientName })}</h1>
      <p class="lead">${chats ? scopedText[lang].auth : say(lang, "allowLead", { account: accountId })}</p>
      <p class="note">${origin} ${say(lang, "sendsTo", { host: details.redirectHost })}</p>
      ${details.redirectIsLoopback ? `<p class="detail">${say(lang, "loopback")}</p>` : ""}
      <form method="post" class="form">
        <input type="hidden" name="handle" value="${escapeHtml(handle)}">
        ${chats ? chatFields(lang, chats, Boolean(canTranscribe)) : ""}
        <div class="actions">
          <button class="primary" name="decision" value="approve" type="submit">${say(lang, "allow")}</button>
          <button class="secondary" name="decision" value="deny" type="submit">${say(lang, "deny")}</button>
        </div>
      </form>
    </div>
    ${viewfinder("qr", `<span class="monogram" aria-hidden="true">${escapeHtml(initial)}</span>`)}
  </section>`,
    scripts: chats ? filterScript : "",
  })
}

export function chatGrantsPage(
  lang: Lang,
  accountId: string,
  grants: readonly { id: string; clientId: string; createdAt: number }[],
  cursor?: string,
): string {
  const text = scopedText[lang]
  const date = new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeZone: "UTC" })
  return page({
    lang,
    accountId,
    title: text.manage,
    main: `<section class="hero"><div>
      <h1>${text.manage}</h1>
      ${
        grants.length === 0
          ? `<p>${text.empty}</p>`
          : grants
              .map(
                (grant) => `
        <form method="post" class="form">
          <p>${escapeHtml(grant.clientId)} · ${date.format(grant.createdAt * 1000)}</p>
          <input type="hidden" name="grant" value="${escapeHtml(grant.id)}">
          <button type="submit" class="secondary">${text.revoke}</button>
        </form>`,
              )
              .join("")
      }
      ${cursor ? `<a href="?cursor=${encodeURIComponent(cursor)}">${text.next}</a>` : ""}
    </div></section>`,
  })
}

export function failurePage(lang: Lang, description: string): string {
  return page({
    lang,
    title: plain(lang, "failed"),
    main: `
  <section class="hero">
    <div>
      <h1>${say(lang, "failed")}</h1>
      <p class="detail">${escapeHtml(description)}</p>
    </div>
    ${viewfinder("alert", ALERT)}
  </section>`,
  })
}
