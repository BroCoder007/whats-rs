/**
 * Calls through baileys-voip: one CallManager per Baileys socket, turned into
 * the bridge's call contract. The manager owns signaling and the media engine;
 * MediaSession moves audio/video to the desktop's devices.
 */
import { createCallManager } from 'baileys-voip';
import type { Call as VoipCall, CallEndReason, CallManager, GroupCallRoster } from 'baileys-voip';
import { log } from './log.ts';
import { MediaSession, planMedia, resolveCallDevice } from './media.ts';
import type { FrameSource, InputSpec, MediaPlan } from './media.ts';
import type { CallDeviceChoices, CallDeviceKind, CallInfo, CallPhase, LiveEvent } from './protocol.ts';

/** What CallCenter needs from baileys-voip's CallManager. */
export interface CallManagerLike {
  on(event: string, listener: (...args: any[]) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
  place(jid: string, options?: { video?: boolean; fps?: number }): Promise<VoipCall>;
  placeGroupCall(targets: string[] | string, options?: { video?: boolean; fps?: number; group?: string }): Promise<VoipCall>;
  joinCallLink(link: string, options?: { video?: boolean; fps?: number; media?: 'audio' | 'video' }): Promise<VoipCall>;
  destroy(): Promise<void>;
}

/** What CallCenter needs from an incoming offer. */
export interface IncomingLike {
  id: string;
  from: string;
  caller: string;
  callerPn?: string;
  name?: string;
  isVideo: boolean;
  isGroup: boolean;
  groupJid?: string;
  accept(options?: { video?: boolean; fps?: number }): Promise<VoipCall>;
  reject(): Promise<void>;
}

/** What CallCenter needs from a media session. */
export interface MediaLike {
  startAudio(): void;
  enableVideo(): void | Promise<void>;
  disableVideo(): void;
  watchRemoteVideo(): void;
  stopRemoteVideo?(jid?: string): void;
  setSpeakerMuted(muted: boolean): void;
  setDevice(kind: CallDeviceKind, route: InputSpec | undefined): void | Promise<void>;
  destroy(): void;
}

export interface CallCenterOptions {
  emit: (event: LiveEvent) => void;
  /** Maps a jid to the canonical chat id the app uses. */
  id: (jid: string) => string;
  owns?: (jid: string) => boolean;
  /** Checks tools and devices before placing or answering. */
  prepare?: (video: boolean, devices?: CallDeviceChoices) => Promise<MediaPlan>;
  findDevice?: typeof resolveCallDevice;
  media?: (call: VoipCall, plan: MediaPlan, onFrame: (jpeg: Buffer, source: FrameSource, sender?: string) => void,
    onProblem: (what: string, error?: unknown) => void, stopped: (sender?: string) => void,
    canWatch: (sender: string) => boolean) => MediaLike;
  now?: () => number;
}

interface Pending {
  offer: IncomingLike;
  info: CallInfo;
}

interface Tracked {
  call: VoipCall;
  info: CallInfo;
  media?: MediaLike;
  videoStopped: boolean;
  /** We asked the other side to upgrade to video (startVideo) and they have not answered yet. */
  pendingUpgrade: boolean;
  mediaChange: Promise<unknown>;
}

function phaseOf(status: string): CallPhase {
  if (status === 'offering') return 'offering';
  if (status === 'ringing') return 'ringing';
  if (status === 'active') return 'active';
  if (status === 'waiting') return 'waiting';
  if (status === 'connecting') return 'connecting';
  return 'ended';
}

function peerReason(reason: string | undefined): string {
  if (reason === 'declined') return 'remote_declined';
  if (reason === 'timeout') return 'no_answer';
  if (reason === 'busy') return 'busy';
  return 'remote';
}

function endReason(reason: CallEndReason | undefined): string {
  if (!reason) return 'remote';
  if (reason.by === 'local') return 'local';
  if (reason.by === 'peer') return peerReason(reason.reason);
  if (reason.by === 'media') return 'media';
  return 'connection';
}

function endDetail(reason: CallEndReason | undefined): string | undefined {
  if (!reason || reason.by !== 'media') return undefined;
  return [reason.reason, reason.detail].filter(Boolean).join(': ') || undefined;
}

/**
 * The desktop mirrors this message to translate and show it. Keep it in sync
 * with `CALL_CONNECTION_FAILED` in desktop/src/calls.rs.
 */
export const CALL_CONNECTION_FAILED = "The call's connection failed. Check your internet connection and try again.";

/**
 * A 427 refusal is WhatsApp withholding computer-started group calls for this
 * account, not a network fault (WhiskeySockets/Baileys#3073). The desktop
 * mirrors this message as `GROUP_CALLS_NEED_CALL_LINK`.
 */
export const GROUP_CALLS_NEED_CALL_LINK = "WhatsApp hasn't turned on group calls from a computer for your account yet. Ask someone in the group to share a call link to join here, or call from your phone.";

const MEDIA_FAILURE = /(mediaSetupFailed|relayAllocateTimedOut|relayAllocateFailed|relayReconnectTimedOut)\b(?:\s*\(([\s\S]*)\))?/i;
const MEDIA_SETUP_PHRASES = /relay transport did not connect|relay transport connect failed|relay connect failed|relay setup failed|media session setup failed|group media setup failed|call setup failed|relay reconnect timed out|relay allocation (?:timed out|failed)|(?:^|:\s*)(?:setup_failed|relay_disconnected)\b/i;

interface MediaFailure {
  /** The engine's event name, safe for logs. */
  code: string;
  /** User-facing guidance; never upstream detail. */
  message: string;
  /** Sanitized diagnostic for the log line. */
  log: string;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object') {
    const value = error as { reason?: unknown; detail?: unknown; message?: unknown };
    if (typeof value.message === 'string') return value.message;
    return [value.reason, value.detail].filter(item => typeof item === 'string' && item).join(': ');
  }
  return error == null ? '' : String(error);
}

/** Keeps only a bounded, plain reason with no JIDs, URLs, tokens or phone numbers. */
function safeMediaDetail(text: string): string | undefined {
  const clean = text.replace(/[\s]+/g, ' ').trim().slice(0, 140);
  if (!clean) return undefined;
  if (/@|:\/\/|www\.|[A-Za-z0-9_+/=-]{24,}|(?:\d[\s().-]*){6,}|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b|\b(?:token|secret|password|passwd|bearer|authorization|api[_-]?key)\b|[A-Za-z]:[\\/]|[\p{Cc}\p{Cf}]/iu.test(clean)) {
    return undefined;
  }
  return clean;
}

/**
 * Recognizes the relay/media setup failures baileys-voip reports (#3212):
 * `mediaSetupFailed`, `relayAllocateTimedOut`, `relayAllocateFailed` and
 * `relayReconnectTimedOut`. The transport/timeout fix itself is upstream/network.
 */
function mediaFailure(error: unknown): MediaFailure | undefined {
  const text = errorText(error);
  if (!text) return undefined;
  const named = MEDIA_FAILURE.exec(text);
  if (named) {
    const code = named[1]!;
    const detail = safeMediaDetail(named[2] ?? '');
    return {
      code,
      message: CALL_CONNECTION_FAILED,
      log: detail ? `${code}: ${detail}` : code,
    };
  }
  if (MEDIA_SETUP_PHRASES.test(text)) {
    const reason = text.replace(/^.*?:\s*call media failed:\s*/i, '').trim();
    const detail = safeMediaDetail(reason);
    return {
      code: 'mediaSetupFailed',
      message: CALL_CONNECTION_FAILED,
      log: detail ? `mediaSetupFailed: ${detail}` : 'mediaSetupFailed',
    };
  }
  return undefined;
}

function statusCode(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const candidate = error as Error & { code?: unknown; statusCode?: unknown; output?: { statusCode?: unknown } };
  for (const value of [candidate.code, candidate.statusCode, candidate.output?.statusCode]) {
    if (typeof value === 'number' && Number.isInteger(value)) return value;
  }
  return undefined;
}

/** WhatsApp refuses a computer-started group offer with error 427 when the account/server gate is off. */
function isGroupOffer427(error: unknown, group: boolean): boolean {
  if (!group) return false;
  const message = errorText(error);
  if (statusCode(error) === 427) return true;
  return /\boffer rejected with error 427\b/i.test(message)
    || /\bgroup offer rejected with error 427\b/i.test(message)
    || /\bgroup call not enabled\b/i.test(message)
    || /\bmissing group-call integer attribute\b/i.test(message)
    || (/\b427\b/.test(message) && /group|offer|reject/i.test(message));
}

function callError(error: unknown, fallback: string, group = false): Error {
  const message = errorText(error);
  const media = mediaFailure(error);
  if (media) {
    log('warn', 'call media setup failed', new Error(media.log));
    return new Error(media.message);
  }
  if (isGroupOffer427(error, group)) {
    log('warn', 'group call refused', new Error('error 427'));
    return new Error(GROUP_CALLS_NEED_CALL_LINK);
  }
  if (/ffmpeg|ffplay|microphone|camera|already in a call|no longer ringing|already ended/i.test(message)) {
    return error instanceof Error ? error : new Error(message);
  }
  if (/No devices to key|No devices could be keyed|missing.*identity/i.test(message)) {
    return new Error('This contact cannot take a WhatsApp call right now.');
  }
  if (/not-authorized|forbidden|401|403/i.test(message)) {
    return new Error('WhatsApp did not allow this call.');
  }
  log('warn', fallback, error);
  return new Error(fallback);
}

function linkWantsVideo(link: string): boolean {
  return /^https:\/\/(?:call(?:\.[a-z0-9.-]+)?\.whatsapp\.com|web\.whatsapp\.com\/call)\/video\//i.test(link.trim());
}

export class CallCenter {
  #manager: CallManagerLike;
  #emit: (event: LiveEvent) => void;
  #id: (jid: string) => string;
  #owns: (jid: string) => boolean;
  #prepare: NonNullable<CallCenterOptions['prepare']>;
  #findDevice: typeof resolveCallDevice;
  #makeMedia: NonNullable<CallCenterOptions['media']>;
  #now: () => number;
  #offers = new Map<string, Pending>();
  #calls = new Map<string, Tracked>();
  /** Offers whose accept() is in flight, and the ones the app hung up meanwhile. */
  #accepting = new Set<string>();
  #abandoned = new Set<string>();
  /** An outgoing place()/joinLink() is in flight before its call is tracked. */
  #starting = false;
  #destroyed = false;

  constructor(manager: CallManagerLike, options: CallCenterOptions) {
    this.#manager = manager;
    this.#emit = options.emit;
    this.#id = options.id;
    this.#owns = options.owns ?? (() => false);
    this.#prepare = options.prepare ?? planMedia;
    this.#findDevice = options.findDevice ?? resolveCallDevice;
    this.#makeMedia = options.media ?? ((call, plan, onFrame, onProblem, onRemoteStopped, canWatch) =>
      new MediaSession({ call, plan, onFrame, onProblem, onRemoteStopped, canWatch }));
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1000));

    manager.on('incoming', (offer: IncomingLike) => this.#incoming(offer));
    manager.on('missed', (callId: string, reason: string, info: { from: string; timestamp?: number }) => this.#missed(callId, reason, info));
    manager.on('endedElsewhere', (callId: string, outcome: string) => this.#endedElsewhere(callId, outcome));
    manager.on('error', (error: unknown) => log('warn', 'call manager', error));
  }

  // --- incoming and call manager notices ------------------------------------

  #incoming(offer: IncomingLike) {
    if (this.#destroyed) {
      void offer.reject().catch(error => log('warn', 'rejecting call after shutdown', error));
      return;
    }
    if (this.#calls.size || this.#offers.size || this.#starting) {
      // One call at a time, like the app's call screen. Declining here also signals busy to the caller.
      void offer.reject().catch(error => log('warn', 'rejecting call while busy', error));
      return;
    }
    const raw = offer.isGroup && offer.groupJid ? offer.groupJid : (offer.callerPn ?? offer.caller);
    const chat = raw ? this.#id(raw) : undefined;
    const info: CallInfo = {
      id: offer.id,
      ...(chat ? { chat } : {}),
      direction: 'incoming',
      group: offer.isGroup,
      video: offer.isVideo,
      videoOn: false,
      muted: false,
      phase: 'ringing',
      ...(offer.isGroup && offer.caller ? { caller: this.#id(offer.callerPn || offer.caller) } : {}),
      ...(offer.name ? { name: offer.name } : {}),
    };
    this.#offers.set(offer.id, { offer, info });
    this.#emit({ event: 'call', call: { ...info } });
  }

  #missed(callId: string, reason: string, info: { from: string; timestamp?: number }) {
    const pending = this.#offers.get(callId);
    if (pending) {
      this.#offers.delete(callId);
      this.#emitEnded(pending.info, 'missed', reason === 'offline' ? 'Missed while offline' : undefined);
      return;
    }
    if (this.#calls.has(callId)) return;
    // Offered while this device was offline: there was no ringing screen to update.
    const chat = info.from ? this.#id(info.from) : undefined;
    const ended: CallInfo = {
      id: callId,
      ...(chat ? { chat } : {}),
      direction: 'incoming',
      group: false,
      video: false,
      videoOn: false,
      muted: false,
      phase: 'ended',
      reason: 'missed',
      ...(reason === 'offline' ? { detail: 'Missed while offline' } : {}),
    };
    this.#emit({ event: 'call', call: ended });
  }

  #endedElsewhere(callId: string, outcome: string) {
    const pending = this.#offers.get(callId);
    if (pending) {
      this.#offers.delete(callId);
      this.#emitEnded(pending.info, outcome === 'accepted' ? 'answered_elsewhere' : 'declined_elsewhere');
      return;
    }
    const tracked = this.#calls.get(callId);
    if (tracked && tracked.info.phase !== 'ended') {
      tracked.info.phase = 'ended';
      tracked.info.videoOn = false;
      tracked.info.upgrade = false;
      tracked.info.reason = outcome === 'accepted' ? 'answered_elsewhere' : 'declined_elsewhere';
      this.#finish(tracked);
    }
  }

  // --- actions ---------------------------------------------------------------

  async place({ chat, video, devices }: { chat: string; video: boolean; devices?: CallDeviceChoices }): Promise<{ id: string }> {
    if (this.#destroyed) throw new Error('Calls are not available right now.');
    if (this.#calls.size || this.#offers.size || this.#starting) throw new Error('You are already in a call.');
    this.#starting = true;
    try {
      let plan: MediaPlan;
      try {
        plan = await this.#prepare(video, devices);
      } catch (error) {
        if (this.#destroyed) throw new Error('Calls are not available right now.');
        throw error;
      }
      if (this.#destroyed) throw new Error('Calls are not available right now.');
      if (this.#calls.size || this.#offers.size) throw new Error('You are already in a call.');
      const group = chat.endsWith('@g.us');
      let call: VoipCall;
      try {
        call = group
          ? await this.#manager.placeGroupCall(chat, { video })
          : await this.#manager.place(chat, { video });
      } catch (error) {
        if (this.#destroyed) throw new Error('Calls are not available right now.');
        throw callError(error, 'Could not start the call. Check your connection and try again.', group);
      }
      if (this.#destroyed || this.#calls.size || this.#offers.size) {
        const unavailable = this.#destroyed;
        await call.hangup().catch(error => log('warn', 'hanging up call placed during shutdown', error));
        if (unavailable) throw new Error('Calls are not available right now.');
        throw new Error('You are already in a call.');
      }
      const phase = phaseOf(call.status);
      const info: CallInfo = {
        id: call.id,
        chat,
        direction: 'outgoing',
        group: call.isGroup,
        video,
        videoOn: call.videoEnabled,
        muted: call.muted,
        ...(plan.devices ? { devices: plan.devices } : {}),
        phase,
        ...(phase === 'active' ? { since: this.#now() } : {}),
      };
      const tracked = this.#track(call, info);
      this.#emitCall(tracked);
      this.#startMedia(tracked, plan, video);
      return { id: call.id };
    } finally {
      this.#starting = false;
    }
  }

  /** Joins a WhatsApp call link. `video` sends our camera; the link itself decides audio vs video. */
  async joinLink({ link, video, devices }: { link: string; video: boolean; devices?: CallDeviceChoices }): Promise<{ id: string }> {
    if (this.#destroyed) throw new Error('Calls are not available right now.');
    if (this.#calls.size || this.#offers.size || this.#starting) throw new Error('You are already in a call.');
    const clean = link.trim();
    if (!clean) throw new Error('Paste a WhatsApp call link first.');
    this.#starting = true;
    try {
      let plan: MediaPlan;
      try {
        plan = await this.#prepare(video, devices);
      } catch (error) {
        if (this.#destroyed) throw new Error('Calls are not available right now.');
        throw error;
      }
      if (this.#destroyed) throw new Error('Calls are not available right now.');
      if (this.#calls.size || this.#offers.size) throw new Error('You are already in a call.');
      let call: VoipCall;
      try {
        call = await this.#manager.joinCallLink(clean, { video });
      } catch (error) {
        if (this.#destroyed) throw new Error('Calls are not available right now.');
        throw callError(error, 'Could not join the call link. Check that it is a valid WhatsApp call link and try again.');
      }
      if (this.#destroyed || this.#calls.size || this.#offers.size) {
        const unavailable = this.#destroyed;
        await call.hangup().catch(error => log('warn', 'hanging up call link joined during shutdown', error));
        if (unavailable) throw new Error('Calls are not available right now.');
        throw new Error('You are already in a call.');
      }
      const phase = phaseOf(call.status);
      const info: CallInfo = {
        id: call.id,
        direction: 'outgoing',
        group: true,
        video: linkWantsVideo(clean) || video,
        videoOn: call.videoEnabled,
        muted: call.muted,
        ...(plan.devices ? { devices: plan.devices } : {}),
        phase,
        name: 'Call link',
        ...(phase === 'active' ? { since: this.#now() } : {}),
      };
      const tracked = this.#track(call, info);
      this.#emitCall(tracked);
      this.#startMedia(tracked, plan, video);
      return { id: call.id };
    } finally {
      this.#starting = false;
    }
  }

  async answer({ id, video, devices }: { id: string; video: boolean; devices?: CallDeviceChoices }): Promise<null> {
    const pending = this.#offers.get(id);
    if (!pending) throw new Error('This call is no longer ringing.');
    if (this.#accepting.has(id)) throw new Error('This call is already being answered.');
    const wantsVideo = video && pending.info.video;
    this.#accepting.add(id);
    this.#abandoned.delete(id);
    try {
      let plan: MediaPlan;
      try {
        plan = await this.#prepare(wantsVideo, devices);
      } catch (error) {
        if (this.#offers.get(id) === pending) this.#emitInfo(pending.info);
        throw error;
      }
      if (this.#offers.get(id) !== pending) throw new Error('This call is no longer ringing.');
      if (this.#abandoned.has(id) || this.#destroyed) {
        // Hung up (or shut down) while the devices were being checked: decline instead of answering.
        this.#offers.delete(id);
        await pending.offer.reject().catch(error => log('warn', 'declining abandoned call', error));
        this.#emitEnded(pending.info, 'local');
        return null;
      }
      let call: VoipCall;
      try {
        call = await pending.offer.accept({ video: wantsVideo });
      } catch (error) {
        this.#offers.delete(id);
        if (this.#abandoned.has(id) || this.#destroyed) {
          this.#emitEnded(pending.info, 'local');
          return null;
        }
        const failed = callError(error, 'Could not answer the call. Try again in a moment.');
        this.#emitEnded(pending.info, /no longer ringing/i.test(failed.message) ? 'missed' : 'error', failed.message);
        throw failed;
      }
      if (this.#abandoned.has(id) || this.#destroyed) {
        // Hang up as soon as the engine hands over the call, before any media starts.
        this.#offers.delete(id);
        await call.hangup().catch(error => log('warn', 'hanging up abandoned call', error));
        this.#emitEnded(pending.info, 'local');
        return null;
      }
      this.#offers.delete(id);
      const phase = phaseOf(call.status);
      const info: CallInfo = {
        ...pending.info,
        phase,
        videoOn: call.videoEnabled,
        muted: call.muted,
        ...(plan.devices ? { devices: plan.devices } : {}),
        upgrade: false,
        ...(phase === 'active' ? { since: this.#now() } : {}),
      };
      const tracked = this.#track(call, info);
      this.#emitCall(tracked);
      this.#startMedia(tracked, plan, wantsVideo);
      return null;
    } finally {
      this.#accepting.delete(id);
      this.#abandoned.delete(id);
    }
  }

  async decline({ id }: { id: string }): Promise<null> {
    const pending = this.#offers.get(id);
    if (!pending) throw new Error('This call is no longer ringing.');
    if (this.#accepting.has(id)) {
      // An accept is in flight; its continuation will see the flag and stop instead of starting media.
      this.#abandoned.add(id);
      return null;
    }
    this.#offers.delete(id);
    try {
      await pending.offer.reject();
    } catch (error) {
      const failed = callError(error, 'Could not decline the call. Try again in a moment.');
      this.#emitEnded(pending.info, 'error', failed.message);
      throw failed;
    }
    this.#emitEnded(pending.info, 'declined');
    return null;
  }

  async hangup({ id }: { id: string }): Promise<null> {
    if (this.#accepting.has(id)) {
      // Answered a moment ago but the engine is still setting up: stop as soon as it resolves.
      this.#abandoned.add(id);
      return null;
    }
    const tracked = this.#calls.get(id);
    if (!tracked) {
      if (this.#offers.has(id)) return this.decline({ id });
      throw new Error('This call has already ended.');
    }
    try {
      await tracked.call.hangup();
    } catch (error) {
      this.#emitCall(tracked);
      throw callError(error, 'Could not end the call. Try again in a moment.');
    }
    // The call's stateChange normally ends it; keep this for implementations that do not emit it.
    if (this.#calls.get(id) === tracked && tracked.info.phase !== 'ended') this.#changed(tracked);
    return null;
  }

  async mute({ id, muted }: { id: string; muted: boolean }): Promise<null> {
    const tracked = this.#requireCall(id);
    try {
      await tracked.call.setMuted(muted);
    } catch (error) {
      this.#emitCall(tracked);
      throw callError(error, 'Could not change mute. Try again in a moment.');
    }
    tracked.info.muted = tracked.call.muted;
    this.#emitCall(tracked);
    return null;
  }

  speakerMute({ id, muted }: { id: string; muted: boolean }): null {
    if (typeof muted !== 'boolean') throw new Error('Invalid speaker mute setting.');
    const tracked = this.#requireCall(id);
    if (!tracked.media) throw new Error('This call is not ready for audio playback yet.');
    tracked.media.setSpeakerMuted(muted);
    tracked.info.speakerMuted = muted;
    this.#emitCall(tracked);
    return null;
  }

  async device({ id, kind, device }: { id: string; kind: CallDeviceKind; device: string | null }): Promise<null> {
    const tracked = this.#requireCall(id);
    return this.#mediaChange(tracked, async () => {
      if (!tracked.media) throw new Error('This call is not ready for device changes yet.');
      const route = await this.#findDevice(kind, device);
      if (!tracked.media || this.#calls.get(id) !== tracked) throw new Error('This call has already ended.');
      await tracked.media.setDevice(kind, route);
      if (this.#calls.get(id) !== tracked) throw new Error('This call has already ended.');
      const previous = tracked.info.devices;
      const selected = previous?.selected ?? { microphone: null, speaker: null, camera: null };
      tracked.info.devices = {
        selected: { ...selected, [kind]: device },
        unavailable: previous?.unavailable.filter(missing => missing !== kind) ?? [],
      };
      this.#emitCall(tracked);
      return null;
    });
  }

  async video({ id, on }: { id: string; on: boolean }): Promise<null> {
    const tracked = this.#requireCall(id);
    return this.#mediaChange(tracked, () => this.#video(tracked, on));
  }

  #mediaChange<T>(tracked: Tracked, change: () => Promise<T>): Promise<T> {
    const next = tracked.mediaChange.then(() => {
      if (this.#requireCall(tracked.call.id) !== tracked) throw new Error('This call has already ended.');
      return change();
    });
    tracked.mediaChange = next.catch(() => {});
    return next;
  }

  async #video(tracked: Tracked, on: boolean): Promise<null> {
    const call = tracked.call;
    if (!on) {
      try {
        await call.stopVideo();
      } catch (error) {
        this.#emitCall(tracked);
        throw callError(error, 'Could not turn off the video. Try again in a moment.');
      }
      tracked.videoStopped = true;
      tracked.pendingUpgrade = false;
      tracked.info.videoOn = false;
      tracked.info.upgrade = false;
      tracked.media?.disableVideo();
      this.#emitCall(tracked);
      return null;
    }

    if (call.videoEnabled) {
      tracked.info.video = true;
      tracked.info.videoOn = true;
      tracked.info.upgrade = false;
      this.#emitCall(tracked);
      return null;
    }
    if (!tracked.media) throw new Error('This call is not ready for video yet.');
    try {
      await tracked.media.enableVideo();
      tracked.info.video = true;
      // A direct call can start receiving the other side's video as soon as it is upgraded.
      tracked.media.watchRemoteVideo();
      const asking = !tracked.info.upgrade && !tracked.videoStopped;
      if (tracked.info.upgrade) await call.acceptVideo();
      else if (tracked.videoStopped) await call.resumeVideo();
      else await call.startVideo();
      tracked.videoStopped = false;
      // startVideo asks the other side; if they decline, peerVideo undoes this.
      tracked.pendingUpgrade = asking;
      tracked.info.videoOn = call.videoEnabled;
      tracked.info.upgrade = false;
      this.#emitCall(tracked);
    } catch (error) {
      log('warn', 'turning on call video', error);
      try { tracked.media.disableVideo(); } catch {}
      this.#emitCall(tracked);
      throw callError(error, 'Could not turn on the camera. Try again in a moment.');
    }
    return null;
  }

  /** Hangs up everything and stops listening to the socket. */
  async destroy(): Promise<void> {
    if (this.#destroyed) return;
    this.#destroyed = true;
    const calls = [...this.#calls.values()];
    for (const tracked of calls) {
      try { tracked.media?.destroy(); } catch {}
      tracked.media = undefined;
    }
    await Promise.all(calls.map(async tracked => {
      try {
        await tracked.call.hangup();
      } catch (error) {
        log('warn', 'hanging up call during shutdown', error);
      }
    }));
    this.#calls.clear();
    this.#offers.clear();
    try { await this.#manager.destroy(); } catch (error) { log('warn', 'destroying call manager', error); }
  }

  // --- internals -------------------------------------------------------------

  #requireCall(id: string): Tracked {
    const tracked = this.#calls.get(id);
    if (!tracked || tracked.info.phase === 'ended') throw new Error('This call has already ended.');
    return tracked;
  }

  #track(call: VoipCall, info: CallInfo): Tracked {
    const tracked: Tracked = { call, info, videoStopped: false, pendingUpgrade: false, mediaChange: Promise.resolve() };
    this.#calls.set(call.id, tracked);
    call.on('stateChange', () => this.#changed(tracked));
    call.on('error', (error: unknown) => {
      if (this.#calls.get(call.id) !== tracked) return;
      const failure = mediaFailure(error);
      if (failure) {
        log('warn', 'call media setup failed', new Error(failure.log));
        this.#fail(tracked, 'media', failure.message);
        return;
      }
      if (isGroupOffer427(error, tracked.info.group)) {
        log('warn', 'group call refused', new Error('error 427'));
        this.#fail(tracked, 'error', GROUP_CALLS_NEED_CALL_LINK);
        return;
      }
      log('warn', 'call media', error);
    });
    call.on('videoUpgradeRequest', () => {
      if (this.#calls.get(call.id) !== tracked || tracked.info.phase === 'ended') return;
      if (tracked.info.videoOn) return;
      tracked.info.upgrade = true;
      this.#emitCall(tracked);
    });
    call.on('peerVideo', (state: string, jid?: string) => this.#peerVideo(tracked, state, jid));
    call.on('rosterUpdate', (roster: GroupCallRoster) => {
      if (this.#calls.get(call.id) !== tracked) return;
      this.#roster(tracked, roster);
      if (tracked.info.video) tracked.media?.watchRemoteVideo();
      this.#emitCall(tracked);
    });
    const roster = call.groupState?.snapshot;
    if (roster) this.#roster(tracked, roster);
    return tracked;
  }

  #roster(tracked: Tracked, roster: GroupCallRoster) {
    const info = tracked.info;
    const previous = new Map(info.participants?.map(person => [person.id, person]));
    const people = new Map<string, NonNullable<CallInfo['participants']>[number]>();
    info.group = true;
    if (roster.media === 'video') info.video = true;
    if (roster.callCreator) info.caller = this.#id(roster.callCreator);
    for (const person of roster.participants) {
      if (!person.jid || this.#owns(person.jid)) continue;
      const id = this.#id(person.jid);
      if (!id) continue;
      const joined = person.state === 'connected' || !!people.get(id)?.joined;
      people.set(id, { id, joined, video: joined && previous.get(id)?.video === true });
    }
    info.participants = [...people.values()];
  }

  /** The other side's video state changed: upgrade accepted/rejected, camera off, and so on. */
  #peerVideo(tracked: Tracked, state: string, jid?: string) {
    if (this.#calls.get(tracked.call.id) !== tracked) return;
    if (state === 'disabled' || state === 'stopped' || state === 'paused') {
      tracked.media?.stopRemoteVideo?.(jid);
      this.#remotePicture(tracked, false, jid);
    } else if (state === 'enabled') {
      tracked.media?.watchRemoteVideo();
    }
    // A plain "disabled" from the peer can just mean their camera is off while
    // they consider our upgrade request; only explicit refusal states cancel it.
    const refused = state === 'upgradeReject' || state === 'upgradeRejectByTimeout' || state === 'upgradeCancel'
      || state === 'upgradeCancelByTimeout' || state === 'error';
    const off = state === 'disabled' || state === 'stopped' || refused;
    let changed = false;
    if (off && tracked.info.upgrade) {
      tracked.info.upgrade = false;
      changed = true;
    }
    if (tracked.pendingUpgrade && refused) {
      // They declined (or timed out) our request to switch a voice call to video.
      tracked.pendingUpgrade = false;
      const call = tracked.call;
      if (call.videoEnabled) void call.stopVideo().catch(error => log('warn', 'stopping declined video', error));
      tracked.info.videoOn = false;
      try { tracked.media?.disableVideo(); } catch (error) { log('warn', 'stopping declined camera', error); }
      changed = true;
    } else if (tracked.pendingUpgrade && state !== 'disabled' && state !== 'stopped') {
      // Accepted (or the peer's video started): the camera stays on.
      tracked.pendingUpgrade = false;
    }
    if (changed) this.#emitCall(tracked);
    else this.#refreshVideo(tracked);
  }

  #refreshVideo(tracked: Tracked) {
    if (this.#calls.get(tracked.call.id) !== tracked) return;
    const call = tracked.call;
    const videoOn = call.videoEnabled;
    const upgrade = tracked.info.upgrade && !videoOn;
    if (videoOn === tracked.info.videoOn && upgrade === tracked.info.upgrade) return;
    tracked.info.videoOn = videoOn;
    tracked.info.upgrade = upgrade;
    this.#emitCall(tracked);
  }

  #startMedia(tracked: Tracked, plan: MediaPlan, video: boolean) {
    if (this.#destroyed) return;
    let media: MediaLike;
    try {
      media = this.#makeMedia(
        tracked.call,
        plan,
        (jpeg, source, sender) => {
          if (this.#destroyed || this.#calls.get(tracked.call.id) !== tracked) return;
          if (source === 'remote' && !this.#remotePicture(tracked, true, sender)) return;
          const from = source === 'remote' && sender ? this.#id(sender) : undefined;
          this.#emit({ event: 'callVideo', id: tracked.call.id, stream: source, jpeg: jpeg.toString('base64'), ...(from ? { from } : {}) });
        },
        (what, error) => log('warn', `call ${what}`, error),
        sender => { this.#remotePicture(tracked, false, sender); },
        sender => !this.#owns(sender) && tracked.info.participants?.some(person => person.joined && person.id === this.#id(sender)) === true,
      );
    } catch (error) {
      log('warn', 'starting call media', error);
      return;
    }
    tracked.media = media;
    const attempt = (what: string, work: () => void | Promise<void>) => {
      try {
        const result = work();
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch(error => log('warn', `call ${what}`, error));
        }
      } catch (error) {
        log('warn', `call ${what}`, error);
      }
    };
    attempt('audio', () => media.startAudio());
    if (video) {
      attempt('camera', () => media.enableVideo());
    }
    if (tracked.info.video) attempt('remote video', () => media.watchRemoteVideo());
  }

  #remotePicture(tracked: Tracked, visible: boolean, sender?: string): boolean {
    if (this.#destroyed || this.#calls.get(tracked.call.id) !== tracked) return false;
    if (tracked.info.group) {
      if (!sender) return false;
      const id = this.#id(sender);
      const person = tracked.info.participants?.find(person => person.joined && person.id === id);
      if (!person) return false;
      if (person.video !== visible) {
        const next = { ...person, video: visible };
        tracked.info.participants = tracked.info.participants!.map(person => person.id === id ? next : person);
        this.#emitCall(tracked);
      }
    } else if (Boolean(tracked.info.remoteVideo) !== visible) {
      tracked.info.remoteVideo = visible;
      this.#emitCall(tracked);
    }
    return true;
  }

  #changed(tracked: Tracked) {
    if (this.#calls.get(tracked.call.id) !== tracked) return;
    const call = tracked.call;
    const phase = phaseOf(call.status);
    tracked.info.phase = phase;
    tracked.info.videoOn = call.videoEnabled;
    tracked.info.muted = call.muted;
    if (phase === 'active' && tracked.info.since === undefined) tracked.info.since = this.#now();
    if (phase === 'ended') {
      const end = call.state.endReason;
      const failure = mediaFailure(end);
      if (failure) {
        // The engine reported a media/relay setup failure in its end state
        // without a separate error event; give it the same clear message.
        log('warn', 'call media setup failed', new Error(failure.log));
        this.#fail(tracked, 'media', failure.message);
        return;
      }
      tracked.info.reason = endReason(end);
      tracked.info.detail = endDetail(end);
      tracked.info.videoOn = false;
      tracked.info.upgrade = false;
      tracked.pendingUpgrade = false;
      this.#finish(tracked);
      return;
    }
    this.#emitCall(tracked);
  }

  /** Ends a call the engine failed, clearing media and roster state so a retry can start at once. */
  #fail(tracked: Tracked, reason: string, detail: string) {
    if (this.#calls.get(tracked.call.id) !== tracked) return;
    tracked.info.phase = 'ended';
    tracked.info.reason = reason;
    tracked.info.detail = detail;
    tracked.info.videoOn = false;
    tracked.info.upgrade = false;
    tracked.info.remoteVideo = false;
    tracked.info.participants = [];
    tracked.pendingUpgrade = false;
    this.#finish(tracked);
    try {
      void Promise.resolve(tracked.call.hangup()).catch(error => log('warn', 'hanging up failed call', error));
    } catch (error) {
      log('warn', 'hanging up failed call', error);
    }
  }

  #finish(tracked: Tracked) {
    if (this.#calls.get(tracked.call.id) !== tracked) return;
    this.#calls.delete(tracked.call.id);
    try { tracked.media?.destroy(); } catch (error) { log('warn', 'stopping call media', error); }
    tracked.media = undefined;
    this.#emit({ event: 'call', call: { ...tracked.info } });
  }

  #emitInfo(info: CallInfo) {
    this.#emit({ event: 'call', call: { ...info } });
  }

  #emitCall(tracked: Tracked) {
    this.#emitInfo(tracked.info);
  }

  #emitEnded(info: CallInfo, reason: string, detail?: string) {
    this.#emit({
      event: 'call',
      call: { ...info, phase: 'ended', videoOn: false, upgrade: false, reason, ...(detail ? { detail } : {}) },
    });
  }
}

/** Creates the real call manager for one Baileys socket. */
export function voipManager(sock: Parameters<typeof createCallManager>[0]): CallManager {
  return createCallManager(sock);
}
