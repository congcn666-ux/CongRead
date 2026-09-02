import type { CongReadApi } from './ipc-contract'

declare global {
  interface Window {
    congRead: CongReadApi
  }
}

export {}
