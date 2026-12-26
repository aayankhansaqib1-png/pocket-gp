import './styles.css';
import {
  GARAGE_DURATION_SEC,
  KART_COLOR_PRESETS,
  QUALI_DURATION_SEC,
  QUALI_RESULTS_DELAY_SEC,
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
  let currentName = localStorage.getItem('pocket_gp_driver_name') || `Driver${Math.floor(10 + Math.random() * 89)}`;
  let currentColor: string = localStorage.getItem('pocket_gp_kart_color') || KART_COLOR_PRESETS[0].hex;
  let currentTuning: TuningConfig = { ...DEFAULT_TUNING };

  let garageEndsAt = 0;
  let garageTimerHandle: number | null = null;
  let qualiTimerHandle: number | null = null;
  let qualiResultsTimerHandle: number | null = null;
  let lockedGridOrder: string[] = [];
  let currentRaceSessionId = '';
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

  const enterGarage = (endsAt: number) => {
    currentPhase = 'garage';
    garageEndsAt = endsAt;
    stopAllPhaseTimers();

    const leftSec = Math.max(0, Math.ceil((garageEndsAt - Date.now()) / 1000));
    engine?.setPhase('garage', mp.localPlayer.spawnIndex);
    ui.setState({
      phase: 'garage',
      sessionFormat: currentFormat,
      garageSecondsLeft: leftSec,
      players: mp.players,
    });
    persistSession();

    garageTimerHandle = window.setInterval(() => {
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

  const enterQualifying = (endsAt: number) => {
    stopAllPhaseTimers();
    currentPhase = 'qualifying';
    lockedGridOrder = [];
    engine?.setTuning(currentTuning);
    engine?.setPhase('qualifying', mp.localPlayer.spawnIndex, endsAt);
    engine?.syncLobbyPlayers(mp.players);
    ui.setState({ phase: 'qualifying', sessionFormat: currentFormat });
    persistSession();

    qualiTimerHandle = window.setInterval(() => {
      if (currentPhase !== 'qualifying') {
        stopAllPhaseTimers();
        return;
      }
      const timeExpired = Date.now() >= endsAt;
      const allDone = engine?.haveAllDriversFinishedQuali() ?? false;
      if ((timeExpired || allDone) && (mp.isHost || mp.isSolo)) {
        void finishQualifyingNow();
      }
    }, 300);
  };

  const enterQualiResults = (gridOrder: string[], resultsEndsAt: number) => {
    stopAllPhaseTimers();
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
    // Include any local/remote players not in gridOrder defensively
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

    qualiResultsTimerHandle = window.setInterval(() => {
      if (currentPhase !== 'quali_results') {
        stopAllPhaseTimers();
        return;
      }
      const rem = Math.max(0, Math.ceil((resultsEndsAt - Date.now()) / 1000));
      ui.updateQualiResultsTimer(rem);
      if (rem <= 0) {
        stopAllPhaseTimers();
        if (mp.isHost || mp.isSolo) {
          void startRaceNow(lockedGridOrder);
        }
      }
    }, 250);
  };

  const enterCountdown = (gridOrder?: string[]) => {
    stopAllPhaseTimers();
    if (gridOrder && gridOrder.length > 0) {
      mp.applyGridOrder(gridOrder);
    }
    currentPhase = 'countdown';
    currentRaceSessionId = `${mp.roomCode}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    resetOnlineRaceSubmissionGuard();
    engine?.setTuning(currentTuning);
    engine?.setPhase('countdown', mp.localPlayer.spawnIndex);
    engine?.syncLobbyPlayers(mp.players);
    ui.setState({ phase: 'countdown', players: mp.players, leaderboardSubmitState: null });
    persistSession();
  };

  const finishQualifyingNow = async () => {
    if (currentPhase !== 'qualifying') return;
    stopAllPhaseTimers();
    const standings = engine?.getQualiStandings() ?? [];
    const gridOrder = standings.map((s) => s.playerId);
    const resultsEndsAt = Date.now() + QUALI_RESULTS_DELAY_SEC * 1000;
    await mp.broadcastPhaseChange({
      phase: 'quali_results',
      sessionFormat: currentFormat,
      gridOrder,
      qualiResultsEndsAt: resultsEndsAt,
    });
    enterQualiResults(gridOrder, resultsEndsAt);
  };

  const startRaceNow = async (gridOrder?: string[]) => {
    await mp.broadcastPhaseChange({
      phase: 'countdown',
      raceStartAt: Date.now(),
      sessionFormat: currentFormat,
      gridOrder,
    });
    enterCountdown(gridOrder);
  };

  const startPostGarageSession = async () => {
    if (currentFormat === 'quali_race') {
      const qualiEndsAt = Date.now() + QUALI_DURATION_SEC * 1000;
      await mp.broadcastPhaseChange({
        phase: 'qualifying',
        sessionFormat: currentFormat,
        qualiEndsAt,
      });
      enterQualifying(qualiEndsAt);
    } else {
      await startRaceNow();
    }
  };

  const mp = new MultiplayerManager({
    onPlayersChange: (players) => {
      engine?.syncLobbyPlayers(players);
      ui.setState({ players, localId: mp.localId });

      // In multiplayer garage, if everyone marks Ready, Host auto-starts Qualifying or Race!
      if (
        currentPhase === 'garage' &&
        !mp.isSolo &&
        mp.isHost &&
        players.length > 1 &&
        players.every((p) => p.ready)
      ) {
        void startPostGarageSession();
      }
    },
    onPhaseChange: (payload) => {
      if (payload.sessionFormat) {
        currentFormat = payload.sessionFormat;
      }
      if (payload.phase === 'garage') {
        enterGarage(payload.garageEndsAt ?? Date.now() + GARAGE_DURATION_SEC * 1000);
      } else if (payload.phase === 'qualifying') {
        enterQualifying(payload.qualiEndsAt ?? Date.now() + QUALI_DURATION_SEC * 1000);
      } else if (payload.phase === 'quali_results') {
        enterQualiResults(
          payload.gridOrder ?? [],
          payload.qualiResultsEndsAt ?? Date.now() + QUALI_RESULTS_DELAY_SEC * 1000
        );
      } else if (payload.phase === 'countdown') {
        enterCountdown(payload.gridOrder);
      } else if (payload.phase === 'lobby') {
        stopAllPhaseTimers();
        currentPhase = 'lobby';
        engine?.setPhase('lobby');
        ui.setState({ phase: 'lobby', sessionFormat: currentFormat });
      }
    },
    onTelemetry: (pkt) => {
      engine?.ingestRemoteTelemetry(pkt);
    },
    onQualiLap: (payload) => {
      engine?.recordRemoteQualiLap(payload);
      if (currentPhase === 'qualifying' && (mp.isHost || mp.isSolo) && engine?.haveAllDriversFinishedQuali()) {
        void finishQualifyingNow();
      }
    },
    onRemoteFinish: (payload) => {
      engine?.recordRemoteFinish(payload);
      if (currentPhase === 'podium' && engine) {
        ui.setState({ roomResults: engine.getLiveResults() });
      }
    },
    onChatMessage: (msg) => {
      ui.addChatMessage(msg);
    },
    onRoomToast: (evt) => {
      ui.showRoomToast(evt);
      engine?.sound.playNotificationChime(evt.type);
    },
    onStatusChange: (_status, detail) => {
      ui.setState({ connectionStatus: detail ?? '' });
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
      },
      onCreateRoom: async () => {
        engine?.sound.unlock();
        ui.clearChat();
        // Default to Qualifying + Race in multiplayer rooms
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
        mp.startSolo(currentName, currentColor);
        engine?.setLocalIdentity(mp.localId, currentName, currentColor);
        ui.setState({ inRoom: false, isSolo: true, roomCode: 'SOLO', players: mp.players });
        enterGarage(Date.now() + GARAGE_DURATION_SEC * 1000);
      },
      onLeaveRoom: async () => {
        stopAllPhaseTimers();
        ui.clearChat();
        await mp.leaveRoom(true);
        mp.startSolo(currentName, currentColor);
        const url = new URL(window.location.href);
        url.searchParams.delete('room');
        window.history.replaceState({}, '', url.toString());
        currentPhase = 'lobby';
        engine?.setPhase('lobby');
        ui.setState({ phase: 'lobby', inRoom: false, isSolo: true, roomCode: 'SOLO', players: mp.players });
        persistSession();
      },
      onHostStartGarage: async () => {
        engine?.sound.unlock();
        const endsAt = Date.now() + GARAGE_DURATION_SEC * 1000;
        await mp.updateLocalMeta({ ready: false });
        await mp.broadcastPhaseChange({ phase: 'garage', garageEndsAt: endsAt, sessionFormat: currentFormat });
        enterGarage(endsAt);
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
        const endsAt = Date.now() + GARAGE_DURATION_SEC * 1000;
        await mp.updateLocalMeta({ ready: false });
        await mp.broadcastPhaseChange({ phase: 'garage', garageEndsAt: endsAt, sessionFormat: currentFormat });
        enterGarage(endsAt);
      },
      onReturnLobby: () => {
        stopAllPhaseTimers();
        currentPhase = 'lobby';
        engine?.setPhase('lobby');
        ui.setState({
          phase: 'lobby',
          inRoom: !mp.isSolo,
          isSolo: mp.isSolo,
          roomCode: mp.roomCode,
          players: mp.players,
        });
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
      onSendTelemetry: (pkt) => mp.sendTelemetry(pkt),
      getMirrorBezelRect: () => ui.getMirrorBezelRect(),
      onLocalQualiLap: (payload) => {
        void mp.broadcastQualiLap(payload);
        if (currentPhase === 'qualifying' && (mp.isHost || mp.isSolo) && engine?.haveAllDriversFinishedQuali()) {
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
    ui.setLoadingProgress(100, `Error loading 3D models: ${err instanceof Error ? err.message : String(err)}`);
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
