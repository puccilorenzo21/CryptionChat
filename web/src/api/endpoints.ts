/**
 * Typed API wrapper covering ALL 59 `api.php` actions documented in `SPEC-API.md`,
 * plus auxiliary endpoints (`update.json`, `beta_update.json`, `get_broadcast.php`,
 * `predefinedimage.json`, `send_feedback.php`, `update_version.php`, `join.php`).
 * Also exports `UnifiedPollController` for abort-on-call-change long-polling.
 */

import type {
  ApiResponse,
  BetaUpdateInfo,
  BroadcastInfo,
  CallSignal,
  CallSignalType,
  ChatSummary,
  DeviceBundle,
  DeviceIdentityRecord,
  DeviceInfo,
  DeviceLinkApproveResult,
  DeviceLinkInfo,
  DeviceLinkInitResult,
  DeviceLinkPollResult,
  FeedbackPayload,
  GetMessagesData,
  GroupMember,
  KeyBundleUploadPayload,
  KeyDistributionRecord,
  KeyDistributionType,
  Message,
  MessageReaction,
  MessageStatus,
  MessageType,
  PeerBundle,
  PredefinedBackground,
  PublicIdentityKeys,
  ReadReceipt,
  SearchUserResult,
  SyncEventRecord,
  UnifiedPollData,
  UnifiedPollIncomingCall,
  UnifiedPollMessage,
  UpdateInfo,
} from '../types';
import {
  buildFormData,
  CryptionChatApiClient,
  defaultApiClient,
  formatUtcSqlTimestamp,
  parseUtcTimestamp,
  toBool,
  toNullableNum,
  toNum,
  UNIFIED_POLL_TIMEOUT_MS,
} from './client';

// ==================== Normalization helpers ====================

export interface LoginResponseData {
  user_id: number;
  username: string;
  profile_picture_url: string | null;
  token: string;
  is_beta_tester: boolean;
  device_num: number;
  is_primary: boolean;
  device_certified: boolean;
  active_devices_count: number;
}

export interface SendMessageResponseData {
  message_id: number;
  sent_at: string;
  client_msg_id: string | null;
  sender_device_num: number;
}

export interface InitiateCallResponseData {
  call_id: number;
  caller_device_num: number;
  callee_devices: Array<{ user_id: number; device_num: number }>;
}

export interface AnswerCallResponseData {
  call_id: number;
  caller_device_num: number;
  receiver_device_num: number;
}

export interface StartPrivateChatData {
  group_id: number;
  group_name: string;
  is_private_chat: boolean;
  e2ee_version: number;
  membership_epoch: number;
}

export interface CreateGroupData {
  group_code: string;
  group_id: number;
  e2ee_version: number;
  membership_epoch: number;
}

export interface LegacyNewMessageNotification {
  id: number;
  group_id: number;
  group_name: string;
  sender_username: string;
  encrypted_message: string;
  timestamp: string;
  profile_picture_url: string | null;
  is_private_chat: boolean;
  message_type: MessageType;
  is_view_once: boolean;
}

function normalizeMessageType(raw: unknown): MessageType {
  if (raw === 'image' || raw === 'audio' || raw === 'file' || raw === 'text') return raw;
  return 'text';
}

function normalizeMessageStatus(raw: unknown): MessageStatus {
  const n = toNum(raw, -1);
  if (n === 0 || n === 1 || n === 2 || n === -1) return n;
  return -1;
}

function normalizeSignalType(raw: unknown): CallSignalType {
  if (
    raw === 'offer' ||
    raw === 'answer' ||
    raw === 'candidate' ||
    raw === 'candidates_batch' ||
    raw === 'network_status' ||
    raw === 'call_status'
  ) {
    return raw;
  }
  return 'call_status';
}

function normalizeReaction(raw: Record<string, unknown>): MessageReaction {
  return {
    user_id: toNum(raw.user_id),
    username: String(raw.username ?? ''),
    reaction_emoji: String(raw.reaction_emoji ?? ''),
    profile_picture_url: typeof raw.profile_picture_url === 'string' ? raw.profile_picture_url : null,
  };
}

export function normalizeSearchUser(raw: Record<string, unknown>): SearchUserResult {
  return {
    id: toNum(raw.id),
    username: String(raw.username ?? ''),
    profile_picture_url: typeof raw.profile_picture_url === 'string' ? raw.profile_picture_url : null,
  };
}

export function normalizeChatSummary(raw: Record<string, unknown>): ChatSummary {
  return {
    id: toNum(raw.id),
    group_name: String(raw.group_name ?? ''),
    group_code: typeof raw.group_code === 'string' ? raw.group_code : null,
    is_admin: toBool(raw.is_admin),
    is_private_chat: toBool(raw.is_private_chat),
    e2ee_version: toNum(raw.e2ee_version, 2),
    membership_epoch: toNum(raw.membership_epoch, 1),
    unread_count: toNum(raw.unread_count, 0),
    profile_picture_url: typeof raw.profile_picture_url === 'string' ? raw.profile_picture_url : null,
    group_picture_url: typeof raw.group_picture_url === 'string' ? raw.group_picture_url : null,
    last_message_timestamp:
      typeof raw.last_message_timestamp === 'string' ? raw.last_message_timestamp : null,
    last_message: typeof raw.last_message === 'string' ? raw.last_message : null,
    last_message_sender_device_num: toNum(raw.last_message_sender_device_num, 1),
    last_message_client_msg_id:
      typeof raw.last_message_client_msg_id === 'string' ? raw.last_message_client_msg_id : null,
    is_online: toBool(raw.is_online),
  };
}

export function normalizeGroupMember(raw: Record<string, unknown>): GroupMember {
  return {
    user_id: toNum(raw.user_id),
    username: String(raw.username ?? ''),
    is_admin: toBool(raw.is_admin),
    profile_picture_url: typeof raw.profile_picture_url === 'string' ? raw.profile_picture_url : null,
    is_online: toBool(raw.is_online),
    last_seen: typeof raw.last_seen === 'string' ? raw.last_seen : null,
  };
}

export function normalizeMessage(raw: Record<string, unknown>, groupId?: number): Message {
  const reactionsRaw = Array.isArray(raw.reactions) ? raw.reactions : [];
  return {
    id: toNum(raw.id),
    group_id: groupId ?? toNullableNum(raw.group_id) ?? undefined,
    username: String(raw.username ?? ''),
    message: typeof raw.message === 'string' ? raw.message : '',
    timestamp: String(raw.timestamp ?? ''),
    isEdited: toBool(raw.isEdited ?? raw.is_edited),
    status: normalizeMessageStatus(raw.status),
    user_id: toNum(raw.user_id),
    sender_device_num: toNum(raw.sender_device_num, 1),
    client_msg_id: typeof raw.client_msg_id === 'string' ? raw.client_msg_id : null,
    replyToMessageId: toNullableNum(raw.replyToMessageId ?? raw.reply_to_message_id),
    replyToUsername:
      typeof (raw.replyToUsername ?? raw.reply_to_username) === 'string'
        ? String(raw.replyToUsername ?? raw.reply_to_username)
        : null,
    replyToMessageContent:
      typeof (raw.replyToMessageContent ?? raw.reply_to_message_content) === 'string'
        ? String(raw.replyToMessageContent ?? raw.reply_to_message_content)
        : null,
    replyToMessageType:
      raw.replyToMessageType != null || raw.reply_to_message_type != null
        ? normalizeMessageType(raw.replyToMessageType ?? raw.reply_to_message_type)
        : null,
    replyToIsViewOnce: toBool(raw.replyToIsViewOnce ?? raw.reply_to_is_view_once),
    replyToSenderDeviceNum: toNullableNum(raw.reply_to_sender_device_num ?? raw.replyToSenderDeviceNum),
    profile_picture_url: typeof raw.profile_picture_url === 'string' ? raw.profile_picture_url : null,
    message_type: normalizeMessageType(raw.message_type),
    file_id: toNullableNum(raw.file_id),
    file_url: typeof raw.file_url === 'string' ? raw.file_url : null,
    file_name: typeof raw.file_name === 'string' ? raw.file_name : null,
    file_mime_type: typeof raw.file_mime_type === 'string' ? raw.file_mime_type : null,
    file_size: toNullableNum(raw.file_size),
    audio_duration: toNullableNum(raw.audio_duration),
    reactions: reactionsRaw
      .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
      .map(normalizeReaction),
    is_view_once: toBool(raw.is_view_once),
    is_viewed_by_me: toBool(raw.is_viewed_by_me),
  };
}

export function normalizeGetMessagesData(
  raw: Record<string, unknown>,
  groupId: number,
): GetMessagesData {
  const list = Array.isArray(raw.messages) ? raw.messages : [];
  const typing = Array.isArray(raw.typing_users) ? raw.typing_users.map(String) : [];
  return {
    messages: list
      .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
      .map((m) => normalizeMessage(m, groupId)),
    auto_delete_minutes: toNum(raw.auto_delete_minutes, 0),
    typing_users: typing,
    is_current_user_admin: toBool(raw.is_current_user_admin),
    group_picture_url: typeof raw.group_picture_url === 'string' ? raw.group_picture_url : null,
    admins_only_chat: toBool(raw.admins_only_chat),
    e2ee_version: toNum(raw.e2ee_version, 2),
    membership_epoch: toNum(raw.membership_epoch, 1),
    encryption_key: typeof raw.encryption_key === 'string' ? raw.encryption_key : '',
    encryption_iv: typeof raw.encryption_iv === 'string' ? raw.encryption_iv : '',
    other_user_is_online: toBool(raw.other_user_is_online),
    other_user_last_seen:
      typeof raw.other_user_last_seen === 'string' ? raw.other_user_last_seen : null,
  };
}

export function normalizePeerBundle(raw: Record<string, unknown>): PeerBundle {
  const sigV2 =
    typeof raw.identity_dh_sig_v2 === 'string' && raw.identity_dh_sig_v2.length > 0
      ? raw.identity_dh_sig_v2
      : null;
  return {
    user_id: toNum(raw.user_id),
    device_num: toNum(raw.device_num, 1),
    platform: typeof raw.platform === 'string' ? raw.platform : 'android',
    is_primary: toBool(raw.is_primary, toNum(raw.device_num, 1) === 1),
    identity_sign_key: String(raw.identity_sign_key ?? ''),
    identity_dh_key: String(raw.identity_dh_key ?? ''),
    identity_dh_sig: String(raw.identity_dh_sig ?? ''),
    ...(sigV2 ? { identity_dh_sig_v2: sigV2 } : {}),
    auth_by_device_num: toNullableNum(raw.auth_by_device_num),
    auth_cert_sig: typeof raw.auth_cert_sig === 'string' ? raw.auth_cert_sig : null,
    auth_cert_ts: toNullableNum(raw.auth_cert_ts),
    spk_id: toNum(raw.spk_id),
    spk_pub: String(raw.spk_pub ?? ''),
    spk_sig: String(raw.spk_sig ?? ''),
    spk_created_at: toNum(raw.spk_created_at),
    opk_id: toNullableNum(raw.opk_id),
    opk_pub: typeof raw.opk_pub === 'string' && raw.opk_pub.length > 0 ? raw.opk_pub : null,
  };
}

export function normalizeDeviceBundle(raw: Record<string, unknown>): DeviceBundle {
  const base = normalizePeerBundle(raw);
  return {
    ...base,
    device_num: toNum(raw.device_num, 1),
    platform: typeof raw.platform === 'string' ? raw.platform : 'android',
    is_primary: toBool(raw.is_primary, toNum(raw.device_num, 1) === 1),
  };
}

export function normalizeDeviceIdentityRecord(raw: Record<string, unknown>): DeviceIdentityRecord {
  return {
    device_num: toNum(raw.device_num, 1),
    platform: typeof raw.platform === 'string' ? raw.platform : 'android',
    is_primary: toBool(raw.is_primary, toNum(raw.device_num, 1) === 1),
    identity_sign_key: String(raw.identity_sign_key ?? ''),
    identity_dh_key: String(raw.identity_dh_key ?? ''),
    identity_dh_sig: String(raw.identity_dh_sig ?? ''),
    identity_dh_sig_v2:
      typeof raw.identity_dh_sig_v2 === 'string' && raw.identity_dh_sig_v2.length > 0
        ? raw.identity_dh_sig_v2
        : null,
    auth_by_device_num: toNullableNum(raw.auth_by_device_num),
    auth_cert_sig: typeof raw.auth_cert_sig === 'string' ? raw.auth_cert_sig : null,
    auth_cert_ts: toNullableNum(raw.auth_cert_ts),
  };
}

export function normalizeDeviceInfo(raw: Record<string, unknown>): DeviceInfo {
  return {
    device_num: toNum(raw.device_num, 1),
    platform: typeof raw.platform === 'string' ? raw.platform : 'android',
    device_label: String(raw.device_label ?? ''),
    is_primary: toBool(raw.is_primary),
    is_current: toBool(raw.is_current),
    is_online: toBool(raw.is_online),
    last_seen: typeof raw.last_seen === 'string' ? raw.last_seen : null,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : null,
    identity_sign_key: String(raw.identity_sign_key ?? ''),
    identity_dh_key: String(raw.identity_dh_key ?? ''),
    auth_by_device_num: toNullableNum(raw.auth_by_device_num),
    auth_cert_sig: typeof raw.auth_cert_sig === 'string' ? raw.auth_cert_sig : null,
    auth_cert_ts: toNullableNum(raw.auth_cert_ts),
    certified: toBool(raw.certified),
  };
}

export function normalizeSyncEvent(raw: Record<string, unknown>): SyncEventRecord {
  let payload: Record<string, unknown> | string | null = null;
  if (raw.payload && typeof raw.payload === 'object') {
    payload = raw.payload as Record<string, unknown>;
  } else if (typeof raw.payload === 'string') {
    try {
      const parsed = JSON.parse(raw.payload) as unknown;
      payload = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : raw.payload;
    } catch {
      payload = raw.payload;
    }
  }
  return {
    id: toNum(raw.id),
    user_id: toNullableNum(raw.user_id) ?? undefined,
    target_device_num: toNullableNum(raw.target_device_num) ?? undefined,
    source_device_num: toNullableNum(raw.source_device_num) ?? undefined,
    event_type: String(raw.event_type ?? ''),
    group_id: toNullableNum(raw.group_id),
    payload,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : null,
  };
}

export function normalizePublicIdentityKeys(raw: Record<string, unknown>): PublicIdentityKeys {
  const sigV2 =
    typeof raw.identity_dh_sig_v2 === 'string' && raw.identity_dh_sig_v2.length > 0
      ? raw.identity_dh_sig_v2
      : null;
  return {
    user_id: toNum(raw.user_id),
    identity_sign_key: String(raw.identity_sign_key ?? ''),
    identity_dh_key: String(raw.identity_dh_key ?? ''),
    identity_dh_sig: String(raw.identity_dh_sig ?? ''),
    ...(sigV2 ? { identity_dh_sig_v2: sigV2 } : {}),
  };
}

export function normalizeKeyDistribution(raw: Record<string, unknown>): KeyDistributionRecord {
  return {
    id: toNum(raw.id),
    group_id: toNum(raw.group_id),
    sender_id: toNum(raw.sender_id),
    sender_device_num: toNum(raw.sender_device_num, 1),
    recipient_device_num: toNum(raw.recipient_device_num, 1),
    epoch: toNum(raw.epoch, 1),
    dist_type: String(raw.dist_type ?? 'sender_key'),
    payload: String(raw.payload ?? ''),
    created_at: String(raw.created_at ?? ''),
  };
}

export function normalizeIncomingCall(raw: Record<string, unknown>): UnifiedPollIncomingCall {
  return {
    call_id: toNum(raw.call_id),
    caller_id: toNum(raw.caller_id),
    caller_device_num: toNum(raw.caller_device_num, 1),
    group_id: toNum(raw.group_id),
    caller_username: String(raw.caller_username ?? ''),
    profile_picture_url: typeof raw.profile_picture_url === 'string' ? raw.profile_picture_url : null,
  };
}

export function normalizeSignal(raw: Record<string, unknown>): CallSignal {
  return {
    id: toNum(raw.id),
    type: normalizeSignalType(raw.type),
    sender_device_num: toNum(raw.sender_device_num, 1),
    recipient_device_num: toNum(raw.recipient_device_num, 0),
    payload: String(raw.payload ?? ''),
  };
}

export function normalizeUnifiedPollData(raw: Record<string, unknown>): UnifiedPollData {
  const out: UnifiedPollData = {};
  if (raw.incoming_call && typeof raw.incoming_call === 'object') {
    out.incoming_call = normalizeIncomingCall(raw.incoming_call as Record<string, unknown>);
  }
  if (Array.isArray(raw.messages)) {
    out.messages = raw.messages
      .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
      .map(
        (m): UnifiedPollMessage => ({
          id: toNum(m.id),
          group_id: toNum(m.group_id),
          group_name: String(m.group_name ?? ''),
          is_private_chat: toBool(m.is_private_chat),
          sender_username: String(m.sender_username ?? ''),
          sender_user_id: toNullableNum(m.sender_user_id) ?? undefined,
          sender_device_num: toNum(m.sender_device_num, 1),
          client_msg_id: typeof m.client_msg_id === 'string' ? m.client_msg_id : null,
          encrypted_message: String(m.encrypted_message ?? ''),
          timestamp: String(m.timestamp ?? ''),
          isEdited: toBool(m.isEdited ?? m.is_edited),
          profile_picture_url: typeof m.profile_picture_url === 'string' ? m.profile_picture_url : null,
          message_type: normalizeMessageType(m.message_type),
          replyToEncryptedContent:
            typeof m.replyToEncryptedContent === 'string' ? m.replyToEncryptedContent : null,
          replyToUsername: typeof m.replyToUsername === 'string' ? m.replyToUsername : null,
          replyToSenderDeviceNum: toNullableNum(m.reply_to_sender_device_num ?? m.replyToSenderDeviceNum),
          is_view_once: toBool(m.is_view_once),
          is_mention: toBool(m.is_mention),
        }),
      );
  }
  if (Array.isArray(raw.signals)) {
    out.signals = raw.signals
      .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
      .map(normalizeSignal);
  }
  if (Array.isArray(raw.sync_events)) {
    out.sync_events = raw.sync_events
      .filter((ev): ev is Record<string, unknown> => Boolean(ev && typeof ev === 'object'))
      .map(normalizeSyncEvent);
  }
  if (raw.last_sync_event_id !== undefined) {
    const syncId = toNullableNum(raw.last_sync_event_id);
    if (syncId !== null && syncId >= 0) out.last_sync_event_id = syncId;
  }
  if (raw.my_device_num !== undefined) {
    const dn = toNullableNum(raw.my_device_num);
    if (dn !== null && dn > 0) out.my_device_num = dn;
  }
  if (raw.call_ended !== undefined) out.call_ended = toBool(raw.call_ended);
  if (raw.has_key_distributions !== undefined) {
    out.has_key_distributions = toBool(raw.has_key_distributions);
  }
  if (raw.latest_dist_id !== undefined) {
    const latest = toNullableNum(raw.latest_dist_id);
    if (latest !== null && latest >= 0) {
      out.latest_dist_id = latest;
    }
  }
  return out;
}

function mapData<T, R>(res: ApiResponse<T>, mapper: (d: T) => R): ApiResponse<R> {
  return {
    status: res.status,
    message: res.message,
    data: res.status === 'success' && res.data !== null ? mapper(res.data) : null,
  };
}

function isLiveBackgroundUrl(url: string): boolean {
  const clean = url.split('?')[0].toLowerCase();
  return clean.endsWith('.mp4') || clean.endsWith('.webm') || clean.endsWith('.mkv');
}

// ==================== API Endpoints Factory ====================

export function createApiEndpoints(client: CryptionChatApiClient = defaultApiClient) {
  return {
    client,

    // -------------------- 2.1 Auth, Migration & Account (15 actions) --------------------

    registerRequestCode(params: {
      username: string;
      email: string;
      password: string;
      device_id: string;
    }): Promise<ApiResponse<null>> {
      return client.postAction<null>('register_request_code', params, { auth: false });
    },

    registerVerifyCode(params: {
      username: string;
      email: string;
      password: string;
      code: string;
    }): Promise<ApiResponse<null>> {
      return client.postAction<null>('register_verify_code', params, { auth: false });
    },

    async login(params: {
      email: string;
      password: string;
      device_id: string;
      platform?: 'web' | 'android';
      device_label?: string;
    }): Promise<ApiResponse<LoginResponseData>> {
      const res = await client.postAction<Record<string, unknown>>(
        'login',
        {
          ...params,
          platform: params.platform ?? 'web',
          device_label: params.device_label ?? 'Web Browser',
        },
        { auth: false },
      );
      return mapData(res, (d) => ({
        user_id: toNum(d.user_id),
        username: String(d.username ?? ''),
        profile_picture_url: typeof d.profile_picture_url === 'string' ? d.profile_picture_url : null,
        token: String(d.token ?? ''),
        is_beta_tester: toBool(d.is_beta_tester),
        device_num: toNum(d.device_num, 1),
        is_primary: toBool(d.is_primary, toNum(d.device_num, 1) === 1),
        device_certified: toBool(d.device_certified, toNum(d.device_num, 1) === 1),
        active_devices_count: toNum(d.active_devices_count, 1),
      }));
    },

    logout(logoutAll = false): Promise<ApiResponse<null>> {
      return client.postAction<null>('logout', logoutAll ? { logout_all: 1 } : {});
    },

    // -------------------- 2.1b Multi-Device Linking & Management (6 actions) --------------------

    async linkDeviceInit(params: {
      device_id: string;
      platform: 'web' | 'android';
      device_label: string;
      identity_sign_key: string;
      identity_dh_key: string;
      identity_dh_sig: string;
      identity_dh_sig_v2?: string | null;
      spk_id: number;
      spk_pub: string;
      spk_sig: string;
      spk_created_at: number;
      opks_json: string;
    }): Promise<ApiResponse<DeviceLinkInitResult>> {
      const res = await client.postAction<Record<string, unknown>>(
        'link_device_init',
        {
          ...params,
          identity_dh_sig_v2: params.identity_dh_sig_v2 ?? undefined,
        },
        { auth: false },
      );
      return mapData(res, (d) => ({
        pair_id: String(d.pair_id ?? ''),
        poll_secret: String(d.poll_secret ?? ''),
        expires_at: String(d.expires_at ?? ''),
        qr_uri: '',
      }));
    },

    async linkDevicePoll(
      pairId: string,
      pollSecret: string,
    ): Promise<ApiResponse<DeviceLinkPollResult>> {
      const res = await client.postAction<Record<string, unknown>>(
        'link_device_poll',
        { pair_id: pairId, poll_secret: pollSecret },
        { auth: false },
      );
      return mapData(res, (d) => {
        const status =
          d.link_status === 'approved' || d.link_status === 'expired' ? d.link_status : 'pending';
        return {
          link_status: status,
          ...(typeof d.token === 'string' ? { token: d.token } : {}),
          ...(d.user_id !== undefined ? { user_id: toNum(d.user_id) } : {}),
          ...(typeof d.username === 'string' ? { username: d.username } : {}),
          ...(typeof d.email === 'string' ? { email: d.email } : {}),
          ...(d.is_beta_tester !== undefined ? { is_beta_tester: toBool(d.is_beta_tester) } : {}),
          ...(d.profile_picture_url !== undefined
            ? {
                profile_picture_url:
                  typeof d.profile_picture_url === 'string' ? d.profile_picture_url : null,
              }
            : {}),
          ...(d.device_num !== undefined ? { device_num: toNum(d.device_num, 2) } : {}),
          ...(d.is_primary !== undefined ? { is_primary: toBool(d.is_primary) } : {}),
          ...(d.device_certified !== undefined
            ? { device_certified: toBool(d.device_certified) }
            : {}),
          ...(d.approved_by_device_num !== undefined
            ? { approved_by_device_num: toNum(d.approved_by_device_num, 1) }
            : {}),
          ...(typeof d.auth_cert_sig === 'string' ? { auth_cert_sig: d.auth_cert_sig } : {}),
          ...(d.auth_cert_ts !== undefined ? { auth_cert_ts: toNum(d.auth_cert_ts) } : {}),
        };
      });
    },

    async linkDeviceInfo(pairId: string): Promise<ApiResponse<DeviceLinkInfo>> {
      const res = await client.postAction<Record<string, unknown>>('link_device_info', {
        pair_id: pairId,
      });
      return mapData(res, (d) => ({
        pair_id: String(d.pair_id ?? pairId),
        platform: String(d.platform ?? 'web'),
        device_label: String(d.device_label ?? ''),
        identity_sign_key: String(d.identity_sign_key ?? ''),
        identity_dh_key: String(d.identity_dh_key ?? ''),
        next_device_num: toNum(d.next_device_num ?? d.assigned_device_num, 2),
        expires_at: String(d.expires_at ?? ''),
      }));
    },

    async linkDeviceApprove(params: {
      pair_id?: string;
      target_device_num?: number;
      auth_cert_sig: string;
      auth_cert_ts: number;
    }): Promise<ApiResponse<DeviceLinkApproveResult>> {
      const res = await client.postAction<Record<string, unknown>>('link_device_approve', {
        pair_id: params.pair_id,
        target_device_num: params.target_device_num,
        auth_cert_sig: params.auth_cert_sig,
        auth_cert_ts: params.auth_cert_ts,
      });
      return mapData(res, (d) => ({
        device_num: toNum(d.device_num, params.target_device_num ?? 2),
        device_label: String(d.device_label ?? ''),
        platform: String(d.platform ?? 'web'),
        identity_sign_key: String(d.identity_sign_key ?? ''),
        identity_dh_key: String(d.identity_dh_key ?? ''),
      }));
    },

    async listDevices(): Promise<ApiResponse<{ my_device_num: number; devices: DeviceInfo[] }>> {
      const res = await client.postAction<Record<string, unknown>>('list_devices', {});
      return mapData(res, (d) => ({
        my_device_num: toNum(d.my_device_num, 1),
        devices: Array.isArray(d.devices)
          ? d.devices
              .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
              .map(normalizeDeviceInfo)
          : [],
      }));
    },

    revokeDevice(targetDeviceNum: number): Promise<ApiResponse<null>> {
      return client.postAction<null>('revoke_device', { target_device_num: targetDeviceNum });
    },

    requestPasswordReset(email: string): Promise<ApiResponse<null>> {
      return client.postAction<null>('request_password_reset', { email }, { auth: false });
    },

    submitPasswordReset(params: {
      email: string;
      code: string;
      new_password: string;
    }): Promise<ApiResponse<null>> {
      return client.postAction<null>('submit_password_reset', params, { auth: false });
    },

    async autoMigrateToken(params: {
      user_id: number;
      device_id: string;
    }): Promise<ApiResponse<{ token: string }>> {
      const res = await client.postAction<Record<string, unknown>>('auto_migrate_token', params, {
        auth: false,
      });
      return mapData(res, (d) => ({ token: String(d.token ?? '') }));
    },

    deleteAccount(userId: number): Promise<ApiResponse<null>> {
      return client.postAction<null>('delete_account', { user_id: userId });
    },

    executeServerPanic(userId: number, deleteAccount: boolean): Promise<ApiResponse<null>> {
      return client.postAction<null>('execute_server_panic', {
        user_id: userId,
        delete_account: deleteAccount ? 'true' : 'false',
      });
    },

    async searchUsers(userId: number, query: string, signal?: AbortSignal): Promise<ApiResponse<SearchUserResult[]>> {
      const res = await client.postAction<Array<Record<string, unknown>>>(
        'search_users',
        { user_id: userId, query },
        { signal },
      );
      return mapData(res, (arr) => (Array.isArray(arr) ? arr.map(normalizeSearchUser) : []));
    },

    async changeUsername(params: {
      user_id: number;
      new_username: string;
      password: string;
    }): Promise<ApiResponse<{ new_username: string }>> {
      const res = await client.postAction<Record<string, unknown>>('change_username', params);
      return mapData(res, (d) => ({ new_username: String(d.new_username ?? params.new_username) }));
    },

    async uploadProfilePicture(
      userId: number,
      file: Blob | File,
      filename = 'avatar.jpg',
      onProgress?: (loaded: number, total: number, percent: number) => void,
      signal?: AbortSignal,
    ): Promise<ApiResponse<{ profile_picture_url: string }>> {
      const fd = buildFormData(
        { action: 'upload_profile_picture', user_id: userId },
        { field: 'profile_picture', blob: file, filename: file instanceof File ? file.name : filename },
      );
      const res = await client.postMultipart<Record<string, unknown>>('upload_profile_picture', fd, {
        onProgress,
        signal,
      });
      return mapData(res, (d) => ({
        profile_picture_url: String(d.profile_picture_url ?? ''),
      }));
    },

    removeProfilePicture(userId: number): Promise<ApiResponse<null>> {
      return client.postAction<null>('remove_profile_picture', { user_id: userId });
    },

    setUserStatus(
      userId: number,
      status: 'online' | 'offline',
      hideOnlineStatus?: boolean,
    ): Promise<ApiResponse<null>> {
      return client.postAction<null>('set_user_status', {
        user_id: userId,
        status,
        hide_online_status: hideOnlineStatus !== undefined ? (hideOnlineStatus ? 'true' : 'false') : undefined,
      });
    },

    updatePrivacySettings(params: {
      user_id: number;
      send_read_receipts: boolean;
      hide_online_status?: boolean;
    }): Promise<ApiResponse<null>> {
      return client.postAction<null>('update_privacy_settings', {
        user_id: params.user_id,
        send_read_receipts: params.send_read_receipts,
        hide_online_status: params.hide_online_status,
      });
    },

    updateBetaStatus(userId: number, isBetaTester: boolean): Promise<ApiResponse<null>> {
      return client.postAction<null>('update_beta_status', {
        user_id: userId,
        is_beta_tester: isBetaTester,
      });
    },

    // -------------------- 2.2 Contacts / Chats & Groups (15 actions) --------------------

    async startOrGetPrivateChat(
      user1Id: number,
      user2Id: number,
      e2eeVersion = 2,
    ): Promise<ApiResponse<StartPrivateChatData>> {
      const res = await client.postAction<Record<string, unknown>>('start_or_get_private_chat', {
        user1_id: user1Id,
        user2_id: user2Id,
        e2ee_version: e2eeVersion,
      });
      return mapData(res, (d) => ({
        group_id: toNum(d.group_id),
        group_name: String(d.group_name ?? ''),
        is_private_chat: toBool(d.is_private_chat, true),
        e2ee_version: toNum(d.e2ee_version, e2eeVersion),
        membership_epoch: toNum(d.membership_epoch, 1),
      }));
    },

    async createGroup(
      userId: number,
      groupName: string,
      e2eeVersion = 2,
    ): Promise<ApiResponse<CreateGroupData>> {
      const res = await client.postAction<Record<string, unknown>>('create_group', {
        user_id: userId,
        group_name: groupName,
        e2ee_version: e2eeVersion,
      });
      return mapData(res, (d) => ({
        group_code: String(d.group_code ?? ''),
        group_id: toNum(d.group_id),
        e2ee_version: toNum(d.e2ee_version, e2eeVersion),
        membership_epoch: toNum(d.membership_epoch, 1),
      }));
    },

    async joinGroup(userId: number, code: string): Promise<ApiResponse<{ group_id: number }>> {
      const res = await client.postAction<Record<string, unknown>>('join_group', {
        user_id: userId,
        code: code.trim(),
      });
      return mapData(res, (d) => ({ group_id: toNum(d.group_id) }));
    },

    async getUserGroups(userId: number, signal?: AbortSignal): Promise<ApiResponse<ChatSummary[]>> {
      const res = await client.postAction<Array<Record<string, unknown>>>(
        'get_user_groups',
        { user_id: userId },
        { signal },
      );
      return mapData(res, (arr) => (Array.isArray(arr) ? arr.map(normalizeChatSummary) : []));
    },

    leaveGroup(userId: number, groupId: number): Promise<ApiResponse<null>> {
      return client.postAction<null>('leave_group', { user_id: userId, group_id: groupId });
    },

    deleteGroup(userId: number, groupId: number): Promise<ApiResponse<null>> {
      return client.postAction<null>('delete_group', { user_id: userId, group_id: groupId });
    },

    kickUser(groupId: number, adminId: number, userToKickId: number): Promise<ApiResponse<null>> {
      return client.postAction<null>('kick_user', {
        group_id: groupId,
        admin_id: adminId,
        user_to_kick_id: userToKickId,
      });
    },

    async createInviteLink(
      userId: number,
      groupId: number,
    ): Promise<ApiResponse<{ invite_code: string; share_url: string }>> {
      const res = await client.postAction<Record<string, unknown>>('create_invite_link', {
        user_id: userId,
        group_id: groupId,
      });
      return mapData(res, (d) => {
        const inviteCode = String(d.invite_code ?? '');
        return {
          invite_code: inviteCode,
          share_url: `https://your-server.example.com/CryptionChat/join.php?code=${encodeURIComponent(inviteCode)}`,
        };
      });
    },

    async getGroupMembers(groupId: number, signal?: AbortSignal): Promise<ApiResponse<GroupMember[]>> {
      const res = await client.postAction<Array<Record<string, unknown>>>(
        'get_group_members',
        { group_id: groupId },
        { signal },
      );
      return mapData(res, (arr) => (Array.isArray(arr) ? arr.map(normalizeGroupMember) : []));
    },

    regenerateKeys(groupId: number, userId: number): Promise<ApiResponse<null>> {
      return client.postAction<null>('regenerate_keys', { group_id: groupId, user_id: userId });
    },

    setAdminStatus(params: {
      group_id: number;
      admin_user_id: number;
      target_user_id: number;
      is_admin: boolean;
    }): Promise<ApiResponse<null>> {
      return client.postAction<null>('set_admin_status', {
        group_id: params.group_id,
        admin_user_id: params.admin_user_id,
        target_user_id: params.target_user_id,
        is_admin: params.is_admin ? 1 : 0,
      });
    },

    async changeGroupName(
      userId: number,
      groupId: number,
      newName: string,
    ): Promise<ApiResponse<{ new_name: string }>> {
      const res = await client.postAction<Record<string, unknown>>('change_group_name', {
        user_id: userId,
        group_id: groupId,
        new_name: newName,
      });
      return mapData(res, (d) => ({ new_name: String(d.new_name ?? newName) }));
    },

    setGroupChatMode(
      userId: number,
      groupId: number,
      adminsOnlyChat: boolean,
    ): Promise<ApiResponse<null>> {
      return client.postAction<null>('set_group_chat_mode', {
        user_id: userId,
        group_id: groupId,
        admins_only_chat: adminsOnlyChat,
      });
    },

    async uploadGroupPicture(
      userId: number,
      groupId: number,
      file: Blob | File,
      filename = 'group.jpg',
      onProgress?: (loaded: number, total: number, percent: number) => void,
      signal?: AbortSignal,
    ): Promise<ApiResponse<{ group_picture_url: string }>> {
      const fd = buildFormData(
        { action: 'upload_group_picture', user_id: userId, group_id: groupId },
        { field: 'group_picture', blob: file, filename: file instanceof File ? file.name : filename },
      );
      const res = await client.postMultipart<Record<string, unknown>>('upload_group_picture', fd, {
        onProgress,
        signal,
      });
      return mapData(res, (d) => ({
        group_picture_url: String(d.group_picture_url ?? ''),
      }));
    },

    removeGroupPicture(userId: number, groupId: number): Promise<ApiResponse<null>> {
      return client.postAction<null>('remove_group_picture', {
        user_id: userId,
        group_id: groupId,
      });
    },

    // -------------------- 2.3 Messages, Typing, Read Receipts, Reactions & Ephemeral (15 actions) --------------------

    async getMessages(
      groupId: number,
      userId: number,
      signal?: AbortSignal,
      multiDevice = true,
    ): Promise<ApiResponse<GetMessagesData>> {
      const res = await client.postAction<Record<string, unknown>>(
        'get_messages',
        {
          group_id: groupId,
          user_id: userId,
          multi_device: multiDevice ? 1 : 0,
          cache_buster: Date.now(),
        },
        { signal },
      );
      return mapData(res, (d) => normalizeGetMessagesData(d, groupId));
    },

    async sendMessage(params: {
      user_id: number;
      group_id: number;
      encrypted_message: string;
      envelopes_json?: string;
      client_msg_id?: string;
      expected_devices?: string;
      reply_to_message_id?: number | null;
      is_view_once?: boolean;
      mentioned_users?: number[];
    }): Promise<ApiResponse<SendMessageResponseData>> {
      const res = await client.postAction<Record<string, unknown>>('send_message', {
        user_id: params.user_id,
        group_id: params.group_id,
        encrypted_message: params.encrypted_message,
        envelopes_json: params.envelopes_json,
        client_msg_id: params.client_msg_id,
        expected_devices: params.expected_devices,
        reply_to_message_id: params.reply_to_message_id ?? undefined,
        is_view_once: params.is_view_once ? 'true' : undefined,
        mentioned_users_json:
          params.mentioned_users && params.mentioned_users.length > 0
            ? JSON.stringify(params.mentioned_users)
            : undefined,
      });
      return mapData(res, (d) => ({
        message_id: toNum(d.message_id ?? d.id),
        sent_at: String(d.sent_at ?? ''),
        client_msg_id: typeof d.client_msg_id === 'string' ? d.client_msg_id : params.client_msg_id ?? null,
        sender_device_num: toNum(d.sender_device_num, 1),
      }));
    },

    async sendFile(params: {
      user_id: number;
      group_id: number;
      encrypted_metadata: string;
      envelopes_json?: string;
      client_msg_id?: string;
      expected_devices?: string;
      encrypted_file: Blob;
      message_type?: MessageType;
      reply_to_message_id?: number | null;
      is_view_once?: boolean;
      mentioned_users?: number[];
      onProgress?: (loaded: number, total: number, percent: number) => void;
      signal?: AbortSignal;
    }): Promise<ApiResponse<SendMessageResponseData>> {
      const fd = buildFormData(
        {
          action: 'send_file',
          user_id: params.user_id,
          group_id: params.group_id,
          encrypted_metadata: params.encrypted_metadata,
          envelopes_json: params.envelopes_json,
          client_msg_id: params.client_msg_id,
          expected_devices: params.expected_devices,
          // In E2EE v2 uploads message_type MUST always be 'file' to avoid metadata leaks.
          message_type: params.message_type ?? 'file',
          reply_to_message_id: params.reply_to_message_id ?? undefined,
          is_view_once: params.is_view_once ? 'true' : undefined,
          mentioned_users_json:
            params.mentioned_users && params.mentioned_users.length > 0
              ? JSON.stringify(params.mentioned_users)
              : undefined,
        },
        {
          field: 'encrypted_file',
          blob: params.encrypted_file,
          filename: 'zk_payload.enc',
        },
      );
      const res = await client.postMultipart<Record<string, unknown>>('send_file', fd, {
        onProgress: params.onProgress,
        signal: params.signal,
      });
      return mapData(res, (d) => ({
        message_id: toNum(d.message_id ?? d.id),
        sent_at: String(d.sent_at ?? ''),
        client_msg_id: typeof d.client_msg_id === 'string' ? d.client_msg_id : params.client_msg_id ?? null,
        sender_device_num: toNum(d.sender_device_num, 1),
      }));
    },

    editMessage(
      userId: number,
      messageId: number,
      encryptedNewMessage: string,
      envelopesJson?: string,
      expectedDevices?: string,
    ): Promise<ApiResponse<null>> {
      return client.postAction<null>('edit_message', {
        user_id: userId,
        message_id: messageId,
        encrypted_new_message: encryptedNewMessage,
        envelopes_json: envelopesJson,
        expected_devices: expectedDevices,
      });
    },

    deleteMessage(userId: number, messageId: number): Promise<ApiResponse<null>> {
      return client.postAction<null>('delete_message', {
        user_id: userId,
        message_id: messageId,
      });
    },

    deleteZkMessage(userId: number, messageId: number): Promise<ApiResponse<null>> {
      return client.postAction<null>('delete_zk_message', {
        user_id: userId,
        message_id: messageId,
      });
    },

    deleteAllMessages(groupId: number): Promise<ApiResponse<null>> {
      return client.postAction<null>('delete_all_messages', { group_id: groupId });
    },

    setAutoDelete(groupId: number, minutes: number): Promise<ApiResponse<null>> {
      return client.postAction<null>('set_auto_delete', {
        group_id: groupId,
        minutes: Math.max(0, Math.round(minutes)),
      });
    },

    markMessagesAsRead(userId: number, groupId: number): Promise<ApiResponse<null>> {
      return client.postAction<null>('mark_messages_as_read', {
        user_id: userId,
        group_id: groupId,
      });
    },

    markSpecificMessagesAsRead(userId: number, messageIds: number[]): Promise<ApiResponse<null>> {
      return client.postAction<null>('mark_specific_messages_as_read', {
        user_id: userId,
        message_ids: JSON.stringify(messageIds),
      });
    },

    async getMessageReadBy(userId: number, messageId: number): Promise<ApiResponse<ReadReceipt[]>> {
      const res = await client.postAction<Array<Record<string, unknown>>>('get_message_read_by', {
        user_id: userId,
        message_id: messageId,
      });
      return mapData(res, (arr) =>
        Array.isArray(arr)
          ? arr.map((r) => ({
              username: String(r.username ?? ''),
              read_at: String(r.read_at ?? ''),
            }))
          : [],
      );
    },

    updateTypingStatus(
      userId: number,
      groupId: number,
      isTyping: boolean,
    ): Promise<ApiResponse<null>> {
      return client.postAction<null>(
        'update_typing_status',
        { user_id: userId, group_id: groupId, is_typing: isTyping },
        { skipRtt: true },
      );
    },

    reactToMessage(
      userId: number,
      messageId: number,
      reactionEmoji: string | null,
    ): Promise<ApiResponse<null>> {
      return client.postAction<null>('react_to_message', {
        user_id: userId,
        message_id: messageId,
        reaction_emoji: reactionEmoji ?? '',
      });
    },

    markViewOnceOpened(userId: number, messageId: number): Promise<ApiResponse<null>> {
      return client.postAction<null>('mark_view_once_opened', {
        user_id: userId,
        message_id: messageId,
      });
    },

    async checkNewMessagesLegacy(
      userId: number,
      lastTimestamp: string,
      signal?: AbortSignal,
    ): Promise<ApiResponse<LegacyNewMessageNotification[]>> {
      const res = await client.postAction<Array<Record<string, unknown>>>(
        'check_new_messages',
        { user_id: userId, last_timestamp: lastTimestamp },
        { signal, timeoutMs: 55_000, skipRtt: true },
      );
      return mapData(res, (arr) =>
        Array.isArray(arr)
          ? arr.map((m) => ({
              id: toNum(m.id),
              group_id: toNum(m.group_id),
              group_name: String(m.group_name ?? ''),
              sender_username: String(m.sender_username ?? ''),
              encrypted_message: String(m.encrypted_message ?? ''),
              timestamp: String(m.timestamp ?? ''),
              profile_picture_url:
                typeof m.profile_picture_url === 'string' ? m.profile_picture_url : null,
              is_private_chat: toBool(m.is_private_chat),
              message_type: normalizeMessageType(m.message_type),
              is_view_once: toBool(m.is_view_once),
            }))
          : [],
      );
    },

    // -------------------- 2.4 E2EE v2 Prekeys, Identity & Sender Keys (8 actions) --------------------

    async uploadKeyBundle(
      payload: KeyBundleUploadPayload,
    ): Promise<ApiResponse<{ inserted_opks: number }>> {
      const res = await client.postAction<Record<string, unknown>>('upload_key_bundle', {
        user_id: payload.user_id,
        identity_sign_key: payload.identity_sign_key,
        identity_dh_key: payload.identity_dh_key,
        identity_dh_sig: payload.identity_dh_sig,
        identity_dh_sig_v2: payload.identity_dh_sig_v2 ?? undefined,
        spk_id: payload.spk_id,
        spk_pub: payload.spk_pub,
        spk_sig: payload.spk_sig,
        spk_created_at: payload.spk_created_at,
        opks_json: payload.opks_json,
      });
      return mapData(res, (d) => ({ inserted_opks: toNum(d.inserted_opks, 0) }));
    },

    async uploadPrekeys(
      userId: number,
      opksJson: string,
    ): Promise<ApiResponse<{ inserted: number }>> {
      const res = await client.postAction<Record<string, unknown>>('upload_prekeys', {
        user_id: userId,
        opks_json: opksJson,
      });
      return mapData(res, (d) => ({ inserted: toNum(d.inserted, 0) }));
    },

    async getPrekeyCount(userId: number): Promise<ApiResponse<{ count: number }>> {
      const res = await client.postAction<Record<string, unknown>>('get_prekey_count', {
        user_id: userId,
      });
      return mapData(res, (d) => ({ count: toNum(d.count, 0) }));
    },

    async getPrekeyBundle(userId: number, targetUserId: number): Promise<ApiResponse<PeerBundle>> {
      const res = await client.postAction<Record<string, unknown>>('get_prekey_bundle', {
        user_id: userId,
        target_user_id: targetUserId,
      });
      return mapData(res, normalizePeerBundle);
    },

    async getDeviceBundles(
      userIds: number[],
      options?: { excludePairs?: string[]; popOpk?: boolean },
    ): Promise<ApiResponse<{ devices: DeviceBundle[] }>> {
      const uniqueIds = Array.from(new Set(userIds.filter((id) => id > 0))).slice(0, 100);
      const res = await client.postAction<Record<string, unknown>>('get_device_bundles', {
        user_ids: uniqueIds.join(','),
        exclude_pairs:
          options?.excludePairs && options.excludePairs.length > 0
            ? options.excludePairs.join(',')
            : undefined,
        pop_opk: options?.popOpk === false ? 0 : 1,
      });
      return mapData(res, (d) => ({
        devices: Array.isArray(d.devices)
          ? d.devices
              .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
              .map(normalizeDeviceBundle)
          : [],
      }));
    },

    async getIdentityKeys(
      userId: number,
      targetUserIds: number[],
    ): Promise<ApiResponse<PublicIdentityKeys[]>> {
      const uniqueIds = Array.from(new Set(targetUserIds.filter((id) => id > 0))).slice(0, 100);
      const res = await client.postAction<Array<Record<string, unknown>>>('get_identity_keys', {
        user_id: userId,
        target_user_ids_json: JSON.stringify(uniqueIds),
      });
      return mapData(res, (arr) =>
        Array.isArray(arr) ? arr.map(normalizePublicIdentityKeys) : [],
      );
    },

    async getIdentityKeysWithDevices(
      userId: number,
      targetUserIds: number[],
    ): Promise<ApiResponse<{ keys: PublicIdentityKeys[]; devices_by_user: Record<string, DeviceIdentityRecord[]> }>> {
      const uniqueIds = Array.from(new Set(targetUserIds.filter((id) => id > 0))).slice(0, 100);
      const res = await client.postAction<Record<string, unknown>>('get_identity_keys', {
        user_id: userId,
        target_user_ids_json: JSON.stringify(uniqueIds),
        include_devices: 1,
      });
      return mapData(res, (d) => {
        const keysRaw = Array.isArray(d.keys) ? d.keys : [];
        const devicesByUser: Record<string, DeviceIdentityRecord[]> = {};
        if (d.devices_by_user && typeof d.devices_by_user === 'object') {
          for (const [uid, list] of Object.entries(d.devices_by_user as Record<string, unknown>)) {
            if (Array.isArray(list)) {
              devicesByUser[uid] = list
                .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
                .map(normalizeDeviceIdentityRecord);
            }
          }
        }
        return {
          keys: keysRaw
            .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
            .map(normalizePublicIdentityKeys),
          devices_by_user: devicesByUser,
        };
      });
    },

    async sendKeyDistribution(params: {
      user_id: number;
      group_id: number;
      recipient_id: number;
      recipient_device_num?: number;
      epoch?: number;
      dist_type?: KeyDistributionType | string;
      payload: string;
    }): Promise<ApiResponse<{ id: number }>> {
      const res = await client.postAction<Record<string, unknown>>('send_key_distribution', {
        user_id: params.user_id,
        group_id: params.group_id,
        recipient_id: params.recipient_id,
        recipient_device_num: params.recipient_device_num ?? 1,
        epoch: params.epoch ?? 1,
        dist_type: params.dist_type ?? 'sender_key',
        payload: params.payload,
      });
      return mapData(res, (d) => ({ id: toNum(d.id) }));
    },

    async fetchKeyDistributions(
      userId: number,
      groupId = 0,
    ): Promise<ApiResponse<KeyDistributionRecord[]>> {
      const res = await client.postAction<Array<Record<string, unknown>>>(
        'fetch_key_distributions',
        { user_id: userId, group_id: groupId },
      );
      return mapData(res, (arr) => (Array.isArray(arr) ? arr.map(normalizeKeyDistribution) : []));
    },

    async ackKeyDistribution(
      userId: number,
      distributionIds: number[],
    ): Promise<ApiResponse<{ deleted: number }>> {
      const res = await client.postAction<Record<string, unknown>>('ack_key_distribution', {
        user_id: userId,
        distribution_ids_json: JSON.stringify(distributionIds),
      });
      return mapData(res, (d) => ({ deleted: toNum(d.deleted, 0) }));
    },

    // -------------------- 2.5 Realtime Long-Polling (1 action) --------------------

    async unifiedPoll(params: {
      user_id: number;
      last_timestamp: string;
      last_message_id?: number;
      last_dist_id?: number;
      last_sync_event_id?: number;
      multi_device?: boolean;
      active_call_id?: number;
      device_id: string;
      signal?: AbortSignal;
    }): Promise<ApiResponse<UnifiedPollData>> {
      const res = await client.postAction<Record<string, unknown>>(
        'unified_poll',
        {
          user_id: params.user_id,
          last_timestamp: params.last_timestamp,
          last_message_id: params.last_message_id && params.last_message_id > 0 ? params.last_message_id : 0,
          last_dist_id:
            params.last_dist_id !== undefined && params.last_dist_id >= 0
              ? params.last_dist_id
              : undefined,
          last_sync_event_id:
            params.last_sync_event_id !== undefined && params.last_sync_event_id >= 0
              ? params.last_sync_event_id
              : 0,
          multi_device: params.multi_device === false ? 0 : 1,
          active_call_id: params.active_call_id && params.active_call_id > 0 ? params.active_call_id : 0,
          device_id: params.device_id,
        },
        {
          signal: params.signal,
          timeoutMs: UNIFIED_POLL_TIMEOUT_MS,
          skipRtt: true,
        },
      );
      return mapData(res, normalizeUnifiedPollData);
    },

    /** Authenticated TURN/STUN ephemeral credentials proxy (`api.php?action=get_turn_credentials`). */
    async getTurnCredentials(
      preferredApp: 'lollo2' | 'lollo1344' = 'lollo2',
      signal?: AbortSignal,
    ): Promise<ApiResponse<{ app_name: string; ice_servers: Array<{ urls: string | string[]; username?: string; credential?: string }> }>> {
      const res = await client.postAction<Record<string, unknown>>(
        'get_turn_credentials',
        { preferred_app: preferredApp },
        { signal, timeoutMs: 8_000, skipRtt: true },
      );
      return mapData(res, (d) => ({
        app_name: String(d.app_name ?? preferredApp),
        ice_servers: Array.isArray(d.ice_servers)
          ? (d.ice_servers as Array<{ urls: string | string[]; username?: string; credential?: string }>)
          : [],
      }));
    },

    // -------------------- 2.6 Calls / WebRTC Signaling (6 actions) --------------------

    async initiateCall(
      callerId: number,
      receiverId: number,
      groupId: number,
    ): Promise<ApiResponse<InitiateCallResponseData>> {
      const res = await client.postAction<Record<string, unknown>>('initiate_call', {
        caller_id: callerId,
        receiver_id: receiverId,
        group_id: groupId,
      });
      return mapData(res, (d) => ({
        call_id: toNum(d.call_id),
        caller_device_num: toNum(d.caller_device_num, 1),
        callee_devices: Array.isArray(d.callee_devices)
          ? d.callee_devices
              .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
              .map((x) => ({
                user_id: toNum(x.user_id, receiverId),
                device_num: toNum(x.device_num, 1),
              }))
          : [],
      }));
    },

    async answerCall(callId: number): Promise<ApiResponse<AnswerCallResponseData>> {
      const res = await client.postAction<Record<string, unknown>>('answer_call', {
        call_id: callId,
      });
      return mapData(res, (d) => ({
        call_id: toNum(d.call_id, callId),
        caller_device_num: toNum(d.caller_device_num, 1),
        receiver_device_num: toNum(d.receiver_device_num, 1),
      }));
    },

    sendSignal(params: {
      call_id: number;
      sender_id: number;
      type: CallSignalType;
      payload: string;
      recipient_device_num?: number;
    }): Promise<ApiResponse<null>> {
      return client.postAction<null>('send_signal', {
        ...params,
        recipient_device_num: params.recipient_device_num ?? 0,
      });
    },

    async pollSignals(userId: number, callId: number, signal?: AbortSignal): Promise<ApiResponse<CallSignal[]>> {
      const res = await client.postAction<Array<Record<string, unknown>>>(
        'poll_signals',
        { user_id: userId, call_id: callId },
        { signal, skipRtt: true },
      );
      return {
        status: res.status,
        message: res.message,
        data: Array.isArray(res.data) ? res.data.map(normalizeSignal) : [],
      };
    },

    async checkCalls(userId: number): Promise<ApiResponse<UnifiedPollIncomingCall[]>> {
      const res = await client.postAction<Array<Record<string, unknown>>>('check_calls', {
        user_id: userId,
      });
      return mapData(res, (arr) => (Array.isArray(arr) ? arr.map(normalizeIncomingCall) : []));
    },

    endCall(callId: number, userId: number): Promise<ApiResponse<null>> {
      return client.postAction<null>('end_call', { call_id: callId, user_id: userId });
    },

    // -------------------- 2.7 Auxiliary Endpoints Outside api.php --------------------

    reportAppVersion(params: {
      user_id: number;
      version_name: string;
      version_code: number;
      platform?: 'web' | 'android';
    }): Promise<ApiResponse<null>> {
      return client.postFormExternal<null>('update_version.php', {
        ...params,
        platform: params.platform ?? 'web',
      });
    },

    sendFeedback(payload: FeedbackPayload): Promise<ApiResponse<null>> {
      return client.postFormExternal<null>('send_feedback.php', {
        user_id: payload.user_id,
        username: payload.username,
        feedback_text: payload.feedback_text,
        app_version: payload.app_version,
        device_model: payload.device_model,
        device_brand: payload.device_brand,
        os_version: payload.os_version,
      });
    },

    async getBroadcast(): Promise<ApiResponse<BroadcastInfo>> {
      const raw = await client.getJson<Record<string, unknown>>('get_broadcast.php', {
        cacheBust: true,
      });
      const dataObj =
        raw.data && typeof raw.data === 'object' ? (raw.data as Record<string, unknown>) : null;
      const status = raw.status === 'success' ? 'success' : 'error';
      return {
        status,
        message: typeof raw.message === 'string' ? raw.message : '',
        data:
          status === 'success' && dataObj
            ? {
                messageId: toNum(dataObj.messageId),
                messageTitle: String(dataObj.messageTitle ?? ''),
                messageText: String(dataObj.messageText ?? ''),
                isActive: toBool(dataObj.isActive),
              }
            : null,
      };
    },

    async fetchUpdateInfo(forceCheck = false): Promise<UpdateInfo> {
      const raw = await client.getJson<Record<string, unknown>>('update.json', {
        auth: false,
        cacheBust: true,
      });
      const info: UpdateInfo = {
        versionCode: toNum(raw.versionCode),
        versionName: typeof raw.versionName === 'string' ? raw.versionName : undefined,
        changelog: String(raw.changelog ?? ''),
        isForced: toBool(raw.isForced),
        minimumVersionCode: toNum(raw.minimumVersionCode),
        maintenance_mode: toBool(raw.maintenance_mode),
        maintenance_message: String(raw.maintenance_message ?? ''),
        isStrict: raw.isStrict !== undefined ? toBool(raw.isStrict) : undefined,
      };
      client.markMaintenanceChecked();
      if (forceCheck || info.maintenance_mode) {
        client.handleMaintenancePayload(info);
      }
      return info;
    },

    async fetchBetaUpdateInfo(): Promise<BetaUpdateInfo> {
      const raw = await client.getJson<Record<string, unknown>>('beta_update.json', {
        auth: false,
        cacheBust: true,
      });
      return {
        updateId: String(raw.updateId ?? ''),
        versionCode: toNum(raw.versionCode),
        versionName: typeof raw.versionName === 'string' ? raw.versionName : undefined,
        changelog: String(raw.changelog ?? ''),
        downloadUrl: String(raw.downloadUrl ?? ''),
        minimumVersionCode:
          raw.minimumVersionCode !== undefined ? toNum(raw.minimumVersionCode) : undefined,
        isForced: raw.isForced !== undefined ? toBool(raw.isForced) : undefined,
        isStrict: raw.isStrict !== undefined ? toBool(raw.isStrict) : undefined,
      };
    },

    async fetchPredefinedBackgrounds(): Promise<PredefinedBackground[]> {
      const raw = await client.getJson<Record<string, unknown>>('predefinedimage.json', {
        auth: false,
        cacheBust: true,
      });
      const urls = Array.isArray(raw.images) ? raw.images : [];
      return urls
        .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        .map((url, idx) => {
          const cleanName = url.split('/').pop()?.split('?')[0] ?? `bg_${idx + 1}`;
          return {
            id: `predef_${idx}_${cleanName}`,
            url: client.mediaUrl(url) ?? url,
            name: cleanName,
            isLive: isLiveBackgroundUrl(url),
          };
        });
    },

    buildJoinUrl(code: string): string {
      return `https://your-server.example.com/CryptionChat/join.php?code=${encodeURIComponent(code.trim())}`;
    },
  };
}

export type CryptionChatApi = ReturnType<typeof createApiEndpoints>;
export const api = createApiEndpoints(defaultApiClient);

// ==================== UnifiedPollController ====================

export interface UnifiedPollHandlers {
  onIncomingCall?: (call: UnifiedPollIncomingCall) => void;
  onMessages?: (messages: UnifiedPollMessage[]) => void;
  onSignals?: (signals: CallSignal[]) => void;
  onSyncEvents?: (events: SyncEventRecord[]) => void;
  onLastSyncEventId?: (eventId: number) => void;
  onMyDeviceNum?: (deviceNum: number) => void;
  onCallEnded?: () => void;
  onKeyDistributionsAvailable?: (latestDistId?: number) => void;
  onLatestDistId?: (latestDistId: number) => void;
  onPollSuccess?: () => void;
  onPollError?: (err: unknown) => void;
}

export interface UnifiedPollConfig {
  userId: number;
  deviceId: string;
  initialTimestamp?: string;
  initialMessageId?: number;
  initialDistId?: number;
  initialSyncEventId?: number;
  handlers: UnifiedPollHandlers;
}

/**
 * Manages the `unified_poll` long-poll loop:
 * - Immediately aborts the in-flight request when `activeCallId` changes.
 * - Advances `lastTimestamp`, `lastMessageId`, and `lastDistId` cursors safely to prevent spin loops.
 * - Uses foreground (2.5s + jitter) / background (6s + jitter) delays, wakes on visibilitychange,
 *   and applies exponential error backoff (5s -> 60s idle, 1s -> 8s in active calls).
 */
export class UnifiedPollController {
  private readonly apiClient: CryptionChatApi;
  private running = false;
  private userId = 0;
  private deviceId = '';
  private lastTimestamp = '1970-01-01 00:00:00';
  private lastMessageId = 0;
  private lastDistId = 0;
  private lastSyncEventId = 0;
  private activeCallId = 0;
  private activeAbort: AbortController | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private handlers: UnifiedPollHandlers = {};
  private errorBackoffMs = 5_000;
  private callErrorBackoffMs = 1_000;
  private loopId = 0;
  private visibilityAttached = false;
  private readonly handleVisibilityChange = () => {
    if (!this.running || this.activeCallId > 0) return;
    if (typeof document !== 'undefined' && !document.hidden && this.wakeTimer !== null) {
      this.restartNow();
    }
  };

  constructor(apiClient: CryptionChatApi = api) {
    this.apiClient = apiClient;
  }

  start(config: UnifiedPollConfig): void {
    this.stop();
    this.userId = config.userId;
    this.deviceId = config.deviceId;
    this.lastTimestamp =
      config.initialTimestamp ??
      formatUtcSqlTimestamp(new Date(this.apiClient.client.getServerNowMs()));
    this.lastMessageId = config.initialMessageId ?? 0;
    this.lastDistId =
      typeof config.initialDistId === 'number' && config.initialDistId >= 0
        ? Math.trunc(config.initialDistId)
        : 0;
    this.lastSyncEventId =
      typeof config.initialSyncEventId === 'number' && config.initialSyncEventId >= 0
        ? Math.trunc(config.initialSyncEventId)
        : 0;
    this.handlers = config.handlers;
    this.errorBackoffMs = 5_000;
    this.callErrorBackoffMs = 1_000;
    this.running = true;
    this.attachVisibilityListener();
    const currentLoopId = ++this.loopId;
    void this.loop(currentLoopId);
  }

  stop(): void {
    this.running = false;
    this.loopId += 1;
    this.cancelInFlight();
    this.detachVisibilityListener();
  }

  private attachVisibilityListener(): void {
    if (this.visibilityAttached || typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    this.visibilityAttached = true;
  }

  private detachVisibilityListener(): void {
    if (!this.visibilityAttached || typeof document === 'undefined') return;
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    this.visibilityAttached = false;
  }

  isRunning(): boolean {
    return this.running;
  }

  getActiveCallId(): number {
    return this.activeCallId;
  }

  getLastDistId(): number {
    return this.lastDistId;
  }

  advanceDistCursor(distId: number): void {
    if (Number.isFinite(distId) && distId > this.lastDistId) {
      this.lastDistId = Math.trunc(distId);
      this.handlers.onLatestDistId?.(this.lastDistId);
    }
  }

  /**
   * CRITICAL SPEC-API §2.5 rule: on any `0 -> callId` or `callId -> 0` transition,
   * immediately abort the in-flight `unified_poll` so SDP/ICE signals aren't stalled.
   */
  setActiveCallId(callId: number): void {
    const normalized = callId > 0 ? Math.trunc(callId) : 0;
    if (normalized === this.activeCallId) return;
    this.activeCallId = normalized;
    this.restartNow();
  }

  /** Abort current poll and immediately re-poll (e.g., on chat switch / reconnect). */
  restartNow(): void {
    if (!this.running) return;
    this.cancelInFlight();
    const currentLoopId = ++this.loopId;
    void this.loop(currentLoopId);
  }

  advanceCursor(messageId: number, timestamp?: string | null): void {
    if (messageId > this.lastMessageId) {
      this.lastMessageId = messageId;
    }
    if (timestamp) {
      const incoming = parseUtcTimestamp(timestamp);
      const current = parseUtcTimestamp(this.lastTimestamp);
      if (incoming && (!current || incoming.getTime() >= current.getTime())) {
        this.lastTimestamp = timestamp;
      }
    }
  }

  private cancelInFlight(): void {
    if (this.wakeTimer !== null) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
  }

  private getIdleDelayMs(): number {
    if (this.activeCallId > 0) return 0;
    const jitter = Math.floor((crypto.getRandomValues(new Uint32Array(1))[0] / 0x1_0000_0000) * 400);
    if (typeof document !== 'undefined' && document.hidden) return 6_000 + jitter;
    return 2_500 + jitter;
  }

  private sleep(ms: number, loopId: number): Promise<boolean> {
    if (ms <= 0) return Promise.resolve(this.running && this.loopId === loopId);
    return new Promise<boolean>((resolve) => {
      this.wakeTimer = setTimeout(() => {
        this.wakeTimer = null;
        resolve(this.running && this.loopId === loopId);
      }, ms);
    });
  }

  private async loop(loopId: number): Promise<void> {
    while (this.running && this.loopId === loopId) {
      const abort = new AbortController();
      this.activeAbort = abort;

      try {
        const res = await this.apiClient.unifiedPoll({
          user_id: this.userId,
          last_timestamp: this.lastTimestamp,
          last_message_id: this.lastMessageId,
          last_dist_id: this.lastDistId,
          last_sync_event_id: this.lastSyncEventId,
          multi_device: true,
          active_call_id: this.activeCallId,
          device_id: this.deviceId,
          signal: abort.signal,
        });

        if (!this.running || this.loopId !== loopId) break;
        this.activeAbort = null;

        if (res.status === 'banned' || res.status === 'unauthorized') {
          this.stop();
          break;
        }

        if (res.status === 'success') {
          this.errorBackoffMs = 5_000;
          this.callErrorBackoffMs = 1_000;
          this.handlers.onPollSuccess?.();

          const data = res.data;
          if (data) {
            if (data.my_device_num && data.my_device_num > 0) {
              this.handlers.onMyDeviceNum?.(data.my_device_num);
            }
            if (data.incoming_call) {
              this.handlers.onIncomingCall?.(data.incoming_call);
            }
            if (data.signals && data.signals.length > 0) {
              this.handlers.onSignals?.(data.signals);
            }
            if (data.call_ended) {
              this.handlers.onCallEnded?.();
            }
            if (data.sync_events && data.sync_events.length > 0) {
              let maxEv = this.lastSyncEventId;
              for (const ev of data.sync_events) {
                if (ev.id > maxEv) maxEv = ev.id;
              }
              if (maxEv > this.lastSyncEventId) {
                this.lastSyncEventId = maxEv;
                this.handlers.onLastSyncEventId?.(maxEv);
              }
              this.handlers.onSyncEvents?.(data.sync_events);
            } else if (data.last_sync_event_id !== undefined && data.last_sync_event_id > this.lastSyncEventId) {
              this.lastSyncEventId = data.last_sync_event_id;
              this.handlers.onLastSyncEventId?.(this.lastSyncEventId);
            }
            if (data.messages && data.messages.length > 0) {
              for (const msg of data.messages) {
                this.advanceCursor(msg.id, msg.timestamp);
              }
              this.handlers.onMessages?.(data.messages);
            }
            // Never advance `lastDistId` before `syncKeyDistributions` ACKs the items!
            if (
              data.has_key_distributions ||
              (data.latest_dist_id !== undefined && data.latest_dist_id > this.lastDistId)
            ) {
              this.handlers.onKeyDistributionsAvailable?.(data.latest_dist_id);
            }
          }
          const delay = this.getIdleDelayMs();
          const cont = await this.sleep(delay, loopId);
          if (!cont) break;
        } else {
          const delay = this.activeCallId > 0 ? this.callErrorBackoffMs : this.errorBackoffMs;
          this.callErrorBackoffMs = Math.min(8_000, this.callErrorBackoffMs * 2);
          this.errorBackoffMs = Math.min(60_000, this.errorBackoffMs * 2);
          const cont = await this.sleep(delay, loopId);
          if (!cont) break;
        }
      } catch (err) {
        if (!this.running || this.loopId !== loopId || abort.signal.aborted) {
          break;
        }
        this.activeAbort = null;
        this.handlers.onPollError?.(err);
        const delay = this.activeCallId > 0 ? this.callErrorBackoffMs : this.errorBackoffMs;
        this.callErrorBackoffMs = Math.min(8_000, this.callErrorBackoffMs * 2);
        this.errorBackoffMs = Math.min(60_000, this.errorBackoffMs * 2);
        const cont = await this.sleep(delay, loopId);
        if (!cont) break;
      }
    }
  }
}
