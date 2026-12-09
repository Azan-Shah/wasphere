import * as React from "react"
import type { Conversation, ConversationStatus, Paginated } from "./types"

export function useInboxConversations(
  initialPage: Paginated<Conversation>,
  statusTab: ConversationStatus,
  search: string,
  sessionFilter: string,
  setSessions: React.Dispatch<React.SetStateAction<string[]>>,
) {
  const [conversations, setConversations] = React.useState<Conversation[]>(initialPage.items)
  const [listLoading, setListLoading] = React.useState(false)
  const [nextCursor, setNextCursor] = React.useState(initialPage.nextCursor)
  const [pageCursors, setPageCursors] = React.useState<(string | null)[]>([null])
  const pageCursorsRef = React.useRef(pageCursors)
  const initialFilters = React.useRef(true)
  const listRequest = React.useRef<AbortController | null>(null)

  const refreshList = React.useCallback(async (opts?: { silent?: boolean; cursors?: (string | null)[] }) => {
    const cursors = opts?.cursors ?? pageCursorsRef.current
    listRequest.current?.abort()
    const request = new AbortController()
    listRequest.current = request
    if (!opts?.silent) setListLoading(true)
    const qs = new URLSearchParams({ status: statusTab, limit: "50" })
    if (search.trim()) qs.set("q", search.trim())
    if (sessionFilter) qs.set("sessionId", sessionFilter)
    const cursor = cursors.at(-1)
    if (cursor) qs.set("cursor", cursor)
    try {
      const res = await fetch(`/api/inbox/conversations?${qs}`, { signal: request.signal })
      if (!res.ok) return
      const data = (await res.json()) as Paginated<Conversation>
      if (request.signal.aborted) return
      setConversations(data.items ?? [])
      setNextCursor(data.nextCursor ?? null)
      pageCursorsRef.current = cursors
      setPageCursors(cursors)
      // keep the session-filter dropdown populated from all sessions that have
      // chats (only when viewing the universal inbox, so we never lose options).
      if (!sessionFilter && !search.trim()) {
        setSessions((prev) => {
          const ids = new Set(prev)
          for (const c of data.items ?? []) ids.add(c.sessionId)
          return ids.size === prev.length ? prev : [...ids]
        })
      }
    } catch { /* keep current */ }
    finally {
      if (listRequest.current === request) {
        listRequest.current = null
        if (!request.signal.aborted) setListLoading(false)
      }
    }
  }, [statusTab, search, sessionFilter, setSessions])

  // Filters cancel in-flight work, including refreshes queued by the old filter.
  React.useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined
    // The server already supplied the page for the initial filters.
    if (!initialFilters.current) {
      pageCursorsRef.current = [null]
      setConversations([])
      setPageCursors([null])
      setNextCursor(null)
      setListLoading(true)
      t = setTimeout(() => { void refreshList() }, search ? 250 : 0)
    }
    return () => {
      clearTimeout(t)
      listRequest.current?.abort()
    }
  }, [refreshList, search, statusTab, sessionFilter])

  return { conversations, setConversations, listLoading, nextCursor, pageCursors, initialFilters, listRequest, refreshList }
}
