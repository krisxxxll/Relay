import { icon } from './icons.js';
import { Peers } from './peers.js';
import { MAX_TEXT, normalizeId } from './protocol.js';

const $ = id => document.getElementById(id);
const identityKey = 'relay.identity.v1';
const slots = ['mic', 'camera', 'screen'];
const saved = read(identityKey);
let identity = saved?.id && saved?.token ? saved : null;
let socket, peers, selected, managed, call;
let ready = false;
let paused = false;
let reconnectDelay = 700;
let reconnectTimer;
let lastHeartbeat = 0;
const friends = new Map();
const requests = new Map();
const pending = new Map();
const messages = new Map();
const inFlight = new Map();
const tracks = {};
const capture = new Map();
const drafts = new Map();
const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

function read(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}

function store(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch { return false; }
}

function toast(message) {
  const notice = document.createElement('div');
  notice.className = 'toast';
  notice.textContent = message;
  $('toasts').append(notice);
  while ($('toasts').children.length > 3) $('toasts').firstElementChild.remove();
  setTimeout(() => notice.remove(), 4800);
}

function network(state, label) {
  $('network').dataset.state = state;
  $('network').lastElementChild.textContent = label;
}

function send(payload) {
  if (!ready || socket?.readyState !== WebSocket.OPEN) return false;
  try { socket.send(JSON.stringify(payload)); return true; } catch { return false; }
}

function request(type, target, details = {}) {
  return new Promise((resolve, reject) => {
    const rid = crypto.randomUUID();
    const timer = setTimeout(() => {
      pending.delete(rid);
      reject(new Error('The server did not respond. Please try again.'));
    }, 8500);
    pending.set(rid, { resolve, reject, timer });
    if (!send({ type, target, rid, ...details })) {
      clearTimeout(timer);
      pending.delete(rid);
      reject(new Error('You’re offline. Try again when Relay reconnects.'));
    }
  });
}

async function act(button, task, onError = error => toast(error.message)) {
  if (button.dataset.busy) return;
  button.dataset.busy = 'true';
  button.disabled = true;
  try { await task(); } catch (error) { onError(error); }
  finally {
    delete button.dataset.busy;
    button.disabled = false;
    renderConversation();
    renderCall();
  }
}

function connect() {
  if (paused || socket?.readyState === WebSocket.CONNECTING || socket?.readyState === WebSocket.OPEN) return;
  network('connecting', 'Connecting');
  const websocketUrl = new URL('/ws', location.href);
  websocketUrl.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const next = new WebSocket(websocketUrl);
  socket = next;
  const timeout = setTimeout(() => next.close(), 12_000);
  next.addEventListener('open', () => {
    next.send(JSON.stringify({ type: 'hello', ...identity }));
    lastHeartbeat = Date.now();
  });
  next.addEventListener('message', event => {
    if (socket !== next) return;
    lastHeartbeat = Date.now();
    if (event.data === 'pong') return;
    const data = JSON.parse(event.data);
    if (data.type === 'ready') clearTimeout(timeout);
    onServer(data);
  });
  next.addEventListener('close', event => {
    clearTimeout(timeout);
    if (socket !== next) return;
    ready = false;
    if (event.code === 4001 || event.code === 4003) paused = true;
    network('offline', paused ? 'Paused' : 'Offline');
    stopCall();
    peers?.closeAll();
    inFlight.clear();
    for (const [rid, item] of pending) {
      clearTimeout(item.timer);
      item.reject(new Error('Connection interrupted. Please try again.'));
      pending.delete(rid);
    }
    if (event.code === 4001) toast('This ID is in use in another tab. Reload here to switch back.');
    renderDirectory();
    renderConversation();
    if (!paused) {
      reconnectTimer = setTimeout(connect, reconnectDelay + Math.random() * 350);
      reconnectDelay = Math.min(reconnectDelay * 2, 20_000);
    }
  });
}

function onServer(data) {
  switch (data.type) {
    case 'ready':
      ready = true;
      reconnectDelay = 700;
      network('online', 'Online');
      if (data.token) {
        identity = { id: data.id, token: data.token };
        if (!store(identityKey, identity)) toast('Your browser blocked local storage. This ID can be lost when you leave.');
      }
      $('personal-id').textContent = data.id;
      $('copy-id').disabled = $('welcome-copy').disabled = false;
      if (typeof RTCPeerConnection !== 'undefined') {
        peers = new Peers({
          self: data.id, ice: data.ice,
          send: (target, signal) => send({ type: 'signal', target, ...signal }),
          allowed: id => ready && friends.get(id)?.online === true,
          changed: peerChanged, received: receivedText, acknowledged: acknowledgedText,
        });
      } else {
        toast('This browser does not support WebRTC.');
      }
      renderConversation();
      break;
    case 'directory': {
      const current = new Map(data.friends.map(friend => [friend.id, friend]));
      for (const id of friends.keys()) {
        if (!current.get(id)?.online) {
          peers?.close(id);
          inFlight.delete(id);
        }
      }
      friends.clear();
      for (const [id, friend] of current) friends.set(id, friend);
      requests.clear();
      for (const item of data.requests) requests.set(item.id, item);
      if (selected && !friends.has(selected)) select(null);
      if (managed && !(friends.has(managed) || requests.has(managed))) $('contact-dialog').close();
      renderDirectory(data.blocked);
      renderConversation();
      if (selected) void peers?.ensure(selected);
      break;
    }
    case 'presence': {
      const friend = friends.get(data.id);
      if (!friend) break;
      friend.online = data.online;
      if (!data.online) {
        peers?.close(friend.id);
        inFlight.delete(friend.id);
      } else if (selected === friend.id || history(friend.id).some(item => item.mine && !item.delivered)) {
        void peers?.ensure(friend.id);
      }
      renderDirectory();
      renderConversation();
      break;
    }
    case 'signal':
      void peers?.receive(data);
      break;
    case 'call':
      onCall(data);
      break;
    case 'media-state':
      if (call?.id === data.callId && call.peer === data.from && call.state === 'active') {
        for (const slot of slots) call.remote[slot] = data[slot];
        renderCall();
      }
      break;
    case 'ok':
    case 'error': {
      const item = pending.get(data.rid);
      if (item) {
        clearTimeout(item.timer);
        pending.delete(data.rid);
        if (data.type === 'ok') item.resolve();
        else item.reject(new Error(data.detail));
      } else if (data.type === 'error' && !data.rid && !ready) {
        toast(data.detail);
      }
      break;
    }
  }
}

function node(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value) element.textContent = value;
  return element;
}

function button(label, className, action) {
  const result = node('button', className, label);
  result.type = 'button';
  result.addEventListener('click', () => action(result));
  return result;
}

let blocked = [];
function renderDirectory(ownBlocks = blocked) {
  blocked = ownBlocks;
  const friendList = $('friend-list');
  friendList.replaceChildren();
  $('friend-count').textContent = friends.size;
  $('empty-friends').hidden = friends.size > 0;
  for (const friend of [...friends.values()].sort((a, b) => Number(b.online) - Number(a.online) || a.id.localeCompare(b.id))) {
    const online = ready && friend.online;
    const item = button('', 'friend', () => select(friend.id));
    item.setAttribute('aria-current', String(selected === friend.id));
    const detail = node('span', 'friend-detail');
    detail.append(node('strong', '', friend.id), node('small', '', online ? 'Online' : 'Offline'));
    item.append(node('span', 'friend-avatar', friend.id.slice(0, 2)), detail, node('i', `presence${online ? ' online' : ''}`));
    friendList.append(item);
  }
  $('requests').hidden = !requests.size;
  const requestList = $('request-list');
  requestList.replaceChildren();
  for (const item of [...requests.values()].sort((a, b) => Number(b.incoming) - Number(a.incoming))) {
    const card = node('div', 'request-card');
    const header = node('div', 'request-top');
    const detail = node('div', 'friend-detail');
    detail.append(node('strong', '', item.id), node('small', '', item.incoming ? 'Wants to connect' : 'Request sent'));
    header.append(node('span', 'friend-avatar', item.id.slice(0, 2)), detail);
    if (item.incoming) {
      const options = button('', 'icon-button copy', () => manage(item.id));
      options.setAttribute('aria-label', `Manage request from ${item.id}`);
      icon(options, 'more');
      header.append(options);
    }
    card.append(header);
    const actions = node('div', 'request-actions');
    if (item.incoming) {
      actions.append(
        button('Accept', 'button primary', control => act(control, async () => {
          await request('invite-answer', item.id, { accept: true });
          select(item.id);
        })),
        button('Decline', 'button secondary', control => act(control, () => request('invite-answer', item.id, { accept: false }))),
      );
    } else {
      actions.append(button('Cancel request', 'button secondary', control => act(control, () => request('remove', item.id))));
    }
    card.append(actions);
    requestList.append(card);
  }
  $('blocked').hidden = !blocked.length;
  $('blocked-list').replaceChildren();
  for (const id of blocked) {
    const item = node('div', 'request-card');
    const actions = node('div', 'request-actions');
    actions.append(button('Unblock', 'button secondary', control => act(control, () => request('unblock', id))));
    item.append(node('strong', '', id), actions);
    $('blocked-list').append(item);
  }
}

function drawer(open) {
  $('sidebar').classList.toggle('open', open);
  $('backdrop').hidden = !open;
  $('mobile-friends').setAttribute('aria-expanded', String(open));
}

function select(id) {
  closeDrawer();
  if (id && !friends.has(id)) return;
  if (selected) drafts.set(selected, $('message-input').value);
  selected = id;
  $('message-input').value = drafts.get(id) ?? '';
  renderDirectory();
  renderConversation();
  renderHistory(true);
  if (id) void peers?.ensure(id);
}

function closeDrawer() {
  if (!$('sidebar').classList.contains('open')) return;
  $('mobile-friends').focus();
  drawer(false);
}

function renderConversation() {
  const friend = friends.get(selected);
  const online = ready && friend?.online;
  const status = peers?.status(selected) ?? 'idle';
  $('conversation-title').textContent = friend?.id ?? 'Messages';
  $('conversation-subtitle').textContent = friend ? (online ? 'Online' : 'Offline') : 'Your private conversations';
  $('conversation-title').classList.toggle('mono', Boolean(friend));
  $('welcome').hidden = Boolean(friend);
  $('thread').hidden = $('compose-wrap').hidden = !friend;
  $('contact-options').hidden = $('start-call').hidden = !friend;
  $('start-call').disabled = !online || Boolean(call) || !peers || Boolean($('start-call').dataset.busy);
  $('message-input').disabled = !peers && ready;
  $('compose').lastElementChild.disabled = !online || !peers;
  if (!friend) return;
  const note = $('compose-status');
  if (!ready) note.textContent = 'Reconnecting to Relay…';
  else if (!online) note.textContent = 'Your friend is offline.';
  else if (!peers) note.textContent = 'WebRTC is unavailable in this browser.';
  else if (status === 'failed') {
    const retry = button('Retry', 'retry', () => peers.ensure(friend.id, true));
    note.replaceChildren(document.createTextNode('Peer connection failed.'), retry);
  } else if (status === 'ready') note.replaceChildren();
  else note.textContent = 'Opening a private connection…';
}

function history(id) {
  if (!messages.has(id)) {
    const previous = read(`relay.messages.v1.${identity?.id}.${id}`);
    messages.set(id, Array.isArray(previous) ? previous : []);
  }
  return messages.get(id);
}

function persist(id) {
  const items = history(id);
  if (items.length > 160) items.splice(0, items.length - 160);
  if (!store(`relay.messages.v1.${identity.id}.${id}`, items) && !persist.warned) {
    persist.warned = true;
    toast('Your browser couldn’t save message history.');
  }
  if (selected === id) renderHistory();
}

function renderHistory(forceBottom = false) {
  const view = $('conversation');
  const atBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 70;
  const items = selected ? history(selected) : [];
  $('thread-empty').hidden = items.length > 0;
  const log = $('messages');
  const fragment = document.createDocumentFragment();
  for (const item of items) {
    const message = node('div', item.mine ? 'message mine' : 'message');
    const stamp = time.format(item.at);
    const label = item.mine ? `${stamp} · ${item.delivered ? 'Delivered' : 'Awaiting delivery'}` : stamp;
    message.append(node('div', 'bubble', item.text), node('small', '', label));
    fragment.append(message);
  }
  log.replaceChildren(fragment);
  if (atBottom || forceBottom) view.scrollTop = view.scrollHeight;
}

function receivedText(id, payload) {
  const items = history(id);
  if (items.some(item => item.id === payload.id)) return;
  items.push({ id: payload.id, text: payload.text, mine: false, at: Date.now() });
  persist(id);
  if (id !== selected) toast(`New message from ${id}`);
}

function acknowledgedText(id, messageId) {
  const entry = history(id).find(item => item.id === messageId && item.mine);
  inFlight.get(id)?.delete(messageId);
  if (entry && !entry.delivered) {
    entry.delivered = true;
    persist(id);
    flush(id);
  }
}

function flush(id) {
  if (peers?.status(id) !== 'ready') return;
  const sending = inFlight.get(id) ?? new Set();
  inFlight.set(id, sending);
  for (const item of history(id)) {
    if (!item.mine || item.delivered || sending.has(item.id)) continue;
    if (sending.size >= 24 || !peers.text(id, item)) break;
    sending.add(item.id);
  }
}

function peerChanged(id) {
  const status = peers?.status(id);
  if (status === 'ready') flush(id);
  else inFlight.delete(id);
  if (id === selected) renderConversation();
  if (call?.peer === id) {
    if (call.state === 'active') {
      const activeCall = call;
      void peers?.setTracks(id, tracks).catch(() => {
        if (call === activeCall && peers?.status(id) === 'ready') toast('A media track could not be connected.');
      });
    }
    renderCall();
  }
}

function onCall(data) {
  if (data.state === 'ringing') {
    call = { ...data, remote: {} };
    if (data.outgoing || !selected) select(data.peer);
    void peers?.ensure(data.peer);
  } else if (data.state === 'active' && call?.id === data.id) {
    call.state = 'active';
    select(data.peer);
    void peers?.ensure(data.peer);
  } else if (call?.id === data.id) {
    stopCall();
    if (data.state === 'declined' && data.endedBy !== identity.id) toast('Call declined.');
    if (data.state === 'missed') toast('No answer.');
    if (data.state === 'disconnected') toast('Call ended because a connection was lost.');
  }
  renderCall();
  renderConversation();
}

function stopCall() {
  const previous = call;
  call = null;
  for (const slot of slots) {
    tracks[slot]?.stop();
    delete tracks[slot];
  }
  capture.clear();
  if (previous) void peers?.setTracks(previous.peer, tracks).catch(() => {});
  renderCall();
}

function mediaElement(id, track) {
  const element = $(id);
  if (element.srcObject?.getTracks()[0] === track) return;
  element.srcObject = track ? new MediaStream([track]) : null;
  if (!track && id === 'peer-audio') $('play-audio').hidden = true;
  if (track) element.play().catch(() => {
    if (id === 'peer-audio' && element.srcObject?.getTracks()[0] === track) $('play-audio').hidden = false;
  });
}

function renderCall() {
  const active = call?.state === 'active';
  const ringing = call?.state === 'ringing';
  $('call-area').hidden = !call;
  $('ring-actions').hidden = !ringing || call.outgoing;
  $('tiles').hidden = !active;
  const status = call ? peers?.status(call.peer) : null;
  $('call-label').textContent = call ? (active ? `Call with ${call.peer}` : `${call.outgoing ? 'Calling' : 'Incoming call from'} ${call.peer}`) : '';
  const note = $('call-status');
  note.textContent = ringing ? 'Ringing' : status === 'ready' ? 'Connected' : status === 'failed' ? 'Connection failed' : 'Connecting…';
  if (active && status === 'failed') note.append(button('Retry', 'retry', () => peers?.ensure(call.peer, true)));
  $('control-caption').textContent = ringing ? 'Ringing…' : active ? (status === 'ready' ? 'Connected' : 'Connecting…') : 'No active call';
  const remote = active ? call.remote : {};
  const [theirMic, theirCamera, theirScreen] = active ? (peers?.receivers(call.peer) ?? []) : [];
  mediaElement('peer-audio', remote.mic && theirMic);
  mediaElement('peer-video', remote.camera && theirCamera);
  mediaElement('peer-screen', remote.screen && theirScreen);
  mediaElement('local-video', tracks.camera);
  mediaElement('local-screen', tracks.screen);
  $('peer-video').hidden = !(remote.camera && theirCamera);
  $('peer-fallback').hidden = !$('peer-video').hidden;
  $('local-video').hidden = !tracks.camera;
  $('local-fallback').hidden = !$('local-video').hidden;
  $('peer-screen-tile').hidden = !(remote.screen && theirScreen);
  $('local-screen-tile').hidden = !tracks.screen;
  $('local-label').textContent = `You · Mic ${tracks.mic ? 'on' : 'off'} · Camera ${tracks.camera ? 'on' : 'off'}`;
  $('peer-label').textContent = `Friend · Mic ${remote.mic ? 'on' : 'off'} · Camera ${remote.camera ? 'on' : 'off'}`;
  for (const [slot, id, label] of [['mic', 'microphone', 'microphone'], ['camera', 'camera', 'camera'], ['screen', 'screen', 'screen sharing']]) {
    const control = $(id);
    const enabled = Boolean(tracks[slot]);
    control.disabled = !active || !peers || capture.has(slot);
    control.setAttribute('aria-pressed', String(enabled));
    control.setAttribute('aria-label', slot === 'screen' ? (enabled ? 'Stop sharing screen' : 'Share screen') : `Turn ${enabled ? 'off' : 'on'} ${label}`);
    control.title = control.getAttribute('aria-label');
    if (slot !== 'screen') icon(control.firstElementChild, enabled ? slot : `${slot}-off`);
    if (slot === 'screen') control.lastElementChild.textContent = enabled ? 'Stop sharing' : 'Share screen';
  }
  $('end-call').disabled = !call;
  $('end-call').lastElementChild.textContent = ringing ? 'Cancel call' : 'End call';
}

async function syncMedia(activeCall) {
  if (call !== activeCall || !call || call.state !== 'active') return;
  await peers?.setTracks(call.peer, tracks);
  if (call !== activeCall) return;
  send({
    type: 'media-state', target: call.peer, callId: call.id,
    mic: Boolean(tracks.mic), camera: Boolean(tracks.camera), screen: Boolean(tracks.screen),
  });
  renderCall();
}

function stopTrack(slot) {
  tracks[slot]?.stop();
  delete tracks[slot];
  renderCall();
  void syncMedia(call).catch(() => toast('Couldn’t update the media connection.'));
}

async function toggleTrack(slot) {
  if (call?.state !== 'active' || capture.has(slot)) return;
  if (tracks[slot]) {
    stopTrack(slot);
    return;
  }
  const activeCall = call;
  const label = slot === 'mic' ? 'Microphone' : slot === 'camera' ? 'Camera' : 'Screen sharing';
  const devices = navigator.mediaDevices;
  if (slot === 'screen' ? !devices?.getDisplayMedia : !devices?.getUserMedia) {
    toast(`${label} is unavailable in this browser.`);
    return;
  }
  capture.set(slot, activeCall);
  renderCall();
  let stream;
  try {
    if (slot === 'screen') stream = await devices.getDisplayMedia({ video: true, audio: false });
    else if (slot === 'mic') stream = await devices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    else stream = await devices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 360 }, facingMode: 'user' } });
    if (call !== activeCall) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    const [track, ...extra] = stream.getTracks();
    extra.forEach(item => item.stop());
    if (!track) throw new Error('No track received.');
    tracks[slot] = track;
    track.addEventListener('ended', () => { if (tracks[slot] === track) stopTrack(slot); }, { once: true });
    await syncMedia(activeCall);
  } catch (error) {
    if (call !== activeCall) return;
    if (tracks[slot]?.id === stream?.getTracks()[0]?.id && tracks[slot]) stopTrack(slot);
    if (error.name === 'NotAllowedError' || error.name === 'AbortError') toast(`${label} permission was declined or cancelled.`);
    else if (error.name === 'NotFoundError') toast(`No ${label.toLowerCase()} device was found.`);
    else toast(`${label} could not start. Check your browser and device settings.`);
  } finally {
    if (capture.get(slot) === activeCall) capture.delete(slot);
    renderCall();
  }
}

async function copyId() {
  if (!identity) return;
  try {
    await navigator.clipboard.writeText(identity.id);
    toast('Personal ID copied.');
  } catch {
    const range = document.createRange();
    range.selectNodeContents($('personal-id'));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    toast('Your ID is selected. Use your browser’s copy command.');
  }
}

function openAdd() {
  closeDrawer();
  $('add-error').hidden = true;
  $('add-form').reset();
  $('add-dialog').showModal();
  $('friend-id').focus();
}

function manage(id) {
  if (!id) return;
  managed = id;
  $('manage-id').textContent = id;
  $('remove-contact').lastChild.textContent = requests.has(id) ? ' Decline' : ' Disconnect';
  $('report-form').reset();
  $('report-form').hidden = true;
  $('contact-dialog').showModal();
}

$('compose').addEventListener('submit', event => {
  event.preventDefault();
  const field = $('message-input');
  const text = field.value.trim();
  if (!ready || !friends.get(selected)?.online || !peers || !text || text.length > MAX_TEXT) return;
  const items = history(selected);
  if (items.filter(item => item.mine && !item.delivered).length >= 24) {
    toast('Wait for your earlier messages to be delivered.');
    return;
  }
  items.push({ id: crypto.randomUUID(), text, mine: true, at: Date.now() });
  field.value = '';
  persist(selected);
  renderHistory(true);
  if (peers.status(selected) === 'failed') void peers.ensure(selected, true);
  else void peers.ensure(selected);
  flush(selected);
});

for (const id of ['copy-id', 'welcome-copy']) $(id).addEventListener('click', copyId);
for (const id of ['add-friend', 'welcome-add']) $(id).addEventListener('click', openAdd);
for (const close of document.querySelectorAll('[data-close]')) close.addEventListener('click', () => close.closest('dialog').close());
$('add-form').addEventListener('submit', event => {
  event.preventDefault();
  const target = normalizeId($('friend-id').value);
  $('add-error').hidden = true;
  void act($('send-request'), async () => {
    if (!target || target === identity?.id) throw new Error('Enter a valid ID belonging to someone else.');
    await request('invite', target);
    $('add-dialog').close();
    toast('Connection request sent.');
  }, error => {
    $('add-error').textContent = error.message;
    $('add-error').hidden = false;
  });
});
$('contact-options').addEventListener('click', () => manage(selected));
$('remove-contact').addEventListener('click', event => act(event.currentTarget, async () => {
  await request('remove', managed);
  $('contact-dialog').close();
  toast('Connection removed.');
}));
$('block-contact').addEventListener('click', event => act(event.currentTarget, async () => {
  await request('block', managed);
  $('contact-dialog').close();
  toast('Contact blocked.');
}));
$('report-contact').addEventListener('click', () => {
  $('report-form').hidden = false;
  $('report-reason').focus();
});
$('report-form').addEventListener('submit', event => {
  event.preventDefault();
  void act(event.submitter, async () => {
    await request('report', managed, { reason: $('report-reason').value });
    $('contact-dialog').close();
    toast('Report submitted to this site’s operator.');
  });
});
$('mobile-friends').addEventListener('click', () => {
  if ($('sidebar').classList.contains('open')) closeDrawer();
  else {
    drawer(true);
    $('add-friend').focus();
  }
});
$('backdrop').addEventListener('click', closeDrawer);
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !document.querySelector('dialog[open]')) closeDrawer(); });
matchMedia('(max-width: 650px)').addEventListener('change', event => { if (!event.matches) drawer(false); });
$('start-call').addEventListener('click', event => act(event.currentTarget, () => request('call-start', selected)));
for (const [id, accept] of [['accept-call', true], ['decline-call', false]]) {
  $(id).addEventListener('click', event => {
    if (call) void act(event.currentTarget, () => request('call-answer', call.peer, { callId: call.id, accept }));
  });
}
$('end-call').addEventListener('click', () => {
  const previous = call;
  if (!previous) return;
  stopCall();
  renderConversation();
  void request('call-end', previous.peer, { callId: previous.id }).catch(error => toast(error.message));
});
$('microphone').addEventListener('click', () => toggleTrack('mic'));
$('camera').addEventListener('click', () => toggleTrack('camera'));
$('screen').addEventListener('click', () => toggleTrack('screen'));
$('play-audio').addEventListener('click', async () => {
  try { await $('peer-audio').play(); $('play-audio').hidden = true; }
  catch { toast('Call audio could not start.'); }
});
window.addEventListener('online', () => { clearTimeout(reconnectTimer); connect(); });
window.addEventListener('pagehide', () => {
  stopCall();
  peers?.closeAll();
  socket?.close();
});
window.addEventListener('pageshow', event => { if (event.persisted) connect(); });
setInterval(() => {
  if (!ready || socket?.readyState !== WebSocket.OPEN) return;
  if (Date.now() - lastHeartbeat > 65_000) socket.close();
  else socket.send('ping');
}, 25_000);

if (identity) {
  $('personal-id').textContent = identity.id;
  $('copy-id').disabled = $('welcome-copy').disabled = false;
}
renderCall();
connect();
