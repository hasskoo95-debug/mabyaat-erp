/// <reference types="vite/client" />

export interface DesktopUpdateStatus {
  status: 'checking' | 'available' | 'up-to-date' | 'downloading' | 'downloaded' | 'error';
  version?: string;
  percent?: number;
  message?: string;
}

declare global {
  interface Window {
    mabyaatDesktop?: {
      isDesktop: boolean;
      platform: string;
      getVersion?: () => Promise<string>;
      checkForUpdates?: () => Promise<{ ok: boolean; reason?: string }>;
      installUpdate?: () => Promise<void>;
      onUpdateStatus?: (callback: (payload: DesktopUpdateStatus) => void) => () => void;
    };
  }
}
