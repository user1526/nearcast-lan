import { createContext, useContext } from 'react'
import type { Member, RoomState, ServerInfo } from '../../shared/protocol.ts'
import type { Nearcast, ViewState } from '../controller.ts'

export type Page = 'overview' | 'history' | 'screen' | 'audio' | 'cinema' | 'bluetooth' | 'settings'
export type Layer =
  | { kind: 'invite' | 'name' | 'leave' | 'clear' }
  | { kind: 'kick'; member: Member }
  | { kind: 'delete'; id: string }
  | { kind: 'stop' }
  | { kind: 'clear-playlist'; revision: number }
export interface Dashboard {
  client: Nearcast
  view: ViewState
  self: Member
  info: ServerInfo
  room: RoomState
  page: Page
  go: (page: Page) => void
  open: (layer: Layer) => void
  selectedAddress: string
  setAddress: (value: string) => void
}
export const RoomContext = createContext<Dashboard | null>(null)
export function useRoom(): Dashboard {
  const value = useContext(RoomContext)
  if (!value) throw new Error('Missing dashboard context')
  return value
}
