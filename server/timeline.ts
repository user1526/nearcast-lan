import {
  getNextTrack,
  isM4aAudio,
  positionAt,
  trackEndAt,
  MAX_AUDIO_BYTES,
  PCM_WINDOW_MS,
  MAX_AUDIO_MS,
  STREAM_AUDIO_BYTES,
  STREAM_AUDIO_MS,
  type AudioTimeline,
  type AudioTrack,
} from '../shared/media.ts'
import { LIMITS, type Command, type FileEntry } from '../shared/protocol.ts'
import { RoomError } from './errors.ts'

type AudioCommand = Extract<Command, { type: `audio.${string}`; revision: number }>

export function stopped(revision = 0): AudioTimeline {
  return {
    revision,
    trackId: null,
    durationMs: 0,
    running: false,
    positionMs: 0,
    anchorMs: 0,
    playlist: [],
    loop: 'off',
  }
}

function currentList(current: AudioTimeline): AudioTrack[] {
  return (
    current.playlist ??
    (current.trackId
      ? [
          {
            trackId: current.trackId,
            durationMs: current.durationMs,
            ...(current.segmented ? { segmented: true } : {}),
          },
        ]
      : [])
  )
}

function validateFiles(tracks: AudioTrack[], findFile: (id: string) => FileEntry | undefined) {
  if (
    tracks.length > LIMITS.files ||
    new Set(tracks.map((track) => track.trackId)).size !== tracks.length
  )
    throw new RoomError('playlist', '同一份文件只能加入一次，播放列表最多 24 首', 409)
  return tracks.map((track): AudioTrack => {
    const file = findFile(track.trackId)
    if (
      !file ||
      !file.mime.startsWith('audio/') ||
      file.size > STREAM_AUDIO_BYTES ||
      track.durationMs < 1 ||
      track.durationMs > STREAM_AUDIO_MS
    ) {
      throw new RoomError('track', '请选择仍在房间内的音频文件，每首最大 1 GiB、最长 2 小时')
    }
    if (file.durationMs !== undefined && file.durationMs !== track.durationMs)
      throw new RoomError('duration', '音频时长与共享记录不一致', 409)
    // A valid AAC edit can be shorter than a browser-reported container
    // duration. Allow the same frame-aware range reader on small M4A files.
    const segmented =
      file.segmented ||
      file.size > MAX_AUDIO_BYTES ||
      track.durationMs > MAX_AUDIO_MS ||
      (track.segmented && isM4aAudio(file.mime) && track.durationMs > PCM_WINDOW_MS)
    return {
      trackId: track.trackId,
      durationMs: track.durationMs,
      ...(segmented ? { segmented: true } : {}),
    }
  })
}

// Spreading a short track over a long one must also clear the optional streaming flag.
function selectMedia(current: AudioTimeline, track: AudioTrack): AudioTimeline {
  const value = { ...current, ...track }
  if (!track.segmented) delete value.segmented
  return value
}

function choose(current: AudioTimeline, track: AudioTrack, now: number, lead = 400): AudioTimeline {
  return {
    ...selectMedia(current, track),
    revision: current.revision + 1,
    positionMs: 0,
    anchorMs: current.running ? now + lead : 0,
  }
}

/** Unlisting never deletes the underlying file. Deleting a file uses the same transition. */
export function unlistTrack(current: AudioTimeline, id: string, now: number, lead = 400): AudioTimeline {
  const list = currentList(current)
  const index = list.findIndex((track) => track.trackId === id)
  if (index < 0) return current
  const playlist = list.filter((track) => track.trackId !== id)
  if (!playlist.length) return stopped(current.revision + 1)
  if (current.trackId !== id) return { ...current, playlist, revision: current.revision + 1 }
  const target = playlist[index] ?? (current.loop === 'all' ? playlist[0]! : playlist.at(-1)!)
  return choose({ ...current, playlist }, target, now, lead)
}

/**
 * Use the previous scheduled boundary instead of time of callback. A host that woke
 * late can skip entire cycles in constant time and emit a single fresh snapshot.
 */
export function advanceAudio(current: AudioTimeline, now: number): AudioTimeline {
  if (!current.running || !current.trackId) return current
  let boundary = trackEndAt(current)
  if (now < boundary) return current
  const cycle =
    current.loop === 'one'
      ? current.durationMs
      : current.loop === 'all'
        ? currentList(current).reduce((sum, entry) => sum + entry.durationMs, 0)
        : 0
  if (cycle > 0) boundary += Math.floor((now - boundary) / cycle) * cycle
  const revision = current.revision + 1
  let entry = current
  // A whole loop has already been accounted for above. Guard against invalid
  // timelines passed by future native adapters (e.g. zero-duration loops).
  for (let hops = 0; hops <= currentList(current).length; hops++) {
    const next = getNextTrack(entry)
    if (!next) {
      return { ...entry, revision, running: false, positionMs: entry.durationMs, anchorMs: boundary }
    }
    entry = { ...selectMedia(entry, next), revision, positionMs: 0, anchorMs: boundary }
    boundary += next.durationMs
    if (now < boundary) return entry
  }
  return stopped(revision)
}

export function applyAudio(
  current: AudioTimeline,
  command: AudioCommand,
  now: number,
  findFile: (id: string) => FileEntry | undefined,
  lead = 400,
): AudioTimeline {
  if (current.revision !== command.revision) {
    throw new RoomError('revision', '其他设备已修改播放列表或进度，请按最新状态重试', 409)
  }
  const revision = current.revision + 1
  if (command.type === 'audio.clear') return stopped(revision)
  if (command.type === 'audio.select') {
    const track = validateFiles(
      [{ trackId: command.trackId, durationMs: command.durationMs }],
      findFile,
    )[0]!
    return { ...stopped(revision), ...track, playlist: [track] }
  }
  const list = currentList(current)
  if (command.type === 'audio.enqueue') {
    const playlist = validateFiles([...list, ...command.tracks], findFile)
    if (!current.trackId) return { ...stopped(revision), ...playlist[0]!, playlist }
    return { ...current, playlist, revision }
  }
  if (!current.trackId) throw new RoomError('no_track', '请先添加要同播的音频')
  const positionMs = positionAt(current, now)
  const next = { ...current, revision, positionMs, anchorMs: now }
  switch (command.type) {
    case 'audio.loop':
      return { ...current, revision, loop: command.mode }
    case 'audio.reorder': {
      const prior = new Map(list.map((track) => [track.trackId, track]))
      const ids = command.trackIds
      if (
        ids.length !== prior.size ||
        new Set(ids).size !== ids.length ||
        ids.some((id) => !prior.has(id))
      ) {
        throw new RoomError('playlist', '顺序必须包含现有播放列表中的每一首', 409)
      }
      return { ...current, revision, playlist: ids.map((id) => prior.get(id)!) }
    }
    case 'audio.remove':
    case 'audio.jump': {
      const target = list.find((track) => track.trackId === command.trackId)
      if (!target) throw new RoomError('playlist', '这首音频已不在播放列表中', 409)
      return command.type === 'audio.remove'
        ? unlistTrack(current, target.trackId, now, lead)
        : choose(current, target, now, lead)
    }
    case 'audio.pause':
      return { ...next, running: false }
    case 'audio.play': {
      if (current.running) return { ...current, revision }
      const ended = positionMs >= current.durationMs
      // If a member appended a new track after the old last one ended,
      // resume at the new successor. A fully played list restarts at its head.
      const resume = ended ? (getNextTrack(current) ?? list[0]) : undefined
      return {
        ...(resume ? selectMedia(next, resume) : next),
        running: true,
        anchorMs: now + Math.max(LIMITS.leadMs, lead),
        positionMs: ended ? 0 : positionMs,
      }
    }
    case 'audio.seek': {
      const upcoming = getNextTrack(current)
      if (command.positionMs >= current.durationMs && current.running && upcoming)
        return choose(current, upcoming, now, lead)
      return {
        ...next,
        positionMs: Math.min(command.positionMs, current.durationMs),
        anchorMs: now + (current.running ? lead : 0),
        running: current.running && command.positionMs < current.durationMs,
      }
    }
  }
}
