import React, { useMemo, useState } from 'react';
import {
  Camera,
  ChevronRight,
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
  appVersion = '79.1 (beta)',
}) => {
  const [filterMode, setFilterMode] = useState<'all' | 'chats' | 'groups'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [openMenuId, setOpenMenuId] = useState<number | null>(null);
  const avatarInputRef = React.useRef<HTMLInputElement | null>(null);
  const { t } = useI18n();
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
    if (chat.draftText) {
      preview = `✏️ ${it ? 'Bozza' : 'Draft'}: ${chat.draftText}`;
      isDraft = true;
    } else if (chat.pendingPreview) {
      preview = `${chat.pendingStatus === 1 ? '✓' : '⏳'} ${it ? 'Tu' : 'You'}: ${chat.pendingPreview}`;
    } else if (chat.decryptedPreview) {
      preview = getMessagePreview(chat.decryptedPreview);
    } else if (chat.last_message) {
      preview = getMessagePreview(chat.last_message);
    } else if (!chat.is_private_chat && chat.group_code) {
      preview = `${it ? 'Codice' : 'Code'}: ${chat.group_code}`;
    } else {
      preview = it ? 'Nessun messaggio' : 'No messages';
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
              {formatChatListTime(chat.last_message_timestamp, it ? 'Ieri' : 'Yesterday')}
            </span>
          </div>
          <div className="chat-card-bottom">
            <span className={`chat-card-preview truncate ${isDraft ? 'draft' : ''}`}>{preview}</span>
            <div className="flex items-center gap-1">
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
                aria-label="Chat options"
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
              {chat.isPinned ? (it ? 'Rimuovi fissata' : 'Unpin chat') : (it ? 'Fissa chat' : 'Pin chat')}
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
                <UserPlus size={15} /> {it ? 'Invita / QR' : 'Invite / QR'}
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
                <LogOut size={15} /> {it ? 'Abbandona gruppo' : 'Leave group'}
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
              {chat.is_private_chat ? (it ? 'Elimina chat' : 'Delete chat') : (it ? 'Elimina gruppo' : 'Delete group')}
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
            title={it ? 'Modalità Stealth / Camouflage' : 'Stealth Tab Camouflage'}
          >
            <EyeOff size={18} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-sm icon-btn-danger"
            onClick={onTriggerPanic}
            title={it ? 'Panic Wipe immediato' : 'Emergency Panic Wipe'}
          >
            <Flame size={18} />
          </button>
          {activeTab === 'chats' && (
            <>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                onClick={onOpenQrScanner}
                title={it ? 'Scansiona QR' : 'Scan QR'}
              >
                <QrCode size={18} />
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                onClick={onOpenSearchUsers}
                title={it ? 'Cerca utenti (Ctrl+K)' : 'Search users (Ctrl+K)'}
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
                ? (it ? 'Offline' : 'Offline')
                : networkQuality === 'POOR'
                  ? (it ? 'Connessione debole' : 'Weak signal')
                  : isPolling
                    ? 'E2EE · Live'
                    : (it ? 'Connesso' : 'Connected')}
            </span>
            <button
              type="button"
              className="status-pill"
              onClick={onOpenSearchUsers}
              style={{ marginLeft: 'auto', cursor: 'pointer' }}
            >
              <UserPlus size={12} /> {it ? 'Nuova chat' : 'New chat'}
            </button>
          </div>

          <div className="sidebar-search-wrap">
            <div className="input-with-icon input-with-icon-left">
              <Search size={15} className="input-leading" />
              <input
                type="text"
                className="input"
                style={{ paddingTop: 8, paddingBottom: 8, borderRadius: 999 }}
                placeholder={it ? 'Filtra chat o gruppi...' : 'Filter chats or groups...'}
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
              {it ? 'Tutte' : 'All'}
            </button>
            <button
              type="button"
              className={`chip ${filterMode === 'chats' ? 'active' : ''}`}
              onClick={() => setFilterMode('chats')}
            >
              <MessageSquare size={12} /> {it ? 'Chat' : 'Chats'}
            </button>
            <button
              type="button"
              className={`chip ${filterMode === 'groups' ? 'active' : ''}`}
              onClick={() => setFilterMode('groups')}
            >
              <Users size={12} /> {it ? 'Gruppi' : 'Groups'}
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
                  <Search size={14} /> {it ? 'Cerca un utente' : 'Find a user'}
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            className="sidebar-fab"
            onClick={onOpenAddGroup}
            title={it ? 'Crea o unisciti a un gruppo' : 'Create or join a group'}
            aria-label="New group"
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
            <span className="badge badge-verified">{it ? 'Account Attivo · E2EE v2' : 'Active Account · E2EE v2'}</span>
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
                <div className="grouped-row-title">{it ? 'Cambia Immagine' : 'Change Image'}</div>
                <div className="grouped-row-sub">JPG, PNG, GIF (&lt; 8 MB)</div>
              </div>
              <ChevronRight size={17} color="var(--color-on-surface-variant)" />
            </button>
            <button type="button" className="grouped-row" onClick={onOpenAiAvatar}>
              <div className="grouped-row-icon"><Sparkles size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title" style={{ color: 'var(--color-primary)' }}>
                  {it ? 'Genera Avatar con AI' : 'Generate Profile Photo with AI'}
                </div>
                <div className="grouped-row-sub">Pollinations AI</div>
              </div>
              <ChevronRight size={17} color="var(--color-on-surface-variant)" />
            </button>
            <button type="button" className="grouped-row" onClick={onRemoveOwnAvatar}>
              <div className="grouped-row-icon danger"><Trash2 size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title danger">{it ? 'Rimuovi Immagine' : 'Remove Image'}</div>
              </div>
            </button>
            <button type="button" className="grouped-row" onClick={onOpenChangeUsername}>
              <div className="grouped-row-icon"><User size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{it ? 'Cambia Username' : 'Change Username'}</div>
              </div>
              <ChevronRight size={17} color="var(--color-on-surface-variant)" />
            </button>
            <button type="button" className="grouped-row" onClick={onOpenProfileModal}>
              <div className="grouped-row-icon"><QrCode size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{it ? 'Mia Impronta & QR' : 'My Fingerprint & QR'}</div>
              </div>
              <ChevronRight size={17} color="var(--color-on-surface-variant)" />
            </button>
          </div>

          <button type="button" className="btn btn-danger w-full" onClick={onLogout}>
            <LogOut size={16} /> {it ? 'Esci (Log Out)' : 'Log Out'}
          </button>
        </div>
      )}

      {activeTab === 'settings' && (
        <div className="sidebar-body" style={{ paddingTop: 12 }}>
          <div className="grouped-card">
            <button type="button" className="grouped-row" onClick={() => onOpenSettingsSection('security')}>
              <div className="grouped-row-icon"><Shield size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{it ? 'Account, Privacy e Sicurezza' : 'Account, Privacy & Security'}</div>
                <div className="grouped-row-sub">{it ? 'App Lock, E2EE, Panic Code, Tor' : 'App Lock, E2EE, Panic Code, Tor'}</div>
              </div>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="grouped-row" onClick={() => onOpenSettingsSection('emergency')}>
              <div className="grouped-row-icon danger"><Flame size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{it ? 'Trigger di Emergenza' : 'Emergency Triggers'}</div>
                <div className="grouped-row-sub">{it ? 'Panic Code, Kill Switch, Dead Man' : 'Panic Code, Kill Switch, Dead Man'}</div>
              </div>
              <ChevronRight size={17} />
            </button>
          </div>

          <div className="grouped-card">
            <button type="button" className="grouped-row" onClick={onToggleTheme}>
              <div className="grouped-row-icon"><Palette size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{it ? 'Tema' : 'Theme'}</div>
                <div className="grouped-row-sub">{theme.toUpperCase()}</div>
              </div>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="grouped-row" onClick={() => onOpenSettingsSection('appearance')}>
              <div className="grouped-row-icon"><Sparkles size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{it ? 'Trasparenza, Sfondo & AI' : 'Glassmorphism, Background & AI'}</div>
              </div>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="grouped-row" onClick={onToggleLanguage}>
              <div className="grouped-row-icon"><Info size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{it ? 'Lingua' : 'Language'}</div>
                <div className="grouped-row-sub">{language === 'it' ? 'Italiano' : 'English'}</div>
              </div>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="grouped-row" onClick={() => onOpenSettingsSection('audio')}>
              <div className="grouped-row-icon"><Settings size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{it ? 'Notifiche, Trascrizione & Server' : 'Notifications, Audio & Server'}</div>
              </div>
              <ChevronRight size={17} />
            </button>
          </div>

          <div className="grouped-card">
            <button type="button" className="grouped-row" onClick={onClearCache}>
              <div className="grouped-row-icon"><Trash2 size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{it ? 'Gestisci Archiviazione (Cache)' : 'Manage Storage (Clear Cache)'}</div>
              </div>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="grouped-row" onClick={onOpenBugReport}>
              <div className="grouped-row-icon"><Info size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title">{it ? 'Segnala un problema / Idea' : 'Report a Problem / Suggest'}</div>
              </div>
              <ChevronRight size={17} />
            </button>
            <button type="button" className="grouped-row" onClick={onDeleteAccount}>
              <div className="grouped-row-icon danger"><Trash2 size={18} /></div>
              <div className="grouped-row-text">
                <div className="grouped-row-title danger">{it ? 'Elimina Account' : 'Delete Account Permanently'}</div>
              </div>
            </button>
          </div>

          <div className="section-card flex-col items-center gap-2" style={{ textAlign: 'center', borderRadius: 24 }}>
            <img src="./icon-192.png" alt="CryptionChat" style={{ width: 52, height: 52, borderRadius: 16 }} />
            <div style={{ fontSize: 16, fontWeight: 700 }}>CryptionChat Web</div>
            <div style={{ fontSize: 12, color: 'var(--color-on-surface-variant)' }}>Version {appVersion} · E2EE v2</div>
            <button type="button" className="btn btn-tonal btn-sm" onClick={onOpenChangelog}>
              {it ? 'Novità & Changelog' : "What's New & Changelog"}
            </button>
          </div>
        </div>
      )}

      <nav className="bottom-nav" aria-label="Primary">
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
