import { describe, expect, it } from 'vitest';
import { EXTRACTED_APP_CONTROLLER_FILES, readText, readUiControllersSource } from './helpers.ts';

describe('auditoria de superfície UI (sem Comunidade, Convite, Amigos ou QR; Sala por Senha + DM preservados)', () => {
  const uiFiles: ReadonlyArray<readonly string[]> = [
    ['packages', 'ui', 'src', 'template.ts'],
    ['packages', 'ui', 'src', 'app-controller.ts'],
    ...EXTRACTED_APP_CONTROLLER_FILES.map((file) => ['packages', 'ui', 'src', 'controllers', file] as const),
    ['apps', 'desktop', 'index.html'],
    ['apps', 'web', 'index.html'],
  ];

  it('nenhuma referência visível a Comunidade, Convite, Amigos ou QR Code na UI', () => {
    const forbidden = [
      /omunidade/i,
      /modal-create-community/,
      /modal-create-channel/,
      /modal-invite/,
      /nav-sidebar/,
      /invite-qr-box/,
      /btn-open-invite/,
      /btn-toggle-nav/,
      /btn-nav-/,
      /topbar-role-badge/,
      /data-mod-action/,
      /data-hub-mode="community"/,
      /data-hub-mode="invite"/,
      /data-quick-add-friend/,
      /renderQrSvg/,
      /\bQR\s*Code\b/i,
      /\bConvite/i,
      /\bAdicionar Amigo\b/i,
      /\bcreateCommunity\b/,
      /\bcreateChannel\b/,
      /\bsetMemberRole\b/,
      /\bmoderateMember\b/,
      /\bgetFriends\b/,
      /\baddFriend\b/,
      /\brespondFriendRequest\b/,
      /\bsetUserBlocked\b/,
      /\bjoinByInvite\b/,
      /\bcreateInvite\b/,
      /Identidade Criptográfica/i,
      /Nó Retransmissor Voluntário/i,
      /Aviso de Privacidade P2P/i,
      /expor seu IP/i,
      /revelar seu endereço IP/i,
      /privacy-notice/,
      /hub-p2p-note/,
      /opt-relay-enabled/,
      /settings-peer-id/,
    ];
    for (const parts of uiFiles) {
      const content = readText(...parts);
      const label = parts.join('/');
      for (const re of forbidden) {
        expect(re.test(content), `${label} não deve casar ${re}`).toBe(false);
      }
    }
  });

  it('Amplificador de Voz vem desativado por padrão e captura nativa suporta Tela Inteira + Janela', () => {
    const tpl = readText('packages', 'ui', 'src', 'template.ts');
    const audioTs = readText('packages', 'core', 'src', 'audio.ts');
    const ctrl = readUiControllersSource();
    expect(tpl).toContain('<input id="opt-voice-boost" type="checkbox" />');
    expect(audioTs).toContain('voiceBoost = false');
    expect(ctrl).toContain("voiceBoost: loadStorage('lc_voice_boost') === '1'");
    expect(tpl).toContain('data-screen-mode="native"');
    expect(tpl).toContain('data-screen-mode="window"');
    expect(tpl).toContain('id="screen-window-select"');
    expect(ctrl).toContain('listNativeWindows');
  });

  it('preserva fluxo direto por senha da sala (entrar automático) e DM privada na UI', () => {
    const tpl = readText('packages', 'ui', 'src', 'template.ts');
    const ctrl = readUiControllersSource();
    expect(tpl).toContain('data-hub-mode="join"');
    expect(tpl).toContain('data-hub-mode="create"');
    expect(tpl).toContain('hub-room-password');
    expect(tpl).toContain('sidechat-dm');
    expect(ctrl).toContain('joinCommunityByPassword');
    expect(ctrl).toContain('autoJoinVoice: true');
    expect(ctrl).toContain('isPasswordRoom');
    expect(ctrl).toContain('toPeerId');
    expect(ctrl).toContain('Chat Privado');
  });

  it('todos os elementos consultados por $("id") em app-controller.ts existem em template.ts', () => {
    const tpl = readText('packages', 'ui', 'src', 'template.ts');
    const ctrl = readUiControllersSource();
    const idsInTemplate = new Set(Array.from(tpl.matchAll(/\bid="([^"]+)"/g), (m) => m[1]));
    const missing: string[] = [];
    for (const m of ctrl.matchAll(/\$(?:<[^>]+>)?\('([^']+)'\)/g)) {
      const id = m[1];
      if (id && !idsInTemplate.has(id)) missing.push(id);
    }
    expect(missing).toEqual([]);
  });
});

describe('auditoria Tauri 2 (capabilities least-privilege & CSP)', () => {
  it('capabilities/default.json não concede fs, shell, http, process ou allow-all', () => {
    const cap = JSON.parse(
      readText('apps', 'desktop', 'src-tauri', 'capabilities', 'default.json')
    ) as { windows: string[]; permissions: string[] };
    expect(cap.windows).toEqual(['main']);
    const joined = cap.permissions.join(' ');
    expect(joined).not.toMatch(/\b(fs|shell|http|process|opener|dialog):|allow-all/i);
    expect(cap.permissions).toContain('core:default');
    expect(cap.permissions).toContain('core:event:default');
  });

  it('tauri.conf.json mantém withGlobalTauri=false e CSP sem unsafe-inline/eval em script-src', () => {
    const conf = JSON.parse(
      readText('apps', 'desktop', 'src-tauri', 'tauri.conf.json')
    ) as { app: { withGlobalTauri: boolean; security: { csp: string } } };
    expect(conf.app.withGlobalTauri).toBe(false);
    const csp = conf.app.security.csp;
    expect(typeof csp).toBe('string');
    const scriptDirective = csp
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith('script-src'));
    expect(scriptDirective).toBeDefined();
    expect(scriptDirective).not.toContain('unsafe-inline');
    expect(scriptDirective).not.toContain("'unsafe-eval'");
    expect(scriptDirective).toContain("'self'");
    expect(scriptDirective).toContain("'wasm-unsafe-eval'");
    expect(scriptDirective).toContain('blob:');
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('os 10 métodos IPC removidos não existem na ponte platform nem nos comandos Tauri', () => {
    const ipcFiles = [
      ['packages', 'platform', 'src', 'interfaces.ts'],
      ['packages', 'platform', 'src', 'desktop.ts'],
      ['packages', 'platform', 'src', 'web.ts'],
      ['apps', 'desktop', 'src-tauri', 'src', 'commands.rs'],
      ['apps', 'desktop', 'src-tauri', 'src', 'lib.rs'],
    ] as const;
    const removed = /\b(createCommunity|create_community|createChannel|create_channel|setMemberRole|set_member_role|moderateMember|moderate_member|getFriends|get_friends|addFriend|add_friend|respondFriendRequest|respond_friend_request|setUserBlocked|set_user_blocked|joinByInvite|join_by_invite|createInvite|create_invite)\b/;
    for (const parts of ipcFiles) {
      expect(removed.test(readText(...parts)), parts.join('/')).toBe(false);
    }
  });
});
