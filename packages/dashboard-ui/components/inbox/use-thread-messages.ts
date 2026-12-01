import * as React from "react"
import { toast } from "sonner"
import type { InboxMessage, Paginated } from "./types"

const EMPTY: Paginated<InboxMessage> = { items: [], nextCursor: null }

function mergeMessages(page: InboxMessage[], previous: InboxMessage[]) {
  const currentIds = new Set(page.map((message) => message.id))
  return [...page, ...previous.filter((message) => !currentIds.has(message.id))]
}

export function useThreadMessages(conversationId: string | null) {
  const [thread, setThread] = React.useState({ id: null as string | null, ...EMPTY, hasHistory: false })
  const [loadingOlder, setLoadingOlder] = React.useState(false)
  const latestId = React.useRef(conversationId)
  latestId.current = conversationId
  const latestRequest = React.useRef<AbortController | null>(null)
  const olderRequest = React.useRef<AbortController | null>(null)

  const refresh = React.useCallback(async (id: string, initial = false) => {
    if (latestId.current !== id) return
    latestRequest.current?.abort()
    const request = new AbortController()
    latestRequest.current = request
    try {
      const res = await fetch(`/api/inbox/conversations/${id}/messages?limit=50`, { signal: request.signal })
      if (!res.ok) throw new Error("Could not load messages.")
      const page: Paginated<InboxMessage> = await res.json()
      if (request.signal.aborted || latestId.current !== id) return
      setThread((previous) => {
        if (previous.id !== id || !previous.hasHistory) return { id, ...page, hasHistory: false }
        const boundary = page.items.at(-1)
        const older = boundary ? previous.items.filter((message) =>
          message.waTimestamp < boundary.waTimestamp ||
          (message.waTimestamp === boundary.waTimestamp && message.id < boundary.id),
        ) : []
        return { ...previous, items: mergeMessages(page.items, older) }
      })
    } catch {
      if (request.signal.aborted || latestId.current !== id) return
      setThread((previous) => previous.id === id ? previous : { id, ...EMPTY, hasHistory: false })
      if (initial) toast.error("Could not load messages.")
    }
  }, [])

  React.useEffect(() => {
    setLoadingOlder(false)
    if (conversationId) void refresh(conversationId, true)
    return () => {
      latestRequest.current?.abort()
      olderRequest.current?.abort()
      olderRequest.current = null
    }
  }, [conversationId, refresh])

  const loadOlder = async () => {
    const cursor = thread.nextCursor
    if (!conversationId || thread.id !== conversationId || !cursor || olderRequest.current) return
    const request = new AbortController()
    olderRequest.current = request
    setLoadingOlder(true)
    try {
      const qs = new URLSearchParams({ limit: "50", cursor })
      const res = await fetch(`/api/inbox/conversations/${conversationId}/messages?${qs}`, { signal: request.signal })
      if (!res.ok) throw new Error("Could not load older messages.")
      const page: Paginated<InboxMessage> = await res.json()
      if (request.signal.aborted || latestId.current !== conversationId) return
      setThread((current) => {
        if (current.id !== conversationId) return current
        return {
          ...current,
          items: mergeMessages(current.items, page.items),
          nextCursor: page.nextCursor,
          hasHistory: true,
        }
      })
    } catch {
      if (!request.signal.aborted) toast.error("Could not load older messages.")
    } finally {
      if (olderRequest.current === request) {
        olderRequest.current = null
        setLoadingOlder(false)
      }
    }
  }

  const applyStatus = (waMessageId: string, status: InboxMessage["status"]) => {
    setThread((current) => {
      if (current.id !== latestId.current) return current
      const index = current.items.findIndex((message) => message.waMessageId === waMessageId)
      if (index < 0 || current.items[index].status === status) return current
      const items = [...current.items]
      items[index] = { ...items[index], status }
      return { ...current, items }
    })
  }

  return {
    messages: thread.id === conversationId ? thread.items : EMPTY.items,
    loading: thread.id !== conversationId,
    hasOlder: thread.id === conversationId && !!thread.nextCursor,
    loadingOlder,
    refresh,
    loadOlder,
    applyStatus,
  }
}
