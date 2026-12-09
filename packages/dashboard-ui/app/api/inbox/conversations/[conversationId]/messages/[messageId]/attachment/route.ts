import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { Readable } from "node:stream"
import { cookies } from "next/headers"
import { API_BASE, resolveWorkspaceId } from "@/lib/server-fetch"

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const RESPONSE_HEADERS = [
  "content-type", "content-length", "content-range", "accept-ranges",
  "content-disposition", "cache-control", "x-content-type-options",
]

type Params = { params: Promise<{ conversationId: string; messageId: string }> }

export async function GET(req: Request, { params }: Params) {
  const token = (await cookies()).get("wa_access")?.value
  if (!token) return new Response(null, { status: 401 })
  const { conversationId, messageId } = await params
  if (!UUID.test(conversationId) || !UUID.test(messageId)) return new Response(null, { status: 404 })

  // The thread already knows its workspace. Dashboard API independently checks
  // authorization and both parent IDs for every attachment.
  let workspaceId = new URL(req.url).searchParams.get("workspaceId")
  if (workspaceId === null) {
    const resolved = await resolveWorkspaceId(token)
    if (!resolved.workspaceId) return resolved.wsError!
    workspaceId = resolved.workspaceId
  }
  if (!UUID.test(workspaceId)) return new Response(null, { status: 404 })

  const url = new URL(`/workspaces/${workspaceId}/conversations/${conversationId}/messages/${messageId}/attachment`, API_BASE)
  const send = url.protocol === "https:" ? httpsRequest : httpRequest
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` }
  const range = req.headers.get("range")
  if (range) headers.Range = range

  return new Promise<Response>((resolve) => {
    const upstream = send(url, { headers, signal: req.signal }, (response) => {
      const resultHeaders = new Headers()
      for (const key of RESPONSE_HEADERS) {
        const value = response.headers[key]
        if (typeof value === "string") resultHeaders.set(key, value)
      }
      resolve(new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, {
        status: response.statusCode ?? 502,
        headers: resultHeaders,
      }))
    })
    upstream.on("error", () => resolve(new Response(null, { status: 502 })))
    upstream.setTimeout(30_000, () => upstream.destroy())
    upstream.end()
  })
}
