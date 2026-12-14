import { jidNormalizedUser } from "@oxidezap/baileyrs/lib/WABinary/jid-utils.js"
import { MediaDownloadError } from "./bounded-http"

// Policy is loaded only from the optional private Worker runtime binding.
export interface MediaPolicy {
  groupJid: string
  ownerJids: readonly string[]
  maxBytes: number
  notBefore: number
  chatAliases?: readonly string[]
}

export type MediaPurpose = "attachment" | "voice" | "delegated-voice"

type Content = Record<string, unknown>
export interface MediaRecord {
  chatJid: string
  id: string
  fromMe: boolean
  senderJid: string | null
  sentAt: number
  deleted: boolean
}
export interface MediaEnvelope {
  key?: {
    remoteJid?: string | null
    id?: string | null
    fromMe?: boolean | null
    participant?: string | null
  }
  participant?: string | null
  ephemeralStartTimestamp?: unknown
  ephemeralDuration?: unknown
  ephemeralOffToOn?: unknown
  ephemeralOutOfSync?: unknown
  clearMedia?: unknown
  revokeMessageTimestamp?: unknown
  messageStubType?: unknown
  message?: object | null
}
export interface MediaResult {
  chat: string
  message_id: string
  mimetype: "image/jpeg" | "image/png" | "application/pdf" | "audio/ogg"
  data: Uint8Array
  source: "downloaded_attachment"
}

function fail(code: string): never {
  throw new Error(code)
}
const object = (x: unknown): x is Content => x !== null && typeof x === "object"

// Fixed boolean-only output after archive scope checks; never serialize raw keys,
// identifiers, media fields or arbitrary exception text. Normalization is
// diagnostic only and DOES NOT change the exact identity acceptance checks.
export function mediaIdentityDiagnostics(
  policy: MediaPolicy,
  requested: { chat: string; message_id: string },
  raw: MediaEnvelope | null,
): Record<string, boolean> {
  const key = raw?.key
  const keyAuthor = key?.participant
  const envelopeAuthor = raw?.participant
  return {
    keyPresent: key != null,
    chatMatches: key?.remoteJid === requested.chat,
    idMatches: key?.id === requested.message_id,
    fromMePresent: key?.fromMe != null,
    fromMeTrue: key?.fromMe === true,
    keyParticipantPresent: Boolean(keyAuthor),
    keyParticipantMatches: Boolean(keyAuthor && policy.ownerJids.includes(keyAuthor)),
    keyParticipantNormalizedMatches: Boolean(
      keyAuthor && policy.ownerJids.includes(jidNormalizedUser(keyAuthor)),
    ),
    envelopeParticipantPresent: Boolean(envelopeAuthor),
    envelopeParticipantMatches: Boolean(
      envelopeAuthor && policy.ownerJids.includes(envelopeAuthor),
    ),
    envelopeParticipantNormalizedMatches: Boolean(
      envelopeAuthor && policy.ownerJids.includes(jidNormalizedUser(envelopeAuthor)),
    ),
  }
}

// Fixed boolean shape flags only. Do not echo field names or sidecar values.
export function mediaShapeDiagnostics(content: Content): Record<string, boolean> {
  const fields = Object.keys(content).filter((key) => content[key] != null)
  const has = (key: string) => fields.includes(key)
  const context = content.messageContextInfo
  const contextFields = object(context)
    ? Object.keys(context).filter((key) => context[key] != null)
    : []
  const directMedia = content.imageMessage ?? content.documentMessage
  const mediaContext = object(directMedia) ? directMedia.contextInfo : null
  const wrappers = [
    "ephemeralMessage",
    "viewOnceMessage",
    "viewOnceMessageV2",
    "viewOnceMessageV2Extension",
    "documentWithCaptionMessage",
    "editedMessage",
    "deviceSentMessage",
  ]
  return {
    hasNoFields: fields.length === 0,
    hasMultipleFields: fields.length > 1,
    hasImage: has("imageMessage"),
    hasDocument: has("documentMessage"),
    hasMessageContextInfo: has("messageContextInfo"),
    directMediaPlusContextOnly:
      fields.length === 2 &&
      has("messageContextInfo") &&
      (has("imageMessage") || has("documentMessage")),
    hasEphemeralWrapper: has("ephemeralMessage"),
    hasViewOnceWrapper: wrappers.slice(1, 4).some(has),
    hasDocumentCaptionWrapper: has("documentWithCaptionMessage"),
    hasEditedWrapper: has("editedMessage"),
    hasDeviceSentWrapper: has("deviceSentMessage"),
    hasOtherField: fields.some(
      (key) =>
        !["imageMessage", "documentMessage", "messageContextInfo", ...wrappers].includes(key),
    ),
    directMediaIsObject: object(directMedia),
    directMediaViewOnce: object(directMedia) && directMedia.viewOnce === true,
    directMediaContextHasExpiry:
      object(mediaContext) &&
      (mediaContext.expiration != null || mediaContext.ephemeralSettingTimestamp != null),
    directMediaSupportedMime:
      object(directMedia) &&
      ["image/jpeg", "image/png", "application/pdf"].includes(String(directMedia.mimetype)),
    directMediaDownloadMetadataPresent:
      object(directMedia) &&
      typeof directMedia.directPath === "string" &&
      Boolean(directMedia.directPath) &&
      directMedia.mediaKey instanceof Uint8Array &&
      directMedia.fileSha256 instanceof Uint8Array &&
      directMedia.fileEncSha256 instanceof Uint8Array,
    contextIsObject: object(context),
    contextHasExpiry: contextFields.some((key) =>
      ["messageAddOnDurationInSecs", "messageAddOnExpiryType"].includes(key),
    ),
    contextHasSharingRestriction: contextFields.some((key) =>
      ["limitSharing", "limitSharingV2"].includes(key),
    ),
    contextHasOtherMetadata: contextFields.some(
      (key) =>
        ![
          "deviceListMetadata",
          "deviceListMetadataVersion",
          "messageSecret",
          "paddingBytes",
          "reportingTokenVersion",
          "messageAddOnDurationInSecs",
          "messageAddOnExpiryType",
          "limitSharing",
          "limitSharingV2",
        ].includes(key),
    ),
  }
}

// Dependency injection lets safety tests run without WhatsApp or private files.
export async function readScopedMedia(
  policy: MediaPolicy | null,
  requested: { chat: string; message_id: string },
  record: MediaRecord | null,
  raw: MediaEnvelope | null,
  download: (directPath: string, maxEncryptedBytes: number) => Promise<Uint8Array>,
  current: () => MediaRecord | null,
  purpose: MediaPurpose = "attachment",
): Promise<MediaResult> {
  if (!policy) fail("MEDIA_DISABLED")
  if (
    !Number.isSafeInteger(policy.maxBytes) ||
    policy.maxBytes < 1 ||
    policy.maxBytes > 5 * 1024 * 1024 ||
    !Number.isFinite(policy.notBefore)
  )
    fail("INVALID_POLICY")
  const authorized = (item: MediaRecord | null) => {
    if (!item || item.deleted) fail("MEDIA_UNAVAILABLE")
    if (
      requested.chat !== policy.groupJid ||
      item.chatJid !== requested.chat ||
      item.id !== requested.message_id
    )
      fail("OUT_OF_SCOPE")
    if (
      purpose !== "delegated-voice" &&
      (!item.fromMe || (item.senderJid !== null && !policy.ownerJids.includes(item.senderJid)))
    )
      fail("NOT_OWNER")
    if (!Number.isFinite(item.sentAt) || item.sentAt < policy.notBefore) fail("BEFORE_ACTIVATION")
  }
  authorized(record)
  const aliases = purpose === "voice" ? policy.ownerJids : (policy.chatAliases ?? [])
  const rawChat = raw?.key?.remoteJid
  const chatMatches = rawChat === requested.chat || (rawChat && aliases.includes(rawChat))
  const expectedFromMe = purpose === "delegated-voice" ? record?.fromMe : true
  const fromMeMatches =
    expectedFromMe === true ? raw?.key?.fromMe === true : raw?.key?.fromMe !== true
  if (!raw?.key || !chatMatches || raw.key.id !== requested.message_id || !fromMeMatches)
    fail(`IDENTITY_MISMATCH ${JSON.stringify(mediaIdentityDiagnostics(policy, requested, raw))}`)
  if (purpose !== "delegated-voice") {
    for (const author of [raw.key.participant, raw.participant]) {
      if (author && !policy.ownerJids.includes(author))
        fail(
          `IDENTITY_MISMATCH ${JSON.stringify(mediaIdentityDiagnostics(policy, requested, raw))}`,
        )
    }
  }
  // Check the outer WebMessageInfo, not only the nested media context. These
  // fields survive archive protobuf encoding independently of contextInfo.
  // Presence is conservative: even explicit zero/false metadata is ambiguous.
  const present = (field: keyof MediaEnvelope) =>
    Object.prototype.hasOwnProperty.call(raw, field) && raw[field] != null
  if (
    present("ephemeralStartTimestamp") ||
    present("ephemeralDuration") ||
    present("ephemeralOffToOn") ||
    present("ephemeralOutOfSync")
  )
    fail("EPHEMERAL_MEDIA")
  if (present("clearMedia") || present("revokeMessageTimestamp") || present("messageStubType"))
    fail("MEDIA_UNAVAILABLE")
  const content = raw.message
  if (!object(content)) fail("MEDIA_UNAVAILABLE")
  // Fail closed on wrappers, including view-once, ephemeral, edits and albums.
  const fields = Object.keys(content).filter((k) => content[k] != null)
  const kinds = fields.filter((k) => k !== "messageContextInfo")
  const sidecar = content.messageContextInfo
  const safeSidecar =
    sidecar == null ||
    (object(sidecar) &&
      !Array.isArray(sidecar) &&
      Object.keys(sidecar)
        .filter((k) => sidecar[k] != null)
        .every((k) =>
          [
            "deviceListMetadata",
            "deviceListMetadataVersion",
            "messageSecret",
            "paddingBytes",
            "reportingTokenVersion",
          ].includes(k),
        ))
  // Ordinary transport context is not a content wrapper. Unknown, expiry and
  // sharing-restriction fields remain rejected; no unwrapping or policy change.
  const kind = kinds[0]
  const supportedKind =
    purpose !== "attachment"
      ? kind === "audioMessage"
      : kind === "imageMessage" || kind === "documentMessage"
  if (!safeSidecar || kinds.length !== 1 || !kind || !supportedKind)
    fail(`UNSUPPORTED_MESSAGE ${JSON.stringify(mediaShapeDiagnostics(content))}`)
  const media = content[kind]
  if (!object(media)) fail("MEDIA_UNAVAILABLE")
  if (media.viewOnce === true) fail("VIEW_ONCE")
  const context = media.contextInfo
  if (object(context) && (context.expiration != null || context.ephemeralSettingTimestamp != null))
    fail("EPHEMERAL_MEDIA")
  if (
    purpose !== "attachment" &&
    object(context) &&
    (context.limitSharing != null || context.limitSharingV2 != null)
  )
    fail("RESTRICTED_MEDIA")
  const mime =
    kind === "audioMessage" && media.mimetype === "audio/ogg; codecs=opus"
      ? "audio/ogg"
      : media.mimetype
  if (
    mime !== "image/jpeg" &&
    mime !== "image/png" &&
    mime !== "application/pdf" &&
    mime !== "audio/ogg"
  )
    fail("UNSUPPORTED_TYPE")
  if (kind === "audioMessage" && (mime !== "audio/ogg" || media.ptt !== true))
    fail("UNSUPPORTED_VOICE_NOTE")
  if (
    (kind === "audioMessage") !== (mime === "audio/ogg") ||
    (kind === "imageMessage") !== mime.startsWith("image/")
  )
    fail("MIME_MISMATCH")
  function hasToNumber(value: unknown): value is { toNumber(): unknown } {
    return object(value) && typeof value.toNumber === "function"
  }
  const candidateLength = hasToNumber(media.fileLength)
    ? media.fileLength.toNumber()
    : media.fileLength
  const length = typeof candidateLength === "number" ? candidateLength : NaN
  if (!Number.isSafeInteger(length) || length <= 0 || length > policy.maxBytes)
    fail("MEDIA_SIZE_LIMIT")
  // No URLs or cryptographic fields leave the owning account.
  if (
    typeof media.directPath !== "string" ||
    !media.directPath ||
    !(media.mediaKey instanceof Uint8Array) ||
    !(media.fileSha256 instanceof Uint8Array) ||
    !(media.fileEncSha256 instanceof Uint8Array)
  )
    fail("MISSING_DOWNLOAD_METADATA")
  let data: Uint8Array
  try {
    data = await download(media.directPath, policy.maxBytes + 26)
  } catch (error) {
    if (purpose !== "attachment" && error instanceof MediaDownloadError) throw error
    fail("DOWNLOAD_FAILED")
  }
  if (
    !(data instanceof Uint8Array) ||
    data.byteLength !== length ||
    data.byteLength > policy.maxBytes
  )
    fail("DOWNLOAD_SIZE_MISMATCH")
  const starts = (bytes: number[]) => bytes.every((byte, i) => data[i] === byte)
  const valid =
    mime === "image/jpeg"
      ? starts([255, 216, 255])
      : mime === "image/png"
        ? starts([137, 80, 78, 71, 13, 10, 26, 10])
        : mime === "audio/ogg"
          ? starts([79, 103, 103, 83])
          : starts([37, 80, 68, 70, 45])
  if (!valid) fail("CONTENT_TYPE_MISMATCH")
  authorized(current()) // Catch revocation while download was in progress.
  return {
    chat: requested.chat,
    message_id: requested.message_id,
    mimetype: mime,
    data,
    source: "downloaded_attachment",
  }
}
