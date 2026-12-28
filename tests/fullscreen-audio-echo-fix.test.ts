import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readUiControllersSource } from './helpers.ts';

const ROOT = resolve(__dirname, '..');

describe('Full-Screen Audio Default & Zero Viewer Self-Voice Echo (WebView2 Process-Tree Exclusion)', () => {
  const appCtrl = readUiControllersSource();
  const template = readFileSync(resolve(ROOT, 'packages/ui/src/template.ts'), 'utf8');
  const libRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/lib.rs'), 'utf8');
  const commandsRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/commands.rs'), 'utf8');
  const screenCaptureRs = readFileSync(
    resolve(ROOT, 'apps/desktop/src-tauri/src/screen_capture.rs'),
    'utf8'
  );
  const cargoToml = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/Cargo.toml'), 'utf8');

  it('captures and refreshes WebView2 BrowserProcessId in Tauri so WASAPI excludes AudioService (Depth 1 -> 2)', () => {
    expect(cargoToml).toContain('"Win32_System_Diagnostics_ToolHelp"');
    expect(libRs).toContain('pub fn capture_webview_browser_pid_async(');
    expect(libRs).toContain('pub fn refresh_webview_browser_pid_sync(');
    expect(libRs).toContain('core.BrowserProcessId(&mut browser_pid)');
    expect(libRs).toContain('capture_webview_browser_pid_async(app.handle(), &state.screen_capture);');

    // Both legacy capture and native zero-copy broadcast refresh WebView2 BrowserProcessId right before starting WASAPI
    expect(commandsRs).toContain('crate::refresh_webview_browser_pid_sync(&app, &st.screen_capture);');
    expect(commandsRs).toContain('crate::refresh_webview_browser_pid_sync(&app_for_wv, &st.screen_capture);');

    // Rust screen_capture resolves WebView2 Browser PID (with Toolhelp32 child-process fallback) and passes it to EXCLUDE_TARGET_PROCESS_TREE
    expect(screenCaptureRs).toContain('pub fn set_webview_browser_pid(&self, pid: u32)');
    expect(screenCaptureRs).toContain('pub fn discover_webview2_browser_pid(');
    expect(screenCaptureRs).toContain('pub fn find_webview2_browser_pid_in_snapshot(');
    expect(screenCaptureRs).toContain('pub fn select_wasapi_loopback_policy_with_audio_root(');
    expect(screenCaptureRs).toContain('run_wasapi_loopback_loop_with_webview(');
    expect(screenCaptureRs).toContain('PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE');
    expect(screenCaptureRs).not.toContain('init_legacy_endpoint_loopback_client');
  });

  it('enables Desktop Full-Screen and Window isolated audio ON by default and completely removes the Desktop audio checkbox', () => {
    // Removed copy never appears in template or controller
    expect(template).not.toContain('Incluir áudio da tela (sem sua voz · 48kHz estéreo)');
    expect(appCtrl).not.toContain('Incluir áudio da tela (sem sua voz · 48kHz estéreo)');
    expect(template).not.toContain('Incluir áudio somente desta janela (sem sua voz · 48kHz estéreo)');
    expect(appCtrl).not.toContain('Incluir áudio somente desta janela (sem sua voz · 48kHz estéreo)');

    // Desktop native modes (Full Screen & Window) hide #screen-audio-row and force includeAudio = true regardless of saved localStorage
    expect(appCtrl).toMatch(
      /if\s*\(nativeCap\)\s*\{[\s\S]{0,420}setElementVisibility\(els\.screenAudioRow,\s*false\);[\s\S]{0,160}els\.screenAudioToggle\.checked\s*=\s*true;/
    );
    expect(appCtrl).toContain('const includeAudio = true;');

    // Web/Mobile modes still re-show #screen-audio-row
    expect(appCtrl).toContain('setElementVisibility(els.screenAudioRow, true);');
    // Native recovery fallback also keeps Full-Screen audio enabled by default
    expect(appCtrl).not.toMatch(/buildNativeScreenMediaStream\(\{\s*screenIndex:\s*state\.selectedNativeScreenIndex,\s*includeAudio:\s*false/);
  });
});
