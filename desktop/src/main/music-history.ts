import { createHash } from "node:crypto"
import { readFile, rename, stat, writeFile } from "node:fs/promises"
import type { GalleryItem, MusicTrack } from "../shared/contracts"

// Newest first. Keep the active play as well so reopening the app or resuming
// a paused song doesn't append a second copy.
const limit = 13
type Play = GalleryItem & { key: string }

function identity(track: MusicTrack) {
  return createHash("sha256").update(JSON.stringify([
    track.sourceAppId, track.trackId, track.title, track.artist,
  ])).digest("hex")
}

export class MusicHistory {
  private plays: Play[] = []
  private lastArtwork = ""
  private writes = Promise.resolve()

  constructor(private file: string, private thumbnail: (url: string) => string) {}

  async load() {
    try {
      if ((await stat(this.file)).size > 40 * 1024 * 1024) return
      const values = JSON.parse(await readFile(this.file, "utf8"))
      if (!Array.isArray(values)) return
      this.plays = values.slice(0, limit).filter(item => item && typeof item.key === "string"
        && typeof item.title === "string" && typeof item.artist === "string"
        && typeof item.artworkUrl === "string" && (!item.artworkUrl || item.artworkUrl.startsWith("data:image/jpeg;base64,")))
    } catch { /* First launch or an unreadable local history. */ }
  }

  observe(track: MusicTrack | null) {
    if (!track?.title || (track.status !== "playing" && track.status !== "paused")) return
    const key = identity(track)
    let play = this.plays[0]
    if (play?.key !== key) {
      if (track.status !== "playing") return
      play = { key, title: track.title, artist: track.artist, artworkUrl: "" }
      this.plays.unshift(play)
      this.plays.length = Math.min(limit, this.plays.length)
      this.lastArtwork = ""
    } else if (!track.artworkUrl || track.artworkUrl === this.lastArtwork) return

    // A higher-resolution cover often arrives a few polls after the title.
    if (track.artworkUrl) {
      this.lastArtwork = track.artworkUrl
      play.artworkUrl = this.thumbnail(track.artworkUrl) || play.artworkUrl
    }
    this.writes = this.writes.then(async () => {
      const tmp = this.file + ".tmp"
      await writeFile(tmp, JSON.stringify(this.plays), { mode: 0o600 })
      await rename(tmp, this.file)
    }).catch(() => { /* Keep in-memory history if the profile is read-only. */ })
  }

  previous(current: MusicTrack | null): GalleryItem[] {
    const skip = current && this.plays[0]?.key === identity(current) ? 1 : 0
    return this.plays.slice(skip, skip + limit - 1).map(({ title, artist, artworkUrl }) => ({ title, artist, artworkUrl }))
  }
}
