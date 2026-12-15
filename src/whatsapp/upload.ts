import { z } from "zod"

const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_INLINE_BYTES = 2 * 1024 * 1024
const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_INLINE_BYTES / 3)
const MIME_TYPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i

export const fileUploadFields = {
  file: z
    .strictObject({
      download_url: z.string().min(1).max(8192),
      file_id: z.string().min(1).max(256),
      mime_type: z.string().max(127).optional(),
      file_name: z.string().max(255).optional(),
    })
    .optional()
    .describe("The file attached in ChatGPT or Codex. The host fills this in."),
  content_base64: z
    .string()
    .min(1)
    .max(MAX_BASE64_LENGTH)
    .optional()
    .describe(
      "Alternative for MCP clients that can encode a local file. Standard Base64, up to 2 MiB decoded.",
    ),
  file_name: z.string().trim().min(1).max(255).optional(),
  mime_type: z.string().regex(MIME_TYPE).max(127).optional(),
  caption: z.string().max(1024).optional(),
}

export const fileUploadSchema = z.strictObject(fileUploadFields)
export type FileUpload = z.infer<typeof fileUploadSchema>

function fileUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error("FILE_URL_NOT_ALLOWED")
  }
  const host = url.hostname
  const trustedHost =
    host === "oaiusercontent.com" ||
    host.endsWith(".oaiusercontent.com") ||
    /^oaisdmntpr[a-z0-9-]*\.blob\.core\.windows\.net$/.test(host)
  if (url.protocol !== "https:" || url.port || url.username || url.password || !trustedHost)
    throw new Error("FILE_URL_NOT_ALLOWED")
  return url
}

async function downloadFile(url: URL, fetcher: typeof fetch) {
  const signal = AbortSignal.timeout(20_000)
  let response: Response
  try {
    response = await fetcher(url, { redirect: "manual", signal })
  } catch {
    throw new Error("FILE_DOWNLOAD_FAILED")
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    throw new Error("FILE_DOWNLOAD_FAILED")
  }
  const length = response.headers.get("content-length")
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_FILE_BYTES)) {
    await response.body.cancel().catch(() => {})
    throw new Error("FILE_TOO_LARGE")
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const next = await reader.read().catch(() => {
        throw new Error("FILE_DOWNLOAD_FAILED")
      })
      if (next.done) break
      size += next.value.byteLength
      if (size > MAX_FILE_BYTES) throw new Error("FILE_TOO_LARGE")
      chunks.push(next.value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { bytes, contentType: response.headers.get("content-type") }
}

export async function loadFileUpload(input: FileUpload, fetcher: typeof fetch = fetch) {
  const { file, content_base64: encoded } = input
  if (file ? encoded !== undefined : encoded === undefined)
    throw new Error("PROVIDE_ONE_FILE_SOURCE")
  const fileName = input.file_name ?? input.file?.file_name?.trim() ?? "attachment"
  if (
    !fileName ||
    fileName === "." ||
    fileName === ".." ||
    // Reject path separators and control characters in outgoing filenames.
    // oxlint-disable-next-line eslint/no-control-regex
    /[/\\\u0000-\u001f\u007f]/.test(fileName)
  )
    throw new Error("INVALID_FILE_NAME")

  const { bytes, contentType } =
    encoded === undefined && file
      ? await downloadFile(fileUrl(file.download_url), fetcher)
      : { bytes: decodeBase64(encoded ?? ""), contentType: null }

  if (bytes.length === 0) throw new Error("EMPTY_FILE")
  const mimeType = (input.mime_type ?? input.file?.mime_type ?? contentType)
    ?.split(";")[0]
    ?.trim()
    .toLowerCase()
  return {
    bytes,
    fileName,
    mimeType: mimeType && MIME_TYPE.test(mimeType) ? mimeType : "application/octet-stream",
  }
}

function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> {
  if (encoded.length > MAX_BASE64_LENGTH) throw new Error("FILE_TOO_LARGE")
  if (/[^A-Za-z0-9+/=]/.test(encoded)) throw new Error("INVALID_BASE64")
  let decoded: string
  try {
    decoded = atob(encoded)
  } catch {
    throw new Error("INVALID_BASE64")
  }
  if (decoded.length > MAX_INLINE_BYTES) throw new Error("FILE_TOO_LARGE")
  return Uint8Array.from(decoded, (byte) => byte.charCodeAt(0))
}
