import type {
  ClientToServerMessage,
  ServerToClientMessage,
  CallFailureReason,
  CallPeer,
  DataChannelMessage,
  HelloMessage,
} from "@owlsend/shared";
import {
  PROTOCOL_VERSION,
  TRANSFER_LIMITS,
  isV2Message,
  localCapabilities,
  negotiateProtocol,
} from "@owlsend/shared";
import { TransferReceiver } from "./transfer/transferReceiver";
import { TransferSender } from "./transfer/transferSender";
import { humanReason, TransferError } from "./transfer/errors";
import { nativeStreamingAvailable } from "./transfer/native";
import type { AutoSaveDecision } from "./transfer/autoSavePolicy";
import type {
  FolderEntry,
  FolderProgress,
  FolderReceipt,
  FolderStart,
  IncomingFile,
  IncomingFolder,
  ProtocolMode,
  ReceiveAborted,
  ReceiveProgress,
  SendProgress,
  SendReceipt,
  SendStart,
} from "./transfer/types";
import { getIceServers, primeIceServers } from "./iceConfig";
import { getRuntimeServerUrl, signalingUrlForServer } from "./runtimeConfig";

// Spike/e2e test hook: lets tests wait for the async TURN credential fetch
// before creating a peer connection (the production flow primes it in the
// background and tolerates STUN-only until it resolves).
if (
  typeof window !== "undefined" &&
  (import.meta.env.DEV || import.meta.env.VITE_TEST_HOOKS === "1" || window.owlsend?.__tauriSpike)
) {
  (window as unknown as { __owlsendPrimeIce?: typeof primeIceServers }).__owlsendPrimeIce = primeIceServers;
}

const runtimeServer = getRuntimeServerUrl();
const DEFAULT_SIGNALING_URL =
  (runtimeServer ? signalingUrlForServer(runtimeServer) : null) ||
  import.meta.env.VITE_SIGNALING_URL ||
  (import.meta.env.DEV || typeof window === "undefined"
    ? "ws://localhost:8080"
    : `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/ws`);

const GRACE_MS = 30_000;
const RECONNECT_MAX_ATTEMPTS = 8;
const RECONNECT_MAX_TICKS = 16;
const RECONNECT_BASE_MS = 2_000;
const RECONNECT_MAX_DELAY_MS = 20_000;

type SignalPayload =
  | { kind: "sdp"; description: RTCSessionDescriptionInit }
  | { kind: "candidate"; candidate: RTCIceCandidateInit };

export type ConnectionType = "direct-local" | "direct" | "relay" | "unknown";

async function classifyConnection(pc: RTCPeerConnection): Promise<ConnectionType> {
  try {
    const stats = await pc.getStats();
    const byId = new Map<string, Record<string, unknown>>();
    let pair: Record<string, unknown> | null = null;
    let selectedPairId: string | undefined;
    stats.forEach((raw) => {
      const r = raw as unknown as Record<string, unknown>;
      byId.set(r.id as string, r);
      if (r.type === "transport" && typeof r.selectedCandidatePairId === "string") {
        selectedPairId = r.selectedCandidatePairId;
      }
      if (r.type === "candidate-pair" && (r.selected || r.nominated) && r.state === "succeeded" && !pair) {
        pair = r;
      }
    });
    if (selectedPairId && byId.has(selectedPairId)) pair = byId.get(selectedPairId) ?? pair;
    if (!pair) return "unknown";
    const p = pair as Record<string, unknown>;
    const localType = byId.get(p.localCandidateId as string)?.candidateType;
    const remoteType = byId.get(p.remoteCandidateId as string)?.candidateType;
    if (localType === "relay" || remoteType === "relay") return "relay";
    if (localType === "host" && remoteType === "host") return "direct-local";
    return "direct";
  } catch {
    return "unknown";
  }
}

function parseSignaling(data: unknown): ServerToClientMessage | null {
  if (typeof data !== "string") return null;
  try {
    const message = JSON.parse(data) as ServerToClientMessage;
    if (!message || typeof message !== "object" || typeof (message as { type?: unknown }).type !== "string") {
      return null;
    }
    return message;
  } catch {
    return null;
  }
}

// Strictly validate the server-attested peer identity on `ready`. Anything
// malformed or absent is treated as unknown (anonymous), which fails closed for
// auto-save policies.
function parseCallPeer(raw: unknown): CallPeer | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const userId = typeof r.userId === "string" ? r.userId.trim() : "";
  if (!userId || userId.length > 128) return null;
  if (r.kind === "contact") return { kind: "contact", userId };
  if (r.kind === "device") {
    const deviceId = typeof r.deviceId === "string" && r.deviceId.trim() ? r.deviceId.trim().slice(0, 128) : undefined;
    return deviceId ? { kind: "device", userId, deviceId } : { kind: "device", userId };
  }
  return null;
}

export class PeerConnection {
  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private receiver = new TransferReceiver();
  private sender = new TransferSender();
  private pendingSignals: SignalPayload[] = [];
  private initiator = false;
  private reconnecting = false;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private passphrase: string | null = null;
  private peerIdentity: CallPeer | null = null;
  private lastTarget: { kind: "device" | "contact"; id: string } | null = null;
  private fullReconnecting = false;
  private fullAttempts = 0;
  private fullTicks = 0;
  private fullTimer: ReturnType<typeof setTimeout> | null = null;
  private closing = false;
  private isPersistent = false;

  // Protocol negotiation. `mode` is the live mode, `sessionMode` remembers the
  // first negotiated mode so a reconnect can never downgrade a v2 session to
  // legacy just because a hello frame was delayed.
  private mode: ProtocolMode = "pending";
  private sessionMode: "v2" | "legacy" | null = null;
  private capabilities: Set<string> = new Set();
  private negotiationTimer: ReturnType<typeof setTimeout> | null = null;
  private negotiationPromise: Promise<ProtocolMode> | null = null;
  private negotiationResolve: ((mode: ProtocolMode) => void) | null = null;
  private forceLegacy = false;

  setPassphrase(passphrase: string | null): void {
    this.passphrase = passphrase || null;
    this.receiver.setPassphrase(this.passphrase);
    this.sender.setPassphrase(this.passphrase);
  }

  // Server-attested identity of the peer for the current call (mutual contact
  // or one of my own paired devices). Null for anonymous code rooms and for
  // older signaling servers that do not send peer info.
  getPeerIdentity(): CallPeer | null {
    return this.peerIdentity;
  }

  // Desktop contact flow: decide per transfer whether the receiver may stream
  // straight into the native auto-save folder.
  setAutoSavePolicy(
    policy: ((kind: "file" | "folder", sizeBytes: number) => AutoSaveDecision) | null,
  ): void {
    this.receiver.setSinkEnvironment({
      nativeAutoSave: Boolean(policy),
      nativeStreaming: nativeStreamingAvailable(),
      autoSavePolicy: policy ?? undefined,
    });
  }

  setAutoSaveConfig(enabled: boolean): void {
    this.setAutoSavePolicy(
      enabled
        ? () => ({ autoSave: true, conflictPolicy: "rename", conflictAction: "save" })
        : null,
    );
  }

  onConnected: () => void = () => {};
  onDisconnected: (reason?: string) => void = () => {};
  onIncomingFile: (file: IncomingFile) => void = () => {};
  onIncomingFolder: (folder: IncomingFolder) => void = () => {};
  onSendStart: (start: SendStart) => void = () => {};
  onSendProgress: (progress: SendProgress) => void = () => {};
  onSendReceipt: (receipt: SendReceipt) => void = () => {};
  onReceiveProgress: (progress: ReceiveProgress) => void = () => {};
  onFolderStart: (start: FolderStart, direction: "send" | "receive") => void = () => {};
  onFolderProgress: (progress: FolderProgress, direction: "send" | "receive") => void = () => {};
  onFolderReceipt: (receipt: FolderReceipt) => void = () => {};
  onReceiveAborted: (info: ReceiveAborted) => void = () => {};
  onError: (message: string) => void = () => {};
  onAuthed: (userId: string) => void = () => {};
  onSignalingClosed: () => void = () => {};
  onConnectionType: (type: ConnectionType) => void = () => {};
  onCallFailed: (reason: CallFailureReason) => void = () => {};
  onPeerIdentity: (peer: CallPeer | null) => void = () => {};
  onPresenceSnapshot: (online: string[]) => void = () => {};
  onPresenceUpdate: (userId: string, online: boolean) => void = () => {};
  onMyDevicesSnapshot: (online: string[]) => void = () => {};
  onMyDeviceUpdate: (deviceId: string, online: boolean) => void = () => {};
  onReconnecting: () => void = () => {};
  onReconnected: () => void = () => {};

  constructor(private signalingUrl: string = DEFAULT_SIGNALING_URL) {
    void primeIceServers();
    if (typeof window !== "undefined" && (window as unknown as { __owlsendForceLegacy?: boolean }).__owlsendForceLegacy) {
      this.forceLegacy = true;
    }
    this.receiver.onFile = (file) => this.onIncomingFile(file);
    this.receiver.onProgress = (progress) => this.onReceiveProgress(progress);
    this.receiver.onFolderStart = (s) => this.onFolderStart(s, "receive");
    this.receiver.onFolderProgress = (p) => this.onFolderProgress(p, "receive");
    this.receiver.onFolder = (folder) => this.onIncomingFolder(folder);
    this.receiver.onError = (_id, reason) => this.onError(humanReason(reason));
    this.receiver.onSendControl = (msg) => this.sendChannelControl(msg);
    this.receiver.onTransferDelivered = () => {
      this.reportTransferComplete();
    };
    this.receiver.onAborted = (info) => this.onReceiveAborted(info);

    this.sender.onSendStart = (s) => this.onSendStart(s);
    this.sender.onSendProgress = (p) => this.onSendProgress(p);
    this.sender.onSendReceipt = (r) => this.onSendReceipt(r);
    this.sender.onFolderStart = (s) => this.onFolderStart(s, "send");
    this.sender.onFolderProgress = (p) => this.onFolderProgress(p, "send");
    this.sender.onFolderReceipt = (r) => this.onFolderReceipt(r);
    this.sender.onSendControl = (msg) => this.sendChannelControl(msg);
  }

  createRoom(burnAfterRead = false): Promise<string> {
    return new Promise((resolve, reject) => {
      const ws = this.connectSignaling();
      const onMessage = (event: MessageEvent) => {
        const message = parseSignaling(event.data);
        if (!message) return;
        if (message.type === "created") {
          ws.removeEventListener("message", onMessage);
          resolve(message.code);
        } else if (message.type === "error") {
          ws.removeEventListener("message", onMessage);
          reject(new Error(message.message));
        }
      };
      ws.addEventListener("message", onMessage);
      ws.addEventListener("open", () => this.send({ type: "create", burnAfterRead }));
      ws.addEventListener("error", () => reject(new Error("Signaling connection failed")));
    });
  }

  reportTransferComplete(): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.send({ type: "transfer-complete" });
  }

  joinRoom(code: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = this.connectSignaling();
      const onMessage = (event: MessageEvent) => {
        const message = parseSignaling(event.data);
        if (!message) return;
        if (message.type === "ready") {
          ws.removeEventListener("message", onMessage);
          resolve();
        } else if (message.type === "error") {
          ws.removeEventListener("message", onMessage);
          reject(new Error(message.message));
        }
      };
      ws.addEventListener("message", onMessage);
      ws.addEventListener("open", () => this.send({ type: "join", code }));
      ws.addEventListener("error", () => reject(new Error("Signaling connection failed")));
    });
  }

  connectAuthenticated(token: string): Promise<string> {
    this.isPersistent = true;
    return new Promise((resolve, reject) => {
      const ws = this.connectSignaling();
      const onMessage = (event: MessageEvent) => {
        const message = parseSignaling(event.data);
        if (!message) return;
        if (message.type === "authed") {
          ws.removeEventListener("message", onMessage);
          resolve(message.userId);
        } else if (message.type === "error") {
          ws.removeEventListener("message", onMessage);
          reject(new Error(message.message));
        }
      };
      ws.addEventListener("message", onMessage);
      const doAuth = () => this.send({ type: "auth", token });
      if (ws.readyState === WebSocket.OPEN) doAuth();
      else ws.addEventListener("open", doAuth);
      ws.addEventListener("error", () => reject(new Error("Signaling connection failed")));
      ws.addEventListener("close", () => this.onSignalingClosed());
    });
  }

  callContact(targetUserId: string): void {
    this.lastTarget = { kind: "contact", id: targetUserId };
    this.send({ type: "call", targetUserId });
  }

  callDevice(targetDeviceId: string): void {
    this.lastTarget = { kind: "device", id: targetDeviceId };
    this.send({ type: "call-device", targetDeviceId });
  }

  // --- Negotiation ----------------------------------------------------------

  private finishNegotiation(mode: ProtocolMode, capabilities?: Set<string>): void {
    if (this.mode !== "pending") return;
    if (this.negotiationTimer) {
      clearTimeout(this.negotiationTimer);
      this.negotiationTimer = null;
    }
    this.mode = mode;
    if (mode === "v2" || mode === "legacy") this.sessionMode = mode;
    if (capabilities) this.capabilities = capabilities;
    this.sender.setNegotiation(mode, this.capabilities);
    this.receiver.setMode(mode);
    if (mode === "incompatible") this.onError(humanReason("incompatible_peer_capabilities"));
    const resolve = this.negotiationResolve;
    this.negotiationResolve = null;
    this.negotiationPromise = null;
    resolve?.(mode);
  }

  private beginNegotiation(): void {
    if (this.sessionMode) {
      this.mode = this.sessionMode;
      this.sender.setNegotiation(this.mode, this.capabilities);
      this.receiver.setMode(this.mode);
      if (!this.forceLegacy) {
        this.sendChannelControl({ type: "hello", protocol: PROTOCOL_VERSION, capabilities: localCapabilities() });
      }
      return;
    }
    if (this.forceLegacy) {
      this.finishNegotiation("legacy");
      return;
    }
    this.mode = "pending";
    this.receiver.setMode("pending");
    this.sender.setNegotiation("pending", this.capabilities);
    this.sendChannelControl({ type: "hello", protocol: PROTOCOL_VERSION, capabilities: localCapabilities() });
    if (this.negotiationTimer) clearTimeout(this.negotiationTimer);
    this.negotiationTimer = setTimeout(() => {
      this.negotiationTimer = null;
      if (this.mode === "pending") this.finishNegotiation("legacy");
    }, TRANSFER_LIMITS.negotiationTimeoutMs);
  }

  private handleHello(msg: HelloMessage): void {
    if (this.forceLegacy) return; // simulate an old client that ignores hello
    if (this.mode !== "pending") return;
    if (!msg || typeof msg !== "object" || msg.type !== "hello") return;
    const result = negotiateProtocol(localCapabilities(), msg);
    if (result.ok) this.finishNegotiation(result.mode, result.capabilities);
    else this.finishNegotiation("incompatible");
  }

  private async awaitNegotiation(): Promise<void> {
    if (!this.channel || this.channel.readyState !== "open") {
      throw new TransferError("not_connected");
    }
    if (this.mode === "pending") {
      if (!this.negotiationPromise) {
        this.negotiationPromise = new Promise<ProtocolMode>((resolve) => {
          this.negotiationResolve = resolve;
        });
        // If the channel closed before the negotiation timer resolved it,
        // resolve legacy now so the sender fails cleanly instead of waiting.
        if (!this.negotiationTimer) this.beginNegotiation();
      }
      await this.negotiationPromise;
    }
    if (!this.channel || this.channel.readyState !== "open") {
      throw new TransferError("not_connected");
    }
    if (this.mode === "incompatible") throw new TransferError("incompatible_peer");
  }

  async sendFile(file: File): Promise<void> {
    await this.awaitNegotiation();
    return this.sender.sendFile(file);
  }

  async sendFiles(files: File[]): Promise<void> {
    await this.awaitNegotiation();
    return this.sender.sendFiles(files);
  }

  async sendFolder(folderName: string, entries: FolderEntry[], dirs: string[] = []): Promise<void> {
    await this.awaitNegotiation();
    return this.sender.sendFolder(folderName, entries, dirs);
  }

  cancelTransfer(reason = "canceled"): boolean {
    if (this.sender.hasActive()) return this.sender.cancel(reason);
    if (this.receiver.hasInProgress()) {
      void this.receiver.cancel(reason);
      return true;
    }
    return false;
  }

  pauseTransfer(): boolean {
    return this.sender.pause();
  }

  resumeTransfer(): boolean {
    return this.sender.resume();
  }

  isPaused(): boolean {
    return this.sender.isPaused();
  }

  private sendChannelControl(message: DataChannelMessage): void {
    if (this.channel && this.channel.readyState === "open") {
      try {
        this.channel.send(JSON.stringify(message));
      } catch {
        /* channel closing */
      }
    }
  }

  // --- Reconnect state machine (driven by ICE connection state) ---

  private onConnectionInterrupted(): void {
    if (this.reconnecting) return;
    this.reconnecting = true;
    this.onReconnecting();
    this.sender.onDisconnected();
    if (this.initiator && this.pc) {
      const pc = this.pc;
      try {
        pc.restartIce();
        pc.createOffer()
          .then((offer) => pc.setLocalDescription(offer))
          .then(() =>
            this.send({
              type: "signal",
              payload: { kind: "sdp", description: pc.localDescription! } satisfies SignalPayload,
            }),
          )
          .catch(() => {});
      } catch {
        /* ignore */
      }
    }
    this.graceTimer = setTimeout(() => this.onGraceExpired(), GRACE_MS);
  }

  private onConnectionRestored(): void {
    if (!this.reconnecting) return;
    this.reconnecting = false;
    if (this.graceTimer) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
    this.onReconnected();
    this.sender.onConnectionRestored();
    void this.receiver.requestResume();
  }

  private onGraceExpired(): void {
    if (!this.reconnecting) return;
    this.reconnecting = false;
    this.graceTimer = null;
    if (this.hasActiveTransfer() && this.canReconnect()) {
      this.beginFullReconnect();
      return;
    }
    this.failTransfer("connection_lost");
  }

  private hasActiveTransfer(): boolean {
    return this.sender.hasActive() || this.receiver.hasInProgress();
  }

  private canReconnect(): boolean {
    return this.lastTarget !== null || this.isPersistent;
  }

  private failTransfer(reason: string): void {
    this.endFullReconnect();
    this.sender.fail(reason);
    this.receiver.failAll(reason);
    this.onDisconnected(reason);
  }

  private loseConnection(reason: string): void {
    if (this.closing || this.fullReconnecting) return;
    if (this.hasActiveTransfer() && this.canReconnect()) this.beginFullReconnect();
    else this.failTransfer(reason);
  }

  private beginFullReconnect(): void {
    if (this.fullReconnecting) return;
    this.fullReconnecting = true;
    this.fullAttempts = 0;
    this.fullTicks = 0;
    this.reconnecting = false;
    if (this.graceTimer) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
    this.sender.onDisconnected();
    this.onReconnecting();
    this.scheduleFullReconnect();
  }

  private scheduleFullReconnect(): void {
    if (!this.fullReconnecting) return;
    if (this.fullAttempts >= RECONNECT_MAX_ATTEMPTS || this.fullTicks >= RECONNECT_MAX_TICKS) {
      this.fullReconnecting = false;
      this.failTransfer("connection_lost");
      return;
    }
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** Math.min(this.fullTicks, 4), RECONNECT_MAX_DELAY_MS);
    this.fullTicks += 1;
    this.fullTimer = setTimeout(() => this.attemptFullReconnect(), delay);
  }

  private attemptFullReconnect(): void {
    this.fullTimer = null;
    if (!this.fullReconnecting || this.closing) return;
    if (this.initiator && this.lastTarget && this.ws?.readyState === WebSocket.OPEN) {
      const t = this.lastTarget;
      if (t.kind === "device") this.send({ type: "call-device", targetDeviceId: t.id });
      else this.send({ type: "call", targetUserId: t.id });
      this.fullAttempts += 1;
    }
    this.scheduleFullReconnect();
  }

  private endFullReconnect(): void {
    this.fullReconnecting = false;
    this.fullAttempts = 0;
    this.fullTicks = 0;
    if (this.fullTimer) {
      clearTimeout(this.fullTimer);
      this.fullTimer = null;
    }
  }

  // --- e2e / dev hooks ------------------------------------------------------

  _testAbortSend(): void {
    this.sender._testAbortSend();
  }
  _testRequestResume(): void {
    void this.receiver.requestResume();
  }
  _testForceFail(): void {
    this.reconnecting = true;
    this.failTransfer("connection_lost");
  }
  _testReceiveProgress(): { id: string; received: number; total: number; contiguousSeq: number }[] {
    return this.receiver.snapshot();
  }
  _testForceLegacy(): void {
    this.forceLegacy = true;
  }
  _testCorruptNextChunk(): void {
    this.sender._testCorruptNextChunk();
  }
  _testDropNextChunkPayload(): void {
    this.sender._testDropNextChunkPayload();
  }
  _testFailSinkAfterBytes(bytes: number | null): void {
    this.receiver._testFailSinkAfterBytes(bytes);
  }
  _testInjectControl(value: unknown): void {
    this.receiver.handleMessage(typeof value === "string" ? value : JSON.stringify(value));
  }
  _testInjectBinary(bytes: ArrayBuffer | Uint8Array): void {
    const buf = bytes instanceof ArrayBuffer ? bytes : bytes.slice().buffer;
    this.receiver.handleMessage(buf as ArrayBuffer);
  }
  _testMode(): ProtocolMode {
    return this.mode;
  }
  _testMetrics(): { queuedBytes: number; peakQueuedBytes: number; chunksReceived: number } {
    return this.receiver.metrics();
  }
  _testHasActive(): boolean {
    return this.hasActiveTransfer();
  }

  close(): void {
    this.closing = true;
    this.endFullReconnect();
    if (this.graceTimer) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
    if (this.negotiationTimer) {
      clearTimeout(this.negotiationTimer);
      this.negotiationTimer = null;
    }
    this.sender.fail("closed");
    this.receiver.dispose();
    this.channel?.close();
    this.pc?.close();
    this.ws?.close();
  }

  private connectSignaling(): WebSocket {
    void primeIceServers();
    const ws = new WebSocket(this.signalingUrl);
    this.ws = ws;
    ws.addEventListener("message", (event) => this.handleSignalingMessage(event));
    return ws;
  }

  private send(message: ClientToServerMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  private handleSignalingMessage(event: MessageEvent): void {
    const message = parseSignaling(event.data);
    if (!message) return;
    switch (message.type) {
      case "ready": {
        const peer = parseCallPeer(message.peer);
        this.peerIdentity = peer;
        this.onPeerIdentity(peer);
        this.setupPeerConnection(message.initiator);
        break;
      }
      case "signal":
        this.handleSignal(message.payload as SignalPayload);
        break;
      case "peer-left":
        if (this.hasActiveTransfer()) this.failTransfer("peer_left");
        else this.onDisconnected("peer_left");
        break;
      case "authed":
        this.onAuthed(message.userId);
        break;
      case "call-failed":
        if (this.fullReconnecting) break;
        this.onCallFailed(message.reason);
        break;
      case "presence-snapshot":
        this.onPresenceSnapshot(message.online);
        break;
      case "presence-update":
        this.onPresenceUpdate(message.userId, message.online);
        break;
      case "my-devices-snapshot":
        this.onMyDevicesSnapshot(message.online);
        break;
      case "my-device-update":
        this.onMyDeviceUpdate(message.deviceId, message.online);
        break;
      case "error":
        this.onError(message.message);
        break;
    }
  }

  private setupPeerConnection(initiator: boolean): void {
    if (this.channel) {
      this.channel.onclose = null;
      this.channel.onmessage = null;
      this.channel.onopen = null;
      this.channel.close();
      this.receiver.onChannelClosed();
    }
    if (this.pc) {
      this.pc.onconnectionstatechange = null;
      this.pc.oniceconnectionstatechange = null;
      this.pc.onicecandidate = null;
      this.pc.ondatachannel = null;
      this.pc.close();
    }
    this.channel = null;
    this.pendingSignals = [];

    // Spike/e2e test hook: force relay-only ICE to exercise TURN locally.
    const forceRelay =
      typeof window !== "undefined" &&
      Boolean((window as unknown as { __owlsendForceRelay?: boolean }).__owlsendForceRelay);
    const pc = new RTCPeerConnection({
      iceServers: getIceServers(),
      iceTransportPolicy: forceRelay ? "relay" : "all",
    });
    this.pc = pc;
    this.initiator = initiator;

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.send({
          type: "signal",
          payload: { kind: "candidate", candidate: event.candidate.toJSON() } satisfies SignalPayload,
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState;
      if (state === "disconnected" || state === "failed") this.onConnectionInterrupted();
      else if (state === "connected" || state === "completed") this.onConnectionRestored();
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "closed") this.loseConnection("connection_closed");
    };

    if (initiator) {
      this.setupDataChannel(pc.createDataChannel("file-transfer"));
      pc.createOffer()
        .then((offer) => pc.setLocalDescription(offer))
        .then(() => {
          this.send({
            type: "signal",
            payload: { kind: "sdp", description: pc.localDescription! } satisfies SignalPayload,
          });
        })
        .catch((err) => this.onError(String(err)));
    } else {
      pc.ondatachannel = (event) => this.setupDataChannel(event.channel);
    }

    const queued = this.pendingSignals;
    this.pendingSignals = [];
    for (const payload of queued) void this.applySignal(payload);
  }

  private reportConnectionType(): void {
    const pc = this.pc;
    if (!pc) return;
    setTimeout(() => {
      if (this.pc !== pc) return;
      void classifyConnection(pc).then((t) => this.onConnectionType(t));
    }, 1200);
  }

  private setupDataChannel(channel: RTCDataChannel): void {
    this.channel = channel;
    channel.binaryType = "arraybuffer";
    this.sender.attachChannel(channel);
    channel.onopen = () => {
      this.reportConnectionType();
      this.beginNegotiation();
      if (this.fullReconnecting) {
        this.endFullReconnect();
        this.onReconnected();
        this.sender.onChannelOpen();
        void this.receiver.requestResume();
        return;
      }
      this.onConnected();
    };
    channel.onclose = () => {
      this.receiver.onChannelClosed();
      if (!this.reconnecting && !this.fullReconnecting) this.loseConnection("channel_closed");
    };
    channel.onmessage = (event) => this.onChannelMessage(event.data);
  }

  private onChannelMessage(data: string | ArrayBuffer): void {
    if (typeof data === "string") {
      let msg: DataChannelMessage;
      try {
        msg = JSON.parse(data) as DataChannelMessage;
      } catch {
        if (this.mode === "v2") this.receiver.handleMessage(data);
        return;
      }
      if (!msg || typeof msg !== "object" || typeof (msg as { type?: unknown }).type !== "string") return;
      if (msg.type === "hello") {
        this.handleHello(msg as HelloMessage);
        return;
      }
      const v2 = isV2Message(msg);
      if (this.mode === "pending") {
        if (v2) this.finishNegotiation("v2", new Set(localCapabilities()));
        else this.finishNegotiation("legacy");
      }
      if (v2) {
        switch (msg.type) {
          case "v2-entry-receipt":
          case "v2-transfer-receipt":
          case "v2-manifest-ack":
          case "v2-chunk-ack":
          case "v2-resume-request":
          case "v2-transfer-reject":
            this.sender.onMessage(msg);
            return;
          case "v2-transfer-cancel":
            this.sender.onMessage(msg);
            this.receiver.handleMessage(data);
            return;
          case "v2-transfer-start":
          case "v2-manifest-part":
          case "v2-entry-start":
          case "v2-entry-chunk":
          case "v2-entry-end":
          case "v2-transfer-end":
          case "v2-resume-response":
            this.receiver.handleMessage(data);
            return;
          default:
            return;
        }
      }
      switch (msg.type) {
        case "chunk-ack":
        case "resume-request":
          this.sender.onMessage(msg);
          return;
        case "manifest":
        case "file-start":
        case "chunk":
        case "file-end":
          this.receiver.handleMessage(data);
          return;
        default:
          return;
      }
    }
    this.receiver.handleMessage(data);
  }

  private handleSignal(payload: SignalPayload): void {
    if (!this.pc) {
      this.pendingSignals.push(payload);
      return;
    }
    void this.applySignal(payload);
  }

  private async applySignal(payload: SignalPayload): Promise<void> {
    const pc = this.pc;
    if (!pc) return;
    try {
      if (payload.kind === "sdp") {
        await pc.setRemoteDescription(payload.description);
        if (payload.description.type === "offer") {
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          this.send({
            type: "signal",
            payload: { kind: "sdp", description: pc.localDescription! } satisfies SignalPayload,
          });
        }
      } else {
        await pc.addIceCandidate(payload.candidate);
      }
    } catch (err) {
      this.onError(String(err));
    }
  }
}
