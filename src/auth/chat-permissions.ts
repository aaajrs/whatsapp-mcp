import { z } from "zod"

export const SCOPED_SCOPE = "whatsapp:chats"
export const CHAT_FIELD = "chat:"
export const ChatJid = z
  .string()
  .regex(/^\d{1,32}(?:-\d{1,32})?@g\.us$|^\d{1,32}@(lid|s\.whatsapp\.net)$/)
export const ChatMode = z.enum(["read_only", "read_write", "read_transcribe"])
const Permissions = z
  .array(z.object({ chat: ChatJid, mode: ChatMode }))
  .min(1)
  .max(100)
  .refine((entries) => new Set(entries.map(({ chat }) => chat)).size === entries.length)
export const ScopedGrant = z.object({ accountId: z.string(), permissions: Permissions })
export type ChatPermission = z.infer<typeof Permissions>[number]

export function scopedOwner(accountId: string): string {
  return `scoped-owner-${accountId}`
}

export function permissionsFromForm(form: FormData): ChatPermission[] | undefined {
  const entries = Array.from(form, ([name, mode]) => ({ name, mode }))
    .filter(({ name, mode }) => name.startsWith(CHAT_FIELD) && mode !== "")
    .map(({ name, mode }) => ({ chat: name.slice(CHAT_FIELD.length), mode }))
  const result = Permissions.safeParse(entries)
  return result.success ? result.data : undefined
}

export function requireChatPermission(
  permissions: ReadonlyMap<string, ChatPermission["mode"]>,
  chat: string,
  operation: "read" | "write" | "transcribe",
): void {
  const mode = permissions.get(chat)
  if (
    !mode ||
    (operation === "write" && mode !== "read_write") ||
    (operation === "transcribe" && mode !== "read_transcribe")
  ) {
    throw new Error("CHAT_ACCESS_DENIED")
  }
}
