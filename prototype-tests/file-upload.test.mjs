import assert from "node:assert/strict"
import { test } from "node:test"
import { loadFileUpload } from "../src/whatsapp/upload.ts"

const file = {
  file_id: "fixture",
  download_url: "https://files.oaiusercontent.com/example",
  file_name: "fixture.txt",
}
const neverFetch = () => assert.fail("Unexpected fetch")

test("inline upload decodes bytes and requires exactly one source", async () => {
  const upload = await loadFileUpload({ content_base64: "AID/" }, neverFetch)
  assert.deepEqual([...upload.bytes], [0, 128, 255])
  assert.equal(upload.mimeType, "application/octet-stream")
  await assert.rejects(loadFileUpload({}, neverFetch), /PROVIDE_ONE_FILE_SOURCE/)
  await assert.rejects(
    loadFileUpload({ file, content_base64: "aA==" }, neverFetch),
    /PROVIDE_ONE_FILE_SOURCE/,
  )
  await assert.rejects(loadFileUpload({ content_base64: "-_" }, neverFetch), /INVALID_BASE64/)
  await assert.rejects(
    loadFileUpload({ content_base64: "aA==", file_name: "../test" }, neverFetch),
    /INVALID_FILE_NAME/,
  )
  await assert.rejects(
    loadFileUpload({ content_base64: Buffer.alloc(2 * 1024 * 1024 + 1).toString("base64") }),
    /FILE_TOO_LARGE/,
  )
})

test("attachment downloads from an allowed source without following redirects", async () => {
  const upload = await loadFileUpload({ file }, async (url, options) => {
    assert.equal(url.href, file.download_url)
    assert.equal(options.redirect, "manual")
    assert.ok(options.signal)
    return new Response("fixture", { headers: { "Content-Type": "text/plain; charset=utf-8" } })
  })
  assert.equal(new TextDecoder().decode(upload.bytes), "fixture")
  assert.equal(upload.fileName, "fixture.txt")
  assert.equal(upload.mimeType, "text/plain")
  await assert.rejects(
    loadFileUpload({ file }, async () => Response.redirect("https://example.com")),
    /FILE_DOWNLOAD_FAILED/,
  )
  for (const download_url of [
    "http://files.oaiusercontent.com/fixture",
    "https://files.oaiusercontent.com.example.org/fixture",
    "https://user@files.oaiusercontent.com/fixture",
    "https://files.oaiusercontent.com:444/fixture",
    "https://untrusted.blob.core.windows.net/fixture",
  ]) {
    await assert.rejects(
      loadFileUpload({ file: { ...file, download_url } }, neverFetch),
      /FILE_URL_NOT_ALLOWED/,
    )
  }
})

test("attachment size limit applies to both declared and streamed bytes", async () => {
  const limit = 8 * 1024 * 1024
  await assert.rejects(
    loadFileUpload(
      { file },
      async () => new Response("fixture", { headers: { "Content-Length": String(limit + 1) } }),
    ),
    /FILE_TOO_LARGE/,
  )
  let cancelled = false
  await assert.rejects(
    loadFileUpload(
      { file },
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(limit))
              controller.enqueue(new Uint8Array(1))
            },
            cancel() {
              cancelled = true
            },
          }),
        ),
    ),
    /FILE_TOO_LARGE/,
  )
  assert.equal(cancelled, true)
})
