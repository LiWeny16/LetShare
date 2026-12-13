/**
 * meeting/meetingManager — 前端会议 SFU 接入。
 *
 * 共享契约（供各会议 UI 消费）：
 *   MeetingState { inMeeting; roomId?; stage; members[]; remoteTracks[]; muted; cameraOn }
 *   MeetingManager { joinMeeting; leaveMeeting; startScreenShare; setMuted; setCameraOn; subscribe; getState }
 *
 * 后端已就绪的协议（Meeting 成员身份使用前端 uniqId；userName 仅是可变展示名）：
 *   meeting:join {roomId}   → 服务器把本端接入 SFU 房间（幂等）
 *   meeting:leave           → 离开
 *   meeting:sdp {to?,type,sdp} → 发布(无 to) / 订阅(to=成员 uniqId) 的 offer/answer
 *   meeting:ice {to?,candidate} → 发布/订阅 PC 的 ICE
 * 服务器经 membership:snapshot / membership:changed 通报谁在线；本机 ICE 候选以 meeting:ice(to=本端) 回发。
 *
 * 本地流由本模块单一权威持有（getUserMedia 缓存），发布到 SFU 与 UI 预览共用同一份，
 * 媒体开关按需创建或释放采集轨，保证发布与预览一致。
 */
import realTimeColab from "@App/libs/connection/colabLib";
import settingsStore from "@App/libs/mobx/mobx";
import { fetchTurnCredentials, type TurnIceServer } from "@App/libs/connection/proUpgrade";
import alertUseMUI from "@App/libs/tools/alert";
import i18n from "@App/libs/i18n/i18n";
import { configurePublishPeerConnection } from "./meetingSdp";
import { egressVideoLimit, isEgressLevel, updateVoiceBandwidth, type EgressLevel } from "../call/voiceBandwidth";
import { upsertRemoteTrack } from "./remoteTrackIdentity";
import { limitMeetingTitle } from "./meetingTitle";
import { meetingConnectionState, meetingPeerConnectionConstructor } from "./meetingCompat";
import { acquireMeetingAudio, acquireMeetingMedia, acquireMeetingVideo, mediaErrorKind, microphoneErrorKind, type MicrophoneError } from "./meetingMedia";
import {
  nextVideoAdaptationLevel,
  subscriptionPhase,
  type MeetingNetworkMetrics,
  type VideoAdaptationLevel,
} from "./meetingNetwork";
import { shouldAnnounceMemberJoin } from "./meetingFeedback";
import { orderVideoCodecs, type VideoCodecPrioritySetting } from "@App/libs/call/videoCapture";
import { nsPipeline } from "@App/libs/call/noiseSuppression";
import {
  extractFailedPublisher,
  isMeetingBackgroundError,
  isMeetingChannelEvent,
  isTransientMeetingError,
} from "./meetingSignalFilter";
import {
  applyHostInviteStatus,
  applyMeetingApplicationStatus,
  clearHostInviteStateOnMemberLeave,
  isInviteExpired,
  meetingInviteBus,
  parseMeetingInviteSignal,
  parseMeetingApplicationStatus,
  type HostInviteState,
  type MeetingApplicationState,
  type MeetingApplicationStatusMsg,
  type MeetingInviteIncoming,
  type MeetingInviteStatusMsg,
} from "./meetingInviteBus";
import { canSendMeetingMinutesSegment, canStartCaptionOnlyCapture, hasSharedMeetingMinutesCapability, isValidMeetingMinutesSummaryPayload, sanitizeMeetingAiConfig, type MeetingAiConfig, type MeetingMinutesPublicState, type MeetingMinutesSubscription, type MeetingMinutesSummaryRequest, type MeetingTranscriptSegment } from "./meetingAi";
import { nextLatestMeetingSegmentSeq } from "./meetingSummaryQueue";
import { installDiagnostics, registerDiagnosticsProvider, type MeetingDump } from "../../../diagnostics/index";
// 来电式弹窗全局自挂载（share 页 / meeting 页跨路由可见）；依赖 deferred 引用，无初始化环。
import "../../../components/meeting/components/IncomingMeetingInviteDialog";

const t = i18n.t;

/** 原始房间成员申请加入会议（仅主持人侧可见）。 */
export interface MeetingApplicant {
  requestId: string;
  uniqId: string;
  name?: string;
  at: number;
  status: "pending" | "accepting" | "rejecting";
}

export type MeetingMemberMediaState = {
  muted: boolean;
  cameraOn: boolean;
  screenOn: boolean;
  cameraTrackId?: string;
  screenTrackId?: string;
};
export type MemberInfo = { uniqId: string; name?: string; media: MeetingMemberMediaState };
export type BreakoutRoom = { room: string; name: string; members: Array<{ uniqId: string; name: string }> };
export type RemoteTrack = {
  uniqId: string;
  kind: "audio" | "video" | "screen";
  stream: MediaStream;
  /** 具体 track：远端同成员可能同时发布摄像头+屏幕（同一订阅 PC），按 track 分瓦片渲染。 */
  track?: MediaStreamTrack;
};
export type MeetingStage = "idle" | "joining" | "in-meeting" | "leaving";
export type PresentationMode = "" | "screen" | "whiteboard";
export type WhiteboardMode = "basic" | "excalidraw";
export type PresentationFocusTarget = "" | "screen" | "whiteboard";
export type PresentationTarget = "" | "screen" | "whiteboard" | "camera";
export type WhiteboardViewport = { centerX: number; centerY: number; zoom: number; epoch?: number };
export type PresentationState = {
  mode: PresentationMode;
  boardMode?: WhiteboardMode;
  ownerId: string;
  epoch: number;
  screenOwnerId: string;
  screenEpoch: number;
  whiteboardActive: boolean;
  whiteboardLeaderId: string;
  whiteboardEpoch: number;
  whiteboardVisible: boolean;
  whiteboardForceOpen: boolean;
  whiteboardFocusEpoch: number;
  /** Server-authoritative target for the optional all-member focus mode. */
  focusTarget: PresentationFocusTarget;
  focusEpoch: number;
  presenterId: string;
  presenterEpoch: number;
  presenterTarget: PresentationTarget;
  presenterFollowEpoch: number;
  whiteboardViewport?: WhiteboardViewport;
};
export type MeetingErrorKind = "not-found" | "unavailable" | "forbidden" | "unsupported" | "unknown";
export type MeetingError = { kind: MeetingErrorKind; message: string; code?: number; roomId?: string };

/** 会议事件总线载荷：聊天/画板/结束/被移出/分组指令（UI 层订阅消费）。 */
export type MeetingEvent =
  | {
      type: "meeting:chat";
      data: {
        from: string;
        text: string;
        ts: number;
        /** 定向私聊目标（缺省 = 公聊广播）。接收端只显示 to===自己 或来自自己的私聊。 */
        to?: string;
        /** Private meeting-assistant stream frame kind. */
        kind?: "ai-delta" | "ai-done" | "ai-error" | string;
        requestId?: string;
      };
    }
  | { type: "meeting:draw"; data: any }
  | { type: "meeting:ended"; data: { roomId: string; reason: string } }
  | { type: "meeting:kicked"; data: { roomId: string } }
  | { type: "meeting:breakout"; data: { action: string; room: string; main?: string } }
  | { type: "meeting:member-joined"; data: { uniqId: string; name?: string } }
  | { type: "meeting:host-changed"; data: { roomId: string; hostId: string; hostName?: string } }
  | { type: "meeting:presentation"; data: PresentationState }
  | { type: "meeting:sharing-request"; data: { action: "focus-request" | "focus-requested" | "focus-response"; requestId?: string; from?: string; to?: string; accepted?: boolean; target?: PresentationFocusTarget } }
  | {
      type: "meeting:excalidraw";
      data: {
        action: "snapshot" | "ack";
        revision: number;
        delta?: boolean;
        scene?: unknown;
        operationId?: string;
        operationKind?: string;
        accepted?: boolean;
      };
    }
  | { type: "meeting:media-control"; data: { action: "mute-all" | "request-unmute"; from?: string } }
  | { type: "meeting:invite"; data: MeetingInviteIncoming }
  | { type: "meeting:invite-status"; data: MeetingInviteStatusMsg }
  | { type: "meeting:apply"; data: { requestId: string; from: string; fromName?: string; title?: string } }
  | { type: "meeting:apply-status"; data: MeetingApplicationStatusMsg }
  | { type: "meeting:minutes"; data: { kind: string; minutes?: MeetingMinutesPublicState; minutesSubscription?: MeetingMinutesSubscription; segment?: MeetingTranscriptSegment; segments?: MeetingTranscriptSegment[]; summary?: string; replay?: boolean; code?: string; recordingId?: string; fromSeq?: number; throughSeq?: number; coordinatorEpoch?: number; retryAfterMs?: number; uniqId?: string; accepted?: boolean } };

export interface MeetingState {
  inMeeting: boolean;
  roomId?: string;
  /** 会议标题（创建者输入，加入者端保留为发起方标题或回退会议号）。 */
  title?: string;
  /** 房主 uniqId（meeting:info 定向通知；本端为房主时与 clientId 相同）。 */
  hostId?: string;
  /** 原始 LetShare 房间号（与会议号分开；邀请协议的投递上下文，来自 URL source 或当前文件房间）。 */
  sourceRoomId?: string;
  stage: MeetingStage;
  members: MemberInfo[];
  breakoutMain?: string;
  breakoutRooms?: BreakoutRoom[];
  remoteTracks: RemoteTrack[];
  muted: boolean;
  cameraOn: boolean;
  /** 本端屏幕共享中。 */
  screenOn: boolean;
  presentation: PresentationState;
  /** 房主侧邀请行状态（userId → 最近一次邀请状态；仅 Host 邀请 Dialog 消费）。 */
  inviteStates: Record<string, HostInviteState>;
  /** 本端发出的申请状态，按服务端 requestId 关联，跨 share/meeting 路由可消费。 */
  applicationStates: Record<string, MeetingApplicationState>;
  /** 被邀请方当前待处理的来电邀请（null = 无弹窗；同一 inviteId 不会重复弹出）。 */
  pendingInvite: MeetingInviteIncoming | null;
  /** 原始房间成员申请加入的请求（按 from uniqId 键控；仅主持人侧使用）。 */
  applicants: Map<string, MeetingApplicant>;
  /** AI 会议纪要只保留公开状态；API Key 永远不进入这里。 */
  minutes: MeetingMinutesPublicState;
  minutesSubscription: MeetingMinutesSubscription;
  /**
   * 本端媒体获取失败（getUserMedia）：denied=权限被拒 / not-found=无设备 / failed=其他。
   * 失败必须显式上报 —— 静默降级会让用户误以为摄像头/麦克风正常发布（P0：不得伪装成功）。
   */
  mediaError?: "denied" | "not-found" | "failed";
  /** Capture failures are independent of the camera and of the user's mute intent. */
  microphoneError?: MicrophoneError;
  microphonePending?: boolean;
  /** Join/create domain error shown by the route-level result surface. */
  meetingError?: MeetingError;
}

export interface MeetingManager {
  createMeeting(title?: string): Promise<string>;
  updateMeetingTitle(title: string): void;
  joinMeeting(roomId: string): void;
  leaveMeeting(): void;
  startScreenShare(): void;
  setMuted(muted: boolean): void;
  setCameraOn(on: boolean): void;
  /** Re-capture selected devices and processing, then replace live publish tracks. */
  applyMediaSettings(): Promise<void>;
  stopScreenShare(): void;
  claimPresentation(mode: Exclude<PresentationMode, "">, boardMode?: WhiteboardMode): void;
  claimPresenter(): void;
  setPresenterTarget(target: Exclude<PresentationTarget, "">): void;
  requestEveryoneFollowPresenter(): void;
  releasePresenter(): void;
  sendWhiteboardViewport(viewport: Omit<WhiteboardViewport, "epoch">): void;
  releasePresentation(mode?: Exclude<PresentationMode, "">): void;
  setWhiteboardVisibility(visible: boolean): void;
  forcePresentationFocus(target: Exclude<PresentationFocusTarget, "">): void;
  releasePresentationFocus(): void;
  requestPresentationFocus(target: Exclude<PresentationFocusTarget, "">): void;
  respondPresentationFocus(requestId: string, to: string, target: Exclude<PresentationFocusTarget, "">, accepted: boolean): void;
  forceWhiteboardFocus(): void;
  releaseWhiteboardFocus(): void;
  requestWhiteboardFocus(): void;
  respondWhiteboardFocus(requestId: string, to: string, accepted: boolean): void;
  requestExcalidrawScene(): void;
  sendExcalidrawScene(scene: unknown, operation?: { id: string; kind: string; baseRevision: number; elementIds: string[] }): void;
  subscribe(cb: (s: MeetingState) => void): () => void;
  getState(): MeetingState;
  getLocalStream(): MediaStream | null;
  /** 屏幕共享轨（null = 未共享）。 */
  getScreenTrack(): MediaStreamTrack | null;
  /** 订阅会议事件（聊天/画板/结束/被移出/分组）。返回取消函数。 */
  onEvent(cb: (ev: MeetingEvent) => void): () => void;
  /** 房主：移出成员。 */
  kick(userId: string): void;
  /** 房主：把主持人权限交给另一个当前成员。 */
  setHost(userId: string): void;
  /** 房主：让其他与会者静音。 */
  muteAll(): void;
  /** 房主：请求其他与会者开启麦克风。 */
  requestEveryoneUnmute(): void;
  /** 房主：结束会议（全员退出并释放服务器资源）。 */
  endMeeting(): void;
  /** 会议内聊天：缺省房间广播；传入 to（成员 uniqId）= 定向私聊（服务器校验双方均为会议成员）。 */
  sendChat(text: string, to?: string, requestId?: string): void;
  requestChatHistory(): void;
  /** 画板操作广播（服务器纯转发）。 */
  sendDraw(msg: Record<string, unknown>): void;
  /** 房主：创建分组并指派成员（成员收到 invite 自动切换房间）。 */
  breakoutCreate(assignments: { room: string; members: string[] }[]): void;
  /** 房主：召回所有分组（成员自动回主会场）。 */
  breakoutRecall(): void;
  createBreakoutRoom(): void;
  renameBreakoutRoom(room: string, name: string): void;
  deleteBreakoutRoom(room: string): void;
  enterBreakoutRoom(room: string): void;
  recallBreakoutRooms(): void;
  /** 切换到另一会议房间（breakout 场景：保留本地媒体，重建发布/订阅 PC）。 */
  switchMeeting(roomId: string): void;
  /** 记录原始房间号（meeting 页从 URL source 或当前文件房间恢复；会议号与原始房间号必须分开）。 */
  setSourceRoomId(roomId: string): void;
  /** 房主：定向邀请同原始房间在线用户（服务器校验房主身份与目标在线，绝不广播）。 */
  sendInvite(to: string, inviteUrl?: string): void;
  /** 被邀请方：响应邀请（accept 后由 UI 跳转 meeting 路由再 join；响应前不提前加入）。 */
  respondInvite(inviteId: string, action: "accept" | "reject"): void;
  /**
   * 忙线查询（如通话中）：收到会议邀请时若忙，立即自动拒绝（reject 回执）且不弹来电窗。
   * 由 UI 层注入（如 CallManager.isInCall），避免会议层反向依赖通话层。
   */
  setBusyProvider(provider: (() => boolean) | null): void;
  /** 被邀请方：关闭来电弹窗（不做加入/回执）。 */
  dismissInvite(inviteId: string): void;
  /** 原始房间成员：申请加入指定会议（服务器转发给会议主持人）。 */
  applyToMeeting(meetingId: string, sourceRoomId?: string): boolean;
  /** 主持人：接受申请（申请方收到批准回执后直接进入会议）。 */
  acceptApplicant(uniqId: string): void;
  /** 主持人：拒绝申请（仅本地清除，不通知被邀请方）。 */
  rejectApplicant(uniqId: string): void;
  configureMinutes(config: MeetingAiConfig): void;
  startMinutes(summaryLanguage?: "zh-CN" | "en-US"): void;
  setMinutesReceiving(enabled: boolean, recordingId?: string, afterSeq?: number): void;
  stopMinutes(): void;
  consentMinutes(accepted: boolean): void;
  setCaptionsSubscribed(enabled: boolean): void;
  flushMinutesSegments(): void;
  requestMinutesReplay(recordingId: string, afterSeq?: number): void;
  requestMeetingAI(task: "summary" | "translate" | "question" | "live-notes" | "final-minutes" | "end-minutes", input: string, targetLanguage?: "zh" | "en", summaryRequest?: MeetingMinutesSummaryRequest): Promise<string>;
  sendMinutesSegment(segment: Omit<MeetingTranscriptSegment, "speakerId" | "speakerName">): void;
  /** Uploads one PCM chunk for server-side recognition (speaker = this client). */
  sendServerAsrChunk(pcmBase64: string, language: string): void;
  startServerAsrStream(language: string): void;
  sendServerAsrStreamAudio(pcmBase64: string): void;
  stopServerAsrStream(): void;
  /** Publish the one shared summary and its covered recording sequence. */
  sendMinutesSummary(summary: string, recordingId: string, throughSeq: number, coordinatorEpoch: number): boolean;
  /** 会议内改名：更新本地身份并经服务器广播给全部成员（不入会时仅本地改名）。 */
  renameInMeeting(name: string): void;
}

const EMPTY_MINUTES: MeetingMinutesPublicState = {
  configured: false,
  running: false,
  requireConsent: true,
  asrSource: "server-stream",
  asrModel: "server-asr",
  consented: false,
};

class MeetingManagerImpl implements MeetingManager {
  private state: MeetingState = {
    inMeeting: false,
    stage: "idle",
    members: [],
    remoteTracks: [],
    muted: true,
    cameraOn: false,
    screenOn: false,
    presentation: { mode: "", ownerId: "", epoch: 0, screenOwnerId: "", screenEpoch: 0, whiteboardActive: false, whiteboardLeaderId: "", whiteboardEpoch: 0, whiteboardVisible: false, whiteboardForceOpen: false, whiteboardFocusEpoch: 0, focusTarget: "", focusEpoch: 0, presenterId: "", presenterEpoch: 0, presenterTarget: "", presenterFollowEpoch: 0 },
    inviteStates: {},
    applicationStates: {},
    pendingInvite: null,
    applicants: new Map<string, MeetingApplicant>(),
    minutes: { ...EMPTY_MINUTES },
    minutesSubscription: { enabled: false },
    meetingError: undefined,
  };
  private listeners = new Set<(s: MeetingState) => void>();
  private eventListeners = new Set<(ev: MeetingEvent) => void>();
  /** 收到过的邀请 ID（防同一 inviteId 重复弹窗），有界缓存。 */
  private seenInviteIds = new Set<string>();
  /** inviteId → 邀请载荷（被邀请方响应时检索）。 */
  private incomingInvites = new Map<string, MeetingInviteIncoming>();
  private static readonly MAX_SEEN_INVITES = 50;

  private pc: RTCPeerConnection | null = null; // 发布 PC（连服务器 SFU）
  /** 最近一次发出发布 offer 的 PC —— answer/ICE 只作用于它，防旧会话 SDP 污染新 session。 */
  private publishOfferPc: RTCPeerConnection | null = null;
  /** Publisher offers are isolated and serialized by peer connection and lifecycle. */
  private publisherOfferQueues = new WeakMap<RTCPeerConnection, Map<number, Promise<void>>>();
  private localStream: MediaStream | null = null;
  private recoveringAudioFor: number | null = null;
  private audioCaptureGeneration = 0;
  private videoCaptureGeneration = 0;
  private mediaSenderQueue: Promise<void> = Promise.resolve();
  private stopMicrophoneMonitor: (() => void) | null = null;
  private screenSender: RTCRtpSender | null = null;
  private adaptiveVideoTimer: number | null = null;
  private videoAdaptationLevel: VideoAdaptationLevel = 0;
  private egressLevel: EgressLevel = 0;
  private previousNetworkStats: { packetsSent: number; packetsLost: number } | null = null;
  private networkSampleInFlight = false;
  private subscribers = new Map<string, RTCPeerConnection>(); // 成员 uniqId → 订阅 PC
  private subscribed = new Set<string>();
  /** Resend the same answer when the SFU retries an unanswered offer. */
  private subscriberAnswers = new Map<string, { offer: string; answer: string }>();
  private subscriberOfferQueues = new Map<string, string[]>();
  private subscriberRestartIds = new Map<string, string>();
  private subscriberRestartSequence = 0;
  /** ICE received before the remote description. The empty key is for publishing. */
  private pendingMeetingIce = new Map<string, RTCIceCandidateInit[]>();
  /** 成员 → 连续订阅失败恢复次数（有界，防止 PC 反复失败时的无限重订阅）。 */
  private subscriptionRecoveryCycles = new Map<string, number>();
  /** 发布 PC 断连自愈：有界 ICE restart 重试（失败→重建发布 PC）。 */
  private publishRecoveryAttempts = 0;
  private publishReconnecting = false;
  /** 订阅 PC disconnected 观察定时器：宽限期内未恢复 connected 则提前重建，不等 failed。 */
  private subscriberDegradedTimers = new Map<string, number>();
  /** 成功恢复后冷却，防止网络反复抖动时计数被无意义耗尽。 */
  private static readonly PUBLISH_RECOVERY_MAX_ATTEMPTS = 5;
  private static readonly PUBLISH_RECOVERY_RETRY_MS = 5_000;
  private static readonly PUBLISH_OFFER_STABLE_TIMEOUT_MS = 10_000;
  private static readonly PUBLISH_OFFER_STABLE_POLL_MS = 100;
  private static readonly SUBSCRIBER_DEGRADED_GRACE_MS = 6_000;

  /** 会议号（独立于文件房间）。作为 meeting:* 消息的 channel 直发服务器。 */
  private meetingChannel: string = "";
  /** createMeeting 的一次性 resolve/reject（meeting:create 回包 / 服务器 error 帧到达时触发）。 */
  private resolveCreate: ((id: string) => void) | null = null;
  private rejectCreate: ((e: Error) => void) | null = null;
  private lifecycle = 0;
  private joinAckTimer: number | null = null;
  /** Meeting-owned keep-alive; ordinary room presence is intentionally not reused. */
  private meetingHeartbeatTimer: number | null = null;
  private minutesSegmentQueue: Array<Omit<MeetingTranscriptSegment, "speakerId" | "speakerName">> = [];
  private meetingAIRequests = new Map<string, { roomId: string; timer: number; task: string; summaryRequest?: MeetingMinutesSummaryRequest; resolve: (text: string) => void; reject: (error: Error) => void }>();
  private minutesSegmentTimer: number | null = null;
  private subscriptionRetryTimers = new Map<string, number>();
  /** 会议 SFU 使用与通话/文件链路一致的短效 TURN 凭据；空值时仍可退化为 STUN。 */
  private meetingTurnServers: RTCIceServer[] = [];
  private meetingTurnExpiresAt = 0;
  private meetingTurnLastFetchAt = 0;
  private meetingTurnFetch: Promise<void> | null = null;
  /** 忙线查询（如通话中）：收到会议邀请时忙则自动拒绝且不弹窗。 */
  private busyProvider: (() => boolean) | null = null;

  setBusyProvider(provider: (() => boolean) | null): void {
    this.busyProvider = provider;
  }

  constructor() {
    if (typeof window === "undefined") return;
    realTimeColab.registerMeetingHandler((type, data, channel) => this.handleSignal(type, data, channel));
  }

  private emit(): void {
    const s = { ...this.state, members: [...this.state.members], remoteTracks: [...this.state.remoteTracks], minutes: { ...this.state.minutes }, minutesSubscription: { ...this.state.minutesSubscription } };
    this.listeners.forEach((cb) => cb(s));
  }
  private emitEvent(ev: MeetingEvent): void {
    this.eventListeners.forEach((cb) => cb(ev));
  }
  onEvent(cb: (ev: MeetingEvent) => void): () => void {
    this.eventListeners.add(cb);
    return () => this.eventListeners.delete(cb);
  }
  private setStage(stage: MeetingStage): void {
    if (stage !== "joining") this.clearJoinAckTimer();
    this.state = { ...this.state, stage, inMeeting: stage === "in-meeting" };
    this.emit();
  }

  private clearJoinAckTimer(): void {
    if (this.joinAckTimer !== null) window.clearTimeout(this.joinAckTimer);
    this.joinAckTimer = null;
  }

  /** Retry an unanswered join after the server's error-suppression window. */
  private watchJoinAcknowledgement(roomId: string, lifecycle: number): void {
    this.clearJoinAckTimer();
    this.joinAckTimer = window.setTimeout(() => {
      if (!this.isCurrentMeeting(roomId, lifecycle) || this.state.stage !== "joining") return;
      this.sendMeeting("meeting:join", { roomId, userName: realTimeColab.getUserName() ?? this.clientId().split(":", 1)[0] }, roomId);
      this.joinAckTimer = window.setTimeout(() => {
        if (!this.isCurrentMeeting(roomId, lifecycle) || this.state.stage !== "joining") return;
        this.sendMeeting("meeting:leave", {}, roomId);
        this.abortFailedJoin({ kind: "unavailable", message: t("meeting.joinTimeout", "会议加入超时，请检查网络后重试") });
      }, 8000);
    }, 12000);
  }

  private abortFailedJoin(error: MeetingError): void {
    const failedRoomId = this.meetingChannel;
    this.broadcastSourceRoomStatus(false);
    this.stopMeetingHeartbeat();
    this.clearSubscribers();
    this.publishRecoveryAttempts = 0;
    this.publishReconnecting = false;
    this.publishOfferPc = null;
    this.screenSender?.track?.stop();
    this.screenSender = null;
    this.stopAdaptiveVideoControl();
    this.pc?.close();
    this.pc = null;
    this.stopMicrophoneMonitor?.();
    this.stopMicrophoneMonitor = null;
    this.localStream?.getTracks().forEach((track) => track.stop());
    this.localStream = null;
    nsPipeline.stop();
    this.meetingChannel = "";
    this.state = {
      ...this.state,
      inMeeting: false,
      roomId: undefined,
      title: undefined,
      hostId: undefined,
      members: [],
      remoteTracks: [],
      screenOn: false,
      presentation: { mode: "", ownerId: "", epoch: 0, screenOwnerId: "", screenEpoch: 0, whiteboardActive: false, whiteboardLeaderId: "", whiteboardEpoch: 0, whiteboardVisible: false, whiteboardForceOpen: false, whiteboardFocusEpoch: 0, focusTarget: "", focusEpoch: 0, presenterId: "", presenterEpoch: 0, presenterTarget: "", presenterFollowEpoch: 0 },
      mediaError: undefined,
      microphoneError: undefined,
      microphonePending: false,
      meetingError: { ...error, roomId: error.roomId ?? failedRoomId },
      minutesSubscription: { enabled: false },
    };
    this.setStage("idle");
  }

  subscribe(cb: (s: MeetingState) => void): () => void {
    this.listeners.add(cb);
    cb(this.getState());
    return () => this.listeners.delete(cb);
  }
  getState(): MeetingState {
    return { ...this.state, members: [...this.state.members], remoteTracks: [...this.state.remoteTracks], minutes: { ...this.state.minutes }, minutesSubscription: { ...this.state.minutesSubscription } };
  }

  /** 只读诊断快照（window.__ls.dump）：不写任何状态、不改变任何会话行为。 */
  diagnosticsSnapshot(): MeetingDump {
    return {
      roomId: this.state.roomId ?? null,
      stage: this.state.stage,
      remoteTracks: this.state.remoteTracks.map(remoteTrackDump),
      subscribers: [...this.subscribers].map(([publisherId, pc]) => ({ publisherId, connectionState: meetingConnectionState(pc) })),
      publishPcState: this.pc?.connectionState ?? null,
    };
  }

  private isMeetingRoom(roomId: string | undefined): roomId is string {
    return typeof roomId === "string" && /^\d{4}(?:B\d{1,2})?$/.test(roomId);
  }

  private isCurrentMeeting(roomId: string, lifecycle: number): boolean {
    return lifecycle === this.lifecycle &&
      this.meetingChannel === roomId &&
      this.state.stage !== "idle" &&
      this.state.stage !== "leaving";
  }

  private clearSubscriptionRetry(memberId?: string): void {
    if (memberId) {
      const timer = this.subscriptionRetryTimers.get(memberId);
      if (timer !== undefined) {
        window.clearInterval(timer);
        this.subscriptionRetryTimers.delete(memberId);
      }
      return;
    }
    for (const timer of this.subscriptionRetryTimers.values()) window.clearInterval(timer);
    this.subscriptionRetryTimers.clear();
  }

  private startMeetingHeartbeat(roomId: string): void {
    this.stopMeetingHeartbeat();
    if (typeof window === "undefined") return;
    this.meetingHeartbeatTimer = window.setInterval(() => {
      if (this.isCurrentMeeting(roomId, this.lifecycle)) {
        this.sendMeeting("meeting:heartbeat", {}, roomId);
        // Renew before a late join or network switch needs new candidates.
        // Disabled TURN endpoints do not get polled by the heartbeat.
        if (this.meetingTurnExpiresAt > 0 && this.meetingTurnExpiresAt <= Date.now() + 60_000) {
          void this.ensureMeetingTurnServers();
        }
      }
    }, 10_000);
  }

  private stopMeetingHeartbeat(): void {
    if (this.meetingHeartbeatTimer !== null && typeof window !== "undefined") {
      window.clearInterval(this.meetingHeartbeatTimer);
    }
    this.meetingHeartbeatTimer = null;
  }

  private sendLocalMediaState(roomId = this.meetingChannel): void {
    if (!this.isMeetingRoom(roomId) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    this.sendMeeting("meeting:media-state", {
      muted: this.state.muted || this.state.microphonePending === true
        || !this.localStream?.getAudioTracks().some((track) => track.readyState === "live" && track.enabled && !track.muted),
      cameraOn: this.state.cameraOn && this.localStream?.getVideoTracks().some((track) => track.readyState === "live" && track.enabled) === true,
      screenOn: this.state.screenOn,
      cameraTrackId: this.localStream?.getVideoTracks().find((track) => track.readyState === "live" && track.enabled)?.id ?? "",
      screenTrackId: this.screenSender?.track?.id ?? "",
    }, roomId);
  }

  private localTrack(kind: "audio" | "video"): MediaStreamTrack | null {
    return (kind === "audio" ? this.localStream?.getAudioTracks()[0] : this.localStream?.getVideoTracks()[0]) ?? null;
  }

  private updateLocalTrack(kind: "audio" | "video", track: MediaStreamTrack | null): MediaStreamTrack | null {
    const previous = this.localTrack(kind);
    const otherTrack = this.localTrack(kind === "audio" ? "video" : "audio");
    const tracks = kind === "audio"
      ? [...(track ? [track] : []), ...(otherTrack ? [otherTrack] : [])]
      : [...(otherTrack ? [otherTrack] : []), ...(track ? [track] : [])];
    this.localStream = tracks.length > 0 ? new MediaStream(tracks) : null;
    this.monitorLocalMicrophone();
    if (previous && previous !== track) previous.stop();
    return previous;
  }

  private replacePublishedTrack(
    kind: "audio" | "video",
    oldTrack: MediaStreamTrack | null,
    newTrack: MediaStreamTrack | null,
    stream: MediaStream | null,
    roomId: string,
    lifecycle: number,
    isCurrentRequest: () => boolean,
  ): Promise<{ pc: RTCPeerConnection | null; renegotiate: boolean } | null> {
    const operation = this.mediaSenderQueue.then(async () => {
      if (!isCurrentRequest() || !this.isCurrentMeeting(roomId, lifecycle)) return null;
      const pc = this.pc;
      if (!pc) {
        // Keep the live local stream authoritative while the publisher is being
        // constructed. createPublishPC reads this stream to create its senders.
        this.updateLocalTrack(kind, newTrack);
        return { pc: null, renegotiate: false };
      }
      const candidates = typeof pc.getTransceivers === "function"
        ? pc.getTransceivers().filter((item) => item.sender !== this.screenSender && item.receiver.track.kind === kind)
        : [];
      const transceiver = candidates.find((item) => item.sender.track === oldTrack) ?? candidates[0];
      if (transceiver) {
        if (transceiver.sender.track !== newTrack) await transceiver.sender.replaceTrack(newTrack);
        if (!isCurrentRequest() || !this.isCurrentMeeting(roomId, lifecycle) || this.pc !== pc) return null;
        if (newTrack && transceiver.direction === "inactive") {
          transceiver.direction = "sendonly";
          return { pc, renegotiate: true };
        }
        return { pc, renegotiate: false };
      }
      // Older WebRTC implementations have senders but no transceiver API.
      const sender = typeof pc.getSenders === "function"
        ? pc.getSenders().find((item) => item !== this.screenSender && item.track === oldTrack && oldTrack !== null)
        : undefined;
      if (sender && typeof sender.replaceTrack === "function") {
        await sender.replaceTrack(newTrack);
        return { pc, renegotiate: false };
      }
      if (sender) pc.removeTrack(sender);
      if (!newTrack) return { pc, renegotiate: Boolean(sender) };
      pc.addTrack(newTrack, stream ?? new MediaStream([newTrack]));
      return { pc, renegotiate: true };
    });
    this.mediaSenderQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private isCurrentPublishPc(pc: RTCPeerConnection, roomId: string, lifecycle: number): boolean {
    return this.isCurrentMeeting(roomId, lifecycle) && this.pc === pc && pc.signalingState !== "closed";
  }

  private enqueuePublishOffer(
    pc: RTCPeerConnection,
    roomId: string,
    lifecycle: number,
    options?: RTCOfferOptions,
  ): Promise<boolean> {
    const queues = this.publisherOfferQueues.get(pc) ?? new Map<number, Promise<void>>();
    const previous = queues.get(lifecycle) ?? Promise.resolve();
    const operation = previous.then(async () => {
      if (!this.isCurrentPublishPc(pc, roomId, lifecycle)) return false;

      const deadline = Date.now() + MeetingManagerImpl.PUBLISH_OFFER_STABLE_TIMEOUT_MS;
      while (pc.signalingState !== "stable") {
        if (!this.isCurrentPublishPc(pc, roomId, lifecycle)) return false;
        if (Date.now() >= deadline) {
          if (!this.isCurrentPublishPc(pc, roomId, lifecycle)) return false;
          console.warn("[meeting] publisher offer queue timed out waiting for stable signaling state", {
            roomId,
            signalingState: pc.signalingState,
          });
          throw new Error("publisher offer timed out waiting for stable signaling state");
        }
        await new Promise<void>((resolve) => window.setTimeout(resolve, MeetingManagerImpl.PUBLISH_OFFER_STABLE_POLL_MS));
      }

      if (!this.isCurrentPublishPc(pc, roomId, lifecycle)) return false;
      const offer = await pc.createOffer(options);
      await pc.setLocalDescription(offer);
      if (!this.isCurrentPublishPc(pc, roomId, lifecycle)) {
        pc.close();
        if (this.pc === pc) this.pc = null;
        return false;
      }
      this.sendPublishOffer(pc, offer, roomId);
      return true;
    });
    queues.set(lifecycle, operation.then(() => undefined, () => undefined));
    this.publisherOfferQueues.set(pc, queues);
    return operation;
  }

  private async renegotiatePublishTrack(pc: RTCPeerConnection | null, roomId: string, lifecycle: number, needed: boolean): Promise<void> {
    if (!needed || !pc || !this.isCurrentPublishPc(pc, roomId, lifecycle)) return;
    await this.enqueuePublishOffer(pc, roomId, lifecycle);
  }

  private async waitForPublishPC(roomId: string, lifecycle: number): Promise<RTCPeerConnection | null> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (!this.isCurrentMeeting(roomId, lifecycle)) return null;
      if (this.pc) return this.pc;
      await new Promise((resolve) => window.setTimeout(resolve, 100));
    }
    return this.isCurrentMeeting(roomId, lifecycle) ? this.pc : null;
  }

  setMuted(muted: boolean): void {
    const token = ++this.audioCaptureGeneration;
    if (muted) {
      // A queued final must not be transmitted after the user mutes.
      this.clearMinutesSegmentQueue();
      const roomId = this.meetingChannel;
      const lifecycle = this.lifecycle;
      const oldTrack = this.localTrack("audio");
      this.state = { ...this.state, muted: true, microphonePending: false, microphoneError: undefined };
      this.updateLocalTrack("audio", null);
      nsPipeline.stop();
      this.emit();
      this.sendLocalMediaState(roomId);
      if (oldTrack) {
        void this.replacePublishedTrack(
          "audio", oldTrack, null, null, roomId, lifecycle,
          () => token === this.audioCaptureGeneration && this.state.muted,
        ).then((result) => this.renegotiatePublishTrack(result?.pc ?? null, roomId, lifecycle, result?.renegotiate === true))
          .catch((error) => console.warn("[meeting] microphone track release failed", error));
      }
      return;
    }

    const hasLiveAudio = this.localStream?.getAudioTracks().some((track) => track.readyState === "live" && !track.muted) === true;
    this.state = { ...this.state, muted: false };
    if (hasLiveAudio && !this.state.microphoneError) {
      this.localStream?.getAudioTracks().forEach((track) => { track.enabled = true; });
      this.emit();
      this.sendLocalMediaState();
      return;
    }
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage !== "in-meeting") {
      this.emit();
      this.sendLocalMediaState();
      return;
    }
    this.state = { ...this.state, microphonePending: true };
    this.emit();
    this.sendLocalMediaState();
    void this.recoverMissingAudioTrack(token);
  }

  private monitorLocalMicrophone(): void {
    this.stopMicrophoneMonitor?.();
    this.stopMicrophoneMonitor = null;
    const track = this.localStream?.getAudioTracks()[0];
    if (!track) return;
    const lifecycle = this.lifecycle;
    const update = () => {
      if (lifecycle !== this.lifecycle || this.localStream?.getAudioTracks()[0] !== track) return;
      const error: MicrophoneError | undefined = track.readyState === "ended" ? "ended" : track.muted ? "paused" : undefined;
      this.state = { ...this.state, microphoneError: error, ...(error === "ended" ? { muted: true } : {}) };
      this.emit();
      this.sendLocalMediaState();
    };
    track.addEventListener("mute", update);
    track.addEventListener("unmute", update);
    track.addEventListener("ended", update);
    this.stopMicrophoneMonitor = () => {
      track.removeEventListener("mute", update);
      track.removeEventListener("unmute", update);
      track.removeEventListener("ended", update);
    };
    update();
  }

  /**
   * 会议内改名：先落本地身份（持久化 + 普通房间 profile:update），
   * 已在会内时再经服务器 meeting:rename 广播，让成员表/瓦片/聊天实时换名。
   */
  renameInMeeting(name: string): void {
    realTimeColab.setUserName(name);
    if (this.isMeetingRoom(this.meetingChannel) && this.state.stage === "in-meeting") {
      const selfId = this.clientId();
      this.state = {
        ...this.state,
        members: this.state.members.map((member) => member.uniqId === selfId ? { ...member, name } : member),
      };
      this.emit();
      this.sendMeeting("meeting:rename", { userName: name });
    }
  }

  /**
   * A meeting may have joined with video only when microphone capture failed
   * independently.  `localStream !== null` is not enough to decide whether
   * unmute can work: without an audio sender there is nothing for the SFU to
   * forward.  Recapture only the microphone, keep the live camera track, then
   * add/replace the audio sender and renegotiate when a new sender is needed.
   */
  private async recoverMissingAudioTrack(token: number): Promise<void> {
    if (this.recoveringAudioFor === token) return;
    const roomId = this.meetingChannel;
    const lifecycle = this.lifecycle;
    this.recoveringAudioFor = token;
    let recovered: MediaStream | null = null;
    let capturedAudioTrack: MediaStreamTrack | null = null;
    try {
      recovered = await acquireMeetingAudio(
        () => this.isCurrentMeeting(roomId, lifecycle) && token === this.audioCaptureGeneration && !this.state.muted,
      );
      const audioTrack = recovered.getAudioTracks()[0] ?? null;
      capturedAudioTrack = audioTrack;
      if (!audioTrack) throw new Error("meeting audio capture returned no audio track");
      if (!this.isCurrentMeeting(roomId, lifecycle) || token !== this.audioCaptureGeneration || this.state.muted) {
        recovered.getTracks().forEach((track) => track.stop());
        return;
      }

      audioTrack.enabled = true;
      const oldAudio = this.localTrack("audio");
      const result = await this.replacePublishedTrack(
        "audio", oldAudio, audioTrack, recovered, roomId, lifecycle,
        () => token === this.audioCaptureGeneration && !this.state.muted,
      );
      if (!result || !this.isCurrentMeeting(roomId, lifecycle) || token !== this.audioCaptureGeneration || this.state.muted) {
        recovered.getTracks().forEach((track) => track.stop());
        return;
      }

      this.updateLocalTrack("audio", audioTrack);
      this.state = { ...this.state, microphoneError: undefined };
      this.emit();
      this.sendLocalMediaState(roomId);
      await this.renegotiatePublishTrack(result.pc, roomId, lifecycle, result.renegotiate);
    } catch (error) {
      const failedTrackIsCurrent = () => Boolean(capturedAudioTrack)
        && this.isCurrentMeeting(roomId, lifecycle)
        && token === this.audioCaptureGeneration
        && !this.state.muted
        && this.localTrack("audio") === capturedAudioTrack;
      if (failedTrackIsCurrent()) {
        try {
          const released = await this.replacePublishedTrack(
            "audio", capturedAudioTrack, null, null, roomId, lifecycle,
            failedTrackIsCurrent,
          );
          await this.renegotiatePublishTrack(released?.pc ?? null, roomId, lifecycle, released?.renegotiate === true);
        } catch (cleanupError) {
          console.warn("[meeting] failed microphone sender cleanup", cleanupError);
        }
        if (failedTrackIsCurrent()) this.updateLocalTrack("audio", null);
        nsPipeline.stop();
      }
      recovered?.getTracks().forEach((track) => {
        if (!this.localStream?.getTracks().includes(track)) track.stop();
      });
      if (this.isCurrentMeeting(roomId, lifecycle) && token === this.audioCaptureGeneration && !this.state.muted) {
        this.state = {
          ...this.state,
          muted: true,
          microphoneError: microphoneErrorKind(error),
        };
        this.emit();
        this.sendLocalMediaState(roomId);
      }
      console.warn("[meeting] microphone recovery failed", error);
    } finally {
      if (this.recoveringAudioFor === token) this.recoveringAudioFor = null;
      if (this.isCurrentMeeting(roomId, lifecycle) && token === this.audioCaptureGeneration) {
        this.state = { ...this.state, microphonePending: false };
        this.emit();
        this.sendLocalMediaState(roomId);
      }
    }
  }

  setCameraOn(on: boolean): void {
    if (!on) {
      const token = ++this.videoCaptureGeneration;
      const roomId = this.meetingChannel;
      const lifecycle = this.lifecycle;
      const oldTrack = this.localTrack("video");
      this.state = { ...this.state, cameraOn: false };
      this.updateLocalTrack("video", null);
      this.emit();
      this.sendLocalMediaState(roomId);
      if (oldTrack) {
        void this.replacePublishedTrack(
          "video", oldTrack, null, null, roomId, lifecycle,
          () => token === this.videoCaptureGeneration && !this.state.cameraOn,
        ).then((result) => this.renegotiatePublishTrack(result?.pc ?? null, roomId, lifecycle, result?.renegotiate === true))
          .catch((error) => console.warn("[meeting] camera track release failed", error));
      }
      return;
    }
    const token = ++this.videoCaptureGeneration;
    this.state = { ...this.state, cameraOn: true, mediaError: undefined };
    // 迟获取媒体的可见重试入口：加入时 getUserMedia 失败（权限/无设备）后，
    // 用户重新开启摄像头会再次尝试获取并发布 —— 失败继续显式上报，不静默伪装成功。
    if (this.localStream?.getVideoTracks().some((track) => track.readyState === "live") !== true
      && this.isMeetingRoom(this.meetingChannel) && this.state.stage === "in-meeting") {
      void this.acquireLocalStream(token);
    }
    this.localStream?.getVideoTracks().forEach((t) => (t.enabled = on));
    this.emit();
    this.sendLocalMediaState();
  }

  /** Re-capture selected devices/processing and atomically replace publisher tracks. */
  async applyMediaSettings(): Promise<void> {
    const roomId = this.meetingChannel;
    const lifecycle = this.lifecycle;
    if (!this.isCurrentMeeting(roomId, lifecycle)) return;

    const requestedAudio = !this.state.muted;
    const requestedVideo = this.state.cameraOn;
    const audioToken = ++this.audioCaptureGeneration;
    const videoToken = ++this.videoCaptureGeneration;
    const { stream: next, microphoneError, mediaError } = await acquireMeetingMedia(
      { audio: requestedAudio, video: requestedVideo },
      () => this.isCurrentMeeting(roomId, lifecycle) && audioToken === this.audioCaptureGeneration && !this.state.muted,
    );
    if (!this.isCurrentMeeting(roomId, lifecycle)) {
      next.getTracks().forEach((track) => track.stop());
      return;
    }

    const currentAudio = this.localTrack("audio");
    const currentVideo = this.localTrack("video");
    const capturedAudio = next.getAudioTracks()[0] ?? null;
    const capturedVideo = next.getVideoTracks()[0] ?? null;
    const audioIsCurrent = audioToken === this.audioCaptureGeneration;
    const videoIsCurrent = videoToken === this.videoCaptureGeneration;
    const targetAudio = audioIsCurrent
      ? (requestedAudio ? capturedAudio ?? (currentAudio?.readyState === "live" ? currentAudio : null) : null)
      : currentAudio;
    const targetVideo = videoIsCurrent
      ? (requestedVideo ? capturedVideo ?? (currentVideo?.readyState === "live" ? currentVideo : null) : null)
      : currentVideo;
    if (targetAudio) targetAudio.enabled = !this.state.muted;
    if (targetVideo) targetVideo.enabled = this.state.cameraOn;

    try {
      let negotiationPc: RTCPeerConnection | null = null;
      let renegotiate = false;
      if (audioIsCurrent && targetAudio !== currentAudio) {
        const result = await this.replacePublishedTrack(
          "audio", currentAudio, targetAudio, next, roomId, lifecycle,
          () => audioToken === this.audioCaptureGeneration && (targetAudio === null ? this.state.muted : !this.state.muted),
        );
        if (result) {
          negotiationPc = result.pc;
          renegotiate ||= result.renegotiate;
          this.updateLocalTrack("audio", targetAudio);
        }
      }
      if (videoIsCurrent && targetVideo !== currentVideo) {
        const result = await this.replacePublishedTrack(
          "video", currentVideo, targetVideo, next, roomId, lifecycle,
          () => videoToken === this.videoCaptureGeneration && (targetVideo === null ? !this.state.cameraOn : this.state.cameraOn),
        );
        if (result) {
          negotiationPc = result.pc ?? negotiationPc;
          renegotiate ||= result.renegotiate;
          this.updateLocalTrack("video", targetVideo);
        }
      }

      next.getTracks().forEach((track) => {
        if (track !== this.localTrack("audio") && track !== this.localTrack("video")) track.stop();
      });
      const currentNs = settingsStore.get("nsMode") ?? "browser";
      if (!this.localTrack("audio") || currentNs !== "rnnoise" && currentNs !== "gtcrn") nsPipeline.stop();
      if (this.localTrack("video")) {
        await this.localTrack("video")!.applyConstraints({ degradationPreference: settingsStore.get("videoDegradation") } as MediaTrackConstraints).catch(() => undefined);
      }
      const publishPc = this.pc;
      if (publishPc) this.applyVideoCodecPreference(publishPc);
      await this.applyVideoSenderParameters(publishPc);
      this.state = {
        ...this.state,
        ...(videoIsCurrent ? { mediaError: requestedVideo && !this.localTrack("video") ? mediaError : undefined } : {}),
        ...(audioIsCurrent ? { microphoneError: requestedAudio && !this.localTrack("audio") ? microphoneError : undefined } : {}),
        ...(audioIsCurrent ? { microphonePending: false } : {}),
        ...(audioIsCurrent && requestedAudio && !this.localTrack("audio") ? { muted: true } : {}),
        ...(videoIsCurrent && requestedVideo && !this.localTrack("video") ? { cameraOn: false } : {}),
      };
      this.emit();
      this.sendLocalMediaState(roomId);
      await this.renegotiatePublishTrack(negotiationPc, roomId, lifecycle, renegotiate);
    } catch (error) {
      next.getTracks().forEach((track) => {
        if (track !== this.localTrack("audio") && track !== this.localTrack("video")) track.stop();
      });
      throw error;
    }
  }

  private applyMeetingVoiceLimit(pc: RTCPeerConnection, stats?: RTCStatsReport): void {
    const openMics = this.state.members.reduce((n, member) => n + Number(member.media?.muted === false), Number(!this.state.muted));
    void updateVoiceBandwidth(pc, this.state.members.length + 1, stats, this.egressLevel, openMics);
  }

  private applyEgressLevel(level: unknown): void {
    if (!isEgressLevel(level) || this.egressLevel === level) return;
    this.egressLevel = level;
    if (!this.pc) return;
    this.applyMeetingVoiceLimit(this.pc);
    void this.applyVideoSenderParameters(this.pc).catch(() => undefined);
  }

  private async applyVideoSenderParameters(pc: RTCPeerConnection | null): Promise<void> {
    if (!pc) return;
    const value = settingsStore.get("videoMaxBitrate") ?? "auto";
    const configuredBitrate = value === "auto" ? null : Number(value) * 1000;
    const adaptationBitrate = this.videoAdaptationLevel === 1 ? 650_000 : this.videoAdaptationLevel === 2 ? 320_000 : null;
    const screenAdaptationBitrate = this.videoAdaptationLevel === 1 ? 1_200_000 : this.videoAdaptationLevel === 2 ? 700_000 : null;
    const sources = this.state.members.reduce((count, member) =>
      count + Number(!!member.media?.cameraOn) + Number(!!member.media?.screenOn), 0)
      + pc.getSenders().filter((s) => s.track?.kind === "video").length;
    const sharedLimit = egressVideoLimit(this.egressLevel, this.state.members.length + 1, sources);
    for (const sender of pc.getSenders()) {
      if (sender.track?.kind !== "video") continue;
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) continue;
      const adaptiveLimit = sender === this.screenSender ? screenAdaptationBitrate : adaptationBitrate;
      const localLimit = configuredBitrate && adaptiveLimit
        ? Math.min(configuredBitrate, adaptiveLimit)
        : configuredBitrate ?? adaptiveLimit;
      const maxBitrate = sharedLimit ? Math.min(sharedLimit, localLimit ?? Infinity) : localLimit;
      if (params.encodings.every((encoding) => encoding.maxBitrate === (maxBitrate ?? undefined))) continue;
      params.encodings = params.encodings.map((encoding) => ({
        ...encoding,
        ...(maxBitrate ? { maxBitrate } : { maxBitrate: undefined }),
      }));
      await sender.setParameters(params).catch(() => undefined);
    }
  }

  private startAdaptiveVideoControl(pc: RTCPeerConnection): void {
    this.stopAdaptiveVideoControl();
    this.videoAdaptationLevel = 0;
    this.previousNetworkStats = null;
    this.adaptiveVideoTimer = window.setInterval(() => {
      void this.samplePublishNetwork(pc);
    }, 2_000);
  }

  private stopAdaptiveVideoControl(): void {
    if (this.adaptiveVideoTimer !== null) window.clearInterval(this.adaptiveVideoTimer);
    this.adaptiveVideoTimer = null;
    this.previousNetworkStats = null;
    this.networkSampleInFlight = false;
    this.videoAdaptationLevel = 0;
  }

  private async samplePublishNetwork(pc: RTCPeerConnection): Promise<void> {
    if (this.networkSampleInFlight || this.pc !== pc || meetingConnectionState(pc) === "closed") return;
    this.networkSampleInFlight = true;
    try {
      const stats = await pc.getStats();
      if (this.pc !== pc) return;
      this.applyMeetingVoiceLimit(pc, stats);
      if (this.egressLevel) await this.applyVideoSenderParameters(pc);
      if (this.pc !== pc) return;
      let availableOutgoingBitrate: number | undefined;
      let qualityLimitationReason: string | undefined;
      let rttMs: number | undefined;
      let packetsLost = 0;
      let packetsSent = 0;
      stats.forEach((raw) => {
        const report = raw as RTCStats & Record<string, unknown>;
        if (report.type === "candidate-pair" && (report.state === "succeeded" || report.nominated === true)) {
          const bitrate = typeof report.availableOutgoingBitrate === "number" ? report.availableOutgoingBitrate : undefined;
          if (bitrate !== undefined) availableOutgoingBitrate = Math.max(availableOutgoingBitrate ?? 0, bitrate);
          if (typeof report.currentRoundTripTime === "number") rttMs = report.currentRoundTripTime * 1000;
        }
        if (report.type === "outbound-rtp" && report.kind === "video") {
          if (typeof report.qualityLimitationReason === "string") qualityLimitationReason = report.qualityLimitationReason;
          if (typeof report.packetsSent === "number") packetsSent += report.packetsSent;
          if (typeof report.packetsLost === "number") packetsLost += report.packetsLost;
        }
      });
      const previous = this.previousNetworkStats;
      this.previousNetworkStats = { packetsSent, packetsLost };
      const metrics: MeetingNetworkMetrics = {
        ...(availableOutgoingBitrate !== undefined ? { availableOutgoingBitrate } : {}),
        ...(qualityLimitationReason ? { qualityLimitationReason } : {}),
        ...(rttMs !== undefined ? { rttMs } : {}),
      };
      if (previous && packetsSent > previous.packetsSent) {
        const sentDelta = packetsSent - previous.packetsSent;
        // packetsSent/packetsLost are kept separately below; only calculate loss
        // when the browser exposes a usable previous sample.
        const previousPacketsLost = previous.packetsLost;
        const lostDelta = Math.max(0, packetsLost - previousPacketsLost);
        if (sentDelta > 0) metrics.packetsLostRatio = lostDelta / Math.max(1, sentDelta + lostDelta);
      }
      if (Object.keys(metrics).length === 0) return;
      const next = nextVideoAdaptationLevel(metrics, this.videoAdaptationLevel);
      if (next === this.videoAdaptationLevel) return;
      this.videoAdaptationLevel = next;
      await this.applyVideoSenderParameters(pc);
      console.info(`[meeting] adaptive video level=${next}`, metrics);
    } catch (error) {
      console.debug("[meeting] network stats unavailable", error);
    } finally {
      this.networkSampleInFlight = false;
    }
  }

  /** 迟获取媒体（摄像头开关重试）：成功后清 mediaError 并经重协商真正发布。 */
  private async acquireLocalStream(token: number): Promise<void> {
    const roomId = this.meetingChannel;
    const lifecycle = this.lifecycle;
    let stream: MediaStream | null = null;
    let capturedVideoTrack: MediaStreamTrack | null = null;
    try {
      stream = await acquireMeetingVideo();
      const videoTrack = stream.getVideoTracks()[0] ?? null;
      capturedVideoTrack = videoTrack;
      if (!videoTrack) throw new Error("meeting camera capture returned no video track");
      if (!this.isCurrentMeeting(roomId, lifecycle) || token !== this.videoCaptureGeneration || !this.state.cameraOn) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      videoTrack.enabled = true;
      const oldVideo = this.localTrack("video");
      const result = await this.replacePublishedTrack(
        "video", oldVideo, videoTrack, stream, roomId, lifecycle,
        () => token === this.videoCaptureGeneration && this.state.cameraOn,
      );
      if (!result || !this.isCurrentMeeting(roomId, lifecycle) || token !== this.videoCaptureGeneration || !this.state.cameraOn) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      this.updateLocalTrack("video", videoTrack);
      this.state = { ...this.state, mediaError: undefined };
      this.emit();
      this.sendLocalMediaState(roomId);
      if (result.pc) this.applyVideoCodecPreference(result.pc);
      await this.applyVideoSenderParameters(result.pc);
      await this.renegotiatePublishTrack(result.pc, roomId, lifecycle, result.renegotiate);
    } catch (error) {
      const failedTrackIsCurrent = () => Boolean(capturedVideoTrack)
        && this.isCurrentMeeting(roomId, lifecycle)
        && token === this.videoCaptureGeneration
        && this.state.cameraOn
        && this.localTrack("video") === capturedVideoTrack;
      if (failedTrackIsCurrent()) {
        try {
          const released = await this.replacePublishedTrack(
            "video", capturedVideoTrack, null, null, roomId, lifecycle,
            failedTrackIsCurrent,
          );
          await this.renegotiatePublishTrack(released?.pc ?? null, roomId, lifecycle, released?.renegotiate === true);
        } catch (cleanupError) {
          console.warn("[meeting] failed camera sender cleanup", cleanupError);
        }
        if (failedTrackIsCurrent()) this.updateLocalTrack("video", null);
      }
      stream?.getTracks().forEach((track) => {
        if (!this.localStream?.getTracks().includes(track)) track.stop();
      });
      if (!this.isCurrentMeeting(roomId, lifecycle) || token !== this.videoCaptureGeneration || !this.state.cameraOn) return;
      this.state = {
        ...this.state,
        cameraOn: false,
        mediaError: mediaErrorKind(error),
      };
      this.emit();
      this.sendLocalMediaState(roomId);
      console.warn("[meeting] camera capture failed", error);
    }
  }
  /** 获取共享本地流（UI 预览 / 发布共用）。 */
  getLocalStream(): MediaStream | null {
    return this.localStream;
  }

  async joinMeeting(roomId: string): Promise<void> {
    if (this.state.inMeeting || this.state.stage === "joining") return;
    // 主会议或分组会议号必须符合受支持的格式；服务器仍校验会议是否存在及访问权限。
    if (!this.isMeetingRoom(roomId)) {
      console.warn("[meeting] 会议号格式无效:", roomId);
      return;
    }
    const lifecycle = ++this.lifecycle;
    this.audioCaptureGeneration += 1;
    this.videoCaptureGeneration += 1;
    this.recoveringAudioFor = null;
    this.state = { ...this.state, microphoneError: undefined, microphonePending: false };
    this.clearSubscribers();
    this.publishRecoveryAttempts = 0;
    this.publishReconnecting = false;
    this.publishOfferPc = null;
    this.meetingChannel = roomId;
    if (!meetingPeerConnectionConstructor() || typeof MediaStream === "undefined") {
      this.abortFailedJoin({ kind: "unsupported", message: t("meeting.unsupportedMedia", "当前浏览器不支持会议音视频，请更新浏览器或使用系统浏览器打开。") });
      return;
    }
    const defaultMicOn = settingsStore.get("meetingMicrophoneDefaultOn") ?? false;
    const defaultCameraOn = settingsStore.get("meetingCameraDefaultOn") ?? false;
    this.state = { ...this.state, roomId, title: undefined, hostId: undefined, breakoutMain: undefined, breakoutRooms: [], members: [], remoteTracks: [], muted: !defaultMicOn, cameraOn: defaultCameraOn, inviteStates: {}, applicationStates: {}, mediaError: undefined, meetingError: undefined, presentation: { mode: "", ownerId: "", epoch: 0, screenOwnerId: "", screenEpoch: 0, whiteboardActive: false, whiteboardLeaderId: "", whiteboardEpoch: 0, whiteboardVisible: false, whiteboardForceOpen: false, whiteboardFocusEpoch: 0, focusTarget: "", focusEpoch: 0, presenterId: "", presenterEpoch: 0, presenterTarget: "", presenterFollowEpoch: 0 }, minutes: { ...EMPTY_MINUTES }, minutesSubscription: { enabled: false } };
    this.setStage("joining");
    // 公网会议不能只依赖 STUN：云端 SFU 的 UDP 端口并不保证对所有客户端可达。
    // 先尽快取得短效 TURN；端点失败时最多等待 2.5s 后继续纯 STUN，不阻塞会议创建。
    await Promise.race([
      this.ensureMeetingTurnServers(),
      new Promise<void>((resolve) => window.setTimeout(resolve, 2500)),
    ]);
    if (!this.isCurrentMeeting(roomId, lifecycle)) return;
    // Snapshot the intent immediately before starting initial capture. Later
    // toggle operations advance the per-kind generation and take precedence.
    const requestedAudio = !this.state.muted;
    const requestedVideo = this.state.cameraOn;
    const joinAudioGeneration = this.audioCaptureGeneration;
    const joinVideoGeneration = this.videoCaptureGeneration;
    // meeting:join 同时完成会议 session 注册、成员快照和媒体授权。
    // WS 帧按发送顺序到达，join 帧先于 sdp 帧，服务器幂等登记。
    this.sendMeeting("meeting:join", {
      roomId,
      userName: realTimeColab.getUserName() ?? this.clientId().split(":", 1)[0],
    }, roomId);
    this.watchJoinAcknowledgement(roomId, lifecycle);
    this.sendLocalMediaState(roomId);
    this.startMeetingHeartbeat(roomId);
    this.broadcastSourceRoomStatus(true);
    this.state = { ...this.state, microphonePending: requestedAudio };
    this.emit();
    if (requestedAudio || requestedVideo) {
      console.log("[meeting] getUserMedia start", { roomId, requestedAudio, requestedVideo, secureContext: typeof window !== "undefined" && window.isSecureContext });
      try {
        const { stream, microphoneError, mediaError } = await acquireMeetingMedia(
          { audio: requestedAudio, video: requestedVideo },
          () => this.isCurrentMeeting(roomId, lifecycle)
            && joinAudioGeneration === this.audioCaptureGeneration
            && !this.state.muted,
        );
        if (!this.isCurrentMeeting(roomId, lifecycle)) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        const capturedAudio = stream.getAudioTracks()[0] ?? null;
        const capturedVideo = stream.getVideoTracks()[0] ?? null;
        const audioIsCurrent = joinAudioGeneration === this.audioCaptureGeneration;
        const videoIsCurrent = joinVideoGeneration === this.videoCaptureGeneration;
        if (audioIsCurrent) {
          const audioTrack = requestedAudio ? capturedAudio : null;
          if (audioTrack) audioTrack.enabled = !this.state.muted;
          this.updateLocalTrack("audio", audioTrack);
        }
        if (videoIsCurrent) {
          const videoTrack = requestedVideo ? capturedVideo : null;
          if (videoTrack) videoTrack.enabled = this.state.cameraOn;
          this.updateLocalTrack("video", videoTrack);
        }
        // Discard initial tracks for media the user toggled while GUM was
        // pending. A toggle's own capture owns the latest generation.
        stream.getTracks().forEach((track) => {
          if (track !== this.localTrack("audio") && track !== this.localTrack("video")) track.stop();
        });
        const audioTrack = this.localTrack("audio");
        const videoTrack = this.localTrack("video");
        this.state = {
          ...this.state,
          ...(audioIsCurrent ? {
            muted: !requestedAudio || !audioTrack,
            microphoneError,
          } : {}),
          ...(videoIsCurrent ? {
            cameraOn: requestedVideo && Boolean(videoTrack),
            mediaError,
          } : {}),
        };
        this.monitorLocalMicrophone();
        console.log("[meeting] getUserMedia ok", stream.getTracks().map((track) => ({ kind: track.kind, readyState: track.readyState })));
        this.emit();
        this.sendLocalMediaState(roomId);
      } catch (error) {
        if (!this.isCurrentMeeting(roomId, lifecycle)) return;
        this.state = {
          ...this.state,
          ...(joinAudioGeneration === this.audioCaptureGeneration ? {
            muted: true,
            microphoneError: requestedAudio ? microphoneErrorKind(error) : undefined,
          } : {}),
          ...(joinVideoGeneration === this.videoCaptureGeneration ? {
            cameraOn: false,
            mediaError: mediaErrorKind(error),
          } : {}),
        };
        this.emit();
        console.warn("[meeting] enabled meeting media capture failed; joining in receive-only mode", error);
      } finally {
        if (this.isCurrentMeeting(roomId, lifecycle)
          && joinAudioGeneration === this.audioCaptureGeneration) {
          this.state = { ...this.state, microphonePending: false };
          this.emit();
          this.sendLocalMediaState(roomId);
        }
      }
    } else {
      if (joinAudioGeneration === this.audioCaptureGeneration) {
        this.updateLocalTrack("audio", null);
        this.state = { ...this.state, muted: true, microphonePending: false, microphoneError: undefined };
      }
      if (joinVideoGeneration === this.videoCaptureGeneration) {
        this.updateLocalTrack("video", null);
        this.state = { ...this.state, cameraOn: false, mediaError: undefined };
      }
      this.monitorLocalMicrophone();
      this.emit();
      this.sendLocalMediaState(roomId);
    }
    if (!this.isCurrentMeeting(roomId, lifecycle)) {
      this.localStream?.getTracks().forEach((track) => track.stop());
      this.localStream = null;
      return;
    }
    try {
      await this.createPublishPC(roomId, lifecycle);
    } catch (error) {
      if (this.isCurrentMeeting(roomId, lifecycle)) {
        console.warn("[meeting] 发布端 PC 创建失败", error);
        this.sendMeeting("meeting:leave", {}, roomId);
        this.abortFailedJoin({ kind: (error as Error)?.name === "NotSupportedError" ? "unsupported" : "unavailable", message: t("meeting.mediaConnectFailed", "无法建立会议音视频连接，请检查浏览器和网络后重试。") });
      }
    }
  }

  async leaveMeeting(): Promise<void> {
    // MeetingRoom 和路由页都可能在退出时触发清理；只允许第一份清理流程发信令。
    if (this.state.stage === "idle" || this.state.stage === "leaving") return;
    const leavingChannel = this.meetingChannel;
    ++this.lifecycle;
    this.clearSubscribers();
    this.publishRecoveryAttempts = 0;
    this.publishReconnecting = false;
		this.publishOfferPc = null;
		this.stopMeetingHeartbeat();
		this.broadcastSourceRoomStatus(false);
		this.flushMinutesSegmentQueue(leavingChannel);
		this.setStage("leaving");
		this.sendMeeting("meeting:leave", {}, leavingChannel);
		this.clearMinutesSegmentQueue();
    this.rejectMeetingAIRequests();
    this.screenSender = null;
    this.stopAdaptiveVideoControl();
    if (this.pc) {
      this.pc.getSenders().forEach((s) => s.track?.stop());
      if (this.screenSender) this.pc.removeTrack(this.screenSender);
      this.pc.close();
      this.pc = null;
    }
    this.stopMicrophoneMonitor?.();
    this.stopMicrophoneMonitor = null;
    this.localStream?.getTracks().forEach((t) => t.stop());
    // RNNoise/GTCRN owns a raw microphone stream outside localStream.
    // Release it explicitly when the meeting ends.
    nsPipeline.stop();
    this.localStream = null;
    this.meetingChannel = "";
    const defaultMicOn = settingsStore.get("meetingMicrophoneDefaultOn") ?? false;
    const defaultCameraOn = settingsStore.get("meetingCameraDefaultOn") ?? false;
    this.state = { ...this.state, roomId: undefined, title: undefined, hostId: undefined, breakoutMain: undefined, breakoutRooms: [], members: [], remoteTracks: [], muted: !defaultMicOn, cameraOn: defaultCameraOn, screenOn: false, presentation: { mode: "", ownerId: "", epoch: 0, screenOwnerId: "", screenEpoch: 0, whiteboardActive: false, whiteboardLeaderId: "", whiteboardEpoch: 0, whiteboardVisible: false, whiteboardForceOpen: false, whiteboardFocusEpoch: 0, focusTarget: "", focusEpoch: 0, presenterId: "", presenterEpoch: 0, presenterTarget: "", presenterFollowEpoch: 0 }, inviteStates: {}, minutes: { ...EMPTY_MINUTES }, minutesSubscription: { enabled: false } };
    this.setStage("idle");
  }

  async startScreenShare(): Promise<void> {
    if (this.state.screenOn) {
      this.stopScreenShare();
      return;
    }
    const roomId = this.meetingChannel;
    const lifecycle = this.lifecycle;
    if (!this.isMeetingRoom(roomId) || !this.isCurrentMeeting(roomId, lifecycle)) return;
    let startedScreenTrack: MediaStreamTrack | null = null;
    try {
      const screen = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      const track = screen.getVideoTracks()[0];
      startedScreenTrack = track ?? null;
      if (!track) {
        screen.getTracks().forEach((item) => item.stop());
        return;
      }
      track.addEventListener("ended", () => {
        if (this.screenSender?.track !== track) return;
        void this.stopScreenShareInternal(true);
      }, { once: true });
      if (track.readyState !== "live") {
        screen.getTracks().forEach((item) => item.stop());
        return;
      }
      const pc = await this.waitForPublishPC(roomId, lifecycle);
      if (track.readyState !== "live" || !pc || !this.isCurrentMeeting(roomId, lifecycle) || this.pc !== pc) {
        screen.getTracks().forEach((item) => item.stop());
        return;
      }
      this.claimPresentation("screen");
      this.screenSender = pc.addTrack(track, screen);
      this.state = { ...this.state, screenOn: true };
      this.emit();
      this.sendLocalMediaState(roomId);
      // addTrack 后必须重协商：新 offer → 服务器 answer（发布 PC 通道）
      const offerSent = await this.enqueuePublishOffer(pc, roomId, lifecycle);
      if (!offerSent) return;
      // 结束共享时清理（浏览器停止共享按钮 / switchMeeting 主动停轨）
    } catch (error) {
      if (startedScreenTrack && this.isCurrentMeeting(roomId, lifecycle) && this.screenSender?.track === startedScreenTrack) {
        void this.stopScreenShareInternal(false);
      } else if (startedScreenTrack && this.screenSender?.track !== startedScreenTrack) {
        startedScreenTrack.stop();
      }
      const name = (error as DOMException)?.name;
      if (name === "NotAllowedError" || name === "AbortError") return;
      console.warn("[meeting] screen-share start failed", error);
      // 屏幕共享失败必须可见 —— 静默无响应会让用户误以为已共享。
      alertUseMUI(t("meeting.screenShareFailed", "屏幕共享启动失败"), 3000, { kind: "error" });
    }
  }

  /** 停止屏幕共享并重协商（移除 track 后需再次 offer）。 */
  stopScreenShare(): void {
    void this.stopScreenShareInternal(true);
  }

  private async stopScreenShareInternal(notifyPresentation: boolean): Promise<void> {
    const pc = this.pc;
    const roomId = this.meetingChannel;
    const lifecycle = this.lifecycle;
    const sender = this.screenSender;
    this.screenSender = null;
    if (sender?.track) {
      try { sender.track.stop(); } catch { /* 已停止 */ }
    }
    if (!this.state.screenOn && !sender) return;
    this.state = { ...this.state, screenOn: false };
    this.emit();
    this.sendLocalMediaState(roomId);
    if (notifyPresentation) this.releasePresentation();
    if (pc && sender) {
      try {
        pc.removeTrack(sender);
        await this.enqueuePublishOffer(pc, roomId, lifecycle);
      } catch { /* PC 已关或协商失败：下行随 leave 重建 */ }
    }
  }

  // ── 信令直发（绕开 publish，直接构造 Type=meeting:*）────────────────
  private sendMeeting(type: string, data: any, channel?: string): void {
    const targetChannel = channel ?? this.meetingChannel;
    if (type !== "meeting:create" && !this.isMeetingRoom(targetChannel)) {
      console.warn(`[meeting] 丢弃无房间信令: ${type}`);
      return;
    }
    const payload = type === "meeting:join" && data && typeof data === "object"
      ? { ...data, sourceRoomId: data.sourceRoomId || this.state.sourceRoomId || settingsStore.get("roomId") || "" }
      : data;
    realTimeColab.sendMeetingMessage(type, payload, targetChannel);
  }

  // 原始房间广播本端会议状态：让 sourceRoom 在线者看到「在会议中」并可点申请加入。
  // 走 broadcastSignal（普通房间信令通道），不经过 sendMeeting 的会议房间守卫。
  // 注意：用 presence:meeting（非 meeting:* 前缀），否则 colabLib 会把它路由到 meetingHandler。
  private broadcastSourceRoomStatus(inMeeting: boolean): void {
    const sourceRoomId = this.state.sourceRoomId || settingsStore.get("roomId") || "";
    if (!sourceRoomId) return;
    realTimeColab.broadcastSignal({
      type: "presence:meeting",
      roomId: this.state.roomId ?? "",
      inMeeting,
      title: this.state.title ?? "",
    });
  }

  /** 创建会议：向服务器申请一个 4 位会议号，回包到达后 resolve 该号。 */
  createMeeting(title?: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (this.state.inMeeting || this.state.stage === "joining") {
        reject(new Error(t("meeting.alreadyInMeeting", "当前已在会议中")));
        return;
      }
      // 快速失败：WS 未连接时 sendMeetingMessage 会被静默丢弃，直接空等 5s 超时。
      if (!realTimeColab.isConnected()) {
        reject(new Error("未连接服务器，请检查网络后重试"));
        return;
      }
      const fail = (msg: string) => {
        clearTimeout(timeout);
        this.resolveCreate = null;
        this.rejectCreate = null;
        reject(new Error(msg));
      };
      const timeout = setTimeout(() => fail("创建会议超时"), 5000);
      this.rejectCreate = (e: Error) => fail(e.message);
      this.resolveCreate = (id: string) => {
        clearTimeout(timeout);
        this.resolveCreate = null;
        this.rejectCreate = null;
        this.meetingChannel = id;
        this.state = { ...this.state, roomId: id, hostId: this.clientId(), title: (title ?? "").trim() || undefined };
        this.emit();
        resolve(id);
      };
      this.sendMeeting("meeting:create", { title: (title ?? "").trim() || undefined });
    });
  }

  // ── 发布 PC ─────────────────────────────────────────────
  updateMeetingTitle(title: string): void {
    if (!this.isMeetingRoom(this.meetingChannel)) return;
    const nextTitle = limitMeetingTitle(title.trim());
    this.state = { ...this.state, title: nextTitle || undefined };
    this.emit();
    this.sendMeeting("meeting:update", { title: nextTitle }, this.meetingChannel);
  }

  private async createPublishPC(expectedRoomId = this.meetingChannel, expectedLifecycle = this.lifecycle, extraTracks: MediaStreamTrack[] = []): Promise<void> {
    const PeerConnection = meetingPeerConnectionConstructor();
    if (!PeerConnection) throw new DOMException("WebRTC is unavailable", "NotSupportedError");
    const pc = new PeerConnection(this.rtcConfig());
    this.pc = pc;
    try {
      if (typeof pc.addTrack !== "function") throw new DOMException("WebRTC track publishing is unavailable", "NotSupportedError");
      configurePublishPeerConnection(pc, this.localStream, extraTracks);
      const screenTrack = extraTracks.find((track) => track === this.screenSender?.track);
      if (screenTrack) this.screenSender = pc.getSenders().find((sender) => sender.track === screenTrack) ?? null;
      this.applyVideoCodecPreference(pc);
      pc.onicecandidate = (ev) => {
        if (ev.candidate && this.isCurrentMeeting(expectedRoomId, expectedLifecycle) && this.pc === pc) {
          this.sendMeeting("meeting:ice", { candidate: ev.candidate.toJSON() }, expectedRoomId);
        }
      };
      pc.ontrack = (ev) => {
        if (!this.isCurrentMeeting(expectedRoomId, expectedLifecycle) || this.pc !== pc) return;
        const uid = this.currentTrackPublisher ?? "";
        this.addRemote(uid, ev.streams[0] ?? new MediaStream([ev.track]), ev.track.kind === "audio" ? "audio" : "video", ev.track);
      };
      const onConnectionStateChange = () => {
        if (!this.isCurrentMeeting(expectedRoomId, expectedLifecycle) || this.pc !== pc) return;
        if (meetingConnectionState(pc) === "connected") {
          // 恢复成功：清计数（下次断连重新有界重试），并刷新可能已过期的 TURN 凭据
          this.publishRecoveryAttempts = 0;
          this.publishReconnecting = false;
          void this.ensureMeetingTurnServers();
        } else if (meetingConnectionState(pc) === "disconnected" || meetingConnectionState(pc) === "failed") {
          this.beginPublishRecovery(expectedRoomId, expectedLifecycle);
        }
      };
      if (typeof (pc as { connectionState?: string }).connectionState === "string") pc.onconnectionstatechange = onConnectionStateChange;
      else pc.oniceconnectionstatechange = onConnectionStateChange;
      this.startAdaptiveVideoControl(pc);
      const sent = await this.enqueuePublishOffer(pc, expectedRoomId, expectedLifecycle);
      if (!sent) {
        if (this.pc === pc) this.pc = null;
        pc.close();
        return;
      }
    } catch (error) {
      if (this.pc === pc) this.pc = null;
      pc.close();
      throw error;
    }
  }

  /** Apply the persisted codec preference to every local video transceiver before SDP offer creation. */
  private applyVideoCodecPreference(pc: RTCPeerConnection): void {
    const priority = settingsStore.get("videoCodecPriority") as VideoCodecPrioritySetting;
    if (!priority || priority === "auto") return;
    if (typeof RTCRtpSender === "undefined" || typeof pc.getTransceivers !== "function") return;
    let capabilities: RTCRtpCapabilities | null | undefined;
    try {
      capabilities = RTCRtpSender.getCapabilities?.("video");
    } catch (error) {
      console.warn("[meeting] video codec capabilities unavailable", error);
      return;
    }
    if (!capabilities?.codecs?.length) return;
    const ordered = orderVideoCodecs(priority, capabilities.codecs);
    if (!ordered) return;
    for (const transceiver of pc.getTransceivers()) {
      if (transceiver.sender.track?.kind !== "video") continue;
      try {
        transceiver.setCodecPreferences(ordered);
      } catch (error) {
        // Unsupported codec preferences must not prevent the meeting from joining.
        console.warn("[meeting] video codec preference ignored", error);
      }
    }
  }

  /** 发布方向的 offer 统一入口：记录发出 offer 的 PC，answer/ICE 据此做会话绑定。 */
  private sendPublishOffer(pc: RTCPeerConnection, offer: RTCSessionDescriptionInit, roomId: string): void {
    this.publishOfferPc = pc;
    this.sendMeeting("meeting:sdp", { type: "offer", sdp: pc.localDescription?.sdp ?? offer.sdp }, roomId);
  }

  private flushMeetingIce(publisherId: string, pc: RTCPeerConnection): void {
    const pending = this.pendingMeetingIce.get(publisherId) ?? [];
    this.pendingMeetingIce.delete(publisherId);
    for (const candidate of pending) void pc.addIceCandidate(candidate).catch(() => undefined);
  }

  // ── 媒体断连自愈（网络抖动导致单通的修复）────────────────────────
  // 上行（publish PC）死亡 = 其他人听不到你；下行（subscriber PC）死亡 =
  // 你听不到别人。WS 聊天有自动重连所以"其他通讯都正常"，媒体 PC 必须自愈。

  /** 发布 PC disconnected/failed：先 ICE restart（保轨不重采），有界重试后重建。 */
  private beginPublishRecovery(roomId: string, lifecycle: number): void {
    if (!this.isCurrentMeeting(roomId, lifecycle) || this.publishReconnecting) return;
    if (this.publishRecoveryAttempts >= MeetingManagerImpl.PUBLISH_RECOVERY_MAX_ATTEMPTS) {
      console.warn("[meeting] 发布连接多次恢复失败，停止重试（等待重进会议）");
      return;
    }
    this.publishReconnecting = true;
    this.publishRecoveryAttempts++;
    const pc = this.pc;
    if (!pc || meetingConnectionState(pc) === "closed") {
      this.publishReconnecting = false;
      return;
    }
    console.warn(`[meeting] 发布连接断连，ICE restart（第 ${this.publishRecoveryAttempts} 次）`);
    void (async () => {
      try {
        // 凭据可能已过期：中继场景 restart 必须带新凭据才可能拿到新 allocation
        await Promise.race([
          this.ensureMeetingTurnServers(),
          new Promise<void>((resolve) => window.setTimeout(resolve, 1500)),
        ]);
        if (!this.isCurrentMeeting(roomId, lifecycle) || this.pc !== pc) return;
        await this.enqueuePublishOffer(pc, roomId, lifecycle, { iceRestart: true });
      } catch (error) {
        console.warn("[meeting] 发布 ICE restart 失败", error);
      } finally {
        // 重连窗口开启；若 restart 未能在重试间隔内恢复，onconnectionstatechange
        // 不会再触发（状态停留在 disconnected），由定时器驱动下一次尝试
        window.setTimeout(() => {
          this.publishReconnecting = false;
          if (
            this.isCurrentMeeting(roomId, lifecycle) &&
            this.pc &&
            meetingConnectionState(this.pc) !== "connected" &&
            meetingConnectionState(this.pc) !== "closed"
          ) {
            this.beginPublishRecovery(roomId, lifecycle);
          }
        }, MeetingManagerImpl.PUBLISH_RECOVERY_RETRY_MS);
      }
    })();
  }

  /** TURN 凭据更新后热应用到全部会议 PC（Chrome 支持在途连接 setConfiguration）。 */
  private applyTurnToMeetingPcs(): void {
    if (this.meetingTurnServers.length === 0) return;
    const config = this.rtcConfig();
    for (const pc of [this.pc, ...this.subscribers.values()]) {
      if (!pc || meetingConnectionState(pc) === "closed") continue;
      try {
        pc.setConfiguration(config);
      } catch {
        // 浏览器可能拒绝在途配置更新：忽略，restart 时仍会用新凭据重建候选
      }
    }
  }

  /** 订阅 PC 降级（disconnected）：宽限期后仍未 connected 则提前重建订阅，不等 failed。 */
  private markSubscriberDegraded(publisherId: string, roomId: string, lifecycle: number, pc: RTCPeerConnection): void {
    if (this.subscriberDegradedTimers.has(publisherId)) return;
    const timer = window.setTimeout(() => {
      this.subscriberDegradedTimers.delete(publisherId);
      if (
        !this.isCurrentMeeting(roomId, lifecycle) ||
        this.subscribers.get(publisherId) !== pc ||
        meetingConnectionState(pc) === "connected" ||
        meetingConnectionState(pc) === "closed"
      ) {
        return;
      }
      console.warn(`[meeting] 订阅 ${publisherId} 宽限期未恢复，重建订阅`);
      this.restartSubscriber(publisherId);
    }, MeetingManagerImpl.SUBSCRIBER_DEGRADED_GRACE_MS);
    this.subscriberDegradedTimers.set(publisherId, timer);
  }

  private clearSubscriberDegradedTimer(publisherId: string): void {
    const timer = this.subscriberDegradedTimers.get(publisherId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.subscriberDegradedTimers.delete(publisherId);
    }
  }

  private clearAllDegradedTimers(): void {
    for (const timer of this.subscriberDegradedTimers.values()) window.clearTimeout(timer);
    this.subscriberDegradedTimers.clear();
  }

  private clearSubscribers(): void {
    this.egressLevel = 0;
    this.clearSubscriptionRetry();
    this.clearAllDegradedTimers();
    this.subscriptionRecoveryCycles.clear();
    this.subscriberAnswers.clear();
    this.subscriberOfferQueues.clear();
    this.subscriberRestartIds.clear();
    this.pendingMeetingIce.clear();
    this.subscribed.clear();
    const peers = [...this.subscribers.values()];
    this.subscribers.clear();
    for (const pc of peers) pc.close();
  }

  private closeSubscriber(publisherId: string): void {
    const pc = this.subscribers.get(publisherId);
    this.subscribers.delete(publisherId);
    this.subscribed.delete(publisherId);
    this.subscriberAnswers.delete(publisherId);
    this.subscriberOfferQueues.delete(publisherId);
    this.subscriberRestartIds.delete(publisherId);
    this.pendingMeetingIce.delete(publisherId);
    this.clearSubscriptionRetry(publisherId);
    this.clearSubscriberDegradedTimer(publisherId);
    pc?.close();
  }

  private restartSubscriber(publisherId: string): void {
    this.closeSubscriber(publisherId);
    this.removeRemoteTracksOf(publisherId);
    const attempts = this.subscriptionRecoveryCycles.get(publisherId) ?? 0;
    if (attempts >= 3 || !this.state.members.some((member) => member.uniqId === publisherId)) return;
    this.subscriptionRecoveryCycles.set(publisherId, attempts + 1);
    // A normal subscribe request reuses the existing SFU PC. The restart ID
    // replaces that PC once and lets retries replay the replacement offer.
    this.subscriberRestartIds.set(publisherId, `${Date.now()}-${++this.subscriberRestartSequence}`);
    this.subscribeToPeer(publisherId);
  }

  // 订阅收到的 offer/answer 时用于标识当前发布者（订阅场景）
  private currentTrackPublisher = "";

  private rtcConfig(): RTCConfiguration {
    return {
      iceServers: [
        { urls: "stun:ecs.letshare.fun:3478" },
        { urls: "stun:stun.l.google.com:19302" },
        ...this.meetingTurnServers,
      ],
      iceTransportPolicy: "all",
      bundlePolicy: "max-bundle",
      rtcpMuxPolicy: "require",
    };
  }

  /** 拉取会议所需的短效 TURN 配置；共享在途请求，避免同一页面重复打端点。 */
  private async ensureMeetingTurnServers(): Promise<void> {
    const now = Date.now();
    if (this.meetingTurnExpiresAt > now + 60_000) return;
    if (this.meetingTurnFetch) return this.meetingTurnFetch;
    // 上次拉取曾失败：短冷却避免轰击端点，但不无限静默 —— 无 TURN 时严格 NAT
    // 用户媒体直接建不起来（单通根因之一），冷却后必须允许重试。
    if (this.meetingTurnLastFetchAt > now - 5_000) return;
    this.meetingTurnFetch = (async () => {
      this.meetingTurnLastFetchAt = Date.now();
      try {
        // A stalled HTTP request must not monopolize this shared promise
        // across subsequent network changes or attempts to join.
        const signal = typeof AbortSignal === "undefined" ? undefined : AbortSignal.timeout?.(8_000);
        const response = await fetchTurnCredentials(signal);
        this.meetingTurnServers = (response.ice_servers ?? []).map((server: TurnIceServer) => ({
          urls: server.urls,
          username: server.username,
          credential: server.credential,
        }));
        this.meetingTurnExpiresAt = response.ttl_seconds > 0 ? Date.now() + response.ttl_seconds * 1000 : 0;
        // One update per credential response, including a response that
        // arrives after join's timeout. New PCs already use rtcConfig().
        this.applyTurnToMeetingPcs();
        console.log(`[meeting] TURN 凭据已更新 ttl=${response.ttl_seconds}s servers=${this.meetingTurnServers.length}`);
      } catch (error) {
        if (this.meetingTurnExpiresAt > Date.now()) {
          console.warn("[meeting] TURN 续期失败，保留有效凭据", error);
          return;
        }
        this.meetingTurnServers = [];
        this.meetingTurnExpiresAt = 0;
        console.warn("[meeting] TURN 凭据拉取失败，退化为 STUN", error);
      } finally {
        this.meetingTurnFetch = null;
      }
    })();
    return this.meetingTurnFetch;
  }

  // ── 订阅其它成员 ────────────────────────────────────────
  private subscribeToPeer(memberId: string, published?: boolean): void {
    // The SFU sends an offer when the first packet arrives. Older servers
    // omit this field, so retain the original request path for them.
    if (published === false) return;
    const roomId = this.meetingChannel;
    const lifecycle = this.lifecycle;
    if (!this.isMeetingRoom(roomId) || !this.isCurrentMeeting(roomId, lifecycle) || this.subscribed.has(memberId) || memberId === this.clientId()) return;
    this.subscribed.add(memberId);
    this.clearSubscriptionRetry(memberId);
    const restartId = this.subscriberRestartIds.get(memberId);
    const request = () => this.sendMeeting("meeting:sdp", { type: "offer", to: memberId, restartId }, roomId);
    request();
    let tries = 0;
    const timer = window.setInterval(() => {
      if (this.subscriptionRetryTimers.get(memberId) !== timer) return;
      if (!this.isCurrentMeeting(roomId, lifecycle)) {
        this.clearSubscriptionRetry(memberId);
        return;
      }
      const pc = this.subscribers.get(memberId);
      const media = this.state.members.find((member) => member.uniqId === memberId)?.media;
      const hasAudio = this.state.remoteTracks.some((remote) =>
        remote.uniqId === memberId && remote.kind === "audio" && remote.track?.readyState === "live",
      );
      const phase = subscriptionPhase(media, pc && meetingConnectionState(pc), hasAudio);
      if (phase === "ready") {
        this.subscriptionRecoveryCycles.delete(memberId);
        this.clearSubscriptionRetry(memberId);
        return;
      }
      if (phase === "idle" || ++tries >= 5) {
        this.clearSubscriptionRetry(memberId);
        // An unanswered request is not a subscription. Release the pending
        // flag for the next publish event, without closing a live video PC.
        if (!pc) this.subscribed.delete(memberId);
        return;
      }
      request();
    }, 1200);
    this.subscriptionRetryTimers.set(memberId, timer);
  }

  private ensureSubscriber(publisherId: string, roomId: string, lifecycle: number): RTCPeerConnection | null {
    const existing = this.subscribers.get(publisherId);
    if (existing) return existing;
    const PeerConnection = meetingPeerConnectionConstructor();
    if (!PeerConnection) return null;
    const pc = new PeerConnection(this.rtcConfig());
    this.subscribers.set(publisherId, pc);
    this.subscribed.add(publisherId);
    const restartId = this.subscriberRestartIds.get(publisherId);
    pc.onicecandidate = (ev) => {
      if (ev.candidate && this.isCurrentMeeting(roomId, lifecycle) && this.subscribers.get(publisherId) === pc) {
        this.sendMeeting("meeting:ice", { candidate: ev.candidate.toJSON(), to: publisherId, restartId }, roomId);
      }
    };
    pc.ontrack = (ev) => {
      if (!this.isCurrentMeeting(roomId, lifecycle) || this.subscribers.get(publisherId) !== pc) return;
      this.addRemote(publisherId, ev.streams[0] ?? new MediaStream([ev.track]), ev.track.kind === "audio" ? "audio" : "video", ev.track);
    };
    const onConnectionStateChange = () => {
      if (!this.isCurrentMeeting(roomId, lifecycle) || this.subscribers.get(publisherId) !== pc) return;
      if (meetingConnectionState(pc) === "connected") {
        this.clearSubscriberDegradedTimer(publisherId);
        void this.ensureMeetingTurnServers();
        return;
      }
      // disconnected：不立即拆连接 —— 短暂抖动通常自行恢复。挂宽限观察，
      // 到期仍未 connected 则提前重建订阅（不等浏览器拖到 failed 的几十秒）。
      if (meetingConnectionState(pc) === "disconnected") {
        this.markSubscriberDegraded(publisherId, roomId, lifecycle, pc);
        return;
      }
      this.clearSubscriberDegradedTimer(publisherId);
      if (meetingConnectionState(pc) === "failed" || meetingConnectionState(pc) === "closed") {
        this.restartSubscriber(publisherId);
      }
    };
    if (typeof (pc as { connectionState?: string }).connectionState === "string") pc.onconnectionstatechange = onConnectionStateChange;
    else pc.oniceconnectionstatechange = onConnectionStateChange;
    return pc;
  }

  /** 移除某成员的全部远端轨（订阅 PC 失败/成员离开时调用）。 */
  private removeRemoteTracksOf(memberId: string): void {
    if (!this.state.remoteTracks.some((t) => t.uniqId === memberId)) return;
    this.state = {
      ...this.state,
      remoteTracks: this.state.remoteTracks.filter((t) => t.uniqId !== memberId),
    };
    this.emit();
  }

  /** 屏幕共享轨（null = 未共享）。 */
  getScreenTrack(): MediaStreamTrack | null {
    return this.screenSender?.track ?? null;
  }

  // ── 信令接收（colabLib 转发：type=外层 meeting:*，data=内层 payload，channel=外层频道）──────────
  private handleSignal(type: string, data: any, channel?: string): void {
    switch (type) {
      case "meeting:bandwidth":
        if (isMeetingChannelEvent(channel, this.meetingChannel)) this.applyEgressLevel(data?.level);
        return;
      case "meeting:info": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
        const host = data?.host as string | undefined;
        const title = typeof data?.title === "string" ? data.title : undefined;
        const incomingPresentation = this.parsePresentation(data?.presentation);
        const incomingMinutes = this.parseMinutes(data?.minutes);
        const joined = data?.joined === true;
        const incomingMinutesSubscription: MeetingMinutesSubscription | null = data?.minutesSubscription && typeof data.minutesSubscription.enabled === "boolean"
          ? { enabled: data.minutesSubscription.enabled }
          : joined ? { enabled: true } : null;
        // `meeting:info` is sent only after the server has validated the room
        // and registered this participant. Treat that acknowledgement as the
        // logical join boundary. Local media and the publish PC are separate
        // capabilities: a user without a camera/microphone must still be able
        // to chat, subscribe, share later, or open the whiteboard.
        const stage = joined && this.state.stage === "joining" ? "in-meeting" : this.state.stage;
        if (joined) this.clearJoinAckTimer();
        if (host || title !== undefined || incomingPresentation || incomingMinutes || incomingMinutesSubscription || joined) {
          this.state = {
            ...this.state,
            stage,
            inMeeting: stage === "in-meeting",
            hostId: host || this.state.hostId,
            title: title === undefined ? this.state.title : title || undefined,
            presentation: incomingPresentation ?? this.state.presentation,
            minutes: incomingMinutes ? { ...incomingMinutes, consented: this.state.stage === "in-meeting" && (this.state.minutes.running || !!this.state.minutes.captionActive) && (incomingMinutes.running || !!incomingMinutes.captionActive) && this.state.minutes.consented } : incomingMinutesSubscription?.enabled === false ? { ...this.state.minutes, summary: undefined, finalSummary: undefined } : this.state.minutes,
            minutesSubscription: incomingMinutesSubscription ?? this.state.minutesSubscription,
          };
          this.emit();
        }
        return;
      }
      case "meeting:create": {
        const id = data?.roomId as string | undefined;
        if (id && /^\d{4}$/.test(id) && this.resolveCreate) {
          this.meetingChannel = id;
          this.state = { ...this.state, roomId: id };
          this.emit();
          this.resolveCreate?.(id);
        }
        return;
      }
      case "error": {
        if (channel && !isMeetingChannelEvent(channel, this.meetingChannel)) return;
        const msg = String(data?.error?.message ?? data?.message ?? "服务器错误");
        const codeValue = Number(data?.error?.code ?? data?.code);
        const code = Number.isFinite(codeValue) ? codeValue : undefined;
        // 订阅/ICE 级局部错误（meeting:sdp/ice 前缀）：只影响某个「订阅者-发布者」组合，
        // 做成员级重试即可。绝不能重置全局 stage —— joining→idle 会连带冻结 Host 的
        // publish PC 与摄像头/麦克风/共享屏幕控制（线上级联根因）。
        if (isTransientMeetingError(msg)) {
          this.recoverFailedSubscription(msg);
          return;
        }
        // A delayed heartbeat/media-state error may belong to the room being
        // left. It cannot decide whether the current meeting exists or joined.
        if (this.state.stage === "joining" && isMeetingBackgroundError(msg)) return;
        // 等待 create 回包期间收到服务器错误（如旧后端不支持 meeting:create）：
        // 立即 reject，避免空等 5s 超时掩盖真实原因。
        this.rejectCreate?.(new Error(msg));
        // 加入失败（如 404 会议不存在）：解除 "joining" 卡死状态（toast 已由 colabLib 弹出）
        if (this.state.stage === "joining") {
          const kind: MeetingErrorKind = code === 404 || /会议不存在|not exist|not found/i.test(msg)
            ? "not-found"
            : code === 403 || /禁止|forbidden|unauthorized/i.test(msg)
              ? "forbidden"
              : code === 0 || /连接|超时|timeout|network|websocket/i.test(msg)
                ? "unavailable"
                : "unknown";
          this.abortFailedJoin({ kind, message: msg, ...(code === undefined ? {} : { code }) });
          // fatal join branch: abortFailedJoin performs the final this.setStage("idle") after cleanup.
        }
        // 邀请发送失败（非房主/目标离线/重复邀请等）：回滚「发送中」行，允许重试
        this.failSendingInvites();
        return;
      }
      case "meeting:ws-reconnected": {
        // WS 断线重连：服务器已移除本端 SFU participant，旧 PC 全部作废 ——
        // 重连不得复用 closed participant，就地重建会话（保留本地媒体流）。
        if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
        void this.rebuildAfterReconnect();
        return;
      }
      case "meeting:ended": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
        // 房主结束/资源回收：自动退出并通知 UI
        void this.leaveMeeting();
        this.emitEvent({ type: "meeting:ended", data: data ?? { roomId: "", reason: "ended" } });
        return;
      }
      case "meeting:kicked": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
        void this.leaveMeeting();
        this.emitEvent({ type: "meeting:kicked", data: data ?? {} });
        return;
      }
      case "meeting:chat": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
        this.emitEvent({ type: "meeting:chat", data: data ?? {} });
        return;
      }
      case "meeting:draw": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
        this.emitEvent({ type: "meeting:draw", data });
        return;
      }
      case "meeting:presentation": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
        const presentation = this.parsePresentation(data);
        if (!presentation || presentation.epoch < this.state.presentation.epoch) return;
        this.state = { ...this.state, presentation };
        this.emit();
        if ((this.state.screenOn || this.screenSender) && presentation.screenOwnerId !== this.clientId()) {
          void this.stopScreenShareInternal(false);
        }
        this.emitEvent({ type: "meeting:presentation", data: presentation });
        return;
      }
      case "meeting:sharing-request": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
        const action = data?.action;
        if (action !== "focus-request" && action !== "focus-requested" && action !== "focus-response") return;
        this.emitEvent({
          type: "meeting:sharing-request",
          data: {
            action,
            ...(typeof data?.requestId === "string" ? { requestId: data.requestId } : {}),
            ...(typeof data?.from === "string" ? { from: data.from } : {}),
            ...(typeof data?.to === "string" ? { to: data.to } : {}),
            ...(typeof data?.accepted === "boolean" ? { accepted: data.accepted } : {}),
            ...(data?.target === "screen" || data?.target === "whiteboard" ? { target: data.target } : {}),
          },
        });
        return;
      }
      case "meeting:excalidraw": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
        const revision = Number(data?.revision);
        if (data?.action === "ack") {
          if (!Number.isFinite(revision)) return;
          this.emitEvent({
            type: "meeting:excalidraw",
            data: {
              action: "ack",
              revision,
              operationId: typeof data?.operationId === "string" ? data.operationId : undefined,
              operationKind: typeof data?.operationKind === "string" ? data.operationKind : undefined,
              accepted: data?.accepted === true,
            },
          });
          return;
        }
        if (data?.action !== "snapshot" || !Number.isFinite(revision)) return;
        this.emitEvent({
          type: "meeting:excalidraw",
          data: {
            action: "snapshot",
            revision,
            delta: data?.delta === true,
            scene: data?.scene,
            operationId: typeof data?.operationId === "string" ? data.operationId : undefined,
            operationKind: typeof data?.operationKind === "string" ? data.operationKind : undefined,
          },
        });
        return;
      }
      case "meeting:minutes": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
        const kind = typeof data?.kind === "string" ? data.kind : "";
        if (kind === "ai-result") {
          const requestId = String(data.requestId || "");
          const pending = this.meetingAIRequests.get(requestId);
          if (pending && pending.roomId === this.meetingChannel) {
            this.meetingAIRequests.delete(requestId);
            window.clearTimeout(pending.timer);
            const expected = pending.summaryRequest;
            const metadataMatches = !expected || (
              data.recordingId === expected.recordingId
              && data.coordinatorEpoch === expected.coordinatorEpoch
              && data.throughSeq === expected.throughSeq
            );
            if (!metadataMatches) pending.reject(new Error("摘要响应已过期，已保留共享原文。"));
            else if (data.ok === true && typeof data.output === "string") pending.resolve(data.output);
            else pending.reject(new Error("会议 AI 服务暂不可用，已保留原文。"));
          }
          return;
        }
        const incomingMinutes = this.parseMinutes(data?.minutes);
        const incomingSubscription: MeetingMinutesSubscription | null = data?.minutesSubscription && typeof data.minutesSubscription.enabled === "boolean"
          ? { enabled: data.minutesSubscription.enabled }
          : null;
        if (incomingMinutes) {
          this.state = {
            ...this.state,
            // Keep consent while either shared feature still uses speech; a
            // newly configured session without captions requires fresh opt-in.
            minutes: { ...incomingMinutes, consented: kind === "started" || (kind === "configured" && !this.state.minutes.captionActive) || ((kind === "stopped" || kind === "captions") && !incomingMinutes.running && !incomingMinutes.captionActive) ? false : this.state.minutes.consented },
          };
        }
        if (incomingSubscription) {
          this.state = {
            ...this.state,
            minutesSubscription: incomingSubscription,
            ...(incomingSubscription.enabled ? {} : { minutes: { ...this.state.minutes, summary: undefined, finalSummary: undefined } }),
          };
        }
        if (incomingMinutes || incomingSubscription) this.emit();
        if (kind === "consent" && data?.uniqId === this.clientId()) {
          this.state = { ...this.state, minutes: { ...this.state.minutes, consented: data.accepted === true } };
          this.emit();
        }
        if (kind === "segment" && this.state.minutesSubscription.enabled && typeof data?.text === "string" && typeof data?.segmentId === "string") {
          const segment: MeetingTranscriptSegment = {
            id: data.segmentId,
            speakerId: typeof data.from === "string" ? data.from : "",
            speakerName: typeof data.speakerName === "string" ? data.speakerName : (typeof data.from === "string" ? data.from : ""),
            text: data.text,
            startMs: Number.isFinite(Number(data.startMs)) ? Number(data.startMs) : Date.now(),
            endMs: Number.isFinite(Number(data.endMs)) ? Number(data.endMs) : Date.now(),
            final: data.final !== false,
            ...(data.language === "zh-CN" || data.language === "en-US" ? { language: data.language } : {}),
            ...(typeof data.recordingId === "string" && data.recordingId ? { recordingId: data.recordingId.slice(0, 128) } : {}),
            ...(Number.isSafeInteger(data.seq) && data.seq > 0 ? { seq: data.seq } : {}),
          };
          this.observeMinutesSegmentSeq([segment]);
          this.emitEvent({ type: "meeting:minutes", data: { kind, segment } });
        } else if (kind === "segments" && this.state.minutesSubscription.enabled && Array.isArray(data?.segments)) {
          const segments: MeetingTranscriptSegment[] = data.segments.flatMap((item: any) => {
            if (!item || typeof item.text !== "string") return [];
            return [{
              id: typeof item.segmentId === "string" ? item.segmentId : `segment-${Date.now()}`,
              speakerId: typeof item.from === "string" ? item.from : "",
              speakerName: typeof item.speakerName === "string" ? item.speakerName : (typeof item.from === "string" ? item.from : ""),
              text: item.text,
              startMs: Number.isFinite(Number(item.startMs)) ? Number(item.startMs) : Date.now(),
              endMs: Number.isFinite(Number(item.endMs)) ? Number(item.endMs) : Date.now(),
              final: item.final !== false,
              ...(item.language === "zh-CN" || item.language === "en-US" ? { language: item.language } : {}),
              ...(typeof item.recordingId === "string" && item.recordingId ? { recordingId: item.recordingId.slice(0, 128) } : {}),
              ...(Number.isSafeInteger(item.seq) && item.seq > 0 ? { seq: item.seq } : {}),
            } satisfies MeetingTranscriptSegment];
          });
          if (segments.length) {
            this.observeMinutesSegmentSeq(segments);
            this.emitEvent({ type: "meeting:minutes", data: { kind, segments, ...(data.replay === true ? { replay: true } : {}), ...(typeof data.recordingId === "string" ? { recordingId: data.recordingId.slice(0, 128) } : {}), ...(Number.isSafeInteger(data.fromSeq) ? { fromSeq: data.fromSeq } : {}), ...(Number.isSafeInteger(data.throughSeq) ? { throughSeq: data.throughSeq } : {}) } });
          }
        } else if (kind === "summary" && this.state.minutesSubscription.enabled && typeof data?.summary === "string") {
          this.emitEvent({ type: "meeting:minutes", data: { kind, summary: data.summary, ...(incomingMinutes ? { minutes: incomingMinutes } : {}), ...(typeof data.recordingId === "string" ? { recordingId: data.recordingId.slice(0, 128) } : {}), ...(Number.isSafeInteger(data.throughSeq) ? { throughSeq: data.throughSeq } : {}), ...(Number.isSafeInteger(data.coordinatorEpoch) ? { coordinatorEpoch: data.coordinatorEpoch } : {}) } });
        } else if (kind === "asr-error" && this.state.minutesSubscription.enabled && data?.code === "transcription_failed") {
          this.emitEvent({ type: "meeting:minutes", data: {
            kind, code: "transcription_failed",
            ...(typeof data.recordingId === "string" ? { recordingId: data.recordingId.slice(0, 128) } : {}),
            ...(Number.isSafeInteger(data.retryAfterMs) && data.retryAfterMs > 0 ? { retryAfterMs: data.retryAfterMs } : {}),
          } });
        } else if (kind === "subscription") {
          const coordinatorId = typeof data.summaryCoordinatorId === "string" ? data.summaryCoordinatorId.slice(0, 128) : undefined;
          const coordinatorEpoch = Number.isSafeInteger(data.summaryCoordinatorEpoch) && data.summaryCoordinatorEpoch >= 0 ? data.summaryCoordinatorEpoch : undefined;
          if (coordinatorId !== undefined || coordinatorEpoch !== undefined) {
            this.state = {
              ...this.state,
              minutes: {
                ...this.state.minutes,
                ...(coordinatorId === undefined ? {} : { summaryCoordinatorId: coordinatorId }),
                ...(coordinatorEpoch === undefined ? {} : { summaryCoordinatorEpoch: coordinatorEpoch }),
              },
            };
            this.emit();
          }
          this.emitEvent({ type: "meeting:minutes", data: { kind, minutes: this.state.minutes, minutesSubscription: incomingSubscription ?? this.state.minutesSubscription } });
        } else if (kind === "consent") {
          this.emitEvent({ type: "meeting:minutes", data: { kind, uniqId: data.uniqId, accepted: data.accepted === true } });
        } else if (kind) {
          this.emitEvent({ type: "meeting:minutes", data: {
            kind,
            minutes: this.state.minutes,
            ...(incomingSubscription ? { minutesSubscription: incomingSubscription } : {}),
            ...(typeof data.recordingId === "string" ? { recordingId: data.recordingId.slice(0, 128) } : {}),
            ...(Number.isSafeInteger(data.throughSeq) ? { throughSeq: data.throughSeq } : {}),
            ...(Number.isSafeInteger(data.coordinatorEpoch) ? { coordinatorEpoch: data.coordinatorEpoch } : {}),
          } });
        }
        return;
      }
      case "meeting:media-control": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
        const action = data?.action === "mute-all" || data?.action === "request-unmute" ? data.action : null;
        if (!action) return;
        if (action === "mute-all") this.setMuted(true);
        this.emitEvent({ type: "meeting:media-control", data: { action, from: typeof data?.from === "string" ? data.from : undefined } });
        return;
      }
      case "meeting:media-state": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
        const uniqId = typeof data?.uniqId === "string" ? data.uniqId : "";
        const media = this.parseMemberMedia(data);
        if (!uniqId || uniqId === this.clientId() || !media) return;
        const previous = this.state.members.find((member) => member.uniqId === uniqId)?.media;
        this.state = {
          ...this.state,
          members: this.state.members.map((member) => member.uniqId === uniqId ? { ...member, media } : member),
        };
        this.emit();
        if (previous && !this.subscribers.has(uniqId) &&
            ((!media.muted && previous.muted) || (media.cameraOn && !previous.cameraOn) || (media.screenOn && !previous.screenOn))) {
          this.subscribeToPeer(uniqId, data.published);
        }
        return;
      }
      case "meeting:rename": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
        const uniqId = typeof data?.uniqId === "string" ? data.uniqId : "";
        const userName = typeof data?.userName === "string" ? data.userName.trim() : "";
        if (!uniqId || uniqId === this.clientId() || !userName) return;
        this.state = {
          ...this.state,
          members: this.state.members.map((member) => member.uniqId === uniqId ? { ...member, name: userName } : member),
        };
        this.emit();
        return;
      }
      case "meeting:breakout": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
        const action = data?.action as string | undefined;
        const room = data?.room as string | undefined;
        if (action === "rooms" && Array.isArray(data?.rooms)) {
          this.state = { ...this.state, breakoutMain: data.main, breakoutRooms: data.rooms, hostId: data.hostId || this.state.hostId };
          this.emit();
          return;
        }
        if ((action === "invite" || action === "enter") && room) {
          // 切入 breakout 房间（保留本地媒体流，重建 PC 与订阅）
          void this.switchMeeting(room);
        } else if (action === "recall" && room) {
          void this.switchMeeting(room);
        }
        this.emitEvent({ type: "meeting:breakout", data: data ?? {} });
        return;
      }
      case "meeting:invite": {
        const applicationStatus = parseMeetingApplicationStatus(data);
        if (applicationStatus) {
          this.state = {
            ...this.state,
            applicationStates: applyMeetingApplicationStatus(this.state.applicationStates, applicationStatus, Date.now()),
          };
          const applicant = this.state.applicants.get(applicationStatus.requestId);
          if (applicant && applicationStatus.action !== "pending") {
            const next = new Map(this.state.applicants);
            next.delete(applicationStatus.requestId);
            this.state = { ...this.state, applicants: next };
          }
          this.emit();
          this.emitEvent({ type: "meeting:apply-status", data: applicationStatus });
          return;
        }
        // 原始房间成员的「申请加入」：定向投递到会议主持人（不经过来电弹窗）。
        if (data?.kind === "apply") {
          if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
          if (!this.isMeetingHost()) return;
          const from = typeof data?.from === "string" ? data.from : "";
          if (!from || from === this.clientId()) return;
          const requestId = typeof data?.requestId === "string" && data.requestId ? data.requestId : from;
          const next = new Map(this.state.applicants);
          next.set(requestId, { requestId, uniqId: from, name: typeof data?.fromName === "string" ? data.fromName : undefined, at: Date.now(), status: "pending" });
          this.state = { ...this.state, applicants: next };
          this.emit();
          this.emitEvent({ type: "meeting:apply", data: { requestId, from, fromName: data?.fromName, title: data?.title } });
          return;
        }
        // 注意：被邀请方可能在原始房间（share 页、未加入会议）收到来电邀请，
        // 且投递频道是原始房间而非会议号 —— 本分支不做会议频道过滤。
        const signal = parseMeetingInviteSignal(data);
        if (!signal) return;
        if (signal.kind === "invite") {
          // 防串扰：仅处理 to 指向本端的定向邀请
          if (signal.to !== this.clientId()) return;
          // 防止同一 inviteId 重复弹出
          if (this.seenInviteIds.has(signal.inviteId)) return;
          this.seenInviteIds.add(signal.inviteId);
          // 有界缓存：防止长会话内存无限增长
          if (this.seenInviteIds.size > MeetingManagerImpl.MAX_SEEN_INVITES) {
            const oldest = this.seenInviteIds.values().next().value;
            if (oldest !== undefined) {
              this.seenInviteIds.delete(oldest);
              this.incomingInvites.delete(oldest);
            }
          }
          this.incomingInvites.set(signal.inviteId, signal);
          // 忙线守卫（如通话中）：自动拒绝且不弹来电窗，避免通话与会议双采麦克风/回声。
          // 回执走服务器（被邀请方 uniqId=本端），主叫侧收到 reject 状态。
          if (this.busyProvider?.()) {
            // 回执经服务器送达主叫侧（服务器会向邀请方回推 reject 状态）；本端不弹窗、不入 pendingInvite。
            this.sendMeeting("meeting:invite", { action: "reject", inviteId: signal.inviteId }, signal.meetingId);
            this.incomingInvites.delete(signal.inviteId);
            return;
          }
          this.state = { ...this.state, pendingInvite: signal };
          this.emit();
          this.emitEvent({ type: "meeting:invite", data: signal });
          meetingInviteBus.emit("invite-incoming", signal);
          return;
        }
        // kind === "status"：房主侧更新邀请行（仅与本地发送过的邀请相关，避免被邀请方的回执镜像污染）；
        // 被邀请方侧的 expired 翻转由来电弹窗按 inviteId 匹配总线事件完成。
        const relevant = this.state.inviteStates[signal.uniqId] !== undefined || signal.action === "sent";
        if (relevant) {
          this.state = { ...this.state, inviteStates: applyHostInviteStatus(this.state.inviteStates, signal, Date.now()) };
          this.emit();
          this.emitEvent({ type: "meeting:invite-status", data: signal });
        }
        meetingInviteBus.emit("invite-status", signal);
        return;
      }
      case "meeting:sdp": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
        const subType = data?.type as string | undefined;
        const sdp = data?.sdp as string | undefined;
        if (!sdp) return;
        if (subType === "offer") {
          const publisherId = data?.to as string | undefined;
          if (!publisherId || publisherId === this.clientId()) return;
          if (data.restartId !== this.subscriberRestartIds.get(publisherId)) return;
          // 服务器给订阅 PC 的 offer（订阅请求的应答 / 迟发布自动补推）：本端建订阅 PC 并回 answer
          this.enqueueSubscriberOffer(publisherId, sdp);
          return;
        }
        if (subType !== "answer") return;
        if (data?.to && data.to !== this.clientId()) return;
        // 发布 PC 的 answer（to=本端）：只接受本会话发出 offer 的那台 PC ——
        // 旧 session 的迟到 answer 不得污染新 PC 的协商状态。
        if (!this.pc || this.pc !== this.publishOfferPc) return;
        if (this.pc.signalingState !== "have-local-offer") return;
        const pc = this.pc;
        void pc.setRemoteDescription({ type: "answer", sdp }).then(() => {
          if (this.pc === pc && this.publishOfferPc === pc) {
            this.flushMeetingIce("", pc);
            this.applyMeetingVoiceLimit(pc);
            if (this.egressLevel) void this.applyVideoSenderParameters(pc).catch(() => undefined);
          }
        }).catch(() => undefined);
        return;
      }
      case "meeting:ice": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
        const c = data?.candidate as RTCIceCandidateInit | null | undefined;
        if (!c) return;
        const publisherId = typeof data?.to === "string" && data.to !== this.clientId() ? data.to : "";
        if (publisherId && data.restartId !== this.subscriberRestartIds.get(publisherId)) return;
        const targetPc = publisherId
          ? this.subscribers.get(publisherId)
          : (this.pc === this.publishOfferPc ? this.pc : null);
        if (targetPc?.remoteDescription && (publisherId || targetPc.signalingState === "stable")) {
          void targetPc.addIceCandidate(c).catch(() => undefined);
        } else if (publisherId || targetPc) {
          const pending = this.pendingMeetingIce.get(publisherId) ?? [];
          if (pending.length < 64) pending.push(c);
          this.pendingMeetingIce.set(publisherId, pending);
        }
        return;
      }
      case "meeting:membership:snapshot":
      case "membership:snapshot": {
        // 原始房间（share 房间号）的成员表绝不能进入会议：share→meeting 路由切换
        // 后 WS 弹跳重连，服务器会对原始房间下发 snapshot —— 不按频道过滤就会
        // 把原始房间成员当会议成员订阅，触发「房间内不存在发布者」级联（P0 根因）。
        if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
        if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
        const members: Array<string | { uniqId?: string; userName?: string; media?: unknown; published?: boolean }> = data?.members ?? [];
        const normalized = members
          .map((member) => typeof member === "string"
            ? { uniqId: member, name: undefined, media: this.defaultMemberMedia(), published: undefined }
            : { uniqId: member?.uniqId ?? "", name: member?.userName, media: this.parseMemberMedia(member?.media) ?? this.defaultMemberMedia(), published: member?.published })
          .filter((member) => member.uniqId);
        let inviteStates = this.state.inviteStates;
        const currentMemberIds = new Set(normalized.map((member) => member.uniqId));
        // membership:snapshot 是会议成员的权威集合：accepted 只对仍在会议里的成员有效。
        // 处理重连/迟到快照时的离会，不能只依赖单个 membership:changed。
        for (const member of this.state.members) {
          if (!currentMemberIds.has(member.uniqId)) {
            this.closeSubscriber(member.uniqId);
            this.subscriptionRecoveryCycles.delete(member.uniqId);
            inviteStates = clearHostInviteStateOnMemberLeave(inviteStates, member.uniqId);
          }
        }
        this.state = {
          ...this.state,
          members: normalized.filter((m) => m.uniqId !== this.clientId()).map((m) => ({ uniqId: m.uniqId, name: m.name, media: m.media })),
          remoteTracks: this.state.remoteTracks.filter((track) => currentMemberIds.has(track.uniqId)),
          inviteStates,
        };
        this.emit();
        this.applyEgressLevel(data?.egressLevel);
        for (const m of normalized) this.subscribeToPeer(m.uniqId, m.published);
        return;
      }
      case "meeting:membership:changed":
      case "membership:changed": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
        if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
        const memberUniqId = typeof data?.uniqId === "string" ? data.uniqId : data?.userId;
        if (data?.type === "join" && memberUniqId && memberUniqId !== this.clientId()) {
          // 幂等：服务器可能重复广播 join（重连/重复订阅），已存在则跳过
          if (this.state.members.some((m) => m.uniqId === memberUniqId)) return;
          const announceJoin = shouldAnnounceMemberJoin(
            this.state.stage,
            memberUniqId,
            this.clientId(),
            this.state.members.map((member) => member.uniqId),
          );
          const memberName = typeof data.userName === "string" ? data.userName : undefined;
          const list = [...this.state.members, {
            uniqId: memberUniqId,
            name: memberName,
            media: this.parseMemberMedia(data.media) ?? this.defaultMemberMedia(),
          }];
          this.state = { ...this.state, members: list };
          this.emit();
          if (announceJoin) this.emitEvent({ type: "meeting:member-joined", data: { uniqId: memberUniqId, name: memberName } });
          this.subscribeToPeer(memberUniqId, data.published);
        } else if (data?.type === "leave" && memberUniqId) {
          this.closeSubscriber(memberUniqId);
          this.subscriptionRecoveryCycles.delete(memberUniqId);
          this.state = {
            ...this.state,
            members: this.state.members.filter((m) => m.uniqId !== memberUniqId),
            remoteTracks: this.state.remoteTracks.filter((t) => t.uniqId !== memberUniqId),
            inviteStates: clearHostInviteStateOnMemberLeave(this.state.inviteStates, memberUniqId),
          };
          this.emit();
        }
        return;
      }
      case "meeting:host-changed": {
        if (!isMeetingChannelEvent(channel, this.meetingChannel)) return;
        const hostId = typeof data?.hostId === "string" ? data.hostId : "";
        if (!hostId || this.state.stage === "idle" || this.state.stage === "leaving") return;
        this.state = { ...this.state, hostId };
        this.emit();
        this.emitEvent({
          type: "meeting:host-changed",
          data: {
            roomId: typeof data?.roomId === "string" ? data.roomId : this.meetingChannel,
            hostId,
            hostName: typeof data?.hostName === "string" ? data.hostName : undefined,
          },
        });
        return;
      }
      default:
        return;
    }
  }

  /**
   * 局部订阅错误（meeting:sdp/ice 前缀）的成员级恢复：
   * 从错误文本提取受影响发布者，清掉订阅标记后重新发起订阅（自带重试窗口）。
   * 有界：同一成员的恢复次数封顶，在途重试定时器存在时不叠加。
   */
  private recoverFailedSubscription(message: string): void {
    const publisher = extractFailedPublisher(message);
    if (!publisher || publisher === this.clientId()) return;
    if (!this.isMeetingRoom(this.meetingChannel)) return;
    if (this.state.stage === "idle" || this.state.stage === "leaving") return;
    if (!this.state.members.some((m) => m.uniqId === publisher)) return;
    // 已有在途重试定时器：等待其自然重试，避免错误风暴放大
    if (this.subscriptionRetryTimers.has(publisher)) return;
    const cycles = this.subscriptionRecoveryCycles.get(publisher) ?? 0;
    if (cycles >= 3) return;
    this.subscriptionRecoveryCycles.set(publisher, cycles + 1);
    this.subscribed.delete(publisher);
    this.subscribeToPeer(publisher);
  }

  /**
   * WS 断线重连后的会话重建：服务器已在断线清理时移除本端 SFU participant，
   * 旧发布/订阅 PC 全部作废 —— 重连不得复用 closed participant（会话假死根因）。
   * 保留本地媒体流（不重复 getUserMedia），重建发布 PC 并重挂屏幕共享轨；
   * 成员表由补订阅后的 membership:snapshot 重建并逐成员重新订阅。
   */
  private async rebuildAfterReconnect(): Promise<void> {
    const roomId = this.meetingChannel;
    const lifecycle = ++this.lifecycle;
    this.clearMinutesSegmentQueue();
    this.rejectMeetingAIRequests();
    this.state = { ...this.state, microphonePending: false };
    this.monitorLocalMicrophone();
    this.clearSubscribers();
    this.publishOfferPc = null;
    this.stopAdaptiveVideoControl();
    if (this.pc) {
      this.pc.close();
      this.pc = null;
    }
    this.state = { ...this.state, members: [], remoteTracks: [] };
    this.setStage("joining");
    // 先重发 meeting:join（幂等：服务器侧 participant 已被移除则重建），
    // colabLib 随后的补订阅会带回新的 membership:snapshot → 逐成员重新订阅。
    this.sendMeeting("meeting:join", {
      roomId,
      userName: realTimeColab.getUserName() ?? this.clientId().split(":", 1)[0],
    }, roomId);
    this.watchJoinAcknowledgement(roomId, lifecycle);
    this.startMeetingHeartbeat(roomId);
    const screenTrack = this.screenSender?.track?.readyState === "live" ? this.screenSender.track : null;
    try {
      await this.createPublishPC(roomId, lifecycle, screenTrack ? [screenTrack] : []);
    } catch (error) {
      if (this.isCurrentMeeting(roomId, lifecycle)) {
        console.warn("[meeting] 重连后发布端 PC 重建失败", error);
        this.sendMeeting("meeting:leave", {}, roomId);
        this.abortFailedJoin({ kind: "unavailable", message: t("meeting.reconnectFailed", "会议连接重建失败，请重试。") });
      }
    }
  }

  /**
   * 订阅方向入队：服务器可能在同一订阅 PC 尚未收到前一个 answer 时，
   * 连续推送音频/摄像头/屏幕的 offer。逐个消费，杜绝 setRemoteDescription
   * 在 have-local-offer/have-remote-offer 状态上交叉执行。
   */
  private enqueueSubscriberOffer(publisherId: string, sdp: string): void {
    const queue = this.subscriberOfferQueues.get(publisherId);
    if (queue) {
      if (!queue.includes(sdp)) queue.push(sdp);
      return;
    }
    const offers = [sdp];
    this.subscriberOfferQueues.set(publisherId, offers);
    void this.drainSubscriberOffers(publisherId, offers);
  }

  private async drainSubscriberOffers(publisherId: string, queue: string[]): Promise<void> {
    const roomId = this.meetingChannel;
    const lifecycle = this.lifecycle;
    const restartId = this.subscriberRestartIds.get(publisherId);
    const isCurrent = () => this.isCurrentMeeting(roomId, lifecycle) && this.subscriberOfferQueues.get(publisherId) === queue;
    try {
      while (isCurrent() && queue.length > 0) {
        const offer = queue[0]!;
        const pc = this.ensureSubscriber(publisherId, roomId, lifecycle);
        if (!pc) return;
        let cached = this.subscriberAnswers.get(publisherId);
        if (cached?.offer !== offer) {
          await pc.setRemoteDescription({ type: "offer", sdp: offer });
          if (!isCurrent()) return;
          this.flushMeetingIce(publisherId, pc);
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          if (!isCurrent()) return;
          cached = { offer, answer: pc.localDescription?.sdp ?? answer.sdp ?? "" };
          this.subscriberAnswers.set(publisherId, cached);
        }
        this.sendMeeting("meeting:sdp", { type: "answer", to: publisherId, sdp: cached.answer, restartId }, roomId);
        queue.shift();
      }
    } catch (error) {
      if (isCurrent()) {
        console.warn("[meeting] 订阅 offer 应答失败", error);
        this.restartSubscriber(publisherId);
      }
    } finally {
      if (this.subscriberOfferQueues.get(publisherId) === queue) this.subscriberOfferQueues.delete(publisherId);
    }
  }

  private addRemote(uid: string, stream: MediaStream, kind: "audio" | "video", track?: MediaStreamTrack): void {
    // 音频轨也入列（UI 用隐藏 audio 元素统一播放）；视频轨按 track 分瓦片渲染，
    // 同成员摄像头+屏幕共享两路 video 各自成瓦片。
    // Keep each remote media entry track-scoped.  The SFU can expose the
    // same MediaStream (audio + one or more video tracks) for several
    // ontrack callbacks.  Passing that composite stream directly to a video
    // element made Chromium intermittently keep the element at readyState 0
    // even though the remote video receiver was live.  A dedicated stream
    // also makes camera/screen selection deterministic when a publisher has
    // two video tracks at once.
    const mediaStream = track ? new MediaStream([track]) : stream;
    const entry: RemoteTrack = { uniqId: uid, kind, stream: mediaStream, track };
    const tracks = upsertRemoteTrack(this.state.remoteTracks, entry);
    if (!tracks) return;
    this.state = { ...this.state, remoteTracks: tracks };
    this.emit();
  }

  private clientId(): string {
    return realTimeColab.getUniqId() ?? "";
  }

  private parsePresentation(data: any): PresentationState | null {
    if (!data || typeof data !== "object") return null;
    const mode = data.mode === "screen" || data.mode === "whiteboard" ? data.mode : "";
    const boardMode = data.boardMode === "basic" || data.boardMode === "excalidraw" ? data.boardMode : undefined;
    const ownerId = typeof data.ownerId === "string" ? data.ownerId : "";
    const epoch = Number(data.epoch);
    if (!Number.isFinite(epoch) || epoch < 0) return null;
    const screenOwnerId = typeof data.screenOwnerId === "string" ? data.screenOwnerId : mode === "screen" ? ownerId : "";
    const screenEpoch = Number.isFinite(Number(data.screenEpoch)) ? Number(data.screenEpoch) : mode === "screen" ? epoch : 0;
    const whiteboardActive = data.whiteboardActive === true || mode === "whiteboard";
    const whiteboardLeaderId = typeof data.whiteboardLeaderId === "string" ? data.whiteboardLeaderId : mode === "whiteboard" ? ownerId : "";
    const whiteboardEpoch = Number.isFinite(Number(data.whiteboardEpoch)) ? Number(data.whiteboardEpoch) : mode === "whiteboard" ? epoch : 0;
    const whiteboardVisible = data.whiteboardVisible === true || (data.whiteboardVisible === undefined && whiteboardActive);
    const whiteboardForceOpen = data.whiteboardForceOpen === true;
    const whiteboardFocusEpoch = Number.isFinite(Number(data.whiteboardFocusEpoch)) ? Number(data.whiteboardFocusEpoch) : 0;
    const focusTarget = data.focusTarget === "screen" || data.focusTarget === "whiteboard"
      ? data.focusTarget
      : whiteboardForceOpen ? "whiteboard" : "";
    const focusEpoch = Number.isFinite(Number(data.focusEpoch)) ? Number(data.focusEpoch) : whiteboardFocusEpoch;
    const presenterTarget = data.presenterTarget === "screen" || data.presenterTarget === "whiteboard" || data.presenterTarget === "camera"
      ? data.presenterTarget
      : "";
    const presenterId = typeof data.presenterId === "string" ? data.presenterId : "";
    const presenterEpoch = Number.isFinite(Number(data.presenterEpoch)) ? Number(data.presenterEpoch) : 0;
    const presenterFollowEpoch = Number.isFinite(Number(data.presenterFollowEpoch)) ? Number(data.presenterFollowEpoch) : 0;
    const viewport = data.whiteboardViewport && typeof data.whiteboardViewport === "object"
      ? {
          centerX: Number(data.whiteboardViewport.centerX),
          centerY: Number(data.whiteboardViewport.centerY),
          zoom: Number(data.whiteboardViewport.zoom),
          ...(Number.isFinite(Number(data.whiteboardViewport.epoch)) ? { epoch: Number(data.whiteboardViewport.epoch) } : {}),
        }
      : undefined;
    return { mode, boardMode, ownerId, epoch, screenOwnerId, screenEpoch, whiteboardActive, whiteboardLeaderId, whiteboardEpoch, whiteboardVisible, whiteboardForceOpen, whiteboardFocusEpoch, focusTarget, focusEpoch, presenterId, presenterEpoch, presenterTarget, presenterFollowEpoch, ...(viewport && Number.isFinite(viewport.centerX) && Number.isFinite(viewport.centerY) && Number.isFinite(viewport.zoom) ? { whiteboardViewport: viewport } : {}) };
  }

  private defaultMemberMedia(): MeetingMemberMediaState {
    return { muted: true, cameraOn: false, screenOn: false };
  }

  private parseMemberMedia(data: any): MeetingMemberMediaState | null {
    if (!data || typeof data !== "object") return null;
    return {
      muted: data.muted !== false,
      cameraOn: data.cameraOn === true,
      screenOn: data.screenOn === true,
      ...(typeof data.cameraTrackId === "string" && data.cameraTrackId ? { cameraTrackId: data.cameraTrackId } : {}),
      ...(typeof data.screenTrackId === "string" && data.screenTrackId ? { screenTrackId: data.screenTrackId } : {}),
    };
  }

  /**
   * Live segment frames arrive without a minutes state broadcast. Track the
   * highest delivered sequence locally so the shared-summary cursor can move
   * instead of waiting for a state snapshot that may never come.
   */
  private observeMinutesSegmentSeq(segments: MeetingTranscriptSegment[]): void {
    const current = this.state.minutes.latestSegmentSeq;
    const latest = nextLatestMeetingSegmentSeq(current, segments, this.state.minutes.recordingId || "");
    if (latest === undefined || latest === current) return;
    this.state = { ...this.state, minutes: { ...this.state.minutes, latestSegmentSeq: latest } };
    this.emit();
  }

  private parseMinutes(data: any): MeetingMinutesPublicState | null {
    if (!data || typeof data !== "object") return null;
    return {
      configured: data.configured === true,
      running: data.running === true,
      serverMix: data.serverMix === true,
      ai: data.ai === true,
      capabilitiesKnown: data.capabilitiesKnown === true,
      captionActive: data.captionActive === true,
      recordingId: typeof data.recordingId === "string" ? data.recordingId.slice(0, 128) : "",
      ...(Number.isSafeInteger(data.latestSegmentSeq) && data.latestSegmentSeq >= 0 ? { latestSegmentSeq: data.latestSegmentSeq } : {}),
      ...(Number.isSafeInteger(data.summaryThroughSeq) && data.summaryThroughSeq >= 0 ? { summaryThroughSeq: data.summaryThroughSeq } : {}),
      ...(Number.isSafeInteger(data.historyStartSeq) && data.historyStartSeq >= 0 ? { historyStartSeq: data.historyStartSeq } : {}),
      ...(typeof data.summaryCoordinatorId === "string" ? { summaryCoordinatorId: data.summaryCoordinatorId.slice(0, 128) } : {}),
      ...(Number.isSafeInteger(data.summaryCoordinatorEpoch) && data.summaryCoordinatorEpoch >= 0 ? { summaryCoordinatorEpoch: data.summaryCoordinatorEpoch } : {}),
      ...(data.summaryLanguage === "zh-CN" || data.summaryLanguage === "en-US" ? { summaryLanguage: data.summaryLanguage } : {}),
      ...(typeof data.finalSummary === "string" ? { finalSummary: data.finalSummary } : {}),
      ...(Number.isSafeInteger(data.finalThroughSeq) && data.finalThroughSeq >= 0 ? { finalThroughSeq: data.finalThroughSeq } : {}),
      requireConsent: data.configured === true ? data.requireConsent !== false : true,
      asrSource: "server-stream",
      asrModel: typeof data.asrModel === "string" && data.asrModel ? data.asrModel : "server-asr",
      consented: data.consented === true,
      ...(typeof data.summary === "string" ? { summary: data.summary } : {}),
    };
  }

  // ── 会议控制/协作（服务器校验后转发）────────────────────
  kick(userId: string): void {
    this.sendMeeting("meeting:kick", { to: userId });
  }
  setHost(userId: string): void {
    const target = String(userId || "").trim();
    if (!target || !this.isMeetingRoom(this.meetingChannel) || this.state.stage !== "in-meeting") return;
    this.sendMeeting("meeting:host", { action: "set", to: target });
  }
  muteAll(): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage !== "in-meeting") return;
    this.sendMeeting("meeting:media-control", { action: "mute-all" });
  }
  requestEveryoneUnmute(): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage !== "in-meeting") return;
    this.sendMeeting("meeting:media-control", { action: "request-unmute" });
  }
  endMeeting(): void {
    this.sendMeeting("meeting:end", {});
  }
  sendChat(text: string, to?: string, requestId?: string): void {
    // 公聊广播 / 定向私聊：to 为成员 uniqId，服务器校验发送者与目标均为当前会议成员
    const payload: Record<string, string> = { text };
    if (to) payload.to = to;
    if (requestId) payload.requestId = requestId;
    this.sendMeeting("meeting:chat", payload);
  }
  requestChatHistory(): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    this.sendMeeting("meeting:chat-history", {});
  }
  configureMinutes(config: MeetingAiConfig): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    const safe = sanitizeMeetingAiConfig(config);
    this.sendMeeting("meeting:minutes", {
      action: "configure",
      requireConsent: safe.requireConsent,
      asrSource: safe.asrSource,
      asrModel: safe.asrModel,
    });
  }
  startMinutes(summaryLanguage?: "zh-CN" | "en-US"): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage !== "in-meeting" || !hasSharedMeetingMinutesCapability(this.state.minutes)) return;
    this.sendMeeting("meeting:minutes", { action: "start", ...(summaryLanguage ? { summaryLanguage } : {}) });
  }
	setMinutesReceiving(enabled: boolean, recordingId = this.state.minutes.recordingId || "", afterSeq = this.state.minutes.summaryThroughSeq || 0): void {
		if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
		if (enabled && (!recordingId || recordingId !== this.state.minutes.recordingId || !Number.isSafeInteger(afterSeq) || afterSeq < 0)) return;
		this.sendMeeting("meeting:minutes", {
			action: "receive",
			enabled: enabled === true,
			...(recordingId ? { recordingId: recordingId.slice(0, 128) } : {}),
			...(enabled ? { afterSeq } : {}),
		});
	}
	stopMinutes(): void {
		this.setMinutesReceiving(false);
	}
	consentMinutes(accepted: boolean): void {
		if (!accepted) this.clearMinutesSegmentQueue();
		if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage !== "in-meeting") return;
		this.sendMeeting("meeting:minutes", { action: "consent", accepted: accepted === true });
	}
  setCaptionsSubscribed(enabled: boolean): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage !== "in-meeting") return;
    this.sendMeeting("meeting:minutes", { action: "caption-subscribe", enabled });
  }
  /** Send any debounced final speech before leaving or stopping. */
  flushMinutesSegments(): void {
    if (!this.isMeetingRoom(this.meetingChannel)) return;
    this.flushMinutesSegmentQueue(this.meetingChannel);
  }
  requestMinutesReplay(recordingId: string, afterSeq = 0): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage !== "in-meeting") return;
    if (!this.state.minutesSubscription.enabled) return;
    if (!recordingId || recordingId !== this.state.minutes.recordingId || this.state.minutes.latestSegmentSeq === undefined) return;
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) return;
    this.sendMeeting("meeting:minutes", { action: "replay", recordingId, afterSeq });
  }
  requestMeetingAI(task: "summary" | "translate" | "question" | "live-notes" | "final-minutes" | "end-minutes", input: string, targetLanguage?: "zh" | "en", summaryRequest?: MeetingMinutesSummaryRequest): Promise<string> {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage !== "in-meeting" || typeof window === "undefined") return Promise.reject(new Error("会议 AI 服务暂不可用，已保留原文。"));
    if (!input.trim() || new TextEncoder().encode(input).length > 16 * 1024) return Promise.reject(new Error("会议内容为空或过长。"));
    const roomId = this.meetingChannel;
    const requestId = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    if (task === "summary") {
      const current = this.state.minutes;
      const actor = this.clientId();
      if (!summaryRequest || !this.state.minutesSubscription.enabled
        || !actor || current.summaryCoordinatorId !== actor
        || summaryRequest.recordingId !== current.recordingId
        || summaryRequest.coordinatorEpoch !== current.summaryCoordinatorEpoch
        || !Number.isSafeInteger(summaryRequest.throughSeq) || summaryRequest.throughSeq <= (current.summaryThroughSeq ?? 0)
        || (current.latestSegmentSeq !== undefined && summaryRequest.throughSeq > current.latestSegmentSeq)) {
        return Promise.reject(new Error("当前成员已不再负责此纪要，已保留共享原文。"));
      }
    }
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => { this.meetingAIRequests.delete(requestId); reject(new Error("会议 AI 服务暂不可用，已保留原文。")); }, 65_000);
      this.meetingAIRequests.set(requestId, { roomId, timer, task, ...(summaryRequest ? { summaryRequest: { ...summaryRequest } } : {}), resolve, reject });
      this.sendMeeting("meeting:minutes", { action: "ai", requestId, task, input, targetLanguage, ...(summaryRequest ? summaryRequest : {}) }, roomId);
    });
  }
  private rejectMeetingAIRequests(): void {
    for (const pending of this.meetingAIRequests.values()) { window.clearTimeout(pending.timer); pending.reject(new Error("已离开会议。")); }
    this.meetingAIRequests.clear();
  }
	private clearMinutesSegmentQueue(): void {
		if (this.minutesSegmentTimer !== null && typeof window !== "undefined") window.clearTimeout(this.minutesSegmentTimer);
		this.minutesSegmentTimer = null;
		this.minutesSegmentQueue = [];
	}
	private flushMinutesSegmentQueue(roomId = this.meetingChannel): void {		if (this.minutesSegmentTimer !== null && typeof window !== "undefined") window.clearTimeout(this.minutesSegmentTimer);
		this.minutesSegmentTimer = null;
		if (!this.minutesSegmentQueue.length || !this.isMeetingRoom(roomId)) return;
		const segments = this.minutesSegmentQueue.splice(0, this.minutesSegmentQueue.length);
		this.sendMeeting("meeting:minutes", { action: "segments", segments: segments.map((segment) => ({ segmentId: segment.id, text: segment.text, startMs: segment.startMs, endMs: segment.endMs, final: segment.final, language: segment.language, recordingId: segment.recordingId })) }, roomId);
	}
	private queueMinutesSegment(segment: Omit<MeetingTranscriptSegment, "speakerId" | "speakerName">): void {
		this.minutesSegmentQueue.push(segment);
		if (this.minutesSegmentQueue.length >= 6) {
			this.flushMinutesSegmentQueue();
			return;
		}
		if (this.minutesSegmentTimer === null && typeof window !== "undefined") {
			this.minutesSegmentTimer = window.setTimeout(() => this.flushMinutesSegmentQueue(), 1500);
		}
	}
	startServerAsrStream(language: string): void {
		if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage !== "in-meeting") return;
		if (!canStartCaptionOnlyCapture(this.state.minutes)) return;
		if (this.state.muted || this.state.microphonePending || this.state.microphoneError) return;
		this.sendMeeting("meeting:minutes", { action: "asr-stream", event: "start", language: language === "en" ? "en" : "zh" });
	}
	sendServerAsrStreamAudio(pcmBase64: string): void {
		if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage !== "in-meeting") return;
		if (!canStartCaptionOnlyCapture(this.state.minutes)) return;
		if (this.state.muted || this.state.microphonePending || this.state.microphoneError) return;
		if (!pcmBase64 || pcmBase64.length > 48_000) return;
		this.sendMeeting("meeting:minutes", { action: "asr-stream", event: "audio", pcm: pcmBase64 });
	}
	stopServerAsrStream(): void {
		if (!this.isMeetingRoom(this.meetingChannel)) return;
		this.sendMeeting("meeting:minutes", { action: "asr-stream", event: "stop" });
	}
	sendServerAsrChunk(pcmBase64: string, language: string): void {
		if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage !== "in-meeting") return;
		if (!canStartCaptionOnlyCapture(this.state.minutes)) return;
		if (this.state.muted || this.state.microphonePending || this.state.microphoneError) return;
		if (typeof pcmBase64 !== "string" || pcmBase64.length < 200 || pcmBase64.length > 400_000) return;
		this.sendMeeting("meeting:minutes", { action: "asr-chunk", pcm: pcmBase64, language: language === "en" ? "en" : "zh" });
	}
	sendMinutesSegment(segment: Omit<MeetingTranscriptSegment, "speakerId" | "speakerName">): void {
		if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage !== "in-meeting" || !canSendMeetingMinutesSegment(this.state.minutes) || this.state.muted || this.state.microphonePending || this.state.microphoneError) return;
		const text = String(segment.text || "").trim();
		if (!text) return;
    const normalized: Omit<MeetingTranscriptSegment, "speakerId" | "speakerName"> = {
      id: String(segment.id || (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`)).slice(0, 128),
      text: text.slice(0, 4000),
      startMs: Number.isFinite(segment.startMs) ? segment.startMs : Date.now(),
      endMs: Number.isFinite(segment.endMs) ? segment.endMs : Date.now(),
      final: segment.final !== false,
      ...(segment.language === "zh-CN" || segment.language === "en-US" ? { language: segment.language } : {}),
      ...(this.state.minutes.running && this.state.minutes.recordingId ? { recordingId: this.state.minutes.recordingId } : {}),
    };
    this.queueMinutesSegment(normalized);
    // Save the sender's finalized speech locally before relying on the
    // batched server echo; early leavers should not lose their own last line.
    this.emitEvent({ type: "meeting:minutes", data: { kind: "segments", segments: [{ ...normalized, speakerId: realTimeColab.getUniqId() || "", speakerName: realTimeColab.getUserName() || "" }] } });
	}
  sendMinutesSummary(summary: string, recordingId: string, throughSeq: number, coordinatorEpoch: number): boolean {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage !== "in-meeting" || !this.state.minutesSubscription.enabled || !hasSharedMeetingMinutesCapability(this.state.minutes)) return false;
    const current = this.state.minutes;
    if (!recordingId || recordingId !== current.recordingId
      || current.summaryCoordinatorId !== this.clientId()
      || coordinatorEpoch !== current.summaryCoordinatorEpoch
      || !Number.isSafeInteger(throughSeq) || throughSeq <= (current.summaryThroughSeq ?? 0)
      || (current.latestSegmentSeq !== undefined && throughSeq > current.latestSegmentSeq)) return false;
    const text = String(summary || "").trim();
    if (!isValidMeetingMinutesSummaryPayload(text)) return false;
    this.sendMeeting("meeting:minutes", { action: "summary", summary: text, recordingId: recordingId.slice(0, 128), throughSeq, coordinatorEpoch });
    return true;
  }
  sendDraw(msg: Record<string, unknown>): void {
    this.sendMeeting("meeting:draw", msg);
  }
  claimPresentation(mode: Exclude<PresentationMode, "">, boardMode: WhiteboardMode = "excalidraw"): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    this.sendMeeting("meeting:presentation", { action: "claim", mode, boardMode: mode === "whiteboard" ? boardMode : undefined });
  }
  claimPresenter(): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    this.sendMeeting("meeting:presentation", { action: "presenter-claim" });
  }
  setPresenterTarget(target: Exclude<PresentationTarget, "">): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    this.sendMeeting("meeting:presentation", { action: "presenter-target", target });
  }
  requestEveryoneFollowPresenter(): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    this.sendMeeting("meeting:presentation", { action: "presenter-follow-all" });
  }
  releasePresenter(): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    this.sendMeeting("meeting:presentation", { action: "presenter-release" });
  }
  sendWhiteboardViewport(viewport: Omit<WhiteboardViewport, "epoch">): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    this.sendMeeting("meeting:presentation", { action: "viewport", viewport });
  }
  releasePresentation(mode: Exclude<PresentationMode, ""> = "screen"): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    this.sendMeeting("meeting:presentation", { action: "release", mode });
  }
  setWhiteboardVisibility(visible: boolean): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    this.sendMeeting("meeting:presentation", { action: "visibility", visible: visible === true });
  }
  forcePresentationFocus(target: Exclude<PresentationFocusTarget, "">): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    this.sendMeeting("meeting:presentation", { action: "force-focus", target });
  }
  releasePresentationFocus(): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    this.sendMeeting("meeting:presentation", { action: "release-focus" });
  }
  requestPresentationFocus(target: Exclude<PresentationFocusTarget, "">): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    this.sendMeeting("meeting:sharing-request", { action: "focus-request", target });
  }
  respondPresentationFocus(requestId: string, to: string, target: Exclude<PresentationFocusTarget, "">, accepted: boolean): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    if (!requestId || !to) return;
    this.sendMeeting("meeting:sharing-request", { action: "focus-response", requestId, to, target, accepted: accepted === true });
  }
  forceWhiteboardFocus(): void {
    this.forcePresentationFocus("whiteboard");
  }
  releaseWhiteboardFocus(): void {
    this.releasePresentationFocus();
  }
  requestWhiteboardFocus(): void {
    this.requestPresentationFocus("whiteboard");
  }
  respondWhiteboardFocus(requestId: string, to: string, accepted: boolean): void {
    this.respondPresentationFocus(requestId, to, "whiteboard", accepted);
  }
  requestExcalidrawScene(): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    this.sendMeeting("meeting:excalidraw", { action: "request" });
  }
  sendExcalidrawScene(scene: unknown, operation?: { id: string; kind: string; baseRevision: number; elementIds: string[] }): void {
    if (!this.isMeetingRoom(this.meetingChannel) || this.state.stage === "idle" || this.state.stage === "leaving") return;
    this.sendMeeting("meeting:excalidraw", { action: "update", scene, ...(operation ? { operation } : {}) });
  }
  breakoutCreate(assignments: { room: string; members: string[] }[]): void {
    this.sendMeeting("meeting:breakout", { action: "create", assignments });
  }
  breakoutRecall(): void {
    this.sendMeeting("meeting:breakout", { action: "recall" });
  }
  createBreakoutRoom(): void { this.sendMeeting("meeting:breakout", { action: "create-room" }); }
  renameBreakoutRoom(room: string, name: string): void { this.sendMeeting("meeting:breakout", { action: "rename-room", room, name }); }
  deleteBreakoutRoom(room: string): void { this.sendMeeting("meeting:breakout", { action: "delete-room", room }); }
  enterBreakoutRoom(room: string): void { this.sendMeeting("meeting:breakout", { action: "enter-room", room }); }
  recallBreakoutRooms(): void { this.sendMeeting("meeting:breakout", { action: "recall-rooms" }); }

  // ── 会议邀请（Host 定向 / 被邀请方来电响应）────────────────
  setSourceRoomId(roomId: string): void {
    if (!roomId || this.state.sourceRoomId === roomId) return;
    this.state = { ...this.state, sourceRoomId: roomId };
    this.emit();
  }

  sendInvite(to: string, inviteUrl?: string): void {
    if (!this.isMeetingRoom(this.meetingChannel)) return;
    if (!to || to === this.clientId()) return;
    const sourceRoomId = this.state.sourceRoomId || settingsStore.get("roomId") || "";
    if (!sourceRoomId) {
      console.warn("[meeting] 缺少原始房间号，无法发送邀请");
      return;
    }
    this.state = {
      ...this.state,
      inviteStates: { ...this.state.inviteStates, [to]: { status: "sending", at: Date.now() } },
    };
    this.emit();
    // from/to 均由服务器注入/校验：客户端只声明 to 与原始房间上下文
    this.sendMeeting("meeting:invite", { action: "invite", to, sourceRoomId, inviteUrl });
  }

  respondInvite(inviteId: string, action: "accept" | "reject"): void {
    const invite = this.incomingInvites.get(inviteId);
    if (!invite) return;
    if (isInviteExpired(invite.expiresAt)) {
      // 迟到的响应：本地直接按过期处理，不再上行（服务端也会拒绝）
      this.state = { ...this.state, pendingInvite: null };
      this.emit();
      return;
    }
    this.sendMeeting("meeting:invite", { action, inviteId }, invite.meetingId);
    this.state = { ...this.state, pendingInvite: null };
    this.emit();
  }

  dismissInvite(inviteId: string): void {
    if (this.state.pendingInvite?.inviteId !== inviteId) return;
    this.state = { ...this.state, pendingInvite: null };
    this.emit();
  }

  /** 是否当前会议主持人（用于决定是否显示「申请加入」处理 UI）。 */
  private isMeetingHost(): boolean {
    return Boolean(this.state.hostId) && this.state.hostId === this.clientId();
  }

  /** 原始房间成员申请加入指定会议（通过服务器定向转发到主持人）。 */
  applyToMeeting(meetingId: string, sourceRoomId?: string): boolean {
    const room = this.state.sourceRoomId || sourceRoomId || settingsStore.get("roomId") || "";
    if (!meetingId || !room) return false;
    if (Object.values(this.state.applicationStates).some((application) => application.meetingId === meetingId && application.status === "pending")) return false;
    const requestId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.state = {
      ...this.state,
      applicationStates: {
        ...this.state.applicationStates,
        [requestId]: { requestId, meetingId, status: "pending", at: Date.now() },
      },
    };
    this.emit();
    // sendMeetingMessage 走原始 WS 直发（不经过 broadcastSignal 的房间广播）。
    // channel 用会议号，服务器按 message.Channel 路由到会议处理；sourceRoomId 是申请上下文。
    realTimeColab.sendMeetingMessage("meeting:invite", {
      action: "apply",
      to: meetingId,
      sourceRoomId: room,
      requestId,
    }, meetingId);
    return true;
  }

  /** 主持人接受申请：由服务端推进申请状态，申请方随后复用 meeting:join 直接入会。 */
  acceptApplicant(requestId: string): void {
    if (!this.isMeetingHost()) return;
    const applicant = this.state.applicants.get(requestId);
    if (!applicant || applicant.status !== "pending") return;
    const next = new Map(this.state.applicants);
    next.set(requestId, { ...applicant, status: "accepting" });
    this.state = { ...this.state, applicants: next };
    this.emit();
    this.sendMeeting("meeting:invite", {
      action: "apply-response",
      requestId,
      decision: "accept",
      to: applicant.uniqId,
      sourceRoomId: this.state.sourceRoomId ?? "",
    }, this.meetingChannel);
  }

  /** 主持人拒绝申请：服务端定向回执申请方，双方同时清理待处理行。 */
  rejectApplicant(requestId: string): void {
    if (!this.isMeetingHost()) return;
    const applicant = this.state.applicants.get(requestId);
    if (!applicant || applicant.status !== "pending") return;
    const next = new Map(this.state.applicants);
    next.set(requestId, { ...applicant, status: "rejecting" });
    this.state = { ...this.state, applicants: next };
    this.emit();
    this.sendMeeting("meeting:invite", {
      action: "apply-response",
      requestId,
      decision: "reject",
      to: applicant.uniqId,
      sourceRoomId: this.state.sourceRoomId ?? "",
    }, this.meetingChannel);
  }

  /** 服务器错误到达时回滚「发送中」的邀请行（允许重试）。 */
  private failSendingInvites(): void {
    const sending = Object.entries(this.state.inviteStates).filter(([, st]) => st.status === "sending");
    if (sending.length === 0) return;
    const next = { ...this.state.inviteStates };
    for (const [userId] of sending) delete next[userId];
    this.state = { ...this.state, inviteStates: next };
    this.emit();
  }

  /**
   * 切换到另一会议房间（breakout invite/recall）：保留本地媒体流，
   * 拆当前 PC 与订阅 → 重新订阅/join/发布。比 leave+join 少一次 getUserMedia。
   */
  async switchMeeting(roomId: string): Promise<void> {
    if (!/^\d{4}[A-Z]\d{1,2}$|^\d{4}$/.test(roomId)) return;
    const prevChannel = this.meetingChannel;
    const lifecycle = ++this.lifecycle;
    // Stop capture before switching identity/channel and never let an old
    // room's queued speech or AI response reach the new room.
    this.state = { ...this.state, stage: "joining", microphonePending: false };
    this.emit();
    if (prevChannel) this.flushMinutesSegmentQueue(prevChannel);
    this.clearMinutesSegmentQueue();
    this.rejectMeetingAIRequests();
    this.monitorLocalMicrophone();
    this.clearSubscribers();
    this.publishOfferPc = null;
    // 1) 离开当前房间（不发 meeting:leave 也会因空房被清理，但显式发更快释放）
    if (prevChannel) {
      this.sendMeeting("meeting:leave", { switchTo: roomId }, prevChannel);
    }
    // 3) 拆发布 PC（保留 localStream 供重发布；仅停屏幕共享轨）
    if (this.screenSender?.track) {
      try { this.screenSender.track.stop(); } catch { /* 已停止 */ }
    }
    this.screenSender = null;
    this.state = { ...this.state, screenOn: false };
    this.stopAdaptiveVideoControl();
    if (this.pc) {
      this.pc.close();
      this.pc = null;
    }
    // 4) 重置成员表并切入新房间
    this.meetingChannel = roomId;
    this.stopMeetingHeartbeat();
    this.syncMeetingRoute(roomId);
    this.state = { ...this.state, roomId, title: undefined, hostId: undefined, minutes: { ...EMPTY_MINUTES }, minutesSubscription: { enabled: false }, members: [], remoteTracks: [], presentation: { mode: "", ownerId: "", epoch: 0, screenOwnerId: "", screenEpoch: 0, whiteboardActive: false, whiteboardLeaderId: "", whiteboardEpoch: 0, whiteboardVisible: false, whiteboardForceOpen: false, whiteboardFocusEpoch: 0, focusTarget: "", focusEpoch: 0, presenterId: "", presenterEpoch: 0, presenterTarget: "", presenterFollowEpoch: 0 } };
    this.setStage("joining");
    this.emit();
    this.sendMeeting("meeting:join", {
      roomId,
      userName: realTimeColab.getUserName() ?? this.clientId().split(":", 1)[0],
    });
    this.watchJoinAcknowledgement(roomId, lifecycle);
    this.sendLocalMediaState(roomId);
    this.startMeetingHeartbeat(roomId);
    try {
      await this.createPublishPC(roomId, lifecycle);
    } catch (error) {
      if (this.isCurrentMeeting(roomId, lifecycle)) {
        console.warn("[meeting] 切换房间后发布端 PC 创建失败", error);
        this.sendMeeting("meeting:leave", {}, roomId);
        this.abortFailedJoin({ kind: "unavailable", message: t("meeting.switchFailed", "切换会议失败，请重试。") });
      }
    }
  }

  /** Keep the hash route in sync with a breakout room without reloading the page. */
  private syncMeetingRoute(roomId: string): void {
    if (typeof window === "undefined" || !window.location.hash.startsWith("#/meeting")) return;
    const [, query = ""] = window.location.hash.split("?", 2);
    const params = new URLSearchParams(query);
    params.set("room", roomId);
    window.history.replaceState(window.history.state, "", `#/meeting?${params.toString()}`);
  }
}

/**
 * 远端轨道诊断快照：track 缺失时对应字段置 null（诊断不得反向影响采集/订阅行为）。
 * kind 归一为 audio|video，会议层语义（screen）保留在 source。
 */
function remoteTrackDump(remote: RemoteTrack): MeetingDump["remoteTracks"][number] {
  const track = remote.track ?? null;
  return {
    uniqId: remote.uniqId,
    kind: remote.kind === "audio" ? "audio" : "video",
    source: remote.kind,
    trackId: track ? track.id : null,
    readyState: track ? track.readyState : null,
    muted: track ? track.muted : null,
    enabled: track ? track.enabled : null,
  };
}

/** 前端会议 SFU 接入的共享单例。 */
const meetingManagerImpl = new MeetingManagerImpl();
export const meetingManager: MeetingManager = meetingManagerImpl;

// 诊断出口注册（window.__ls.dump）：只读汇聚，不参与任何会话逻辑。
registerDiagnosticsProvider({
  meeting: () => meetingManagerImpl.diagnosticsSnapshot(),
  connection: () => ({
    phaseOrState: settingsStore.getUnrmb("serverConnState") ?? null,
    // 重连尝试次数暂无公开读口（colabLib 私有计数，属 V2 RetrySupervisor 域）→ 留 null。
    reconnectAttempt: null,
  }),
});
installDiagnostics();
