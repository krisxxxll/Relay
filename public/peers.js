import { isUuid, MAX_TEXT } from './protocol.js';

const slots = ['mic', 'camera', 'screen'];
const kinds = ['audio', 'video', 'video'];
const waitTime = 16_000;

export class Peers {
  constructor({ self, send, changed, received, acknowledged, allowed, ice }) {
    Object.assign(this, { self, send, changed, received, acknowledged, allowed, ice });
    this.links = new Map();
    this.queues = new Map();
  }

  status(id) {
    const link = this.links.get(id);
    if (!link) return 'idle';
    if (link.failed) return 'failed';
    return link.channel?.readyState === 'open' && link.pc?.connectionState === 'connected' ? 'ready' : 'connecting';
  }

  async ensure(id, retry = false) {
    if (!this.allowed(id)) return;
    const status = this.status(id);
    if (!retry && status !== 'idle') return;
    this.close(id);
    if (this.self < id) {
      try { await this.offer(id); } catch { this.fail(this.links.get(id)); }
    } else {
      this.createWait(id);
      if (!this.send(id, { kind: 'wake' })) this.fail(this.links.get(id));
    }
  }

  createWait(id) {
    const link = { id, started: Date.now() };
    link.timeout = setTimeout(() => this.fail(link), waitTime);
    this.links.set(id, link);
    this.changed(id);
    return link;
  }

  create(id, epoch) {
    const link = this.createWait(id);
    link.epoch = epoch;
    link.pendingIce = [];
    link.remoteIce = [];
    const pc = new RTCPeerConnection({ iceServers: this.ice });
    link.pc = pc;
    pc.onicecandidate = ({ candidate }) => {
      if (!candidate || !this.current(link)) return;
      const data = { kind: 'ice', epoch, candidate: candidate.toJSON() };
      if (link.sentDescription) this.send(id, data);
      else link.pendingIce.push(data);
    };
    pc.onconnectionstatechange = () => {
      if (!this.current(link)) return;
      if (pc.connectionState === 'failed') {
        this.fail(link);
      } else if (pc.connectionState === 'disconnected') {
        clearTimeout(link.timeout);
        link.timeout = setTimeout(() => this.fail(link), 7000);
      } else if (pc.connectionState === 'connected' && link.channel?.readyState === 'open') {
        clearTimeout(link.timeout);
      }
      this.changed(id);
    };
    pc.ontrack = ({ track }) => {
      track.onunmute = () => this.current(link) && this.changed(id);
    };
    return link;
  }

  current(link) {
    return link && this.links.get(link.id) === link && !link.failed && this.allowed(link.id);
  }

  async offer(id) {
    const link = this.create(id, crypto.randomUUID());
    link.transceivers = kinds.map(kind => link.pc.addTransceiver(kind, { direction: 'sendrecv' }));
    this.attachChannel(link, link.pc.createDataChannel('relay-text'));
    await link.pc.setLocalDescription(await link.pc.createOffer());
    this.sendDescription(link);
    this.changed(id);
  }

  sendDescription(link) {
    if (!this.current(link)) return;
    const { type, sdp } = link.pc.localDescription;
    if (!this.send(link.id, { kind: type, epoch: link.epoch, description: sdp })) {
      this.fail(link);
      return;
    }
    link.sentDescription = true;
    for (const candidate of link.pendingIce.splice(0)) this.send(link.id, candidate);
  }

  async receive(message) {
    const id = message.from;
    // Applying descriptions asynchronously must not let ICE candidates overtake them.
    const work = (this.queues.get(id) ?? Promise.resolve()).then(() => this.applySignal(message));
    this.queues.set(id, work);
    try { await work; } catch { this.fail(this.links.get(id)); }
    finally { if (this.queues.get(id) === work) this.queues.delete(id); }
  }

  async applySignal(message) {
    const { from: id, kind, epoch, description, candidate } = message;
    if (!this.allowed(id)) return;
    let link = this.links.get(id);
    if (kind === 'wake' && this.self < id) {
      if (link && !link.failed && this.status(id) === 'connecting' && Date.now() - link.started < waitTime - 1000) return;
      await this.ensure(id, true);
      return;
    }
    if (kind === 'offer' && this.self > id) {
      this.close(id);
      link = this.create(id, epoch);
      link.pc.ondatachannel = ({ channel }) => {
        if (channel.label === 'relay-text' && !link.channel) this.attachChannel(link, channel);
        else channel.close();
      };
      await link.pc.setRemoteDescription({ type: 'offer', sdp: description });
      if (!this.current(link)) return;
      link.transceivers = link.pc.getTransceivers();
      if (link.transceivers.length !== kinds.length ||
          link.transceivers.some((transceiver, i) => transceiver.receiver.track.kind !== kinds[i])) {
        this.fail(link);
        return;
      }
      for (const transceiver of link.transceivers) transceiver.direction = 'sendrecv';
      await link.pc.setLocalDescription(await link.pc.createAnswer());
      this.sendDescription(link);
      this.changed(id);
      return;
    }
    if (!this.current(link) || link.epoch !== epoch) return;
    if (kind === 'answer' && this.self < id && link.pc.signalingState === 'have-local-offer') {
      await link.pc.setRemoteDescription({ type: 'answer', sdp: description });
      for (const queued of link.remoteIce.splice(0)) await this.addIce(link, queued);
      this.changed(id);
    }
    if (kind === 'ice') {
      if (link.pc.remoteDescription) await this.addIce(link, candidate);
      else if (link.remoteIce.length < 100) link.remoteIce.push(candidate);
    }
  }

  async addIce(link, candidate) {
    if (this.current(link)) {
      try { await link.pc.addIceCandidate(candidate); } catch {}
    }
  }

  attachChannel(link, channel) {
    link.channel = channel;
    channel.onopen = () => {
      if (!this.current(link)) return;
      if (link.pc.connectionState === 'connected') clearTimeout(link.timeout);
      this.changed(link.id);
    };
    channel.onclose = () => this.fail(link);
    channel.onerror = () => this.fail(link);
    channel.onmessage = event => {
      if (!this.current(link) || typeof event.data !== 'string' || event.data.length > MAX_TEXT * 6 + 200) return;
      let payload;
      try { payload = JSON.parse(event.data); } catch { return; }
      if (!isUuid(payload?.id)) return;
      if (payload.type === 'ack') this.acknowledged(link.id, payload.id);
      if (payload.type === 'chat' && typeof payload.text === 'string' && payload.text.length <= MAX_TEXT && payload.text.trim()) {
        this.received(link.id, payload);
        try { channel.send(JSON.stringify({ type: 'ack', id: payload.id })); } catch {}
      }
    };
  }

  text(id, message) {
    const link = this.links.get(id);
    if (this.status(id) !== 'ready' || !this.current(link) || link.channel.bufferedAmount > 512_000) return false;
    try {
      link.channel.send(JSON.stringify({ type: 'chat', id: message.id, text: message.text }));
      return true;
    } catch { return false; }
  }

  async setTracks(id, sources) {
    const link = this.links.get(id);
    if (!this.current(link) || !link.transceivers || !link.pc.remoteDescription) return;
    // Each active call supplies at most one source for each pre-negotiated sender.
    await Promise.all(link.transceivers.map((transceiver, index) => {
      const track = sources[slots[index]] ?? null;
      return transceiver.sender.track === track ? undefined : transceiver.sender.replaceTrack(track);
    }));
  }

  receivers(id) {
    return this.links.get(id)?.transceivers?.map(transceiver => transceiver.receiver.track) ?? [];
  }

  fail(link) {
    if (!this.current(link)) return;
    this.close(link.id, false);
    this.links.set(link.id, { id: link.id, failed: true });
    this.changed(link.id);
  }

  close(id, notify = false) {
    const link = this.links.get(id);
    if (!link) return;
    this.links.delete(id);
    clearTimeout(link.timeout);
    link.channel?.close();
    link.pc?.close();
    if (notify) this.changed(id);
  }

  closeAll() {
    for (const id of this.links.keys()) this.close(id);
  }
}
