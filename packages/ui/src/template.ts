// RiDisc P2P Complete HTML Shell Template
// Preserves 100% of classic RiDisc direct password-room UX & DOM contracts,
// with Decentralized P2P Rooms, Private Chat (DM), Desktop Behavior, and Diagnostics.

export function renderAppTemplate(): string {
  return /* html */ `
  <div id="app" class="app-shell">
    <!-- Main Stage -->
    <main class="main-area">
      <!-- Clean Apple Liquid Glass Top Bar -->
      <header class="topbar">
        <div class="topbar-left">
          <div id="topbar-context" class="topbar-context hidden">
            <span class="topbar-brand-mark" aria-hidden="true">
              <svg viewBox="0 0 64 64" width="24" height="24" xmlns="http://www.w3.org/2000/svg">
                <defs>
                  <linearGradient id="ridisc-tb-bg" x1="0" y1="0" x2="1" y2="1">
                    <stop offset="0%" stop-color="#22242a"/>
                    <stop offset="52%" stop-color="#101115"/>
                    <stop offset="100%" stop-color="#07080a"/>
                  </linearGradient>
                  <radialGradient id="ridisc-tb-glow" cx="0.22" cy="0.16" r="0.72">
                    <stop offset="0%" stop-color="#ffffff" stop-opacity="0.22"/>
                    <stop offset="48%" stop-color="#ffffff" stop-opacity="0.06"/>
                    <stop offset="100%" stop-color="#ffffff" stop-opacity="0"/>
                  </radialGradient>
                  <linearGradient id="ridisc-tb-r" x1="0" y1="0" x2="0.25" y2="1">
                    <stop offset="0%" stop-color="#ffffff"/>
                    <stop offset="100%" stop-color="#d8dce6"/>
                  </linearGradient>
                </defs>
                <rect x="1.5" y="1.5" width="61" height="61" rx="14" fill="url(#ridisc-tb-bg)"/>
                <rect x="1.5" y="1.5" width="61" height="61" rx="14" fill="url(#ridisc-tb-glow)"/>
                <rect x="1.5" y="1.5" width="61" height="61" rx="14" fill="none" stroke="rgba(255,255,255,0.16)" stroke-width="1.5"/>
                <path fill-rule="evenodd" fill="url(#ridisc-tb-r)" d="M19 15 H34.5 C41.6 15 46.2 19.3 46.2 25.7 C46.2 30.6 43.4 34.4 38.6 35.8 L47 49 H38.8 L31.2 36.8 H26.2 V49 H19 Z M26.2 21.2 V30.7 H33.8 C37.2 30.7 39 28.9 39 25.95 C39 23.0 37.2 21.2 33.8 21.2 Z"/>
              </svg>
            </span>
            <span id="topbar-room-title" class="topbar-title">RiDisc</span>
          </div>
        </div>

        <nav id="room-tools-bar" class="room-tools-bar hidden" aria-label="Ferramentas da sala">
          <button type="button" id="btn-vc-soundboard" class="topbar-tool-btn vc-btn--soundboard" title="Soundboard (Alt+B)" aria-label="Soundboard" aria-controls="soundboard-panel" aria-expanded="false">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M9 18V5l12-2v13"/>
              <circle cx="6" cy="18" r="3"/>
              <circle cx="18" cy="16" r="3"/>
            </svg>
            <span class="topbar-tool-label">Sons</span>
            <span id="vc-soundboard-dot" class="sb-dock-dot hidden" aria-hidden="true"></span>
          </button>

          <button type="button" id="btn-vc-watchparty" class="topbar-tool-btn vc-btn--collab" title="Assistir Juntos" aria-label="Assistir Juntos" aria-controls="watch-party-panel" aria-expanded="false">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="2" y="4" width="20" height="16" rx="2.5"/>
              <polygon points="10 9 15 12 10 15 10 9"/>
            </svg>
            <span class="topbar-tool-label">Assistir</span>
            <span id="vc-watchparty-dot" class="vc-collab-dot hidden" aria-hidden="true"></span>
          </button>

          <button type="button" id="btn-vc-whiteboard" class="topbar-tool-btn vc-btn--collab" title="Quadro Branco" aria-label="Quadro Branco" aria-controls="whiteboard-panel" aria-expanded="false">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 20h9"/>
              <path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/>
            </svg>
            <span class="topbar-tool-label">Quadro</span>
            <span id="vc-whiteboard-dot" class="vc-collab-dot hidden" aria-hidden="true"></span>
          </button>

          <button type="button" id="btn-vc-notepad" class="topbar-tool-btn vc-btn--collab" title="Bloco de Notas Privado" aria-label="Bloco de Notas Privado" aria-controls="notepad-panel" aria-expanded="false">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/>
              <polyline points="14 2 14 8 20 8"/>
              <line x1="8" y1="13" x2="16" y2="13"/>
              <line x1="8" y1="17" x2="13" y2="17"/>
            </svg>
            <span class="topbar-tool-label">Notas</span>
            <span id="vc-notepad-dot" class="vc-collab-dot hidden" aria-hidden="true"></span>
          </button>

          <span class="topbar-tool-sep" aria-hidden="true"></span>

          <button type="button" id="btn-vc-sidechat" class="topbar-tool-btn vc-btn--chat" title="Chat de texto" aria-label="Chat de texto" aria-controls="chat-stage" aria-expanded="false">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/>
            </svg>
            <span class="topbar-tool-label">Chat</span>
            <span id="chat-unread-badge" class="topbar-tool-badge hidden">0</span>
          </button>
        </nav>

        <div class="topbar-right">
          <button type="button" id="btn-topbar-pwa-install" class="pwa-install-pill hidden" title="Instalar RiDisc como aplicativo" aria-label="Instalar aplicativo RiDisc">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
              <polyline points="7 10 12 15 17 10"/>
              <line x1="12" y1="15" x2="12" y2="3"/>
            </svg>
            <span>Instalar App</span>
          </button>
          <button type="button" id="btn-room-approvals" class="icon-btn hidden" title="Solicitações de entrada na sala" aria-label="Solicitações de entrada" aria-controls="room-approvals-panel" aria-expanded="false">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/>
              <path d="M9 12l2 2 4-4"/>
            </svg>
            <span id="room-approvals-badge" class="icon-badge hidden">0</span>
          </button>
          <button type="button" id="btn-room-copy-pass" class="icon-btn hidden" title="Copiar senha da sala" aria-label="Copiar senha da sala">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="7.5" cy="15.5" r="5.5"/>
              <path d="m21 2-9.6 9.6"/>
              <path d="m15.5 7.5 3 3L22 7l-3-3"/>
            </svg>
          </button>
          <button type="button" id="btn-switch-room" class="icon-btn hidden" title="Sair da sala" aria-label="Sair da sala">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
              <polyline points="16 17 21 12 16 7"/>
              <line x1="21" y1="12" x2="9" y2="12"/>
            </svg>
          </button>
          <span id="topbar-actions-divider" class="topbar-divider hidden" aria-hidden="true"></span>
          <button type="button" id="btn-top-settings" class="icon-btn" title="Configurações" aria-label="Configurações">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3"/>
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>
            </svg>
          </button>
          <button type="button" id="btn-toggle-members" class="icon-btn active" title="Membros e chat privado" aria-label="Membros" aria-controls="members-sidebar" aria-expanded="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
              <circle cx="9" cy="7" r="4"/>
              <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
              <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
            </svg>
            <span id="members-dm-badge" class="icon-badge hidden">0</span>
          </button>
        </div>
      </header>

      <!-- Content Split (Main Voice/Screen Stage + Optional Side Chat & Members) -->
      <div class="stage-body">
        <!-- VOICE & SCREEN SHARE STAGE -->
        <section id="voice-stage" class="voice-stage" aria-label="Sala de voz e transmissão de tela">
          <!-- Screen Share Spotlight Theater (100% Stage Coverage) -->
          <div id="screen-theater" class="screen-theater hidden">
            <div class="theater-topbar">
              <div class="theater-streamer-group">
                <div class="theater-streamer">
                  <span class="live-badge"><span class="live-dot"></span>AO VIVO</span>
                  <span id="theater-streamer-name" class="theater-name">Transmitindo tela</span>
                  <span id="theater-spotlight-badge" class="theater-spotlight-badge hidden">★ Em destaque</span>
                </div>
                <span id="theater-stream-stats" class="theater-stats hidden" aria-live="off"></span>
              </div>
              <div id="theater-switcher" class="theater-switcher"></div>
              <div class="theater-top-actions">
                <button type="button" id="btn-theater-spotlight" class="theater-btn theater-btn--spotlight hidden" title="Destacar esta transmissão para todos na sala" aria-label="Destacar transmissão">
                  ★ Destacar
                </button>
                <button type="button" id="btn-theater-stop-peer" class="theater-btn theater-btn--danger hidden" title="Encerrar transmissão deste participante (Dono)" aria-label="Encerrar transmissão">
                  Encerrar
                </button>
                <button type="button" id="btn-theater-close" class="theater-btn" title="Minimizar visualização da tela" aria-label="Minimizar visualização da tela">
                  Minimizar
                </button>
              </div>
            </div>

            <div class="theater-video-wrap">
              <video id="screen-video" autoplay playsinline preload="none"></video>
              <div id="self-preview-banner" class="self-preview-banner hidden">
                <span>Você está transmitindo sua tela</span>
                <button type="button" id="btn-stop-from-theater" class="btn btn--sm btn--danger">Parar</button>
              </div>
            </div>

            <div class="theater-bottombar">
              <div class="theater-audio-ctrl">
                <button type="button" id="btn-stream-mute" class="icon-btn" title="Silenciar áudio da transmissão" aria-label="Silenciar transmissão">
                  <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                    <path d="M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14"/>
                  </svg>
                </button>
                <input id="stream-volume" type="range" min="0" max="100" value="100" aria-label="Volume da transmissão" />
              </div>
              <div class="theater-right-ctrls">
                <button type="button" id="btn-stream-fit" class="theater-btn" title="Alternar entre ajustar e preencher toda a tela">Preencher</button>
                <button type="button" id="btn-stream-pip" class="theater-btn" title="Picture-in-Picture">PiP</button>
                <button type="button" id="btn-stream-fullscreen" class="theater-btn" title="Tela cheia">Tela cheia</button>
              </div>
            </div>
          </div>

          <!-- Voice Participant Grid & Direct Decentralized Room Hub -->
          <div id="voice-grid-wrap" class="voice-grid-wrap">
            <!-- Direct-Entry RiDisc Room Hub (Create with Password / Join with Password) -->
            <div id="room-hub" class="room-hub">
              <div class="room-hub-card">
                <div class="room-hub-brand">
                  <div class="brand-badge" aria-hidden="true">
                    <svg viewBox="0 0 64 64" width="40" height="40" xmlns="http://www.w3.org/2000/svg">
                      <defs>
                        <linearGradient id="ridisc-hub-bg" x1="0" y1="0" x2="1" y2="1">
                          <stop offset="0%" stop-color="#22242a"/>
                          <stop offset="52%" stop-color="#101115"/>
                          <stop offset="100%" stop-color="#07080a"/>
                        </linearGradient>
                        <radialGradient id="ridisc-hub-glow" cx="0.22" cy="0.16" r="0.72">
                          <stop offset="0%" stop-color="#ffffff" stop-opacity="0.22"/>
                          <stop offset="48%" stop-color="#ffffff" stop-opacity="0.06"/>
                          <stop offset="100%" stop-color="#ffffff" stop-opacity="0"/>
                        </radialGradient>
                        <linearGradient id="ridisc-hub-r" x1="0" y1="0" x2="0.25" y2="1">
                          <stop offset="0%" stop-color="#ffffff"/>
                          <stop offset="100%" stop-color="#d8dce6"/>
                        </linearGradient>
                      </defs>
                      <rect x="1.5" y="1.5" width="61" height="61" rx="14" fill="url(#ridisc-hub-bg)"/>
                      <rect x="1.5" y="1.5" width="61" height="61" rx="14" fill="url(#ridisc-hub-glow)"/>
                      <rect x="1.5" y="1.5" width="61" height="61" rx="14" fill="none" stroke="rgba(255,255,255,0.16)" stroke-width="1.5"/>
                      <path fill-rule="evenodd" fill="url(#ridisc-hub-r)" d="M19 15 H34.5 C41.6 15 46.2 19.3 46.2 25.7 C46.2 30.6 43.4 34.4 38.6 35.8 L47 49 H38.8 L31.2 36.8 H26.2 V49 H19 Z M26.2 21.2 V30.7 H33.8 C37.2 30.7 39 28.9 39 25.95 C39 23.0 37.2 21.2 33.8 21.2 Z"/>
                    </svg>
                  </div>
                  <div>
                    <h2 class="room-hub-title">RiDisc</h2>
                    <p class="room-hub-sub">Salas privadas por senha</p>
                  </div>
                </div>

                <!-- Quick Profile Bar (always editable & auto-saved, max 16 chars) -->
                <div class="hub-profile-row">
                  <button type="button" id="hub-avatar-btn" class="avatar-preview-btn avatar-preview-btn--sm" title="Alterar foto de perfil" aria-label="Alterar foto de perfil">
                    <div id="hub-avatar-preview" class="avatar avatar--picker-sm"></div>
                    <span class="avatar-camera-overlay" aria-hidden="true">
                      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2Z"/>
                        <circle cx="12" cy="13" r="4"/>
                      </svg>
                    </span>
                  </button>
                  <input id="hub-avatar-input" type="file" accept="image/*" class="hidden" />
                  <label class="hub-name-field">
                    <span>Apelido</span>
                    <input id="hub-name" type="text" maxlength="16" placeholder="Seu nome" autocomplete="off" />
                  </label>
                </div>

                <!-- Create / Join Mode Switcher -->
                <div id="hub-mode-tabs" class="seg-group" role="tablist" aria-label="Modo de sala">
                  <button type="button" class="seg-btn active" data-hub-mode="join" role="tab" aria-selected="true">Entrar na Sala</button>
                  <button type="button" class="seg-btn" data-hub-mode="create" role="tab" aria-selected="false">Criar Sala</button>
                </div>

                <form id="hub-room-form" class="room-hub-form" aria-label="Entrar ou criar sala por senha" novalidate>
                  <label id="hub-room-name-wrap" class="field hidden">
                    <span id="hub-room-name-label">Nome da sala <em class="field-opt">(opcional)</em></span>
                    <input id="hub-room-name" type="text" maxlength="48" placeholder="Ex: Call da galera" autocomplete="off" />
                  </label>

                  <label id="hub-pass-wrap" class="field">
                    <span id="hub-pass-label">Senha da sala</span>
                    <div class="pass-input-wrap">
                      <input id="hub-room-password" type="password" maxlength="80" required placeholder="Digite a senha da sala" autocomplete="off" />
                      <button type="button" id="btn-toggle-hub-pass" class="pass-eye-btn" title="Mostrar ou ocultar senha" aria-label="Mostrar senha">
                        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
                          <circle cx="12" cy="12" r="3"/>
                        </svg>
                      </button>
                    </div>
                  </label>

                  <div id="hub-error" class="auth-error hidden" role="alert"></div>

                  <button type="submit" id="btn-hub-submit" class="btn btn--primary btn--full">Entrar na Sala</button>
                </form>

                <button type="button" id="hub-pwa-install-btn" class="hub-pwa-install hidden" aria-label="Instalar RiDisc como aplicativo">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                    <polyline points="7 10 12 15 17 10"/>
                    <line x1="12" y1="15" x2="12" y2="3"/>
                  </svg>
                  <span id="hub-pwa-install-label">Instalar como Aplicativo</span>
                </button>

                <footer id="hub-credits" class="hub-credits" aria-label="Créditos">
                  <span class="hub-credits-author">Criado por <strong>Richard</strong></span>
                  <div class="credits-ig-cluster">
                    <a
                      href="https://www.instagram.com/richard.ittou/"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="credits-portrait-link credits-portrait-link--compact"
                      title="Richard (@richard.ittou)"
                      aria-label="Foto de Richard — Instagram @richard.ittou"
                    >
                      <img
                        src="/richard-avatar.jpg"
                        alt="Richard"
                        width="28"
                        height="28"
                        class="credits-portrait-img"
                        decoding="async"
                      />
                    </a>
                    <a
                      href="https://www.instagram.com/richard.ittou/"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="credits-ig-link credits-ig-link--compact"
                      title="Instagram de Richard (@richard.ittou)"
                      aria-label="Instagram de Richard (@richard.ittou)"
                    >
                      <svg class="credits-ig-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <rect x="2" y="2" width="20" height="20" rx="5" ry="5"/>
                        <path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z"/>
                        <line x1="17.5" y1="6.5" x2="17.51" y2="6.5"/>
                      </svg>
                      <span>@richard.ittou</span>
                      <svg class="credits-ig-arrow" viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <line x1="7" y1="17" x2="17" y2="7"/>
                        <polyline points="7 7 17 7 17 17"/>
                      </svg>
                    </a>
                  </div>
                </footer>
              </div>
            </div>

            <!-- Waiting Room (Pending / Rejected / Closed Approval Gate) -->
            <div id="room-waiting-room" class="room-waiting-room hidden" role="status" aria-live="polite">
              <div id="room-waiting-card" class="room-waiting-card" data-waiting-state="pending">
                <div class="waiting-orb-wrap" aria-hidden="true">
                  <span class="waiting-orb-ring"></span>
                  <span class="waiting-orb-core">
                    <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/>
                      <path d="M12 8v4"/>
                      <path d="M12 16h.01"/>
                    </svg>
                  </span>
                </div>
                <div class="waiting-header">
                  <span id="waiting-kicker" class="waiting-kicker">Sala de Espera</span>
                  <h2 id="waiting-room-name" class="waiting-room-name">Sala Privada</h2>
                  <p class="waiting-owner-line">Criador: <strong id="waiting-owner-name">Proprietário</strong></p>
                </div>
                <div class="waiting-status-box">
                  <p id="waiting-status-text" class="waiting-status-text">Aguardando aprovação do proprietário...</p>
                  <p id="waiting-status-sub" class="waiting-status-sub">Sua senha foi validada. Assim que o criador aceitar sua solicitação, você entrará automaticamente.</p>
                </div>
                <div class="waiting-self-pill">
                  <div id="waiting-self-avatar" class="avatar avatar--xs"></div>
                  <span id="waiting-self-name">Você</span>
                </div>
                <div class="waiting-actions">
                  <button type="button" id="btn-waiting-cancel" class="btn btn--ghost">Cancelar solicitação</button>
                  <button type="button" id="btn-waiting-back" class="btn btn--primary hidden">Voltar</button>
                </div>
              </div>
            </div>

            <div id="voice-empty-prompt" class="voice-empty hidden">
              <div class="voice-empty-icon" aria-hidden="true">
                <img
                  src="/voice-sound-icon.jpg"
                  alt=""
                  width="72"
                  height="72"
                  class="voice-empty-icon-img"
                  decoding="async"
                />
              </div>
              <h2 id="voice-empty-title">Chamada de Voz</h2>
              <button type="button" id="btn-join-voice-cta" class="btn btn--success">Entrar na Chamada</button>
            </div>

            <div id="voice-grid" class="voice-grid"></div>
          </div>

          <!-- Synchronized Watch Party Stage Overlay (Launcher-Controlled, Live P2P & YouTube) -->
          <div id="watch-party-panel" class="wp-panel hidden" role="region" aria-label="Assistir Juntos sincronizado">
            <div class="wp-topbar">
              <div class="wp-head-left">
                <span class="wp-badge hidden" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="2" y="4" width="20" height="16" rx="2.5"/>
                    <polygon points="10 9 15 12 10 15 10 9"/>
                  </svg>
                  <span>Assistir</span>
                </span>
                <span id="wp-title" class="wp-title">Assistir Juntos</span>
                <span id="wp-live-pill" class="wp-live-pill hidden"><span class="wp-live-dot" aria-hidden="true"></span>Ao vivo</span>
                <span id="wp-role-badge" class="wp-role-pill hidden"></span>
              </div>

              <div id="wp-owner-setup" class="wp-owner-setup hidden">
                <button type="button" id="btn-wp-pick-file" class="btn btn--secondary btn--xs" title="Escolher arquivo de vídeo local">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                    <polyline points="17 8 12 3 7 8"/>
                    <line x1="12" y1="3" x2="12" y2="15"/>
                  </svg>
                  <span>Arquivo</span>
                </button>
                <input id="wp-file-input" type="file" accept="video/*,.mp4,.webm,.mov,.mkv,.m4v,.ogv" class="hidden" />
                <form id="wp-url-form" class="wp-url-form">
                  <input id="wp-url-input" type="text" inputmode="url" placeholder="Link do YouTube ou vídeo..." autocomplete="off" spellcheck="false" aria-label="Link de vídeo para Assistir Juntos" />
                  <button type="submit" id="btn-wp-submit" class="btn btn--primary btn--xs">Abrir</button>
                </form>
              </div>

              <div class="wp-top-actions">
                <button type="button" id="btn-wp-end" class="btn btn--ghost btn--xs wp-end-btn hidden" title="Encerrar reprodução para a sala">Encerrar</button>
                <button type="button" id="btn-wp-minimize" class="icon-btn icon-btn--xs" title="Fechar Assistir Juntos" aria-label="Fechar Assistir Juntos">
                  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                  </svg>
                </button>
              </div>
            </div>

            <div id="wp-request-bar" class="wp-request-bar hidden" role="status" aria-live="polite">
              <span class="wp-request-dot" aria-hidden="true"></span>
              <span id="wp-request-text" class="wp-request-text">Aguardando autorização do dono...</span>
              <button type="button" id="btn-wp-request-cancel" class="btn btn--ghost btn--xs">Cancelar</button>
            </div>

            <div id="wp-stage" class="wp-stage">
              <video id="wp-video" class="wp-video hidden" playsinline preload="auto" disablepictureinpicture controlslist="nodownload noplaybackrate noremoteplayback"></video>
              <iframe id="wp-iframe" class="wp-iframe hidden" title="Assistir Juntos — YouTube" credentialless referrerpolicy="strict-origin-when-cross-origin" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen" allowfullscreen></iframe>

              <div id="wp-viewer-shield" class="wp-viewer-shield hidden" aria-hidden="true"></div>
              <div id="wp-lock-toast" class="wp-lock-toast hidden" role="status" aria-live="polite"></div>
              <button type="button" id="btn-wp-unmute-overlay" class="wp-unmute-overlay hidden" title="Ativar o áudio local do vídeo">
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                  <line x1="23" y1="9" x2="17" y2="15"/>
                  <line x1="17" y1="9" x2="23" y2="15"/>
                </svg>
                <span>Ativar som</span>
              </button>

              <div id="wp-empty" class="wp-empty">
                <span class="wp-empty-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="2" y="4" width="20" height="16" rx="2.5"/>
                    <polygon points="10 9 15 12 10 15 10 9"/>
                  </svg>
                </span>
                <h3>Assistir Juntos</h3>
                <p id="wp-empty-copy">Envie um vídeo local ou cole um link do YouTube para assistir com a sala.</p>
              </div>

              <div id="wp-transfer-overlay" class="wp-transfer-overlay hidden">
                <div class="wp-transfer-card">
                  <strong id="wp-transfer-title">Conectando vídeo ao vivo...</strong>
                  <div class="wp-transfer-track">
                    <div id="wp-transfer-fill" class="wp-transfer-fill"></div>
                  </div>
                  <span id="wp-transfer-detail" class="wp-transfer-detail">0%</span>
                  <button type="button" id="btn-wp-match-local-file" class="btn btn--secondary btn--xs hidden" title="Se você já tem este vídeo salvo no PC, abra direto para sincronizar na hora">
                    Já tenho este arquivo no PC
                  </button>
                  <input id="wp-member-local-file-input" type="file" accept="video/*,.mp4,.webm,.mov,.mkv,.m4v,.ogv" class="hidden" />
                </div>
              </div>
            </div>

            <div id="wp-controls-bar" class="wp-controls-bar hidden">
              <div id="wp-transport-group" class="wp-transport-group">
                <button type="button" id="btn-wp-back10" class="wp-ctrl-btn" title="Voltar 10 segundos" aria-label="Voltar 10 segundos">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>
                </button>
                <button type="button" id="btn-wp-playpause" class="wp-ctrl-btn wp-ctrl-btn--play" title="Reproduzir ou pausar" aria-label="Reproduzir ou pausar">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>
                </button>
                <button type="button" id="btn-wp-fwd10" class="wp-ctrl-btn" title="Avançar 10 segundos" aria-label="Avançar 10 segundos">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>
                </button>
              </div>
              <div class="wp-seek-group">
                <span id="wp-time-cur" class="wp-time">0:00</span>
                <input id="wp-seek" type="range" min="0" max="1000" value="0" class="wp-seek" aria-label="Linha do tempo do vídeo" />
                <span id="wp-time-dur" class="wp-time">--:--</span>
              </div>
              <select id="wp-rate-select" class="wp-rate-select" aria-label="Velocidade de reprodução">
                <option value="0.5">0.5x</option>
                <option value="0.75">0.75x</option>
                <option value="1" selected>1x</option>
                <option value="1.25">1.25x</option>
                <option value="1.5">1.5x</option>
                <option value="2">2x</option>
              </select>
              <div class="wp-audio-group">
                <button type="button" id="btn-wp-mute" class="icon-btn icon-btn--xs" title="Silenciar vídeo" aria-label="Silenciar vídeo">
                  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                    <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
                  </svg>
                </button>
                <input id="wp-volume" type="range" min="0" max="100" value="85" class="wp-vol-slider" aria-label="Volume local do vídeo" />
                <button type="button" id="btn-wp-fullscreen" class="wp-ctrl-btn" title="Tela cheia" aria-label="Tela cheia">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>
                </button>
              </div>
            </div>
          </div>

          <!-- Infinite Collaborative Whiteboard Overlay (Open to ALL Participants by Default!) -->
          <div id="whiteboard-panel" class="wb-panel hidden" role="region" aria-label="Quadro Branco Colaborativo">
            <div class="wb-topbar">
              <div class="wb-head-left">
                <span class="wb-head-title">Quadro</span>
                <span id="wb-meta-label" class="wb-meta-pill"></span>
              </div>

              <div class="wb-top-actions">
                <div class="wb-zoom-cluster" title="Zoom (roda do mouse ou Espaço + arrastar)">
                  <button type="button" id="btn-wb-zoom-out" class="icon-btn icon-btn--xs" aria-label="Diminuir zoom">
                    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12"/></svg>
                  </button>
                  <button type="button" id="btn-wb-zoom-reset" class="wb-zoom-label" title="Redefinir zoom (100%)"><span id="wb-zoom-label">100%</span></button>
                  <button type="button" id="btn-wb-zoom-in" class="icon-btn icon-btn--xs" aria-label="Aumentar zoom">
                    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                  </button>
                </div>
                <span class="wb-head-sep" aria-hidden="true"></span>
                <button type="button" id="btn-wb-add-bg" class="wb-head-act" title="Adicionar imagem de fundo" aria-label="Adicionar imagem de fundo">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
                  <span>Imagem</span>
                </button>
                <button type="button" id="btn-wb-remove-bg" class="wb-head-act hidden" title="Remover imagem de fundo">Remover fundo</button>
                <input id="wb-bg-file-input" type="file" accept="image/*" class="hidden" />
                <button type="button" id="btn-wb-undo" class="wb-head-act" title="Desfazer (Ctrl+Z)" aria-label="Desfazer">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>
                </button>
                <button type="button" id="btn-wb-clear" class="wb-head-act wb-head-act--danger" title="Limpar quadro" aria-label="Limpar quadro">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                </button>
                <button type="button" id="btn-wb-export-png" class="wb-head-act" title="Salvar como PNG" aria-label="Salvar como PNG">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                </button>
                <span class="wb-head-sep" aria-hidden="true"></span>
                <button type="button" id="btn-wb-close" class="icon-btn icon-btn--xs" title="Fechar Quadro" aria-label="Fechar Quadro">
                  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
              </div>
            </div>

            <div class="wb-canvas-wrap">
              <canvas id="wb-canvas" class="wb-canvas"></canvas>
              <div id="wb-text-overlay" class="wb-text-overlay hidden">
                <input id="wb-text-input" type="text" maxlength="240" placeholder="Digite..." autocomplete="off" />
              </div>
            </div>

            <div class="wb-toolbar" role="toolbar" aria-label="Ferramentas do Quadro Branco">
              <div id="wb-tools-group" class="wb-tool-group">
                <button type="button" class="wb-tool-btn active" data-wb-tool="pen" title="Caneta livre" aria-pressed="true">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
                  <span>Caneta</span>
                </button>
                <button type="button" class="wb-tool-btn" data-wb-tool="highlighter" title="Marca-texto" aria-pressed="false">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/></svg>
                  <span>Marca</span>
                </button>
                <button type="button" class="wb-tool-btn" data-wb-tool="arrow" title="Seta" aria-pressed="false">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="5" y1="19" x2="19" y2="5"/><polyline points="9 5 19 5 19 15"/></svg>
                  <span>Seta</span>
                </button>
                <button type="button" class="wb-tool-btn" data-wb-tool="line" title="Linha reta" aria-pressed="false">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><line x1="5" y1="19" x2="19" y2="5"/></svg>
                  <span>Linha</span>
                </button>
                <button type="button" class="wb-tool-btn" data-wb-tool="rect" title="Retângulo" aria-pressed="false">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="5" width="16" height="14" rx="2"/></svg>
                  <span>Caixa</span>
                </button>
                <button type="button" class="wb-tool-btn" data-wb-tool="ellipse" title="Círculo" aria-pressed="false">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="8"/></svg>
                  <span>Círculo</span>
                </button>
                <button type="button" class="wb-tool-btn" data-wb-tool="text" title="Adicionar texto" aria-pressed="false">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 7 4 4 20 4 20 7"/><line x1="9" y1="20" x2="15" y2="20"/><line x1="12" y1="4" x2="12" y2="20"/></svg>
                  <span>Texto</span>
                </button>
                <button type="button" class="wb-tool-btn" data-wb-tool="laser" title="Ponteiro Laser" aria-pressed="false">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>
                  <span>Laser</span>
                </button>
                <button type="button" class="wb-tool-btn" data-wb-tool="eraser" title="Borracha" aria-pressed="false">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/></svg>
                  <span>Apagar</span>
                </button>
                <button type="button" class="wb-tool-btn" data-wb-tool="pan" title="Mover lousa (ou segure Espaço)" aria-pressed="false">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 11V6a2 2 0 0 0-4 0v4"/><path d="M14 10V4a2 2 0 0 0-4 0v6"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>
                  <span>Mover</span>
                </button>
              </div>
              <span class="wb-tool-sep" aria-hidden="true"></span>
              <div id="wb-colors-group" class="wb-color-group" role="group" aria-label="Cores"></div>
              <span class="wb-tool-sep" aria-hidden="true"></span>
              <div id="wb-widths-group" class="wb-width-group" role="group" aria-label="Espessura">
                <button type="button" class="wb-width-btn" data-wb-width="2" title="Fino" aria-label="Espessura fina"><span style="width:4px;height:4px"></span></button>
                <button type="button" class="wb-width-btn active" data-wb-width="3.5" title="Médio" aria-label="Espessura média"><span style="width:7px;height:7px"></span></button>
                <button type="button" class="wb-width-btn" data-wb-width="6.5" title="Grosso" aria-label="Espessura grossa"><span style="width:11px;height:11px"></span></button>
                <button type="button" class="wb-width-btn" data-wb-width="11" title="Extra grosso" aria-label="Espessura extra grossa"><span style="width:15px;height:15px"></span></button>
              </div>
            </div>
          </div>

          <!-- Live Soundboard Activity Pill -->
          <div id="soundboard-live-banner" class="sb-live-banner hidden" role="status" aria-live="polite">
            <span class="sb-eq" aria-hidden="true"><span></span><span></span><span></span></span>
            <span id="sb-live-emoji" class="sb-live-emoji" aria-hidden="true">🔊</span>
            <div class="sb-live-copy">
              <strong id="sb-live-name" class="sb-live-name">Som</strong>
              <span id="sb-live-sender" class="sb-live-sender">tocando na chamada</span>
            </div>
            <div class="sb-live-actions">
              <button type="button" id="btn-sb-live-save" class="sb-live-btn sb-live-btn--accent hidden" title="Salvar este som no seu Soundboard" aria-label="Salvar este som no seu Soundboard">+ Salvar</button>
              <button type="button" id="btn-sb-live-mute-peer" class="sb-live-btn hidden" title="Silenciar Soundboard deste participante" aria-label="Silenciar Soundboard deste participante">Silenciar</button>
            </div>
            <span id="sb-live-progress" class="sb-live-progress" aria-hidden="true"></span>
          </div>

          <!-- Floating Liquid Glass Soundboard Popover -->
          <div id="soundboard-panel" class="sb-panel hidden" role="dialog" aria-label="Soundboard P2P">
            <div id="soundboard-drop-overlay" class="sb-drop-overlay hidden" aria-hidden="true">
              <div class="sb-drop-box">
                <strong>Solte seus áudios aqui</strong>
                <span>MP3, WAV, OGG, WebM, M4A ou FLAC · Slots ilimitados</span>
              </div>
            </div>

            <div class="sb-head">
              <div class="sb-head-title">
                <span class="sb-head-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M9 18V5l12-2v13"/>
                    <circle cx="6" cy="18" r="3"/>
                    <circle cx="18" cy="16" r="3"/>
                  </svg>
                </span>
                <strong>Soundboard</strong>
                <span id="sb-count-badge" class="sb-count-pill">0 sons</span>
              </div>

              <div class="sb-head-controls">
                <div class="sb-vol-cluster" title="Volume do Soundboard">
                  <button type="button" id="btn-sb-mute" class="icon-btn icon-btn--xs sb-mute-btn" title="Silenciar ou ativar Soundboard" aria-label="Silenciar ou ativar Soundboard" aria-pressed="false">
                    <svg class="ico-sb-vol" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                      <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
                    </svg>
                    <svg class="ico-sb-muted hidden" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                      <line x1="23" y1="9" x2="17" y2="15"/>
                      <line x1="17" y1="9" x2="23" y2="15"/>
                    </svg>
                  </button>
                  <input id="sb-master-vol" type="range" min="0" max="200" value="80" class="sb-vol-slider" aria-label="Volume do Soundboard" />
                  <span id="sb-master-vol-val" class="sb-vol-val">80%</span>
                </div>

                <button type="button" id="btn-sb-add" class="btn btn--primary btn--xs sb-add-btn" title="Adicionar novo som ou gravar do microfone">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <line x1="12" y1="5" x2="12" y2="19"/>
                    <line x1="5" y1="12" x2="19" y2="12"/>
                  </svg>
                  <span>Som</span>
                </button>

                <button type="button" id="btn-sb-close" class="icon-btn icon-btn--xs" title="Fechar Soundboard (Esc)" aria-label="Fechar Soundboard">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                  </svg>
                </button>
              </div>
            </div>

            <!-- Library View -->
            <div id="soundboard-library-view" class="sb-library">
              <div id="sb-perm-bar" class="sb-perm-bar hidden"></div>
              <div class="sb-toolbar">
                <div class="sb-search-wrap">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
                  </svg>
                  <input id="sb-search" type="search" maxlength="48" placeholder="Buscar entre 2.000 memes..." autocomplete="off" aria-label="Buscar som no Soundboard" />
                </div>
                <button type="button" id="btn-sb-random" class="icon-btn icon-btn--xs sb-random-btn" title="Tocar meme aleatório" aria-label="Tocar meme aleatório">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/>
                    <polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/>
                    <line x1="4" y1="4" x2="9" y2="9"/>
                  </svg>
                </button>
                <div id="sb-filter-tabs" class="seg-group sb-filter-tabs" role="tablist" aria-label="Filtrar sons">
                  <button type="button" class="seg-btn active" data-sb-tab="memes" role="tab" aria-selected="true">Memes</button>
                  <button type="button" class="seg-btn" data-sb-tab="all" role="tab" aria-selected="false">Meus</button>
                  <button type="button" class="seg-btn" data-sb-tab="room" role="tab" aria-selected="false">Da Sala</button>
                  <button type="button" class="seg-btn" data-sb-tab="favorites" role="tab" aria-selected="false">Favoritos</button>
                  <button type="button" class="seg-btn" data-sb-tab="recent" role="tab" aria-selected="false">Recentes</button>
                </div>
              </div>

              <div id="sb-muted-peers" class="sb-muted-peers hidden"></div>

              <div id="sb-grid" class="sb-grid" role="list" aria-label="Lista de sons"></div>

              <div id="sb-empty" class="sb-empty hidden">
                <p id="sb-empty-text">Nenhum som salvo.</p>
              </div>

              <div class="sb-footer-hint">
                <span id="sb-status-hint">Arraste arquivos de áudio aqui</span>
                <button type="button" id="btn-sb-import-bulk" class="sb-link-btn">Importar</button>
              </div>
              <input id="sb-file-input" type="file" accept="audio/*,.mp3,.wav,.ogg,.opus,.webm,.m4a,.mp4,.aac,.flac" multiple class="hidden" />
            </div>

            <!-- Inline Add / Edit / Trim / Record View -->
            <div id="soundboard-editor-view" class="sb-editor hidden">
              <div class="sb-editor-head">
                <button type="button" id="btn-sb-editor-back" class="icon-btn icon-btn--xs" title="Voltar para a biblioteca" aria-label="Voltar para a biblioteca">
                  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polyline points="15 18 9 12 15 6"/>
                  </svg>
                </button>
                <strong id="sb-editor-title">Adicionar Som</strong>
                <span id="sb-editor-file-meta" class="sb-editor-file-meta">Nenhum áudio selecionado</span>
              </div>

              <div class="sb-editor-source-row">
                <button type="button" id="btn-sb-pick-file" class="btn btn--secondary btn--xs">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                    <polyline points="17 8 12 3 7 8"/>
                    <line x1="12" y1="3" x2="12" y2="15"/>
                  </svg>
                  <span>Escolher arquivo</span>
                </button>
                <button type="button" id="btn-sb-rec-mic" class="btn btn--secondary btn--xs sb-rec-btn" aria-pressed="false">
                  <span class="sb-rec-dot" aria-hidden="true"></span>
                  <span id="sb-rec-mic-label">Gravar do Mic</span>
                </button>
                <input id="sb-editor-file-input" type="file" accept="audio/*,.mp3,.wav,.ogg,.opus,.webm,.m4a,.mp4,.aac,.flac" class="hidden" />
              </div>

              <div id="sb-trim-box" class="sb-trim-box hidden">
                <div class="sb-trim-head">
                  <span class="sb-trim-label">Recorte do áudio</span>
                  <span id="sb-trim-range-label" class="sb-trim-range">0.0s – 1.0s (1.0s)</span>
                  <button type="button" id="btn-sb-editor-preview" class="btn btn--secondary btn--xs">Testar</button>
                </div>
                <div class="sb-trim-wave-wrap">
                  <div id="sb-trim-wave" class="sb-trim-wave" aria-hidden="true"></div>
                  <div id="sb-trim-window" class="sb-trim-window" aria-hidden="true"></div>
                </div>
                <div class="sb-trim-sliders">
                  <label class="sb-trim-field">
                    <span>Início</span>
                    <input id="sb-trim-start" type="range" min="0" max="1" step="0.05" value="0" aria-label="Início do recorte" />
                  </label>
                  <label class="sb-trim-field">
                    <span>Fim</span>
                    <input id="sb-trim-end" type="range" min="0.1" max="1" step="0.05" value="1" aria-label="Fim do recorte" />
                  </label>
                </div>
              </div>

              <div class="sb-editor-identity">
                <label class="sb-field sb-field--emoji">
                  <span>Ícone</span>
                  <input id="sb-edit-emoji" type="text" maxlength="8" value="🔊" autocomplete="off" aria-label="Emoji do som" />
                </label>
                <label class="sb-field sb-field--grow">
                  <span>Nome do som</span>
                  <input id="sb-edit-name" type="text" maxlength="36" placeholder="Ex: Aplausos, Vinheta" autocomplete="off" />
                </label>
              </div>

              <div id="sb-emoji-grid" class="sb-emoji-grid" role="listbox" aria-label="Escolher emoji"></div>

              <div class="sb-editor-tuning">
                <div class="sb-field">
                  <div class="sb-field-head">
                    <span>Volume do som</span>
                    <strong id="sb-edit-vol-val">100%</strong>
                  </div>
                  <input id="sb-edit-vol" type="range" min="10" max="200" value="100" aria-label="Volume individual do som" />
                </div>
                <div class="sb-field">
                  <div class="sb-field-head">
                    <span>Atalho rápido</span>
                    <button type="button" id="btn-sb-clear-hotkey" class="sb-link-btn hidden">Limpar</button>
                  </div>
                  <button type="button" id="btn-sb-edit-hotkey" class="sb-hotkey-btn">Definir atalho...</button>
                </div>
              </div>

              <label id="sb-edit-as-room-wrap" class="sb-editor-room-opt hidden">
                <input id="sb-edit-as-room" type="checkbox" />
                <span>Adicionar como <strong>Som da Sala</strong> (todos os participantes poderão usar)</span>
              </label>

              <div id="sb-editor-error" class="auth-error hidden" role="alert"></div>

              <div class="sb-editor-actions">
                <button type="button" id="btn-sb-editor-cancel" class="btn btn--ghost btn--sm">Cancelar</button>
                <button type="button" id="btn-sb-editor-save" class="btn btn--primary btn--sm">Salvar Som</button>
              </div>
            </div>
          </div>

          <!-- Studio Bottom Voice Controls Dock -->
          <div id="voice-controls-bar" class="voice-controls-bar hidden" role="toolbar" aria-label="Controles de chamada">
            <button type="button" id="btn-vc-mute" class="vc-btn" title="Microfone (Alt+M)" aria-label="Microfone">
              <svg class="ico-mic" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/>
                <path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3"/>
              </svg>
              <svg class="ico-mic-off hidden" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <line x1="2" y1="2" x2="22" y2="22"/>
                <path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2M5 10v2a7 7 0 0 0 12 5M15 9.34V5a3 3 0 0 0-5.68-1.33M9 9v3a3 3 0 0 0 5.12 2.12M12 19v3"/>
              </svg>
            </button>

            <button type="button" id="btn-vc-deafen" class="vc-btn" title="Ensurdecer (Alt+D)" aria-label="Ensurdecer">
              <svg class="ico-headset" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M3 18v-6a9 9 0 0 1 18 0v6"/>
                <path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3ZM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3Z"/>
              </svg>
              <svg class="ico-headset-off hidden" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <line x1="2" y1="2" x2="22" y2="22"/>
                <path d="M3 18v-6a9 9 0 0 1 14.5-7.1M21 12v6a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3M3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3Z"/>
              </svg>
            </button>

            <button type="button" id="btn-vc-camera" class="vc-btn" title="Ligar/desligar câmera (Alt+V)" aria-label="Ligar/desligar câmera" aria-pressed="false">
              <svg class="ico-cam hidden" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="m22 8-6 4 6 4V8Z"/>
                <rect x="2" y="6" width="14" height="12" rx="2" ry="2"/>
              </svg>
              <svg class="ico-cam-off" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M10.66 6H14a2 2 0 0 1 2 2v2.34l1 1L22 8v8"/>
                <path d="M16 16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h2"/>
                <line x1="2" y1="2" x2="22" y2="22"/>
              </svg>
            </button>

            <button type="button" id="btn-vc-screen" class="vc-btn vc-btn--wide" title="Transmitir tela em tempo real (720p · 60fps)" aria-label="Transmitir tela">
              <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="2" y="3" width="20" height="14" rx="2"/>
                <path d="M8 21h8M12 17v4M12 7v6M9.5 9.5 12 7l2.5 2.5"/>
              </svg>
              <span id="vc-screen-label" class="vc-label-full">Transmitir Tela</span>
              <span id="vc-screen-label-short" class="vc-label-short" aria-hidden="true">Tela</span>
            </button>

            <span class="vc-divider" aria-hidden="true"></span>

            <button type="button" id="btn-vc-leave" class="vc-btn vc-btn--danger" title="Sair da sala de voz" aria-label="Sair da sala de voz">
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91"/>
                <line x1="23" y1="1" x2="1" y2="23"/>
              </svg>
            </button>
          </div>
        </section>

        <!-- PRIVATE LOCAL NOTEPAD (Side Drawer — strictly local & private, never shared over P2P!) -->
        <aside id="notepad-panel" class="notepad-panel hidden" aria-label="Bloco de Notas Privado">
          <div class="notepad-head">
            <div class="notepad-title-wrap">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="opacity:.65;flex-shrink:0" aria-hidden="true">
                <rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>
              </svg>
              <input id="notepad-title" type="text" maxlength="80" value="Minhas Notas" class="notepad-title-input" aria-label="Título do bloco de notas privado" />
            </div>
            <button type="button" id="btn-notepad-close" class="icon-btn icon-btn--xs" title="Fechar Notas" aria-label="Fechar Notas">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
            </button>
          </div>
          <div class="notepad-toolbar" role="toolbar" aria-label="Ferramentas do Bloco de Notas">
            <div class="notepad-toolbar-group">
              <button type="button" id="btn-notepad-checklist" class="notepad-tool-btn" title="Inserir tarefa" aria-label="Inserir tarefa">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="6" height="6" rx="1.5"/><path d="m3 17 2 2 4-4"/><line x1="13" y1="8" x2="21" y2="8"/><line x1="13" y1="16" x2="21" y2="16"/></svg>
                <span>Tarefa</span>
              </button>
              <button type="button" id="btn-notepad-bullet" class="notepad-tool-btn" title="Inserir tópico" aria-label="Inserir tópico">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><circle cx="4" cy="6" r="1" fill="currentColor"/><circle cx="4" cy="12" r="1" fill="currentColor"/><circle cx="4" cy="18" r="1" fill="currentColor"/></svg>
              </button>
              <button type="button" id="btn-notepad-time" class="notepad-tool-btn" title="Inserir horário" aria-label="Inserir horário">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>
              </button>
            </div>
            <div class="notepad-toolbar-group notepad-toolbar-group--right">
              <button type="button" id="btn-notepad-copy" class="notepad-tool-btn" title="Copiar texto" aria-label="Copiar texto">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              </button>
              <button type="button" id="btn-notepad-export" class="notepad-tool-btn" title="Baixar .txt" aria-label="Baixar arquivo .txt">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
              </button>
              <button type="button" id="btn-notepad-clear" class="notepad-tool-btn notepad-tool-btn--danger" title="Limpar notas" aria-label="Limpar notas">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
              </button>
            </div>
          </div>
          <div id="notepad-editors-bar" class="notepad-editors-bar hidden" aria-live="polite"></div>
          <div class="notepad-editor-wrap">
            <textarea id="notepad-textarea" class="notepad-textarea" maxlength="60000" placeholder="Escreva suas anotações privadas..."></textarea>
            <div id="notepad-carets-layer" class="notepad-carets-layer hidden" aria-hidden="true"></div>
          </div>
          <div class="notepad-footer">
            <span id="notepad-stats">0 linhas · 0 caracteres</span>
            <span>Privado · Só você vê</span>
          </div>
        </aside>

        <!-- TEXT CHAT PANEL (Side Drawer) -->
        <section id="chat-stage" class="chat-stage is-sidechat hidden" aria-label="Chat de texto">
          <div id="chat-drop-overlay" class="chat-drop-overlay hidden" aria-hidden="true">
            <div class="chat-drop-box">
              <strong id="chat-drop-title">Solte para enviar no #geral</strong>
              <span>Arquivos até 4 GB · Transferência P2P direta</span>
            </div>
          </div>
          <div class="sidechat-header">
            <div id="sidechat-title-wrap" class="sidechat-title">
              <button type="button" id="btn-chat-back-geral" class="icon-btn icon-btn--xs hidden" title="Voltar para o canal" aria-label="Voltar para o canal">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <polyline points="15 18 9 12 15 6"/>
                </svg>
              </button>
              <span id="sidechat-hash" class="sidechat-hash">#</span>
              <div id="sidechat-dm-avatar" class="avatar avatar--xs hidden"></div>
              <span id="sidechat-title-text" class="sidechat-title-text">geral</span>
              <span id="sidechat-dm-badge" class="sidechat-dm-pill hidden">Privado</span>
            </div>
            <button type="button" id="btn-chat-search" class="icon-btn icon-btn--xs" title="Buscar nesta conversa (Ctrl+F)" aria-label="Buscar nesta conversa" aria-controls="chat-search" aria-expanded="false" aria-keyshortcuts="Control+f Meta+f">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                <circle cx="10.5" cy="10.5" r="6.75"/><path d="m16 16 5 5"/>
              </svg>
            </button>
            <button type="button" id="btn-close-sidechat" class="icon-btn icon-btn--xs" title="Fechar chat" aria-label="Fechar chat">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
            </button>
          </div>

          <div id="chat-search" class="chat-search hidden" role="search" aria-label="Buscar nesta conversa">
            <div class="chat-search-bar">
              <input id="chat-search-input" type="search" maxlength="120" autocomplete="off" spellcheck="false" placeholder="Buscar mensagem ou autor" aria-label="Mensagem ou autor" aria-controls="chat-search-results" />
              <button id="btn-chat-search-close" type="button" class="icon-btn icon-btn--xs" title="Fechar busca (Esc)" aria-label="Fechar busca">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 14 6-6 6 6"/></svg>
              </button>
            </div>
            <div id="chat-search-status" role="status" aria-live="polite"></div>
            <div id="chat-search-results" aria-label="Resultados da busca"></div>
          </div>

          <div id="chat-messages" class="chat-messages" role="log" aria-live="polite"></div>

          <div id="typing-bar" class="typing-bar"></div>

          <div class="composer-wrap">
            <div id="reply-banner" class="reply-banner hidden">
              <span>Respondendo a <strong id="reply-author"></strong>: <em id="reply-snippet"></em></span>
              <button type="button" id="btn-cancel-reply" class="icon-btn icon-btn--xs" title="Cancelar resposta" aria-label="Cancelar resposta">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                </svg>
              </button>
            </div>

            <div id="image-preview-bar" class="image-preview-bar hidden">
              <img id="image-preview-thumb" alt="Prévia da imagem" loading="lazy" decoding="async" />
              <span>Imagem pronta para enviar</span>
              <button type="button" id="btn-cancel-image" class="icon-btn icon-btn--xs" title="Remover imagem" aria-label="Remover imagem">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                </svg>
              </button>
            </div>

            <div id="file-preview-bar" class="file-preview-bar hidden">
              <span id="file-preview-ext" class="file-ext-badge">ARQ</span>
              <div class="file-preview-info">
                <strong id="file-preview-name">arquivo</strong>
                <span id="file-preview-size">0 B · P2P direto</span>
              </div>
              <button type="button" id="btn-cancel-file" class="icon-btn icon-btn--xs" title="Remover arquivo" aria-label="Remover arquivo">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                </svg>
              </button>
            </div>

            <!-- Voice Message Live Recorder Bar -->
            <div id="audio-record-bar" class="audio-record-bar hidden">
              <div class="audio-rec-left">
                <span class="audio-rec-dot" aria-hidden="true"></span>
                <span id="audio-rec-timer" class="audio-rec-timer">0:00</span>
                <div id="audio-rec-wave" class="audio-rec-wave" aria-hidden="true">
                  <span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span>
                </div>
              </div>
              <div class="audio-rec-actions">
                <button type="button" id="btn-cancel-record" class="btn btn--ghost btn--sm" title="Cancelar gravação" aria-label="Cancelar gravação">Cancelar</button>
                <button type="button" id="btn-send-record" class="btn btn--success btn--sm" title="Enviar áudio" aria-label="Enviar áudio">Enviar</button>
              </div>
            </div>

            <div id="composer-bar" class="composer">
              <input id="chat-file-input" type="file" class="hidden" />
              <button type="button" id="btn-attach-image" class="composer-btn" title="Enviar arquivo ou imagem (até 4 GB)" aria-label="Enviar arquivo ou imagem">
                <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/>
                </svg>
              </button>

              <textarea
                id="chat-input"
                rows="1"
                maxlength="2000"
                placeholder="Conversar em #geral"
                autocomplete="off"
                enterkeyhint="send"
              ></textarea>

              <div class="emoji-anchor">
                <button type="button" id="btn-emoji-picker" class="composer-btn" title="Inserir emoji" aria-label="Inserir emoji" aria-controls="emoji-popover" aria-expanded="false" aria-haspopup="true">
                  <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/>
                  </svg>
                </button>
                <div id="emoji-popover" class="emoji-popover hidden"></div>
              </div>

              <button type="button" id="btn-record-audio" class="composer-btn" title="Gravar áudio" aria-label="Gravar áudio">
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/>
                  <path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3"/>
                </svg>
              </button>

              <button type="button" id="btn-send-msg" class="composer-send" title="Enviar (Enter)" aria-label="Enviar mensagem">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                  <path d="M2.01 21 23 12 2.01 3 2 10l15 2-15 2z"/>
                </svg>
              </button>
            </div>
          </div>
        </section>

        <!-- RIGHT MEMBERS SIDEBAR -->
        <aside id="members-sidebar" class="members-sidebar" aria-label="Membros online">
          <div id="members-list" class="members-list"></div>
        </aside>
      </div>
    </main>
  </div>

  <!-- Mobile Backdrop -->
  <div id="mobile-backdrop" class="mobile-backdrop hidden"></div>

  <!-- Visually offscreen container for remote WebRTC voice <audio> elements (must not use display:none in WebView2) -->
  <div id="remote-audio-container" class="sr-audio-sink" aria-hidden="true"></div>

  <!-- Toast notifications -->
  <div id="toast-container" class="toast-container" aria-live="polite"></div>

  <!-- MODAL: Screen Share Options -->
  <div id="modal-screen" class="modal-backdrop hidden">
    <div class="modal modal--sm" role="dialog" aria-modal="true" aria-labelledby="modal-screen-title">
      <div class="modal-head">
        <div>
          <h2 id="modal-screen-title">Transmitir Tela</h2>
          <p class="modal-sub sr-only">720p · 60fps · Zero Delay · Qualidade excepcional com o menor ms possível</p>
        </div>
        <button type="button" class="modal-close" data-close-modal="modal-screen" aria-label="Fechar">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </div>
      <div class="modal-body">
        <div id="screen-error-banner" class="screen-error-banner hidden"></div>
        <div id="screen-source-block" class="hidden">
          <div id="screen-mode-tabs" class="seg-group seg-group--two hidden" hidden aria-hidden="true" role="tablist" aria-label="Modo de captura de tela">
            <button type="button" id="btn-screen-mode-native" class="seg-btn hidden" hidden aria-hidden="true" data-screen-mode="native" role="tab" aria-selected="false">Monitor</button>
            <button type="button" id="btn-screen-mode-window" class="seg-btn active" data-screen-mode="window" role="tab" aria-selected="true">Guia / Janela</button>
          </div>
          <label id="screen-monitor-wrap" class="field hidden" hidden aria-hidden="true" style="margin-top:10px">
            <span>Monitor</span>
            <select id="screen-monitor-select"></select>
          </label>
          <div id="screen-window-wrap" class="field hidden">
            <div class="field-slider-head">
              <span>Janela aberta</span>
              <button type="button" id="btn-refresh-windows" class="btn btn--ghost btn--xs">Atualizar</button>
            </div>
            <select id="screen-window-select" aria-label="Janela para transmitir"></select>
          </div>
          <div id="screen-desktop-tuning" class="screen-desktop-tuning hidden" hidden aria-hidden="true">
            <div class="screen-tuning-row">
              <span class="screen-tuning-label">Taxa de quadros (FPS)</span>
              <div id="screen-fps-group" class="seg-group seg-group--four" role="group" aria-label="FPS da transmissão">
                <button type="button" class="seg-btn" data-screen-fps="30" aria-pressed="false" title="30 FPS">30</button>
                <button type="button" class="seg-btn active" data-screen-fps="60" aria-pressed="true" title="60 FPS">60</button>
                <button type="button" class="seg-btn" data-screen-fps="90" aria-pressed="false" title="90 FPS (Experimental)">90</button>
                <button type="button" class="seg-btn" data-screen-fps="120" aria-pressed="false" title="120 FPS (Experimental)">120</button>
              </div>
            </div>
            <div class="screen-tuning-row">
              <span class="screen-tuning-label">Otimização</span>
              <div id="screen-content-group" class="seg-group seg-group--two" role="group" aria-label="Perfil da transmissão">
                <button type="button" class="seg-btn active" data-screen-content="motion" aria-pressed="true">Jogos / Vídeo</button>
                <button type="button" class="seg-btn" data-screen-content="detail" aria-pressed="false">Texto / Código</button>
              </div>
            </div>
            <div class="screen-tuning-row">
              <span class="screen-tuning-label">Codec GPU</span>
              <div id="screen-codec-group" class="seg-group seg-group--four" role="group" aria-label="Codec de vídeo">
                <button type="button" class="seg-btn active" data-screen-codec="auto" aria-pressed="true">Auto</button>
                <button type="button" class="seg-btn" data-screen-codec="h264" aria-pressed="false">H.264</button>
                <button type="button" class="seg-btn" data-screen-codec="vp9" aria-pressed="false">VP9</button>
                <button type="button" class="seg-btn" data-screen-codec="av1" aria-pressed="false">AV1</button>
              </div>
            </div>
            <div class="screen-tuning-row">
              <span class="screen-tuning-label">Captura</span>
              <div id="screen-capture-backend-group" class="seg-group seg-group--four" role="group" aria-label="Backend de captura">
                <button type="button" class="seg-btn active" data-screen-backend="auto" aria-pressed="true">Auto</button>
                <button type="button" class="seg-btn" data-screen-backend="dxgi" aria-pressed="false">DXGI</button>
                <button type="button" class="seg-btn" data-screen-backend="wgc" aria-pressed="false">WGC</button>
                <button type="button" class="seg-btn" data-screen-backend="gdi" aria-pressed="false">GDI</button>
              </div>
            </div>
            <div class="screen-v22-gpu-strip">
              <span class="screen-v22-gpu-dot" aria-hidden="true"></span>
              <span id="screen-codec-status" class="screen-v22-codec-status">Detecção automática de GPU ativa</span>
            </div>
            <div class="screen-v22-toggles">
              <label class="toggle-row screen-v22-toggle-row">
                <span class="screen-v22-toggle-copy">
                  <span class="screen-v22-toggle-title">HDR (BT.2020 / PQ)<span class="screen-v22-badge">10-bit</span></span>
                </span>
                <input id="opt-screen-hdr" type="checkbox" />
              </label>
              <label class="toggle-row screen-v22-toggle-row">
                <span class="screen-v22-toggle-copy">
                  <span class="screen-v22-toggle-title">Resolução dinâmica</span>
                  <span class="screen-v22-toggle-hint">Ajusta conforme a conexão</span>
                </span>
                <input id="opt-screen-dynamic-res" type="checkbox" />
              </label>
              <label class="toggle-row screen-v22-toggle-row">
                <span class="screen-v22-toggle-copy">
                  <span class="screen-v22-toggle-title">Ajuste automático de latência</span>
                  <span class="screen-v22-toggle-hint">Compensa oscilações da rede</span>
                </span>
                <input id="opt-screen-adaptive-playout" type="checkbox" checked />
              </label>
            </div>
          </div>
        </div>
        <div id="screen-mobile-hint" class="screen-mobile-hint hidden" role="status"></div>
        <div id="screen-preset-grid" class="preset-grid" role="group" aria-label="Qualidade da transmissão"></div>
        <label id="screen-audio-row" class="toggle-row toggle-row--box">
          <input id="screen-audio-toggle" type="checkbox" checked />
          <span id="screen-audio-label">Incluir áudio somente da guia ou janela transmitida (48kHz estéreo)</span>
        </label>
        <div class="modal-actions">
          <button type="button" class="btn btn--ghost" data-close-modal="modal-screen">Cancelar</button>
          <button type="button" id="btn-confirm-screen" class="btn btn--success">Transmitir</button>
        </div>
      </div>
    </div>
  </div>

  <!-- MODAL: Settings (Profile, Appearance, Audio, GTCRN & Desktop Behavior) -->
  <div id="modal-settings" class="modal-backdrop hidden">
    <div class="modal modal--settings" role="dialog" aria-modal="true" aria-labelledby="modal-settings-title">
      <div class="modal-head">
        <div>
          <h2 id="modal-settings-title">Configurações</h2>
          <p class="modal-sub">Perfil, aparência e áudio em tempo real</p>
        </div>
        <button type="button" class="modal-close" data-close-modal="modal-settings" aria-label="Fechar">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </div>
      <div class="settings-shell">
        <nav id="settings-rail" class="settings-rail" aria-label="Seções de configurações">
          <button type="button" class="settings-rail-btn active" data-settings-rail="settings-sec-profile" aria-current="true">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="8" r="4"/>
              <path d="M5 20a7 7 0 0 1 14 0"/>
            </svg>
            <span>Perfil</span>
          </button>
          <button type="button" class="settings-rail-btn" data-settings-rail="settings-sec-appearance" aria-current="false">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3" y="4" width="18" height="16" rx="3"/>
              <path d="M3 10h18"/>
              <circle cx="7.5" cy="7" r="0.8" fill="currentColor" stroke="none"/>
              <circle cx="10.5" cy="7" r="0.8" fill="currentColor" stroke="none"/>
            </svg>
            <span>Aparência</span>
          </button>
          <button type="button" class="settings-rail-btn" data-settings-rail="settings-sec-audio" aria-current="false">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/>
              <path d="M19 10v2a7 7 0 0 1-14 0v-2"/>
              <line x1="12" y1="19" x2="12" y2="22"/>
            </svg>
            <span>Áudio</span>
          </button>
        </nav>
        <div id="settings-modal-body" class="modal-body settings-content">
        <section id="settings-sec-profile" class="settings-sec-anchor" aria-label="Perfil">
          <div class="theme-card-head profile-sec-head">
            <div class="theme-card-title profile-sec-title">
              <span>Perfil</span>
            </div>
          </div>
          <div class="field profile-avatar-field">
            <span>Foto de perfil</span>
            <div class="avatar-picker avatar-picker--compact">
              <button type="button" id="settings-avatar-btn" class="avatar-preview-btn avatar-preview-btn--sm" title="Alterar foto de perfil" aria-label="Alterar foto de perfil">
                <div id="settings-avatar-preview" class="avatar avatar--picker-sm"></div>
                <span class="avatar-camera-overlay" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2Z"/>
                    <circle cx="12" cy="13" r="4"/>
                  </svg>
                </span>
                <span class="avatar-camera-badge" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2Z"/>
                    <circle cx="12" cy="13" r="4"/>
                  </svg>
                </span>
              </button>
              <div class="avatar-picker-meta">
                <div class="avatar-picker-actions">
                  <button type="button" id="btn-settings-avatar-pick" class="btn btn--secondary btn--sm">Alterar foto</button>
                  <button type="button" id="btn-settings-avatar-remove" class="btn btn--ghost btn--sm hidden">Remover</button>
                </div>
              </div>
              <input id="settings-avatar-input" type="file" accept="image/*" class="hidden" />
            </div>
          </div>

          <label class="field">
            <span>Apelido <em class="field-opt">(máx. 16)</em></span>
            <input id="settings-name" type="text" maxlength="16" autocomplete="off" />
          </label>

          <div class="field">
            <span>Cor do avatar</span>
            <div id="settings-colors" class="color-swatches"></div>
          </div>
        </section>

        <!-- Local-Only Appearance & Theme Personalization (never shared with other peers) -->
        <section id="settings-sec-appearance" class="theme-card settings-sec-anchor" aria-label="Aparência e Tema">
          <div class="theme-card-head">
            <div class="theme-card-title">
              <span class="theme-card-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/>
                  <circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/>
                  <circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/>
                  <circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/>
                  <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1.01-.23-.26-.38-.61-.38-.99 0-.83.67-1.5 1.5-1.5H16c3.31 0 6-2.69 6-6 0-4.96-4.49-9-10-9z"/>
                </svg>
              </span>
              <span>Aparência</span>
            </div>
            <button type="button" id="btn-theme-reset" class="btn btn--ghost btn--xs" title="Restaurar aparência padrão">Restaurar</button>
          </div>

          <div class="field">
            <span>Tema do aplicativo</span>
            <div id="theme-preset-grid" class="theme-preset-grid"></div>
          </div>

          <div class="field">
            <span>Cor de destaque</span>
            <div class="theme-accent-row">
              <div id="theme-accent-swatches" class="color-swatches"></div>
              <label class="color-chip-picker" title="Escolher qualquer cor de destaque">
                <input id="theme-color-accent" type="color" value="#6366f1" aria-label="Cor de destaque" />
                <span>Personalizar</span>
              </label>
            </div>
          </div>

          <div class="theme-color-grid hidden" hidden aria-hidden="true">
            <label class="theme-color-item">
              <span>Fundo geral</span>
              <div class="theme-color-ctrl">
                <input id="theme-color-bg" type="color" value="#000000" aria-label="Cor de fundo geral" />
                <code id="theme-color-bg-hex">#000000</code>
              </div>
            </label>
            <label class="theme-color-item">
              <span>Painéis e cards</span>
              <div class="theme-color-ctrl">
                <input id="theme-color-surface" type="color" value="#0a0b0e" aria-label="Cor dos painéis e cards" />
                <code id="theme-color-surface-hex">#0a0b0e</code>
              </div>
            </label>
            <label class="theme-color-item">
              <span>Textos</span>
              <div class="theme-color-ctrl">
                <input id="theme-color-text" type="color" value="#f5f6fa" aria-label="Cor dos textos" />
                <code id="theme-color-text-hex">#f5f6fa</code>
              </div>
            </label>
            <label class="theme-color-item">
              <span>Bordas</span>
              <div class="theme-color-ctrl">
                <input id="theme-color-border" type="color" value="#ffffff" aria-label="Cor das bordas" />
                <code id="theme-color-border-hex">#ffffff</code>
              </div>
            </label>
          </div>

          <!-- Call Stage Background -->
          <div class="bg-custom-box" data-bg-slot="call">
            <div class="bg-custom-head">
              <span>Fundo da chamada</span>
            </div>
            <div id="call-bg-mode-group" class="seg-group seg-group--four" role="group" aria-label="Tipo de fundo da chamada">
              <button type="button" class="seg-btn active" data-bg-mode="theme">Tema</button>
              <button type="button" class="seg-btn" data-bg-mode="color">Cor</button>
              <button type="button" class="seg-btn" data-bg-mode="gradient">Gradiente</button>
              <button type="button" class="seg-btn" data-bg-mode="image">Imagem</button>
            </div>

            <div id="call-bg-color-pane" class="bg-pane hidden">
              <label class="theme-color-item theme-color-item--inline">
                <span>Cor da chamada</span>
                <div class="theme-color-ctrl">
                  <input id="call-bg-color" type="color" value="#000000" />
                  <code id="call-bg-color-hex">#000000</code>
                </div>
              </label>
            </div>

            <div id="call-bg-gradient-pane" class="bg-pane hidden">
              <div id="call-bg-grad-presets" class="grad-swatches"></div>
              <div class="two-col">
                <label class="theme-color-item">
                  <span>Cor 1</span>
                  <div class="theme-color-ctrl">
                    <input id="call-bg-grad-1" type="color" value="#0f172a" />
                    <code id="call-bg-grad-1-hex">#0f172a</code>
                  </div>
                </label>
                <label class="theme-color-item">
                  <span>Cor 2</span>
                  <div class="theme-color-ctrl">
                    <input id="call-bg-grad-2" type="color" value="#312e81" />
                    <code id="call-bg-grad-2-hex">#312e81</code>
                  </div>
                </label>
              </div>
            </div>

            <div id="call-bg-image-pane" class="bg-pane hidden">
              <div class="bg-upload-row">
                <div id="call-bg-thumb" class="bg-upload-thumb">Sem imagem</div>
                <div class="bg-upload-actions">
                  <button type="button" id="btn-call-bg-pick" class="btn btn--secondary btn--sm">Escolher imagem</button>
                  <button type="button" id="btn-call-bg-clear" class="btn btn--ghost btn--sm hidden">Remover</button>
                </div>
                <input id="call-bg-file" type="file" accept="image/*" class="hidden" />
              </div>
            </div>

            <div id="call-bg-fx-pane" class="bg-fx-sliders hidden">
              <div class="field">
                <div class="field-slider-head">
                  <span>Escurecer fundo</span>
                  <strong id="call-bg-dim-val" class="field-slider-val">25%</strong>
                </div>
                <input id="call-bg-dim" type="range" min="0" max="85" value="25" />
              </div>
              <div class="field">
                <div class="field-slider-head">
                  <span>Desfoque (Blur)</span>
                  <strong id="call-bg-blur-val" class="field-slider-val">0px</strong>
                </div>
                <input id="call-bg-blur" type="range" min="0" max="20" value="0" />
              </div>
            </div>
          </div>

          <!-- Chat Background -->
          <div class="bg-custom-box" data-bg-slot="chat">
            <div class="bg-custom-head">
              <span>Fundo dos chats</span>
            </div>
            <div id="chat-bg-mode-group" class="seg-group seg-group--four" role="group" aria-label="Tipo de fundo dos chats">
              <button type="button" class="seg-btn active" data-bg-mode="theme">Tema</button>
              <button type="button" class="seg-btn" data-bg-mode="color">Cor</button>
              <button type="button" class="seg-btn" data-bg-mode="gradient">Gradiente</button>
              <button type="button" class="seg-btn" data-bg-mode="image">Imagem</button>
            </div>

            <div id="chat-bg-color-pane" class="bg-pane hidden">
              <label class="theme-color-item theme-color-item--inline">
                <span>Cor dos chats</span>
                <div class="theme-color-ctrl">
                  <input id="chat-bg-color" type="color" value="#060608" />
                  <code id="chat-bg-color-hex">#060608</code>
                </div>
              </label>
            </div>

            <div id="chat-bg-gradient-pane" class="bg-pane hidden">
              <div id="chat-bg-grad-presets" class="grad-swatches"></div>
              <div class="two-col">
                <label class="theme-color-item">
                  <span>Cor 1</span>
                  <div class="theme-color-ctrl">
                    <input id="chat-bg-grad-1" type="color" value="#111827" />
                    <code id="chat-bg-grad-1-hex">#111827</code>
                  </div>
                </label>
                <label class="theme-color-item">
                  <span>Cor 2</span>
                  <div class="theme-color-ctrl">
                    <input id="chat-bg-grad-2" type="color" value="#1e1b4b" />
                    <code id="chat-bg-grad-2-hex">#1e1b4b</code>
                  </div>
                </label>
              </div>
            </div>

            <div id="chat-bg-image-pane" class="bg-pane hidden">
              <div class="bg-upload-row">
                <div id="chat-bg-thumb" class="bg-upload-thumb">Sem imagem</div>
                <div class="bg-upload-actions">
                  <button type="button" id="btn-chat-bg-pick" class="btn btn--secondary btn--sm">Escolher imagem</button>
                  <button type="button" id="btn-chat-bg-clear" class="btn btn--ghost btn--sm hidden">Remover</button>
                </div>
                <input id="chat-bg-file" type="file" accept="image/*" class="hidden" />
              </div>
            </div>

            <div id="chat-bg-fx-pane" class="bg-fx-sliders hidden">
              <div class="field">
                <div class="field-slider-head">
                  <span>Escurecer fundo</span>
                  <strong id="chat-bg-dim-val" class="field-slider-val">40%</strong>
                </div>
                <input id="chat-bg-dim" type="range" min="0" max="88" value="40" />
              </div>
              <div class="field">
                <div class="field-slider-head">
                  <span>Desfoque (Blur)</span>
                  <strong id="chat-bg-blur-val" class="field-slider-val">0px</strong>
                </div>
                <input id="chat-bg-blur" type="range" min="0" max="20" value="0" />
              </div>
            </div>
          </div>
        </section>

        <!-- Audio Controls -->
        <section id="settings-sec-audio" class="settings-sec-anchor" aria-label="Áudio">
          <div class="theme-card-head">
            <div class="theme-card-title">
              <span class="theme-card-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/>
                  <path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3"/>
                </svg>
              </span>
              <span>Áudio</span>
            </div>
          </div>
          <label class="field">
            <span>Microfone de entrada</span>
            <select id="settings-mic-select"></select>
          </label>

          <label id="settings-speaker-field" class="field">
            <span>Dispositivo padrão de saída de som</span>
            <select id="settings-speaker-select" aria-label="Dispositivo padrão de saída de som"></select>
          </label>

          <div class="field">
            <div class="field-slider-head">
              <span>Volume do microfone</span>
              <strong id="settings-mic-gain-val" class="field-slider-val">100%</strong>
            </div>
            <input id="settings-mic-gain" type="range" min="0" max="400" value="100" aria-label="Volume do microfone" />
          </div>

          <div class="field">
            <div class="field-slider-head">
              <span>Volume de saída</span>
              <strong id="settings-out-vol-val" class="field-slider-val">100%</strong>
            </div>
            <input id="settings-out-vol" type="range" min="0" max="250" value="100" aria-label="Volume de saída" />
          </div>

          <div class="field">
            <span>Nível de entrada</span>
            <div class="mic-meter-track">
              <div id="settings-mic-meter" class="mic-meter-fill"></div>
            </div>
          </div>

          <label id="settings-sidetone-row" class="toggle-row toggle-row--box settings-sidetone-row">
            <input id="opt-voice-sidetone" type="checkbox" />
            <div class="settings-toggle-copy">
              <span class="settings-toggle-title">
                <span>Ouvir a própria voz nas chamadas</span>
                <span class="settings-latency-badge">0 ms</span>
              </span>
              <span class="settings-toggle-sub">Ouça seu microfone durante a chamada</span>
            </div>
          </label>

          <div id="settings-mic-test-row" class="settings-mic-test-row">
            <button type="button" id="btn-settings-mic-test" class="btn btn--secondary btn--sm settings-mic-test-btn" aria-pressed="false">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/>
                <path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3"/>
              </svg>
              <span id="settings-mic-test-label">Testar Microfone</span>
            </button>
            <span id="settings-mic-test-status" class="settings-mic-test-status">Testar retorno de áudio</span>
          </div>

          <div class="toggle-group hidden" hidden aria-hidden="true">
            <label class="toggle-row toggle-row--featured">
              <input id="opt-voice-boost" type="checkbox" />
              <span>Amplificador de Voz + Presença (aumenta ganho e brilho da voz)</span>
            </label>
            <label class="toggle-row">
              <input id="opt-studio" type="checkbox" />
              <span>Modo Áudio Estúdio HD (256 kbps estéreo)</span>
            </label>
            <label class="toggle-row">
              <input id="opt-sfx" type="checkbox" checked />
              <span>Sons da interface (entrar/sair/mutar)</span>
            </label>
          </div>
        </section>

        <!-- GTCRN Neural Noise Suppression Card -->
        <section id="settings-sec-gtcrn" class="ns-card settings-sec-anchor hidden" hidden aria-hidden="true" aria-label="Supressão Neural de Ruído (GTCRN)">
          <div class="ns-card-head">
            <div class="ns-card-title">
              <span class="ns-card-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 2v20M8 6v12M16 6v12M4 10v4M20 10v4"/>
                </svg>
              </span>
              <span>Supressão Neural (GTCRN)</span>
            </div>
            <span id="ns-status-pill" class="ns-status-pill">
              <span id="ns-status-dot" class="ns-status-dot is-disabled"></span>
              <span id="ns-status-text">Pronto</span>
            </span>
          </div>

          <label class="toggle-row toggle-row--featured">
            <input id="opt-ns-enabled" type="checkbox" />
            <span>Ativar cancelamento de ruído neural (GTCRN)</span>
          </label>

          <div id="ns-controls-body" class="ns-controls">
            <div class="field">
              <span>Modo de processamento</span>
              <div id="ns-mode-group" class="seg-group" role="group" aria-label="Modo de supressão neural">
                <button type="button" class="seg-btn" data-ns-mode="adaptive">Inteligente</button>
                <button type="button" class="seg-btn active" data-ns-mode="fidelity">Máx. Fidelidade</button>
                <button type="button" class="seg-btn" data-ns-mode="balanced">Equilibrado</button>
              </div>
            </div>

            <div class="field">
              <div class="field-slider-head">
                <span>Intensidade da supressão</span>
                <strong id="settings-ns-intensity-val" class="field-slider-val">85%</strong>
              </div>
              <input id="settings-ns-intensity" type="range" min="0" max="100" value="85" aria-label="Intensidade da supressão neural" />
            </div>

            <label class="toggle-row">
              <input id="opt-voice-isolation" type="checkbox" checked />
              <span>Isolar vozes de fundo (foco no locutor principal)</span>
            </label>

            <div class="ns-test-row">
              <button type="button" id="btn-mic-test" class="btn btn--secondary btn--sm">Testar Microfone</button>
              <div id="ab-compare-group" class="seg-group seg-group--compact" role="group" aria-label="Comparação A/B">
                <button type="button" class="seg-btn active" data-ab-mode="processed">Processado (GTCRN)</button>
                <button type="button" class="seg-btn" data-ab-mode="original">Original</button>
              </div>
            </div>

            <div id="ns-telemetry" class="ns-telemetry">Aguardando entrada na sala de voz para telemetria ao vivo</div>
          </div>
        </section>

        <!-- Performance & Windows Desktop Behavior -->
        <section id="settings-sec-system" class="settings-card settings-sec-anchor hidden" hidden aria-hidden="true" aria-label="Desempenho e Sistema">
          <div class="settings-card-head">
            <span class="settings-card-title">Desempenho & Sistema</span>
            <span id="settings-platform-badge" class="security-pill">P2P</span>
          </div>

          <div class="toggle-group">
            <label class="toggle-row">
              <input id="opt-perf-mode" type="checkbox" />
              <span>Modo de Desempenho (reduz efeitos Liquid Glass e blur para PCs modestos)</span>
            </label>
            <label id="desktop-tray-row" class="toggle-row hidden">
              <input id="opt-minimize-tray" type="checkbox" checked />
              <span>Minimizar para a bandeja do sistema ao fechar a janela</span>
            </label>
            <label id="desktop-autostart-row" class="toggle-row hidden">
              <input id="opt-autostart" type="checkbox" />
              <span>Iniciar o RiDisc automaticamente com o Windows</span>
            </label>
          </div>

          <div id="web-pwa-install-row" class="settings-pwa-row hidden">
            <span class="settings-pwa-hint">Instale o RiDisc como aplicativo neste dispositivo</span>
            <button type="button" id="btn-pwa-install" class="btn btn--secondary btn--sm">Instalar App (PWA)</button>
          </div>
        </section>

        <div class="settings-section-footer hidden" hidden aria-hidden="true">
          <div class="settings-section-head">
            <span class="settings-section-label">Rede P2P</span>
            <span id="settings-net-status" class="settings-net-status">
              <span id="settings-net-dot" class="settings-net-dot"></span>
              <span id="settings-net-text">Conectando...</span>
            </span>
          </div>
          <div class="settings-utility-row">
            <button type="button" id="btn-settings-diag" class="btn btn--secondary btn--sm">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>
              </svg>
              <span>Diagnóstico P2P Completo</span>
            </button>
          </div>
        </div>

        <!-- Minimalist Credits Section -->
        <section id="settings-credits" class="settings-card credits-card" aria-label="Créditos">
          <div class="credits-row">
            <div class="credits-identity">
              <div class="credits-meta">
                <span class="credits-label">Créditos · Criado por</span>
                <strong class="credits-name">Richard</strong>
              </div>
            </div>
            <div class="credits-ig-cluster">
              <a
                href="https://www.instagram.com/richard.ittou/"
                target="_blank"
                rel="noopener noreferrer"
                class="credits-portrait-link"
                title="Richard (@richard.ittou)"
                aria-label="Foto de Richard — abrir Instagram @richard.ittou"
              >
                <img
                  src="/richard-avatar.jpg"
                  alt="Richard"
                  width="36"
                  height="36"
                  class="credits-portrait-img"
                  decoding="async"
                />
              </a>
              <a
                href="https://www.instagram.com/richard.ittou/"
                target="_blank"
                rel="noopener noreferrer"
                class="credits-ig-link"
                title="Instagram de Richard (@richard.ittou)"
                aria-label="Abrir Instagram de Richard (@richard.ittou)"
              >
                <svg class="credits-ig-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <rect x="2" y="2" width="20" height="20" rx="5" ry="5"/>
                  <path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z"/>
                  <line x1="17.5" y1="6.5" x2="17.51" y2="6.5"/>
                </svg>
                <span>@richard.ittou</span>
                <svg class="credits-ig-arrow" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <line x1="7" y1="17" x2="17" y2="7"/>
                  <polyline points="7 7 17 7 17 17"/>
                </svg>
              </a>
            </div>
          </div>
        </section>
        </div>
      </div>

      <div class="modal-actions settings-modal-footer">
        <button type="button" class="btn btn--ghost" data-close-modal="modal-settings">Fechar</button>
        <button type="button" id="btn-save-settings" class="btn btn--primary">Salvar alterações</button>
      </div>
    </div>
  </div>

  <!-- MODAL: Complete P2P Diagnostics -->
  <div id="modal-diag" class="modal-backdrop hidden">
    <div class="modal modal--lg" role="dialog" aria-modal="true" aria-labelledby="modal-diag-title">
      <div class="modal-head">
        <div>
          <h2 id="modal-diag-title">Diagnóstico P2P Completo</h2>
          <p class="modal-sub">Telemetria em tempo real · libp2p + WebRTC + GTCRN + Recursos do App</p>
        </div>
        <button type="button" class="modal-close" data-close-modal="modal-diag" aria-label="Fechar">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </div>
      <div class="modal-body">
        <div class="diag-top-actions">
          <div class="identity-copy-strip identity-copy-strip--grow">
            <div class="identity-copy-info">
              <span>Peer ID local</span>
              <code id="diag-local-peerid">—</code>
            </div>
            <button type="button" id="btn-copy-diag-peerid" class="btn btn--secondary btn--xs">Copiar</button>
          </div>
          <button type="button" id="btn-diag-reconnect" class="btn btn--primary btn--sm">Reconectar agora</button>
        </div>

        <div id="diag-summary" class="diag-summary"></div>

        <div id="diag-browser-caps-block" class="field hidden">
          <span>Compatibilidade do Navegador (Web)</span>
          <div id="diag-browser-caps" class="diag-cap-grid"></div>
        </div>

        <div class="field">
          <span>Participantes conectados (libp2p & WebRTC)</span>
          <div id="diag-peers" class="diag-peers"></div>
        </div>

        <details class="advanced-box">
          <summary>Endereços P2P (Multiaddrs) & Erros Recentes</summary>
          <div id="diag-addrs-errors" class="diag-extra-box"></div>
        </details>

        <details class="advanced-box">
          <summary>Avançado: Servidor TURN opcional (para redes corporativas/NAT restrito)</summary>
          <form id="turn-form" class="advanced-fields" autocomplete="off">
            <input id="turn-url" type="text" placeholder="turn:seu-servidor.com:3478" autocomplete="off" />
            <div class="two-col">
              <input id="turn-user" type="text" placeholder="Usuário TURN" autocomplete="username" />
              <input id="turn-pass" type="password" placeholder="Credencial TURN" autocomplete="new-password" />
            </div>
            <button type="submit" id="btn-save-turn" class="btn btn--secondary btn--sm">Aplicar TURN</button>
          </form>
        </details>

        <section class="diag-portability-card" aria-label="Portabilidade de identidade entre Windows e Web">
          <div class="diag-portability-head">
            <div class="diag-portability-info">
              <span class="diag-portability-title">Backup de Identidade (Windows ↔ Web)</span>
              <span class="diag-portability-sub">Porte seu Peer ID e chave protegidos por senha (AES-256-GCM)</span>
            </div>
            <div class="diag-portability-actions">
              <button type="button" id="btn-diag-export-id" class="btn btn--secondary btn--xs">Exportar Backup</button>
              <button type="button" id="btn-diag-import-id" class="btn btn--secondary btn--xs">Importar Backup</button>
              <input id="diag-import-id-file" type="file" accept=".json,application/json" class="hidden" />
            </div>
          </div>
          <form id="diag-id-pass-form" class="diag-id-pass-row hidden" autocomplete="off">
            <input id="diag-id-password" type="password" minlength="4" maxlength="128" placeholder="Senha do backup..." autocomplete="new-password" />
            <button type="submit" id="btn-diag-id-confirm" class="btn btn--primary btn--xs">Confirmar</button>
            <button type="button" id="btn-diag-id-cancel" class="btn btn--ghost btn--xs">Cancelar</button>
          </form>
        </section>

        <div class="diag-web-note">
          <strong>Permissões e Rede Direta (Web/P2P):</strong> Microfone, câmera e captura de tela só são acessados quando você ativa cada controle. Conexões WebRTC diretas trocam endereços de rede (IP) entre participantes da sala; configure um servidor TURN próprio acima para rotear o tráfego por retransmissão.
        </div>
      </div>
    </div>
  </div>

  <!-- MODAL: Image & Video Lightbox -->
  <div id="modal-lightbox" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-label="Visualização ampliada de mídia">
    <div id="lightbox-shell" class="lightbox-shell">
      <div class="lightbox-toolbar">
        <span id="lightbox-caption" class="lightbox-caption"></span>
        <div class="lightbox-toolbar-actions">
          <button type="button" id="lightbox-download" class="icon-btn lightbox-action-btn hidden" title="Baixar mídia" aria-label="Baixar mídia">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
              <polyline points="7 10 12 15 17 10"/>
              <line x1="12" y1="15" x2="12" y2="3"/>
            </svg>
          </button>
          <button type="button" id="lightbox-close" class="icon-btn lightbox-action-btn" title="Fechar (Esc)" aria-label="Fechar visualização">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </div>
      </div>
      <div id="lightbox-stage" class="lightbox-stage">
        <div id="lightbox-loading" class="lightbox-loading hidden" role="status" aria-live="polite">
          <span class="lightbox-spinner" aria-hidden="true"></span>
          <span id="lightbox-loading-text">Carregando vídeo...</span>
        </div>
        <img id="lightbox-img" class="lightbox-img hidden" alt="Imagem ampliada" decoding="async" />
        <video id="lightbox-video" class="lightbox-video hidden" controls playsinline preload="auto"></video>
        <div id="lightbox-native-player" class="lightbox-native-player hidden">
          <canvas id="lightbox-native-canvas" class="lightbox-native-canvas"></canvas>
          <audio id="lightbox-native-audio" preload="auto"></audio>
          <div class="lightbox-native-controls">
            <button type="button" id="lightbox-native-play" class="icon-btn lightbox-native-btn" title="Reproduzir / Pausar" aria-label="Reproduzir ou pausar">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>
            </button>
            <span id="lightbox-native-time" class="lightbox-native-time">0:00 / 0:00</span>
            <input id="lightbox-native-seek" type="range" class="lightbox-native-seek" min="0" max="100" step="0.05" value="0" aria-label="Linha do tempo do vídeo" />
            <button type="button" id="lightbox-native-mute" class="icon-btn lightbox-native-btn" title="Áudio" aria-label="Silenciar ou ativar áudio">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
                <path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>
              </svg>
            </button>
          </div>
        </div>
        <div id="lightbox-fallback" class="lightbox-fallback hidden">
          <p id="lightbox-fallback-text">Este formato de vídeo não pode ser reproduzido diretamente aqui.</p>
          <div class="lightbox-fallback-actions">
            <button type="button" id="lightbox-fallback-open" class="btn btn--secondary btn--sm hidden">
              <span>Abrir no player do sistema</span>
            </button>
            <button type="button" id="lightbox-fallback-dl" class="btn btn--primary btn--sm">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                <polyline points="7 10 12 15 17 10"/>
                <line x1="12" y1="15" x2="12" y2="3"/>
              </svg>
              <span>Baixar arquivo</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>

  <!-- Real-Time Room Entry Approval Banner & Queue Panel (Room Owner Only) -->
  <div id="room-knock-banner" class="room-knock-banner hidden" role="alert" aria-live="assertive">
    <div class="room-knock-banner-head">
      <div id="room-knock-banner-avatar" class="avatar avatar--sm"></div>
      <div class="room-knock-banner-meta">
        <span class="room-knock-banner-kicker">Solicitação de entrada</span>
        <span id="room-knock-banner-name" class="room-knock-banner-name">Visitante</span>
        <span id="room-knock-banner-sub" class="room-knock-banner-sub">Deseja entrar na sua sala</span>
      </div>
      <button type="button" id="btn-knock-banner-dismiss" class="icon-btn icon-btn--xs" title="Ocultar aviso (permanece na fila)" aria-label="Ocultar aviso">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
        </svg>
      </button>
    </div>
    <div class="room-knock-banner-actions">
      <button type="button" id="btn-knock-banner-reject" class="btn btn--ghost btn--sm">Recusar</button>
      <button type="button" id="btn-knock-banner-accept" class="btn btn--success btn--sm">Aceitar</button>
    </div>
  </div>

  <!-- Real-Time Watch Party Authorization Banner (Room Owner Only) -->
  <div id="wp-approval-banner" class="room-knock-banner wp-approval-banner hidden" role="alert" aria-live="assertive">
    <div class="room-knock-banner-head">
      <div class="wp-approval-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
          <rect x="2" y="4" width="20" height="16" rx="2.5"/>
          <polygon points="10 9 15 12 10 15 10 9"/>
        </svg>
      </div>
      <div class="room-knock-banner-meta">
        <span id="wp-approval-kicker" class="room-knock-banner-kicker">Pedido para Assistir</span>
        <span id="wp-approval-name" class="room-knock-banner-name">Participante</span>
        <span id="wp-approval-sub" class="room-knock-banner-sub">Deseja colocar um vídeo</span>
      </div>
      <button type="button" id="btn-wp-approval-reject-x" class="icon-btn icon-btn--xs" title="Recusar pedido" aria-label="Recusar pedido">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
        </svg>
      </button>
    </div>
    <div class="room-knock-banner-actions">
      <button type="button" id="btn-wp-approval-reject" class="btn btn--ghost btn--sm">Recusar</button>
      <button type="button" id="btn-wp-approval-accept" class="btn btn--primary btn--sm">Autorizar</button>
    </div>
  </div>

  <div id="room-approvals-panel" class="room-approvals-panel hidden" role="dialog" aria-label="Solicitações de entrada na sala">
    <div class="room-approvals-head">
      <div class="room-approvals-head-title">
        <strong>Aprovação de Entrada</strong>
        <span id="room-approvals-count-label">Nenhuma solicitação pendente</span>
      </div>
      <button type="button" id="btn-approvals-close" class="icon-btn icon-btn--xs" title="Fechar (Esc)" aria-label="Fechar painel de aprovações">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
        </svg>
      </button>
    </div>
    <div id="room-approvals-list" class="room-approvals-list"></div>
  </div>

  <div id="pwa-update-banner" class="pwa-update-banner hidden" role="status" aria-live="polite">
    <span>Nova versão do RiDisc disponível</span>
    <button type="button" id="btn-pwa-apply-update" class="btn btn--primary btn--sm">Atualizar agora</button>
  </div>
  `;
}
