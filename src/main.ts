import './styles.css';
import {
  GARAGE_DURATION_SEC,
  KART_COLOR_PRESETS,
  QUALI_DURATION_SEC,
  QUALI_RESULTS_DELAY_SEC,
  type AuthoritativeRoomState,
  type GamePhase,
  type SessionFormat,
  type TuningConfig,
} from './types';
import { DEFAULT_TUNING } from './game/tuning';
import { loadAllAssets } from './game/assets';
import { RaceEngine } from './game/raceEngine';
import { generateRoomCode, MultiplayerManager, saveActiveSession } from './net/multiplayer';
import { isSupabaseConfigured } from './net/supabase';
import {
  DEFAULT_TRACK_NAME,
  fetchFastestOnlineLaps,
  fetchOnlineWinners,
  fetchTopOnlineRaceTimes,
  resetOnlineRaceSubmissionGuard,
  submitOnlineRaceResult,
} from './net/leaderboard';
import { AppUI } from './ui/appUI';

const COUNTDOWN_DURATION_MS = 3200;

async function bootstrap(): Promise<void> {
  const canvasRoot = document.getElementById('canvas-root');
  const uiRoot = document.getElementById('ui-root');
  if (!canvasRoot || !uiRoot) {
    throw new Error('Missing #canvas-root or #ui-root mount elements.');
  }

  // Check URL ?room=XXXX invite link
  const params = new URLSearchParams(window.location.search);
  const urlRoom = (params.get('room') ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);

  let currentPhase: GamePhase = 'lobby';
  let currentFormat: SessionFormat = 'quali_race';
  let currentName =
    localStorage.getItem('pocket_gp_driver_name') || `Driver${Math.floor(10 + Math.random() * 89)}`;
  let currentColor: string = localStorage.getItem('pocket_gp_kart_color') || KART_COLOR_PRESETS[0].hex;
  let currentTuning: TuningConfig = { ...DEFAULT_TUNING };

  let garageEndsAt = 0;
  let qualiEndsAt = 0;
  let qualiResultsEndsAt = 0;
  let garageTimerHandle: number | null = null;
  let qualiTimerHandle: number | null = null;
  let qualiResultsTimerHandle: number | null = null;
  let lockedGridOrder: string[] = [];
  let currentRaceSessionId = '';
  let lastAppliedGarageVersion = -1;
  let isTransitioningPhase = false;
  let engine: RaceEngine | null = null;

  const stopAllPhaseTimers = () => {
    if (garageTimerHandle !== null) {
      window.clearInterval(garageTimerHandle);
      garageTimerHandle = null;
    }
    if (qualiTimerHandle !== null) {
      window.clearInterval(qualiTimerHandle);
      qualiTimerHandle = null;
    }
    if (qualiResultsTimerHandle !== null) {
      window.clearInterval(qualiResultsTimerHandle);
      qualiResultsTimerHandle = null;
    }
  };

  const persistSession = () => {
    const snap = engine?.getRaceSessionSnapshot();
    saveActiveSession({
      playerId: mp.localId,
      roomCode: mp.roomCode,
      isSolo: mp.isSolo,
      name: currentName,
      color: currentColor,
      tuning: currentTuning,
      phase: currentPhase,
      lap: snap?.lap,
      nextCpIndex: snap?.nextCpIndex,
      pos: snap?.pos,
      yaw: snap?.yaw,
      updatedAt: Date.now(),
    });
  };

  // Persist active session cleanly whenever app backgrounds on mobile
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      persistSession();
    }
  });

  const syncReadyUiState = () => {
    const summary = mp.getReadySummary();
    ui.setState({
      players: mp.players,
      localId: mp.localId,
      readyCount: summary.ready,
      activePlayerCount: summary.total,
    });
  };

  const startGarageTimer = (endsAt: number) => {
    stopAllPhaseTimers();
    garageEndsAt = endsAt;
    garageTimerHandle = window.setInterval(() => {
      if (currentPhase !== 'garage') {
        stopAllPhaseTimers();
        return;
      }
      const rem = Math.max(0, Math.ceil((garageEndsAt - Date.now()) / 1000));
      ui.updateGarageTimer(rem);
      if (rem <= 0) {
        stopAllPhaseTimers();
        if (mp.isHost || mp.isSolo) {
          void startPostGarageSession();
        }
      }
    }, 250);
  };

  const startQualiTimer = (endsAt: number) => {
    stopAllPhaseTimers();
    qualiEndsAt = endsAt;
    qualiTimerHandle = window.setInterval(() => {
      if (currentPhase !== 'qualifying') {
        stopAllPhaseTimers();
        return;
      }
      const timeExpired = Date.now() >= qualiEndsAt;
      const allDone = engine?.haveAllDriversFinishedQuali() ?? false;
      if ((timeExpired || allDone) && (mp.isHost || mp.isSolo)) {
        void finishQualifyingNow();
      }
    }, 300);
  };

  const startQualiResultsTimer = (endsAt: number) => {
    stopAllPhaseTimers();
    qualiResultsEndsAt = endsAt;
    qualiResultsTimerHandle = window.setInterval(() => {
      if (currentPhase !== 'quali_results') {
        stopAllPhaseTimers();
        return;
      }
      const rem = Math.max(0, Math.ceil((qualiResultsEndsAt - Date.now()) / 1000));
      ui.updateQualiResultsTimer(rem);
      if (rem <= 0) {
        stopAllPhaseTimers();
        if (mp.isHost || mp.isSolo) {
          void startRaceNow(lockedGridOrder);
        }
      }
    }, 250);
  };

  const enterGarage = (endsAt: number, phaseVersion = mp.authoritativeState.phaseVersion) => {
    currentPhase = 'garage';
    const isFreshGarage = phaseVersion !== lastAppliedGarageVersion;
    lastAppliedGarageVersion = phaseVersion;

    // Reset local ready state cleanly on every new Garage phase so rematch ready checks never misfire
    if (isFreshGarage && mp.localPlayer.ready) {
      void mp.updateLocalMeta({ ready: false });
    }

    const leftSec = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
    engine?.setTuning(currentTuning);
    engine?.setPhase('garage', mp.localPlayer.spawnIndex);
    const summary = mp.getReadySummary();
    ui.setState({
      phase: 'garage',
      sessionFormat: currentFormat,
      garageSecondsLeft: leftSec,
      players: mp.players,
      readyCount: summary.ready,
      activePlayerCount: summary.total,
      leaderboardSubmitState: null,
    });
    persistSession();
    startGarageTimer(endsAt);
  };

  const enterQualifying = (endsAt: number) => {
    currentPhase = 'qualifying';
    lockedGridOrder = [];
    mp.clearGridOrder();
    engine?.setTuning(currentTuning);
    engine?.setPhase('qualifying', mp.localPlayer.spawnIndex, endsAt);
    engine?.syncLobbyPlayers(mp.players);
    ui.setState({ phase: 'qualifying', sessionFormat: currentFormat });
    persistSession();
    startQualiTimer(endsAt);
  };

  const enterQualiResults = (gridOrder: string[], resultsEndsAt: number) => {
    currentPhase = 'quali_results';
    lockedGridOrder = gridOrder;
    if (gridOrder.length > 0) {
      mp.applyGridOrder(gridOrder);
    }

    const rawStandings = engine?.getQualiStandings() ?? [];
    const byId = new Map(rawStandings.map((s) => [s.playerId, s]));
    const orderedStandings =
      gridOrder.length > 0
        ? gridOrder
            .map((id) => byId.get(id))
            .filter((s): s is NonNullable<typeof s> => Boolean(s))
        : rawStandings;
    for (const s of rawStandings) {
      if (!orderedStandings.some((o) => o.playerId === s.playerId)) {
        orderedStandings.push(s);
      }
    }
    const poleMs = orderedStandings[0]?.bestLapMs ?? 0;
    orderedStandings.forEach((s, idx) => {
      s.position = idx + 1;
      s.deltaToPoleMs = poleMs > 0 && s.bestLapMs > 0 ? Math.max(0, s.bestLapMs - poleMs) : 0;
    });

    const secLeft = Math.max(0, Math.ceil((resultsEndsAt - Date.now()) / 1000));
    engine?.setPhase('quali_results');
    ui.setState({
      phase: 'quali_results',
      qualiStandings: orderedStandings,
      qualiResultsSecondsLeft: secLeft,
      players: mp.players,
    });
    persistSession();
    startQualiResultsTimer(resultsEndsAt);
  };

  const enterCountdown = (gridOrder?: string[], countdownSec = 3.2, raceSessionId?: string) => {
    stopAllPhaseTimers();
    if (gridOrder && gridOrder.length > 0) {
      lockedGridOrder = gridOrder;
      mp.applyGridOrder(gridOrder);
    }
    currentPhase = 'countdown';
    currentRaceSessionId =
      raceSessionId || `${mp.roomCode}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    resetOnlineRaceSubmissionGuard();
    engine?.setTuning(currentTuning);
    engine?.setPhase('countdown', mp.localPlayer.spawnIndex, countdownSec);
    engine?.syncLobbyPlayers(mp.players);
    ui.setState({ phase: 'countdown', players: mp.players, leaderboardSubmitState: null });
    persistSession();
  };

  /**
   * Force Catch-Up directly into live Racing when a client was stuck in Garage/Lobby/Qualifying
   * while the host had already moved into active racing.
   */
  const enterRacingCatchUp = (
    gridOrder: string[] | undefined,
    phaseStartedAt: number,
    raceSessionId?: string
  ) => {
    stopAllPhaseTimers();
    if (gridOrder && gridOrder.length > 0) {
      lockedGridOrder = gridOrder;
      mp.applyGridOrder(gridOrder);
    }
    currentPhase = 'racing';
    currentRaceSessionId =
      raceSessionId || `${mp.roomCode}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    resetOnlineRaceSubmissionGuard();
    engine?.setTuning(currentTuning);
    engine?.setPhase('racing', mp.localPlayer.spawnIndex, phaseStartedAt);
    engine?.syncLobbyPlayers(mp.players);
    ui.setState({ phase: 'racing', players: mp.players, leaderboardSubmitState: null });
    persistSession();
  };

  const enterResultsCatchUp = () => {
    stopAllPhaseTimers();
    currentPhase = 'podium';
    engine?.setPhase('podium');
    ui.setState({
      phase: 'podium',
      roomResults: engine?.getLiveResults() ?? [],
      players: mp.players,
    });
    persistSession();
  };

  const enterLobbyScreen = () => {
    stopAllPhaseTimers();
    currentPhase = 'lobby';
    engine?.setPhase('lobby');
    ui.setState({
      phase: 'lobby',
      inRoom: !mp.isSolo,
      isSolo: mp.isSolo,
      roomCode: mp.roomCode,
      sessionFormat: currentFormat,
      players: mp.players,
    });
    persistSession();
  };

  const finishQualifyingNow = async () => {
    if (currentPhase !== 'qualifying' || isTransitioningPhase) return;
    isTransitioningPhase = true;
    try {
      stopAllPhaseTimers();
      const standings = engine?.getQualiStandings() ?? [];
      const gridOrder = standings.map((s) => s.playerId);
      const resultsEndsAt = Date.now() + QUALI_RESULTS_DELAY_SEC * 1000;
      await mp.publishAuthoritativePhase({
        phase: 'grid',
        gridStage: 'quali_results',
        countdownEndAt: resultsEndsAt,
        sessionFormat: currentFormat,
        gridOrder,
      });
      enterQualiResults(gridOrder, resultsEndsAt);
    } finally {
      isTransitioningPhase = false;
    }
  };

  const startRaceNow = async (gridOrder?: string[]) => {
    if (isTransitioningPhase) return;
    isTransitioningPhase = true;
    try {
      const raceSessionId = `${mp.roomCode}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const countdownEndAt = Date.now() + COUNTDOWN_DURATION_MS;
      const finalGrid =
        gridOrder && gridOrder.length > 0 ? gridOrder : mp.players.map((p) => p.id);
      await mp.publishAuthoritativePhase({
        phase: 'grid',
        gridStage: 'countdown',
        countdownEndAt,
        sessionFormat: currentFormat,
        gridOrder: finalGrid,
        raceSessionId,
      });
      enterCountdown(finalGrid, COUNTDOWN_DURATION_MS / 1000, raceSessionId);
    } finally {
      isTransitioningPhase = false;
    }
  };

  const startPostGarageSession = async () => {
    if (currentPhase !== 'garage' || isTransitioningPhase) return;
    if (currentFormat === 'quali_race') {
      isTransitioningPhase = true;
      try {
        const endsAt = Date.now() + QUALI_DURATION_SEC * 1000;
        await mp.publishAuthoritativePhase({
          phase: 'qualifying',
          countdownEndAt: endsAt,
          sessionFormat: currentFormat,
          gridOrder: [],
        });
        enterQualifying(endsAt);
      } finally {
        isTransitioningPhase = false;
      }
    } else {
      await startRaceNow(mp.players.map((p) => p.id));
    }
  };

  /**
   * Zero Left-Behind Force Catch-Up:
   * Whenever local screen diverges from authoritative room_state_sync or Host Presence phase,
   * immediately transition local client into the active phase using their current tuning setup
   * and place them cleanly on their assigned grid/track slot.
   */
  const reconcileAuthoritativeState = (state: AuthoritativeRoomState, isNewVersion: boolean) => {
    if (mp.isSolo) return;

    if (state.sessionFormat && state.sessionFormat !== currentFormat) {
      currentFormat = state.sessionFormat;
    }

    if (state.phase === 'lobby') {
      if (currentPhase !== 'lobby') {
        enterLobbyScreen();
      } else {
        ui.setState({ sessionFormat: currentFormat, players: mp.players });
      }
      return;
    }

    if (state.phase === 'garage') {
      const targetEnd =
        state.countdownEndAt > 0 ? state.countdownEndAt : Date.now() + GARAGE_DURATION_SEC * 1000;
      if (currentPhase !== 'garage' || isNewVersion) {
        enterGarage(targetEnd, state.phaseVersion);
      } else {
        // Keep shared countdownEndAt tightly synced across devices
        garageEndsAt = targetEnd;
      }
      return;
    }

    if (state.phase === 'qualifying') {
      const targetEnd =
        state.countdownEndAt > 0 ? state.countdownEndAt : Date.now() + QUALI_DURATION_SEC * 1000;
      if (currentPhase !== 'qualifying' || isNewVersion) {
        enterQualifying(targetEnd);
      } else {
        qualiEndsAt = targetEnd;
      }
      return;
    }

    if (state.phase === 'grid') {
      if (state.gridStage === 'quali_results') {
        const targetEnd =
          state.countdownEndAt > 0
            ? state.countdownEndAt
            : Date.now() + QUALI_RESULTS_DELAY_SEC * 1000;
        if (currentPhase !== 'quali_results' || isNewVersion) {
          enterQualiResults(state.gridOrder, targetEnd);
        } else {
          qualiResultsEndsAt = targetEnd;
        }
      } else {
        // Grid countdown stage -> sync remaining seconds or jump straight into live racing if already GO!
        const remSec =
          state.countdownEndAt > 0
            ? (state.countdownEndAt - Date.now()) / 1000
            : COUNTDOWN_DURATION_MS / 1000;
        if (remSec <= 0.35) {
          if (currentPhase !== 'racing' && currentPhase !== 'podium') {
            enterRacingCatchUp(
              state.gridOrder,
              state.countdownEndAt || state.phaseStartedAt,
              state.raceSessionId
            );
          }
        } else if (currentPhase !== 'countdown' || isNewVersion) {
          enterCountdown(state.gridOrder, remSec, state.raceSessionId);
        }
      }
      return;
    }

    if (state.phase === 'racing') {
      // Never pull a player who already crossed the finish line back into racing on heartbeat
      if (currentPhase === 'podium' && !isNewVersion) return;
      if (currentPhase !== 'racing' || isNewVersion) {
        enterRacingCatchUp(state.gridOrder, state.phaseStartedAt, state.raceSessionId);
      }
      return;
    }

    if (state.phase === 'results') {
      if (currentPhase !== 'podium') {
        enterResultsCatchUp();
      }
    }
  };

  const checkGarageAllReadyStart = () => {
    if (currentPhase !== 'garage' || mp.isSolo || !mp.isHost) return;
    const summary = mp.getReadySummary();
    if (summary.total > 0 && summary.allReady) {
      void startPostGarageSession();
    }
  };

  const mp = new MultiplayerManager({
    onPlayersChange: (players) => {
      engine?.syncLobbyPlayers(players);
      syncReadyUiState();
      checkGarageAllReadyStart();
    },
    onPlayerRemoved: (playerId) => {
      engine?.removeRemotePlayer(playerId);
      if (currentPhase === 'podium' && engine) {
        ui.setState({ roomResults: engine.getLiveResults() });
      }
    },
    onRoomStateSync: (state, isNewVersion) => {
      reconcileAuthoritativeState(state, isNewVersion);
    },
    onHostFailover: (state) => {
      // New deterministic host seamlessly takes over active phase timers & ready checks!
      if (currentPhase === 'garage') {
        const end = state.countdownEndAt > 0 ? state.countdownEndAt : Date.now() + 15_000;
        startGarageTimer(end);
        checkGarageAllReadyStart();
      } else if (currentPhase === 'qualifying') {
        const end = state.countdownEndAt > 0 ? state.countdownEndAt : Date.now() + 20_000;
        startQualiTimer(end);
      } else if (currentPhase === 'quali_results') {
        const end = state.countdownEndAt > 0 ? state.countdownEndAt : Date.now() + 4_000;
        startQualiResultsTimer(end);
      }
      syncReadyUiState();
    },
    onTelemetry: (pkt) => {
      engine?.ingestRemoteTelemetry(pkt);
    },
    onQualiLap: (payload) => {
      engine?.recordRemoteQualiLap(payload);
      if (
        currentPhase === 'qualifying' &&
        (mp.isHost || mp.isSolo) &&
        engine?.haveAllDriversFinishedQuali()
      ) {
        void finishQualifyingNow();
      }
    },
    onRemoteFinish: (payload) => {
      engine?.recordRemoteFinish(payload);
      if (currentPhase === 'podium' && engine) {
        ui.setState({ roomResults: engine.getLiveResults() });
      }
      if (
        !mp.isSolo &&
        mp.isHost &&
        engine &&
        engine.haveAllActiveRacersFinished(mp.getActivePlayers().map((p) => p.id))
      ) {
        void mp.publishAuthoritativePhase({
          phase: 'results',
          sessionFormat: currentFormat,
          gridOrder: lockedGridOrder,
          raceSessionId: currentRaceSessionId,
        });
      }
    },
    onChatMessage: (msg) => {
      ui.addChatMessage(msg);
    },
    onRoomToast: (evt) => {
      ui.showRoomToast(evt);
      engine?.sound.playNotificationChime(evt.type);
    },
    onStatusChange: (syncState, detail) => {
      ui.setState({
        syncState,
        connectionStatus: detail ?? '',
      });
    },
  });

  const ui = new AppUI(
    uiRoot,
    {
      onNameChange: (name) => {
        currentName = name.trim() || 'Driver';
        localStorage.setItem('pocket_gp_driver_name', currentName);
        engine?.setLocalIdentity(mp.localId, currentName, currentColor);
        void mp.updateLocalMeta({ name: currentName });
      },
      onColorChange: (hex) => {
        currentColor = hex;
        localStorage.setItem('pocket_gp_kart_color', hex);
        engine?.setLocalIdentity(mp.localId, currentName, currentColor);
        void mp.updateLocalMeta({ color: hex });
      },
      onSessionFormatChange: (fmt) => {
        currentFormat = fmt;
        ui.setState({ sessionFormat: fmt });
        void mp.updateAuthoritativeFormat(fmt);
      },
      onCreateRoom: async () => {
        engine?.sound.unlock();
        ui.clearChat();
        engine?.clearAllRemotes();
        engine?.resetSessionState(true);
        currentFormat = 'quali_race';
        const code = generateRoomCode();
        const ok = await mp.joinOrCreateRoom(code, currentName, currentColor, true);
        if (ok) {
          const url = new URL(window.location.href);
          url.searchParams.set('room', mp.roomCode);
          window.history.replaceState({}, '', url.toString());
          ui.setState({
            inRoom: true,
            isSolo: false,
            roomCode: mp.roomCode,
            players: mp.players,
            sessionFormat: currentFormat,
          });
          persistSession();
        }
      },
      onJoinRoom: async (code) => {
        engine?.sound.unlock();
        ui.clearChat();
        engine?.clearAllRemotes();
        engine?.resetSessionState(true);
        const ok = await mp.joinOrCreateRoom(code, currentName, currentColor, false);
        if (ok) {
          const url = new URL(window.location.href);
          url.searchParams.set('room', mp.roomCode);
          window.history.replaceState({}, '', url.toString());
          ui.setState({ inRoom: true, isSolo: false, roomCode: mp.roomCode, players: mp.players });
          persistSession();
        }
      },
      onStartSolo: () => {
        engine?.sound.unlock();
        ui.clearChat();
        engine?.clearAllRemotes();
        engine?.resetSessionState(true);
        resetOnlineRaceSubmissionGuard();
        mp.startSolo(currentName, currentColor);
        engine?.setLocalIdentity(mp.localId, currentName, currentColor);
        ui.setState({ inRoom: false, isSolo: true, roomCode: 'SOLO', players: mp.players });
        enterGarage(Date.now() + GARAGE_DURATION_SEC * 1000);
      },
      onLeaveRoom: async () => {
        stopAllPhaseTimers();
        ui.clearChat();
        engine?.clearAllRemotes();
        engine?.resetSessionState(true);
        resetOnlineRaceSubmissionGuard();
        await mp.leaveRoom(true);
        mp.startSolo(currentName, currentColor);
        const url = new URL(window.location.href);
        url.searchParams.delete('room');
        window.history.replaceState({}, '', url.toString());
        enterLobbyScreen();
      },
      onHostStartGarage: async () => {
        engine?.sound.unlock();
        mp.clearGridOrder();
        resetOnlineRaceSubmissionGuard();
        const endsAt = Date.now() + GARAGE_DURATION_SEC * 1000;
        await mp.updateLocalMeta({ ready: false });
        const st = await mp.publishAuthoritativePhase({
          phase: 'garage',
          countdownEndAt: endsAt,
          sessionFormat: currentFormat,
          gridOrder: [],
        });
        enterGarage(endsAt, st.phaseVersion);
      },
      onTuningChange: (tuning) => {
        currentTuning = { ...tuning };
        engine?.setTuning(currentTuning);
        void mp.updateLocalMeta({ tuning: currentTuning });
      },
      onToggleReady: () => {
        engine?.sound.unlock();
        void mp.updateLocalMeta({ ready: !mp.localPlayer.ready });
      },
      onHostSkipGarage: () => {
        engine?.sound.unlock();
        void startPostGarageSession();
      },
      onHostFinishQuali: () => {
        engine?.sound.unlock();
        void finishQualifyingNow();
      },
      onHostToGrid: () => {
        engine?.sound.unlock();
        void startRaceNow(lockedGridOrder);
      },
      onRespawn: () => {
        engine?.triggerInstantRespawn();
      },
      onCycleCamera: () => {
        engine?.cycleCameraMode();
      },
      onToggleMirror: () => {
        return engine ? engine.toggleMirror() : true;
      },
      onToggleMute: () => {
        engine?.sound.unlock();
        return engine ? engine.sound.toggleMute() : false;
      },
      onSendChat: (text) => {
        mp.sendChatMessage(text);
      },
      onTouchInput: (control, pressed) => {
        engine?.sound.unlock();
        engine?.input.setTouchControl(control, pressed);
      },
      onLoadTopTimes: () => fetchTopOnlineRaceTimes(25),
      onLoadWinners: () => fetchOnlineWinners(30),
      onLoadFastestLaps: () => fetchFastestOnlineLaps(25),
      onRematchGarage: async () => {
        engine?.sound.unlock();
        mp.clearGridOrder();
        resetOnlineRaceSubmissionGuard();
        const endsAt = Date.now() + GARAGE_DURATION_SEC * 1000;
        await mp.updateLocalMeta({ ready: false });
        const st = await mp.publishAuthoritativePhase({
          phase: 'garage',
          countdownEndAt: endsAt,
          sessionFormat: currentFormat,
          gridOrder: [],
        });
        enterGarage(endsAt, st.phaseVersion);
      },
      onReturnLobby: async () => {
        stopAllPhaseTimers();
        if (!mp.isSolo && mp.isHost) {
          mp.clearGridOrder();
          await mp.updateLocalMeta({ ready: false });
          await mp.publishAuthoritativePhase({
            phase: 'lobby',
            countdownEndAt: 0,
            sessionFormat: currentFormat,
            gridOrder: [],
          });
          enterLobbyScreen();
        } else if (!mp.isSolo && !mp.isHost) {
          // Non-host choosing Lobby exits the active room cleanly so catch-up doesn't pull them back
          ui.clearChat();
          engine?.clearAllRemotes();
          engine?.resetSessionState(true);
          resetOnlineRaceSubmissionGuard();
          await mp.leaveRoom(true);
          mp.startSolo(currentName, currentColor);
          const url = new URL(window.location.href);
          url.searchParams.delete('room');
          window.history.replaceState({}, '', url.toString());
          enterLobbyScreen();
        } else {
          enterLobbyScreen();
        }
      },
    },
    isSupabaseConfigured,
    urlRoom
  );

  // Load all 3 Draco-compressed .glb files in parallel
  try {
    const assets = await loadAllAssets((pct, label) => ui.setLoadingProgress(pct, label));
    ui.setMinimapTrack(assets.minimapTrack);

    engine = new RaceEngine(canvasRoot, assets, {
      onHudUpdate: (hud) => ui.updateHud(hud),
      onSendTelemetry: (pkt, isGarage) => mp.sendTelemetry(pkt, isGarage),
      isRemoteAllowed: (playerId) => mp.isPlayerActiveOrKnown(playerId),
      getMirrorBezelRect: () => ui.getMirrorBezelRect(),
      onCountdownGo: () => {
        currentPhase = 'racing';
        if (!mp.isSolo && mp.isHost) {
          void mp.publishAuthoritativePhase({
            phase: 'racing',
            phaseStartedAt: Date.now(),
            countdownEndAt: 0,
            sessionFormat: currentFormat,
            gridOrder: lockedGridOrder,
            raceSessionId: currentRaceSessionId,
          });
        }
      },
      onLocalQualiLap: (payload) => {
        void mp.broadcastQualiLap(payload);
        if (
          currentPhase === 'qualifying' &&
          (mp.isHost || mp.isSolo) &&
          engine?.haveAllDriversFinishedQuali()
        ) {
          void finishQualifyingNow();
        }
      },
      onLocalFinish: async ({ totalTimeMs, bestLapMs, topSpeedKmh, results }) => {
        currentPhase = 'podium';
        await mp.broadcastFinish({
          id: mp.localId,
          name: currentName,
          color: currentColor,
          totalTimeMs,
          bestLapMs,
        });

        if (
          !mp.isSolo &&
          mp.isHost &&
          engine &&
          engine.haveAllActiveRacersFinished(mp.getActivePlayers().map((p) => p.id))
        ) {
          void mp.publishAuthoritativePhase({
            phase: 'results',
            sessionFormat: currentFormat,
            gridOrder: lockedGridOrder,
            raceSessionId: currentRaceSessionId,
          });
        }

        const liveResults = engine?.getLiveResults() ?? results;
        const myRes = liveResults.find((r) => r.isLocal);

        ui.setState({
          phase: 'podium',
          roomResults: liveResults,
          leaderboardSubmitState: mp.isSolo ? { status: 'solo' } : { status: 'saving' },
        });

        if (!mp.isSolo && myRes) {
          const outcome = await submitOnlineRaceResult(
            {
              driver_name: currentName,
              livery_color: currentColor,
              room_code: mp.roomCode,
              track_name: DEFAULT_TRACK_NAME,
              finish_position: myRes.position,
              total_players: Math.max(liveResults.length, mp.players.length, 1),
              total_race_time_ms: Math.round(totalTimeMs),
              best_lap_ms: Math.round(bestLapMs),
              top_speed_kmh: Math.round(topSpeedKmh),
            },
            {
              isSolo: mp.isSolo,
              raceSessionId: currentRaceSessionId,
            }
          );

          if (outcome.submitted) {
            ui.setState({
              leaderboardSubmitState: {
                status: outcome.isPersonalBest ? 'personal_best' : 'saved',
                globalRank: outcome.globalRank ?? null,
              },
            });
          } else if (!outcome.duplicate && !outcome.skippedSolo) {
            ui.setState({
              leaderboardSubmitState: {
                status: 'offline',
                error: outcome.error,
              },
            });
          }
        }
      },
    });

    engine.setLocalIdentity(mp.localId, currentName, currentColor);
    engine.setTuning(currentTuning);

    ui.setState({
      phase: 'lobby',
      localId: mp.localId,
      playerName: currentName,
      kartColor: currentColor,
      tuning: currentTuning,
      players: mp.players,
    });
    ui.hideLoading();
  } catch (err) {
    console.error('[Pocket GP] Failed to initialize 3D assets:', err);
    ui.setLoadingProgress(
      100,
      `Error loading 3D models: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

void bootstrap();

// Register lightweight network-first Service Worker for Android/iOS PWA installability
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // Non-fatal in restricted or dev contexts
    });
  });
}
