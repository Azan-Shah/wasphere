import * as React from "react"
import Papa from "papaparse"
import { toast } from "sonner"

type ImportRow = { phone: string; name?: string; tags?: string[]; notes?: string }

const PHONE_RE = /phone|mobile|number|whatsapp|tel|cell/i
const NAME_RE = /saved.?name|full.?name|display.?name|contact.?name|first.?name|^name$/i
const TAGS_RE = /tags|labels|groups?/i
const NOTES_RE = /notes?|description|remarks?/i

const digitsOf = (v: unknown): string => String(v ?? "").replace(/[^0-9]/g, "")
const splitTags = (v: unknown): string[] =>
  String(v ?? "").split(/[;,]/).map((t) => t.trim()).filter(Boolean).slice(0, 20)

/** Find which CSV columns hold phone/name/tags/notes — by header name, with a
 *  value-sampling fallback for the phone column when headers are unhelpful. */
function pickColumns(fields: string[], rows: Record<string, unknown>[]) {
  const byName = (re: RegExp) => fields.find((f) => re.test(f))
  let phone = byName(PHONE_RE)
  if (!phone) {
    let best: string | undefined
    let bestScore = 0
    for (const f of fields) {
      const sample = rows.slice(0, 20).map((r) => r[f]).filter((x) => x != null && x !== "")
      if (!sample.length) continue
      const score = sample.filter((x) => digitsOf(x).length >= 6).length / sample.length
      if (score > bestScore) { bestScore = score; best = f }
    }
    if (bestScore >= 0.5) phone = best
  }
  return { phone, name: byName(NAME_RE), tags: byName(TAGS_RE), notes: byName(NOTES_RE) }
}

interface ImportPreview {
  fileName: string
  rows: ImportRow[]
  invalid: number
  offset: number
  imported: number
  skipped: number
}

export function useContactsImport(refresh: () => void) {
  const [importPreview, setImportPreview] = React.useState<ImportPreview | null>(null)
  const [importing, setImporting] = React.useState(false)
  const running = React.useRef(false)

  const onFile = (file: File) => {
    // Guard the browser: a huge CSV parsed in-page would freeze/OOM the tab.
    if (file.size > 15 * 1024 * 1024) {
      toast.error("That file is too large (max 15 MB). Split it into smaller files.")
      return
    }
    const MAX_ROWS = 50000
    Papa.parse<Record<string, unknown>>(file, {
      header: true,
      skipEmptyLines: true,
      worker: true,
      complete: (res) => {
        const fields = res.meta.fields ?? []
        let data = (res.data ?? []) as Record<string, unknown>[]
        let truncated = false
        if (data.length > MAX_ROWS) { data = data.slice(0, MAX_ROWS); truncated = true }
        const cols = pickColumns(fields, data)
        if (!cols.phone) { toast.error("Couldn't find a phone-number column in that CSV."); return }
        const rows: ImportRow[] = []
        let invalid = 0
        for (const r of data) {
          const phone = digitsOf(r[cols.phone])
          if (phone.length < 6) { invalid++; continue }
          rows.push({
            phone,
            name: cols.name ? String(r[cols.name] ?? "").trim().slice(0, 100) || undefined : undefined,
            tags: cols.tags ? splitTags(r[cols.tags]) : undefined,
            notes: cols.notes ? String(r[cols.notes] ?? "").trim().slice(0, 2000) || undefined : undefined,
          })
        }
        if (!rows.length) { toast.error("No valid contacts found in that file."); return }
        if (truncated) toast.message(`Large file — only the first ${MAX_ROWS.toLocaleString()} rows were loaded.`)
        setImportPreview({ fileName: file.name, rows, invalid, offset: 0, imported: 0, skipped: 0 })
      },
      error: () => toast.error("Could not read that file."),
    })
  }

  const closeImport = () => {
    if (!running.current) setImportPreview(null)
  }

  const runImport = async () => {
    if (!importPreview || running.current) return
    running.current = true
    setImporting(true)
    const chunkSize = 500
    let progress = importPreview
    try {
      while (progress.offset < progress.rows.length) {
        const rows = progress.rows.slice(progress.offset, progress.offset + chunkSize)
        const response = await fetch("/api/contacts/import", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contacts: rows }),
        })
        const data = await response.json().catch(() => null)
        if (!response.ok || !data) throw new Error(data?.message ?? "Import failed.")
        progress = {
          ...progress,
          offset: progress.offset + rows.length,
          imported: progress.imported + (data.imported ?? 0),
          skipped: progress.skipped + (data.skipped ?? 0),
          invalid: progress.invalid + (data.invalid ?? 0),
        }
        setImportPreview(progress)
      }
      toast.success(`Imported ${progress.imported} · ${progress.skipped} already existed · ${progress.invalid} invalid`)
      setImportPreview(null)
      refresh()
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Import failed."
      toast.error(`Paused at row ${progress.offset + 1}. ${progress.imported} imported. ${detail} Choose Resume to retry.`)
      if (progress.offset > importPreview.offset) refresh()
    } finally {
      running.current = false
      setImporting(false)
    }
  }

  return { importPreview, closeImport, importing, onFile, runImport }
}
