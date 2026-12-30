import * as z from 'zod'

const id = z.string().uuid()
const level = z.number().int().min(0).max(100)
const seq = z.number().int().nonnegative()
const target = z.object({ id, grant: id }).strict()
export const volumeCommands = [
  z.object({ type: z.literal('volume.allow'), hostId: id, grant: id }).strict(),
  z.object({ type: z.literal('volume.revoke') }).strict(),
  z
    .object({ type: z.literal('volume.group'), targets: z.array(target).min(1).max(16), group: level })
    .strict(),
  z
    .object({ type: z.literal('volume.trim'), id, grant: id, balance: level, muted: z.boolean() })
    .strict(),
  z.object({ type: z.literal('volume.ack'), grant: id, seq }).strict(),
] as const
export const volumeState = z.object({
  hostId: id,
  grant: id,
  group: level,
  balance: level,
  muted: z.boolean(),
  seq,
  ack: seq,
})
export type VolumeGrant = z.infer<typeof volumeState>
export function grantGain(grant: VolumeGrant) {
  return grant.muted ? 0 : (grant.group * grant.balance) / 10000
}
