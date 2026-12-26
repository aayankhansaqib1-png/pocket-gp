import {
  KART_COLOR_PRESETS,
  QUALI_RESULTS_DELAY_SEC,
  type ChatMessage,
  type ConnectionSyncState,
  type GamePhase,
  type HudSnapshot,
  type MinimapRacer,
  type PlayerMeta,
  type ProximityAlert,
  type QualiStanding,
  type RaceResult,
  type RoomToastEvent,
  type SessionFormat,
  type TimingTowerEntry,
  type TuningConfig,
} from '../types';
import type {
  OnlineLeaderboardResult,
  OnlineRaceResultRow,
  OnlineWinnersData,
} from '../net/leaderboard';
import { computeDerivedStats, TUNING_PRESETS } from '../game/tuning';
import { isIOSDevice, isTouchDevice } from '../game/input';
import type { MinimapTrackData } from '../game/assets';

export type GlobalLeaderboardTab = 'top_times' | 'winners' | 'fastest_laps';

export interface LeaderboardSubmitState {
  status: 'saving' | 'saved' | 'personal_best' | 'solo' | 'offline';
  globalRank?: number | null;
  error?: string;
}

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export interface AppUIActions {
  onNameChange: (name: string) => void;
  onColorChange: (hex: string) => void;
  onSessionFormatChange: (format: SessionFormat) => void;
  onCreateRoom: () => void;
  onJoinRoom: (code: string) => void;
  onStartSolo: () => void;
  onLeaveRoom: () => void;
  onHostStartGarage: () => void;
  onTuningChange: (tuning: TuningConfig) => void;
  onToggleReady: () => void;
  onHostSkipGarage: () => void;
  onHostFinishQuali: () => void;
  onHostToGrid: () => void;
  onRespawn: () => void;
  onCycleCamera: () => void;
  onToggleMirror: () => boolean;
  onToggleMute: () => boolean;
  onSendChat: (text: string) => void;
  onTouchInput: (control: 'left' | 'right' | 'gas' | 'brake', pressed: boolean) => void;
  onLoadTopTimes: () => Promise<OnlineLeaderboardResult<OnlineRaceResultRow[]>>;
  onLoadWinners: () => Promise<OnlineLeaderboardResult<OnlineWinnersData>>;
  onLoadFastestLaps: () => Promise<OnlineLeaderboardResult<OnlineRaceResultRow[]>>;
  onRematchGarage: () => void;
  onReturnLobby: () => void;
}

export function formatTimeMs(ms: number): string {
  if (!ms || ms <= 0 || !Number.isFinite(ms)) return '--:--.--';
  const totalCs = Math.floor(ms / 10);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const sec = totalSec % 60;
  const min = Math.floor(totalSec / 60);
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

export function formatShortRaceTimeMs(ms: number): string {
  if (!ms || ms <= 0 || !Number.isFinite(ms)) return '-:--.--';
  const totalCs = Math.floor(ms / 10);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const sec = totalSec % 60;
  const min = Math.floor(totalSec / 60);
  return `${min}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function formatRankBadge(rank: number): string {
  if (rank === 1) return '🥇 1';
  if (rank === 2) return '🥈 2';
  if (rank === 3) return '🥉 3';
  return String(rank);
}

function formatShortDate(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export class AppUI {
  private readonly root: HTMLElement;
  private readonly actions: AppUIActions;
  private readonly touchMode: boolean;

  private phase: GamePhase = 'lobby';
  private inRoom = false;
  private isSolo = true;
  private canMultiplayer = false;
  private roomCode = 'SOLO';
  private localId = '';
  private playerName = 'Driver';
  private kartColor: string = KART_COLOR_PRESETS[0].hex;
  private players: PlayerMeta[] = [];
  private tuning: TuningConfig = { rideHeight: 50, rearWing: 50, finalDrive: 50, tirePressure: 50 };
  private sessionFormat: SessionFormat = 'quali_race';
  private garageSecondsLeft = 90;
  private qualiStandings: QualiStanding[] = [];
  private qualiResultsSecondsLeft = QUALI_RESULTS_DELAY_SEC;
  private muted = false;
  private mirrorEnabled = true;
  private towerCollapsed = false;
  private lastTowerKey = '';
  private syncState: ConnectionSyncState = 'offline';
  private connectionStatus = 'Ready';
  private readyCount = 0;
  private activePlayerCount = 1;
  private joinCodeInput = '';
  private copyFeedback = false;

  // Minimap cached offscreen track path + coordinate mapping
  private minimapTrack: MinimapTrackData | null = null;
  private minimapBaseCanvas: HTMLCanvasElement | null = null;
  private minimapBaseSize = 0;
  private minimapMap = { scale: 1, offsetX: 0, offsetY: 0, minX: 0, minZ: 0 };

  // Podium & Global Online Leaderboard state
  private roomResults: RaceResult[] = [];
  private leaderboardSubmitState: LeaderboardSubmitState | null = null;
  private glbOpen = false;
  private glbTab: GlobalLeaderboardTab = 'top_times';
  private glbLoading = false;
  private glbOnline = true;
  private glbError: string | null = null;
  private glbTopTimes: OnlineRaceResultRow[] = [];
  private glbWinners: OnlineWinnersData = { champions: [], recentWinners: [] };
  private glbFastestLaps: OnlineRaceResultRow[] = [];
  private glbRequestSeq = 0;

  // Live HUD DOM references (updated at 20 Hz without rebuilding DOM)
  private hudEls: {
    pos?: HTMLElement | null;
    lap?: HTMLElement | null;
    sectors?: HTMLElement | null;
    qualiTimer?: HTMLElement | null;
    timer?: HTMLElement | null;
    bestLap?: HTMLElement | null;
    speed?: HTMLElement | null;
    gearBadge?: HTMLElement | null;
    gearNum?: HTMLElement | null;
    rpmFill?: HTMLElement | null;
    rpmText?: HTMLElement | null;
    driftBadge?: HTMLElement | null;
    countdownBox?: HTMLElement | null;
    flashBox?: HTMLElement | null;
    camToast?: HTMLElement | null;
    mirrorBezel?: HTMLElement | null;
    minimapCanvas?: HTMLCanvasElement | null;
    timingBody?: HTMLElement | null;
    proxLeft?: HTMLElement | null;
    proxCenter?: HTMLElement | null;
    proxRight?: HTMLElement | null;
  } = {};

  private loadingOverlay: HTMLElement;
  private stageContainer: HTMLElement;
  private iosInstallModal: HTMLElement;
  private leaderboardModal: HTMLElement;
  private roomToastStack: HTMLElement;
  private chatPreviewStack: HTMLElement;
  private chatDrawer: HTMLElement;
  private chatMessages: ChatMessage[] = [];
  private chatOpen = false;
  private unreadChatCount = 0;
  private hasRenderedStage = false;
  private deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
  private installedApp = false;
  private readonly isIosDevice: boolean;

  constructor(root: HTMLElement, actions: AppUIActions, canMultiplayer: boolean, initialJoinCode: string) {
    this.root = root;
    this.actions = actions;
    this.canMultiplayer = canMultiplayer;
    this.joinCodeInput = initialJoinCode;
    this.touchMode = isTouchDevice();
    this.isIosDevice = isIOSDevice();
    this.installedApp = this.isRunningStandalone();

    // Persistent Portrait-to-Landscape Mobile Guard (CSS media query + live viewport ratio sync)
    const rotateOverlay = document.createElement('div');
    rotateOverlay.className = 'rotate-overlay';
    rotateOverlay.innerHTML = `
      <svg class="rotate-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <rect x="6" y="2" width="12" height="20" rx="2.5"></rect>
        <line x1="12" y1="18" x2="12.01" y2="18"></line>
      </svg>
      <h2 style="font-size:20px;font-weight:900;max-width:280px;line-height:1.25;">Rotate your phone to landscape to race</h2>
      <p style="font-size:13.5px;color:#475569;max-width:290px;">
        Pocket GP uses wide landscape thumb controls for steering, gas, and drifting.
      </p>
    `;
    this.root.appendChild(rotateOverlay);

    const syncOrientationGuard = () => {
      const isCoarse = window.matchMedia('(pointer: coarse)').matches || this.touchMode;
      const isPortrait = window.innerHeight > window.innerWidth;
      rotateOverlay.classList.toggle('visible', isCoarse && isPortrait);
    };
    syncOrientationGuard();
    window.addEventListener('resize', syncOrientationGuard);
    window.addEventListener('orientationchange', syncOrientationGuard);

    // Stage container for active phase UI
    this.stageContainer = document.createElement('div');
    this.stageContainer.className = 'ui-stage';
    this.root.appendChild(this.stageContainer);

    // Persistent Among Us-style Join / Leave frosted toast stack (pointer-events: none)
    this.roomToastStack = document.createElement('div');
    this.roomToastStack.className = 'room-toast-stack';
    this.root.appendChild(this.roomToastStack);

    // Persistent floating race chat previews (shown for 4s when chat drawer is closed during race)
    this.chatPreviewStack = document.createElement('div');
    this.chatPreviewStack.className = 'chat-preview-stack';
    this.root.appendChild(this.chatPreviewStack);

    // Persistent collapsible Group Chat Drawer (works across Lobby, Garage & Race without interrupting renders!)
    this.chatDrawer = document.createElement('div');
    this.chatDrawer.className = 'glass-strong chat-drawer';
    this.chatDrawer.style.display = 'none';
    this.chatDrawer.innerHTML = `
      <div class="chat-drawer-head">
        <span style="font-size:13px;font-weight:900;font-style:italic;text-transform:uppercase;letter-spacing:-0.01em;">Room Chat</span>
        <button id="btn-chat-close" class="icon-btn" style="width:28px;height:28px;font-size:13px;" aria-label="Close Chat">✕</button>
      </div>
      <div id="chat-messages-list" class="chat-messages-list">
        <div class="chat-empty">No messages yet. Say hi to the grid!</div>
      </div>
      <form id="chat-form" class="chat-form">
        <input id="chat-input" class="text-input chat-input" type="text" maxlength="140" placeholder="Message room..." autocomplete="off" />
        <button type="submit" class="btn btn-primary chat-send-btn">Send</button>
      </form>
    `;
    this.chatDrawer.querySelector('#btn-chat-close')?.addEventListener('click', () => {
      this.setChatOpen(false);
    });
    const chatForm = this.chatDrawer.querySelector<HTMLFormElement>('#chat-form');
    const chatInput = this.chatDrawer.querySelector<HTMLInputElement>('#chat-input');
    chatForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!chatInput) return;
      const text = chatInput.value.trim();
      if (!text) return;
      chatInput.value = '';
      this.actions.onSendChat(text);
    });
    chatInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        chatInput.blur();
        this.setChatOpen(false);
      }
    });
    this.root.appendChild(this.chatDrawer);

    // Keep fullscreen button icon synced across screens with a single listener
    const syncFullscreenBtn = () => {
      const btn = this.stageContainer.querySelector('#btn-fullscreen');
      if (btn) btn.innerHTML = this.fullscreenIconSvg(this.isFullscreenActive());
    };
    document.addEventListener('fullscreenchange', syncFullscreenBtn);
    document.addEventListener('webkitfullscreenchange', syncFullscreenBtn);

    // Capture Android/Chrome beforeinstallprompt & appinstalled for native Install App button
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.deferredInstallPrompt = e as BeforeInstallPromptEvent;
      this.syncInstallButtonVisibility();
    });
    window.addEventListener('appinstalled', () => {
      this.deferredInstallPrompt = null;
      this.installedApp = true;
      this.syncInstallButtonVisibility();
    });

    // Compact dismissible 2-step iOS Safari Add to Home Screen guide modal
    this.iosInstallModal = document.createElement('div');
    this.iosInstallModal.className = 'ios-install-backdrop';
    this.iosInstallModal.style.display = 'none';
    this.iosInstallModal.innerHTML = `
      <div class="glass-strong ios-install-card">
        <div class="livery-stripe"></div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:2px;">
          <div style="display:flex;align-items:center;gap:9px;">
            <img src="/logo.png" alt="Pocket GP" class="lobby-logo" style="width:30px;height:30px;" />
            <h3 style="font-size:16px;font-weight:900;font-style:italic;text-transform:uppercase;">Install Pocket GP</h3>
          </div>
          <button id="btn-ios-close-x" class="icon-btn" style="width:30px;height:30px;" aria-label="Close">✕</button>
        </div>
        <ol class="ios-steps">
          <li>
            <span class="ios-step-num">1</span>
            <span>Tap the <strong>Share</strong> icon (<span class="ios-share-glyph">⍐</span>) in Safari's bar</span>
          </li>
          <li>
            <span class="ios-step-num">2</span>
            <span>Scroll down and tap <strong>Add to Home Screen</strong></span>
          </li>
        </ol>
        <button id="btn-ios-close" class="btn btn-primary" style="width:100%;padding:9px 14px;font-size:13px;">Got it</button>
      </div>
    `;
    this.iosInstallModal.addEventListener('click', (e) => {
      if (e.target === this.iosInstallModal) this.iosInstallModal.style.display = 'none';
    });
    this.iosInstallModal.querySelector('#btn-ios-close')?.addEventListener('click', () => {
      this.iosInstallModal.style.display = 'none';
    });
    this.iosInstallModal.querySelector('#btn-ios-close-x')?.addEventListener('click', () => {
      this.iosInstallModal.style.display = 'none';
    });
    this.root.appendChild(this.iosInstallModal);

    // Persistent Global Online Leaderboard Modal (accessible from Lobby & Post-Race Podium)
    this.leaderboardModal = document.createElement('div');
    this.leaderboardModal.className = 'glb-backdrop';
    this.leaderboardModal.style.display = 'none';
    this.leaderboardModal.innerHTML = `
      <div class="glass-strong glb-modal" role="dialog" aria-modal="true" aria-label="Global Online Leaderboard">
        <div class="livery-stripe"></div>
        <div class="glb-head">
          <div class="glb-title-group">
            <div class="brand-pill glb-pill">ALL-TIME GLOBAL STANDINGS</div>
            <h2 class="glb-title">Global Online Leaderboard</h2>
          </div>
          <div class="glb-head-actions">
            <button id="btn-glb-refresh" class="btn btn-ghost glb-refresh-btn" title="Refresh Leaderboard" aria-label="Refresh Leaderboard">
              <span class="glb-refresh-icon" aria-hidden="true">↻</span>
              <span>Refresh</span>
            </button>
            <button id="btn-glb-close" class="icon-btn" style="width:34px;height:34px;" aria-label="Close Leaderboard">✕</button>
          </div>
        </div>

        <div class="glb-tabs-bar">
          <div class="tabs glb-tabs" role="tablist">
            <button type="button" class="tab-btn active" data-glb-tab="top_times" role="tab">Top Times</button>
            <button type="button" class="tab-btn" data-glb-tab="winners" role="tab">Winners</button>
            <button type="button" class="tab-btn" data-glb-tab="fastest_laps" role="tab">Fastest Laps</button>
          </div>
          <span id="glb-status-label" class="glb-status-label">Live · Online Races Only</span>
        </div>

        <div id="glb-body" class="glb-body"></div>
      </div>
    `;
    this.leaderboardModal.addEventListener('click', (e) => {
      if (e.target === this.leaderboardModal) this.closeLeaderboardModal();
    });
    this.leaderboardModal.querySelector('#btn-glb-close')?.addEventListener('click', () => {
      this.closeLeaderboardModal();
    });
    this.leaderboardModal.querySelector('#btn-glb-refresh')?.addEventListener('click', () => {
      void this.refreshLeaderboard();
    });
    this.leaderboardModal.querySelectorAll('[data-glb-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextTab = (btn as HTMLElement).dataset.glbTab as GlobalLeaderboardTab | undefined;
        if (!nextTab || nextTab === this.glbTab) return;
        this.glbTab = nextTab;
        this.syncLeaderboardTabButtons();
        void this.refreshLeaderboard();
      });
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.glbOpen) {
        this.closeLeaderboardModal();
      }
    });
    this.root.appendChild(this.leaderboardModal);

    // Loading overlay
    this.loadingOverlay = document.createElement('div');
    this.loadingOverlay.className = 'loading-overlay';
    this.loadingOverlay.innerHTML = `
      <div class="glass-strong loading-card">
        <div class="brand-pill">OPEN-WHEEL MULTIPLAYER SPRINT</div>
        <h1 class="lobby-title" style="font-size:24px;margin-top:10px;">POCKET GP</h1>
        <p id="load-label" style="font-size:13px;color:#475569;margin-top:6px;">Initializing Draco 3D loader...</p>
        <div class="progress-track"><div id="load-fill" class="progress-fill" style="width:12%"></div></div>
      </div>
    `;
    this.root.appendChild(this.loadingOverlay);
  }

  public clearChat(): void {
    this.chatMessages = [];
    this.unreadChatCount = 0;
    this.setChatOpen(false);
    this.renderChatMessages();
    this.chatPreviewStack.innerHTML = '';
  }

  public addChatMessage(msg: ChatMessage): void {
    this.chatMessages.push(msg);
    if (this.chatMessages.length > 60) {
      this.chatMessages.shift();
    }
    this.renderChatMessages();

    if (!this.chatOpen) {
      if (msg.senderId !== this.localId) {
        this.unreadChatCount = Math.min(99, this.unreadChatCount + 1);
        this.syncChatBadge();
      }
      if (this.phase === 'qualifying' || this.phase === 'countdown' || this.phase === 'racing') {
        this.spawnFloatingChatPreview(msg);
      }
    }
  }

  public showRoomToast(evt: RoomToastEvent): void {
    const toast = document.createElement('div');
    toast.className = 'glass-strong room-toast';
    const verb = evt.type === 'join' ? 'joined the room' : 'left the room';
    toast.innerHTML = `
      <span class="player-dot" style="background:${escapeHtml(evt.color)}"></span>
      <span><strong>${escapeHtml(evt.playerName)}</strong> ${verb}</span>
    `;
    this.roomToastStack.appendChild(toast);

    // Keep max 4 visible toasts cleanly stacked
    while (this.roomToastStack.children.length > 4) {
      this.roomToastStack.firstElementChild?.remove();
    }

    window.setTimeout(() => {
      toast.classList.add('fade-out');
      window.setTimeout(() => toast.remove(), 350);
    }, 3600);
  }

  private spawnFloatingChatPreview(msg: ChatMessage): void {
    const pill = document.createElement('div');
    pill.className = 'glass chat-preview-pill';
    pill.innerHTML = `
      <span class="player-dot" style="background:${escapeHtml(msg.color)}"></span>
      <span class="chat-preview-sender">${escapeHtml(msg.senderName)}:</span>
      <span class="chat-preview-text">${escapeHtml(msg.text)}</span>
    `;
    this.chatPreviewStack.appendChild(pill);

    while (this.chatPreviewStack.children.length > 3) {
      this.chatPreviewStack.firstElementChild?.remove();
    }

    window.setTimeout(() => {
      pill.classList.add('fade-out');
      window.setTimeout(() => pill.remove(), 350);
    }, 4000);
  }

  private setChatOpen(open: boolean): void {
    this.chatOpen = open;
    this.chatDrawer.style.display = open ? 'flex' : 'none';
    if (open) {
      this.unreadChatCount = 0;
      this.syncChatBadge();
      this.renderChatMessages();
      if (!this.touchMode) {
        const input = this.chatDrawer.querySelector<HTMLInputElement>('#chat-input');
        input?.focus();
      }
    } else {
      const input = this.chatDrawer.querySelector<HTMLInputElement>('#chat-input');
      input?.blur();
    }
  }

  private renderChatMessages(): void {
    const list = this.chatDrawer.querySelector('#chat-messages-list');
    if (!list) return;
    if (this.chatMessages.length === 0) {
      list.innerHTML = `<div class="chat-empty">No messages yet. Say hi to the grid!</div>`;
      return;
    }
    list.innerHTML = this.chatMessages
      .map(
        (m) => `
      <div class="chat-msg ${m.senderId === this.localId ? 'chat-msg-me' : ''}">
        <div class="chat-msg-meta">
          <span class="player-dot" style="background:${escapeHtml(m.color)}"></span>
          <span class="chat-msg-sender">${escapeHtml(m.senderName)}</span>
        </div>
        <div class="chat-msg-body">${escapeHtml(m.text)}</div>
      </div>`
      )
      .join('');
    list.scrollTop = list.scrollHeight;
  }

  private syncChatBadge(): void {
    const badge = this.stageContainer.querySelector<HTMLElement>('#chat-unread-badge');
    if (!badge) return;
    if (this.unreadChatCount > 0) {
      badge.textContent = String(this.unreadChatCount);
      badge.style.display = 'inline-flex';
    } else {
      badge.style.display = 'none';
    }
  }

  private chatIconSvg(): string {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>`;
  }

  private syncBadgeLabel(): string {
    if (this.syncState === 'synced') return 'Synced';
    if (this.syncState === 'syncing') return 'Syncing...';
    return 'Reconnecting...';
  }

  private syncBadgeHtml(): string {
    if (this.isSolo || !this.inRoom) return '';
    const state = this.syncState === 'offline' ? 'reconnecting' : this.syncState;
    return `
      <div id="mp-sync-badge" class="glass sync-badge sync-${state}" title="Multiplayer Room Sync Status">
        <span class="sync-dot" aria-hidden="true"></span>
        <span id="mp-sync-label">${escapeHtml(this.syncBadgeLabel())}</span>
      </div>
    `;
  }

  private patchSyncBadge(): void {
    const badge = this.stageContainer.querySelector<HTMLElement>('#mp-sync-badge');
    if (!badge) return;
    const state = this.syncState === 'offline' ? 'reconnecting' : this.syncState;
    badge.className = `glass sync-badge sync-${state}`;
    const lbl = badge.querySelector<HTMLElement>('#mp-sync-label');
    if (lbl) lbl.textContent = this.syncBadgeLabel();
  }

  private chatButtonHtml(): string {
    if (this.isSolo || !this.inRoom) return '';
    const showBadge = this.unreadChatCount > 0 ? 'inline-flex' : 'none';
    return `
      <button id="btn-chat" class="icon-btn chat-toggle-btn" title="Room Chat" aria-label="Toggle Room Chat">
        ${this.chatIconSvg()}
        <span id="chat-unread-badge" class="chat-unread-badge" style="display:${showBadge};">${this.unreadChatCount}</span>
      </button>
    `;
  }

  private bindChatButton(): void {
    const btn = this.stageContainer.querySelector('#btn-chat');
    btn?.addEventListener('click', () => {
      this.setChatOpen(!this.chatOpen);
    });
  }

  public setLoadingProgress(pct: number, label: string): void {
    const fill = this.loadingOverlay.querySelector('#load-fill') as HTMLElement | null;
    const lbl = this.loadingOverlay.querySelector('#load-label') as HTMLElement | null;
    if (fill) fill.style.width = `${Math.max(8, Math.min(100, pct))}%`;
    if (lbl) lbl.textContent = label;
  }

  public hideLoading(): void {
    this.loadingOverlay.style.display = 'none';
  }

  public setMinimapTrack(track: MinimapTrackData): void {
    this.minimapTrack = track;
    this.minimapBaseCanvas = null;
    this.minimapBaseSize = 0;
  }

  public getMirrorBezelRect(): DOMRect | null {
    if (!this.mirrorEnabled) return null;
    if (this.phase !== 'qualifying' && this.phase !== 'countdown' && this.phase !== 'racing') {
      return null;
    }
    const el = this.hudEls.mirrorBezel;
    if (!el || el.style.display === 'none') return null;
    return el.getBoundingClientRect();
  }

  public updateQualiResultsTimer(secondsLeft: number): void {
    this.qualiResultsSecondsLeft = secondsLeft;
    const el = this.stageContainer.querySelector('#quali-countdown-sec');
    if (el) {
      el.textContent = `Grid in ${secondsLeft}s`;
    }
  }

  public setState(patch: Partial<{
    phase: GamePhase;
    inRoom: boolean;
    isSolo: boolean;
    roomCode: string;
    localId: string;
    playerName: string;
    kartColor: string;
    players: PlayerMeta[];
    tuning: TuningConfig;
    sessionFormat: SessionFormat;
    garageSecondsLeft: number;
    qualiStandings: QualiStanding[];
    qualiResultsSecondsLeft: number;
    syncState: ConnectionSyncState;
    connectionStatus: string;
    readyCount: number;
    activePlayerCount: number;
    roomResults: RaceResult[];
    leaderboardSubmitState: LeaderboardSubmitState | null;
  }>): void {
    const prevPhase = this.phase;
    const prevInRoom = this.inRoom;
    Object.assign(this, patch);

    // Always render at least once so initial Lobby mount is never skipped
    if (!this.hasRenderedStage) {
      this.hasRenderedStage = true;
      this.render();
      return;
    }

    if (this.phase === 'qualifying') {
      if (prevPhase !== 'qualifying') {
        this.render();
      } else {
        this.patchSyncBadge();
      }
      return;
    }

    // Avoid tearing down race HUD or garage sliders unnecessarily
    if (this.phase === 'racing' || this.phase === 'countdown') {
      if (prevPhase !== 'racing' && prevPhase !== 'countdown') {
        this.render();
      } else {
        this.patchSyncBadge();
      }
      return;
    }

    if (this.phase === 'quali_results' && prevPhase === 'quali_results') {
      this.updateQualiResultsTimer(this.qualiResultsSecondsLeft);
      this.patchSyncBadge();
      return;
    }

    if (this.phase === 'garage' && prevPhase === 'garage') {
      // Patch countdown, readiness & sync badge without interrupting active slider drag!
      this.patchGarageDynamic();
      this.patchSyncBadge();
      return;
    }

    if (this.phase === 'lobby' && prevPhase === 'lobby' && prevInRoom === this.inRoom && !this.inRoom) {
      // Only update swatch & format selection highlight so typing in the name input never loses focus
      this.patchLobbyQuick();
      return;
    }

    this.render();

    if (
      this.glbOpen &&
      (patch.leaderboardSubmitState?.status === 'saved' || patch.leaderboardSubmitState?.status === 'personal_best')
    ) {
      void this.refreshLeaderboard();
    }
  }

  public updateGarageTimer(secondsLeft: number): void {
    this.garageSecondsLeft = secondsLeft;
    const el = this.stageContainer.querySelector('#garage-timer') as HTMLElement | null;
    if (el) {
      const m = Math.floor(secondsLeft / 60);
      const s = secondsLeft % 60;
      el.textContent = `${m}:${String(s).padStart(2, '0')}`;
      el.style.color = secondsLeft <= 15 ? '#dc2626' : '#0f172a';
    }
  }

  private patchLobbyQuick(): void {
    document.documentElement.style.setProperty('--livery-accent', this.kartColor);
    this.stageContainer.querySelectorAll('.swatch').forEach((el) => {
      const hex = (el as HTMLElement).dataset.hex;
      el.classList.toggle('active', hex === this.kartColor);
    });
    this.stageContainer.querySelectorAll('.format-opt').forEach((el) => {
      const fmt = (el as HTMLElement).dataset.format;
      el.classList.toggle('active', fmt === this.sessionFormat);
    });
  }

  private patchGarageDynamic(): void {
    this.updateGarageTimer(this.garageSecondsLeft);
    const me = this.players.find((p) => p.id === this.localId);
    const activeTotal = Math.max(1, this.activePlayerCount || this.players.filter((p) => !p.away).length || this.players.length);
    const readyCount = Math.min(activeTotal, this.readyCount);
    const readyPill = this.stageContainer.querySelector('#garage-ready-count') as HTMLElement | null;
    if (readyPill) {
      readyPill.textContent = `${readyCount}/${activeTotal} Ready`;
    }
    const readyBtn = this.stageContainer.querySelector('#btn-toggle-ready') as HTMLButtonElement | null;
    if (readyBtn && me) {
      readyBtn.textContent = me.ready ? '✓ Ready — Waiting...' : 'Mark Ready';
      readyBtn.className = me.ready ? 'btn btn-success' : 'btn btn-secondary';
    }
    const skipBtn = this.stageContainer.querySelector('#btn-skip-garage') as HTMLButtonElement | null;
    if (skipBtn) {
      const canSkip = this.isSolo || (me?.isHost ?? false);
      skipBtn.style.display = canSkip ? '' : 'none';
    }
    this.patchGarageStats();
  }

  private patchGarageStats(): void {
    const stats = computeDerivedStats(this.tuning);
    const d = stats.display;
    const set = (id: string, txt: string) => {
      const el = this.stageContainer.querySelector(`#${id}`);
      if (el) el.textContent = txt;
    };
    set('val-rh', `${d.rideHeightMm} mm`);
    set('val-rw', `${d.wingAngleDeg}°`);
    set('val-fd', d.finalDriveRatio);
    set('val-tp', d.tirePsi);
    set('spec-top', `${d.estTopKmh} km/h`);
    set('spec-acc', `${d.accelScore}/100`);
    set('spec-grp', `${d.gripScore}/100`);
    set('spec-stb', `${d.stabilityScore}/100`);

    const warn = this.stageContainer.querySelector('#kerb-warn') as HTMLElement | null;
    if (warn) {
      warn.style.display = stats.bottomOutRisk > 0.05 ? 'block' : 'none';
    }
  }

  public updateHud(hud: HudSnapshot): void {
    if (this.phase !== 'qualifying' && this.phase !== 'racing' && this.phase !== 'countdown') return;

    if (this.hudEls.pos) {
      this.hudEls.pos.textContent = `${ordinal(hud.position)} / ${hud.totalRacers}`;
    }
    if (this.hudEls.lap) {
      this.hudEls.lap.textContent = `${hud.lap} / ${hud.totalLaps}`;
    }
    if (this.hudEls.qualiTimer && hud.phase === 'qualifying') {
      const m = Math.floor(hud.qualiSecondsLeft / 60);
      const s = hud.qualiSecondsLeft % 60;
      this.hudEls.qualiTimer.textContent = `${m}:${String(s).padStart(2, '0')}`;
      this.hudEls.qualiTimer.style.color = hud.qualiSecondsLeft <= 15 ? '#dc2626' : '#0f172a';
    }
    if (this.hudEls.sectors) {
      const dots = this.hudEls.sectors.children;
      for (let i = 0; i < dots.length; i++) {
        dots[i].classList.toggle('done', i < hud.checkpointIndex);
      }
    }
    if (this.hudEls.timer) {
      this.hudEls.timer.textContent = formatTimeMs(hud.currentLapMs);
    }
    if (this.hudEls.bestLap) {
      this.hudEls.bestLap.textContent = hud.bestLapMs ? `BEST ${formatTimeMs(hud.bestLapMs)}` : 'BEST --:--.--';
    }
    if (this.hudEls.speed) {
      this.hudEls.speed.textContent = String(hud.speedKmh);
    }
    if (this.hudEls.gearNum) {
      this.hudEls.gearNum.textContent = hud.gearLabel;
    }
    if (this.hudEls.gearBadge) {
      this.hudEls.gearBadge.classList.toggle('redline', hud.rpmRatio >= 0.87 && hud.gearLabel !== 'R');
      this.hudEls.gearBadge.classList.toggle('reverse', hud.gearLabel === 'R');
    }
    if (this.hudEls.rpmFill) {
      this.hudEls.rpmFill.style.width = `${Math.min(100, Math.round(hud.rpmRatio * 100))}%`;
    }
    if (this.hudEls.rpmText) {
      this.hudEls.rpmText.textContent = `${(hud.rpmValue / 1000).toFixed(1)}k`;
    }
    if (this.hudEls.driftBadge) {
      this.hudEls.driftBadge.style.opacity = hud.isDrifting ? '1' : '0';
    }
    if (this.hudEls.countdownBox) {
      if (hud.countdownValue !== null) {
        const isGo = hud.countdownValue === 'GO';
        const lit = isGo ? 3 : 4 - Number(hud.countdownValue);
        this.hudEls.countdownBox.style.display = 'flex';
        this.hudEls.countdownBox.innerHTML = `
          <div class="glass-strong start-lights">
            <span class="start-lamp ${isGo ? 'green' : lit >= 1 ? 'red' : ''}"></span>
            <span class="start-lamp ${isGo ? 'green' : lit >= 2 ? 'red' : ''}"></span>
            <span class="start-lamp ${isGo ? 'green' : lit >= 3 ? 'red' : ''}"></span>
          </div>
          <div class="countdown-text" style="color:${isGo ? '#059669' : '#0f172a'}">${hud.countdownValue}</div>
        `;
      } else {
        this.hudEls.countdownBox.style.display = 'none';
      }
    }
    if (this.hudEls.flashBox) {
      if (hud.isBottomingOut) {
        this.hudEls.flashBox.style.display = 'inline-flex';
        this.hudEls.flashBox.className = 'flash-pill flash-danger';
        this.hudEls.flashBox.textContent = '⚠ FLOOR BOTTOMING OUT — KERB SCRAPE';
      } else if (hud.checkpointFlash) {
        this.hudEls.flashBox.style.display = 'inline-flex';
        this.hudEls.flashBox.className = 'flash-pill glass-strong';
        this.hudEls.flashBox.textContent = hud.checkpointFlash;
      } else {
        this.hudEls.flashBox.style.display = 'none';
      }
    }
    if (this.hudEls.camToast) {
      if (hud.cameraToast) {
        this.hudEls.camToast.style.display = 'inline-flex';
        this.hudEls.camToast.textContent = hud.cameraToast;
      } else {
        this.hudEls.camToast.style.display = 'none';
      }
    }

    // Update 2D Track Minimap, Rear Proximity Arrows, & Live Broadcast Timing Tower
    this.drawMinimap(hud.minimapRacers);
    this.updateProximityArrows(hud.proximity);
    this.updateTimingTower(hud.timingTower);
  }

  /**
   * Single shared uniform-aspect world XZ -> minimap pixel projection used for
   * the track outline, start/finish line, remote car dots, and local player arrow.
   */
  private worldToMinimap(x: number, z: number): [number, number] {
    const { scale, offsetX, offsetY, minX, minZ } = this.minimapMap;
    return [
      offsetX + (x - minX) * scale,
      offsetY + (z - minZ) * scale,
    ];
  }

  private ensureMinimapBase(pixelSize: number): void {
    if (!this.minimapTrack) return;
    if (this.minimapBaseCanvas && this.minimapBaseSize === pixelSize) return;

    const canvas = document.createElement('canvas');
    canvas.width = pixelSize;
    canvas.height = pixelSize;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const t = this.minimapTrack;
    const pad = Math.round(pixelSize * 0.12);
    const spanX = Math.max(1, t.maxX - t.minX);
    const spanZ = Math.max(1, t.maxZ - t.minZ);
    const avail = pixelSize - pad * 2;
    const scale = Math.min(avail / spanX, avail / spanZ);
    const offsetX = pad + (avail - spanX * scale) * 0.5;
    const offsetY = pad + (avail - spanZ * scale) * 0.5;

    this.minimapMap = { scale, offsetX, offsetY, minX: t.minX, minZ: t.minZ };

    if (t.points.length >= 3) {
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';

      // Crisp dark track outline drawn via shared worldToMinimap()
      ctx.beginPath();
      t.points.forEach((pt, idx) => {
        const [px, py] = this.worldToMinimap(pt.x, pt.z);
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.closePath();
      ctx.strokeStyle = 'rgba(15, 23, 42, 0.62)';
      ctx.lineWidth = Math.max(6, pixelSize * 0.056);
      ctx.stroke();

      // Lighter asphalt inner ribbon
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.94)';
      ctx.lineWidth = Math.max(3.2, pixelSize * 0.03);
      ctx.stroke();
    }

    // Start/Finish perpendicular line marker via shared worldToMinimap()
    const [sfx, sfy] = this.worldToMinimap(t.startFinish.x, t.startFinish.z);
    const tick = Math.max(5.5, pixelSize * 0.05);
    ctx.beginPath();
    ctx.moveTo(sfx - t.startFinish.nx * tick, sfy - t.startFinish.nz * tick);
    ctx.lineTo(sfx + t.startFinish.nx * tick, sfy + t.startFinish.nz * tick);
    ctx.strokeStyle = '#dc2626';
    ctx.lineWidth = Math.max(2.4, pixelSize * 0.02);
    ctx.stroke();

    this.minimapBaseCanvas = canvas;
    this.minimapBaseSize = pixelSize;
  }

  private drawMinimap(racers: MinimapRacer[]): void {
    const canvas = this.hudEls.minimapCanvas;
    if (!canvas || !this.minimapTrack) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssSize = canvas.clientWidth || 104;
    const pixelSize = Math.max(64, Math.round(cssSize * dpr));
    if (canvas.width !== pixelSize || canvas.height !== pixelSize) {
      canvas.width = pixelSize;
      canvas.height = pixelSize;
    }

    this.ensureMinimapBase(pixelSize);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, pixelSize, pixelSize);
    if (this.minimapBaseCanvas) {
      ctx.drawImage(this.minimapBaseCanvas, 0, 0);
    }

    const dotR = Math.max(3.8, pixelSize * 0.034);

    // Draw remote cars first via shared worldToMinimap(x, z) so local chevron sits crisp on top
    for (const r of racers) {
      if (r.isLocal) continue;
      const [px, py] = this.worldToMinimap(r.x, r.z);
      ctx.beginPath();
      ctx.arc(px, py, dotR, 0, Math.PI * 2);
      ctx.fillStyle = r.color;
      ctx.fill();
      ctx.lineWidth = Math.max(1.5, pixelSize * 0.013);
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }

    const local = racers.find((r) => r.isLocal);
    if (local) {
      const [px, py] = this.worldToMinimap(local.x, local.z);
      // Forward vector in world XZ is (-sin(yaw), -cos(yaw)); canvas +X is right, +Y is +Z (down)
      const angle = Math.atan2(-Math.cos(local.yaw), -Math.sin(local.yaw));
      const sz = Math.max(6.2, pixelSize * 0.056);

      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(angle);
      ctx.beginPath();
      ctx.moveTo(sz * 1.15, 0);
      ctx.lineTo(-sz * 0.85, -sz * 0.72);
      ctx.lineTo(-sz * 0.42, 0);
      ctx.lineTo(-sz * 0.85, sz * 0.72);
      ctx.closePath();
      ctx.fillStyle = local.color;
      ctx.fill();
      ctx.lineWidth = Math.max(1.8, pixelSize * 0.016);
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      ctx.restore();
    }
  }

  private updateProximityArrows(prox: ProximityAlert): void {
    if (this.hudEls.proxLeft) this.hudEls.proxLeft.dataset.level = prox.left;
    if (this.hudEls.proxCenter) this.hudEls.proxCenter.dataset.level = prox.center;
    if (this.hudEls.proxRight) this.hudEls.proxRight.dataset.level = prox.right;
  }

  private updateTimingTower(entries: TimingTowerEntry[]): void {
    const body = this.hudEls.timingBody;
    if (!body || this.towerCollapsed) return;

    const isCompact = this.touchMode || window.innerWidth <= 960;
    let visible = entries;
    if (isCompact && entries.length > 4) {
      const top4 = entries.slice(0, 4);
      const localInTop = top4.some((e) => e.isLocal);
      const localEntry = entries.find((e) => e.isLocal);
      visible = localInTop || !localEntry ? top4 : [...entries.slice(0, 3), localEntry];
    }

    const key = visible.map((e) => `${e.position}:${e.playerId}:${e.gapText}`).join('|');
    if (key === this.lastTowerKey) return;
    this.lastTowerKey = key;

    body.innerHTML = visible
      .map((e) => {
        const shortName = e.name.length > 9 ? `${e.name.slice(0, 8)}…` : e.name;
        return `
          <div class="tower-row ${e.isLocal ? 'tower-row-me' : ''}">
            <span class="tower-pos mono">${e.position}</span>
            <span class="tower-stripe" style="background:${escapeHtml(e.color)}"></span>
            <span class="tower-name">${escapeHtml(shortName)}</span>
            <span class="tower-gap mono">${escapeHtml(e.gapText)}</span>
          </div>
        `;
      })
      .join('');
  }

  public openLeaderboardModal(tab?: GlobalLeaderboardTab): void {
    if (tab) {
      this.glbTab = tab;
    }
    this.glbOpen = true;
    this.leaderboardModal.style.display = 'flex';
    this.syncLeaderboardTabButtons();
    void this.refreshLeaderboard();
  }

  public closeLeaderboardModal(): void {
    this.glbOpen = false;
    this.leaderboardModal.style.display = 'none';
  }

  private syncLeaderboardTabButtons(): void {
    this.leaderboardModal.querySelectorAll('[data-glb-tab]').forEach((btn) => {
      const t = (btn as HTMLElement).dataset.glbTab;
      const active = t === this.glbTab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  public async refreshLeaderboard(): Promise<void> {
    const reqId = ++this.glbRequestSeq;
    const activeTab = this.glbTab;
    this.glbLoading = true;
    this.glbError = null;
    this.renderLeaderboardModalBody();

    if (activeTab === 'top_times') {
      const res = await this.actions.onLoadTopTimes();
      if (reqId !== this.glbRequestSeq) return;
      this.glbOnline = res.online;
      this.glbError = res.error ?? null;
      this.glbTopTimes = res.data;
    } else if (activeTab === 'winners') {
      const res = await this.actions.onLoadWinners();
      if (reqId !== this.glbRequestSeq) return;
      this.glbOnline = res.online;
      this.glbError = res.error ?? null;
      this.glbWinners = res.data;
    } else {
      const res = await this.actions.onLoadFastestLaps();
      if (reqId !== this.glbRequestSeq) return;
      this.glbOnline = res.online;
      this.glbError = res.error ?? null;
      this.glbFastestLaps = res.data;
    }

    this.glbLoading = false;
    this.renderLeaderboardModalBody();
  }

  private isCurrentDriver(driverName: string): boolean {
    const mine = this.playerName.trim().toLowerCase();
    return mine.length > 0 && driverName.trim().toLowerCase() === mine;
  }

  private renderLeaderboardModalBody(): void {
    const body = this.leaderboardModal.querySelector<HTMLElement>('#glb-body');
    const statusLabel = this.leaderboardModal.querySelector<HTMLElement>('#glb-status-label');
    const refreshBtn = this.leaderboardModal.querySelector<HTMLButtonElement>('#btn-glb-refresh');

    if (refreshBtn) {
      refreshBtn.disabled = this.glbLoading;
      refreshBtn.classList.toggle('spinning', this.glbLoading);
    }
    if (statusLabel) {
      if (this.glbLoading) {
        statusLabel.textContent = 'Syncing with Supabase...';
      } else if (!this.glbOnline) {
        statusLabel.textContent = 'Offline · Unable to reach server';
      } else {
        statusLabel.textContent = 'Live · Online Races Only';
      }
    }
    if (!body) return;

    if (this.glbLoading) {
      body.innerHTML = `
        <div class="glb-state-box">
          <div class="glb-spinner" aria-hidden="true"></div>
          <div class="glb-state-title">Loading global standings...</div>
        </div>
      `;
      return;
    }

    if (!this.glbOnline) {
      body.innerHTML = `
        <div class="glb-state-box glb-state-offline">
          <div class="glb-state-icon">📡</div>
          <div class="glb-state-title">Global Leaderboard Unavailable</div>
          <p class="glb-state-desc">
            Could not connect to the online leaderboard right now. Check your connection and tap <strong>Refresh</strong>.
          </p>
        </div>
      `;
      return;
    }

    const emptyHtml = `
      <div class="glb-state-box">
        <div class="glb-state-icon">🏁</div>
        <div class="glb-state-title">No online races recorded yet — finish an online race to claim #1!</div>
        <p class="glb-state-desc">Solo Practice runs stay off the global board. Create or join a room to set an official record.</p>
      </div>
    `;

    if (this.glbTab === 'top_times') {
      if (this.glbTopTimes.length === 0) {
        body.innerHTML = emptyHtml;
        return;
      }
      body.innerHTML = `
        <div class="glb-table-wrap">
          <table class="lb-table glb-table">
            <thead>
              <tr>
                <th style="width:58px;">Rank</th>
                <th>Driver</th>
                <th>Race Time</th>
                <th>Best Lap</th>
                <th>Top Speed</th>
                <th style="text-align:right;">Grid</th>
              </tr>
            </thead>
            <tbody>
              ${this.glbTopTimes
                .map((r, i) => {
                  const isMe = this.isCurrentDriver(r.driver_name);
                  return `
                  <tr class="${isMe ? 'lb-row-me' : ''}">
                    <td class="mono glb-rank-cell">${formatRankBadge(i + 1)}</td>
                    <td>
                      <span class="glb-driver-cell">
                        <span class="player-dot" style="background:${escapeHtml(r.livery_color)}"></span>
                        <span class="glb-driver-name">${escapeHtml(r.driver_name)}</span>
                        ${isMe ? '<span class="badge badge-blue">YOU</span>' : ''}
                      </span>
                    </td>
                    <td class="mono glb-time-primary">${formatShortRaceTimeMs(r.total_race_time_ms)}</td>
                    <td class="mono glb-time-muted">${formatShortRaceTimeMs(r.best_lap_ms)}</td>
                    <td class="mono glb-speed-cell">${r.top_speed_kmh > 0 ? `${Math.round(r.top_speed_kmh)} km/h` : '--'}</td>
                    <td class="mono glb-grid-cell">${r.total_players}P</td>
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table>
        </div>
      `;
      return;
    }

    if (this.glbTab === 'winners') {
      const { champions, recentWinners } = this.glbWinners;
      if (champions.length === 0 && recentWinners.length === 0) {
        body.innerHTML = emptyHtml;
        return;
      }
      body.innerHTML = `
        <div class="glb-winners-grid">
          <div class="glb-subpanel">
            <div class="glb-subpanel-head">
              <h3>Most Wins · Champions</h3>
              <span class="badge badge-gold">All-Time</span>
            </div>
            <div class="glb-table-wrap">
              <table class="lb-table glb-table">
                <thead>
                  <tr>
                    <th style="width:54px;">Rank</th>
                    <th>Driver</th>
                    <th>Wins</th>
                    <th style="text-align:right;">Fastest Win</th>
                  </tr>
                </thead>
                <tbody>
                  ${champions
                    .map((c, i) => {
                      const isMe = this.isCurrentDriver(c.driver_name);
                      return `
                      <tr class="${isMe ? 'lb-row-me' : ''}">
                        <td class="mono glb-rank-cell">${formatRankBadge(i + 1)}</td>
                        <td>
                          <span class="glb-driver-cell">
                            <span class="player-dot" style="background:${escapeHtml(c.livery_color)}"></span>
                            <span class="glb-driver-name">${escapeHtml(c.driver_name)}</span>
                            ${isMe ? '<span class="badge badge-blue">YOU</span>' : ''}
                          </span>
                        </td>
                        <td class="mono glb-wins-cell">${c.wins} ${c.wins === 1 ? 'win' : 'wins'}</td>
                        <td class="mono glb-time-primary" style="text-align:right;">${formatShortRaceTimeMs(c.fastest_win_ms)}</td>
                      </tr>`;
                    })
                    .join('')}
                </tbody>
              </table>
            </div>
          </div>

          <div class="glb-subpanel">
            <div class="glb-subpanel-head">
              <h3>Recent Online Winners</h3>
              <span class="badge badge-blue">P1 Finishes</span>
            </div>
            <div class="glb-table-wrap">
              <table class="lb-table glb-table">
                <thead>
                  <tr>
                    <th>Winner</th>
                    <th>Win Time</th>
                    <th>Grid</th>
                    <th style="text-align:right;">Date</th>
                  </tr>
                </thead>
                <tbody>
                  ${recentWinners
                    .map((w) => {
                      const isMe = this.isCurrentDriver(w.driver_name);
                      return `
                      <tr class="${isMe ? 'lb-row-me' : ''}">
                        <td>
                          <span class="glb-driver-cell">
                            <span class="player-dot" style="background:${escapeHtml(w.livery_color)}"></span>
                            <span class="glb-driver-name">${escapeHtml(w.driver_name)}</span>
                            ${isMe ? '<span class="badge badge-blue">YOU</span>' : ''}
                          </span>
                        </td>
                        <td class="mono glb-time-primary">${formatShortRaceTimeMs(w.total_race_time_ms)}</td>
                        <td class="mono glb-grid-cell" style="text-align:left;">${w.total_players}P</td>
                        <td class="mono glb-date-cell">${escapeHtml(formatShortDate(w.created_at))}</td>
                      </tr>`;
                    })
                    .join('')}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      `;
      return;
    }

    // Fastest Laps tab
    if (this.glbFastestLaps.length === 0) {
      body.innerHTML = emptyHtml;
      return;
    }
    body.innerHTML = `
      <div class="glb-table-wrap">
        <table class="lb-table glb-table">
          <thead>
            <tr>
              <th style="width:58px;">Rank</th>
              <th>Driver</th>
              <th>Fastest Lap</th>
              <th>Race Time</th>
              <th>Top Speed</th>
              <th style="text-align:right;">Date</th>
            </tr>
          </thead>
          <tbody>
            ${this.glbFastestLaps
              .map((r, i) => {
                const isMe = this.isCurrentDriver(r.driver_name);
                return `
                <tr class="${isMe ? 'lb-row-me' : ''}">
                  <td class="mono glb-rank-cell">${formatRankBadge(i + 1)}</td>
                  <td>
                    <span class="glb-driver-cell">
                      <span class="player-dot" style="background:${escapeHtml(r.livery_color)}"></span>
                      <span class="glb-driver-name">${escapeHtml(r.driver_name)}</span>
                      ${isMe ? '<span class="badge badge-blue">YOU</span>' : ''}
                    </span>
                  </td>
                  <td class="mono glb-lap-primary">${formatShortRaceTimeMs(r.best_lap_ms)}</td>
                  <td class="mono glb-time-muted">${formatShortRaceTimeMs(r.total_race_time_ms)}</td>
                  <td class="mono glb-speed-cell">${r.top_speed_kmh > 0 ? `${Math.round(r.top_speed_kmh)} km/h` : '--'}</td>
                  <td class="mono glb-date-cell">${escapeHtml(formatShortDate(r.created_at))}</td>
                </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  private render(): void {
    if (this.phase === 'lobby') {
      this.renderLobby();
    } else if (this.phase === 'garage') {
      this.renderGarage();
    } else if (this.phase === 'qualifying' || this.phase === 'countdown' || this.phase === 'racing') {
      this.renderRaceHud();
    } else if (this.phase === 'quali_results') {
      this.renderQualiResults();
    } else if (this.phase === 'podium') {
      this.renderPodium();
    }
  }

  private mirrorIconSvg(): string {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="20" height="10" rx="3.5"></rect><path d="M12 16v3"></path><path d="M9 19h6"></path></svg>`;
  }

  private speakerIconSvg(muted: boolean): string {
    return muted
      ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line></svg>`
      : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path></svg>`;
  }

  private cameraIconSvg(): string {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"></path><circle cx="12" cy="13" r="4"></circle></svg>`;
  }

  private respawnIconSvg(): string {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"></path><path d="M3 3v5h5"></path></svg>`;
  }

  private fullscreenIconSvg(active: boolean): string {
    return active
      ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v3a2 2 0 0 1-2 2H3"></path><path d="M21 8h-3a2 2 0 0 1-2-2V3"></path><path d="M3 16h3a2 2 0 0 1 2 2v3"></path><path d="M16 21v-3a2 2 0 0 1 2-2h3"></path></svg>`
      : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3"></path><path d="M21 8V5a2 2 0 0 0-2-2h-3"></path><path d="M3 16v3a2 2 0 0 0 2 2h3"></path><path d="M16 21h3a2 2 0 0 0 2-2v-3"></path></svg>`;
  }

  private isFullscreenSupported(): boolean {
    const doc = document as Document & { webkitFullscreenEnabled?: boolean };
    const el = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void };
    return Boolean(
      (doc.fullscreenEnabled || doc.webkitFullscreenEnabled) &&
      (el.requestFullscreen || el.webkitRequestFullscreen)
    );
  }

  private isFullscreenActive(): boolean {
    const doc = document as Document & { webkitFullscreenElement?: Element | null };
    return Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
  }

  private async toggleFullscreen(): Promise<void> {
    const doc = document as Document & { webkitExitFullscreen?: () => Promise<void> | void };
    const el = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void };
    try {
      if (this.isFullscreenActive()) {
        if (doc.exitFullscreen) await doc.exitFullscreen();
        else if (doc.webkitExitFullscreen) await doc.webkitExitFullscreen();
      } else {
        if (el.requestFullscreen) await el.requestFullscreen();
        else if (el.webkitRequestFullscreen) await el.webkitRequestFullscreen();
      }
    } catch {
      // Ignore fullscreen gesture restrictions gracefully
    }
  }

  /**
   * Automatically requests fullscreen + landscape orientation lock on mobile touch devices
   * inside user-gesture handlers. Fails silently on unsupported browsers (e.g. iOS Safari).
   */
  private async enterImmersiveMode(): Promise<void> {
    const isCoarse = window.matchMedia('(pointer: coarse)').matches || this.touchMode;
    if (!isCoarse) return;

    const el = document.documentElement as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
    };

    try {
      if (!this.isFullscreenActive()) {
        if (el.requestFullscreen) {
          await el.requestFullscreen();
        } else if (el.webkitRequestFullscreen) {
          await el.webkitRequestFullscreen();
        }
      }
    } catch {
      // Unsupported or blocked by browser policy — fail silently
    }

    try {
      const orientation = screen.orientation as ScreenOrientation & {
        lock?: (orientation: string) => Promise<void>;
      };
      if (orientation && typeof orientation.lock === 'function') {
        await orientation.lock('landscape');
      }
    } catch {
      // Unsupported (e.g. iOS Safari / non-fullscreen) — fail silently
    }
  }

  private isRunningStandalone(): boolean {
    const nav = navigator as Navigator & { standalone?: boolean };
    return (
      window.matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches ||
      Boolean(nav.standalone)
    );
  }

  private canShowInstallButton(): boolean {
    if (this.installedApp || this.isRunningStandalone()) return false;
    return this.deferredInstallPrompt !== null || this.isIosDevice;
  }

  private syncInstallButtonVisibility(): void {
    const btn = this.stageContainer.querySelector<HTMLElement>('#btn-install-app');
    if (btn) {
      btn.style.display = this.canShowInstallButton() ? 'inline-flex' : 'none';
    }
  }

  private installIconSvg(): string {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" style="width:15px;height:15px;"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`;
  }

  private async handleInstallClick(): Promise<void> {
    if (this.deferredInstallPrompt) {
      try {
        await this.deferredInstallPrompt.prompt();
        const choice = await this.deferredInstallPrompt.userChoice;
        if (choice.outcome === 'accepted') {
          this.deferredInstallPrompt = null;
          this.installedApp = true;
          this.syncInstallButtonVisibility();
        }
      } catch {
        // Ignore cancelled install prompt
      }
      return;
    }
    if (this.isIosDevice) {
      this.iosInstallModal.style.display = 'flex';
    }
  }

  private fullscreenButtonHtml(): string {
    if (!this.isFullscreenSupported()) return '';
    return `<button id="btn-fullscreen" class="icon-btn" title="Toggle Fullscreen" aria-label="Toggle Fullscreen">${this.fullscreenIconSvg(this.isFullscreenActive())}</button>`;
  }

  private bindFullscreenButton(): void {
    const btn = this.stageContainer.querySelector('#btn-fullscreen');
    btn?.addEventListener('click', () => {
      void this.toggleFullscreen();
    });
  }

  private muteButtonHtml(): string {
    return `<button id="btn-mute" class="icon-btn ${this.muted ? 'muted' : ''}" title="${this.muted ? 'Unmute Sound Effects' : 'Mute Sound Effects'}" aria-label="Toggle Sound Effects">${this.speakerIconSvg(this.muted)}</button>`;
  }

  private bindMuteButton(): void {
    const btn = this.stageContainer.querySelector('#btn-mute');
    btn?.addEventListener('click', () => {
      this.muted = this.actions.onToggleMute();
      btn.classList.toggle('muted', this.muted);
      btn.setAttribute('title', this.muted ? 'Unmute Sound Effects' : 'Mute Sound Effects');
      btn.innerHTML = this.speakerIconSvg(this.muted);
    });
  }

  private renderLobby(): void {
    document.documentElement.style.setProperty('--livery-accent', this.kartColor);
    const me = this.players.find((p) => p.id === this.localId);
    const isHost = me?.isHost ?? true;
    const shareUrl = `${window.location.origin}${window.location.pathname}?room=${this.roomCode}`;

    this.stageContainer.innerHTML = `
      <div class="top-bar" style="justify-content:flex-end;">
        <div style="display:flex;align-items:center;gap:6px;">
          ${this.syncBadgeHtml()}
          <button id="btn-lobby-leaderboard" class="btn btn-ghost glass lb-pill-btn" title="Global Online Leaderboard">
            <span aria-hidden="true">🏆</span>
            <span>Leaderboard</span>
          </button>
          <button id="btn-install-app" class="btn btn-ghost glass install-pill-btn" style="display:${this.canShowInstallButton() ? 'inline-flex' : 'none'};" title="Install Pocket GP App">
            ${this.installIconSvg()}
            <span>Install App</span>
          </button>
          ${this.chatButtonHtml()}
          ${this.fullscreenButtonHtml()}
          ${this.muteButtonHtml()}
        </div>
      </div>

      <div class="lobby-wrap">
        <div class="glass-strong lobby-card">
          <div class="livery-stripe"></div>
          <div class="lobby-header" style="margin-top:2px;">
            <div class="brand-pill lobby-eyebrow">OPEN-WHEEL MULTIPLAYER SPRINT</div>
            <div class="lobby-title-row">
              <img src="/logo.png" alt="Pocket GP" class="lobby-logo" />
              <h1 class="lobby-title">POCKET GP</h1>
            </div>
            <p class="lobby-sub">Grand Prix Circuit · 3D Tuning Garage · 3-Lap Sprint</p>
          </div>

          <div class="lobby-divider"></div>

          ${
            !this.inRoom
              ? `
            <div>
              <label class="field-label" for="input-name">Driver Name</label>
              <input id="input-name" class="text-input" maxlength="20" placeholder="Enter driver name" value="${escapeHtml(this.playerName)}" />
            </div>

            <div>
              <span class="field-label">Kart Livery</span>
              <div class="swatches">
                ${KART_COLOR_PRESETS.map(
                  (c) => `
                  <button
                    class="swatch ${c.hex === this.kartColor ? 'active' : ''}"
                    data-hex="${c.hex}"
                    title="${c.name}"
                    style="background:${c.hex}"
                  ></button>`
                ).join('')}
              </div>
            </div>

            <div>
              <span class="field-label">Session Format</span>
              <div class="format-toggle" role="group" aria-label="Session Format">
                <button type="button" class="format-opt ${this.sessionFormat === 'quick' ? 'active' : ''}" data-format="quick">Quick Race</button>
                <button type="button" class="format-opt ${this.sessionFormat === 'quali_race' ? 'active' : ''}" data-format="quali_race">Qualifying + Race</button>
              </div>
            </div>

            <div style="display:flex;flex-direction:column;gap:8px;margin-top:2px;">
              <button id="btn-solo" class="btn btn-primary">
                Solo Practice
              </button>

              <button id="btn-create-room" class="btn btn-secondary" ${!this.canMultiplayer ? 'disabled title="Configure Supabase to enable multiplayer rooms"' : ''}>
                Create Room
              </button>

              <div class="join-row">
                <input id="input-room-code" class="text-input mono" maxlength="4" placeholder="CODE" value="${escapeHtml(this.joinCodeInput)}" ${!this.canMultiplayer ? 'disabled' : ''} />
                <button id="btn-join-room" class="btn btn-secondary" style="flex:1;" ${!this.canMultiplayer ? 'disabled' : ''}>
                  Join Room
                </button>
              </div>
            </div>
          `
              : `
            <div class="room-code-box">
              <div>
                <div class="field-label" style="margin-bottom:2px;">Room Code</div>
                <div class="room-code-val mono">${escapeHtml(this.roomCode)}</div>
              </div>
              <button id="btn-copy-link" class="btn btn-secondary" style="padding:8px 13px;font-size:12px;">
                ${this.copyFeedback ? '✓ Copied!' : 'Copy Invite'}
              </button>
            </div>

            <div>
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
                <span class="field-label" style="margin:0;">Grid Roster (${this.players.length})</span>
                <span style="font-size:11px;color:#475569;font-weight:600;">${escapeHtml(this.connectionStatus)}</span>
              </div>
              <div class="player-list">
                ${this.players
                  .map(
                    (p) => `
                  <div class="player-row" style="${p.away ? 'opacity:0.65;' : ''}">
                    <span style="display:inline-flex;align-items:center;gap:8px;">
                      <span class="player-dot" style="background:${escapeHtml(p.color)}"></span>
                      <span>${escapeHtml(p.name)}${p.id === this.localId ? ' (You)' : ''}</span>
                    </span>
                    <span style="display:inline-flex;gap:5px;align-items:center;">
                      <span class="mono" style="font-size:11px;color:#64748b;">P${p.spawnIndex + 1}</span>
                      ${p.away ? '<span class="badge badge-muted">Away</span>' : ''}
                      ${p.isHost ? '<span class="badge badge-gold">Host</span>' : ''}
                    </span>
                  </div>`
                  )
                  .join('')}
              </div>
            </div>

            <div>
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px;">
                <span class="field-label" style="margin:0;">Session Format</span>
                ${!isHost ? `<span class="badge badge-blue">${this.sessionFormat === 'quali_race' ? 'Quali + Race' : 'Quick Race'}</span>` : ''}
              </div>
              ${
                isHost
                  ? `<div class="format-toggle" role="group" aria-label="Session Format">
                      <button type="button" class="format-opt ${this.sessionFormat === 'quick' ? 'active' : ''}" data-format="quick">Quick Race</button>
                      <button type="button" class="format-opt ${this.sessionFormat === 'quali_race' ? 'active' : ''}" data-format="quali_race">Qualifying + Race</button>
                    </div>`
                  : ''
              }
            </div>

            <div style="display:flex;gap:8px;margin-top:4px;">
              <button id="btn-leave-room" class="btn btn-secondary">Leave</button>
              ${
                isHost
                  ? `<button id="btn-host-start" class="btn btn-primary" style="flex:1;">Start Tuning Garage →</button>`
                  : `<button class="btn btn-secondary" style="flex:1;" disabled>Waiting for Host...</button>`
              }
            </div>
          `
          }
        </div>
      </div>
    `;

    this.bindMuteButton();
    this.bindFullscreenButton();
    this.bindChatButton();
    this.stageContainer.querySelector('#btn-lobby-leaderboard')?.addEventListener('click', () => {
      this.openLeaderboardModal('top_times');
    });
    this.stageContainer.querySelector('#btn-install-app')?.addEventListener('click', () => {
      void this.handleInstallClick();
    });

    const nameInput = this.stageContainer.querySelector('#input-name') as HTMLInputElement | null;
    nameInput?.addEventListener('input', () => {
      this.playerName = nameInput.value;
      this.actions.onNameChange(nameInput.value);
    });

    this.stageContainer.querySelectorAll('.swatch').forEach((btn) => {
      btn.addEventListener('click', () => {
        const hex = (btn as HTMLElement).dataset.hex ?? KART_COLOR_PRESETS[0].hex;
        this.kartColor = hex;
        this.actions.onColorChange(hex);
        this.patchLobbyQuick();
      });
    });

    this.stageContainer.querySelectorAll('.format-opt').forEach((btn) => {
      btn.addEventListener('click', () => {
        const fmt = ((btn as HTMLElement).dataset.format as SessionFormat) ?? 'quali_race';
        this.sessionFormat = fmt;
        this.actions.onSessionFormatChange(fmt);
        this.patchLobbyQuick();
      });
    });

    this.stageContainer.querySelector('#btn-create-room')?.addEventListener('click', () => {
      void this.enterImmersiveMode();
      this.actions.onCreateRoom();
    });

    const codeInput = this.stageContainer.querySelector('#input-room-code') as HTMLInputElement | null;
    codeInput?.addEventListener('input', () => {
      this.joinCodeInput = codeInput.value.toUpperCase();
    });

    this.stageContainer.querySelector('#btn-join-room')?.addEventListener('click', () => {
      const code = (codeInput?.value ?? this.joinCodeInput).trim().toUpperCase();
      if (code.length === 4) {
        void this.enterImmersiveMode();
        this.actions.onJoinRoom(code);
      } else {
        codeInput?.focus();
      }
    });

    this.stageContainer.querySelector('#btn-solo')?.addEventListener('click', () => {
      void this.enterImmersiveMode();
      this.actions.onStartSolo();
    });

    this.stageContainer.querySelector('#btn-copy-link')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(shareUrl);
        this.copyFeedback = true;
        this.renderLobby();
        setTimeout(() => {
          this.copyFeedback = false;
          if (this.phase === 'lobby' && this.inRoom) this.renderLobby();
        }, 1800);
      } catch {
        window.prompt('Copy Pocket GP invite link:', shareUrl);
      }
    });

    this.stageContainer.querySelector('#btn-leave-room')?.addEventListener('click', () => {
      this.actions.onLeaveRoom();
    });

    this.stageContainer.querySelector('#btn-host-start')?.addEventListener('click', () => {
      void this.enterImmersiveMode();
      this.actions.onHostStartGarage();
    });
  }

  private renderGarage(): void {
    const me = this.players.find((p) => p.id === this.localId);
    const isHost = this.isSolo || (me?.isHost ?? true);
    const activeTotal = Math.max(1, this.activePlayerCount || this.players.filter((p) => !p.away).length || this.players.length);
    const readyCount = Math.min(activeTotal, this.readyCount);
    const m = Math.floor(this.garageSecondsLeft / 60);
    const s = this.garageSecondsLeft % 60;

    this.stageContainer.innerHTML = `
      <div class="top-bar">
        <div style="display:flex;align-items:center;gap:6px;">
          <div class="glass-strong pill garage-pill">
            <span class="badge badge-blue">GARAGE</span>
            <span id="garage-timer" class="mono" style="font-size:15px;font-weight:900;">${m}:${String(s).padStart(2, '0')}</span>
          </div>
          <div id="garage-ready-count" class="glass pill garage-pill" style="font-size:12px;color:#475569;">
            ${readyCount}/${activeTotal} Ready
          </div>
          ${this.syncBadgeHtml()}
        </div>
        <div style="display:flex;align-items:center;gap:6px;">
          ${this.chatButtonHtml()}
          ${this.fullscreenButtonHtml()}
          ${this.muteButtonHtml()}
          <button id="btn-back-lobby" class="btn btn-ghost glass">Lobby</button>
        </div>
      </div>

      <div class="garage-wrap">
        <div class="glass-strong garage-panel">
          <div class="livery-stripe"></div>
          <div class="garage-header">
            <div style="display:flex;align-items:center;justify-content:space-between;">
              <h2 class="garage-title">3D Setup Bay</h2>
              <span class="badge badge-gold">Spec Engine</span>
            </div>
            <p class="garage-desc">Same engine for all drivers — tune chassis &amp; aero live.</p>
          </div>

          <div class="garage-scroll">
            <div class="preset-row">
              ${Object.entries(TUNING_PRESETS)
                .map(([k, p]) => `<button class="preset-btn" data-preset="${k}" title="${p.desc}">${p.label}</button>`)
                .join('')}
            </div>

            <div class="slider-group">
              <div class="slider-head">
                <span class="slider-name">Ride Height</span>
                <span id="val-rh" class="slider-val mono">48 mm</span>
              </div>
              <input id="sl-rh" class="tactile-range" type="range" min="0" max="100" value="${this.tuning.rideHeight}" />
              <div class="slider-hints"><span>Low Drag (Slammed)</span><span>Kerb Clearance</span></div>
            </div>

            <div id="kerb-warn" class="kerb-warn" style="display:none;">
              ⚠ Low ride height will bottom out on Chicane sausage kerbs!
            </div>

            <div class="slider-group">
              <div class="slider-head">
                <span class="slider-name">Rear Wing (Aero)</span>
                <span id="val-rw" class="slider-val mono">12°</span>
              </div>
              <input id="sl-rw" class="tactile-range" type="range" min="0" max="100" value="${this.tuning.rearWing}" />
              <div class="slider-hints"><span>Straight Speed</span><span>Corner Downforce</span></div>
            </div>

            <div class="slider-group">
              <div class="slider-head">
                <span class="slider-name">Final Drive (Gearing)</span>
                <span id="val-fd" class="slider-val mono">3.90:1</span>
              </div>
              <input id="sl-fd" class="tactile-range" type="range" min="0" max="100" value="${this.tuning.finalDrive}" />
              <div class="slider-hints"><span>Top Speed (Tall)</span><span>Launch &amp; Exit (Short)</span></div>
            </div>

            <div class="slider-group">
              <div class="slider-head">
                <span class="slider-name">Tire Pressure</span>
                <span id="val-tp" class="slider-val mono">20.0 PSI</span>
              </div>
              <input id="sl-tp" class="tactile-range" type="range" min="0" max="100" value="${this.tuning.tirePressure}" />
              <div class="slider-hints"><span>Max Grip (Low)</span><span>Fast Roll / Drift (High)</span></div>
            </div>

            <div class="spec-grid">
              <div class="spec-cell">
                <div class="spec-label">Est. Top Speed</div>
                <div id="spec-top" class="spec-value mono">146 km/h</div>
              </div>
              <div class="spec-cell">
                <div class="spec-label">Acceleration</div>
                <div id="spec-acc" class="spec-value mono">50/100</div>
              </div>
              <div class="spec-cell">
                <div class="spec-label">Corner Grip</div>
                <div id="spec-grp" class="spec-value mono">50/100</div>
              </div>
              <div class="spec-cell">
                <div class="spec-label">Stability</div>
                <div id="spec-stb" class="spec-value mono">50/100</div>
              </div>
            </div>
          </div>

          <div class="garage-footer">
            ${
              !this.isSolo
                ? `<button id="btn-toggle-ready" class="btn ${me?.ready ? 'btn-success' : 'btn-secondary'}" style="flex:1;">
                    ${me?.ready ? '✓ Ready — Waiting...' : 'Mark Ready'}
                   </button>`
                : ''
            }
            <button id="btn-skip-garage" class="btn btn-primary" style="flex:1;${isHost ? '' : 'display:none;'}">
              ${
                this.sessionFormat === 'quali_race'
                  ? this.isSolo
                    ? 'Start Qualifying →'
                    : 'Skip / Start Quali →'
                  : this.isSolo
                    ? 'Start 3-Lap Race →'
                    : 'Skip / Ready All →'
              }
            </button>
          </div>
        </div>
      </div>
    `;

    this.bindMuteButton();
    this.bindFullscreenButton();
    this.bindChatButton();
    this.stageContainer.querySelector('#btn-lobby-leaderboard')?.addEventListener('click', () => {
      this.openLeaderboardModal('top_times');
    });
    this.stageContainer.querySelector('#btn-install-app')?.addEventListener('click', () => {
      void this.handleInstallClick();
    });
    this.patchGarageStats();

    const bindSlider = (id: string, key: keyof TuningConfig) => {
      const el = this.stageContainer.querySelector(`#${id}`) as HTMLInputElement | null;
      el?.addEventListener('input', () => {
        this.tuning = { ...this.tuning, [key]: Number(el.value) };
        this.patchGarageStats();
        this.actions.onTuningChange(this.tuning);
      });
    };

    bindSlider('sl-rh', 'rideHeight');
    bindSlider('sl-rw', 'rearWing');
    bindSlider('sl-fd', 'finalDrive');
    bindSlider('sl-tp', 'tirePressure');

    this.stageContainer.querySelectorAll('.preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = (btn as HTMLElement).dataset.preset;
        if (!key || !TUNING_PRESETS[key]) return;
        this.tuning = { ...TUNING_PRESETS[key].config };
        const setSl = (id: string, v: number) => {
          const el = this.stageContainer.querySelector(`#${id}`) as HTMLInputElement | null;
          if (el) el.value = String(v);
        };
        setSl('sl-rh', this.tuning.rideHeight);
        setSl('sl-rw', this.tuning.rearWing);
        setSl('sl-fd', this.tuning.finalDrive);
        setSl('sl-tp', this.tuning.tirePressure);
        this.patchGarageStats();
        this.actions.onTuningChange(this.tuning);
      });
    });

    this.stageContainer.querySelector('#btn-toggle-ready')?.addEventListener('click', () => {
      void this.enterImmersiveMode();
      this.actions.onToggleReady();
    });
    this.stageContainer.querySelector('#btn-skip-garage')?.addEventListener('click', () => {
      void this.enterImmersiveMode();
      this.actions.onHostSkipGarage();
    });
    this.stageContainer.querySelector('#btn-back-lobby')?.addEventListener('click', () => {
      this.actions.onReturnLobby();
    });
  }

  private renderRaceHud(): void {
    const isQuali = this.phase === 'qualifying';
    const me = this.players.find((p) => p.id === this.localId);
    const isHost = this.isSolo || (me?.isHost ?? true);
    this.lastTowerKey = '';

    this.stageContainer.innerHTML = `
      <div class="top-bar">
        <div class="hud-top-left">
          <div class="glass hud-stat">
            <span class="hud-stat-label">${isQuali ? 'Quali' : 'Pos'}</span>
            <span id="hud-pos" class="hud-stat-val mono">1st / 1</span>
          </div>
          <div class="glass hud-stat">
            <span class="hud-stat-label">${isQuali ? 'Timed' : 'Lap'}</span>
            <span id="hud-lap" class="hud-stat-val mono">1 / ${isQuali ? 2 : 3}</span>
            <div id="hud-sectors" class="sector-dots">
              <span class="sector-dot"></span>
              <span class="sector-dot"></span>
              <span class="sector-dot"></span>
              <span class="sector-dot"></span>
              <span class="sector-dot"></span>
              <span class="sector-dot"></span>
            </div>
          </div>
          ${
            isQuali
              ? `<div class="glass hud-stat hud-quali-pill">
                  <span class="hud-stat-label">Session</span>
                  <span id="hud-quali-timer" class="hud-stat-val mono">1:30</span>
                </div>`
              : ''
          }
        </div>

        <div class="hud-top-center">
          <div class="glass hud-stat hud-timer-pill" style="align-items:center;min-width:128px;">
            <span class="hud-stat-label">Lap Time</span>
            <span id="hud-timer" class="hud-stat-val mono hud-timer-val">00:00.00</span>
            <span id="hud-best" class="mono hud-best-val">BEST --:--.--</span>
          </div>
        </div>

        <div class="hud-top-right">
          ${this.syncBadgeHtml()}
          ${
            isQuali && isHost
              ? `<button id="btn-quali-skip" class="btn btn-primary hud-quali-skip-btn" title="End Qualifying & Go to Grid">Grid →</button>`
              : ''
          }
          ${this.chatButtonHtml()}
          <button id="btn-hud-mirror" class="icon-btn ${this.mirrorEnabled ? '' : 'muted'}" title="Toggle Rear-View Mirror" aria-label="Toggle Rear-View Mirror">${this.mirrorIconSvg()}</button>
          <button id="btn-hud-camera" class="icon-btn" title="Switch Camera View (C)" aria-label="Switch Camera View">${this.cameraIconSvg()}</button>
          <button id="btn-hud-respawn" class="icon-btn" title="Respawn at Last Checkpoint (R)" aria-label="Respawn">${this.respawnIconSvg()}</button>
          ${this.fullscreenButtonHtml()}
          ${this.muteButtonHtml()}
          <button id="btn-hud-exit" class="icon-btn" title="Return to Lobby" aria-label="Return to Lobby">✕</button>
        </div>
      </div>

      <!-- Virtual F1 Rear-View Mirror transparent cutout frame -->
      <div id="hud-mirror-bezel" class="mirror-bezel" style="display:${this.mirrorEnabled ? 'block' : 'none'};" aria-hidden="true">
        <span class="mirror-tag">REAR</span>
      </div>

      <!-- Left Awareness Stack: 2D Track Minimap + Collapsible Monoposto Timing Tower -->
      <div class="hud-left-stack">
        <div class="glass hud-minimap-wrap">
          <canvas id="hud-minimap" class="hud-minimap"></canvas>
        </div>
        <div id="hud-timing-tower" class="glass timing-tower ${this.towerCollapsed ? 'collapsed' : ''}">
          <button id="btn-tower-toggle" class="tower-head" type="button" title="Toggle Timing Tower">
            <span>${isQuali ? 'QUALIFYING' : 'TIMING'}</span>
            <span id="tower-chevron">${this.towerCollapsed ? '▸' : '▾'}</span>
          </button>
          <div id="hud-timing-body" class="tower-body"></div>
        </div>
      </div>

      <div class="countdown-center">
        <div id="hud-countdown" style="display:none;flex-direction:column;align-items:center;gap:8px;"></div>
        <div id="hud-cam-toast" class="camera-toast glass-strong" style="display:none;"></div>
        <div id="hud-flash" class="flash-pill glass-strong" style="display:none;"></div>
      </div>

      <!-- Rear Proximity Radar Arrows (lights amber/red when rival is within 14m behind/alongside) -->
      <div class="proximity-bar" aria-hidden="true">
        <span id="hud-prox-left" class="prox-arrow" data-level="none">↙</span>
        <span id="hud-prox-center" class="prox-arrow prox-center" data-level="none">▼</span>
        <span id="hud-prox-right" class="prox-arrow" data-level="none">↘</span>
      </div>

      <div class="glass hud-speed-dock">
        <div class="hud-cluster-row">
          <div id="hud-gear-badge" class="gear-badge">
            <span class="gear-tag">GEAR</span>
            <span id="hud-gear-num" class="gear-num mono">1</span>
          </div>
          <div class="speed-readout-wrap">
            <span id="hud-speed" class="speed-num mono">0</span>
            <span class="speed-unit">km/h</span>
          </div>
        </div>
        <div class="rpm-row">
          <div class="rpm-bar"><div id="hud-rpm" class="rpm-fill" style="width:15%"></div></div>
          <span id="hud-rpm-text" class="rpm-readout mono">2.5k</span>
        </div>
        <span id="hud-drift" class="badge badge-gold hud-drift-tag" style="margin-top:4px;opacity:0;transition:opacity 0.1s;">DRIFT</span>
      </div>

      ${
        this.touchMode
          ? `
        <div class="touch-controls">
          <div id="tc-steer-zone" class="touch-left steer-slide-zone" aria-label="Thumb-slide steering">
            <div id="tc-left" class="touch-btn steer-pad" role="button" aria-label="Steer Left">
              <span style="font-size:20px;line-height:1;">◀</span>
              <span style="font-size:9px;letter-spacing:0.06em;">LEFT</span>
            </div>
            <div id="tc-right" class="touch-btn steer-pad" role="button" aria-label="Steer Right">
              <span style="font-size:20px;line-height:1;">▶</span>
              <span style="font-size:9px;letter-spacing:0.06em;">RIGHT</span>
            </div>
          </div>
          <div class="touch-right">
            <button id="tc-brake" class="touch-btn brake" aria-label="Brake or Drift">
              <span style="font-size:12px;">DRIFT</span>
              <span style="font-size:9px;opacity:0.8;">BRAKE</span>
            </button>
            <button id="tc-gas" class="touch-btn gas" aria-label="Throttle">
              <span style="font-size:14px;letter-spacing:0.04em;">GAS</span>
            </button>
          </div>
        </div>
      `
          : `
        <div class="glass desktop-hint">
          <strong>WASD / Arrows</strong> Drive · <strong>Space</strong> Drift · <strong>C</strong> Camera · <strong>R</strong> Respawn
        </div>
      `
      }
    `;

    this.hudEls = {
      pos: this.stageContainer.querySelector<HTMLElement>('#hud-pos'),
      lap: this.stageContainer.querySelector<HTMLElement>('#hud-lap'),
      sectors: this.stageContainer.querySelector<HTMLElement>('#hud-sectors'),
      qualiTimer: this.stageContainer.querySelector<HTMLElement>('#hud-quali-timer'),
      timer: this.stageContainer.querySelector<HTMLElement>('#hud-timer'),
      bestLap: this.stageContainer.querySelector<HTMLElement>('#hud-best'),
      speed: this.stageContainer.querySelector<HTMLElement>('#hud-speed'),
      gearBadge: this.stageContainer.querySelector<HTMLElement>('#hud-gear-badge'),
      gearNum: this.stageContainer.querySelector<HTMLElement>('#hud-gear-num'),
      rpmFill: this.stageContainer.querySelector<HTMLElement>('#hud-rpm'),
      rpmText: this.stageContainer.querySelector<HTMLElement>('#hud-rpm-text'),
      driftBadge: this.stageContainer.querySelector<HTMLElement>('#hud-drift'),
      countdownBox: this.stageContainer.querySelector<HTMLElement>('#hud-countdown'),
      flashBox: this.stageContainer.querySelector<HTMLElement>('#hud-flash'),
      camToast: this.stageContainer.querySelector<HTMLElement>('#hud-cam-toast'),
      mirrorBezel: this.stageContainer.querySelector<HTMLElement>('#hud-mirror-bezel'),
      minimapCanvas: this.stageContainer.querySelector<HTMLCanvasElement>('#hud-minimap'),
      timingBody: this.stageContainer.querySelector<HTMLElement>('#hud-timing-body'),
      proxLeft: this.stageContainer.querySelector<HTMLElement>('#hud-prox-left'),
      proxCenter: this.stageContainer.querySelector<HTMLElement>('#hud-prox-center'),
      proxRight: this.stageContainer.querySelector<HTMLElement>('#hud-prox-right'),
    };

    this.bindMuteButton();
    this.bindFullscreenButton();
    this.bindChatButton();
    this.stageContainer.querySelector('#btn-lobby-leaderboard')?.addEventListener('click', () => {
      this.openLeaderboardModal('top_times');
    });
    this.stageContainer.querySelector('#btn-install-app')?.addEventListener('click', () => {
      void this.handleInstallClick();
    });
    this.stageContainer.querySelector('#btn-hud-mirror')?.addEventListener('click', () => {
      this.mirrorEnabled = this.actions.onToggleMirror();
      const btn = this.stageContainer.querySelector('#btn-hud-mirror');
      btn?.classList.toggle('muted', !this.mirrorEnabled);
      if (this.hudEls.mirrorBezel) {
        this.hudEls.mirrorBezel.style.display = this.mirrorEnabled ? 'block' : 'none';
      }
    });
    this.stageContainer.querySelector('#btn-tower-toggle')?.addEventListener('click', () => {
      this.towerCollapsed = !this.towerCollapsed;
      const tower = this.stageContainer.querySelector('#hud-timing-tower');
      const chev = this.stageContainer.querySelector('#tower-chevron');
      tower?.classList.toggle('collapsed', this.towerCollapsed);
      if (chev) chev.textContent = this.towerCollapsed ? '▸' : '▾';
      this.lastTowerKey = '';
    });
    this.stageContainer.querySelector('#btn-quali-skip')?.addEventListener('click', () => {
      this.actions.onHostFinishQuali();
    });
    this.stageContainer.querySelector('#btn-hud-camera')?.addEventListener('click', () => {
      this.actions.onCycleCamera();
    });
    this.stageContainer.querySelector('#btn-hud-respawn')?.addEventListener('click', () => {
      this.actions.onRespawn();
    });
    this.stageContainer.querySelector('#btn-hud-exit')?.addEventListener('click', () => {
      this.actions.onReturnLobby();
    });

    if (this.touchMode) {
      // Continuous Thumb-Slide Steering Zone: tap either side OR slide thumb smoothly across LEFT <-> RIGHT
      const steerZone = this.stageContainer.querySelector<HTMLElement>('#tc-steer-zone');
      const leftPad = this.stageContainer.querySelector<HTMLElement>('#tc-left');
      const rightPad = this.stageContainer.querySelector<HTMLElement>('#tc-right');
      let activeSteerPointerId: number | null = null;

      const applySteerAtClientX = (clientX: number) => {
        if (!steerZone) return;
        const rect = steerZone.getBoundingClientRect();
        const centerX = rect.left + rect.width * 0.5;
        const goLeft = clientX < centerX;
        leftPad?.classList.toggle('pressed', goLeft);
        rightPad?.classList.toggle('pressed', !goLeft);
        this.actions.onTouchInput('left', goLeft);
        this.actions.onTouchInput('right', !goLeft);
      };

      const releaseSteer = () => {
        activeSteerPointerId = null;
        leftPad?.classList.remove('pressed');
        rightPad?.classList.remove('pressed');
        this.actions.onTouchInput('left', false);
        this.actions.onTouchInput('right', false);
      };

      if (steerZone) {
        steerZone.addEventListener('pointerdown', (e: PointerEvent) => {
          e.preventDefault();
          activeSteerPointerId = e.pointerId;
          try {
            steerZone.setPointerCapture(e.pointerId);
          } catch {
            // Ignore capture errors on older WebKit
          }
          applySteerAtClientX(e.clientX);
        });
        steerZone.addEventListener('pointermove', (e: PointerEvent) => {
          if (activeSteerPointerId === null || e.pointerId !== activeSteerPointerId) return;
          e.preventDefault();
          applySteerAtClientX(e.clientX);
        });
        const onSteerEnd = (e: PointerEvent) => {
          if (activeSteerPointerId !== null && e.pointerId === activeSteerPointerId) {
            e.preventDefault();
            releaseSteer();
          }
        };
        steerZone.addEventListener('pointerup', onSteerEnd);
        steerZone.addEventListener('pointercancel', onSteerEnd);
        steerZone.addEventListener('lostpointercapture', () => {
          if (activeSteerPointerId !== null) releaseSteer();
        });
      }

      // Instant pointerdown GAS & DRIFT/BRAKE pedals with pointer capture for reliable multi-touch
      const bindPedal = (id: string, control: 'gas' | 'brake') => {
        const el = this.stageContainer.querySelector<HTMLElement>(`#${id}`);
        if (!el) return;
        let activeId: number | null = null;
        el.addEventListener('pointerdown', (e: PointerEvent) => {
          e.preventDefault();
          activeId = e.pointerId;
          try {
            el.setPointerCapture(e.pointerId);
          } catch {
            // Ignore capture errors
          }
          el.classList.add('pressed');
          this.actions.onTouchInput(control, true);
        });
        const onEnd = (e: PointerEvent) => {
          if (activeId !== null && e.pointerId === activeId) {
            e.preventDefault();
            activeId = null;
            el.classList.remove('pressed');
            this.actions.onTouchInput(control, false);
          }
        };
        el.addEventListener('pointerup', onEnd);
        el.addEventListener('pointercancel', onEnd);
        el.addEventListener('lostpointercapture', () => {
          if (activeId !== null) {
            activeId = null;
            el.classList.remove('pressed');
            this.actions.onTouchInput(control, false);
          }
        });
      };
      bindPedal('tc-gas', 'gas');
      bindPedal('tc-brake', 'brake');
    }
  }

  private renderQualiResults(): void {
    const me = this.players.find((p) => p.id === this.localId);
    const isHost = this.isSolo || (me?.isHost ?? true);

    this.stageContainer.innerHTML = `
      <div class="podium-wrap">
        <div class="glass-strong quali-modal">
          <div class="livery-stripe"></div>
          <div class="quali-modal-head">
            <div>
              <div class="brand-pill">QUALIFYING CLASSIFICATION · STARTING GRID</div>
              <h1 class="quali-modal-title">STARTING GRID</h1>
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              ${this.syncBadgeHtml()}
              <span id="quali-countdown-sec" class="badge badge-blue mono" style="font-size:12px;padding:6px 11px;">
                Grid in ${this.qualiResultsSecondsLeft}s
              </span>
              ${this.chatButtonHtml()}
              ${this.muteButtonHtml()}
            </div>
          </div>

          <div class="quali-list">
            ${this.qualiStandings
              .map((s) => {
                const lapText = s.bestLapMs > 0 ? formatTimeMs(s.bestLapMs) : 'NO TIME';
                const deltaText =
                  s.position === 1
                    ? s.bestLapMs > 0
                      ? 'POLE'
                      : 'P1'
                    : s.bestLapMs > 0 && s.deltaToPoleMs > 0
                      ? `+${(s.deltaToPoleMs / 1000).toFixed(2)}s`
                      : s.bestLapMs > 0
                        ? '+0.00s'
                        : '--';
                return `
                <div class="quali-row ${s.isLocal ? 'quali-row-me' : ''} ${s.position === 1 ? 'quali-row-pole' : ''}">
                  <span class="quali-pos mono">P${s.position}</span>
                  <span class="quali-bar" style="background:${escapeHtml(s.color)}"></span>
                  <span class="quali-driver">
                    <strong>${escapeHtml(s.name)}</strong>
                    ${s.isLocal ? '<span class="badge badge-blue" style="margin-left:6px;">YOU</span>' : ''}
                  </span>
                  <span class="quali-time mono">${lapText}</span>
                  <span class="quali-delta mono ${s.position === 1 ? 'quali-pole-tag' : ''}">${deltaText}</span>
                </div>`;
              })
              .join('')}
          </div>

          <div style="display:flex;justify-content:flex-end;gap:10px;align-items:center;">
            ${
              isHost
                ? `<button id="btn-quali-to-grid" class="btn btn-primary">To Grid →</button>`
                : `<span style="font-size:12.5px;font-weight:700;color:#475569;">Forming starting grid...</span>`
            }
          </div>
        </div>
      </div>
    `;

    this.bindMuteButton();
    this.bindChatButton();
    this.stageContainer.querySelector('#btn-quali-to-grid')?.addEventListener('click', () => {
      this.actions.onHostToGrid();
    });
  }

  private podiumSubmitBadgeHtml(): string {
    const st = this.leaderboardSubmitState;
    if (!st) return '';
    if (st.status === 'saving') {
      return `<span class="badge badge-blue podium-save-badge">Saving to Global Leaderboard...</span>`;
    }
    if (st.status === 'personal_best') {
      const rankTxt = st.globalRank ? ` · Global #${st.globalRank}` : '';
      return `<span class="badge badge-gold podium-save-badge">★ New Personal Best!${rankTxt}</span>`;
    }
    if (st.status === 'saved') {
      const rankTxt = st.globalRank ? ` · Global #${st.globalRank}` : '';
      return `<span class="badge badge-green podium-save-badge">✓ Saved to Global Leaderboard${rankTxt}</span>`;
    }
    if (st.status === 'solo') {
      return `<span class="badge badge-muted podium-save-badge">Solo Practice · Not Ranked Globally</span>`;
    }
    return `<span class="badge badge-muted podium-save-badge">Offline · Global Leaderboard Unavailable</span>`;
  }

  private renderPodium(): void {
    const myRes = this.roomResults.find((r) => r.isLocal);
    const me = this.players.find((p) => p.id === this.localId);
    const isHost = this.isSolo || (me?.isHost ?? true);

    this.stageContainer.innerHTML = `
      <div class="podium-wrap">
        <div class="glass-strong podium-modal">
          <div class="livery-stripe"></div>
          <div class="podium-head">
            <div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <div class="brand-pill">Checkered Flag · 3 Laps Complete</div>
                ${this.podiumSubmitBadgeHtml()}
              </div>
              <h1 class="podium-title">
                ${myRes ? `Finished ${ordinal(myRes.position)} · +${myRes.points} Championship Pts` : 'Race Finished'}
              </h1>
            </div>
            <div style="display:flex;gap:8px;align-items:center;">
              ${this.syncBadgeHtml()}
              <button id="btn-podium-global-lb" class="btn btn-secondary podium-lb-btn">
                <span aria-hidden="true">🏆</span>
                <span>Global Leaderboard</span>
              </button>
              ${this.chatButtonHtml()}
              ${this.muteButtonHtml()}
            </div>
          </div>

          <div class="panel-section podium-results-panel">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
              <h3 style="font-size:15px;font-weight:800;">
                ${this.isSolo ? 'Solo Session Results' : `Room Podium (${escapeHtml(this.roomCode)})`}
              </h3>
              <span style="font-size:11px;color:#64748b;font-weight:700;">1st 25 · 2nd 18 · 3rd 15 · +5 FL</span>
            </div>
            <div class="glb-table-wrap">
              <table class="lb-table">
                <thead>
                  <tr>
                    <th>Pos</th>
                    <th>Driver</th>
                    <th>Total</th>
                    <th>Best Lap</th>
                    <th>Pts</th>
                  </tr>
                </thead>
                <tbody>
                  ${this.roomResults
                    .map(
                      (r) => `
                    <tr class="${r.isLocal ? 'lb-row-me' : ''}">
                      <td class="mono" style="font-weight:900;">${formatRankBadge(r.position)}</td>
                      <td>
                        <span style="display:inline-flex;align-items:center;gap:6px;">
                          <span class="player-dot" style="background:${escapeHtml(r.color)}"></span>
                          <span>${escapeHtml(r.name)}</span>
                          ${r.gotFastestLap ? '<span class="badge badge-green">FL +5</span>' : ''}
                        </span>
                      </td>
                      <td class="mono">${r.finished ? formatShortRaceTimeMs(r.totalTimeMs) : 'Racing'}</td>
                      <td class="mono">${formatShortRaceTimeMs(r.bestLapMs)}</td>
                      <td class="mono" style="color:#0e5fd8;font-weight:900;">+${r.points}</td>
                    </tr>`
                    )
                    .join('')}
                </tbody>
              </table>
            </div>
          </div>

          <div class="podium-footer">
            <button id="btn-podium-lobby" class="btn btn-secondary">Return to Lobby</button>
            ${
              isHost
                ? `<button id="btn-podium-rematch" class="btn btn-primary">Tune &amp; Race Again →</button>`
                : `<button class="btn btn-secondary" disabled>Waiting for Host...</button>`
            }
          </div>
        </div>
      </div>
    `;

    this.bindMuteButton();
    this.bindChatButton();

    this.stageContainer.querySelector('#btn-podium-global-lb')?.addEventListener('click', () => {
      this.openLeaderboardModal('top_times');
    });
    this.stageContainer.querySelector('#btn-podium-lobby')?.addEventListener('click', () => {
      this.actions.onReturnLobby();
    });
    this.stageContainer.querySelector('#btn-podium-rematch')?.addEventListener('click', () => {
      this.actions.onRematchGarage();
    });
  }
}
