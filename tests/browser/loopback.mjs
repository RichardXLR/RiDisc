// This file is bundled exclusively for the browser smoke test.
import { RTCMesh } from '../../packages/core/src/rtc.ts';
import { FileTransferManager } from '../../packages/core/src/file-transfer.ts';
import { LocalIdbV2Store } from '../../packages/platform/src/web-idb.ts';
import { WebPlatformBridge } from '../../packages/platform/src/web.ts';

export async function checkProfiles() {
  const profileId = 'isolated-' + crypto.randomUUID();
  const warnings = [];
  const open = () => new WebPlatformBridge({
    profileId, broadcastChannelName: profileId, onTemporaryIdentity: (message) => warnings.push(message),
  });
  const one = open();
  const two = open();
  const disk = new LocalIdbV2Store('ridisc_p2p_v2_' + profileId);
  const temporary = open();
  const recovered = open();
  try {
    const [a, b, c] = await Promise.all([one.init(), two.init(), one.init()]);
    if (a.peerId !== b.peerId || a.peerId !== c.peerId) throw new Error('Concurrent first-use profile mismatch');
    const scope = { channelId: 'geral', communityId: 'isolated' };
    await one.sendChatMessage({ ...scope, text: 'Primeira aba' });
    await two.sendChatMessage({ ...scope, text: 'Segunda aba' });
    const rows = await one.listMessages(scope);
    if (rows.length !== 1 || rows[0].text !== 'Primeira aba') throw new Error('Mixed session histories');
    await two.leaveAndPurgeRoom();
    if ((await one.listMessages(scope)).length !== 1 || (await two.listMessages(scope)).length !== 0) {
      throw new Error('A tab removed another session history');
    }
    const third = open();
    try {
      await third.init();
      if ((await one.listMessages(scope)).length !== 1 || (await third.listMessages(scope)).length !== 0) {
        throw new Error('Opening a tab leaked or wiped the existing session');
      }
    } finally {
      await third.destroy();
    }
    await one.updateProfile({ name: 'Perfil salvo' });
    await Promise.all([one.destroy(), two.destroy()]);
    await disk.open();
    const original = await disk.getRaw('identity');
    if (!original || JSON.parse(original).version !== 2) throw new Error('Missing protected profile');
    const key = await disk.getRaw('idb_wrapping_key');
    // A browser may temporarily lose access to its stored CryptoKey.
    await disk.setRaw('idb_wrapping_key', null);
    const transient = await temporary.init();
    await temporary.updateProfile({ name: 'Temporário' });
    await temporary.destroy();
    if (transient.peerId === a.peerId || warnings.length !== 1) throw new Error('Missing temporary-profile warning');
    if (await disk.getRaw('identity') !== original) throw new Error('Unreadable profile was overwritten');
    await disk.setRaw('idb_wrapping_key', key);
    const restored = await recovered.init();
    if (restored.peerId !== a.peerId || restored.profile.name !== 'Perfil salvo') throw new Error('Original profile lost');
  } finally {
    disk.close();
    await Promise.all([one, two, temporary, recovered].map((bridge) => bridge.destroy()));
  }
}

export async function checkProfileImport() {
  const profileId = 'backup-' + crypto.randomUUID();
  const warnings = [];
  const open = (id) => new WebPlatformBridge({
    profileId: id, broadcastChannelName: id,
    onTemporaryIdentity: (message) => warnings.push(message),
  });
  const fresh = open(profileId + '-source');
  const primary = open(profileId);
  const oldTab = open(profileId);
  const reopened = open(profileId);
  try {
    const [source, first, second] = await Promise.all([fresh.init(), primary.init(), oldTab.init()]);
    if (first.peerId !== second.peerId || source.peerId === first.peerId) throw new Error('Expected two profiles');
    await fresh.updateProfile({ name: 'Restaurado' });
    const password = crypto.randomUUID();
    const backup = await fresh.exportIdentity(password);
    await primary.importIdentity(backup, password);
    await oldTab.updateProfile({ name: 'Aba desatualizada' });
    await Promise.all([primary.destroy(), oldTab.destroy()]);
    const current = await reopened.init();
    if (current.peerId !== source.peerId || current.profile.name !== 'Restaurado') {
      throw new Error('An older tab overwrote the imported identity');
    }
    if (warnings.length !== 1) throw new Error('The older tab did not explain its unsaved profile');
  } finally {
    await Promise.all([fresh, primary, oldTab, reopened].map(bridge => bridge.destroy()));
  }
}

export async function checkHistory() {
  const dbName = 'test-pages-' + crypto.randomUUID();
  // Start with an existing v2 message store to cover the upgrade path.
  await new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 2);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('messages', { keyPath: 'id' });
      const kv = req.result.createObjectStore('kv');
      kv.put('true', 'migrated_v2');
      kv.put('profile-value', 'saved');
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => { req.result.close(); resolve(); };
  });
  const store = new LocalIdbV2Store(dbName);
  try {
    await store.open();
    if (!store.isPersistent()) throw new Error('IndexedDB unavailable');
    if (await store.getRaw('saved') !== 'profile-value') throw new Error('Migration lost saved settings');
    const query = {
      channelId: 'geral', communityId: 'room', dmPeerId: null, localPeerId: 'local', limit: 2, beforeTs: null,
    };
    for (const id of ['z', 'c', 'a', 'b', 'x', 'old']) {
      await store.putMessage({
        id, ts: id === 'old' ? 1 : 2, channelId: 'geral', communityId: id === 'x' ? 'other' : 'room',
        peerId: 'local', toPeerId: null, text: id,
      });
    }
    const newest = await store.queryMessages(query);
    const middle = await store.queryMessages({ ...query, beforeTs: newest[0].ts, beforeId: newest[0].id });
    const oldest = await store.queryMessages({ ...query, beforeTs: middle[0].ts, beforeId: middle[0].id });
    const timeOnly = await store.queryMessages({ ...query, beforeTs: 2 });
    // Interleave a deletion with a real IndexedDB cursor, after the first hit.
    let deletion;
    const concurrent = await store.queryMessages(query, row => {
      if (row.id === 'c') deletion = store.putMessage({ ...newest[1], deleted: true, text: '' });
      return !row.deleted;
    });
    await deletion;
    if (concurrent.map(row => row.id).join(',') !== 'b,c') {
      throw new Error('An in-flight deletion left a stale or missing history result');
    }
    const evicted = await store.evictOldestMessages(1);
    if (evicted !== 1 || await store.getMessage('old') || !await store.getMessage('a')) {
      throw new Error('Quota eviction removed the wrong message');
    }
    await store.clearAllEphemeralRooms();
    const cleared = await store.queryMessages(query);
    return [newest, middle, oldest, timeOnly, cleared].map((page) => page.map((row) => row.id));
  } finally {
    store.close();
  }
}

async function waitFor(predicate, description, timeout = 15_000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error('Timed out waiting for ' + description);
}

async function audioPackets(entry) {
  let total = 0;
  const stats = await entry.pc.getStats();
  stats.forEach((report) => {
    if (report.type === 'inbound-rtp' && report.kind === 'audio') total += report.packetsReceived;
  });
  return total;
}

// Only synthetic sources. No display picker, desktop capture or speaker output.
async function checkCallMedia(peers, profiles, viewer) {
  const running = [];
  function colorFeed(color) {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 180;
    const paint = canvas.getContext('2d');
    let frame = 0;
    function draw() {
      paint.fillStyle = color;
      paint.fillRect(0, 0, canvas.width, canvas.height);
      paint.fillStyle = 'white';
      paint.fillRect((frame++ * 5) % canvas.width, 0, 6, 8);
    }
    draw();
    const ticker = setInterval(draw, 66);
    const stream = canvas.captureStream(15);
    running.push(() => {
      clearInterval(ticker);
      for (const track of stream.getTracks()) track.stop();
    });
    return stream;
  }
  const sample = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  async function expectColor(source, index, description) {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    try {
      await waitFor(() => {
        const next = source();
        if (!next?.getVideoTracks().length) return false;
        if (video.srcObject !== next) {
          video.srcObject = next;
          void video.play().catch(() => {});
        }
        if (video.readyState < 2) return false;
        sample.drawImage(video, 0, 0, 16, 16);
        const pixel = sample.getImageData(8, 8, 1, 1).data;
        return pixel[index] > 170 && pixel[(index + 1) % 3] < 85 && pixel[(index + 2) % 3] < 85;
      }, description);
    } finally {
      video.pause();
      video.srcObject = null;
    }
  }
  const call = peers.alice;
  const [sender, receiver] = profiles;
  const screen = () => viewer.remoteScreenStream;
  const camera = () => viewer.remoteCameraStream;
  const context = new AudioContext();
  const oscillator = context.createOscillator();
  try {
    const sink = context.createMediaStreamDestination();
    oscillator.connect(sink);
    oscillator.start();
    await context.resume();
    const share = colorFeed('#ff0000');
    share.addTrack(sink.stream.getAudioTracks()[0]);
    sender.cameraOn = true;
    sender.screenSharing = true;
    sender.stateSeq++;
    call.broadcastState();
    call.setLocalCameraStream(colorFeed('#00ff00'));
    call.setLocalScreenStream(share);
    await expectColor(screen, 0, 'red shared content');
    await expectColor(camera, 1, 'green camera isolated from screen');
    await waitFor(() => screen()?.getAudioTracks().length === 1 &&
      viewer.remoteVoiceStream?.getAudioTracks().length === 1 &&
      screen().getAudioTracks()[0] !== viewer.remoteVoiceStream.getAudioTracks()[0], 'two distinct audio tracks');
    call.setLocalScreenStream(colorFeed('#0000ff'));
    await expectColor(screen, 2, 'blue replacement without audio');
    await waitFor(() => screen()?.getAudioTracks().length === 0, 'previous screen audio removed');
    await expectColor(camera, 1, 'camera after screen switch');

    // A text peer starts outside the call, joins a running share and leaves.
    // No real media input is needed by the third client.
    const guest = { ...receiver, peerId: 'carol', name: 'carol', voiceChannel: 'outra', micAvailable: false };
    const late = new RTCMesh({
      localPeerId: guest.peerId, getLocalProfile: () => guest, getRecentMessages: () => [],
      signaling: { sendSignal: (to, data) => queueMicrotask(() =>
        peers[to].handleSignal(guest.peerId, structuredClone(data), guest)) },
    });
    late.getIceServers = () => [];
    peers.carol = late;
    const destination = call.ensurePeer(guest.peerId, guest);
    const guestView = late.ensurePeer('alice', sender);
    await waitFor(() => guestView.dc?.readyState === 'open' && destination.dc?.readyState === 'open',
      'third client text channel');
    const isIsolated = () => !guestView.remoteScreenStream && !guestView.remoteCameraStream &&
      !guestView.remoteVoiceStream && !destination.pc.getSenders().some(s => s.track);
    if (!isIsolated()) throw new Error('A client outside the call received media');
    guest.voiceChannel = 'voz';
    guest.stateSeq++;
    late.broadcastState();
    late.syncMediaToAllPeers();
    await expectColor(() => guestView.remoteScreenStream, 2, 'third client joining live share');
    await expectColor(() => guestView.remoteCameraStream, 1, 'third client camera');
    await waitFor(() => guestView.remoteVoiceStream?.getAudioTracks().length === 1, 'third client voice');
    guest.voiceChannel = 'outra';
    guest.stateSeq++;
    late.broadcastState();
    late.syncMediaToAllPeers();
    await waitFor(isIsolated, 'third client media cleanup');
    await expectColor(screen, 2, 'uninterrupted share for the remaining viewer');

    receiver.voiceChannel = null;
    receiver.stateSeq++;
    peers.bob.syncMediaToAllPeers();
    if (screen() || camera() || viewer.remoteVoiceStream) throw new Error('Media retained after leaving the call');
    peers.bob.broadcastState();
    await waitFor(() => !call.peers.get('bob')?.profile.voiceChannel, 'remote voice leave');
    receiver.voiceChannel = 'voz';
    receiver.stateSeq++;
    peers.bob.broadcastState();
    peers.bob.syncMediaToAllPeers();
    await expectColor(screen, 2, 'screen after call rejoin');
    await expectColor(camera, 1, 'camera after call rejoin');
    sender.screenSharing = false;
    sender.stateSeq++;
    call.broadcastState();
    call.setLocalScreenStream(null);
    await waitFor(() => !screen(), 'screen stopped');
    await expectColor(camera, 1, 'camera after screen stopped');
  } finally {
    sender.screenSharing = sender.cameraOn = false;
    sender.stateSeq++;
    call.broadcastState();
    call.setLocalScreenStream(null);
    call.setLocalCameraStream(null);
    for (const stop of running) stop();
    oscillator.stop();
    await context.close();
  }
}

export async function run() {
  const peers = {};
  const transfers = {};
  const voice = {};
  const received = {};
  const tracks = [];
  const profiles = ['alice', 'bob'].map((peerId) => ({
    peerId, name: peerId, voiceChannel: 'voz', color: '#5865f2', avatar: null, muted: false,
    deafened: false, cameraOn: false, screenSharing: false, micAvailable: true, stateSeq: 1,
  }));

  try {
    for (const profile of profiles) {
      const me = profile.peerId;
      const rtc = new RTCMesh({
        localPeerId: me,
        getLocalProfile: () => profile,
        getRecentMessages: () => [],
        signaling: {
          // Signaling stays in memory. Media and files use the actual WebRTC connections.
          sendSignal: (to, data) => queueMicrotask(() => peers[to].handleSignal(me, structuredClone(data), profile)),
        },
        onRemoteVoiceStream: (_, stream) => { voice[me] = stream; },
        onDataMessage: (from, data) => {
          if (!transfers[me].handleControlMessage(from, data)) received[me] = data;
        },
        onFileData: (from, bytes) => transfers[me].handleBinaryChunk(from, bytes),
        onFileChannelClose: (id) => transfers[me].handlePeerDisconnected(id),
      });
      rtc.getIceServers = () => [];
      peers[me] = rtc;
      transfers[me] = new FileTransferManager({
        localPeerId: me,
        getRtc: () => rtc,
        getMaxMessageSize: (id) => rtc.getPeerMaxMessageSize(id),
      });
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      tracks.push(...stream.getTracks());
      rtc.setLocalVoiceStream(stream);
    }

    const alice = peers.alice.ensurePeer('bob', profiles[1]);
    const bob = peers.bob.ensurePeer('alice', profiles[0]);
    await waitFor(() => alice.dc?.readyState === 'open' && bob.dc?.readyState === 'open', 'data channels');
    const hasAudio = async (a, b) =>
      voice.alice && voice.bob && (await audioPackets(alice)) > a + 3 && (await audioPackets(bob)) > b + 3;
    await waitFor(() => hasAudio(0, 0), 'two-way voice');
    const ufrag = () => bob.pc.localDescription.sdp.match(/^a=ice-ufrag:(\S+)/m)?.[1];
    const old = ufrag();
    peers.bob.requestRenegotiate('alice', { forceIceRestart: true });
    await waitFor(() => bob.pc.signalingState === 'stable' &&
      [alice, bob].every((entry) => entry.pc.connectionState === 'connected') &&
      old && ufrag() && ufrag() !== old, 'ICE restart');
    const [a, b] = await Promise.all([audioPackets(alice), audioPackets(bob)]);
    await waitFor(() => hasAudio(a, b), 'two-way voice after ICE restart');
    peers.alice.sendToPeerById('bob', { type: 'chat', message: { text: 'olá' } });
    await waitFor(() => received.bob?.message?.text === 'olá', 'chat after ICE restart');

    // Exercise actual SCTP channel replacement independently of recovering ICE.
    const originalChat = alice.dc;
    originalChat.close();
    await waitFor(() => alice.dc !== originalChat && alice.dc?.readyState === 'open' &&
      bob.dc?.readyState === 'open', 'chat channel repair');
    peers.bob.sendToPeerById('alice', { type: 'chat', message: { text: 'de volta' } });
    await waitFor(() => received.alice?.message?.text === 'de volta', 'reverse chat after channel repair');
    const [a2, b2] = await Promise.all([audioPackets(alice), audioPackets(bob)]);
    await waitFor(() => hasAudio(a2, b2), 'two-way voice over the original peer connections');
    await checkCallMedia(peers, profiles, bob);
    const [a3, b3] = await Promise.all([audioPackets(alice), audioPackets(bob)]);
    await waitFor(() => hasAudio(a3, b3), 'two-way voice after leaving and rejoining a live share');

    await waitFor(() => alice.fileDc?.readyState === 'open' && bob.fileDc?.readyState === 'open', 'file channel');
    alice.fileDc.close();
    await waitFor(() => !alice.fileDc && !bob.fileDc, 'file channel cleanup');
    const channels = await Promise.all([
      peers.alice.ensureFileChannel('bob'), peers.bob.ensureFileChannel('alice'),
    ]);
    if (!channels.every(channel => channel?.readyState === 'open')) throw new Error('File channel repair failed');

    // Exercise the write window, including its final partial chunk. Only the
    // picker is replaced, with a real file in the isolated test profile's OPFS.
    const root = await navigator.storage.getDirectory();
    const destination = await root.getFileHandle('transfer.bin', { create: true });
    window.showSaveFilePicker = async () => destination;
    const data = new Uint8Array(20 * 1024 * 1024 + 17);
    for (let i = 0; i < data.length; i++) data[i] = (i * 11) % 251;
    const file = new File([data], 'transfer.bin', { type: 'application/octet-stream' });
    const meta = { id: 'test_local_loop', ownerPeerId: 'bob', size: file.size, name: file.name, mime: file.type };
    transfers.bob.registerLocalFile(meta.id, file, meta, 'alice');
    await transfers.alice.startDownload(meta, { mode: 'save' });
    await waitFor(() => Object.values(transfers).every((manager) => {
      const status = manager.getTransferState(meta.id)?.status;
      if (status === 'error' || status === 'cancelled') throw new Error('Transfer ' + status);
      return status === 'done';
    }), 'file transfer', 60_000);
    const saved = await destination.getFile();
    const bytes = new Uint8Array(await saved.arrayBuffer());
    if (bytes.length !== data.length || !data.every((byte, i) => bytes[i] === byte)) {
      throw new Error('Received file differs from the original');
    }
    return bytes.length;
  } finally {
    for (const manager of Object.values(transfers)) manager.destroy();
    for (const peer of Object.values(peers)) peer.destroy();
    for (const track of tracks) track.stop();
  }
}
