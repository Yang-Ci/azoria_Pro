import { useCallback, useEffect, useRef, useState } from "react"
import type { MusicControlRequest, MusicSnapshot, MusicTrack } from "../../../shared/contracts"
import { currentLyricIndex, desktopLyricPosition, MusicPlaybackTimeline, projectedMusicPosition } from "../../../shared/music-timing"

const storageKey = "yangci.lyric-offsets.v1"

function readOffsets(): Map<string, number> {
  try {
    const entries: [string, number][] = JSON.parse(localStorage.getItem(storageKey) ?? "[]")
    return new Map(entries.filter(([key, ms]) => typeof key === "string" && Number.isFinite(ms) && Math.abs(ms) <= 10000))
  } catch { return new Map() }
}

function useSongOffset(track: MusicTrack | null) {
  const [offsets, setOffsets] = useState(readOffsets)
  const key = JSON.stringify([track?.artist, track?.title, track?.album])
  useEffect(() => {
    const update = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) setOffsets(readOffsets())
    }
    window.addEventListener("storage", update)
    return () => window.removeEventListener("storage", update)
  }, [])
  const setOffset = (ms: number) => {
    const next = new Map(offsets)
    next.delete(key)
    if (ms) next.set(key, ms)
    if (next.size > 100) next.delete(next.keys().next().value!)
    setOffsets(next)
    try { localStorage.setItem(storageKey, JSON.stringify([...next])) } catch { /* Session only. */ }
  }
  return { offsetMs: offsets.get(key) ?? 0, setOffset }
}

const empty: MusicSnapshot = {
  available: false,
  track: null,
  provider: null,
  lines: [],
  plainText: "",
  message: "正在检测音乐播放器",
  syncReady: false,
}

export function formatTime(milliseconds: number) {
  const totalSeconds = Math.floor(Math.max(0, milliseconds) / 1000)
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, "0")}`
}

export function neteasePlaybackMode(track: MusicTrack) {
  if (track.shuffleActive) return "shuffle"
  if (track.repeatMode === "track") return "track"
  if (track.repeatMode === "list") return "list"
  if (track.repeatMode === "none") return "order"
  return "unknown"
}

export function optimisticMusicControl(snapshot: MusicSnapshot, request: MusicControlRequest, positionMs?: number): MusicSnapshot {
  if (!snapshot.track) return snapshot
  const now = Date.now()
  const track = { ...snapshot.track, positionMs: positionMs ?? projectedMusicPosition(snapshot.track, now), sampledAt: now }
  if (request.action === "play") track.status = "playing"
  if (request.action === "pause") track.status = "paused"
  if (request.action === "seek") track.positionMs = request.positionMs
  if (request.action === "set-shuffle") track.shuffleActive = request.enabled
  if (request.action === "set-repeat") track.repeatMode = request.repeatMode
  if (request.action === "toggle-shuffle" && track.shuffleActive !== null) track.shuffleActive = !track.shuffleActive
  if (request.action === "cycle-repeat") {
    track.repeatMode = track.repeatMode === "none" ? "list" : track.repeatMode === "list" ? "track" : track.repeatMode === "track" ? "none" : "unknown"
  }
  if (request.action === "cycle-play-mode") {
    const mode = neteasePlaybackMode(track)
    if (mode === "order") { track.shuffleActive = false; track.repeatMode = "list" }
    if (mode === "list") { track.shuffleActive = false; track.repeatMode = "track" }
    if (mode === "track") { track.shuffleActive = true; track.repeatMode = "list" }
    if (mode === "shuffle") { track.shuffleActive = false; track.repeatMode = "none" }
  }
  return { ...snapshot, track }
}

export function useMusicPlayer() {
  const timeline = useRef(new MusicPlaybackTimeline()).current
  const [snapshot, setSnapshot] = useState(empty)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [controlError, setControlError] = useState("")
  const [seekingMs, setSeekingMs] = useState<number | null>(null)
  const refreshingRef = useRef(false)
  const controlCooldownRef = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(controlCooldownRef.current), [])
  const controlRequestRef = useRef(0)
  const controlInFlightRef = useRef(0)
  const [playbackNow, setPlaybackNow] = useState(() => performance.now())
  const lastSeen = useRef(-Infinity)
  const accept = useCallback((next: MusicSnapshot) => {
    // Bridge a single missing media sample between browser tracks.
    if (next.track) lastSeen.current = performance.now()
    if (next.track || performance.now() - lastSeen.current > 1100) setSnapshot(next)
  }, [])
  const refresh = useCallback(async () => {
    if (refreshingRef.current || controlInFlightRef.current > 0) return
    refreshingRef.current = true
    setLoading(true)
    const requestId = controlRequestRef.current
    try {
      const next = await window.azoria.music.snapshot()
      if (requestId !== controlRequestRef.current) return
      accept(next)
    }
    catch {
      if (requestId === controlRequestRef.current) accept(empty)
    }
    finally { refreshingRef.current = false; setLoading(false) }
  }, [accept])

  useEffect(() => {
    void refresh()
    if (window.azoria.music.onUpdate) return window.azoria.music.onUpdate(next => {
      if (controlInFlightRef.current || refreshingRef.current) return
      accept(next)
    })
    const timer = window.setInterval(() => void refresh(), 750)
    return () => window.clearInterval(timer)
  }, [accept, refresh])

  const track = snapshot.track
  const { offsetMs, setOffset } = useSongOffset(track)
  // Check twice during the first normal polling interval when a player
  // announces a new song before its cover. Stop as soon as artwork arrives.
  const awaitingCover = !!track && !track.artworkUrl
  useEffect(() => {
    if (!awaitingCover) return
    const retries = [150, 450].map(delay => window.setTimeout(() => void refresh(), delay))
    return () => retries.forEach(timer => window.clearTimeout(timer))
  }, [awaitingCover, track?.title, track?.artist, track?.trackId, refresh])

  useEffect(() => {
    const now = performance.now()
    setPlaybackNow(now)
    if (track?.status !== "playing") return
    const indexAt = (time: number) => currentLyricIndex(snapshot.lines,
      desktopLyricPosition(track, seekingMs ?? timeline.position(track, time), offsetMs, seekingMs !== null))
    let lastPublishedAt = now
    let lastIndex = indexAt(now)
    let frame: number
    const update = () => {
      const nextNow = performance.now()
      const nextIndex = indexAt(nextNow)
      // Check lyric boundaries every frame, while painting the progress bar at 10 Hz.
      if (nextIndex !== lastIndex || nextNow - lastPublishedAt >= 100) {
        lastIndex = nextIndex
        lastPublishedAt = nextNow
        setPlaybackNow(nextNow)
      }
      frame = window.requestAnimationFrame(update)
    }
    frame = window.requestAnimationFrame(update)
    return () => window.cancelAnimationFrame(frame)
  }, [track, snapshot.lines, seekingMs, timeline, offsetMs])
  const positionMs = seekingMs ?? (track ? timeline.position(track, playbackNow) : 0)
  const currentIndex = track ? currentLyricIndex(snapshot.lines,
    desktopLyricPosition(track, positionMs, offsetMs, seekingMs !== null)) : -1
  useEffect(() => { setSeekingMs(null) }, [track?.title, track?.artist])
  const runControl = useCallback((request: MusicControlRequest) => {
    if (controlCooldownRef.current) { setSeekingMs(null); return Promise.resolve() }
    const requestId = ++controlRequestRef.current
    controlInFlightRef.current += 1
    let requestFailed = false
    setBusy(true)
    setControlError("")
    setSnapshot((current) => optimisticMusicControl(current, request, current.track ? timeline.position(current.track) : undefined))
    controlCooldownRef.current = window.setTimeout(() => {
      controlCooldownRef.current = undefined
      setBusy(false)
    }, 180)
    void window.azoria.music.control(request).then((next) => {
      if (requestId === controlRequestRef.current) accept(next)
    }).catch(() => {
      if (requestId === controlRequestRef.current) {
        requestFailed = true
        setControlError("播放器控制失败，请重试")
      }
    }).finally(() => {
      controlInFlightRef.current = Math.max(0, controlInFlightRef.current - 1)
      if (requestId === controlRequestRef.current) {
        setSeekingMs(null)
        if (requestFailed) void refresh()
      }
    })
    return Promise.resolve()
  }, [refresh, timeline, accept])

  const calibrate = useCallback(async (linePositionMs: number) => {
    const requestId = ++controlRequestRef.current
    controlInFlightRef.current += 1
    setBusy(true); setControlError("")
    try { const value = await window.azoria.music.calibrate(linePositionMs); if (requestId === controlRequestRef.current) setSnapshot(value) }
    catch { if (requestId === controlRequestRef.current) setControlError("进度校准失败，请重试") }
    finally { controlInFlightRef.current = Math.max(0, controlInFlightRef.current - 1); if (requestId === controlRequestRef.current) { setSeekingMs(null); setBusy(false) } }
  }, [])

  return { snapshot, track, loading, busy, controlError, setSeekingMs, positionMs, currentIndex,
    refresh, runControl, calibrate, offsetMs, setOffset }
}
