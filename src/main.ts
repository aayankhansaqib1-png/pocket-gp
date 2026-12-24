import './styles.css';
import { GARAGE_DURATION_SEC, KART_COLOR_PRESETS, type GamePhase, type TuningConfig } from './types';
import { DEFAULT_TUNING } from './game/tuning';
import { loadAllAssets } from './game/assets';
import { RaceEngine } from './game/raceEngine';
import { generateRoomCode, MultiplayerManager, saveActiveSession } from './net/multiplayer';
import { fetchAllTimeLeaderboard, isSupabaseConfigured, saveRaceResultToLeaderboard } from './net/supabase';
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
  let currentName = localStorage.getItem('pocket_gp_driver_name') || `Driver${Math.floor(10 + Math.random() * 89)}`;
  let currentColor: string = localStorage.getItem('pocket_gp_kart_color') || KART_COLOR_PRESETS[0].hex;
  let currentTuning: TuningConfig = { ...DEFAULT_TUNING };

  let garageEndsAt = 0;
  let garageTimerHandle: number | null = null;
  let engine: RaceEngine | null = null;

  const stopGarageTimer = () => {
    if (garageTimerHandle !== null) {
      window.clearInterval(garageTimerHandle);
      garageTimerHandle = null;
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
    stopGarageTimer();

    const leftSec = Math.max(0, Math.ceil((garageEndsAt - Date.now()) / 1000));
    engine?.setPhase('garage', mp.localPlayer.spawnIndex);
    ui.setState({
      phase: 'garage',
      garageSecondsLeft: leftSec,
      players: mp.players,
    });
    persistSession();

    garageTimerHandle = window.setInterval(() => {
      const rem = Math.max(0, Math.ceil((garageEndsAt - Date.now()) / 1000));
      ui.updateGarageTimer(rem);
      if (rem <= 0) {
        stopGarageTimer();
        if (mp.isHost || mp.isSolo) {
          void startRaceNow();
        }
      }
    }, 250);
  };

  const enterCountdown = () => {
    stopGarageTimer();
    currentPhase = 'countdown';
    engine?.setTuning(currentTuning);
    engine?.setPhase('countdown', mp.localPlayer.spawnIndex);
    engine?.syncLobbyPlayers(mp.players);
    ui.setState({ phase: 'countdown' });
    persistSession();
  };

  const startRaceNow = async () => {
    await mp.broadcastPhaseChange({ phase: 'countdown', raceStartAt: Date.now() });
    enterCountdown();
  };

  const mp = new MultiplayerManager({
    onPlayersChange: (players) => {
      engine?.syncLobbyPlayers(players);
      ui.setState({ players, localId: mp.localId });

      // In multiplayer garage, if everyone marks Ready, Host auto-starts the race!
      if (
        currentPhase === 'garage' &&
        !mp.isSolo &&
        mp.isHost &&
        players.length > 1 &&
        players.every((p) => p.ready)
      ) {
        void startRaceNow();
      }
    },
    onPhaseChange: (payload) => {
      if (payload.phase === 'garage') {
        enterGarage(payload.garageEndsAt ?? Date.now() + GARAGE_DURATION_SEC * 1000);
      } else if (payload.phase === 'countdown') {
        enterCountdown();
      } else if (payload.phase === 'lobby') {
        stopGarageTimer();
        currentPhase = 'lobby';
        engine?.setPhase('lobby');
        ui.setState({ phase: 'lobby' });
      }
    },
    onTelemetry: (pkt) => {
      engine?.ingestRemoteTelemetry(pkt);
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
      onCreateRoom: async () => {
        engine?.sound.unlock();
        ui.clearChat();
        const code = generateRoomCode();
        const ok = await mp.joinOrCreateRoom(code, currentName, currentColor, true);
        if (ok) {
          const url = new URL(window.location.href);
          url.searchParams.set('room', mp.roomCode);
          window.history.replaceState({}, '', url.toString());
          ui.setState({ inRoom: true, isSolo: false, roomCode: mp.roomCode, players: mp.players });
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
        stopGarageTimer();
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
        await mp.broadcastPhaseChange({ phase: 'garage', garageEndsAt: endsAt });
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
        void startRaceNow();
      },
      onRespawn: () => {
        engine?.triggerInstantRespawn();
      },
      onCycleCamera: () => {
        engine?.cycleCameraMode();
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
      onLoadLeaderboard: (tab) => fetchAllTimeLeaderboard(tab, 20),
      onRematchGarage: async () => {
        const endsAt = Date.now() + GARAGE_DURATION_SEC * 1000;
        await mp.updateLocalMeta({ ready: false });
        await mp.broadcastPhaseChange({ phase: 'garage', garageEndsAt: endsAt });
        enterGarage(endsAt);
      },
      onReturnLobby: () => {
        stopGarageTimer();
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

    engine = new RaceEngine(canvasRoot, assets, {
      onHudUpdate: (hud) => ui.updateHud(hud),
      onSendTelemetry: (pkt) => mp.sendTelemetry(pkt),
      onLocalFinish: async ({ totalTimeMs, bestLapMs, results }) => {
        currentPhase = 'podium';
        await mp.broadcastFinish({
          id: mp.localId,
          name: currentName,
          color: currentColor,
          totalTimeMs,
          bestLapMs,
        });

        const myRes = results.find((r) => r.isLocal);
        if (myRes) {
          await saveRaceResultToLeaderboard(
            {
              player_name: currentName,
              kart_color: currentColor,
              room_code: mp.roomCode,
              points: myRes.points,
              finish_position: myRes.position,
              total_time_ms: Math.round(totalTimeMs),
              best_lap_ms: Math.round(bestLapMs),
              got_fastest_lap: myRes.gotFastestLap,
            },
            currentTuning
          );
        }

        ui.setState({
          phase: 'podium',
          roomResults: engine?.getLiveResults() ?? results,
        });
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
