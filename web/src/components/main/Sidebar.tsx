import React, { useMemo, useState } from 'react';
import {
  Activity,
  Camera,
  ChevronRight,
  Download,
  EyeOff,
  Flame,
  Info,
  LogOut,
  MessageSquare,
  MoreVertical,
  Palette,
  Pin,
  Plus,
  QrCode,
  Search,
  Settings,
  Shield,
  Sparkles,
  Trash2,
  User,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import type { ChatSummary, LanguageCode, MainNavTab, NetworkQuality, ThemeMode } from '../../types';
import { Avatar } from '../common/Avatar';
import { formatChatListTime, getChatDisplayName, getMessagePreview } from '../common/format';
import { useI18n } from '../common/i18n';

interface SidebarProps {
  activeTab: MainNavTab;
  onChangeTab: (tab: MainNavTab) => void;
  chats: ChatSummary[];
  activeChatId: number | null;
  currentUsername: string;
  currentAvatarUrl: string | null;
  avatarUploadProgress?: number | null;
  language: LanguageCode;
  theme: ThemeMode;
  networkQuality: NetworkQuality;
  isPolling?: boolean;
  deviceNum?: number;
  isPrimaryDevice?: boolean;
  activeDevicesCount?: number;
  failedOutboxChatIds?: Set<number>;
  canInstallPwa?: boolean;
  onInstallPwa?: () => void;
  onOpenDiagnostics?: () => void;
  onSelectChat: (chatId: number) => void;
  onOpenSearchUsers: () => void;
  onOpenAddGroup: () => void;
  onOpenQrScanner: () => void;
  onToggleCamouflage: () => void;
  onTriggerPanic: () => void;
  onPinChat: (chatId: number) => void;
  onInviteGroup: (chat: ChatSummary) => void;
  onLeaveGroup: (chat: ChatSummary) => void;
  onDeleteChat: (chat: ChatSummary) => void;
  onOpenProfileModal: () => void;
  onUploadOwnAvatar: (file: File) => void;
  onOpenAiAvatar: () => void;
  onRemoveOwnAvatar: () => void;
  onOpenChangeUsername: () => void;
  onLogout: () => void;
  onOpenSettingsSection: (section: string) => void;
  onToggleTheme: () => void;
  onToggleLanguage: () => void;
  onOpenChangelog: () => void;
  onOpenBugReport: () => void;
  onClearCache: () => void;
  onDeleteAccount: () => void;
  appVersion?: string;
}

export const Sidebar: React.FC<SidebarProps> = ({
  activeTab,
  onChangeTab,
  chats,
  activeChatId,
  currentUsername,
  currentAvatarUrl,
  avatarUploadProgress = null,
  language,
  theme,
  networkQuality,
  isPolling = true,
  deviceNum,
  isPrimaryDevice,
  activeDevicesCount,
  failedOutboxChatIds,
  canInstallPwa = false,
  onInstallPwa,
  onOpenDiagnostics,
  onSelectChat,
  onOpenSearchUsers,
  onOpenAddGroup,
  onOpenQrScanner,
  onToggleCamouflage,
  onTriggerPanic,
  onPinChat,
  onInviteGroup,
  onLeaveGroup,
  onDeleteChat,
  onOpenProfileModal,
  onUploadOwnAvatar,
  onOpenAiAvatar,
  onRemoveOwnAvatar,
  onOpenChangeUsername,
  onLogout,
  onOpenSettingsSection,
  onToggleTheme,
  onToggleLanguage,
  onOpenChangelog,
  onOpenBugReport,
  onClearCache,
  onDeleteAccount,
  appVersion = '79.5 (beta)',
}) => {
  const [filterMode, setFilterMode] = useState<'all' | 'chats' | 'groups'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [openMenuId, setOpenMenuId] = useState<number | null>(null);
  const avatarInputRef = React.useRef<HTMLInputElement | null>(null);
  const { t, l } = useI18n();
  const it = language === 'it';

  const totalUnread = useMemo(
    () => chats.reduce((acc, c) => acc + (c.unread_count || 0), 0),
    [chats],
  );

  const filteredChats = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return chats
      .filter((c) => {
        if (filterMode === 'chats' && !c.is_private_chat) return false;
        if (filterMode === 'groups' && c.is_private_chat) return false;
        if (!q) return true;
        const name = getChatDisplayName(c, currentUsername).toLowerCase();
        return name.includes(q) || (c.group_code?.toLowerCase().includes(q) ?? false);
      })
      .sort((a, b) => {
        if (!!a.isPinned !== !!b.isPinned) return a.isPinned ? -1 : 1;
        const ta = a.last_message_timestamp || '';
        const tb = b.last_message_timestamp || '';
        return tb.localeCompare(ta);
      });
  }, [chats, filterMode, searchQuery, currentUsername]);

  const pinned = filteredChats.filter((c) => c.isPinned);
  const recent = filteredChats.filter((c) => !c.isPinned);

  const renderChatCard = (chat: ChatSummary) => {
    const displayName = getChatDisplayName(chat, currentUsername);
    const avatarUrl = chat.is_private_chat ? chat.profile_picture_url : chat.group_picture_url;
    const isActive = chat.id === activeChatId;

    let preview: string;
    let isDraft = false;
    let pendingState: 'queued' | 'sent' | 'failed' | null = null;
    if (chat.draftText) {
      preview = `✏️ ${l('Draft', 'Bozza')}: ${chat.draftText}`;
      isDraft = true;
    } else if (chat.pendingPreview) {
      if (chat.pendingStatus === 1) {
        preview = `✓ ${l('You', 'Tu')}: ${chat.pendingPreview}`;
        pendingState = 'sent';
      } else if (failedOutboxChatIds?.has(chat.id)) {
        preview = `⚠ ${l('Failed', 'Fallito')}: ${chat.pendingPreview}`;
        pendingState = 'failed';
      } else {
        preview = `⏳ ${l('You', 'Tu')}: ${chat.pendingPreview}`;
        pendingState = 'queued';
      }
    } else if (chat.decryptedPreview) {
      preview = getMessagePreview(chat.decryptedPreview);
    } else if (chat.last_message) {
      preview = getMessagePreview(chat.last_message);
    } else if (!chat.is_private_chat && chat.group_code) {
      preview = `${l('Code', 'Codice')}: ${chat.group_code}`;
    } else {
      preview = l('No messages', 'Nessun messaggio');
    }

    return (
      <div
        key={chat.id}
        className={`chat-card ${isActive ? 'active' : ''}`}
        role="button"
        tabIndex={0}
        onClick={() => {
          setOpenMenuId(null);
          onSelectChat(chat.id);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setOpenMenuId(openMenuId === chat.id ? null : chat.id);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectChat(chat.id);
          }
        }}
      >
        <Avatar
          name={displayName}
          url={avatarUrl}
          size={48}
          isGroup={!chat.is_private_chat}
          isOnline={chat.is_private_chat && chat.is_online}
        />
        <div className="chat-card-content">
          <div className="chat-card-top">
            <span className="chat-card-name truncate">{displayName}</span>
            <span className="chat-card-time">
              {chat.isPinned && <Pin size={12} />}
              {formatChatListTime(chat.last_message_timestamp, l('Yesterday', 'Ieri'))}
            </span>
          </div>
          <div className="chat-card-bottom">
            <span className={`chat-card-preview truncate ${isDraft ? 'draft' : ''}`}>{preview}</span>
            <div className="flex items-center gap-1">
              {pendingState === 'failed' && (
                <span className="chat-card-pending-badge failed">{l('Retry', 'Riprova')}</span>
              )}
              {pendingState === 'queued' && (
                <span className="chat-card-pending-badge">{l('Queued', 'In coda')}</span>
              )}
              {chat.unread_count > 0 && (
                <span className="badge-unread">{chat.unread_count > 99 ? '99+' : chat.unread_count}</span>
              )}
              <button
                type="button"
                className="icon-btn icon-btn-sm chat-card-menu-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  setOpenMenuId(openMenuId === chat.id ? null : chat.id);
                }}
                aria-label={l('Chat options', 'Opzioni chat')}
              >
                <MoreVertical size={16} />
              </button>
            </div>
          </div>
        </div>

        {openMenuId === chat.id && (
          <div
            className="popover-menu"
            style={{ top: '100%', bottom: 'auto', right: 8, marginTop: 2 }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="popover-item"
              onClick={() => {
                onPinChat(chat.id);
                setOpenMenuId(null);
              }}
            >
              <Pin size={15} />
              {chat.isPinned ? l('Unpin chat', 'Rimuovi fissata') : l('Pin chat', 'Fissa chat')}
            </button>
            {!chat.is_private_chat && (
              <button
                type="button"
                className="popover-item"
                onClick={() => {
                  onInviteGroup(chat);
                  setOpenMenuId(null);
                }}
              >
                <UserPlus size={15} /> {l('Invite / QR', 'Invita / QR')}
              </button>
            )}
            {!chat.is_private_chat && (
              <button
                type="button"
                className="popover-item"
                onClick={() => {
                  onLeaveGroup(chat);
                  setOpenMenuId(null);
                }}
              >
                <LogOut size={15} /> {l('Leave group', 'Abbandona gruppo')}
              </button>
            )}
            <button
              type="button"
              className="popover-item danger"
              onClick={() => {
                onDeleteChat(chat);
                setOpenMenuId(null);
              }}
            >
              <Trash2 size={15} />
              {chat.is_private_chat ? l('Delete chat', 'Elimina chat') : l('Delete group', 'Elimina gruppo')}
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <aside className="sidebar" onClick={() => openMenuId !== null && setOpenMenuId(null)}>
      <header className="sidebar-header">
        <h1 className="sidebar-title truncate">
          {activeTab === 'chats'
            ? t('app_name')
            : activeTab === 'me'
              ? t('title_my_profile')
              : t('nav_settings')}
        </h1>
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            onClick={onToggleCamouflage}
            title={l('Stealth Tab Camouflage', 'Modalità Stealth / Camouflage')}
          >
            <EyeOff size={18} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-sm icon-btn-danger"
            onClick={onTriggerPanic}
            title={l('Emergency Panic Wipe', 'Panic Wipe immediato')}
          >
            <Flame size={18} />
          </button>
          {activeTab === 'chats' && (
            <>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                onClick={onOpenQrScanner}
                title={l('Scan QR', 'Scansiona QR')}
              >
                <QrCode size={18} />
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                onClick={onOpenSearchUsers}
                title={l('Search users (Ctrl+K)', 'Cerca utenti (Ctrl+K)')}
              >
                <Search size={18} />
              </button>
            </>
          )}
        </div>
      </header>

      {activeTab === 'chats' && (
        <>
          <div className="sidebar-status-row">
            <span className="status-pill">
              <span
                className={`status-dot ${
                  networkQuality === 'DISCONNECTED' ? 'offline' : networkQuality === 'POOR' ? 'poor' : ''
                }`}
              />
              {networkQuality === 'DISCONNECTED'
                ? l('Offline', 'Offline')
                : networkQuality === 'POOR'
                  ? l('Weak signal', 'Connessione debole')
                  : isPolling
                    ? `E2EE · ${l('Live', 'Live')}`
                    : l('Connected', 'Connesso')}
              {deviceNum !== undefined && deviceNum > 1 ? ` · #${deviceNum}` : ''}
            </span>
            <button
              type="button"
              className="status-pill"
              onClick={onOpenSearchUsers}
              style={{ marginLeft: 'auto', cursor: 'pointer' }}
            >
              <UserPlus size={12} /> {l('New chat', 'Nuova chat')}
            </button>
          </div>

          <div className="sidebar-search-wrap">
            <div className="input-with-icon input-with-icon-left">
              <Search size={15} className="input-leading" />
              <input
                type="text"
                className="input"
                style={{ paddingTop: 8, paddingBottom: 8, borderRadius: 999 }}
                placeholder={l('Filter chats or groups...', 'Filtra chat o gruppi...')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="icon-btn icon-btn-sm input-trailing"
                  onClick={() => setSearchQuery('')}
                >
                  <X size={14} />
                </button>
              )}
            </div>
          </div>

          <div className="sidebar-tabs-filter">
            <button
              type="button"
              className={`chip ${filterMode === 'all' ? 'active' : ''}`}
              onClick={() => setFilterMode('all')}
            >
              {l('All', 'Tutte')}
            </button>
            <button
              type="button"
              className={`chip ${filterMode === 'chats' ? 'active' : ''}`}
              onClick={() => setFilterMode('chats')}
            >
              <MessageSquare size={12} /> {l('Chats', 'Chat')}
            </button>
            <button
              type="button"
              className={`chip ${filterMode === 'groups' ? 'active' : ''}`}
              onClick={() => setFilterMode('groups')}
            >
              <Users size={12} /> {l('Groups', 'Gruppi')}
            </button>
          </div>

          <div className="sidebar-body">
            {pinned.length > 0 && (
              <>
                <div className="section-header">{t('section_pinned')}</div>
                {pinned.map(renderChatCard)}
              </>
            )}
            {recent.length > 0 && (
              <>
                {pinned.length > 0 && <div className="section-header">{t('section_recent')}</div>}
                {recent.map(renderChatCard)}
              </>
            )}
            {filteredChats.length === 0 && (
              <div className="flex-col items-center gap-3" style={{ padding: '48px 16px', textAlign: 'center', opacity: 0.72 }}>
                <MessageSquare size={46} />
                <div style={{ fontWeight: 600 }}>{t('main_no_active_chats')}</div>
                <button type="button" className="btn btn-tonal btn-sm" onClick={onOpenSearchUsers}>
                  <Search size={14} /> {l('Find a user', 'Cerca un utente')}
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            className="sidebar-fab"
            onClick={onOpenAddGroup}
            title={l('Create or join a group', 'Crea o unisciti a un gruppo')}
            aria-label={l('New group', 'Nuovo gruppo')}
          >
            <Plus size={26} />
          </button>
        </>
      )}

      {activeTab === 'me' && (
        <div className="sidebar-body" style={{ paddingTop: 18 }}>
          <div className="flex-col items-center gap-2" style={{ marginBottom: 18, textAlign: 'center' }}>
            <Avatar
              name={currentUsername}
              url={currentAvatarUrl}
              size={108}
              uploadProgress={avatarUploadProgress}
              onClick={onOpenProfileModal}
            />
            <div style={{ fontSize: 20, fontWeight: 700, marginTop: 4 }}>{currentUsername}</div>
            <span className="badge badge-verified">
              {l('Active Account · E2EE v2', 'Account Attivo · E2EE v2')}
              {deviceNum !== undefined ? ` · #${deviceNum}${isPrimaryDevice ? ' Primary' : ''}` : ''}
            </span>
          </div>

          <input
            ref={avatarInputRef}
            type="file"
            accept="image/jpeg,image/png,image/gif"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onUploadOwnAvatar(f);
              e.target.value = '';
            }}
          />

          <div className="grouped-card">
            <button type="button" className="grouped-row" onClick={() => avatarInputRef.current?.click()}>
              <div className="grouped-row-icon"><Camera size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{l('Change Image', 'Cambia Immagine')}</div>
                <div className="grouped-row-sub">JPG, PNG, GIF (&lt; 8 MB)</div>
              </div>
              <ChevronRight size={17} color="var(--color-on-surface-variant)" />
            </button>
            <button type="button" className="grouped-row" onClick={onOpenAiAvatar}>
              <div className="grouped-row-icon"><Sparkles size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title" style={{ color: 'var(--color-primary)' }}>
                  {l('Generate Profile Photo with AI', 'Genera Avatar con AI')}
                </div>
                <div className="grouped-row-sub">Pollinations AI</div>
              </div>
              <ChevronRight size={17} color="var(--color-on-surface-variant)" />
            </button>
            <button type="button" className="grouped-row" onClick={onRemoveOwnAvatar}>
              <div className="grouped-row-icon danger"><Trash2 size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title danger">{l('Remove Image', 'Rimuovi Immagine')}</div>
              </div>
            </button>
            <button type="button" className="grouped-row" onClick={onOpenChangeUsername}>
              <div className="grouped-row-icon"><User size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{l('Change Username', 'Cambia Username')}</div>
              </div>
              <ChevronRight size={17} color="var(--color-on-surface-variant)" />
            </button>
            <button type="button" className="grouped-row" onClick={onOpenProfileModal}>
              <div className="grouped-row-icon"><QrCode size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{l('My Fingerprint & QR', 'Mia Impronta & QR')}</div>
              </div>
              <ChevronRight size={17} color="var(--color-on-surface-variant)" />
            </button>
          </div>

          <button type="button" className="btn btn-danger w-full" onClick={onLogout}>
            <LogOut size={16} /> {l('Log Out', 'Esci (Log Out)')}
          </button>
        </div>
      )}

      {activeTab === 'settings' && (
        <div className="sidebar-body" style={{ paddingTop: 12 }}>
          <div className="grouped-card">
            <button type="button" className="grouped-row" onClick={() => onOpenSettingsSection('devices')}>
              <div className="grouped-row-icon"><QrCode size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{l('Linked Devices', 'Dispositivi collegati')}</div>
                <div className="grouped-row-sub">
                  {activeDevicesCount !== undefined
                    ? l(`${activeDevicesCount} active devices`, `${activeDevicesCount} dispositivi attivi`)
                    : l('Android + Web multi-device', 'Multi-dispositivo Android + Web')}
                </div>
              </div>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="grouped-row" onClick={() => onOpenSettingsSection('security')}>
              <div className="grouped-row-icon"><Shield size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{l('Account, Privacy & Security', 'Account, Privacy e Sicurezza')}</div>
                <div className="grouped-row-sub">{l('App Lock, E2EE, Zero Knowledge, Tor', 'App Lock, E2EE, Zero Knowledge, Tor')}</div>
              </div>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="grouped-row" onClick={() => onOpenSettingsSection('emergency')}>
              <div className="grouped-row-icon danger"><Flame size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{l('Emergency Triggers', 'Trigger di Emergenza')}</div>
                <div className="grouped-row-sub">{l('Panic Code, Kill Switch, Dead Man', 'Panic Code, Kill Switch, Dead Man')}</div>
              </div>
              <ChevronRight size={17} />
            </button>
          </div>

          <div className="grouped-card">
            <button type="button" className="grouped-row" onClick={onToggleTheme}>
              <div className="grouped-row-icon"><Palette size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{l('Theme', 'Tema')}</div>
                <div className="grouped-row-sub">{theme.toUpperCase()}</div>
              </div>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="grouped-row" onClick={() => onOpenSettingsSection('appearance')}>
              <div className="grouped-row-icon"><Sparkles size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{l('Glassmorphism, Background & AI', 'Trasparenza, Sfondo & AI')}</div>
              </div>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="grouped-row" onClick={onToggleLanguage}>
              <div className="grouped-row-icon"><Info size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{l('Language', 'Lingua')}</div>
                <div className="grouped-row-sub">{it ? 'Italiano' : 'English'}</div>
              </div>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="grouped-row" onClick={() => onOpenSettingsSection('audio')}>
              <div className="grouped-row-icon"><Settings size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{l('Notifications, Audio & AI', 'Notifiche, Trascrizione e AI')}</div>
              </div>
              <ChevronRight size={17} />
            </button>
          </div>

          <div className="grouped-card">
            {canInstallPwa && onInstallPwa && (
              <button type="button" className="grouped-row" onClick={onInstallPwa}>
                <div className="grouped-row-icon"><Download size={18} /></div>
                <div className="grouped-row-text">
                  <div className="grouped-row-title">{l('Install Web App (PWA)', 'Installa App Web (PWA)')}</div>
                </div>
                <ChevronRight size={17} />
              </button>
            )}
            {onOpenDiagnostics && (
              <button type="button" className="grouped-row" onClick={onOpenDiagnostics}>
                <div className="grouped-row-icon"><Activity size={18} /></div>
                <div className="grouped-row-text">
                  <div className="grouped-row-title">{l('Web Diagnostics', 'Diagnostica Web')}</div>
                </div>
                <ChevronRight size={17} />
              </button>
            )}
            <button type="button" className="grouped-row" onClick={onClearCache}>
              <div className="grouped-row-icon"><Trash2 size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{l('Manage Storage (Clear Cache)', 'Gestisci Archiviazione (Cache)')}</div>
              </div>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="grouped-row" onClick={onOpenBugReport}>
              <div className="grouped-row-icon"><Info size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{l('Report a Problem / Suggest', 'Segnala un problema / Idea')}</div>
              </div>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="grouped-row" onClick={onDeleteAccount}>
              <div className="grouped-row-icon danger"><Trash2 size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title danger">{l('Delete Account Permanently', 'Elimina Account')}</div>
              </div>
            </button>
          </div>

          <div className="section-card flex-col items-center gap-2" style={{ textAlign: 'center', borderRadius: 24 }}>
            <img src="./icon-192.png" alt="CryptionChat" style={{ width: 52, height: 52, borderRadius: 16 }} />
            <div style={{ fontSize: 16, fontWeight: 700 }}>CryptionChat Web</div>
            <div style={{ fontSize: 12, color: 'var(--color-on-surface-variant)' }}>
              {l('Version', 'Versione')} {appVersion} · E2EE v2
            </div>
            <button type="button" className="btn btn-tonal btn-sm" onClick={onOpenChangelog}>
              {l("What's New & Changelog", 'Novità & Changelog')}
            </button>
          </div>
        </div>
      )}

      <nav className="bottom-nav" aria-label={l('Primary', 'Navigazione principale')}>
        <button
          type="button"
          className={`bottom-nav-item ${activeTab === 'chats' ? 'active' : ''}`}
          onClick={() => onChangeTab('chats')}
        >
          <span className="bottom-nav-pill">
            <MessageSquare size={20} />
            {totalUnread > 0 && (
              <span className="badge-unread bottom-nav-badge">{totalUnread > 99 ? '99+' : totalUnread}</span>
            )}
          </span>
          <span>{t('nav_chats')}</span>
        </button>

        <button
          type="button"
          className={`bottom-nav-item ${activeTab === 'me' ? 'active' : ''}`}
          onClick={() => onChangeTab('me')}
        >
          <span className="bottom-nav-pill">
            <User size={20} />
          </span>
          <span>{t('nav_me')}</span>
        </button>

        <button
          type="button"
          className={`bottom-nav-item ${activeTab === 'settings' ? 'active' : ''}`}
          onClick={() => onChangeTab('settings')}
        >
          <span className="bottom-nav-pill">
            <Settings size={20} />
          </span>
          <span>{t('nav_settings')}</span>
        </button>
      </nav>
    </aside>
  );
};
