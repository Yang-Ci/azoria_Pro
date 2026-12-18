import { open } from "node:fs/promises"
import type { TokenActivity } from "../shared/usage"

interface Session {
  modified: number
  size: number
  inode: number
  offset: number
  total: number | null
  days: Record<string, number>
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function consume(line: Buffer, session: Session) {
  if (!line.includes('"token_count"')) return
  let event
  try { event = JSON.parse(line.toString("utf8")) } catch { return }
  if (event?.type !== "event_msg" || event.payload?.type !== "token_count" || typeof event.timestamp !== "string") return
  const info = event.payload.info
  const total = info?.total_token_usage?.total_tokens
  const last = info?.last_token_usage?.total_tokens
  const date = new Date(event.timestamp)
  if (!count(total) || !Number.isFinite(date.getTime())) return
  // The first sample may inherit a previous session's context. Repeated
  // snapshots (including quota-only updates) consume no additional tokens.
  const delta = session.total === null || total < session.total
    ? (count(last) ? Math.min(total, last) : total)
    : total - session.total
  session.total = total
  if (!delta) return
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(v => String(v).padStart(2, "0")).join("-")
  session.days[day] = (session.days[day] ?? 0) + delta
}

// Keep only per-day counts and a byte cursor. Skip oversized non-event lines
// (images, tool output) without buffering an entire conversation.
async function scan(file: string, previous?: Session): Promise<Session> {
  const handle = await open(file, "r")
  try {
    const { size, ino: inode, mtimeMs: modified } = await handle.stat()
    const append = previous && previous.inode === inode && size > previous.size
    const session: Session = append
      ? { ...previous, days: { ...previous.days }, size, modified }
      : { size, inode, modified, offset: 0, total: null, days: {} }
    if (!size) return session
    const stream = handle.createReadStream({ start: session.offset, end: size - 1, autoClose: false, highWaterMark: 256 * 1024 })
    let pending: Buffer | null = Buffer.alloc(0)
    let cursor = session.offset
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      let start = 0
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start)
        const part = chunk.subarray(start, newline < 0 ? chunk.length : newline)
        if (pending !== null) {
          if (pending.length + part.length > 128 * 1024) pending = null
          else pending = pending.length ? Buffer.concat([pending, part]) : part
        }
        if (newline < 0) break
        if (pending) consume(pending, session)
        pending = Buffer.alloc(0)
        start = newline + 1
        session.offset = cursor + start
      }
      cursor += chunk.length
    }
    // Count a complete final JSON record even before the writer appends LF.
    if (pending?.length && pending.toString().trimEnd().endsWith("}")) {
      try {
        JSON.parse(pending.toString())
        consume(pending, session)
        session.offset = size
      } catch { /* Revisit a partial line on the next append. */ }
    }
    return session
  } finally { await handle.close() }
}

export class TokenActivityIndex {
  private cache = new Map<string, Session>()

  async collect(files: { file: string; modified: number }[], incomplete: boolean): Promise<TokenActivity> {
    const next = new Map<string, Session>()
    const days: Record<string, number> = {}
    for (const { file, modified } of files) {
      try {
        const previous = this.cache.get(file)
        const session = previous && previous.modified === modified ? previous : await scan(file, previous)
        next.set(file, session)
        for (const [day, value] of Object.entries(session.days)) days[day] = (days[day] ?? 0) + value
      } catch { incomplete = true }
    }
    this.cache = next
    return { days, incomplete }
  }
}
