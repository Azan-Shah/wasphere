import type { InboxMessage } from "./types"

export function messageMediaSource(message: InboxMessage): string | null {
  if (message.mediaUrl) return message.mediaUrl
  if (!message.hasMedia) return null
  const query = message.workspaceId ? `?workspaceId=${encodeURIComponent(message.workspaceId)}` : ""
  return `/api/inbox/conversations/${encodeURIComponent(message.conversationId)}/messages/${encodeURIComponent(message.id)}/attachment${query}`
}
