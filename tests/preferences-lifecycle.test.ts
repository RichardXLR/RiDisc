import { describe, expect, it, vi, afterEach } from 'vitest';
import { AudioEngine, routeAudioSink, initThemeStudio, compressWallpaperFile, compressAvatarFile } from '@ridisc/core';
import { createModalFocusTrap, loadNumber } from '../packages/ui/src/controllers/storage-device.js';
import {
  createSettingsProfileController, type SettingsProfileControllerDeps,
} from '../packages/ui/src/controllers/settings-profile-controller.js';

vi.mock('@ridisc/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@ridisc/core')>(),
  compressAvatarFile: vi.fn(),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function trackStream() {
  const track = Object.assign(new EventTarget(), { stop: vi.fn(), readyState: 'live' });
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
  return { track, stream };
}

function settings() {
  const element = () => ({
    classList: { toggle: vi.fn(), add: vi.fn(), contains: () => false },
    style: { setProperty: vi.fn() }, querySelectorAll: () => [], setAttribute: vi.fn(),
    disabled: false, checked: false, options: [] as { value: string }[], value: '', textContent: '',
    set innerHTML(_: string) { this.options = [{ value: '' }]; },
    appendChild(opt: { value: string }) { this.options.push(opt); },
  });
  const els = new Proxy({} as Record<string, ReturnType<typeof element>>, {
    get(target, key: string) { return target[key] ??= element(); },
  });
  const state = {
    peerId: 'local', profile: { avatar: null as string | null, name: 'Alice' },
    audioSettings: { deviceId: 'mic', outputDeviceId: 'headset', micGain: 1, nsEnabled: false, nsIntensity: 0.5, studioMode: false },
    appBehavior: { autostart: false, minimizeToTray: false, performanceMode: false },
    nsStatus: {}, micTestActive: false, abMode: 'processed', voiceProcessor: null,
  };
  const proc = { setCallSidetone: vi.fn(), setMicTest: vi.fn(), destroy: vi.fn() };
  const audio = {
    resumeIfNeeded: vi.fn(async () => true), attachMonitor: vi.fn(), detachMonitor: vi.fn(),
    createVoiceProcessor: vi.fn(() => proc), setSoundsEnabled: vi.fn(), setOutputDevice: vi.fn(),
  };
  const enumerateDevices = vi.fn();
  vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices, getUserMedia: vi.fn() } });
  vi.stubGlobal('document', { createElement: () => ({}), documentElement: { dataset: {} } });
  vi.stubGlobal('localStorage', { setItem: vi.fn(), removeItem: vi.fn() });
  const deps = {
    state, els, audio, toast: vi.fn(), isDestroyed: () => false,
    syncVoiceSidetone: vi.fn(), syncAvatarPickers: vi.fn(), broadcastProfileUpdate: vi.fn(async () => {}),
    acquireRawMicStream: vi.fn(async () => trackStream().stream),
    bridge: { setAppBehavior: vi.fn(async (input: typeof state.appBehavior) => input) },
    applyDeafenToAudioElements: vi.fn(), syncRtcVoiceMode: vi.fn(), renderAll: vi.fn(),
    modalFocusTrap: { close: vi.fn() },
  };
  const ctrl = createSettingsProfileController(deps as unknown as SettingsProfileControllerDeps);
  return { ...deps, proc, ctrl, enumerateDevices };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Settings microphone lifecycle', () => {
  it('cannot start recording after a stop during audio context startup', async () => {
    const { ctrl, audio, acquireRawMicStream } = settings();
    const resume = deferred<boolean>();
    audio.resumeIfNeeded.mockReturnValueOnce(resume.promise);
    const start = ctrl.toggleSettingsMicTest();
    ctrl.stopMicTestSafe();
    resume.resolve(true);
    await start;
    expect(acquireRawMicStream).not.toHaveBeenCalled();
  });

  it('re-enables the button on cancellation and isolates a new permission request', async () => {
    const { ctrl, acquireRawMicStream, els, state } = settings();
    const old = deferred<MediaStream>();
    const next = deferred<MediaStream>();
    acquireRawMicStream.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const first = ctrl.toggleSettingsMicTest();
    await Promise.resolve();
    expect(els.btnSettingsMicTest!.disabled).toBe(true);
    ctrl.stopMicTestSafe();
    expect(els.btnSettingsMicTest!.disabled).toBe(false);
    const second = ctrl.toggleSettingsMicTest();
    await Promise.resolve();
    const stale = trackStream();
    old.resolve(stale.stream);
    await first;
    expect(stale.track.stop).toHaveBeenCalledOnce();
    expect(els.btnSettingsMicTest!.disabled).toBe(true);
    const live = trackStream();
    next.resolve(live.stream);
    await second;
    expect(state.micTestActive).toBe(true);
    expect(els.btnSettingsMicTest!.disabled).toBe(false);
    ctrl.destroy();
  });

  it('releases a live stream if creating the voice processor throws', async () => {
    const { ctrl, acquireRawMicStream, audio, state } = settings();
    const { track, stream } = trackStream();
    acquireRawMicStream.mockResolvedValue(stream);
    audio.createVoiceProcessor.mockImplementation(() => { throw new Error('context closed'); });
    await ctrl.toggleSettingsMicTest();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(ctrl.getStandaloneMicTestStream()).toBeNull();
    expect(state.micTestActive).toBe(false);
  });

  it('cleans up a test on microphone unplug and ignores an older ended event', async () => {
    const { ctrl, acquireRawMicStream, proc, state } = settings();
    const a = trackStream();
    const b = trackStream();
    acquireRawMicStream.mockResolvedValueOnce(a.stream).mockResolvedValueOnce(b.stream);
    await ctrl.toggleSettingsMicTest();
    ctrl.stopMicTestSafe();
    await ctrl.toggleSettingsMicTest();
    a.track.dispatchEvent(new Event('ended'));
    expect(state.micTestActive).toBe(true);
    b.track.dispatchEvent(new Event('ended'));
    expect(state.micTestActive).toBe(false);
    expect(ctrl.getStandaloneMicTestStream()).toBeNull();
    expect(proc.destroy).toHaveBeenCalledTimes(2);
  });

  it('only renders the most recent device enumeration when completions are reversed', async () => {
    const { ctrl, enumerateDevices, els } = settings();
    const old = deferred<unknown[]>();
    enumerateDevices.mockReturnValueOnce(old.promise).mockResolvedValueOnce([{ kind: 'audioinput', deviceId: 'mic' }]);
    const first = ctrl.refreshMicSelectList();
    await ctrl.refreshMicSelectList();
    old.resolve([{ kind: 'audioinput', deviceId: 'removed' }]);
    await first;
    expect(els.settingsMicSelect!.options.map((option) => option.value)).toEqual(['', 'mic']);
  });
});

describe('Settings saves and modal lifecycle', () => {
  it('preserves saved devices on a permission-limited form and warns when app behavior cannot persist', async () => {
    const { state, ctrl, bridge, toast, els } = settings();
    els.optAutostart!.checked = true;
    bridge.setAppBehavior.mockRejectedValueOnce(new Error('not available'));
    await ctrl.saveSettings();
    expect(state.audioSettings.deviceId).toBe('mic');
    expect(state.audioSettings.outputDeviceId).toBe('headset');
    expect(state.appBehavior.autostart).toBe(false);
    expect(toast).toHaveBeenCalledWith(expect.any(String), 'warn', 5000);
  });

  it('ignores an older save result after the latest settings have been applied', async () => {
    const { ctrl, state, bridge, els, modalFocusTrap } = settings();
    const first = deferred<typeof state.appBehavior>();
    bridge.setAppBehavior.mockReturnValueOnce(first.promise);
    const slow = ctrl.saveSettings();
    els.optAutostart!.checked = true;
    await ctrl.saveSettings();
    first.resolve({ performanceMode: false, minimizeToTray: false, autostart: false });
    await slow;
    expect(state.appBehavior.autostart).toBe(true);
    expect(modalFocusTrap.close).toHaveBeenCalledOnce();
  });

  it('ignores queued focus callbacks for superseded or destroyed modals', () => {
    vi.stubGlobal('document', new EventTarget());
    const queue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => queue.push(callback));
    const trap = createModalFocusTrap();
    const modal = () => ({ classList: { contains: () => false, remove: vi.fn() } }) as unknown as HTMLElement;
    const input = { closest: () => null, focus: vi.fn() } as unknown as HTMLElement;
    trap.open(modal(), input);
    trap.open(modal(), input);
    queue[0]!(0);
    expect(input.focus).not.toHaveBeenCalled();
    trap.destroy();
    queue[1]!(0);
    expect(input.focus).not.toHaveBeenCalled();
  });

  it('uses a safe volume default for an empty preference but preserves explicit zero', () => {
    vi.stubGlobal('localStorage', { getItem: vi.fn().mockReturnValueOnce('  ').mockReturnValueOnce('0') });
    expect(loadNumber('volume', 1, 0, 4)).toBe(1);
    expect(loadNumber('volume', 1, 0, 4)).toBe(0);
  });
});

describe('Profile image selection', () => {
  it('does not restore an avatar removed while decoding', async () => {
    const { state, ctrl, broadcastProfileUpdate } = settings();
    vi.mocked(compressAvatarFile).mockResolvedValueOnce('data:image/png;base64,AAAA');
    const pending = ctrl.handleAvatarFileSelected(new File(['a'], 'a.png', { type: 'image/png' }), { liveSync: true });
    ctrl.removeProfileAvatar();
    await pending;
    expect(state.profile.avatar).toBeNull();
    expect(broadcastProfileUpdate).not.toHaveBeenCalled();
  });

  it('uses only the last image if a previous selection finishes later', async () => {
    const { state, ctrl, broadcastProfileUpdate } = settings();
    const old = deferred<string>();
    const file = new File(['a'], 'a.png', { type: 'image/png' });
    vi.mocked(compressAvatarFile).mockReturnValueOnce(old.promise).mockResolvedValueOnce('data:image/png;base64,BBBB');
    const first = ctrl.handleAvatarFileSelected(file, { liveSync: true });
    await ctrl.handleAvatarFileSelected(file, { liveSync: true });
    old.resolve('data:image/png;base64,AAAA');
    await first;
    expect(state.profile.avatar).toBe('data:image/png;base64,BBBB');
    expect(broadcastProfileUpdate).toHaveBeenCalledOnce();
  });
});

describe('Audio context and output routing', () => {
  it('never recreates an audio context on a late playback after teardown', () => {
    const AC = vi.fn();
    vi.stubGlobal('window', { AudioContext: AC });
    const audio = new AudioEngine();
    audio.destroy();
    expect(audio.ensureContext()).toBeNull();
    expect(AC).not.toHaveBeenCalled();
  });

  it('handles the platform refusing every audio context constructor', () => {
    vi.stubGlobal('window', { AudioContext: class { constructor() { throw new Error('busy'); } } });
    const audio = new AudioEngine();
    expect(audio.ensureContext()).toBeNull();
    audio.destroy();
  });

  it('does not apply speaker fallback after a newer headset selection', async () => {
    const slow = deferred<void>();
    const sink = { setSinkId: vi.fn(async (_id: string) => {}).mockReturnValueOnce(slow.promise) };
    const first = routeAudioSink(sink, 'removed');
    await Promise.resolve();
    const second = routeAudioSink(sink, 'headset');
    slow.reject(new Error('gone'));
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(sink.setSinkId.mock.calls.map(([id]) => id)).toEqual(['removed', 'headset']);
  });
});

function setupWallpaper() {
  const pending: { onload: () => void }[] = [];
  vi.stubGlobal('Image', class {
    naturalWidth = 1600;
    naturalHeight = 900;
    onload!: () => void;
    set src(_url: string) { pending.push(this); }
  });
  const picker = Object.assign(new EventTarget(), { files: [new Blob(['abc'], { type: 'image/png' })] });
  const reset = new EventTarget();
  const colors = new Map<string, string>();
  const canvas = {
    getContext: () => ({ clearRect: vi.fn(), drawImage: vi.fn() }),
    toDataURL: vi.fn(() => 'data:image/webp;base64,AAAAAAAAAAAAAAAA'),
  };
  vi.stubGlobal('document', {
    documentElement: { style: { setProperty: vi.fn() }, dataset: {} },
    querySelector: () => null,
    getElementById: (id: string) => id === 'call-bg-file' ? picker : id === 'btn-theme-reset' ? reset : null,
    createElement: () => canvas,
  });
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => colors.get(k) ?? null,
    setItem: (k: string, v: string) => colors.set(k, v),
    removeItem: (k: string) => colors.delete(k),
  });
  return { picker, reset, pending, colors, canvas };
}

describe('Theme background lifecycle', () => {
  it.each(['reset', 'destroy'])('invalidates a pending wallpaper on %s', async (action) => {
    const { picker, reset, pending, colors } = setupWallpaper();
    const studio = initThemeStudio();
    picker.dispatchEvent(new Event('change'));
    if (action === 'reset') reset.dispatchEvent(new Event('click'));
    else studio.destroy();
    pending[0]!.onload();
    await Promise.resolve();
    await Promise.resolve();
    expect(studio.getTheme().callBg.mode).toBe('theme');
    expect(Array.from(colors.values()).some((v) => v.startsWith('data:image'))).toBe(false);
    studio.destroy();
  });

  it('rejects an image whose canvas encoder fails instead of leaving the picker pending', async () => {
    const { pending, canvas } = setupWallpaper();
    canvas.toDataURL.mockImplementationOnce(() => { throw new Error('encode failed'); });
    const result = compressWallpaperFile(new Blob(['a']));
    pending[0]!.onload();
    await expect(result).rejects.toThrow('encode failed');
  });
});
