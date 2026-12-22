import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { promisify } from "node:util"
import { canPreviewQueue, isEdgePlayer, type EdgeGallerySnapshot, type GalleryItem, type MusicTrack } from "../shared/contracts"
import type { MusicCoverCache } from "./music-cover-cache"
import { neteaseArtwork } from "./music"

const run = promisify(execFile)
interface Selection {
  current: string
  history: string[]
  upcoming: { title: string; artist: string; cover: string }[]
}

// Only the main window's opt-in Edge gallery calls this adapter. No browser
// paths or URLs are accepted from the renderer. Only image bytes leave it.
export class EdgeGallery {
  private selection?: { key: string; until: number; data: Selection | null }
  private images = new Map<string, { url: string; loading: boolean; retry: number }>()

  constructor(private script: string, private covers: MusicCoverCache) {}

  private async select(key: string): Promise<Selection | null> {
    if (this.selection?.key === key && this.selection.until > Date.now()) return this.selection.data
    const task = run("/usr/bin/python3", ["-I", "-B", this.script], { timeout: 2000, maxBuffer: 65536 })
    task.child.stdin?.on("error", () => {}).end(key)
    const data: Selection | null = JSON.parse((await task).stdout)
    this.selection = { key, until: Date.now() + 4000, data }
    return data
  }

  private image(address: string) {
    if (!address || !/^https?:\/\/p[\w-]*\.music\.126\.net\//i.test(address)) return ""
    const cached = this.images.get(address)
    if (cached && (cached.url || cached.loading || cached.retry > Date.now())) return cached.url
    const entry = { url: "", loading: true, retry: 0 }
    this.images.set(address, entry)
    if (this.images.size > 40) this.images.delete(this.images.keys().next().value!)
    const key = "netease-1200:" + address
    void this.covers.read(key).then(async saved => {
      entry.url = saved?.artworkUrl || await neteaseArtwork(address)
      if (!saved && entry.url) await this.covers.write(key, { durationMs: 0, artworkUrl: entry.url })
    }).catch(() => {}).finally(() => {
      entry.loading = false
      entry.retry = Date.now() + 60_000
    })
    return ""
  }

  async read(track: MusicTrack, history: GalleryItem[], revision: string): Promise<EdgeGallerySnapshot | "unchanged" | null> {
    if (process.platform !== "linux" || !isEdgePlayer(track) || !canPreviewQueue(track)) return null
    const { title, artist, album, durationMs } = track
    const request = JSON.stringify({ title, artist, album, durationMs,
      history: history.map(({ title, artist }) => ({ title, artist })) })
    const data = await this.select(request).catch(() => null)
    if (!data) return null
    const current = this.image(data.current)
    const upcoming = data.upcoming.map(({ title, artist, cover }) => ({ title, artist, artworkUrl: this.image(cover) }))
    const previous = data.history.map(url => this.image(url))
    const loading = [data.current, ...data.history, ...data.upcoming.map(item => item.cover)]
      .some(url => this.images.get(url)?.loading)
    const sizes = [current, ...previous, ...upcoming.map(item => item.artworkUrl)].map(url => url.length)
    const next = createHash("sha256").update(JSON.stringify([data, sizes, loading])).digest("hex")
    return next === revision ? "unchanged" : { revision: next, loading, current, history: previous, upcoming }
  }
}
