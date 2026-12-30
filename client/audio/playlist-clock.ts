import { getNextTrack, trackEndAt, type AudioTimeline } from '../../shared/media.ts'

export function samePlayback(a: AudioTimeline, b: AudioTimeline): boolean {
  return (
    a.trackId === b.trackId &&
    a.durationMs === b.durationMs &&
    !!a.segmented === !!b.segmented &&
    a.running === b.running &&
    a.positionMs === b.positionMs &&
    a.anchorMs === b.anchorMs
  )
}

function repeatPeriod(start: AudioTimeline): number {
  if (start.loop === 'one') return start.durationMs
  if (start.loop === 'all')
    return (start.playlist ?? []).reduce((total, track) => total + track.durationMs, 0)
  return 0
}

/** Locate a track from a known playback start. The clock may skip many laps
 * after sleep, but a lookup never walks more than one playlist. Media is
 * still owned by the two TrackCache slots. No room revisions are invented. */
export function trackAt(start: AudioTimeline, now: number): AudioTimeline {
  if (!start.running || !start.trackId || !Number.isFinite(now)) return start
  let boundary = trackEndAt(start)
  if (now < boundary) return start
  const playlist = start.playlist ?? []
  const cycle = repeatPeriod(start)
  if (cycle > 0) boundary += Math.floor((now - boundary) / cycle) * cycle
  let current = start
  for (let index = 0; index <= playlist.length; index++) {
    const next = getNextTrack(current)
    if (!next) return { ...current, positionMs: current.durationMs, anchorMs: boundary, running: false }
    current = { ...start, ...next, anchorMs: boundary, positionMs: 0 }
    if (!next.segmented) delete current.segmented
    boundary += next.durationMs
    if (now < boundary) return current
  }
  // Defensive fallback for malformed zero-length native adapter data.
  return start
}

/** Keep just the latest authoritative snapshot and its continuous start.
 * A natural promotion can be earlier or later than this output's promotion.
 * A manual change replaces the start immediately, including paused seeks. */
export class PlaylistClock {
  private room?: AudioTimeline
  private start?: AudioTimeline

  get running() {
    return !!this.room?.running
  }

  reset() {
    this.room = this.start = undefined
  }

  accept(timeline: AudioTimeline): boolean {
    const previous = this.room
    if (previous && previous.revision >= timeline.revision) return false
    this.room = timeline
    const start = this.start
    if (previous?.running && start?.running) {
      // Reordering or deleting a track must never revive unlisted media.
      // Preserve delayed history only while its path still reaches the
      // exact current cue, including the anchor, loop mode and seek position.
      const first = timeline.playlist?.find((track) => track.trackId === start.trackId)
      if (
        (!timeline.playlist && !start.playlist) ||
        (first?.durationMs === start.durationMs && !!first.segmented === !!start.segmented)
      ) {
        const candidate = {
          ...start,
          playlist: timeline.playlist,
          loop: timeline.loop,
          revision: timeline.revision,
        }
        if (samePlayback(trackAt(candidate, timeline.anchorMs), timeline)) {
          this.start = candidate
          return true
        }
      }
    }
    this.start = timeline
    return true
  }

  at(now: number) {
    if (!this.start) return this.room
    // Don't generate a new source for every onended on millisecond loops.
    // Use only authoritative promotions for such clips, as in the web player.
    const period = repeatPeriod(this.start)
    if (period > 0 && period < 100) return this.room
    return trackAt(this.start, now)
  }
}
