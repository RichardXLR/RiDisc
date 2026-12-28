import { createWebBridge } from '@ridisc/platform/web';
import { createToast, mountRiDiscApp } from '@ridisc/ui';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('RiDisc Web: elemento #root não encontrado.');
}

// 100% static Cloudflare Pages build: ZERO /api/signal HTTP polling
const bridge = createWebBridge({
  signalEndpoint: null,
  onTemporaryIdentity(message) {
    const container = document.getElementById('toast-container');
    if (container) createToast(container)(message, 'warn', 12_000);
  },
});
const app = mountRiDiscApp(rootEl, bridge);

// Capture native PWA install prompt and forward cleanly to UI
let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;

function dispatchPwaInstallable(): void {
  if (!deferredInstallPrompt) return;
  const activePrompt = deferredInstallPrompt;
  window.dispatchEvent(
    new CustomEvent('ridisc:pwa-installable', {
      detail: {
        prompt: async (): Promise<'accepted' | 'dismissed'> => {
          deferredInstallPrompt = null;
          await activePrompt.prompt();
          const choice = await activePrompt.userChoice.catch(() => null);
          return choice?.outcome === 'accepted' ? 'accepted' : 'dismissed';
        },
      },
    })
  );
}

window.addEventListener('beforeinstallprompt', (rawEvent: Event) => {
  const promptEvent = rawEvent as BeforeInstallPromptEvent;
  if (typeof promptEvent.prompt !== 'function') return;
  promptEvent.preventDefault();
  deferredInstallPrompt = promptEvent;
  dispatchPwaInstallable();
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  window.dispatchEvent(new CustomEvent('ridisc:pwa-installed'));
});

let pendingUpdateApply: (() => void) | null = null;

function dispatchPwaUpdateAvailable(): void {
  if (!pendingUpdateApply) return;
  const applyUpdate = pendingUpdateApply;
  window.dispatchEvent(
    new CustomEvent('ridisc:pwa-update', {
      detail: { applyUpdate },
    })
  );
}

window.addEventListener('ridisc:pwa-ready', () => {
  dispatchPwaInstallable();
  dispatchPwaUpdateAvailable();
});

// Register PWA Service Worker with controlled update activation (`SKIP_WAITING`)
function registerPwaServiceWorker(): void {
  if (!('serviceWorker' in navigator)) return;
  if (!window.isSecureContext) return;

  let reloading = false;
  let userApprovedUpdate = false;

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading || !userApprovedUpdate) return;
    reloading = true;
    window.location.reload();
  });

  const notifyUpdateAvailable = (waitingWorker: ServiceWorker): void => {
    pendingUpdateApply = (): void => {
      userApprovedUpdate = true;
      waitingWorker.postMessage({ type: 'SKIP_WAITING' });
    };
    dispatchPwaUpdateAvailable();
  };

  window.addEventListener(
    'load',
    () => {
      void navigator.serviceWorker
        .register('/sw.js', { scope: '/' })
        .then((registration) => {
          if (registration.waiting && navigator.serviceWorker.controller) {
            notifyUpdateAvailable(registration.waiting);
          }

          registration.addEventListener('updatefound', () => {
            const installing = registration.installing;
            if (!installing) return;
            installing.addEventListener('statechange', () => {
              if (
                installing.state === 'installed' &&
                navigator.serviceWorker.controller
              ) {
                notifyUpdateAvailable(installing);
              }
            });
          });
        })
        .catch(() => {
          // Non-fatal in restricted/private browser tabs
        });
    },
    { once: true }
  );
}

registerPwaServiceWorker();

window.addEventListener('pagehide', (ev: PageTransitionEvent) => {
  if (!ev.persisted) {
    void app.destroy();
  }
});
