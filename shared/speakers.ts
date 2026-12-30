export const SPEAKER_ROLES = ['stereo', 'left', 'right', 'mono', 'rearLeft', 'rearRight'] as const
export type SpeakerRole = (typeof SPEAKER_ROLES)[number]
export type SpeakerState = { role: SpeakerRole; allowHost: boolean; assigned?: SpeakerRole }

export const roleLabels: Record<SpeakerRole, string> = {
  stereo: '立体声',
  left: '左前',
  right: '右前',
  mono: '单声道',
  rearLeft: '左后',
  rearRight: '右后',
}

export function speakerRole(value: unknown): SpeakerRole {
  return SPEAKER_ROLES.find((role) => role === value) ?? 'stereo'
}

/** Equal coefficients feed both channels of an individual speaker.
 * null is the original full stereo signal. */
export function speakerMix(role: SpeakerRole): { left: number; right: number; delay: number } | null {
  switch (role) {
    case 'stereo':
      return null
    case 'left':
      return { left: 1, right: 0, delay: 0 }
    case 'right':
      return { left: 0, right: 1, delay: 0 }
    case 'mono':
      return { left: 0.5, right: 0.5, delay: 0 }
    case 'rearLeft':
      return { left: 0.35, right: -0.35, delay: 0.015 }
    case 'rearRight':
      return { left: -0.35, right: 0.35, delay: 0.015 }
  }
}
