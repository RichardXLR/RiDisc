// Pure XSS-safe chat, audio-card, file-card, typing-bar & member renderers
// plus incremental DOM patcher + bounded HTML cache for O(1) chat appends.

import {
  classifyChatMediaKind,
  escapeHtml,
  formatAudioDuration,
  formatEta,
  formatFileSize,
  formatFullTimestamp,
  formatMessageText,
  formatTime,
  formatTransferSpeed,
  getDmChannelId,
  getFileExtBadge,
  getInitials,
  isValidAvatarUrl,
  needsNativeDesktopTranscode,
  type FileTransferState,
  type RTCPeerProfile,
  type TransferFileMeta,
} from '@ridisc/core';
import type { ChannelRecord, ChatAudioPayload, ChatMessage } from '@ridisc/protocol';
import {
  normalizeWaveformPeaks,
  sanitizeSafeColor,
  sanitizeSafeName,
} from './storage-device.js';

export const HOVER_REACTIONS: readonly string[] = ['👍', '🔥', '😂', '❤️'];

const MAX_ROW_HTML_CACHE = 500;

export interface AudioCardPlaybackSnapshot {
  isThis: boolean;
  isPlaying: boolean;
  duration: number;
  currentTime: number;
  speed: number;
}

export interface ChatAuthorSnapshot {
  name: string;
  color: string;
  avatar: string | null;
}

export interface ChatRowRenderInput {
  msg: ChatMessage;
  grouped: boolean;
  localPeerId: string;
  author: ChatAuthorSnapshot;
  safeImage: string | null;
  isValidAudio: boolean;
  audioPlayback: AudioCardPlaybackSnapshot;
  fileTransferState: FileTransferState | null;
  hasLocalFile: boolean;
  filePreviewUrl?: string | null;
  treatVideosAsDownloadFiles?: boolean;
}

export const FILE_DOWNLOAD_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';

export const FILE_CANCEL_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';

const MEDIA_PLAY_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true"><polygon points="7 4.5 20 12 7 19.5 7 4.5"/></svg>';

const MEDIA_IMAGE_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>';

export interface MemberViewInput extends RTCPeerProfile {
  isSelf: boolean;
  connectionType?: string;
}

export function renderAvatarInner(name: string, avatar?: string | null): string {
  if (isValidAvatarUrl(avatar)) {
    return `<img class="avatar-img" src="${escapeHtml(avatar)}" alt="${escapeHtml(name)}" loading="lazy" decoding="async" />`;
  }
  return escapeHtml(getInitials(name));
}

export function renderAudioCardHtml(
  msgId: string,
  audioObj: ChatAudioPayload,
  playback: AudioCardPlaybackSnapshot
): string {
  const safeMsgId = escapeHtml(msgId);
  const dur =
    (playback.isThis && playback.duration > 0 ? playback.duration : 0) ||
    Number(audioObj.duration) ||
    1;
  const cur = playback.isThis ? Math.max(0, playback.currentTime) : 0;
  const isPlaying = playback.isThis && playback.isPlaying;
  const peaks = normalizeWaveformPeaks(audioObj.peaks, 24);
  const litCount = dur > 0 ? Math.round((cur / dur) * peaks.length) : 0;
  const barsHtml = peaks
    .map((p, idx) => {
      const h = Math.max(4, Math.round((p / 100) * 22));
      return `<span class="msg-audio-bar ${idx < litCount ? 'is-played' : ''}" style="height:${h}px"></span>`;
    })
    .join('');

  return `
      <div class="msg-audio-card" data-audio-card="${safeMsgId}" data-duration="${dur}">
        <button type="button" class="msg-audio-play ${isPlaying ? 'is-playing' : ''}" data-audio-toggle="${safeMsgId}" aria-label="${isPlaying ? 'Pausar áudio' : 'Reproduzir áudio'}">
          ${
            isPlaying
              ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>'
              : '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>'
          }
        </button>
        <div class="msg-audio-track">
          <div class="msg-audio-bars" data-audio-seek="${safeMsgId}">${barsHtml}</div>
          <div class="msg-audio-meta">
            <span data-audio-time>${isPlaying || cur > 0 ? `${formatAudioDuration(cur)} / ${formatAudioDuration(dur)}` : formatAudioDuration(dur)}</span>
            <button type="button" class="msg-audio-speed" data-audio-speed="${safeMsgId}" title="Velocidade" aria-label="Velocidade de reprodução ${playback.speed}x">${playback.speed}x</button>
          </div>
        </div>
      </div>
    `;
}

export function formatFileStatusLine(
  fileMeta: TransferFileMeta,
  st: FileTransferState | null,
  hasLocalFile: boolean
): string {
  const baseSize = formatFileSize(fileMeta.size);
  if (!st) {
    return hasLocalFile
      ? `${baseSize} · Pronto para enviar P2P`
      : `${baseSize} · Download P2P direto`;
  }
  if (st.status === 'connecting') return `${baseSize} · Conectando P2P...`;
  if (st.status === 'downloading' || st.status === 'uploading') {
    const verb = st.status === 'uploading' ? 'Enviando' : 'Baixando';
    const pct = Math.round(st.progress || 0);
    const spd = st.speed > 0 ? ` · ${formatTransferSpeed(st.speed)}` : '';
    const eta = st.eta > 0 ? ` · ${formatEta(st.eta)}` : '';
    return `${verb} ${pct}%${spd}${eta}`;
  }
  if (st.status === 'done') {
    return st.speed > 0
      ? `${baseSize} · ${formatTransferSpeed(st.speed)}`
      : `${baseSize} · Concluído`;
  }
  if (st.status === 'cancelled') return `${baseSize} · Cancelado`;
  if (st.status === 'error') return `${baseSize} · ${st.error || 'Erro na transferência'}`;
  return baseSize;
}

export function renderFileActionButtonHtml(
  fileId: string,
  fileName: string,
  isActive: boolean
): string {
  const safeFileId = escapeHtml(fileId);
  const safeName = escapeHtml(fileName);
  if (isActive) {
    return `<button type="button" class="btn btn--ghost btn--sm msg-file-icon-btn" data-cancel-file="${safeFileId}" title="Cancelar transferência" aria-label="Cancelar transferência de ${safeName}">${FILE_CANCEL_ICON_SVG}</button>`;
  }
  return `<button type="button" class="btn btn--primary btn--sm msg-file-icon-btn" data-download-file="${safeFileId}" title="Baixar ${safeName}" aria-label="Baixar ${safeName}">${FILE_DOWNLOAD_ICON_SVG}</button>`;
}

export function renderFileCardHtml(
  fileMeta: TransferFileMeta,
  st: FileTransferState | null,
  hasLocalFile: boolean,
  previewUrl?: string | null,
  opts?: { treatVideosAsDownloadFiles?: boolean }
): string {
  if (!fileMeta || !fileMeta.id) return '';
  const safeFileId = escapeHtml(fileMeta.id);
  const safeName = escapeHtml(fileMeta.name);
  const rawMediaKind = classifyChatMediaKind(fileMeta.name, fileMeta.mime);
  const mediaKind =
    opts?.treatVideosAsDownloadFiles && rawMediaKind === 'video' ? 'file' : rawMediaKind;
  const isActive =
    st !== null &&
    (st.status === 'downloading' || st.status === 'uploading' || st.status === 'connecting');
  const subCls = st?.status === 'done' ? 'is-ok' : st?.status === 'error' ? 'is-err' : '';
  const pct = st ? Math.min(100, Math.max(0, st.progress || 0)) : 0;
  const subText = formatFileStatusLine(fileMeta, st, hasLocalFile);

  // Inline Image attachment (all raster formats, including GIF & > 5 MB P2P photos)
  if (mediaKind === 'image') {
    if (previewUrl) {
      return `
        <div class="msg-media-wrap" data-file-card="${safeFileId}" data-media-kind="image">
          <img class="msg-img" src="${escapeHtml(previewUrl)}" alt="${safeName}" data-lightbox="1" data-lightbox-file-id="${safeFileId}" data-lightbox-name="${safeName}" loading="lazy" decoding="async" />
        </div>
      `;
    }
    const statusLabel = isActive
      ? `Carregando imagem ${Math.round(pct)}%`
      : st?.status === 'error'
        ? st.error || 'Toque para tentar abrir'
        : `${formatFileSize(fileMeta.size)} · Toque para abrir imagem`;
    return `
      <div class="msg-media-placeholder msg-media-placeholder--image" data-file-card="${safeFileId}" data-media-kind="image">
        <button type="button" class="msg-media-load-btn" data-preview-file="${safeFileId}" aria-label="Abrir imagem ${safeName}">
          <span class="msg-media-load-icon">${MEDIA_IMAGE_ICON_SVG}</span>
          <span class="msg-media-load-meta">
            <span class="msg-media-load-name" title="${safeName}">${safeName}</span>
            <span class="msg-file-sub ${subCls}" data-file-sub>${escapeHtml(statusLabel)}</span>
          </span>
        </button>
        <div class="msg-file-progress ${isActive ? '' : 'hidden'}" data-file-prog-wrap>
          <div class="msg-file-progress-fill" data-file-prog-fill style="width:${pct.toFixed(1)}%"></div>
        </div>
      </div>
    `;
  }

  // Inline Video attachment (MP4, WebM, MOV, MKV, AVI, WMV, FLV, TS, MPEG, 3GP, OGV, etc.) — click opens Lightbox player
  if (mediaKind === 'video') {
    if (previewUrl) {
      const isNativeThumbImg =
        previewUrl.includes('/thumb/') ||
        previewUrl.includes('#ridisc-thumb') ||
        previewUrl.startsWith('data:image/');
      const isTranscoded = previewUrl.includes('/transcode/');
      const skipInlineVideoProbe =
        !isNativeThumbImg && !isTranscoded && needsNativeDesktopTranscode(fileMeta.name, fileMeta.mime);
      const previewSrcWithThumb =
        previewUrl.includes('#') ? previewUrl : `${previewUrl}#t=0.05`;
      return `
        <div class="msg-video-card${skipInlineVideoProbe ? ' is-poster-fallback' : ''}" data-file-card="${safeFileId}" data-media-kind="video">
          <button type="button" class="msg-video-trigger" data-lightbox-video="${safeFileId}" aria-label="Assistir vídeo ${safeName}">
            ${
              isNativeThumbImg
                ? `<img class="msg-video-preview" src="${escapeHtml(previewUrl)}" alt="${safeName}" loading="lazy" decoding="async" />`
                : skipInlineVideoProbe
                  ? '<div class="msg-video-preview msg-video-preview--poster" aria-hidden="true"></div>'
                  : `<video class="msg-video-preview" src="${escapeHtml(previewSrcWithThumb)}" data-preview-file-id="${safeFileId}" muted playsinline preload="metadata" tabindex="-1"></video>`
            }
            <span class="msg-video-play-badge" aria-hidden="true">${MEDIA_PLAY_ICON_SVG}</span>
            <span class="msg-video-overlay-meta">
              <span class="msg-video-ext">${escapeHtml(getFileExtBadge(fileMeta.name))}</span>
              <span class="msg-video-name">${safeName}</span>
              <span class="msg-video-size">${escapeHtml(formatFileSize(fileMeta.size))}</span>
            </span>
          </button>
        </div>
      `;
    }
    const statusLabel = isActive
      ? `Carregando vídeo ${Math.round(pct)}%`
      : st?.status === 'error'
        ? st.error || 'Toque para tentar abrir'
        : `${formatFileSize(fileMeta.size)} · Toque para assistir`;
    return `
      <div class="msg-media-placeholder msg-media-placeholder--video" data-file-card="${safeFileId}" data-media-kind="video">
        <button type="button" class="msg-media-load-btn" data-preview-file="${safeFileId}" aria-label="Carregar e assistir vídeo ${safeName}">
          <span class="msg-media-load-icon msg-media-load-icon--play">${MEDIA_PLAY_ICON_SVG}</span>
          <span class="msg-media-load-meta">
            <span class="msg-media-load-name" title="${safeName}">${safeName}</span>
            <span class="msg-file-sub ${subCls}" data-file-sub>${escapeHtml(statusLabel)}</span>
          </span>
        </button>
        <div class="msg-file-progress ${isActive ? '' : 'hidden'}" data-file-prog-wrap>
          <div class="msg-file-progress-fill" data-file-prog-fill style="width:${pct.toFixed(1)}%"></div>
        </div>
      </div>
    `;
  }

  // Regular non-photo / non-video file: clean file card with Download Symbol ONLY
  return `
      <div class="msg-file-card" data-file-card="${safeFileId}" data-media-kind="file">
        <div class="msg-file-top">
          <span class="file-ext-badge">${escapeHtml(getFileExtBadge(fileMeta.name))}</span>
          <div class="msg-file-meta">
            <div class="msg-file-name" title="${safeName}">${safeName}</div>
            <div class="msg-file-sub ${subCls}" data-file-sub>${escapeHtml(subText)}</div>
          </div>
          <div class="msg-file-actions" data-file-actions data-btn-mode="${isActive ? 'cancel' : 'download'}">
            ${renderFileActionButtonHtml(fileMeta.id, fileMeta.name, isActive)}
          </div>
        </div>
        <div class="msg-file-progress ${isActive || st?.status === 'done' ? '' : 'hidden'}" data-file-prog-wrap>
          <div class="msg-file-progress-fill" data-file-prog-fill style="width:${pct.toFixed(1)}%"></div>
        </div>
      </div>
    `;
}

interface CachedMsgCoreSig {
  updatedAt: number;
  text: string;
  replyToRef: ChatMessage['replyTo'];
  reactionsRef: ChatMessage['reactions'];
  localPeerId: string;
  coreSig: string;
}

const msgCoreSigCache = new WeakMap<ChatMessage, CachedMsgCoreSig>();

function getCachedMsgCoreSig(msg: ChatMessage, localPeerId: string): string {
  const updatedAt = msg.updatedAt ?? 0;
  const hit = msgCoreSigCache.get(msg);
  if (
    hit &&
    hit.updatedAt === updatedAt &&
    hit.text === msg.text &&
    hit.replyToRef === msg.replyTo &&
    hit.reactionsRef === msg.reactions &&
    hit.localPeerId === localPeerId
  ) {
    return hit.coreSig;
  }
  let reactSig = '';
  if (msg.reactions) {
    const keys = Object.keys(msg.reactions);
    if (keys.length > 0) {
      for (let i = 0; i < keys.length; i += 1) {
        const e = keys[i]!;
        const users = msg.reactions[e]!;
        if (i > 0) reactSig += ',';
        reactSig += `${e}:${users.length}:${users.includes(localPeerId) ? 1 : 0}`;
      }
    }
  }
  const replySig = msg.replyTo ? `${msg.replyTo.id}:${msg.replyTo.name}:${msg.replyTo.text}` : '';
  const coreSig = `${msg.id}|${msg.ts}|${updatedAt}|${msg.peerId === localPeerId ? 1 : 0}|${msg.text}|${replySig}|${reactSig}`;
  msgCoreSigCache.set(msg, {
    updatedAt,
    text: msg.text,
    replyToRef: msg.replyTo,
    reactionsRef: msg.reactions,
    localPeerId,
    coreSig,
  });
  return coreSig;
}

export function computeChatMessageRowSignature(input: ChatRowRenderInput): string {
  const {
    msg,
    grouped,
    localPeerId,
    author,
    safeImage,
    isValidAudio,
    audioPlayback,
    fileTransferState,
    hasLocalFile,
    filePreviewUrl,
  } = input;
  const coreSig = getCachedMsgCoreSig(msg, localPeerId);
  const audioSig =
    msg.audio && isValidAudio
      ? `${audioPlayback.isThis ? 1 : 0}:${audioPlayback.isPlaying ? 1 : 0}:${Math.round(audioPlayback.currentTime * 2)}:${audioPlayback.duration}:${audioPlayback.speed}`
      : '';
  const fileSig = msg.file
    ? `${msg.file.id}:${hasLocalFile ? 1 : 0}:${input.treatVideosAsDownloadFiles ? 1 : 0}:${filePreviewUrl ?? ''}:${fileTransferState ? `${fileTransferState.status}:${Math.round(fileTransferState.progress || 0)}:${fileTransferState.error ?? ''}` : 'idle'}`
    : '';
  const authorColor = sanitizeSafeColor(author.color);
  const avatarSig = author.avatar
    ? `${author.avatar.length}:${author.avatar.slice(0, 24)}:${author.avatar.slice(-16)}`
    : '';
  const imgSig = safeImage
    ? `${safeImage.length}:${safeImage.slice(0, 24)}:${safeImage.slice(-16)}`
    : '';
  return `${grouped ? 'G' : 'S'}|${coreSig}|${author.name}|${authorColor}|${avatarSig}|${imgSig}|${audioSig}|${fileSig}`;
}

export function renderChatMessageRowHtml(input: ChatRowRenderInput): string {
  const {
    msg: m,
    grouped,
    localPeerId,
    author,
    safeImage,
    isValidAudio,
    audioPlayback,
    fileTransferState,
    hasLocalFile,
    filePreviewUrl,
  } = input;

  const safeMsgId = escapeHtml(m.id);
  const safeName = sanitizeSafeName(author.name || m.name, 'Participante');
  const authorColor = sanitizeSafeColor(author.color || m.color);
  const reactionsEntries = m.reactions ? Object.entries(m.reactions) : [];
  const reactionsHtml =
    reactionsEntries.length > 0
      ? `<div class="msg-reactions">
          ${reactionsEntries
            .map(([emoji, users]) => {
              const mine = users.includes(localPeerId);
              const safeEmoji = escapeHtml(emoji);
              return `<button type="button" class="reaction-chip ${mine ? 'mine' : ''}" data-react-msg="${safeMsgId}" data-react-emoji="${safeEmoji}" aria-label="Reagir com ${safeEmoji} (${users.length})" aria-pressed="${mine ? 'true' : 'false'}">
                <span aria-hidden="true">${safeEmoji}</span><span>${users.length}</span>
              </button>`;
            })
            .join('')}
        </div>`
      : '';

  const formatReplyExcerpt = (raw: string): string => {
    const normalized = String(raw || '').replace(/\s+/g, ' ').trim();
    if (normalized.length <= 140) return normalized;
    let cut = 139;
    const code = normalized.charCodeAt(cut);
    if (code >= 0xdc00 && code <= 0xdfff) cut -= 1;
    return `${normalized.slice(0, cut).trimEnd()}…`;
  };

  const replyAuthorName = m.replyTo ? sanitizeSafeName(m.replyTo.name, 'Participante') : '';
  const replyExcerptText = m.replyTo ? formatReplyExcerpt(m.replyTo.text) : '';
  const replyHtml = m.replyTo
    ? `<div class="msg-reply-ref">
        <span class="msg-reply-arrow" aria-hidden="true">↩</span>
        <strong class="msg-reply-author">${escapeHtml(replyAuthorName)}</strong>
        <span class="msg-reply-text" title="${escapeHtml(replyExcerptText)}">${escapeHtml(replyExcerptText)}</span>
      </div>`
    : '';

  const imgHtml = safeImage
    ? `<img class="msg-img" src="${escapeHtml(safeImage)}" alt="Imagem enviada por ${escapeHtml(safeName)}" data-lightbox="1" data-lightbox-name="Imagem" loading="lazy" decoding="async" />`
    : '';
  const audioHtml = m.audio && isValidAudio ? renderAudioCardHtml(m.id, m.audio, audioPlayback) : '';
  const fileHtml = m.file
    ? renderFileCardHtml(m.file, fileTransferState, hasLocalFile, filePreviewUrl, {
        treatVideosAsDownloadFiles: Boolean(input.treatVideosAsDownloadFiles),
      })
    : '';
  const isOwnMsg = m.peerId === localPeerId;
  const deleteBtnHtml = isOwnMsg
    ? `<button type="button" class="msg-act-btn msg-act-btn--danger" data-delete-msg="${safeMsgId}" title="Apagar mensagem" aria-label="Apagar mensagem"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>`
    : '';

  const hoverActions = `
    <div class="msg-actions" role="toolbar" aria-label="Ações da mensagem">
      ${HOVER_REACTIONS.map(
        (e) =>
          `<button type="button" class="msg-act-btn" data-react-msg="${safeMsgId}" data-react-emoji="${e}" title="Reagir com ${e}" aria-label="Reagir com ${e}">${e}</button>`
      ).join('')}
      <button type="button" class="msg-act-btn" data-reply-msg="${safeMsgId}" title="Responder" aria-label="Responder mensagem"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg></button>
      ${deleteBtnHtml}
    </div>
  `;

  if (grouped) {
    return `<div class="msg-row" data-msg-id="${safeMsgId}">
      <span class="msg-hover-time">${formatTime(m.ts)}</span>
      ${hoverActions}
      ${m.text ? `<div class="msg-body">${formatMessageText(m.text)}</div>` : ''}
      ${imgHtml}
      ${audioHtml}
      ${fileHtml}
      ${reactionsHtml}
    </div>`;
  }

  return `<div class="msg-row msg-group-start" data-msg-id="${safeMsgId}">
    <div class="avatar avatar--md msg-avatar" style="background:${authorColor}">
      ${renderAvatarInner(safeName, author.avatar)}
    </div>
    ${hoverActions}
    ${replyHtml}
    <div class="msg-head">
      <span class="msg-author" style="color:${authorColor}">${escapeHtml(safeName)}</span>
      <span class="msg-time">${formatFullTimestamp(m.ts)}</span>
    </div>
    ${m.text ? `<div class="msg-body">${formatMessageText(m.text)}</div>` : ''}
    ${imgHtml}
    ${audioHtml}
    ${fileHtml}
    ${reactionsHtml}
  </div>`;
}

export interface ChatHeaderRenderOptions {
  showLoadOlderBtn: boolean;
  loadingOlderMessages: boolean;
  isDm: boolean;
  dmPartner?: ChatAuthorSnapshot | null;
  channelName: string;
}

export function renderChatHeaderBannerHtml(opts: ChatHeaderRenderOptions): string {
  if (opts.showLoadOlderBtn) {
    return `<div class="chat-load-older-wrap" data-chat-header="1">
      <button type="button" class="btn-load-older" data-load-older="1" ${opts.loadingOlderMessages ? 'disabled' : ''}>
        ${opts.loadingOlderMessages ? 'Carregando mensagens...' : 'Carregar mensagens anteriores'}
      </button>
    </div>`;
  }
  if (opts.isDm && opts.dmPartner) {
    const safeColor = sanitizeSafeColor(opts.dmPartner.color);
    const safeName = sanitizeSafeName(opts.dmPartner.name, 'Participante');
    return `<div class="channel-welcome" data-chat-header="1">
      <div class="avatar avatar--md" style="background:${safeColor};margin-bottom:8px">
        ${renderAvatarInner(safeName, opts.dmPartner.avatar)}
      </div>
      <h2 class="channel-welcome-title">${escapeHtml(safeName)}</h2>
      <p>Conversa privada direta e segura.</p>
    </div>`;
  }
  const safeChannelName = String(opts.channelName || 'geral').trim() || 'geral';
  return `<div class="channel-welcome" data-chat-header="1">
    <div class="channel-welcome-badge" aria-hidden="true">#</div>
    <h2 class="channel-welcome-title">#${escapeHtml(safeChannelName)}</h2>
    <p>Mensagens em tempo real neste canal.</p>
  </div>`;
}

let sharedTemplate: HTMLTemplateElement | null = null;

function getSharedTemplate(doc: Document): HTMLTemplateElement {
  if (!sharedTemplate || sharedTemplate.ownerDocument !== doc) {
    sharedTemplate = doc.createElement('template');
  }
  return sharedTemplate;
}

function htmlToElement(html: string, doc: Document = document): Element | null {
  const tpl = getSharedTemplate(doc);
  tpl.innerHTML = html.trim();
  const el = tpl.content.firstElementChild;
  tpl.content.replaceChildren();
  return el;
}

function htmlToFragment(html: string, doc: Document = document): DocumentFragment {
  const tpl = getSharedTemplate(doc);
  tpl.innerHTML = html;
  const frag = doc.createDocumentFragment();
  frag.appendChild(tpl.content);
  return frag;
}

export class ChatMessageListPatcher {
  private readonly rowHtmlCache = new Map<string, { sig: string; html: string }>();
  private lastChannelKey = '';
  private lastHeaderHtml = '';
  private renderedIds: string[] = [];
  private renderedSigs: string[] = [];

  private getOrRenderRowHtml(input: ChatRowRenderInput, sig: string): string {
    const id = input.msg.id;
    const hit = this.rowHtmlCache.get(id);
    if (hit && hit.sig === sig) {
      // Touch for LRU ordering
      this.rowHtmlCache.delete(id);
      this.rowHtmlCache.set(id, hit);
      return hit.html;
    }
    const html = renderChatMessageRowHtml(input);
    if (this.rowHtmlCache.has(id)) {
      this.rowHtmlCache.delete(id);
    }
    this.rowHtmlCache.set(id, { sig, html });
    if (this.rowHtmlCache.size > MAX_ROW_HTML_CACHE) {
      const oldest = this.rowHtmlCache.keys().next().value;
      if (oldest !== undefined) this.rowHtmlCache.delete(oldest);
    }
    return html;
  }

  reset(): void {
    this.rowHtmlCache.clear();
    this.lastChannelKey = '';
    this.lastHeaderHtml = '';
    this.renderedIds = [];
    this.renderedSigs = [];
    if (sharedTemplate) {
      sharedTemplate.innerHTML = '';
      sharedTemplate = null;
    }
  }

  getCacheSize(): number {
    return this.rowHtmlCache.size;
  }

  private patchHeaderIfChanged(container: HTMLElement, headerHtml: string, doc: Document): boolean {
    if (this.lastHeaderHtml === headerHtml) return false;
    const nextHeaderEl = htmlToElement(headerHtml, doc);
    const curHeaderEl = container.firstElementChild;
    this.lastHeaderHtml = headerHtml;
    if (nextHeaderEl && curHeaderEl) {
      curHeaderEl.replaceWith(nextHeaderEl);
      return true;
    }
    return false;
  }

  patch(
    container: HTMLElement,
    channelKey: string,
    headerHtml: string,
    rows: readonly ChatRowRenderInput[]
  ): boolean {
    const doc = container.ownerDocument || document;
    const nextIds: string[] = new Array(rows.length);
    const nextSigs: string[] = new Array(rows.length);

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      nextIds[i] = row.msg.id;
      nextSigs[i] = computeChatMessageRowSignature(row);
    }

    const sameChannel = this.lastChannelKey === channelKey;
    const prevLen = this.renderedIds.length;
    const nextLen = nextIds.length;

    // 1) Zero-op fast path: nothing changed at all
    if (sameChannel && this.lastHeaderHtml === headerHtml && prevLen === nextLen) {
      let allEqual = true;
      for (let i = 0; i < nextLen; i += 1) {
        if (this.renderedIds[i] !== nextIds[i] || this.renderedSigs[i] !== nextSigs[i]) {
          allEqual = false;
          break;
        }
      }
      if (allEqual) return false;
    }

    const domMatchesTracked = container.children.length === 1 + prevLen;
    if (sameChannel && domMatchesTracked && prevLen > 0 && nextLen > 0) {
      // 2a) Pure append / in-place update fast path: prefix IDs unchanged
      if (nextLen >= prevLen) {
        let prefixMatches = true;
        for (let i = 0; i < prevLen; i += 1) {
          if (this.renderedIds[i] !== nextIds[i]) {
            prefixMatches = false;
            break;
          }
        }

        if (prefixMatches) {
          let mutated = this.patchHeaderIfChanged(container, headerHtml, doc);

          for (let i = 0; i < prevLen; i += 1) {
            if (this.renderedSigs[i] !== nextSigs[i]) {
              const rowHtml = this.getOrRenderRowHtml(rows[i]!, nextSigs[i]!);
              const nextEl = htmlToElement(rowHtml, doc);
              const curEl = container.children[i + 1];
              if (nextEl && curEl) {
                curEl.replaceWith(nextEl);
                mutated = true;
              }
            }
          }

          if (nextLen > prevLen) {
            const appendParts: string[] = [];
            for (let i = prevLen; i < nextLen; i += 1) {
              appendParts.push(this.getOrRenderRowHtml(rows[i]!, nextSigs[i]!));
            }
            container.appendChild(htmlToFragment(appendParts.join(''), doc));
            mutated = true;
          }

          this.renderedIds = nextIds;
          this.renderedSigs = nextSigs;
          return mutated;
        }
      }

      // 2b) Sliding-window head-trim + tail-append fast path (steady-state at MAX_MESSAGES_IN_RAM / chatWindowSize!)
      const firstNextId = nextIds[0]!;
      const headShift = this.renderedIds.indexOf(firstNextId);
      if (headShift > 0) {
        const overlapLen = prevLen - headShift;
        if (overlapLen > 0 && overlapLen <= nextLen) {
          let overlapMatches = true;
          for (let i = 0; i < overlapLen; i += 1) {
            if (this.renderedIds[headShift + i] !== nextIds[i]) {
              overlapMatches = false;
              break;
            }
          }
          if (overlapMatches) {
            this.patchHeaderIfChanged(container, headerHtml, doc);

            // Remove trimmed head rows directly after header
            for (let k = 0; k < headShift; k += 1) {
              container.children[1]?.remove();
            }

            // Patch only modified rows inside remaining overlap (e.g. new top row losing grouped flag)
            for (let i = 0; i < overlapLen; i += 1) {
              if (this.renderedSigs[headShift + i] !== nextSigs[i]) {
                const rowHtml = this.getOrRenderRowHtml(rows[i]!, nextSigs[i]!);
                const nextEl = htmlToElement(rowHtml, doc);
                const curEl = container.children[i + 1];
                if (nextEl && curEl) {
                  curEl.replaceWith(nextEl);
                }
              }
            }

            // Append newly arrived tail rows
            if (nextLen > overlapLen) {
              const appendParts: string[] = [];
              for (let i = overlapLen; i < nextLen; i += 1) {
                appendParts.push(this.getOrRenderRowHtml(rows[i]!, nextSigs[i]!));
              }
              container.appendChild(htmlToFragment(appendParts.join(''), doc));
            }

            this.renderedIds = nextIds;
            this.renderedSigs = nextSigs;
            return true;
          }
        }
      }

      // 2c) Older-history prepend fast path (suffix matches previous renderedIds)
      if (nextLen > prevLen) {
        const prependCount = nextLen - prevLen;
        if (nextIds[prependCount] === this.renderedIds[0]) {
          let suffixMatches = true;
          for (let i = 0; i < prevLen; i += 1) {
            if (this.renderedIds[i] !== nextIds[prependCount + i]) {
              suffixMatches = false;
              break;
            }
          }
          if (suffixMatches) {
            this.patchHeaderIfChanged(container, headerHtml, doc);

            const prependParts: string[] = [];
            for (let i = 0; i < prependCount; i += 1) {
              prependParts.push(this.getOrRenderRowHtml(rows[i]!, nextSigs[i]!));
            }
            const firstExistingRow = container.children[1] ?? null;
            container.insertBefore(htmlToFragment(prependParts.join(''), doc), firstExistingRow);

            for (let i = 0; i < prevLen; i += 1) {
              const nextIdx = prependCount + i;
              if (this.renderedSigs[i] !== nextSigs[nextIdx]) {
                const rowHtml = this.getOrRenderRowHtml(rows[nextIdx]!, nextSigs[nextIdx]!);
                const nextEl = htmlToElement(rowHtml, doc);
                const curEl = container.children[nextIdx + 1];
                if (nextEl && curEl) {
                  curEl.replaceWith(nextEl);
                }
              }
            }

            this.renderedIds = nextIds;
            this.renderedSigs = nextSigs;
            return true;
          }
        }
      }

      // 2d) Subsequence deletion fast path (1+ messages removed while preserving relative order)
      if (nextLen < prevLen) {
        const removeIndices: number[] = [];
        const keptOldIdx: number[] = new Array(nextLen);
        let nIdx = 0;
        for (let pIdx = 0; pIdx < prevLen; pIdx += 1) {
          if (nIdx < nextLen && this.renderedIds[pIdx] === nextIds[nIdx]) {
            keptOldIdx[nIdx] = pIdx;
            nIdx += 1;
          } else {
            removeIndices.push(pIdx);
          }
        }
        if (nIdx === nextLen) {
          this.patchHeaderIfChanged(container, headerHtml, doc);
          for (let r = removeIndices.length - 1; r >= 0; r -= 1) {
            container.children[removeIndices[r]! + 1]?.remove();
          }
          for (let i = 0; i < nextLen; i += 1) {
            const oldIdx = keptOldIdx[i]!;
            if (this.renderedSigs[oldIdx] !== nextSigs[i]) {
              const rowHtml = this.getOrRenderRowHtml(rows[i]!, nextSigs[i]!);
              const nextEl = htmlToElement(rowHtml, doc);
              const curEl = container.children[i + 1];
              if (nextEl && curEl) {
                curEl.replaceWith(nextEl);
              }
            }
          }
          this.renderedIds = nextIds;
          this.renderedSigs = nextSigs;
          return true;
        }
      }
    }

    // 3) Full rebuild fallback (channel switch, initial empty -> populated, or arbitrary reorder)
    // Still leverages rowHtmlCache to skip escaping/markdown parsing for unchanged rows!
    const parts: string[] = [headerHtml];
    for (let i = 0; i < nextLen; i += 1) {
      parts.push(this.getOrRenderRowHtml(rows[i]!, nextSigs[i]!));
    }
    container.innerHTML = parts.join('');
    this.lastChannelKey = channelKey;
    this.lastHeaderHtml = headerHtml;
    this.renderedIds = nextIds;
    this.renderedSigs = nextSigs;
    return true;
  }
}

export function formatTypingBarText(activeNames: readonly string[]): string {
  const clean = activeNames
    .map((name) => String(name ?? '').trim())
    .filter((name) => name.length > 0);
  if (clean.length === 0) return '';
  if (clean.length === 1) return `${clean[0]} está digitando...`;
  if (clean.length === 2) return `${clean[0]} e ${clean[1]} estão digitando...`;
  return `${clean[0]}, ${clean[1]} e +${clean.length - 2} estão digitando...`;
}

export interface RenderMembersListOptions {
  participants: readonly MemberViewInput[];
  voiceChannels: readonly ChannelRecord[];
  localPeerId: string;
  localScreenActive: boolean;
  localCameraActive: boolean;
  remoteScreenPeerIds: ReadonlySet<string>;
  remoteCameraPeerIds: ReadonlySet<string>;
  peerPings: ReadonlyMap<string, { state: string; rttMs: number | null }>;
  unreadCounts: ReadonlyMap<string, number>;
  selectedMemberPeerId: string | null;
  privateChatLabel: string;
  isLocalOwner?: boolean;
  ownerPeerId?: string | null;
  forcedMutedPeers?: ReadonlySet<string>;
  forcedDeafenedPeers?: ReadonlySet<string>;
  spotlight?: { peerId: string; kind: 'screen' | 'camera' } | null;
}

export function renderMembersListHtml(opts: RenderMembersListOptions): string {
  const inVoice = opts.participants.filter((u) => Boolean(u.voiceChannel));
  const onlineOnly = opts.participants.filter((u) => !u.voiceChannel);
  const isLocalOwner = Boolean(opts.isLocalOwner);
  const ownerPeerId = opts.ownerPeerId ?? null;
  const forcedMuted = opts.forcedMutedPeers;
  const forcedDeafened = opts.forcedDeafenedPeers;
  const spotlight = opts.spotlight ?? null;

  const renderRow = (u: MemberViewInput): string => {
    const vch = u.voiceChannel
      ? opts.voiceChannels.find((c) => c.id === u.voiceChannel)?.name ?? 'Voz'
      : null;
    const hasRemoteStream = opts.remoteScreenPeerIds.has(u.peerId);
    const isLive = u.isSelf
      ? opts.localScreenActive
      : hasRemoteStream || Boolean(u.screenSharing);
    const hasCam = u.isSelf
      ? opts.localCameraActive
      : opts.remoteCameraPeerIds.has(u.peerId) || Boolean(u.cameraOn);
    const isMemberOwner = Boolean(ownerPeerId && u.peerId === ownerPeerId);
    const isOwnerMuted = Boolean(forcedMuted?.has(u.peerId));
    const isOwnerDeafened = Boolean(forcedDeafened?.has(u.peerId));
    const isScreenSpotlight = Boolean(
      spotlight && spotlight.peerId === u.peerId && spotlight.kind === 'screen'
    );
    const isCamSpotlight = Boolean(
      spotlight && spotlight.peerId === u.peerId && spotlight.kind === 'camera'
    );
    const ping = opts.peerPings.get(u.peerId);
    const sub = vch
      ? vch
      : u.isSelf
        ? 'Você · Online'
        : ping?.rttMs
          ? `P2P · ${ping.rttMs}ms`
          : u.connectionType === 'relayed'
            ? 'Via Relay'
            : 'Online P2P';

    const statusTags: string[] = [];
    if (isOwnerDeafened) {
      statusTags.push('<span class="member-mute-tag member-mute-tag--owner" title="Silenciado pelo dono da sala">Surdo · dono</span>');
    } else if (u.voiceChannel && u.deafened) {
      statusTags.push('<span class="member-mute-tag">Surdo</span>');
    } else if (isOwnerMuted) {
      statusTags.push('<span class="member-mute-tag member-mute-tag--owner" title="Microfone mutado pelo dono da sala">Mudo · dono</span>');
    } else if (u.voiceChannel && u.muted) {
      statusTags.push('<span class="member-mute-tag">Mudo</span>');
    }
    if (isScreenSpotlight || isCamSpotlight) {
      statusTags.push('<span class="member-spotlight-tag" title="Em destaque pelo dono">Destaque</span>');
    }
    if (isLive) {
      statusTags.push('<span class="live-pill">LIVE</span>');
    }
    if (u.voiceChannel && hasCam) {
      statusTags.push('<span class="vc-chip vc-chip--cam">CÂM</span>');
    }

    const safePeerId = escapeHtml(u.peerId);
    const safeName = sanitizeSafeName(u.name, 'Participante');
    const safeColor = sanitizeSafeColor(u.color);
    const dmChId = !u.isSelf ? getDmChannelId(opts.localPeerId, u.peerId) : null;
    const dmUnread = dmChId ? opts.unreadCounts.get(dmChId) ?? 0 : 0;
    const isSelected = !u.isSelf && opts.selectedMemberPeerId === u.peerId;

    const ownerModDrawerHtml =
      isSelected && isLocalOwner && !u.isSelf
        ? `<div class="member-mod-actions" role="group" aria-label="Moderação de ${escapeHtml(safeName)}">
            <button type="button" class="member-mod-btn ${isOwnerMuted ? 'is-active' : ''}" data-mod-act="force-mute" data-mod-peer="${safePeerId}" title="${isOwnerMuted ? 'Liberar microfone deste participante' : 'Mutar microfone deste participante'}">
              <span>${isOwnerMuted ? 'Liberar mic' : 'Mutar mic'}</span>
            </button>
            <button type="button" class="member-mod-btn ${isOwnerDeafened ? 'is-active' : ''}" data-mod-act="force-deafen" data-mod-peer="${safePeerId}" title="${isOwnerDeafened ? 'Liberar áudio escutado por este participante' : 'Silenciar áudio que este participante escuta'}">
              <span>${isOwnerDeafened ? 'Liberar áudio' : 'Silenciar áudio'}</span>
            </button>
            ${
              isLive
                ? `<button type="button" class="member-mod-btn member-mod-btn--spotlight ${isScreenSpotlight ? 'is-active' : ''}" data-mod-act="spotlight-screen" data-mod-peer="${safePeerId}" title="${isScreenSpotlight ? 'Remover destaque da tela' : 'Destacar tela para toda a sala'}">
                     <span>${isScreenSpotlight ? 'Tirar destaque' : 'Destacar tela'}</span>
                   </button>
                   <button type="button" class="member-mod-btn member-mod-btn--warn" data-mod-act="stop-screen" data-mod-peer="${safePeerId}" title="Encerrar transmissão de tela">
                     <span>Encerrar tela</span>
                   </button>`
                : ''
            }
            ${
              hasCam
                ? `<button type="button" class="member-mod-btn member-mod-btn--spotlight ${isCamSpotlight ? 'is-active' : ''}" data-mod-act="spotlight-camera" data-mod-peer="${safePeerId}" title="${isCamSpotlight ? 'Remover destaque da câmera' : 'Destacar câmera para toda a sala'}">
                     <span>${isCamSpotlight ? 'Tirar destaque' : 'Destacar câmera'}</span>
                   </button>
                   <button type="button" class="member-mod-btn member-mod-btn--warn" data-mod-act="stop-camera" data-mod-peer="${safePeerId}" title="Encerrar câmera deste participante">
                     <span>Encerrar câmera</span>
                   </button>`
                : ''
            }
            <button type="button" class="member-mod-btn member-mod-btn--danger" data-mod-act="kick" data-mod-peer="${safePeerId}" title="Remover ${escapeHtml(safeName)} da sala">
              <span>Remover da sala</span>
            </button>
          </div>`
        : '';

    return `
      <div class="member-item" data-member-peer="${safePeerId}">
        <div class="member-row ${!u.isSelf ? 'member-row--clickable' : ''} ${isSelected ? 'member-row--selected' : ''}" ${!u.isSelf ? `data-select-member="${safePeerId}" role="button" tabindex="0" aria-expanded="${isSelected ? 'true' : 'false'}" aria-label="Opções de ${escapeHtml(safeName)}"` : ''}>
          <div class="avatar avatar--sm" data-speaking-id="${safePeerId}" style="background:${safeColor}">
            ${renderAvatarInner(safeName, u.avatar)}
            <span class="status-dot status-dot--online"></span>
          </div>
          <div class="member-info">
            <div class="member-name"><span class="member-name-text">${escapeHtml(safeName)}${u.isSelf ? ' (você)' : ''}</span>${isMemberOwner ? '<span class="member-owner-badge">Dono</span>' : ''}</div>
            <div class="member-sub ${vch ? 'is-voice' : ''}" data-member-sub>${escapeHtml(sub)}</div>
          </div>
          ${dmUnread > 0 ? `<span class="member-dm-unread" title="${dmUnread} mensagem(ns) privada(s)">${dmUnread > 99 ? '99+' : dmUnread}</span>` : ''}
          ${statusTags.length > 0 ? `<div class="member-status-icons">${statusTags.join('')}</div>` : ''}
        </div>
        ${
          isSelected
            ? `<div class="member-action-drawer">
                <button type="button" class="btn-private-chat" data-open-dm="${safePeerId}" aria-label="${escapeHtml(opts.privateChatLabel)} com ${escapeHtml(safeName)}">
                  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/>
                  </svg>
                  <span>${escapeHtml(opts.privateChatLabel)}</span>
                </button>
                ${ownerModDrawerHtml}
              </div>`
            : ''
        }
      </div>
    `;
  };

  let html = '';
  if (isLocalOwner) {
    const lockedCount = forcedMuted?.size ?? 0;
    html += `
      <div class="owner-mod-bar" role="region" aria-label="Controles do dono da sala">
        <div class="owner-mod-bar-head">
          <span class="owner-mod-crown"><span class="owner-mod-crown-dot" aria-hidden="true"></span>Moderação</span>
        </div>
        <div class="owner-mod-bar-actions">
          <button type="button" class="owner-mod-pill-btn owner-mod-pill-btn--danger" data-owner-act="mute-all" title="Silenciar microfone de todos os participantes">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="2" y1="2" x2="22" y2="22"/><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2M5 10v2a7 7 0 0 0 12 5M15 9.34V5a3 3 0 0 0-5.68-1.33M9 9v3a3 3 0 0 0 5.12 2.12M12 19v3"/></svg>
            <span>Mutar todos</span>
          </button>
          ${
            lockedCount > 0
              ? `<button type="button" class="owner-mod-pill-btn owner-mod-pill-btn--active" data-owner-act="unmute-all" title="Liberar microfone de todos os participantes">
                   <span>Liberar (${lockedCount})</span>
                 </button>`
              : ''
          }
          ${
            spotlight
              ? `<button type="button" class="owner-mod-pill-btn" data-owner-act="clear-spotlight" title="Remover destaque atual">
                   <span>Tirar destaque</span>
                 </button>`
              : ''
          }
        </div>
      </div>
    `;
  }
  if (inVoice.length > 0) {
    html += `<div class="member-section-title"><span>Na sala de voz</span><span>${inVoice.length}</span></div>`;
    html += inVoice.map(renderRow).join('');
  }
  html += `<div class="member-section-title"><span>Online</span><span>${onlineOnly.length}</span></div>`;
  html += onlineOnly.map(renderRow).join('');
  return html;
}

export class MembersListPatcher {
  private lastStructureSig = '';
  private readonly subCache = new Map<string, { el: HTMLElement; text: string }>();

  reset(): void {
    this.lastStructureSig = '';
    this.subCache.clear();
  }

  patch(container: HTMLElement, opts: RenderMembersListOptions): { rebuilt: boolean } {
    const isLocalOwner = Boolean(opts.isLocalOwner);
    const ownerPeerId = opts.ownerPeerId ?? '';
    const forcedMuted = opts.forcedMutedPeers;
    const forcedDeafened = opts.forcedDeafenedPeers;
    const spotlight = opts.spotlight ?? null;

    const voiceChNameById = new Map<string, string>();
    for (let i = 0; i < opts.voiceChannels.length; i += 1) {
      const ch = opts.voiceChannels[i]!;
      voiceChNameById.set(ch.id, ch.name);
    }

    const sigParts: string[] = [
      isLocalOwner ? `O:${forcedMuted?.size ?? 0}` : 'M',
      spotlight ? `${spotlight.peerId}:${spotlight.kind}` : '',
      ownerPeerId,
      opts.selectedMemberPeerId ?? '',
      opts.privateChatLabel,
    ];
    const nextSubs: Array<[string, string]> = [];

    for (let i = 0; i < opts.participants.length; i += 1) {
      const u = opts.participants[i]!;
      const vch = u.voiceChannel ? (voiceChNameById.get(u.voiceChannel) ?? 'Voz') : '';
      const hasRemoteStream = opts.remoteScreenPeerIds.has(u.peerId);
      const isLive = u.isSelf ? opts.localScreenActive : hasRemoteStream || Boolean(u.screenSharing);
      const hasCam = u.isSelf
        ? opts.localCameraActive
        : opts.remoteCameraPeerIds.has(u.peerId) || Boolean(u.cameraOn);
      const isOwnerMuted = Boolean(forcedMuted?.has(u.peerId));
      const isOwnerDeafened = Boolean(forcedDeafened?.has(u.peerId));
      const dmUnread = !u.isSelf
        ? (opts.unreadCounts.get(getDmChannelId(opts.localPeerId, u.peerId)) ?? 0)
        : 0;
      const ping = opts.peerPings.get(u.peerId);
      const sub = vch
        ? vch
        : u.isSelf
          ? 'Você · Online'
          : ping?.rttMs
            ? `P2P · ${ping.rttMs}ms`
            : u.connectionType === 'relayed'
              ? 'Via Relay'
              : 'Online P2P';
      nextSubs.push([u.peerId, sub]);

      sigParts.push(
        `${u.peerId}|${u.isSelf ? 1 : 0}|${vch}|${u.name}|${u.color}|${u.avatar ? `${u.avatar.length}:${u.avatar.slice(0, 20)}` : ''}|${u.muted ? 1 : 0}${u.deafened ? 1 : 0}${isOwnerMuted ? 1 : 0}${isOwnerDeafened ? 1 : 0}${isLive ? 1 : 0}${hasCam ? 1 : 0}|${dmUnread}`
      );
    }

    const structureSig = sigParts.join('\n');

    // Fast O(1) subtitle-only patch (e.g. RTT tick): zero innerHTML, zero avatar teardown, zero speakingDomDirty
    if (structureSig === this.lastStructureSig && this.subCache.size === nextSubs.length && container.childElementCount > 0) {
      for (let i = 0; i < nextSubs.length; i += 1) {
        const [pid, sub] = nextSubs[i]!;
        const cached = this.subCache.get(pid);
        if (cached && cached.text !== sub) {
          cached.text = sub;
          cached.el.textContent = sub;
        }
      }
      return { rebuilt: false };
    }

    container.innerHTML = renderMembersListHtml(opts);
    this.lastStructureSig = structureSig;
    this.subCache.clear();
    const items = container.querySelectorAll<HTMLElement>('[data-member-peer]');
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const pid = item.dataset.memberPeer;
      const subEl = item.querySelector<HTMLElement>('[data-member-sub]');
      if (pid && subEl) {
        this.subCache.set(pid, { el: subEl, text: subEl.textContent ?? '' });
      }
    }
    return { rebuilt: true };
  }
}
