import type { Command, Member } from '../shared/protocol.ts'
import { RoomError } from './errors.ts'

type VolumeCommand = Extract<Command, { type: `volume.${string}` }>
export function isVolumeCommand(request: Command): request is VolumeCommand {
  return request.type.startsWith('volume.')
}

// Only the device may grant control. The nonce, bound to a specific pair of live
// sessions, prevents an in-flight drag from changing a newly authorised device.
export function adjustVolume(member: Member, request: VolumeCommand, online: readonly Member[]) {
  const denied = () => new RoomError('volume_access', '调音权限已失效，请由收听设备重新授权', 403)
  if (request.type === 'volume.revoke') {
    if (!member.volume) return false
    delete member.volume
    return true
  }
  if (request.type === 'volume.allow') {
    if (member.host || !online.some((m) => m.id === request.hostId && m.host) || member.volume)
      throw denied()
    // An endpoint joining a quiet or muted group must start at the same group
    // level. Per-device trims and local mute stay with the endpoint.
    const group = online.find((m) => m.volume?.hostId === request.hostId)?.volume?.group ?? 100
    member.volume = {
      hostId: request.hostId,
      grant: request.grant,
      group,
      balance: 100,
      muted: false,
      seq: 1,
      ack: 0,
    }
    return true
  }
  if (request.type === 'volume.ack') {
    const v = member.volume
    if (!v || v.grant !== request.grant || v.seq !== request.seq || v.ack === request.seq) return false
    v.ack = request.seq
    return true
  }
  if (!member.host) throw denied()
  const targets = request.type === 'volume.trim' ? [request] : request.targets
  // A slider event can race a grant or revocation. Reject the entire stale
  // snapshot rather than turning up an unlisted device or splitting the group.
  if (
    request.type === 'volume.group' &&
    targets.length !== online.filter((m) => m.volume?.hostId === member.id).length
  )
    throw denied()
  if (new Set(targets.map((item) => item.id)).size !== targets.length) throw denied()
  const grants = targets.map((item) => {
    const v = online.find((m) => m.id === item.id)?.volume
    if (!v || v.hostId !== member.id || v.grant !== item.grant) throw denied()
    return v
  })
  let changed = false
  for (const v of grants) {
    if (request.type === 'volume.trim') {
      // A host can re-send an unconfirmed setting after the native bridge times out.
      if (v.balance === request.balance && v.muted === request.muted && v.seq === v.ack) continue
      v.balance = request.balance
      v.muted = request.muted
    } else {
      if (v.group === request.group) continue
      v.group = request.group
    }
    v.seq++
    changed = true
  }
  return changed
}
