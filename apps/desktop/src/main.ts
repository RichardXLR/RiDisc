import { createDesktopBridge, isTauriEnvironment } from '@ridisc/platform/desktop';
import { mountRiDiscApp } from '@ridisc/ui';

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('RiDisc Desktop: elemento #root não encontrado.');
}

function boot(): void {
  if (!isTauriEnvironment()) {
    rootEl!.textContent = 'RiDisc Desktop deve ser executado diretamente pelo aplicativo nativo (RiDisc.exe).';
    return;
  }

  const bridge = createDesktopBridge();
  const app = mountRiDiscApp(rootEl!, bridge);

  window.addEventListener('beforeunload', () => {
    void app.destroy();
  });
}

boot();
