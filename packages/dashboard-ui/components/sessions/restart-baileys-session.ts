interface SavedSession {
  id: string
  status: string
  proxy?: string | null
  config?: {
    provider?: string | null
    fallbackProvider?: string | null
    random_delay_min_ms?: number
    random_delay_max_ms?: number
    max_messages_per_minute?: number
    auto_read_on_receive?: boolean
    receive_enabled?: boolean
  } | null
}

async function requestError(response: Response, fallback: string) {
  const body = await response.json().catch(() => null)
  return new Error(typeof body?.message === "string" ? body.message : fallback)
}

export async function restartBaileysSession<T extends SavedSession>(sessionId: string, saved?: T | null): Promise<T> {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}`
  const lookup = await fetch(path, { cache: "no-store" })
  if (!lookup.ok && lookup.status !== 404) throw await requestError(lookup, "Could not read session settings.")
  const session = lookup.ok ? await lookup.json() as T : saved
  if (session?.config?.provider === "meta") throw new Error("Meta sessions do not use QR pairing.")
  if (lookup.ok && session?.status === "connected") return session

  if (lookup.ok) {
    const deletion = await fetch(path, { method: "DELETE" })
    if (!deletion.ok && deletion.status !== 404) throw await requestError(deletion, "Could not reset session.")
  }

  const config = session?.config
  const response = await fetch("/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: sessionId,
      provider: "baileys",
      proxy: session?.proxy ?? undefined,
      random_delay_min_ms: config?.random_delay_min_ms,
      random_delay_max_ms: config?.random_delay_max_ms,
      max_messages_per_minute: config?.max_messages_per_minute,
      auto_read_on_receive: config?.auto_read_on_receive,
      receive_enabled: config?.receive_enabled,
      fallbackProvider: config?.fallbackProvider ?? undefined,
    }),
  })
  if (!response.ok) throw await requestError(response, "Could not restart session.")
  return response.json() as Promise<T>
}
