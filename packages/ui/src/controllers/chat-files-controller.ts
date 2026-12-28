// Chat Messaging, Private Chat (DM), History Pagination, Reactions, Replies & 4 GB P2P File Cards Controller.
// Platform-agnostic — communicates exclusively through injected PlatformBridge.

import {
  AVATAR_COLORS,
  AudioEngine,
  FileTransferManager,
  MAX_FILE_SIZE,
  RTCMesh,
  compressImageFile,
  formatAudioDuration,
  formatFileSize,
  generateFileId,
  generateMsgId,
  getDmChannelId,
  getFileExtBadge,
  inferMediaMimeFromFilename,
  isDmChannel,
  isValidAvatarUrl,
  shortenPeerId,
  type FileTransferState,
} from '@ridisc/core';
import type { NativeMediaServerInfo, PlatformBridge } from '@ridisc/platform';
import { chronological, readHistoryPage } from './history-page.js';
import {
  DEFAULT_TEXT_CHANNEL_ID,
  MAX_MESSAGE_IMAGE_LENGTH,
  PROTOCOL_VERSION,
  extractPublicKeyHexFromPeerId,
  isValidColor,
  isValidImageDataUrl,
  isValidReactionEmoji,
  verifySignedEvent,
  type ChannelRecord,
  type ChatAudioPayload,
  type ChatFileMeta,
  type ChatMessage,
  type ChatMessageEventPayload,
  type SignedEvent,
} from '@ridisc/protocol';
import {
  ChatMessageListPatcher,
  formatFileStatusLine,
  formatTypingBarText,
  renderChatHeaderBannerHtml,
  renderFileActionButtonHtml,
  type AudioCardPlaybackSnapshot,
  type ChatRowRenderInput,
} from './chat-renderers.js';
import { AUTO_MEDIA_PREVIEW_MAX_BYTES } from './media-lightbox-controller.js';
import {
  sanitizeSafeAvatar,
  sanitizeSafeColor,
  sanitizeSafeName,
  saveStorage,
  utf8ByteLength,
} from './storage-device.js';
import {
  CHAT_PAGE_SIZE,
  INITIAL_CHAT_WINDOW,
  MAX_MESSAGES_IN_RAM,
  cloneReactions,
  isValidChatAudio,
  type AppElements,
  type AppState,
  type CachedMediaPreview,
  type ToastFn,
} from './app-dom-state.js';

const MAX_PENDING_DELETE_TOMBSTONES = 512;

/**
 * Verifies the Ed25519 signature of a raw `ChatMessage` against its canonical
 * `SignedEvent<ChatMessageEventPayload>` envelope before any visual sanitization.
 * Used to fail-closed on third-party messages arriving via `history-sync` or
 * `chat-chunk (historySync: true)` so an admitted peer cannot forge messages
 * attributed to another author.
 */
export async function verifyChatMessageSignature(rawMsg: ChatMessage): Promise<boolean> {
  if (!rawMsg || typeof rawMsg !== 'object') return false;
  if (typeof rawMsg.id !== 'string' || !rawMsg.id || rawMsg.id.length > 96) return false;
  if (typeof rawMsg.peerId !== 'string' || !rawMsg.peerId || rawMsg.peerId.length > 128) return false;
  if (
    typeof rawMsg.signatureHex !== 'string' ||
    !/^[0-9a-f]{128}$/i.test(rawMsg.signatureHex.trim())
  ) {
    return false;
  }
  if (typeof rawMsg.ts !== 'number' || !Number.isFinite(rawMsg.ts) || rawMsg.ts <= 0) {
    return false;
  }
  const authorPublicKeyHex = extractPublicKeyHexFromPeerId(rawMsg.peerId);
  if (!authorPublicKeyHex) return false;

  const legacyChannel = (rawMsg as unknown as { channel?: string }).channel;
  const channelId = rawMsg.channelId || legacyChannel || DEFAULT_TEXT_CHANNEL_ID;
  const payload: ChatMessageEventPayload = {
    id: rawMsg.id,
    toPeerId: rawMsg.toPeerId ?? null,
    name: typeof rawMsg.name === 'string' ? rawMsg.name : '',
    color: typeof rawMsg.color === 'string' ? rawMsg.color : '',
    avatar: rawMsg.avatar ?? null,
    text: typeof rawMsg.text === 'string' ? rawMsg.text : '',
    image: rawMsg.image ?? null,
    audio: rawMsg.audio ?? null,
    file: rawMsg.file ?? null,
    replyTo: rawMsg.replyTo ?? null,
  };

  const event: SignedEvent<ChatMessageEventPayload> = {
    version: PROTOCOL_VERSION,
    eventId: rawMsg.id,
    kind: 'chat_message',
    communityId: rawMsg.communityId ?? null,
    channelId,
    authorPeerId: rawMsg.peerId,
    authorPublicKeyHex,
    ts: rawMsg.ts,
    payload,
    signatureHex: rawMsg.signatureHex.trim().toLowerCase(),
  };

  try {
    return await verifySignedEvent(event);
  } catch {
    return false;
  }
}

export interface ChatFilesControllerDeps {
  bridge: PlatformBridge;
  state: AppState;
  els: AppElements;
  audio: AudioEngine;
  toast: ToastFn;
  isDestroyed: () => boolean;
  getRtc: () => RTCMesh | null;
  getFileTransfer: () => FileTransferManager;
  getActiveChatChannelId: () => string;
  getActiveCommunityTextChannels: () => ChannelRecord[];
  isCachedValidMessageImage: (img: string | null | undefined) => img is string;
  focusChatInputIfDesktop: () => void;
  closeMobileDrawers: () => void;
  // Media lightbox hooks
  treatVideosAsDownloadFiles: boolean;
  mediaPreviewCache: Map<string, CachedMediaPreview>;
  classifyPlatformChatMediaKind: (name?: string | null, mime?: string | null) => 'image' | 'video' | 'file';
  hasNativeDesktopMediaIpc: () => boolean;
  toSafeNativeMediaId: (rawId: string) => string;
  stageBlobViaNativeIpc: (mediaId: string, name: string, mime: string, blob: Blob) => Promise<boolean>;
  getNativeMediaServerInfoOnce: () => Promise<NativeMediaServerInfo | null>;
  buildNativeMediaUploadUrl: (info: NativeMediaServerInfo, id: string, name: string, mime: string) => string;
  registerMediaPreviewBlob: (fileId: string, blob: Blob, meta: { name: string; mime?: string | null }) => CachedMediaPreview | null;
  findChatFileMetaById: (fileId: string) => ChatFileMeta | null;
  requestMediaPreview: (fileMeta: ChatFileMeta, opts?: { openOnReady?: boolean; silent?: boolean }) => void;
  // Chat audio hooks
  deleteCachedAudioBuffer: (msgId: string) => void;
  stopActiveAudioPlayback: () => void;
  getAudioCardPlaybackSnapshot: (msgId: string) => AudioCardPlaybackSnapshot;
  // Render hooks
  renderHeaderAndLayout: () => void;
  renderChatHeader: () => void;
  renderChannels: () => void;
  renderControls: () => void;
  renderMembers: () => void;
}

export function createChatFilesController(deps: ChatFilesControllerDeps) {
  const {
    bridge,
    state,
    els,
    audio,
    toast,
    isDestroyed,
    getRtc,
    getFileTransfer,
    getActiveChatChannelId,
    getActiveCommunityTextChannels,
    isCachedValidMessageImage,
    focusChatInputIfDesktop,
    closeMobileDrawers,
    treatVideosAsDownloadFiles,
    mediaPreviewCache,
    classifyPlatformChatMediaKind,
    hasNativeDesktopMediaIpc,
    toSafeNativeMediaId,
    stageBlobViaNativeIpc,
    getNativeMediaServerInfoOnce,
    buildNativeMediaUploadUrl,
    registerMediaPreviewBlob,
    findChatFileMetaById,
    requestMediaPreview,
    deleteCachedAudioBuffer,
    stopActiveAudioPlayback,
    getAudioCardPlaybackSnapshot,
    renderHeaderAndLayout,
    renderChatHeader,
    renderChannels,
    renderControls,
    renderMembers,
  } = deps;

  const chatListPatcher = new ChatMessageListPatcher();
  const pendingDeleteTombstones = new Map<string, string>();
  const drafts = new Map<string, string>();
  let sessionRevision = 0;
  let channelRevision = 0;
  let attachmentRevision = 0;
  let lastTypingBroadcast = 0;
  let lastComposerHeight = 32;
  let lastComposerOverflow: 'hidden' | 'auto' = 'hidden';
  let lastComposerLen = 0;
  let composerResizeRaf = 0;
  let scrollBottomRaf = 0;
  let fileCardRaf = 0;
  const pendingFileCardUpdates = new Map<string, FileTransferState>();
  const localAttachmentIds = new Set<string>();
  const fileCardDomCache = new Map<
    string,
    {
      card: HTMLElement;
      subEl: HTMLElement | null;
      wrapEl: HTMLElement | null;
      fillEl: HTMLElement | null;
      actionsEl: HTMLElement | null;
    }
  >();

  function sendTyping(typing: boolean): void {
    const now = Date.now();
    if (typing ? now - lastTypingBroadcast < 900 : !lastTypingBroadcast) return;
    lastTypingBroadcast = typing ? now : 0;
    const rtc = getRtc();
    const channelId = getActiveChatChannelId();
    const { activeDmPeerId: toPeerId } = state;
    const payload = { type: 'typing', channel: channelId, name: state.profile.name, typing };
    if (toPeerId) {
      if (rtc?.sendRealtimeToPeerById) rtc.sendRealtimeToPeerById(toPeerId, payload);
      else rtc?.sendToPeerById(toPeerId, payload);
    } else if (rtc?.broadcastRealtime) {
      rtc.broadcastRealtime(payload);
    } else {
      rtc?.broadcast(payload);
    }
    void bridge.sendTyping({
      channelId, communityId: toPeerId ? null : state.activeCommunityId, toPeerId, typing,
    }).catch(() => {});
  }

  function onComposerInput(): void {
    resizeComposer();
    sendTyping(Boolean(els.chatInput.value.trim()));
  }

  function applyComposerResizeNow(): void {
    composerResizeRaf = 0;
    const { chatInput } = els;
    const val = chatInput.value;
    if (!val) {
      lastComposerLen = 0;
      if (lastComposerHeight !== 32) {
        chatInput.style.height = '32px';
        lastComposerHeight = 32;
      }
      if (lastComposerOverflow !== 'hidden') {
        chatInput.style.overflowY = 'hidden';
        lastComposerOverflow = 'hidden';
      }
      return;
    }
    const curLen = val.length;
    // Fast single-line guard: short text without newlines while at 32px never wraps — skips forced scrollHeight layout!
    if (lastComposerHeight === 32 && curLen <= 16 && !val.includes('\n')) {
      lastComposerLen = curLen;
      return;
    }
    const mayShrink = curLen < lastComposerLen && lastComposerHeight > 32;
    lastComposerLen = curLen;
    if (mayShrink) {
      chatInput.style.height = '32px';
    }
    const rawHeight = chatInput.scrollHeight || 32;
    const nextHeight = Math.max(32, Math.min(132, rawHeight));
    const nextOverflow: 'hidden' | 'auto' = rawHeight > 132 ? 'auto' : 'hidden';
    if (nextHeight !== lastComposerHeight || mayShrink) {
      chatInput.style.height = `${nextHeight}px`;
      lastComposerHeight = nextHeight;
    }
    if (nextOverflow !== lastComposerOverflow) {
      chatInput.style.overflowY = nextOverflow;
      lastComposerOverflow = nextOverflow;
    }
  }

  function resizeComposer(): void {
    const { chatInput } = els;
    if (!chatInput.value) {
      if (composerResizeRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(composerResizeRaf);
        composerResizeRaf = 0;
      }
      applyComposerResizeNow();
      return;
    }
    if (typeof requestAnimationFrame === 'function') {
      if (!composerResizeRaf) {
        composerResizeRaf = requestAnimationFrame(applyComposerResizeNow);
      }
    } else {
      applyComposerResizeNow();
    }
  }

  function recordPendingDeleteTombstone(msgId: string, actorPeerId: string): void {
    if (!msgId || !actorPeerId) return;
    if (pendingDeleteTombstones.has(msgId)) {
      pendingDeleteTombstones.delete(msgId);
    } else if (pendingDeleteTombstones.size >= MAX_PENDING_DELETE_TOMBSTONES) {
      const oldest = pendingDeleteTombstones.keys().next().value;
      if (oldest !== undefined) pendingDeleteTombstones.delete(oldest);
    }
    pendingDeleteTombstones.set(msgId, actorPeerId);
  }

  function clearPendingDeleteTombstones(): void {
    pendingDeleteTombstones.clear();
  }

  function resetChatListPatcher(): void {
    sessionRevision++;
    lastTypingBroadcast = 0;
    channelRevision++;
    attachmentRevision++;
    state.loadingOlderMessages = false;
    if (composerResizeRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(composerResizeRaf);
      composerResizeRaf = 0;
    }
    if (scrollBottomRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollBottomRaf);
      scrollBottomRaf = 0;
    }
    if (fileCardRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(fileCardRaf);
      fileCardRaf = 0;
    }
    pendingFileCardUpdates.clear();
    fileCardDomCache.clear();
    const fileTransfer = getFileTransfer();
    for (const fileId of localAttachmentIds) {
      fileTransfer.unregisterLocalFile(fileId);
    }
    localAttachmentIds.clear();
    drafts.clear();
    els.chatInput.value = '';
    resizeComposer();
    els.typingBar.textContent = '';
    els.chatMessages.replaceChildren();
    chatListPatcher.reset();
  }

  function getDmPartnerPeerId(msgOrChannel: ChatMessage | string | null): string | null {
    if (!msgOrChannel) return null;
    if (typeof msgOrChannel === 'object') {
      if (msgOrChannel.toPeerId) {
        return msgOrChannel.peerId === state.peerId ? msgOrChannel.toPeerId : msgOrChannel.peerId;
      }
      return getDmPartnerPeerId(msgOrChannel.channelId);
    }
    if (!isDmChannel(msgOrChannel)) return null;
    const parts = msgOrChannel.slice(3).split('__');
    if (parts.length !== 2) return null;
    if (parts[0] === state.peerId) return parts[1] || null;
    if (parts[1] === state.peerId) return parts[0] || null;
    return null;
  }

  function getPeerProfileCached(peerId: string): { peerId: string; name: string; color: string; avatar: string | null } {
    const live = state.peers.get(peerId);
    if (live) {
      const safeName = sanitizeSafeName(live.name, shortenPeerId(peerId));
      const safeColor = sanitizeSafeColor(live.color);
      const safeAvatar = sanitizeSafeAvatar(live.avatar);
      state.dmPeerProfiles.set(peerId, {
        name: safeName,
        color: safeColor,
        avatar: safeAvatar,
      });
      return { peerId, name: safeName, color: safeColor, avatar: safeAvatar };
    }
    const cached = state.dmPeerProfiles.get(peerId);
    return {
      peerId,
      name: sanitizeSafeName(cached?.name, shortenPeerId(peerId)),
      color: sanitizeSafeColor(cached?.color),
      avatar: sanitizeSafeAvatar(cached?.avatar),
    };
  }

  function getSortedMessages(channelId: string, communityId: string | null): ChatMessage[] {
    const isDm = isDmChannel(channelId);
    const arr: ChatMessage[] = [];
    let sorted = true;
    let prev: ChatMessage | null = null;
    for (const m of state.messages.values()) {
      if (!m || m.deleted || state.deletedMsgIds.has(m.id)) continue;
      if (m.channelId !== channelId) continue;
      if (!isDm && communityId && m.communityId && m.communityId !== communityId) continue;
      if (sorted && prev !== null && chronological(prev, m) > 0) {
        sorted = false;
      }
      arr.push(m);
      prev = m;
    }
    if (!sorted) {
      arr.sort(chronological);
    }
    return arr;
  }

  function getRecentMessagesForPeer(remotePeerId: string): ChatMessage[] {
    const dmCh = remotePeerId ? getDmChannelId(state.peerId, remotePeerId) : null;
    const arr = Array.from(state.messages.values()).filter((m) => {
      if (!m || m.deleted || state.deletedMsgIds.has(m.id)) return false;
      if (!isDmChannel(m.channelId) && !m.toPeerId) {
        return !state.activeCommunityId || m.communityId === state.activeCommunityId;
      }
      return Boolean(dmCh && m.channelId === dmCh);
    });
    arr.sort(chronological);
    return arr;
  }

  function evictExcessMessagesInRam(): void {
    if (state.messages.size <= MAX_MESSAGES_IN_RAM) return;
    const activeCh = getActiveChatChannelId();
    const playingId = state.activeAudioPlayer.msgId;

    const inactiveMsgs: ChatMessage[] = [];
    const activeMsgs: ChatMessage[] = [];
    for (const m of state.messages.values()) {
      if (m.id === playingId) continue;
      if (m.channelId === activeCh) activeMsgs.push(m);
      else inactiveMsgs.push(m);
    }

    let toEvict = state.messages.size - MAX_MESSAGES_IN_RAM;
    if (inactiveMsgs.length > 0) {
      inactiveMsgs.sort(chronological);
      for (const m of inactiveMsgs) {
        if (toEvict <= 0) break;
        state.messages.delete(m.id);
        state.exhaustedOlderChannels.delete(m.channelId);
        toEvict -= 1;
      }
    }

    if (toEvict > 0 && activeMsgs.length > 0) {
      activeMsgs.sort(chronological);
      for (const m of activeMsgs) {
        if (toEvict <= 0) break;
        state.messages.delete(m.id);
        state.exhaustedOlderChannels.delete(m.channelId);
        toEvict -= 1;
      }
    }
  }

  async function loadOlderMessages(): Promise<void> {
    if (state.loadingOlderMessages) return;
    const revision = channelRevision;
    const isDm = Boolean(state.activeDmPeerId);
    const dmPeerId = state.activeDmPeerId;
    const channelId = isDm && dmPeerId ? getDmChannelId(state.peerId, dmPeerId) : state.activeTextChannel;
    const communityId = isDm ? null : state.activeCommunityId;
    const container = els.chatMessages;
    const prevScrollHeight = container.scrollHeight;
    const prevScrollTop = container.scrollTop;

    const currentList = getSortedMessages(channelId, communityId);
    if (currentList.length > state.chatWindowSize) {
      state.chatWindowSize = Math.min(MAX_MESSAGES_IN_RAM, state.chatWindowSize + CHAT_PAGE_SIZE);
      renderChatMessages({ stickBottom: false, forceScroll: false });
      container.scrollTop = Math.max(0, prevScrollTop + (container.scrollHeight - prevScrollHeight));
      return;
    }

    if (state.exhaustedOlderChannels.has(channelId) || currentList.length >= MAX_MESSAGES_IN_RAM) {
      return;
    }

    const oldestTs = currentList[0]?.ts ?? null;
    state.loadingOlderMessages = true;
    renderChatMessages({ stickBottom: false, forceScroll: false });
    try {
      const isCurrent = () => !isDestroyed() && revision === channelRevision && getActiveChatChannelId() === channelId;
      const older = await readHistoryPage(bridge, {
        channelId,
        communityId,
        dmPeerId: isDm ? dmPeerId : null,
        beforeTs: oldestTs,
        beforeId: currentList[0]?.id ?? null,
        limit: CHAT_PAGE_SIZE,
      }, state.deletedMsgIds, isCurrent, (page) => handleIncomingMessages(page, { silent: true, skipRender: true }));
      if (!isCurrent()) return;

      let added = 0;
      for (const m of older) {
        if (m && m.id && !m.deleted && !state.messages.has(m.id) && !state.deletedMsgIds.has(m.id)) {
          added += 1;
        }
      }
      if (older.length < CHAT_PAGE_SIZE || added === 0) {
        state.exhaustedOlderChannels.add(channelId);
      }
      if (older.length > 0) {
        state.chatWindowSize = Math.min(MAX_MESSAGES_IN_RAM, state.chatWindowSize + added);
        handleIncomingMessages(older, { silent: true, skipRender: true });
      }
    } catch {
      // non-fatal history pagination failure
    } finally {
      if (revision === channelRevision) state.loadingOlderMessages = false;
      if (!isDestroyed() && revision === channelRevision && getActiveChatChannelId() === channelId) {
        renderChatMessages({ stickBottom: false, forceScroll: false });
        container.scrollTop = Math.max(0, prevScrollTop + (container.scrollHeight - prevScrollHeight));
      }
    }
  }

  async function openConversation(channelId: string, dmPeerId: string | null): Promise<void> {
    const revision = ++channelRevision;
    const previous = getActiveChatChannelId();
    if (previous !== channelId) {
      sendTyping(false);
      // Text drafts only live in this room. Never move an attachment or a quoted
      // message to another recipient, even while an image is being decoded.
      if (els.chatInput.value) drafts.set(previous, els.chatInput.value);
      els.chatInput.value = drafts.get(channelId) ?? '';
      drafts.delete(channelId);
      if (drafts.size > 32) drafts.delete(drafts.keys().next().value!);
      clearPendingImage();
      clearPendingFile();
      clearReply();
    }
    state.loadingOlderMessages = false;
    state.activeDmPeerId = dmPeerId;
    state.activeTextChannel = channelId;
    state.chatWindowSize = INITIAL_CHAT_WINDOW;
    state.selectedMemberPeerId = null;
    state.unreadCounts.set(channelId, 0);
    state.sideChatOpen = true;
    saveStorage('lc_sidechat_open', '1');

    if (dmPeerId && window.innerWidth <= 1024) {
      closeMobileDrawers();
    } else if (dmPeerId && window.innerWidth < 1360) {
      state.membersOpen = false;
      saveStorage('lc_members_open', '0');
    }

    // Update the visible recipient before awaiting disk or IPC.
    renderHeaderAndLayout();
    renderChannels();
    renderControls();
    renderMembers();
    renderChatMessages({ stickBottom: true, forceScroll: true });
    renderTypingBar();
    resizeComposer();
    focusChatInputIfDesktop();

    if (!dmPeerId && !state.activeCommunityId) return;
    try {
      const isCurrent = () => !isDestroyed() && revision === channelRevision && getActiveChatChannelId() === channelId;
      const history = await readHistoryPage(bridge, {
        channelId,
        dmPeerId,
        communityId: dmPeerId ? null : state.activeCommunityId,
        limit: INITIAL_CHAT_WINDOW,
      }, state.deletedMsgIds, isCurrent, (page) => handleIncomingMessages(page, { silent: true, skipRender: true }));
      if (!isCurrent()) return;
      if (history.length < INITIAL_CHAT_WINDOW) state.exhaustedOlderChannels.add(channelId);
      else state.exhaustedOlderChannels.delete(channelId);
      handleIncomingMessages(history, { silent: true, skipRender: true });
      renderChatMessages({ stickBottom: true });
    } catch {
      // The in-memory conversation remains usable when storage is unavailable.
    }
  }

  async function openPrivateChat(targetPeerId: string): Promise<void> {
    if (!targetPeerId || targetPeerId === state.peerId) return;
    getPeerProfileCached(targetPeerId);
    await openConversation(getDmChannelId(state.peerId, targetPeerId), targetPeerId);
  }

  async function openTextChannel(channelId: string): Promise<void> {
    await openConversation(channelId, null);
  }

  async function broadcastChatMessageP2P(msg: ChatMessage): Promise<number> {
    const revision = sessionRevision;
    const activeRtc = getRtc();
    if (!activeRtc) return 0;
    const targetDmPeer = getDmPartnerPeerId(msg);
    const openPeerCount = (): number => {
      if (targetDmPeer) {
        return activeRtc.peers.get(targetDmPeer)?.dc?.readyState === 'open' ? 1 : 0;
      }
      let n = 0;
      for (const entry of activeRtc.peers.values()) {
        if (entry.dc?.readyState === 'open') n += 1;
      }
      return n;
    };

    const sendObj = async (payload: Record<string, unknown>): Promise<number> => {
      if (isDestroyed() || revision !== sessionRevision || state.deletedMsgIds.has(msg.id)) return 0;
      if (targetDmPeer) {
        return (await activeRtc.sendDataWithBackpressure(targetDmPeer, payload)) ? 1 : 0;
      }
      if (openPeerCount() === 0) return 0;
      await activeRtc.broadcastDataWithBackpressure(payload);
      return openPeerCount();
    };

    const serialized = JSON.stringify(msg);
    const safeChunkBytes = activeRtc.getSafeDataChannelChunkSize(targetDmPeer ?? undefined);
    if (serialized.length <= 12_000 && utf8ByteLength(serialized) + 32 <= safeChunkBytes) {
      return sendObj({ type: 'chat', message: msg });
    }

    const maxEncodedChunkBytes = Math.max(2048, safeChunkBytes - 200);
    const chunks: string[] = [];
    let cursor = 0;
    while (cursor < serialized.length) {
      let take = Math.min(maxEncodedChunkBytes, serialized.length - cursor);
      // Never split UTF-16 surrogate pairs across chunk boundaries
      if (
        cursor + take < serialized.length &&
        serialized.charCodeAt(cursor + take - 1) >= 0xd800 &&
        serialized.charCodeAt(cursor + take - 1) <= 0xdbff
      ) {
        take = Math.max(1, take - 1);
      }
      let slice = serialized.slice(cursor, cursor + take);
      while (take > 1 && utf8ByteLength(JSON.stringify(slice)) > maxEncodedChunkBytes) {
        take = Math.max(1, Math.floor(take * 0.75));
        if (
          cursor + take < serialized.length &&
          serialized.charCodeAt(cursor + take - 1) >= 0xd800 &&
          serialized.charCodeAt(cursor + take - 1) <= 0xdbff
        ) {
          take = Math.max(1, take - 1);
        }
        slice = serialized.slice(cursor, cursor + take);
      }
      chunks.push(slice);
      cursor += slice.length;
    }

    const total = chunks.length;
    let minDelivered = Infinity;
    for (let i = 0; i < total; i += 1) {
      const sent = await sendObj({
        type: 'chat-chunk',
        msgId: msg.id,
        index: i,
        total,
        chunk: chunks[i] ?? '',
      });
      if (sent < minDelivered) minDelivered = sent;
      if (sent === 0) break;
    }
    return Number.isFinite(minDelivered) ? minDelivered : 0;
  }

  function revokeOwnAttachment(message: ChatMessage): void {
    if (message.peerId === state.peerId && message.file) {
      localAttachmentIds.delete(message.file.id);
      getFileTransfer().unregisterLocalFile(message.file.id);
    }
  }

  function handleIncomingMessages(
    msgList: readonly ChatMessage[],
    {
      silent = false,
      skipRender = false,
      fromPeerId,
      verifiedThirdPartyIds,
    }: {
      silent?: boolean;
      skipRender?: boolean;
      fromPeerId?: string;
      verifiedThirdPartyIds?: ReadonlySet<string>;
    } = {}
  ): ChatMessage[] {
    let changedActiveChannel = false;
    let playedSound = false;
    let dmUnreadChanged = false;
    const acceptedMessages: ChatMessage[] = [];

    for (const rawMsg of msgList) {
      if (!rawMsg || typeof rawMsg.id !== 'string' || !rawMsg.id || rawMsg.id.length > 96) continue;
      if (typeof rawMsg.peerId !== 'string' || !rawMsg.peerId || rawMsg.peerId.length > 128) continue;
      // Normalize legacy `channel` field if received over DataChannel and sanitize visual fields
      const legacyChannel = (rawMsg as unknown as { channel?: string }).channel;
      if (rawMsg.channelId && typeof rawMsg.channelId !== 'string') continue;
      if (legacyChannel && typeof legacyChannel !== 'string') continue;
      const m: ChatMessage = {
        ...rawMsg,
        channelId: rawMsg.channelId || legacyChannel || DEFAULT_TEXT_CHANNEL_ID,
        name: sanitizeSafeName(rawMsg.name, 'Participante'),
        text: typeof rawMsg.text === 'string' ? rawMsg.text.slice(0, 4000) : '',
        ts:
          typeof rawMsg.ts === 'number' && rawMsg.ts > 0 && rawMsg.ts <= 8_640_000_000_000_000
            ? rawMsg.ts
            : Date.now(),
        color: isValidColor(rawMsg.color) ? rawMsg.color : (AVATAR_COLORS[0] ?? '#5865f2'),
        avatar: isValidAvatarUrl(rawMsg.avatar) ? rawMsg.avatar : null,
        image: isValidImageDataUrl(rawMsg.image, MAX_MESSAGE_IMAGE_LENGTH) ? rawMsg.image : null,
        reactions: cloneReactions(rawMsg.reactions),
      };

      const isPrivate = Boolean(m.toPeerId) || isDmChannel(m.channelId);
      // Anti-spoofing: a third-party peer may NEVER relay or inject a DM it is not a participant in
      if (isPrivate && fromPeerId && m.peerId !== fromPeerId && m.toPeerId !== fromPeerId) {
        continue;
      }
      if (isPrivate) {
        const partner = getDmPartnerPeerId(m.channelId);
        if (!partner || m.channelId !== getDmChannelId(state.peerId, partner)) continue;
        const expectedRecipient = m.peerId === state.peerId ? partner : state.peerId;
        if (m.peerId !== state.peerId && m.peerId !== partner) continue;
        if (m.toPeerId && m.toPeerId !== expectedRecipient) continue;
      }
      if (!isPrivate && m.communityId && state.activeCommunityId && m.communityId !== state.activeCommunityId) {
        continue;
      }

      if (m.deleted) {
        if (fromPeerId) {
          // BUG-19: Unsigned P2P history-sync delete — only trust if sender owns the message
          const prev = state.messages.get(m.id);
          if (prev) {
            if (prev.peerId !== fromPeerId) continue;
            if (state.replyTo?.id === m.id) clearReply();
            state.deletedMsgIds.add(m.id);
            pendingDeleteTombstones.delete(m.id);
            deleteCachedAudioBuffer(m.id);
            if (state.activeAudioPlayer.msgId === m.id) stopActiveAudioPlayback();
            revokeOwnAttachment(prev);
            state.messages.delete(m.id);
            if (prev.channelId === getActiveChatChannelId()) changedActiveChannel = true;
          } else {
            recordPendingDeleteTombstone(m.id, fromPeerId);
          }
          void bridge.persistIncomingDelete?.({ id: m.id, deletedBy: fromPeerId, ts: Date.now() }).catch(() => {});
          continue;
        }
        state.deletedMsgIds.add(m.id);
        pendingDeleteTombstones.delete(m.id);
        deleteCachedAudioBuffer(m.id);
        const prev = state.messages.get(m.id);
        if (prev) {
          if (state.replyTo?.id === m.id) clearReply();
          if (state.activeAudioPlayer.msgId === m.id) stopActiveAudioPlayback();
          revokeOwnAttachment(prev);
          state.messages.delete(m.id);
          if (prev.channelId === getActiveChatChannelId()) changedActiveChannel = true;
        }
        continue;
      }

      if (state.deletedMsgIds.has(m.id)) continue;
      const pendingActor = pendingDeleteTombstones.get(m.id);
      if (pendingActor && pendingActor === m.peerId) {
        pendingDeleteTombstones.delete(m.id);
        state.deletedMsgIds.add(m.id);
        void bridge.persistIncomingDelete?.({ id: m.id, deletedBy: pendingActor, ts: Date.now() }).catch(() => {});
        continue;
      }

      const existing = state.messages.get(m.id);
      const isNew = !existing;

      // Fail-closed anti-spoofing: any NEW message delivered by a peer other than its claimed author
      // (e.g. history-sync or historySync chat-chunk, including our own DM resynced by the partner)
      // MUST have been cryptographically verified via Ed25519 before reaching state/UI/persistence.
      if (isNew && fromPeerId && m.peerId !== fromPeerId) {
        if (!verifiedThirdPartyIds?.has(m.id)) {
          continue;
        }
      }

      if (isPrivate && m.peerId && m.peerId !== state.peerId) {
        state.dmPeerProfiles.set(m.peerId, {
          name: m.name || 'Participante',
          color: m.color || AVATAR_COLORS[0] || '#5865f2',
          avatar: m.avatar || null,
        });
      }

      if (existing) {
        // Anti-spoofing: reject updates from a different author trying to overwrite an existing message
        if (existing.peerId !== m.peerId || existing.channelId !== m.channelId ||
            existing.communityId !== m.communityId || existing.toPeerId !== m.toPeerId) continue;
        // Third-party history-sync may only refresh reactions, never alter an existing message's body/media
        const isThirdPartySync = Boolean(fromPeerId && fromPeerId !== existing.peerId);
        if (m.updatedAt && (!existing.updatedAt || m.updatedAt >= existing.updatedAt)) {
          const nextReactions =
            Object.keys(m.reactions).length > 0
              ? cloneReactions(m.reactions)
              : cloneReactions(existing.reactions);
          const mergedMsg: ChatMessage = isThirdPartySync
            ? { ...existing, reactions: nextReactions, updatedAt: m.updatedAt }
            : { ...existing, ...m, reactions: nextReactions };
          state.messages.set(m.id, mergedMsg);
          acceptedMessages.push(mergedMsg);
          if (m.channelId === getActiveChatChannelId()) changedActiveChannel = true;
        }
        continue;
      }

      state.messages.set(m.id, m);
      acceptedMessages.push(m);

      if (m.file && m.peerId !== state.peerId) {
        const mediaKind = classifyPlatformChatMediaKind(m.file.name, m.file.mime);
        if (
          (mediaKind === 'image' || mediaKind === 'video') &&
          !mediaPreviewCache.has(m.file.id) &&
          m.file.size > 0 &&
          m.file.size <= AUTO_MEDIA_PREVIEW_MAX_BYTES
        ) {
          requestMediaPreview(m.file, { openOnReady: false, silent: true });
        }
      }

      const viewingThisChannel = state.sideChatOpen && m.channelId === getActiveChatChannelId();

      if (viewingThisChannel) {
        changedActiveChannel = true;
      } else if (!silent && m.peerId !== state.peerId) {
        const prevUnread = state.unreadCounts.get(m.channelId) ?? 0;
        state.unreadCounts.set(m.channelId, prevUnread + 1);
        if (isPrivate) {
          dmUnreadChanged = true;
          if (isNew) {
            toast(`Mensagem privada de ${m.name || 'Participante'}`, 'info', 4000);
          }
        }
      }

      if (isNew && !silent && m.peerId !== state.peerId) {
        if (!playedSound) {
          audio.play('message');
          playedSound = true;
        }
        if (document.hidden && (isPrivate || !viewingThisChannel)) {
          void bridge
            .sendNativeNotification({
              title: isPrivate ? `DM de ${m.name}` : `${m.name} em #${m.channelId}`,
              body: m.text || (m.audio ? 'Mensagem de áudio' : m.file ? `Arquivo: ${m.file.name}` : 'Nova mensagem'),
            })
            .catch(() => {});
        }
      }
    }

    evictExcessMessagesInRam();

    if (!skipRender && changedActiveChannel) {
      renderChatMessages({ stickBottom: true });
    }
    if (dmUnreadChanged) {
      renderMembers();
    }
    renderChannels();
    return acceptedMessages;
  }

  function applyMessageDeleteLocally(
    msgId: string,
    actorPeerId: string,
    { trustedAuthor = false }: { trustedAuthor?: boolean } = {}
  ): void {
    const msg = state.messages.get(msgId);
    if (!msg) {
      if (actorPeerId === state.peerId || trustedAuthor) {
        state.deletedMsgIds.add(msgId);
        pendingDeleteTombstones.delete(msgId);
      } else if (actorPeerId) {
        recordPendingDeleteTombstone(msgId, actorPeerId);
      }
      return;
    }
    if (!trustedAuthor && msg.peerId !== actorPeerId) return;
    if (state.activeAudioPlayer.msgId === msgId) stopActiveAudioPlayback();
    deleteCachedAudioBuffer(msgId);
    if (state.replyTo?.id === msgId) clearReply();
    state.deletedMsgIds.add(msgId);
    pendingDeleteTombstones.delete(msgId);
    revokeOwnAttachment(msg);
    state.messages.delete(msgId);
    if (msg.channelId === getActiveChatChannelId()) {
      renderChatMessages({ stickBottom: false });
    }
  }

  function deleteChatMessage(msgId: string): void {
    const msg = state.messages.get(msgId);
    if (!msg || msg.peerId !== state.peerId) return;
    const dmTarget = getDmPartnerPeerId(msg);
    applyMessageDeleteLocally(msgId, state.peerId);
    const rtc = getRtc();
    if (dmTarget) {
      rtc?.sendToPeerById(dmTarget, { type: 'chat-delete', msgId });
    } else {
      rtc?.broadcast({ type: 'chat-delete', msgId });
    }
    void bridge
      .deleteChatMessage({
        id: msgId,
        channelId: msg.channelId,
        communityId: msg.communityId,
        toPeerId: dmTarget,
      })
      .catch(() => {});
  }

  async function sendChatMessage({
    audioPayload = null,
    targetDmPeerId,
    targetChannelId,
    targetCommunityId,
  }: {
    audioPayload?: ChatAudioPayload | null;
    targetDmPeerId?: string | null;
    targetChannelId?: string;
    targetCommunityId?: string | null;
  } = {}): Promise<void> {
    const revision = sessionRevision;
    const rawText = audioPayload ? '' : els.chatInput.value.trim();
    const image = audioPayload ? null : state.pendingImage;
    const pendingFile = audioPayload ? null : state.pendingFile;
    if (!rawText && !image && !pendingFile && !audioPayload) return;

    const dmTarget = targetDmPeerId !== undefined ? targetDmPeerId : state.activeDmPeerId || null;
    let fileMeta: ChatFileMeta | null = null;
    if (pendingFile) {
      const fileId = generateFileId();
      const inferredMime = inferMediaMimeFromFilename(pendingFile.name || 'arquivo', pendingFile.type);
      fileMeta = {
        id: fileId,
        name: pendingFile.name || 'arquivo',
        size: pendingFile.size,
        mime: inferredMime,
        ownerPeerId: state.peerId,
      };
      getFileTransfer().registerLocalFile(fileId, pendingFile, fileMeta, dmTarget);
      localAttachmentIds.add(fileId);
      const mediaKind = classifyPlatformChatMediaKind(fileMeta.name, fileMeta.mime);
      if (mediaKind === 'image' || mediaKind === 'video') {
        registerMediaPreviewBlob(fileId, pendingFile, fileMeta);
      }
    }

    const channelId = dmTarget
      ? getDmChannelId(state.peerId, dmTarget)
      : targetChannelId ?? state.activeTextChannel;
    const communityId = dmTarget
      ? null
      : targetCommunityId !== undefined
        ? targetCommunityId
        : state.activeCommunityId;

    const msg: ChatMessage = {
      id: generateMsgId(),
      channelId,
      communityId,
      peerId: state.peerId,
      toPeerId: dmTarget,
      name: state.profile.name,
      color: state.profile.color,
      avatar: state.profile.avatar || null,
      text: rawText,
      image: image || null,
      audio: audioPayload || null,
      file: fileMeta,
      replyTo: channelId === getActiveChatChannelId() && state.replyTo ? { ...state.replyTo } : null,
      reactions: {},
      ts: Date.now(),
    };

    if (!audioPayload) {
      els.chatInput.value = '';
      onComposerInput();
      clearPendingImage();
      clearPendingFile();
    }
    if (channelId === getActiveChatChannelId()) clearReply();

    state.messages.set(msg.id, msg);
    evictExcessMessagesInRam();
    renderChatMessages({ stickBottom: true, forceScroll: true });

    // 1. Persist & sign with Ed25519 first (~1-3ms local) so live P2P broadcasts carry a valid
    //    `signatureHex` and canonical `ts` that receivers can relay verifiably in `history-sync`.
    let messageToBroadcast: ChatMessage = msg;
    let bridgeFailed = false;
    try {
      const persisted = await bridge.sendChatMessage({
        id: msg.id,
        channelId,
        communityId,
        toPeerId: dmTarget,
        text: rawText,
        image: msg.image,
        audio: msg.audio,
        file: msg.file,
        replyTo: msg.replyTo,
      });
      if (isDestroyed() || revision !== sessionRevision || state.deletedMsgIds.has(msg.id)) return;
      const live = state.messages.get(msg.id);
      // A click on the optimistic row may precede signing or the native IPC response.
      messageToBroadcast = live?.updatedAt
        ? { ...persisted, reactions: cloneReactions(live.reactions), updatedAt: live.updatedAt }
        : persisted;
      if (live) state.messages.set(persisted.id, messageToBroadcast);
    } catch (err) {
      if (isDestroyed() || revision !== sessionRevision || state.deletedMsgIds.has(msg.id)) return;
      bridgeFailed = true;
      console.error('[RiDisc chat] sendChatMessage failed:', err);
    }

    // 2. Instant WebRTC P2P delivery (including auto-chunking for large voice notes)
    const deliveredViaRtc = await broadcastChatMessageP2P(messageToBroadcast);
    if (bridgeFailed && deliveredViaRtc === 0) {
      toast('Falha ao enviar mensagem. Verifique a conexão.', 'err', 4000);
    }
  }

  function applyReactionLocally(
    msgId: string,
    emoji: string,
    actorPeerId: string,
    desiredActive?: boolean
  ): boolean {
    const cleanEmoji = emoji.trim();
    if (!isValidReactionEmoji(cleanEmoji)) return false;
    const msg = state.messages.get(msgId);
    if (!msg || msg.deleted) return false;
    if (msg.toPeerId && actorPeerId !== msg.peerId && actorPeerId !== msg.toPeerId) return false;
    const nextReactions = cloneReactions(msg.reactions);
    const hasOwnEmoji = Object.prototype.hasOwnProperty.call(nextReactions, cleanEmoji);
    const list = hasOwnEmoji ? [...nextReactions[cleanEmoji]!] : [];
    const idx = list.indexOf(actorPeerId);
    const shouldBeActive = desiredActive !== undefined ? desiredActive : idx < 0;

    if (shouldBeActive) {
      if (idx < 0) {
        if (!hasOwnEmoji && Object.keys(nextReactions).length >= 32) {
          return false;
        }
        list.push(actorPeerId);
      }
    } else if (idx >= 0) {
      list.splice(idx, 1);
    }

    if (list.length === 0) delete nextReactions[cleanEmoji];
    else nextReactions[cleanEmoji] = list;

    msg.reactions = nextReactions;
    msg.updatedAt = Date.now();
    if (msg.channelId === getActiveChatChannelId()) {
      renderChatMessages({ stickBottom: false });
    }
    return shouldBeActive;
  }

  function toggleReaction(msgId: string, emoji: string): void {
    const cleanEmoji = emoji.trim();
    if (!isValidReactionEmoji(cleanEmoji)) return;
    const msg = state.messages.get(msgId);
    if (!msg || msg.deleted) return;
    if (!Object.hasOwn(msg.reactions, cleanEmoji) && Object.keys(msg.reactions).length >= 32) return;
    const dmTarget = getDmPartnerPeerId(msg);
    const nextActive = applyReactionLocally(msgId, cleanEmoji, state.peerId);
    const rtc = getRtc();
    if (dmTarget) {
      rtc?.sendToPeerById(dmTarget, { type: 'react', msgId, emoji: cleanEmoji, active: nextActive });
    } else {
      rtc?.broadcast({ type: 'react', msgId, emoji: cleanEmoji, active: nextActive });
    }
    if (msg) {
      void bridge
        .toggleReaction({
          id: msgId,
          channelId: msg.channelId,
          communityId: msg.communityId,
          toPeerId: dmTarget,
          emoji: cleanEmoji,
          active: nextActive,
        })
        .catch(() => {});
    }
  }

  function setReplyTo(msg: ChatMessage): void {
    state.replyTo = {
      id: msg.id,
      name: msg.name,
      text:
        msg.text ||
        (msg.audio
          ? `[Áudio ${formatAudioDuration(msg.audio.duration)}]`
          : msg.file
            ? `[Arquivo: ${msg.file.name}]`
            : msg.image
              ? '[Imagem]'
              : ''),
    };
    els.replyAuthor.textContent = msg.name;
    els.replySnippet.textContent = state.replyTo.text.slice(0, 90);
    els.replyBanner.classList.remove('hidden');
    focusChatInputIfDesktop();
  }

  function clearReply(): void {
    if (!state.replyTo) return;
    state.replyTo = null;
    els.replyAuthor.textContent = '';
    els.replySnippet.textContent = '';
    els.replyBanner.classList.add('hidden');
  }

  function clearPendingImage(): void {
    attachmentRevision++;
    const barHidden =
      typeof els.imagePreviewBar?.classList?.contains === 'function'
        ? els.imagePreviewBar.classList.contains('hidden')
        : false;
    const hadImage = state.pendingImage !== null || !barHidden;
    state.pendingImage = null;
    if (!hadImage) return;
    els.imagePreviewBar.classList.add('hidden');
    if (typeof els.imagePreviewThumb?.getAttribute === 'function') {
      if (els.imagePreviewThumb.getAttribute('src')) {
        els.imagePreviewThumb.removeAttribute('src');
      }
    } else if (els.imagePreviewThumb) {
      els.imagePreviewThumb.src = '';
    }
    if (els.chatFileInput.value) els.chatFileInput.value = '';
  }

  function clearPendingFile(): void {
    attachmentRevision++;
    const barHidden =
      typeof els.filePreviewBar?.classList?.contains === 'function'
        ? els.filePreviewBar.classList.contains('hidden')
        : false;
    const hadFile = state.pendingFile !== null || !barHidden;
    state.pendingFile = null;
    if (!hadFile) return;
    els.filePreviewBar.classList.add('hidden');
    if (els.chatFileInput.value) els.chatFileInput.value = '';
  }

  async function handleFileSelected(file: File): Promise<void> {
    if (!file) return;
    if (!Number.isFinite(file.size) || file.size < 0) {
      toast('O arquivo selecionado é inválido.', 'warn');
      return;
    }
    if (file.size > MAX_FILE_SIZE) {
      toast(`Arquivo muito grande (${formatFileSize(file.size)}). Limite máximo: 4 GB.`, 'err', 4500);
      return;
    }

    const mediaKind = classifyPlatformChatMediaKind(file.name, file.type);
    clearPendingImage();
    clearPendingFile();
    const revision = attachmentRevision;
    const isAnimatedGif =
      file.type === 'image/gif' || /\.gif$/i.test(file.name || '');

    if (mediaKind === 'image' && !isAnimatedGif && file.size <= 5 * 1024 * 1024) {
      try {
        let dataUrl: string;
        try {
          dataUrl = await compressImageFile(file);
        } catch {
          // On Windows Desktop (.exe), decode exotic images (HEIC/HEIF/TIFF/DDS/JXR/RAW/etc.) via pure Tauri IPC WIC -> PNG
          let pngBlob: Blob | null = null;
          if (hasNativeDesktopMediaIpc() && typeof bridge.decodeNativeImagePng === 'function') {
            const tmpId = toSafeNativeMediaId(`wic_${generateFileId()}`);
            const staged = await stageBlobViaNativeIpc(tmpId, file.name || 'image.bin', file.type || '', file);
            if (!staged) throw new Error('WIC IPC stage failed');
            const pngAb = await bridge.decodeNativeImagePng(tmpId);
            if (!pngAb || pngAb.byteLength === 0) throw new Error('WIC IPC decode empty');
            pngBlob = new Blob([pngAb], { type: 'image/png' });
          } else {
            const info = await getNativeMediaServerInfoOnce();
            if (!info) throw new Error('WIC unavailable');
            const tmpId = `wic_${generateFileId()}`;
            const upResp = await fetch(
              buildNativeMediaUploadUrl(info, tmpId, file.name || 'image.bin', file.type || ''),
              { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: file }
            );
            if (!upResp.ok) throw new Error('WIC upload failed');
            const upData = (await upResp.json()) as { imageUrl?: string };
            if (!upData.imageUrl) throw new Error('WIC imageUrl missing');
            const pngResp = await fetch(upData.imageUrl);
            if (!pngResp.ok) throw new Error('WIC decode failed');
            pngBlob = await pngResp.blob();
          }
          const pngFile = new File([pngBlob], 'decoded.png', { type: 'image/png' });
          dataUrl = await compressImageFile(pngFile);
        }
        if (revision !== attachmentRevision || isDestroyed()) return;
        state.pendingImage = dataUrl;
        els.imagePreviewThumb.src = dataUrl;
        els.imagePreviewBar.classList.remove('hidden');
        focusChatInputIfDesktop();
        return;
      } catch {
        // Fallback to P2P binary media transfer (still rendered inline in chat!)
      }
    }

    if (revision !== attachmentRevision || isDestroyed()) return;
    state.pendingFile = file;
    els.filePreviewExt.textContent = getFileExtBadge(file.name);
    els.filePreviewName.textContent = file.name;
    els.filePreviewSize.textContent =
      mediaKind === 'video'
        ? `Vídeo · ${formatFileSize(file.size)} · P2P direto`
        : mediaKind === 'image'
          ? `Imagem · ${formatFileSize(file.size)} · P2P direto`
          : `${formatFileSize(file.size)} · P2P direto até 4 GB`;
    els.filePreviewBar.classList.remove('hidden');
    focusChatInputIfDesktop();
  }

  function applyFileCardDOMUpdate(fileId: string, st: FileTransferState): void {
    let refs = fileCardDomCache.get(fileId);
    if (!refs || !refs.card.isConnected) {
      const card = els.chatMessages.querySelector<HTMLElement>(`[data-file-card="${CSS.escape(fileId)}"]`);
      if (!card) {
        fileCardDomCache.delete(fileId);
        return;
      }
      refs = {
        card,
        subEl: card.querySelector<HTMLElement>('[data-file-sub]'),
        wrapEl: card.querySelector<HTMLElement>('[data-file-prog-wrap]'),
        fillEl: card.querySelector<HTMLElement>('[data-file-prog-fill]'),
        actionsEl: card.querySelector<HTMLElement>('[data-file-actions]'),
      };
      if (fileCardDomCache.size >= 64) {
        const oldest = fileCardDomCache.keys().next().value;
        if (oldest !== undefined) fileCardDomCache.delete(oldest);
      }
      fileCardDomCache.set(fileId, refs);
    }

    const fileMeta = findChatFileMetaById(fileId);
    if (!fileMeta) return;

    const { card, subEl, wrapEl, fillEl, actionsEl } = refs;
    const mediaKind = card.dataset.mediaKind || classifyPlatformChatMediaKind(fileMeta.name, fileMeta.mime);
    const isActive = st.status === 'downloading' || st.status === 'uploading' || st.status === 'connecting';
    const pct = Math.min(100, Math.max(0, st.progress || 0));
    if (subEl) {
      const nextSub =
        mediaKind === 'image' || mediaKind === 'video'
          ? isActive
            ? `Carregando ${mediaKind === 'video' ? 'vídeo' : 'imagem'} ${Math.round(pct)}%`
            : st.status === 'error'
              ? st.error || 'Toque para tentar abrir'
              : `${formatFileSize(fileMeta.size)} · Toque para ${mediaKind === 'video' ? 'assistir' : 'abrir imagem'}`
          : formatFileStatusLine(fileMeta, st, getFileTransfer().hasLocalFile(fileMeta.id));
      if (subEl.textContent !== nextSub) subEl.textContent = nextSub;
      subEl.classList.toggle('is-ok', st.status === 'done');
      subEl.classList.toggle('is-err', st.status === 'error');
    }
    if (wrapEl) wrapEl.classList.toggle('hidden', !(isActive || (mediaKind === 'file' && st.status === 'done')));
    if (fillEl) {
      const nextWidth = `${pct.toFixed(1)}%`;
      if (fillEl.style.width !== nextWidth) fillEl.style.width = nextWidth;
    }

    if (mediaKind === 'file' && actionsEl) {
      const wanted = isActive ? 'cancel' : 'download';
      if (actionsEl.dataset.btnMode !== wanted) {
        actionsEl.dataset.btnMode = wanted;
        actionsEl.innerHTML = renderFileActionButtonHtml(fileId, fileMeta.name, isActive);
      }
    }
  }

  function flushFileCardDOMUpdates(): void {
    fileCardRaf = 0;
    if (isDestroyed() || pendingFileCardUpdates.size === 0) {
      pendingFileCardUpdates.clear();
      return;
    }
    for (const [fileId, st] of pendingFileCardUpdates) {
      applyFileCardDOMUpdate(fileId, st);
    }
    pendingFileCardUpdates.clear();
  }

  function updateFileCardDOM(fileId: string, st: FileTransferState): void {
    pendingFileCardUpdates.set(fileId, st);
    if (typeof requestAnimationFrame === 'function') {
      if (!fileCardRaf) {
        fileCardRaf = requestAnimationFrame(flushFileCardDOMUpdates);
      }
    } else {
      flushFileCardDOMUpdates();
    }
  }

  function scheduleChatScrollBottom(): void {
    const scrollNow = (): void => {
      scrollBottomRaf = 0;
      if (isDestroyed() || !state.sideChatOpen) return;
      els.chatMessages.scrollTop = 1_000_000_000;
    };
    if (typeof requestAnimationFrame === 'function') {
      if (!scrollBottomRaf) {
        scrollBottomRaf = requestAnimationFrame(scrollNow);
      }
    } else {
      scrollNow();
    }
  }

  function renderChatMessages({ stickBottom = true, forceScroll = false } = {}): void {
    renderChatHeader();
    const container = els.chatMessages;
    const chatHidden =
      typeof els.chatStage?.classList?.contains === 'function' &&
      els.chatStage.classList.contains('hidden');
    const chatVisible = state.sideChatOpen && !chatHidden;
    const nearBottom =
      chatVisible && stickBottom && !forceScroll
        ? container.childElementCount <= 1 ||
          container.scrollHeight - container.scrollTop - container.clientHeight < 90
        : false;

    const isDm = Boolean(state.activeDmPeerId);
    const channelId =
      isDm && state.activeDmPeerId
        ? getDmChannelId(state.peerId, state.activeDmPeerId)
        : state.activeTextChannel;
    const communityId = isDm ? null : state.activeCommunityId;
    const fullList = getSortedMessages(channelId, communityId);
    const visibleStart = Math.max(0, fullList.length - state.chatWindowSize);
    const list = visibleStart > 0 ? fullList.slice(visibleStart) : fullList;
    const hasMoreInRam = visibleStart > 0;
    const canLoadMoreFromStorage =
      fullList.length > 0 &&
      fullList.length < MAX_MESSAGES_IN_RAM &&
      !state.exhaustedOlderChannels.has(channelId);
    const showLoadOlderBtn = hasMoreInRam || canLoadMoreFromStorage;

    const textChs = getActiveCommunityTextChannels();
    const ch = textChs.find((c) => c.id === channelId) ?? textChs[0];
    const headerHtml = renderChatHeaderBannerHtml({
      showLoadOlderBtn,
      loadingOlderMessages: state.loadingOlderMessages,
      isDm,
      dmPartner: isDm && state.activeDmPeerId ? getPeerProfileCached(state.activeDmPeerId) : null,
      channelName: ch?.name ?? 'geral',
    });

    const fileTransfer = getFileTransfer();
    const rows: ChatRowRenderInput[] = [];
    let prevMsg: ChatMessage | null = null;
    for (const m of list) {
      const grouped =
        prevMsg !== null &&
        prevMsg.peerId === m.peerId &&
        m.ts - prevMsg.ts < 5 * 60 * 1000 &&
        !m.replyTo;

      const liveProfile = m.peerId === state.peerId ? state.profile : state.peers.get(m.peerId);
      const author = {
        name: sanitizeSafeName(m.name, liveProfile?.name || 'Participante'),
        color: sanitizeSafeColor(liveProfile?.color || m.color),
        avatar: sanitizeSafeAvatar(liveProfile ? liveProfile.avatar : m.avatar),
      };

      const cachedPreview = m.file ? mediaPreviewCache.get(m.file.id) : undefined;
      rows.push({
        msg: m,
        grouped,
        localPeerId: state.peerId,
        author,
        safeImage: isCachedValidMessageImage(m.image) ? m.image : null,
        isValidAudio: Boolean(m.audio && isValidChatAudio(m.audio)),
        audioPlayback: getAudioCardPlaybackSnapshot(m.id),
        fileTransferState: m.file ? fileTransfer.getTransferState(m.file.id) : null,
        hasLocalFile: m.file ? fileTransfer.hasLocalFile(m.file.id) : false,
        filePreviewUrl: cachedPreview?.url ?? null,
        treatVideosAsDownloadFiles,
      });

      prevMsg = m;
    }

    const channelKey = `${communityId ?? 'dm'}|${channelId}`;
    const changed = chatListPatcher.patch(container, channelKey, headerHtml, rows);

    if (chatVisible && (forceScroll || (changed && stickBottom && nearBottom))) {
      scheduleChatScrollBottom();
    }
  }

  function renderTypingBar(): void {
    const now = Date.now();
    const activeCh = getActiveChatChannelId();
    const active: string[] = [];
    for (const [pid, info] of state.typingPeers) {
      if (info.expiresAt <= now) {
        state.typingPeers.delete(pid);
      } else if (info.channel === activeCh) {
        active.push(info.name);
      }
    }
    const nextText = formatTypingBarText(active);
    if (els.typingBar.textContent !== nextText) {
      els.typingBar.textContent = nextText;
    }
  }

  return {
    recordPendingDeleteTombstone,
    clearPendingDeleteTombstones,
    resetChatListPatcher,
    onComposerInput,
    getDmPartnerPeerId,
    getPeerProfileCached,
    getSortedMessages,
    getRecentMessagesForPeer,
    evictExcessMessagesInRam,
    loadOlderMessages,
    openPrivateChat,
    openTextChannel,
    broadcastChatMessageP2P,
    handleIncomingMessages,
    applyMessageDeleteLocally,
    deleteChatMessage,
    sendChatMessage,
    applyReactionLocally,
    toggleReaction,
    setReplyTo,
    clearReply,
    clearPendingImage,
    clearPendingFile,
    handleFileSelected,
    updateFileCardDOM,
    renderChatMessages,
    renderTypingBar,
  };
}

export type ChatFilesController = ReturnType<typeof createChatFilesController>;
