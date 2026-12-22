import type { CatalogMetadata, MusicCoverCache } from "./music-cover-cache"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { promisify } from "node:util"
import type { LyricLine, LyricsProvider, MusicControlRequest, MusicControls, MusicSnapshot, MusicSource, MusicTrack } from "../shared/contracts"
import { currentLyricIndex, lyricLookAheadMs, MusicPlaybackTimeline, playbackTime, type PlaybackTimeSource } from "../shared/music-timing"

const run = promisify(execFile)
const requestHeaders = {
  "User-Agent": "YangCi/1.0.1 (https://github.com/Yang-Ci/azoria_Pro)",
  Referer: "https://music.163.com/",
}

interface SidecarResponse { ok: boolean; result?: unknown; error?: string }
interface CachedLyrics { provider: MusicSnapshot["provider"]; lines: LyricLine[]; plainText: string; matchedTitle: string; matchedArtist: string }
interface PlaybackClock { key: string; positionMs: number; updatedAt: number; monotonicAt: number; playbackRate: number; status: MusicTrack["status"]; source: MusicTrack["positionSource"] }
interface ArtworkCache { url: string; retryAt: number; failures: number }

const noControls: MusicControls = { play: false, pause: false, previous: false, next: false, seek: false, shuffle: false, repeat: false }

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function displayText(value: string): string {
  return value
    .replace(/[\u0060\u00b4\u02bc\u2018\u2019\u2032\uff07]/g, "'")
    .replace(/[\u201c\u201d]/g, "\"")
    .replace(/[\u00a0\u1680\u2000-\u200b\u202f\u205f\u3000\ufeff]/g, " ")
    .replace(/[ \t]+/g, " ")
    .trim()
}

export function sourceName(sourceAppId: string): MusicTrack["source"] {
  const value = sourceAppId.toLowerCase()
  if (value.includes("qqmusic")) return "qqmusic"
  if (value.includes("qq音乐")) return "qqmusic"
  if (value.includes("cloudmusic") || value.includes("netease") || value.includes("网易云")) return "netease"
  return "other"
}

export function lyricProviderOrder(source: MusicSource): LyricsProvider[] {
  if (source === "netease") return ["netease", "qqmusic", "lrclib"]
  if (source === "qqmusic") return ["qqmusic", "netease", "lrclib"]
  return ["lrclib", "netease", "qqmusic"]
}

function sourceLabel(source: MusicTrack["source"]): string {
  if (source === "qqmusic") return "QQ 音乐"
  if (source === "netease") return "网易云音乐"
  return "Windows 媒体"
}

export function parseSyncedLyrics(raw: string): LyricLine[] {
  const lines: LyricLine[] = []
  const offset = Number(raw.match(/\[offset:\s*([+-]?\d{1,6})\s*\]/i)?.[1] ?? 0)
  for (const row of raw.replace(/\r/g, "").split("\n")) {
    const timestamps = [...row.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g)]
    if (!timestamps.length) continue
    const content = displayText(row.replace(/\[[^\]]*\]/g, ""))
    if (!content) continue
    for (const match of timestamps) {
      const fraction = (match[3] ?? "0").padEnd(3, "0").slice(0, 3)
      lines.push({ timeMs: Math.max(0, Number(match[1]) * 60_000 + Number(match[2]) * 1000 + Number(fraction) - offset), text: content })
    }
  }
  return lines.sort((left, right) => left.timeMs - right.timeMs)
}

export function estimatePlainLyrics(plainText: string, durationMs: number): LyricLine[] {
  const textLines = plainText
    .replace(/\r/g, "")
    .split("\n")
    .map(displayText)
    .filter(Boolean)
  if (!textLines.length) return []
  const estimatedDuration = durationMs > 0 ? durationMs : textLines.length * 5000
  const lineDuration = estimatedDuration / textLines.length
  return textLines.map((line, index) => ({
    timeMs: Math.floor(index * lineDuration),
    text: line,
  }))
}

function normalized(value: string): string {
  return value.toLowerCase().replace(/[\s·・,，.。!！?？'"“”‘’\-_/]/g, "")
}

export function artworkCacheKey(trackId: string, identityKey: string): string {
  // Chromium can reuse one MPRIS track ID for the lifetime of a browser tab.
  // Keep title and artist in the key so a browser track change fetches new art.
  return `${trackId || "unknown"}\u0000${identityKey}`
}

function coreTitle(value: string): string {
  return normalized(value.replace(/[（(][^）)]*[）)]/g, ""))
}

export function matchScore(track: Pick<MusicTrack, "title" | "artist">, title: string, artist: string): number {
  const wantedTitle = normalized(track.title)
  const wantedCore = coreTitle(track.title)
  const candidateTitle = normalized(title)
  const candidateCore = coreTitle(title)
  const wantedArtist = normalized(track.artist)
  const candidateArtist = normalized(artist)
  let score = 0
  if (wantedTitle === candidateTitle) score += 8
  else if (wantedCore && wantedCore === candidateCore) score += 6
  else if (wantedCore && (candidateCore.includes(wantedCore) || wantedCore.includes(candidateCore))) score += 3
  if (wantedArtist && candidateArtist === wantedArtist) score += 5
  else if (wantedArtist && candidateArtist && (candidateArtist.includes(wantedArtist) || wantedArtist.includes(candidateArtist))) score += 2
  else if (wantedArtist && candidateArtist) score -= 4
  return score
}

export function selectMediaSession(
  sessions: Array<Record<string, unknown>>,
  previous?: Pick<MusicTrack, "title" | "artist" | "source">,
): Record<string, unknown> | undefined {
  const candidates = sessions.filter((session) => Boolean(text(session.title)))
  const playing = candidates.find((session) => session.status === "playing")
  if (playing) return playing
  if (previous) {
    const sameTrack = candidates.find((session) => sourceName(text(session.sourceAppId)) === previous.source
      && normalized(text(session.title)) === normalized(previous.title)
      && normalized(text(session.artist)) === normalized(previous.artist))
    if (sameTrack) return sameTrack
    const samePlayer = candidates.find((session) => sourceName(text(session.sourceAppId)) === previous.source)
    if (samePlayer) return samePlayer
  }
  return candidates.find((session) => session.status === "paused") ?? candidates[0]
}

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    const response = await fetch(url, { ...init, headers: { ...requestHeaders, ...init?.headers }, signal: controller.signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response.json()
  } finally {
    clearTimeout(timer)
  }
}

// Prefer the right recording when studio, live and edited versions share a name.
function recordingScore(track: MusicTrack, title: string, artist: string, album: string, durationMs: number) {
  const score = matchScore(track, title, artist)
  if (score < 6) return score
  const delta = Math.abs(track.durationMs - durationMs)
  const length = !track.durationMs || !durationMs ? 0 : delta <= 2000 ? 3 : delta > 10000 ? -10 : -1
  return score + length + (album && normalized(album) === normalized(track.album) ? 2 : 0)
}

async function fromLrclib(track: MusicTrack): Promise<CachedLyrics | null> {
  const query = new URLSearchParams({ track_name: track.title, artist_name: track.artist })
  const payload = await fetchJson(`https://lrclib.net/api/search?${query}`)
  if (!Array.isArray(payload)) return null
  const candidates = payload.filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
    .map((entry) => ({ entry, score: recordingScore(track, text(entry.trackName), text(entry.artistName), text(entry.albumName), Number(entry.duration) * 1000) }))
    .sort((left, right) => right.score - left.score)
  const best = candidates[0]
  if (!best || best.score < 6) return null
  const synced = text(best.entry.syncedLyrics)
  const plain = text(best.entry.plainLyrics)
  const lines = parseSyncedLyrics(synced)
  if (!lines.length && !plain) return null
  return { provider: "lrclib", lines, plainText: plain, matchedTitle: text(best.entry.trackName), matchedArtist: text(best.entry.artistName) }
}

async function fromNetease(track: MusicTrack): Promise<CachedLyrics | null> {
  const directId = neteaseSongId(track.trackId)
  if (directId) {
    const lyricPayload = await fetchJson(`https://music.163.com/api/song/lyric?id=${encodeURIComponent(directId)}&lv=1&kv=1&tv=-1`) as {
      lrc?: { lyric?: unknown }
    }
    const raw = text(lyricPayload.lrc?.lyric)
    const lines = parseSyncedLyrics(raw)
    if (lines.length) return {
      provider: "netease",
      lines,
      plainText: lines.map((line) => line.text).join("\n"),
      matchedTitle: track.title,
      matchedArtist: track.artist,
    }
  }
  const body = new URLSearchParams({ s: `${track.title} ${track.artist}`.trim(), type: "1", limit: "10", offset: "0" })
  const payload = await fetchJson("https://music.163.com/api/search/get", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  }) as { result?: { songs?: Array<Record<string, unknown>> } }
  const songs = Array.isArray(payload.result?.songs) ? payload.result.songs : []
  const candidates = songs.map((song) => {
    const artists = Array.isArray(song.artists) ? song.artists as Array<Record<string, unknown>> : []
    const artist = artists.map((item) => text(item.name)).filter(Boolean).join("/")
    return { song, artist, score: recordingScore(track, text(song.name), artist, text((song.album as {name?: string})?.name), Number(song.duration)) }
  }).sort((left, right) => right.score - left.score)
  const best = candidates[0]
  if (!best || best.score < 6 || (!Number.isInteger(best.song.id) && typeof best.song.id !== "string")) return null
  const lyricPayload = await fetchJson(`https://music.163.com/api/song/lyric?id=${encodeURIComponent(String(best.song.id))}&lv=1&kv=1&tv=-1`) as {
    lrc?: { lyric?: unknown }
  }
  const raw = text(lyricPayload.lrc?.lyric)
  const lines = parseSyncedLyrics(raw)
  if (!lines.length) return null
  return { provider: "netease", lines, plainText: lines.map((line) => line.text).join("\n"), matchedTitle: text(best.song.name), matchedArtist: best.artist }
}

// Chromium exports small PNG previews through MPRIS. Read only the IHDR
// dimensions so large player artwork never triggers a catalog lookup.
function isSmallPng(url: string): boolean {
  const prefix = "data:image/png;base64,"
  if (!url.startsWith(prefix)) return false
  const header = Buffer.from(url.slice(prefix.length, prefix.length + 32), "base64")
  return header.length === 24 && header.toString("ascii", 12, 16) === "IHDR"
    && Math.max(header.readUInt32BE(16), header.readUInt32BE(20)) < 700
}

/** Song metadata can fill missing artwork/duration, but never playback position. */
async function neteaseMetadata(track: MusicTrack): Promise<CatalogMetadata | null> {
  const upgrade = track.source !== "netease"
  let id = upgrade ? null : neteaseSongId(track.trackId)
  if (!id) {
    if (!track.title || !track.artist) return null
    const body = new URLSearchParams({ s: `${track.title} ${track.artist}`, type: "1", limit: "10", offset: "0" })
    const payload = await fetchJson("https://music.163.com/api/search/get", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body }) as { result?: { songs?: Array<Record<string, unknown>> } }
    const matches = (payload.result?.songs ?? []).map(song => {
      const artists = Array.isArray(song.artists) ? song.artists as Array<Record<string, unknown>> : []
      const artist = artists.map(item => text(item.name)).filter(Boolean).join("/")
      const exactTitle = normalized(text(song.name)) === normalized(track.title)
      const exactArtist = normalized(artist) === normalized(track.artist) || artists.some(item => normalized(text(item.name)) === normalized(track.artist))
      if (upgrade) {
        // Different releases of the same recording often have different covers.
        const album = text((song.album as { name?: unknown } | undefined)?.name)
        if (track.album && normalized(album) !== normalized(track.album)) return { song, score: 0 }
        if (track.durationMs && typeof song.duration === "number" && Math.abs(track.durationMs - song.duration) > 3000) return { song, score: 0 }
      }
      return { song, score: exactTitle && exactArtist ? matchScore(track, text(song.name), artist) : 0 }
    }).sort((a, b) => b.score - a.score)
    const best = matches[0]
    if (!best || best.score < 10 || (typeof best.song.id !== "string" && !Number.isSafeInteger(best.song.id))) return null
    id = String(best.song.id)
  }
  if (!/^\d+$/.test(id)) return null
  const payload = await fetchJson(`https://music.163.com/api/song/detail/?ids=${encodeURIComponent(`[${id}]`)}`) as { songs?: Array<Record<string, unknown>> }
  const song = payload.songs?.find(item => String(item.id) === id)
  if (!song) return null
  const durationMs = typeof song.duration === "number" && Number.isFinite(song.duration) && song.duration > 0 && song.duration <= 86_400_000 ? song.duration : 0
  const album = song.album && typeof song.album === "object" ? song.album as Record<string, unknown> : {}
  return { durationMs, artworkUrl: await neteaseArtwork(text(album.picUrl)) }
}

export async function neteaseArtwork(address: string): Promise<string> {
  return await artworkAtSize(address, 1200) || artworkAtSize(address, 960)
}

async function artworkAtSize(address: string, sizePx: number): Promise<string> {
  let artworkUrl = ""
  try {
    const url = new URL(address)
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("invalid artwork protocol")
    if (!/(^|\.)music\.126\.net$/i.test(url.hostname)) throw new Error("invalid artwork host")
    url.protocol = "https:"
    if (url.port || url.username || url.password) return ""
    url.search = `?param=${sizePx}y${sizePx}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      const response = await fetch(url, { headers: requestHeaders, signal: controller.signal, redirect: "error" })
      const finalUrl = new URL(response.url)
      const type = (response.headers.get("content-type") ?? "").split(";")[0]!.toLowerCase()
      if (!response.ok || finalUrl.protocol !== "https:" || !/(^|\.)music\.126\.net$/i.test(finalUrl.hostname) || !["image/jpeg", "image/jpg", "image/png", "image/webp"].includes(type)) throw new Error("invalid artwork response")
      if (Number(response.headers.get("content-length")) > 2 * 1024 * 1024 || !response.body) throw new Error("artwork too large")
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let size = 0
      for (;;) {
        const item = await reader.read()
        if (item.done) break
        size += item.value.byteLength
        if (size > 2 * 1024 * 1024) { await reader.cancel(); throw new Error("artwork too large") }
        chunks.push(item.value)
      }
      if (size) artworkUrl = `data:${type === "image/jpg" ? "image/jpeg" : type};base64,${Buffer.concat(chunks).toString("base64")}`
    } finally { clearTimeout(timer) }
  } catch { /* Keep the player preview on network errors. */ }
  return artworkUrl
}

export function neteaseSongId(trackId: string): string | null {
  return /^NCM-(\d+)$/i.exec(trackId.trim())?.[1] ?? null
}

function decodeEntities(value: string): string {
  return value.replace(/&#58;/g, ":").replace(/&#46;/g, ".").replace(/&apos;/g, "'")
    .replace(/&quot;/g, "\"").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
}

async function fromQqMusic(track: MusicTrack): Promise<CachedLyrics | null> {
  const query = new URLSearchParams({ format: "json", key: `${track.title} ${track.artist}`.trim() })
  const payload = await fetchJson(`https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?${query}`, {
    headers: { Referer: "https://y.qq.com/" },
  }) as { data?: { song?: { itemlist?: Array<Record<string, unknown>> } } }
  const songs = Array.isArray(payload.data?.song?.itemlist) ? payload.data.song.itemlist : []
  const candidates = songs.map((song) => ({
    song,
    score: matchScore(track, text(song.name), text(song.singer)),
  })).sort((left, right) => right.score - left.score)
  const best = candidates[0]
  const songMid = text(best?.song.mid)
  if (!best || best.score < 6 || !/^[A-Za-z0-9]{8,32}$/.test(songMid)) return null
  const lyricQuery = new URLSearchParams({ songmid: songMid, format: "json", nobase64: "1" })
  const lyricPayload = await fetchJson(`https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?${lyricQuery}`, {
    headers: { Referer: "https://y.qq.com/" },
  }) as { lyric?: unknown }
  const raw = decodeEntities(text(lyricPayload.lyric))
  const lines = parseSyncedLyrics(raw)
  if (!lines.length) return null
  return {
    provider: "qqmusic",
    lines,
    plainText: lines.map((line) => line.text).join("\n"),
    matchedTitle: text(best.song.name),
    matchedArtist: text(best.song.singer),
  }
}

// Cover art can contain an inline image. Keep fewer covers than text entries.
class TrackCache<T> extends Map<string, T> {
  constructor(private readonly capacity: number) { super() }

  override get(key: string): T | undefined {
    const value = super.get(key)
    if (value !== undefined) {
      this.delete(key)
      super.set(key, value)
    }
    return value
  }

  override set(key: string, value: T): this {
    this.delete(key)
    super.set(key, value)
    if (this.size > this.capacity) this.delete(this.keys().next().value!)
    return this
  }
}

export class MusicManager {
  private cache = new TrackCache<CachedLyrics>(128)
  private clock?: PlaybackClock
  private lastTrack?: MusicTrack
  private unknownSince?: number
  private artwork = new TrackCache<ArtworkCache>(12)
  private latestSnapshot: MusicSnapshot = { available: false, track: null, provider: null, lines: [], plainText: "", message: "正在检测音乐播放器", syncReady: false }
  private pollTimer?: NodeJS.Timeout
  private pollInFlight = false
  private snapshotInFlight?: Promise<MusicSnapshot>
  private readonly timeline: MusicPlaybackTimeline
  private readonly artworkRequests = new Map<string, Promise<void>>()
  private readonly lyricRequests = new Map<string, Promise<void>>()
  private readonly lyricRetryAt = new TrackCache<number>(128)
  private readonly catalog = new TrackCache<CatalogMetadata>(12)
  private readonly catalogRequests = new Map<string, Promise<void>>()
  private readonly catalogRetryAt = new TrackCache<number>(128)

  constructor(private readonly sidecarBinary: string, private readonly time: PlaybackTimeSource = playbackTime, private readonly covers?: MusicCoverCache) {
    this.timeline = new MusicPlaybackTimeline(time)
  }

  private publish?: (snapshot: MusicSnapshot) => void

  startPolling(publish?: (snapshot: MusicSnapshot) => void): void {
    this.publish = publish
    if (this.pollTimer) return
    const update = () => {
      if (this.pollInFlight) return
      this.pollInFlight = true
      void this.snapshot().finally(() => { this.pollInFlight = false })
    }
    update()
    this.pollTimer = setInterval(update, 750)
    this.pollTimer.unref()
  }

  touchStatus(): Record<string, unknown> {
    const track = this.latestSnapshot.track
    const clean = (value: string, maxBytes: number) => {
      const normalizedValue = displayText(value.replace(/[\\"|\r\n]/g, " "))
      let result = ""
      for (const character of normalizedValue) {
        if (Buffer.byteLength(result + character, "utf8") > maxBytes) break
        result += character
      }
      return result
    }
    const mode = track?.shuffleActive ? "shuffle"
      : track?.repeatMode === "track" ? "track"
        : track?.repeatMode === "list" ? "list"
          : track?.repeatMode === "none" ? "order" : "unknown"
    const positionMs = track ? this.timeline.position(track) : 0
    const lyrics = this.latestSnapshot.lines.length
      ? this.latestSnapshot.lines
      : estimatePlainLyrics(this.latestSnapshot.plainText, track?.durationMs ?? 0)
    const lyricIndex = currentLyricIndex(lyrics, positionMs + lyricLookAheadMs)
    return {
      musicAvailable: Boolean(track),
      musicCanSeek: Boolean(track?.controls?.seek && track.durationMs > 0),
      musicArtworkHash: this.touchArtwork().hash,
      musicTitle: clean(track?.title ?? "", 72),
      musicArtist: clean(track?.artist ?? "", 48),
      musicPlaying: track?.status === "playing",
      musicMode: mode,
      musicSource: track?.source ?? "other",
      musicPositionMs: Math.max(0, Math.round(positionMs)),
      musicDurationMs: Math.max(0, Math.round(track?.durationMs ?? 0)),
      musicLyricPrevious: clean(lyricIndex > 0 ? lyrics[lyricIndex - 1]?.text ?? "" : "", 108),
      musicLyricCurrent: clean(lyricIndex >= 0 ? lyrics[lyricIndex]?.text ?? "" : "", 108),
      musicLyricNext: clean(lyrics[lyricIndex + 1]?.text ?? "", 108),
      musicLyricPrevious2: clean(lyricIndex >= 2 ? lyrics[lyricIndex - 2]?.text ?? "" : "", 108),
      musicLyricPrevious3: clean(lyricIndex >= 3 ? lyrics[lyricIndex - 3]?.text ?? "" : "", 108),
      musicLyricNext2: clean(lyrics[lyricIndex + 2]?.text ?? "", 108),
      musicLyricNext3: clean(lyrics[lyricIndex + 3]?.text ?? "", 108),
    }
  }

  private touchArtworkCache = { url: "", hash: "" }

  touchArtwork() {
    const url = this.latestSnapshot.track?.artworkUrl ?? ""
    if (url !== this.touchArtworkCache.url) {
      this.touchArtworkCache = { url, hash: url ? createHash("sha256").update(url).digest("hex") : "" }
    }
    return this.touchArtworkCache
  }

  private async sidecar(request: Record<string, unknown>, maxBuffer = 256 * 1024): Promise<unknown> {
    const { stdout } = await run(this.sidecarBinary, [JSON.stringify(request)], {
      timeout: 5000,
      windowsHide: true,
      maxBuffer,
    })
    const response = JSON.parse(stdout) as SidecarResponse
    if (!response.ok) throw new Error(response.error || "媒体组件请求失败")
    return response.result
  }

  private sessions(result: unknown): Array<Record<string, unknown>> {
    if (!result || typeof result !== "object") return []
    const value = result as Record<string, unknown>
    return Array.isArray(value.sessions)
      ? value.sessions.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      : [value]
  }

  private async currentTrack(): Promise<MusicTrack | null> {
    if (!existsSync(this.sidecarBinary)) throw new Error("媒体检测组件不可用")
    const sessions = this.sessions(await this.sidecar({ operation: "current_media" }))
    const value = selectMediaSession(sessions, this.lastTrack)
    if (!value) return null
    const title = text(value.title)
    if (!title) return null
    const sourceAppId = text(value.sourceAppId)
    const source = sourceName(sourceAppId)
    const key = `${source}\u0000${normalized(title)}\u0000${normalized(text(value.artist))}`
    const trackId = text(value.trackId)
    const version = text(value.artworkVersion)
    const catalogKey = artworkCacheKey(trackId, `${key}\u0000${normalized(text(value.album))}`)
    const artworkKey = version ? `${catalogKey}\u0000${version}` : catalogKey
    const artwork = this.artwork.get(artworkKey)
    // MPRIS can publish the title before the cover. Wait for a nonempty hint
    // without spawning a second process. Other platforms omit the hint.
    const canRead = value.artworkVersion !== ""
    if (canRead && !artwork?.url && (!artwork || this.time.monotonicNow() >= artwork.retryAt) && !this.artworkRequests.has(artworkKey)) {
      const request = Promise.resolve().then(async () => {
        let url = ""
        try {
          const withArtwork = this.sessions(await this.sidecar({ operation: "current_media", include_artwork: true }, 12 * 1024 * 1024))
          const session = withArtwork.find((candidate) => text(candidate.sourceAppId).toLowerCase() === sourceAppId.toLowerCase()
            && normalized(text(candidate.title)) === normalized(title) && normalized(text(candidate.artist)) === normalized(text(value.artist))
            && (!version || text(candidate.artworkVersion) === version))
          url = text(session?.artworkUrl)
        } catch { /* Keep polling playback while artwork is unavailable. */ }
        const failures = url ? 0 : (artwork?.failures ?? 0) + 1
        const retryDelay = Math.min(30_000, 250 * 2 ** (failures - 1))
        this.artwork.set(artworkKey, { url, failures, retryAt: this.time.monotonicNow() + retryDelay })
      }).finally(() => { this.artworkRequests.delete(artworkKey) })
      this.artworkRequests.set(artworkKey, request)
    }
    let status: MusicTrack["status"] = value.status === "playing" ? "playing"
      : value.status === "paused" ? "paused" : value.status === "stopped" ? "stopped" : "unknown"
    if (status === "unknown") {
      this.unknownSince ??= this.time.monotonicNow()
      if (this.clock?.key === key && this.clock.status === "playing" && this.time.monotonicNow() - this.unknownSince < 2500) status = "playing"
    } else {
      this.unknownSince = undefined
    }
    const rawPosition = typeof value.positionMs === "number" && Number.isFinite(value.positionMs) ? Math.max(0, value.positionMs) : null
    const rawDuration = typeof value.durationMs === "number" && Number.isFinite(value.durationMs) ? Math.max(0, value.durationMs) : 0
    const sampledAt = typeof value.sampledAt === "number" && Number.isFinite(value.sampledAt) ? value.sampledAt : this.time.wallNow()
    const playbackRate = typeof value.playbackRate === "number" && Number.isFinite(value.playbackRate) ? value.playbackRate : 1
    const monotonicNow = this.time.monotonicNow()
    const wallNow = this.time.wallNow()
    const monotonicAt = monotonicNow - Math.max(0, wallNow - sampledAt)
    const reportedSource = value.positionSource === "system" || value.positionSource === "accessibility" ? value.positionSource : null
    const rawControls = value.controls && typeof value.controls === "object" ? value.controls as Record<string, unknown> : {}
    const reportedShuffle = typeof value.shuffleActive === "boolean" ? value.shuffleActive : undefined
    const reportedRepeat = value.repeatMode === "none" || value.repeatMode === "track" || value.repeatMode === "list" ? value.repeatMode : undefined
    const controls: MusicControls = {
      play: rawControls.play === true,
      pause: rawControls.pause === true,
      previous: rawControls.previous === true,
      next: rawControls.next === true,
      seek: rawControls.seek === true,
      shuffle: rawControls.shuffle === true,
      repeat: rawControls.repeat === true,
    }
    if (!this.clock || this.clock.key !== key) {
      this.clock = { key, positionMs: rawPosition ?? 0, updatedAt: rawPosition === null ? wallNow : sampledAt, monotonicAt: rawPosition === null ? monotonicNow : monotonicAt, playbackRate, status, source: reportedSource ?? "estimated" }
    } else if (rawPosition !== null && reportedSource) {
      this.clock = { key, positionMs: rawPosition, updatedAt: sampledAt, monotonicAt, playbackRate, status, source: reportedSource }
    } else {
      const elapsed = this.clock.status === "playing" ? Math.max(0, monotonicNow - this.clock.monotonicAt) : 0
      this.clock = {
        ...this.clock,
        source: this.clock.source === "manual" ? "manual" : "estimated",
        positionMs: this.clock.positionMs + elapsed * this.clock.playbackRate,
        updatedAt: wallNow,
        monotonicAt: monotonicNow,
        playbackRate,
        status,
      }
    }
    const positionMs = this.clock.positionMs
    const metadata = this.catalog.get(catalogKey)
    const durationMs = rawDuration || (source === "netease" ? metadata?.durationMs ?? 0 : 0)
    const track: MusicTrack = {
      title,
      artist: text(value.artist),
      album: text(value.album),
      trackId,
      artworkUrl: artwork?.url || "",
      sourceAppId,
      source,
      status,
      positionMs: durationMs > 0 ? Math.min(positionMs, durationMs) : positionMs,
      durationMs,
      playbackRate,
      sampledAt: this.clock.updatedAt,
      positionSource: this.clock.source,
      shuffleActive: reportedShuffle ?? null,
      repeatMode: reportedRepeat ?? "unknown",
      controls: sourceAppId ? controls : noControls,
      detectedBy: value.detectedBy === "window" || value.detectedBy === "mpris" || value.detectedBy === "mediaremote" || value.detectedBy === "app-script" ? value.detectedBy : "smtc",
    }
    this.lastTrack = track
    this.timeline.sample(track)
    // Give a local cover one short opportunity to arrive with the first
    // snapshot, rather than waiting for the next 750 ms playback poll.
    const pending = this.artworkRequests.get(artworkKey)
    if (version && pending) {
      let deadline: NodeJS.Timeout | undefined
      try {
        await Promise.race([pending, new Promise<void>(resolve => { deadline = setTimeout(resolve, 45) })])
      } finally { clearTimeout(deadline) }
      track.artworkUrl = this.artwork.get(artworkKey)?.url || track.artworkUrl
    }
    const preview = track.detectedBy === "mpris" && isSmallPng(track.artworkUrl)
    if (metadata?.artworkUrl && (preview || !track.artworkUrl)) track.artworkUrl = metadata.artworkUrl
    if ((track.source === "netease" && (!rawDuration || !track.artworkUrl)) ||
        (preview && track.artist && !metadata?.artworkUrl)) {
      const lookup = this.loadCatalog(track, catalogKey)
      if (lookup && this.covers) {
        // Allow a local hit in this snapshot. Never wait for online matching.
        let timer: NodeJS.Timeout | undefined
        try {
          await Promise.race([lookup, new Promise<void>(resolve => { timer = setTimeout(resolve, 15) })])
        } finally { clearTimeout(timer) }
        const hit = this.catalog.get(catalogKey)
        if (hit?.artworkUrl && (preview || !track.artworkUrl)) track.artworkUrl = hit.artworkUrl
        if (source === "netease" && !rawDuration && hit?.durationMs) track.durationMs = hit.durationMs
      }
    }
    return track
  }

  private loadCatalog(track: MusicTrack, key: string): Promise<void> | undefined {
    const cached = this.catalog.get(key)
    if ((cached?.durationMs && cached.artworkUrl) || this.catalogRequests.has(key) || (this.catalogRetryAt.get(key) ?? 0) > this.time.monotonicNow()) return
    // Browser session IDs and temporary artwork paths change on restart.
    const identity = JSON.stringify([track.source, normalized(track.title), normalized(track.artist),
      normalized(track.album), neteaseSongId(track.trackId) ?? Math.round(track.durationMs / 1000)])
    const request = Promise.resolve().then(async () => {
      const saved = await this.covers?.read(identity)
      if (saved) return saved
      const fresh = await this.fetchCatalog(track)
      if (fresh?.artworkUrl) await this.covers?.write(identity, fresh)
      return fresh
    }).then(metadata => {
      if (metadata) this.catalog.set(key, { durationMs: metadata.durationMs || cached?.durationMs || 0, artworkUrl: metadata.artworkUrl || cached?.artworkUrl || "" })
      this.catalogRetryAt.set(key, this.time.monotonicNow() + (track.source === "netease" ? 30_000 : 300_000))
    }).catch(() => { this.catalogRetryAt.set(key, this.time.monotonicNow() + 30_000) }).finally(() => { this.catalogRequests.delete(key) })
    this.catalogRequests.set(key, request)
    return request
  }

  private fetchCatalog(track: MusicTrack): Promise<CatalogMetadata | null> { return neteaseMetadata(track) }

  private async findLyrics(track: MusicTrack): Promise<CachedLyrics | null> {
    const key = this.lyricKey(track)
    if (this.cache.has(key)) return this.cache.get(key) ?? null
    const providers = { netease: fromNetease, qqmusic: fromQqMusic, lrclib: fromLrclib }
    let plainFallback: CachedLyrics | null = null
    for (const providerId of lyricProviderOrder(track.source)) {
      try {
        const lyrics = await providers[providerId](track)
        if (!lyrics) continue
        if (lyrics.lines.length) { this.cache.set(key, lyrics); return lyrics }
        plainFallback ??= lyrics
      } catch { /* Try the next provider. */ }
    }
    if (plainFallback) this.cache.set(key, plainFallback)
    return plainFallback
  }

  async calibrate(positionMs: number): Promise<MusicSnapshot> {
    if (!this.clock || !this.lastTrack || !Number.isFinite(positionMs) || positionMs < 0 || positionMs > 86_400_000) {
      throw new Error("歌词定位位置无效")
    }
    this.clock = { ...this.clock, positionMs, updatedAt: this.time.wallNow(), monotonicAt: this.time.monotonicNow(), source: "manual" }
    return this.snapshot()
  }

  async control(request: MusicControlRequest): Promise<MusicSnapshot> {
    if (!this.lastTrack?.sourceAppId || !request || typeof request !== "object") throw new Error("没有可控制的音乐播放器")
    const allowed = new Set(["play", "pause", "previous", "next", "seek", "set-shuffle", "set-repeat", "cycle-repeat", "toggle-shuffle", "cycle-play-mode"])
    if (!allowed.has(request.action)) throw new Error("媒体控制操作无效")
    if (request.action === "seek" && (!Number.isFinite(request.positionMs) || request.positionMs < 0 || request.positionMs > 86_400_000)) {
      throw new Error("播放位置无效")
    }
    const payload: Record<string, unknown> = {
      operation: "control_media",
      source_app_id: this.lastTrack.sourceAppId,
      action: request.action,
    }
    if (request.action === "cycle-play-mode") {
      if (process.platform !== "win32" || this.lastTrack.source !== "netease") throw new Error("当前播放器不支持组合播放模式切换")
      const sessions = this.sessions(await this.sidecar({ operation: "current_media" }))
      const current = sessions.find((session) => text(session.sourceAppId).toLowerCase() === String(payload.source_app_id).toLowerCase())
      const shuffleActive = typeof current?.shuffleActive === "boolean" ? current.shuffleActive : this.lastTrack.shuffleActive
      const repeatMode = current?.repeatMode === "none" || current?.repeatMode === "list" || current?.repeatMode === "track"
        ? current.repeatMode : this.lastTrack.repeatMode
      // InfLink only forwards a request when the supplied SMTC value differs
      // from the published value, then advances NetEase's internal mode once.
      if (shuffleActive === true) {
        payload.action = "set-repeat"
        payload.repeat_mode = "none"
      } else if (repeatMode === "track") {
        payload.action = "set-shuffle"
        payload.enabled = true
      } else if (repeatMode === "list") {
        payload.action = "set-repeat"
        payload.repeat_mode = "track"
      } else if (repeatMode === "none") {
        payload.action = "set-repeat"
        payload.repeat_mode = "list"
      } else {
        payload.action = "cycle-repeat"
      }
    }
    if (request.action === "cycle-repeat" || request.action === "toggle-shuffle") {
      if (request.action === "cycle-repeat") {
        if (process.platform === "win32" && this.lastTrack.source === "netease") {
          // InfLink maps every SMTC repeat-change request to the player's own
          // toggleRepeat action. Let NetEase advance from its real internal state.
          payload.action = "cycle-repeat"
        } else {
          const sessions = this.sessions(await this.sidecar({ operation: "current_media" }))
          const current = sessions.find((session) => text(session.sourceAppId).toLowerCase() === String(payload.source_app_id).toLowerCase())
          if (!current || !["none", "list", "track"].includes(String(current.repeatMode))) throw new Error("播放器未提供当前循环模式，请在播放器内切换")
          payload.action = "set-repeat"
          payload.repeat_mode = current.repeatMode === "none" ? "list" : current.repeatMode === "list" ? "track" : "none"
        }
      } else {
        const sessions = this.sessions(await this.sidecar({ operation: "current_media" }))
        const current = sessions.find((session) => text(session.sourceAppId).toLowerCase() === String(payload.source_app_id).toLowerCase())
        if (typeof current?.shuffleActive !== "boolean") throw new Error("播放器未提供当前随机模式，请在播放器内切换")
        payload.action = "set-shuffle"
        payload.enabled = !current.shuffleActive
      }
    }
    if (request.action === "seek") payload.position_ms = Math.round(request.positionMs)
    if (request.action === "set-shuffle") payload.enabled = request.enabled
    if (request.action === "set-repeat") payload.repeat_mode = request.repeatMode
    const result = await this.sidecar(payload)
    if (!result || typeof result !== "object" || (result as Record<string, unknown>).acknowledged !== true) {
      throw new Error("播放器没有执行此操作")
    }
    if (this.clock && request.action === "seek") {
      this.clock = { ...this.clock, positionMs: request.positionMs, updatedAt: this.time.wallNow(), monotonicAt: this.time.monotonicNow(), source: "system" }
    } else if (this.clock && (request.action === "play" || request.action === "pause")) {
      const now = this.time.monotonicNow()
      const positionMs = this.clock.positionMs + (this.clock.status === "playing" ? Math.max(0, now - this.clock.monotonicAt) * this.clock.playbackRate : 0)
      this.clock = { ...this.clock, positionMs, updatedAt: this.time.wallNow(), monotonicAt: now, status: request.action === "play" ? "playing" : "paused" }
    }
    await new Promise((resolve) => setTimeout(resolve, 120))
    const pendingSnapshot = this.snapshotInFlight
    if (pendingSnapshot) await pendingSnapshot.catch(() => undefined)
    return this.snapshot()
  }

  snapshot(): Promise<MusicSnapshot> {
    if (this.snapshotInFlight) return this.snapshotInFlight
    const request = this.collectSnapshot()
    this.snapshotInFlight = request
    const clear = () => {
      if (this.snapshotInFlight === request) this.snapshotInFlight = undefined
    }
    void request.then(clear, clear)
    return request
  }

  private async collectSnapshot(): Promise<MusicSnapshot> {
    let snapshot: MusicSnapshot
    try {
      const track = await this.currentTrack()
      if (!track) snapshot = { available: false, track: null, provider: null, lines: [], plainText: "", message: "没有检测到正在播放的音乐", syncReady: false }
      else {
        const key = this.lyricKey(track)
        const lyrics = this.cache.get(key)
        if (!lyrics) snapshot = { available: true, track, provider: null, lines: [], plainText: "", message: `已识别 ${sourceLabel(track.source)}，${this.lyricRetryAt.has(key) ? "暂未匹配到歌词" : "正在匹配歌词"}`, syncReady: false }
        else {
          const providerLabel = lyrics.provider === "netease" ? "网易云音乐" : lyrics.provider === "qqmusic" ? "QQ 音乐" : "LRCLIB"
          const syncReady = track.positionSource === "system"
            || track.positionSource === "accessibility"
            || track.positionSource === "manual"
          snapshot = { available: true, track, ...lyrics, message: `已从${providerLabel}获取歌词`, syncReady }
        }
      }
    } catch {
      snapshot = { available: false, track: null, provider: null, lines: [], plainText: "", message: "暂时无法读取播放器", syncReady: false }
    }
    this.latestSnapshot = snapshot
    if (snapshot.track) this.loadLyrics(snapshot.track)
    const result = this.projectSnapshot(snapshot)
    this.publish?.(result)
    return result
  }

  private projectSnapshot(snapshot: MusicSnapshot) {
    return snapshot.track ? { ...snapshot, track: { ...snapshot.track, positionMs: this.timeline.position(snapshot.track), sampledAt: this.time.wallNow() } } : snapshot
  }

  private lyricKey(track: MusicTrack): string {
    return JSON.stringify([track.source, track.trackId, normalized(track.title), normalized(track.artist), normalized(track.album)])
  }

  private loadLyrics(track: MusicTrack): void {
    const key = this.lyricKey(track)
    if (this.cache.has(key) || this.lyricRequests.has(key) || (this.lyricRetryAt.get(key) ?? 0) > this.time.monotonicNow()) return
    const request = Promise.resolve().then(() => this.findLyrics(track)).then((lyrics) => {
      if (!lyrics) { this.lyricRetryAt.set(key, this.time.monotonicNow() + 30_000); return }
      this.cache.set(key, lyrics)
      this.lyricRetryAt.delete(key)
      const current = this.latestSnapshot.track
      if (!current || this.lyricKey(current) !== key) return
      const provider = lyrics.provider === "netease" ? "网易云音乐" : lyrics.provider === "qqmusic" ? "QQ 音乐" : "LRCLIB"
      this.latestSnapshot = { ...this.latestSnapshot, ...lyrics, syncReady: ["system", "accessibility", "manual"].includes(current.positionSource), message: `已从${provider}获取歌词` }
      this.publish?.(this.projectSnapshot(this.latestSnapshot))
    }).catch(() => { this.lyricRetryAt.set(key, this.time.monotonicNow() + 30_000) })
      .finally(() => { this.lyricRequests.delete(key) })
    this.lyricRequests.set(key, request)
  }
}
