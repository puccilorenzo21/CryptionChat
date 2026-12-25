/**
 * PWA lifecycle service: ServiceWorker update detection (`updatefound` / `waiting` / `SKIP_WAITING`),
 * manual update check, and `beforeinstallprompt` install handler.
 */

export interface PwaState {
  updateReady: boolean;
  canInstall: boolean;
  isStandalone: boolean;
  swStatus: 'unsupported' | 'idle' | 'registered' | 'update_available';
}

type PwaListener = (state: PwaState) => void;

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

class PwaService {
  private registration: ServiceWorkerRegistration | null = null;
  private deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
  private listeners = new Set<PwaListener>();
  private initialized = false;
  private state: PwaState = {
    updateReady: false,
    canInstall: false,
    isStandalone: false,
    swStatus: 'unsupported',
  };

  init(): void {
    if (this.initialized || typeof window === 'undefined') return;
    this.initialized = true;

    const isStandalone =
      Boolean(window.matchMedia?.('(display-mode: standalone)').matches) ||
      Boolean((navigator as unknown as { standalone?: boolean }).standalone);

    this.state.isStandalone = isStandalone;
    this.state.swStatus = 'serviceWorker' in navigator ? 'idle' : 'unsupported';

    window.addEventListener('beforeinstallprompt', (ev) => {
      ev.preventDefault();
      this.deferredInstallPrompt = ev as BeforeInstallPromptEvent;
      this.state.canInstall = true;
      this.emit();
    });

    window.addEventListener('appinstalled', () => {
      this.deferredInstallPrompt = null;
      this.state.canInstall = false;
      this.state.isStandalone = true;
      this.emit();
    });

    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker.getRegistration().then((reg) => {
        if (!reg) return;
        this.attachRegistration(reg);
      });
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (this.state.updateReady) {
          window.location.reload();
        }
      });
    }
    this.emit();
  }

  attachRegistration(reg: ServiceWorkerRegistration): void {
    this.registration = reg;
    this.state.swStatus = reg.waiting ? 'update_available' : 'registered';
    this.state.updateReady = Boolean(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
          this.state.updateReady = true;
          this.state.swStatus = 'update_available';
          this.emit();
        }
      });
    });
    this.emit();
  }

  async checkForUpdates(): Promise<boolean> {
    if (!('serviceWorker' in navigator)) return false;
    try {
      const reg = this.registration ?? (await navigator.serviceWorker.getRegistration());
      if (!reg) return false;
      this.attachRegistration(reg);
      await reg.update();
      const ready = Boolean(reg.waiting);
      this.state.updateReady = ready;
      this.state.swStatus = ready ? 'update_available' : 'registered';
      this.emit();
      return ready;
    } catch {
      return false;
    }
  }

  applyUpdate(): void {
    const waiting = this.registration?.waiting;
    if (waiting) {
      waiting.postMessage({ type: 'SKIP_WAITING' });
    } else if (typeof window !== 'undefined') {
      window.location.reload();
    }
  }

  async promptInstall(): Promise<boolean> {
    if (!this.deferredInstallPrompt) return false;
    try {
      await this.deferredInstallPrompt.prompt();
      const choice = await this.deferredInstallPrompt.userChoice;
      this.deferredInstallPrompt = null;
      this.state.canInstall = false;
      this.emit();
      return choice.outcome === 'accepted';
    } catch {
      return false;
    }
  }

  getState(): PwaState {
    return { ...this.state };
  }

  subscribe(listener: PwaListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getState();
    for (const l of this.listeners) l(snap);
  }
}

export const pwaService = new PwaService();
