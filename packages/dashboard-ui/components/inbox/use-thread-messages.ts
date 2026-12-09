import * as React from "react"
import { toast } from "sonner"
import type { InboxMessage, Paginated } from "./types"

const EMPTY: Paginated<InboxMessage> = { items: [], nextCursor: null }
const DELIVERY_RANK = { FAILED: -1, PENDING: 0, SENT: 1, DELIVERED: 2, READ: 3 }

function preserveDelivery(items: InboxMessage[], previous: InboxMessage[]) {
  const previousStatuses = new Map(previous.map((message) => [message.id, message.status]))
  return items.map((item) => {
    const status = previousStatuses.get(item.id)
    return status && DELIVERY_RANK[status] > DELIVERY_RANK[item.status] ? { ...item, status } : item
  })
}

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
        if (previous.id !== id) return { id, ...page, hasHistory: false }
        const items = preserveDelivery(page.items, previous.items)
        if (!previous.hasHistory) return { id, ...page, items, hasHistory: false }
        const boundary = page.items.at(-1)
        const older = boundary ? previous.items.filter((message) =>
          message.waTimestamp < boundary.waTimestamp ||
          (message.waTimestamp === boundary.waTimestamp && message.id < boundary.id),
        ) : []
        return { ...previous, items: mergeMessages(items, older) }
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
      if (index < 0 || DELIVERY_RANK[current.items[index].status] >= DELIVERY_RANK[status]) return current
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
