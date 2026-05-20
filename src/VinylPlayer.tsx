import { useState, useRef, useEffect, useCallback } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import vinylBase from "./assets/vinyl_base.png";
import vinylTexture from "./assets/vinyl_texture.png";
import tonearmImg from "./assets/tonearm.png";
import btnPlay from "./assets/btn_play.png";
import btnPause from "./assets/btn_pause.png";
import btnPrev from "./assets/btn_prev.png";
import btnNext from "./assets/btn_next.png";

interface Track {
  name: string;
  url: string;
  fileId?: string; // IndexedDB key for persistence across sessions
}

interface SavedPlaylist {
  id: string;
  name: string;
  songs: Track[];
}

function stripExt(filename: string): string {
  return filename.replace(/\.[^/.]+$/, "");
}

function fmtTime(seconds: number): string {
  if (!isFinite(seconds) || seconds <= 0) return "00:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/* ── Robust localStorage helpers with diagnostics ── */
const STORE_KEYS = {
  playlist: "smartisan_playlist",
  savedPlaylists: "smartisan_saved_playlists",
  currentIndex: "smartisan_current_index",
  volume: "smartisan_volume",
  playMode: "smartisan_play_mode",
  fadeEnabled: "smartisan_fade_enabled",
  replayGain: "smartisan_replay_gain",
} as const;

function readPersisted<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) {
      console.log(`[Storage] key "${key}" not found, using fallback`);
      return fallback;
    }
    const parsed = JSON.parse(raw) as T;
    // Validate array types to catch corruption early
    if (fallback instanceof Array && !Array.isArray(parsed)) {
      console.error(`[Storage] key "${key}" expected array but got ${typeof parsed}, using fallback`);
      return fallback;
    }
    console.log(`[Storage] key "${key}" loaded (${Array.isArray(parsed) ? parsed.length + " items" : typeof parsed})`);
    return parsed;
  } catch (err) {
    console.error(`[Storage] key "${key}" failed to parse:`, err, "— using fallback");
    return fallback;
  }
}

function persist(key: string, value: unknown): void {
  // 1) localStorage (synchronous, immediate)
  try {
    const json = JSON.stringify(value);
    localStorage.setItem(key, json);
    if (key === STORE_KEYS.playlist || key === STORE_KEYS.savedPlaylists) {
      localStorage.setItem(key + "_backup", json);
    }
  } catch (err) {
    console.error(`[Storage] localStorage persist failed for "${key}":`, err);
  }
  // 2) IndexedDB (fire-and-forget, survives WebView2 origin issues)
  saveMetaToDB(key, value);
}

/* ── Entire-state snapshot used by beforeunload ── */
function persistAllSnapshot(
  playlist: unknown,
  savedPlaylists: unknown,
  currentIndex: unknown,
  volume: unknown,
  playMode: unknown,
  fadeEnabled: unknown,
  replayGainEnabled: unknown,
): void {
  persist(STORE_KEYS.playlist, playlist);
  persist(STORE_KEYS.savedPlaylists, savedPlaylists);
  persist(STORE_KEYS.currentIndex, currentIndex);
  persist(STORE_KEYS.volume, volume);
  persist(STORE_KEYS.playMode, playMode);
  persist(STORE_KEYS.fadeEnabled, fadeEnabled);
  persist(STORE_KEYS.replayGain, replayGainEnabled);
}

/* ── IndexedDB: file data + metadata (dual persistence with localStorage) ── */
const DB_NAME = "smartisan_player_files";
const DB_VERSION = 2;
const FILES_STORE = "files";
const META_STORE = "metadata";

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(FILES_STORE)) {
        db.createObjectStore(FILES_STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/* ── IndexedDB metadata persistence (survives WebView2 localStorage unreliability) ── */
async function saveMetaToDB(key: string, value: unknown): Promise<void> {
  try {
    const db = await openDB();
    const tx = db.transaction(META_STORE, "readwrite");
    tx.objectStore(META_STORE).put({ key, value });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.error(`[Storage] IndexedDB meta save failed for "${key}":`, err);
  }
}

async function loadMetaFromDB(): Promise<Record<string, unknown>> {
  try {
    const db = await openDB();
    const tx = db.transaction(META_STORE, "readonly");
    const items = await new Promise<{ key: string; value: unknown }[]>((resolve, reject) => {
      const req = tx.objectStore(META_STORE).getAll();
      req.onsuccess = () => resolve(req.result as { key: string; value: unknown }[]);
      req.onerror = () => reject(req.error);
    });
    const result: Record<string, unknown> = {};
    for (const item of items) result[item.key] = item.value;
    console.log(`[Storage] IndexedDB meta loaded: ${items.length} keys`);
    return result;
  } catch (err) {
    console.error("[Storage] IndexedDB meta load failed:", err);
    return {};
  }
}

async function storeFileInDB(name: string, type: string, data: ArrayBuffer): Promise<string> {
  const db = await openDB();
  const id = generateId();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FILES_STORE, "readwrite");
    tx.objectStore(FILES_STORE).put({ id, name, data, type });
    tx.oncomplete = () => resolve(id);
    tx.onerror = () => reject(tx.error);
  });
}

function createBlobUrl(data: ArrayBuffer, type: string): string {
  return URL.createObjectURL(new Blob([data], { type: type || "audio/mpeg" }));
}

async function loadSingleFileFromDB(fileId: string): Promise<{ name: string; data: ArrayBuffer; type: string } | null> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(FILES_STORE, "readonly");
      const req = tx.objectStore(FILES_STORE).get(fileId);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export default function VinylPlayer() {
  /* ── Playlist state ── */
  const [playlist, setPlaylist] = useState<Track[]>(() => {
    try {
      const raw = localStorage.getItem(STORE_KEYS.playlist);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      // Blob URLs are dead after page reload — blank them, restore lazily via fileId
      return parsed.map((t: Track) => ({ name: t.name, url: "", fileId: t.fileId }));
    } catch {
      return [];
    }
  });
  const [currentIndex, setCurrentIndex] = useState(() => {
    try {
      const idx = JSON.parse(localStorage.getItem(STORE_KEYS.currentIndex) ?? "0");
      return typeof idx === "number" && isFinite(idx) ? idx : 0;
    } catch {
      return 0;
    }
  });
  const currentTrack = playlist[currentIndex];

  /* ── Saved playlists ── */
  const [savedPlaylists, setSavedPlaylists] = useState<SavedPlaylist[]>(() => {
    try {
      const raw = localStorage.getItem(STORE_KEYS.savedPlaylists);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      // Blob URLs are dead after page reload — blank them, restore lazily via fileId
      return parsed.map((sp: SavedPlaylist) => ({
        ...sp,
        songs: Array.isArray(sp.songs) ? sp.songs.map((s: Track) => ({ name: s.name, url: "", fileId: s.fileId })) : [],
      }));
    } catch {
      return [];
    }
  });
  const [playlistTab, setPlaylistTab] = useState<"current" | "saved">("current");
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [activeMenuIndex, setActiveMenuIndex] = useState<number | null>(null);
  const [isCreatingPlaylist, setIsCreatingPlaylist] = useState(false);
  const [newPlaylistName, setNewPlaylistName] = useState("");
  const [isBatchMode, setIsBatchMode] = useState(false);
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(new Set());
  const [batchMenuOpen, setBatchMenuOpen] = useState(false);

  /* ── Audio state ── */
  const [audioProgress, setAudioProgress] = useState(0);
  const [audioCurrentTime, setAudioCurrentTime] = useState(0);
  const [audioDuration, setAudioDuration] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isEnded, setIsEnded] = useState(false);
  const [isTrackTransitioning, setIsTrackTransitioning] = useState(false);
  const [playTrigger, setPlayTrigger] = useState(0);
  const [isPlaylistOpen, setIsPlaylistOpen] = useState(false);

  /* ── Audio engine state ── */
  const [volume, setVolume] = useState(() => readPersisted<number>(STORE_KEYS.volume, 1.0));
  const [playMode, setPlayMode] = useState<"sequence" | "random" | "single">(
    () => readPersisted<"sequence" | "random" | "single">(STORE_KEYS.playMode, "sequence"),
  );
  const [fadeEnabled, setFadeEnabled] = useState(() => readPersisted<boolean>(STORE_KEYS.fadeEnabled, true));
  const [replayGainEnabled, setReplayGainEnabled] = useState(() => readPersisted<boolean>(STORE_KEYS.replayGain, false));
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  /* ── Refs ── */
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fadeIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const isChangingTrackRef = useRef(false);
  const fadeEnabledRef = useRef(fadeEnabled);

  const playModeRef = useRef(playMode);
  const playlistLenRef = useRef(playlist.length);
  const currentIndexRef = useRef(currentIndex);
  const volumeRef = useRef(volume);
  const restoringFileIdRef = useRef<string | undefined>(undefined);

  useEffect(() => { fadeEnabledRef.current = fadeEnabled; }, [fadeEnabled]);
  useEffect(() => { playModeRef.current = playMode; }, [playMode]);
  useEffect(() => { playlistLenRef.current = playlist.length; }, [playlist.length]);
  useEffect(() => { currentIndexRef.current = currentIndex; }, [currentIndex]);
  useEffect(() => { volumeRef.current = volume; }, [volume]);

  /* Refs for beforeunload final-flush (need full content, not just primitives) */
  const playlistRef = useRef(playlist);
  const savedPlaylistsRef = useRef(savedPlaylists);
  const replayGainRef = useRef(replayGainEnabled);
  useEffect(() => { playlistRef.current = playlist; }, [playlist]);
  useEffect(() => { savedPlaylistsRef.current = savedPlaylists; }, [savedPlaylists]);
  useEffect(() => { replayGainRef.current = replayGainEnabled; }, [replayGainEnabled]);

  /* ── Guaranteed final flush on app close ── */
  useEffect(() => {
    const flush = () => {
      console.log("[Storage] beforeunload flush — persisting all state");
      persistAllSnapshot(
        playlistRef.current,
        savedPlaylistsRef.current,
        currentIndexRef.current,
        volumeRef.current,
        playModeRef.current,
        fadeEnabledRef.current,
        replayGainRef.current,
      );
    };
    window.addEventListener("beforeunload", flush);
    return () => window.removeEventListener("beforeunload", flush);
  }, []);

  /* ── Mount bootstrap: restore IndexedDB metadata + rehydrate blob URLs ── */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // Phase 1: Restore metadata from IndexedDB (survives localStorage wipe)
        const meta = await loadMetaFromDB();
        if (cancelled) return;

        if (playlist.length === 0 && Array.isArray(meta[STORE_KEYS.playlist])) {
          const p = meta[STORE_KEYS.playlist] as Track[];
          if (p.length > 0) {
            console.log(`[Storage] Restoring playlist (${p.length} tracks) from IndexedDB`);
            setPlaylist(p);
          }
        }
        if (savedPlaylists.length === 0 && Array.isArray(meta[STORE_KEYS.savedPlaylists])) {
          const sp = meta[STORE_KEYS.savedPlaylists] as SavedPlaylist[];
          if (sp.length > 0) {
            console.log(`[Storage] Restoring savedPlaylists (${sp.length} playlists) from IndexedDB`);
            setSavedPlaylists(sp);
          }
        }
        if (typeof meta[STORE_KEYS.currentIndex] === "number") {
          setCurrentIndex(meta[STORE_KEYS.currentIndex] as number);
        }

        // Phase 2: Blob URLs are restored lazily when each track is played
        // (no eager file loading — avoids slow startup from loading all IndexedDB files)
      } catch (err) { console.error("[Storage] bootstrap failed:", err); }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ── Data Persistence: auto-sync to localStorage ── */
  useEffect(() => {
    if (!Array.isArray(savedPlaylists)) return;
    persist(STORE_KEYS.savedPlaylists, savedPlaylists);
  }, [savedPlaylists]);

  useEffect(() => {
    if (!Array.isArray(playlist)) return;
    persist(STORE_KEYS.playlist, playlist);
  }, [playlist]);

  useEffect(() => {
    if (typeof currentIndex !== "number" || !isFinite(currentIndex)) return;
    persist(STORE_KEYS.currentIndex, currentIndex);
  }, [currentIndex]);

  useEffect(() => {
    if (typeof volume !== "number" || !isFinite(volume)) return;
    persist(STORE_KEYS.volume, volume);
  }, [volume]);

  useEffect(() => {
    persist(STORE_KEYS.playMode, playMode);
  }, [playMode]);

  useEffect(() => {
    persist(STORE_KEYS.fadeEnabled, fadeEnabled);
  }, [fadeEnabled]);

  useEffect(() => {
    persist(STORE_KEYS.replayGain, replayGainEnabled);
  }, [replayGainEnabled]);

  /* ── Derived needle angle ── */
  const getNeedleAngle = (): number => {
    if (!currentTrack || isEnded || isTrackTransitioning) return -25.5;
    return audioProgress * 20;
  };
  const needleAngle = getNeedleAngle();

  /* ── Fade engine ── */
  const clearFadeInterval = useCallback(() => {
    if (fadeIntervalRef.current) { clearInterval(fadeIntervalRef.current); fadeIntervalRef.current = null; }
  }, []);

  // Fast fade-in: 0 → target volume in ~400ms (20 steps × 20ms)
  const startFadeIn = useCallback((audio: HTMLAudioElement) => {
    clearFadeInterval();
    audio.volume = 0;
    const target = volumeRef.current;
    if (target <= 0.02) { audio.volume = target; return; }
    const step = target / 20;
    let tick = 0;
    fadeIntervalRef.current = setInterval(() => {
      tick++;
      const v = Math.min(target, step * tick);
      audio.volume = Math.round(v * 1000) / 1000; // precision safety
      if (tick >= 20 || v >= target) {
        audio.volume = target;
        clearFadeInterval();
      }
    }, 20);
  }, [clearFadeInterval]);

  // Fast fade-out: current volume → 0 in ~300ms, then pause
  const fadeOutThenPause = useCallback((audio: HTMLAudioElement) => {
    clearFadeInterval();
    const startVol = audio.volume;
    if (startVol <= 0.03) { audio.volume = 0; audio.pause(); return; }
    const steps = 15;
    const step = startVol / steps;
    let tick = 0;
    fadeIntervalRef.current = setInterval(() => {
      tick++;
      const v = Math.max(0, startVol - step * tick);
      audio.volume = Math.round(v * 1000) / 1000;
      if (tick >= steps || v <= 0.02) {
        audio.volume = 0;
        clearFadeInterval();
        audio.pause();
      }
    }, 20);
  }, [clearFadeInterval]);

  /* ── Wire Audio element event listeners ── */
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    const onLoadedMetadata = () => setAudioDuration(audio.duration);
    const onTimeUpdate = () => {
      if (audio.duration && !audio.ended) {
        setAudioCurrentTime(audio.currentTime);
        setAudioDuration(audio.duration);
        setAudioProgress(audio.currentTime / audio.duration);
      }
    };
    const onPlay = () => {
      isChangingTrackRef.current = false;
      setIsPlaying(true);
      setIsTrackTransitioning(false);
    };
    const onPause = () => {
      if (isChangingTrackRef.current) return;
      if (!audio.ended) setIsPlaying(false);
    };
    const onError = () => {
      console.error("音频加载失败:", audio.error?.message ?? "未知错误", "src:", audio.src);
      if (isChangingTrackRef.current) isChangingTrackRef.current = false;
      setIsPlaying(false);
      setIsTrackTransitioning(false);
    };
    const onEnded = () => {
      setAudioProgress(0);
      setAudioCurrentTime(0);

      const mode = playModeRef.current;
      if (mode === "single") {
        audio.currentTime = 0;
        setIsEnded(false);
        setPlayTrigger((n) => n + 1);
        return;
      }

      setIsEnded(true);
      if (playlistLenRef.current > 1) {
        const nextIdx = mode === "random"
          ? (() => { let n: number; do { n = Math.floor(Math.random() * playlistLenRef.current); } while (n === currentIndexRef.current && playlistLenRef.current > 1); return n; })()
          : (currentIndexRef.current + 1) % playlistLenRef.current;
        setCurrentIndex(nextIdx);
      } else {
        setIsPlaying(false);
      }
    };

    audio.addEventListener("loadedmetadata", onLoadedMetadata);
    audio.addEventListener("timeupdate", onTimeUpdate);
    audio.addEventListener("play", onPlay);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("ended", onEnded);
    audio.addEventListener("error", onError);

    return () => {
      audio.removeEventListener("loadedmetadata", onLoadedMetadata);
      audio.removeEventListener("timeupdate", onTimeUpdate);
      audio.removeEventListener("play", onPlay);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("ended", onEnded);
      audio.removeEventListener("error", onError);
      if (fadeIntervalRef.current) { clearInterval(fadeIntervalRef.current); fadeIntervalRef.current = null; }
      audio.pause();
      audio.src = "";
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ════ Unified Audio Controller — src + play/pause + lazy URL restore ════ */
  const prevTrackUrlRef = useRef<string>("");
  useEffect(() => {
    const audio = audioRef.current;
    const currentSong = playlist[currentIndex];
    if (!audio || !currentSong) return;

    const trackKey = currentSong.url;
    const trackChanged = trackKey !== prevTrackUrlRef.current;
    let transitionTimer: ReturnType<typeof setTimeout> | undefined;

    /* --- URL stale check: lazy-restore from IndexedDB before anything else --- */
    const fileId = currentSong.fileId;
    const needsRestore = fileId && (!trackKey || !trackKey.startsWith("blob:"));
    if (needsRestore) {
      if (restoringFileIdRef.current !== fileId) {
        restoringFileIdRef.current = fileId;
        loadSingleFileFromDB(fileId).then((file) => {
          restoringFileIdRef.current = undefined;
          if (file) {
            const blobUrl = createBlobUrl(file.data, file.type);
            setPlaylist((prev) =>
              prev.map((t, i) => (i === currentIndex ? { ...t, url: blobUrl } : t)),
            );
          }
        });
      }
      return; // wait for URL restoration, effect re-runs with valid blob URL
    }

    /* --- Track change: set src + reset UI --- */
    if (trackChanged) {
      prevTrackUrlRef.current = trackKey;
      isChangingTrackRef.current = true;
      clearFadeInterval();
      audio.src = trackKey;
      setAudioProgress(0);
      setAudioCurrentTime(0);
      setAudioDuration(0);
      setIsEnded(false);
      setIsTrackTransitioning(true);
      transitionTimer = setTimeout(() => setIsTrackTransitioning(false), 500);
    }

    /* --- Play / Pause --- */
    if (isPlaying) {
      // Always apply persisted volume; fade in when appropriate
      const wasNearZero = audio.volume <= 0.02;
      audio.volume = volumeRef.current;
      if (fadeEnabledRef.current && (trackChanged || wasNearZero)) {
        startFadeIn(audio);
      }
      audio.play()?.catch((err) => {
        console.warn("播放失败:", err?.message ?? err);
      });
    } else {
      if (!audio.paused) {
        if (fadeEnabledRef.current && audio.volume > 0.02) {
          fadeOutThenPause(audio);
        } else {
          audio.pause();
        }
      }
    }

    return () => {
      if (transitionTimer) clearTimeout(transitionTimer);
      clearFadeInterval();
    };
  }, [currentIndex, playlist, isPlaying, playTrigger, startFadeIn, fadeOutThenPause, clearFadeInterval]);

  /* ── File selection (multiple) — instant UI, background persistence ── */
  const handleFilesSelected = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      if (files.length === 0) return;

      // Revoke old blob URLs not referenced in saved playlists
      const savedUrls = new Set(savedPlaylists.flatMap((sp) => sp.songs.map((s) => s.url)));
      playlist.forEach((t) => {
        if (!savedUrls.has(t.url)) URL.revokeObjectURL(t.url);
      });

      // Phase 1: Create blob URLs INSTANTLY — no file reading, no awaiting
      // This gives the user immediate visual feedback (milliseconds, not seconds)
      const newPlaylist: Track[] = files.map((f) => ({
        name: f.name,
        url: URL.createObjectURL(f),
      }));

      // Single batch state update — UI renders once
      setPlaylist(newPlaylist);
      setCurrentIndex(0);
      setAudioProgress(0);
      setAudioCurrentTime(0);
      setAudioDuration(0);
      setIsEnded(false);
      setIsPlaying(false);
      setIsTrackTransitioning(false);

      // Phase 2: Background IndexedDB persistence (fire-and-forget, non-blocking)
      // Reads files + stores in DB after UI is already responsive
      const trackUrls = newPlaylist.map((t) => t.url);
      Promise.all(files.map(async (f, i) => {
        try {
          const data = await f.arrayBuffer();
          const fileId = await storeFileInDB(f.name, f.type, data);
          // Update the track with fileId for future session persistence
          setPlaylist((prev) => prev.map((t, idx) =>
            idx === i && t.url === trackUrls[i] ? { ...t, fileId } : t,
          ));
        } catch { /* blob URL still works for this session */ }
      })).catch(() => {});
    },
    [playlist, savedPlaylists],
  );

  const openFilePicker = useCallback(() => { fileInputRef.current?.click(); }, []);

  /* ── Skip track — instant UI, fade handled by controller ── */
  const skipTo = useCallback(
    (direction: -1 | 1) => {
      if (playlist.length === 0) return;
      let idx: number;
      if (playMode === "random") {
        if (playlist.length === 1) { idx = 0; }
        else { do { idx = Math.floor(Math.random() * playlist.length); } while (idx === currentIndex); }
      } else {
        idx = ((currentIndex + direction + playlist.length) % playlist.length);
      }
      setCurrentIndex(idx);
      setIsPlaying(true);
    },
    [playlist.length, playMode, currentIndex],
  );

  const selectAndPlay = useCallback((index: number) => {
    setCurrentIndex(index);
    setIsPlaying(true);
    setIsPlaylistOpen(false);
  }, []);

  /* ── Play / Pause toggle ── */
  const togglePlayback = useCallback(() => {
    if (!currentTrack || !audioRef.current) { openFilePicker(); return; }
    if (isEnded) {
      const a = audioRef.current;
      if (a) a.currentTime = 0;
      setAudioProgress(0);
      setAudioCurrentTime(0);
      setIsEnded(false);
      setIsPlaying(true);
      return;
    }
    setIsPlaying((prev) => !prev);
  }, [currentTrack, isEnded, openFilePicker]);

  /* ── Window controls ── */
  const handleMinimize = useCallback(() => getCurrentWindow().minimize(), []);
  const handleClose = useCallback(() => getCurrentWindow().close(), []);

  /* ── Seek ── */
  const handleSeek = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const t = parseFloat(e.target.value);
    if (audioRef.current) { audioRef.current.currentTime = t; setAudioCurrentTime(t); setAudioProgress(t / (audioDuration || 1)); }
  }, [audioDuration]);

  /* ── Volume ── */
  const handleVolumeChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const v = parseFloat(e.target.value);
    setVolume(v);
    const audio = audioRef.current;
    if (!audio || audio.ended || !audio.duration || !isFinite(audio.duration)) return;
    // User manually set volume — kill any running fade
    clearFadeInterval();
    audio.volume = v;
  }, [clearFadeInterval]);

  const cyclePlayMode = useCallback(() => {
    setPlayMode((m) => (m === "sequence" ? "random" : m === "random" ? "single" : "sequence"));
  }, []);

  /* ── Saved playlist actions ── */
  const openCreatePlaylistDialog = useCallback(() => { setIsCreatingPlaylist(true); setNewPlaylistName(""); }, []);
  const confirmCreatePlaylist = useCallback(() => {
    const name = newPlaylistName.trim();
    if (!name) return;
    setSavedPlaylists((prev) => [...prev, { id: generateId(), name, songs: [] }]);
    setIsCreatingPlaylist(false);
    setNewPlaylistName("");
  }, [newPlaylistName]);

  const deletePlaylist = useCallback((id: string) => {
    setSavedPlaylists((prev) => prev.filter((p) => p.id !== id));
    if (selectedPlaylistId === id) setSelectedPlaylistId(null);
  }, [selectedPlaylistId]);

  const addSongToPlaylist = useCallback((playlistId: string, track: Track) => {
    setSavedPlaylists((prev) => prev.map((p) => p.id === playlistId ? { ...p, songs: [...p.songs, { ...track }] } : p));
    setActiveMenuIndex(null);
  }, []);

  const removeSongFromPlaylist = useCallback((playlistId: string, songIndex: number) => {
    setSavedPlaylists((prev) => prev.map((p) => p.id === playlistId ? { ...p, songs: p.songs.filter((_, i) => i !== songIndex) } : p));
  }, []);

  /* ── Play saved playlist — instant UI, fade handled by controller ── */
  const playSavedPlaylist = useCallback(
    (spl: SavedPlaylist) => {
      if (spl.songs.length === 0) return;
      setPlaylist(spl.songs.map((s) => ({ ...s })));
      setCurrentIndex(0);
      setIsPlaying(true);
      setIsPlaylistOpen(false);
      setActiveMenuIndex(null);
    },
    [],
  );

  /* ── Batch mode actions ── */
  const toggleBatchMode = useCallback(() => { setIsBatchMode((v) => !v); setSelectedIndices(new Set()); setBatchMenuOpen(false); }, []);
  const toggleSelectIndex = useCallback((i: number) => { setSelectedIndices((prev) => { const next = new Set(prev); if (next.has(i)) next.delete(i); else next.add(i); return next; }); }, []);
  const selectAll = useCallback(() => { setSelectedIndices(new Set(playlist.map((_, i) => i))); }, [playlist]);
  const deselectAll = useCallback(() => { setSelectedIndices(new Set()); }, []);
  const batchAddToPlaylist = useCallback((playlistId: string) => {
    const tracks = playlist.filter((_, i) => selectedIndices.has(i));
    if (tracks.length === 0) return;
    setSavedPlaylists((prev) => prev.map((p) => {
      if (p.id !== playlistId) return p;
      const existingUrls = new Set(p.songs.map((s) => s.url));
      const newSongs = tracks.filter((t) => !existingUrls.has(t.url));
      return { ...p, songs: [...p.songs, ...newSongs.map((t) => ({ ...t }))] };
    }));
    setIsBatchMode(false);
    setSelectedIndices(new Set());
    setBatchMenuOpen(false);
  }, [playlist, selectedIndices]);

  /* ── Cleanup ── */
  useEffect(() => {
    return () => { playlist.forEach((t) => URL.revokeObjectURL(t.url)); if (fadeIntervalRef.current) clearInterval(fadeIntervalRef.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const showControls = playlist.length > 0;

  /* ════════════════════════════════════════════════════════════
     Smartisan Extreme Skeuomorphism — 致敬锤子科技的物理写实 UI
     ════════════════════════════════════════════════════════════ */

  const buttonShadowStyle = {
    background: "linear-gradient(180deg, #f4f4f6 0%, #dcdce0 100%)",
    boxShadow: ["0 3px 14px rgba(0,0,0,0.26)", "0 1px 3px rgba(0,0,0,0.12)", "inset 0 1px 0 rgba(255,255,255,0.7)", "inset 0 -1px 2px rgba(0,0,0,0.05)"].join(", "),
  } as React.CSSProperties;

  const dividerStyle: React.CSSProperties = { borderTop: "1px solid #ceced4", boxShadow: "0 1px 0 rgba(255,255,255,0.85)" };

  const playModeIcon = () => {
    if (playMode === "sequence") {
      return (<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="17 1 21 5 17 9" /><path d="M3 11V9a4 4 0 014-4h14" /><polyline points="7 23 3 19 7 15" /><path d="M21 13v2a4 4 0 01-4 4H3" /></svg>);
    }
    if (playMode === "random") {
      return (<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="16 3 21 3 21 8" /><line x1="4" y1="20" x2="21" y2="3" /><polyline points="21 16 21 21 16 21" /><line x1="15" y1="15" x2="21" y2="21" /><line x1="4" y1="4" x2="9" y2="9" /></svg>);
    }
    return (<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="17 1 21 5 17 9" /><path d="M3 11V9a4 4 0 014-4h14" /><polyline points="7 23 3 19 7 15" /><path d="M21 13v2a4 4 0 01-4 4H3" /><text x="9" y="15" fontSize="8" fontWeight="bold" fill="currentColor" stroke="none">1</text></svg>);
  };

  const Toggle = ({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) => (
    <label className="relative inline-flex items-center cursor-pointer flex-shrink-0">
      <input type="checkbox" className="sr-only peer" checked={value} onChange={(e) => onChange(e.target.checked)} />
      <div className="w-12 h-7 rounded transition-colors duration-200 shadow-[inset_0_2px_5px_rgba(0,0,0,0.3)]" style={{ background: value ? "#c83232" : "#b0b0b8" }} />
      <div className="absolute top-0.5 left-0.5 w-6 h-6 rounded-sm transition-all duration-200 peer-checked:translate-x-5 bg-gradient-to-b from-white to-gray-200 shadow-[0_2px_4px_rgba(0,0,0,0.3),0_0_1px_rgba(0,0,0,0.2)]" />
    </label>
  );

  const selectedPlaylist = selectedPlaylistId ? savedPlaylists.find((p) => p.id === selectedPlaylistId) : null;

  return (
    <div className="relative flex h-full w-full flex-col items-center" style={{ background: "linear-gradient(180deg, #ECECEE 0%, #E2E2E6 100%)", boxShadow: "inset 0 0 120px rgba(0,0,0,0.045)" }}>
      <audio ref={audioRef} preload="auto" className="hidden" onError={() => { setIsPlaying(false); setIsTrackTransitioning(false); }} />
      <input ref={fileInputRef} type="file" accept="audio/*" multiple onChange={handleFilesSelected} style={{ position: "absolute", width: 0, height: 0, opacity: 0 }} />

      <div data-tauri-drag-region className="absolute left-0 top-0 z-[9999] h-10 w-full [-webkit-app-region:drag]" />

      <div className="absolute right-2 top-0 z-[10000] flex h-10 items-center gap-1.5 [-webkit-app-region:no-drag]">
        <button onClick={handleMinimize} className="flex h-7 w-7 cursor-pointer items-center justify-center rounded text-gray-400 hover:bg-gray-300/50 hover:text-gray-600 active:scale-95 transition-all [-webkit-app-region:no-drag]" title="最小化">
          <svg width="12" height="2" viewBox="0 0 12 2"><rect width="12" height="2" rx="1" fill="currentColor" /></svg>
        </button>
        <button onClick={handleClose} className="flex h-7 w-7 cursor-pointer items-center justify-center rounded text-gray-400 hover:bg-red-500 hover:text-white active:scale-95 transition-all [-webkit-app-region:no-drag]" title="关闭">
          <svg width="12" height="12" viewBox="0 0 12 12"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
        </button>
      </div>

      <div className="flex-[0.38]" />

      <div className="relative flex-shrink-0 isolate cursor-pointer [-webkit-app-region:no-drag]" style={{ width: 354, height: 354 }} onDoubleClick={openFilePicker} title={currentTrack?.name ?? "双击选择音乐文件"}>
        <div className="pointer-events-none absolute rounded-full" style={{ width: 348, height: 348, left: 3, top: 3, background: "linear-gradient(150deg, #d4d4d8 0%, #e5e5e8 25%, #c8c8ce 55%, #babac0 100%)", boxShadow: ["0 3px 8px rgba(0,0,0,0.22)", "inset 0 1px 0 rgba(255,255,255,0.5)"].join(", ") }} />
        <div key={currentTrack?.url ?? "empty"} className="absolute z-10 animate-vinyl-spin" style={{ width: 340, height: 340, left: 7, top: 7, animationPlayState: isPlaying ? "running" : "paused" }}>
          <img src={vinylBase} draggable={false} className="absolute inset-0 h-full w-full rounded-full object-cover" style={{ imageRendering: "auto" as React.CSSProperties["imageRendering"], filter: "blur(0px)", boxShadow: ["0 22px 48px rgba(0,0,0,0.52)", "0 12px 24px rgba(0,0,0,0.38)", "0 3px 8px rgba(0,0,0,0.25)"].join(", ") }} alt="vinyl platter" />
          <img src={vinylTexture} draggable={false} className="absolute inset-0 h-full w-full rounded-full object-cover opacity-50 mix-blend-overlay" alt="vinyl grooves" />
        </div>
        <img src={tonearmImg} draggable={false} className="pointer-events-none absolute z-20" style={{ width: 96, height: "auto", right: 29, top: -15, transform: `rotate(${needleAngle}deg)`, transformOrigin: "88% 4%", transition: "transform 400ms cubic-bezier(0.34, 1.2, 0.64, 1)", filter: "drop-shadow(0 12px 28px rgba(0,0,0,0.55))" }} alt="tonearm" />
      </div>

      <div className="mt-auto w-full flex justify-center pb-8 [-webkit-app-region:no-drag]">
        <div className="w-[340px] rounded-3xl px-8 pt-10 pb-6" style={{ background: "#dcdcdc", boxShadow: "inset 0 2px 6px rgba(0,0,0,0.15)", borderBottom: "1px solid rgba(255,255,255,0.6)" }}>
          <div className="mb-4 flex items-center justify-center">
            {currentTrack ? (
              <p className="max-w-[300px] truncate text-center text-sm font-medium tracking-wider" style={{ color: "#55555a", textShadow: "0 1px 1px rgba(255,255,255,0.8)" }}>
                {stripExt(currentTrack.name)}
                {playlist.length > 1 && (<span className="ml-1 font-normal" style={{ color: "#9a9aa0", textShadow: "0 1px 1px rgba(255,255,255,0.6)" }}>({currentIndex + 1}/{playlist.length})</span>)}
              </p>
            ) : (<p className="text-center text-sm" style={{ color: "#aaaab0", textShadow: "0 1px 1px rgba(255,255,255,0.6)" }}>双击唱片选择音乐</p>)}
          </div>
          {showControls && (
            <div className="mb-6 flex items-center gap-3">
              <span className="w-10 text-right text-xs tabular-nums" style={{ color: "#8a8a90", textShadow: "0 1px 1px rgba(255,255,255,0.5)" }}>{fmtTime(audioCurrentTime)}</span>
              <input type="range" min={0} max={audioDuration || 0} step={0.1} value={audioCurrentTime} onChange={handleSeek}
                className="h-1.5 flex-1 cursor-pointer appearance-none rounded-full [&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:w-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-gray-600 [&::-webkit-slider-thumb]:shadow-[0_2px_4px_rgba(0,0,0,0.3),inset_0_1px_0_rgba(255,255,255,0.35)] [&::-webkit-slider-thumb]:cursor-pointer [&::-webkit-slider-thumb]:transition-transform [&::-webkit-slider-thumb]:hover:scale-110 [&::-webkit-slider-thumb]:active:scale-95"
                style={{ background: `linear-gradient(to right, #52525B ${audioDuration > 0 ? (audioCurrentTime / audioDuration) * 100 : 0}%, #D4D4D8 ${audioDuration > 0 ? (audioCurrentTime / audioDuration) * 100 : 0}%)`, boxShadow: "inset 0 1px 3px rgba(0,0,0,0.2)" }} />
              <span className="w-10 text-left text-xs tabular-nums" style={{ color: "#8a8a90", textShadow: "0 1px 1px rgba(255,255,255,0.5)" }}>{fmtTime(audioDuration)}</span>
            </div>
          )}
          <div className="flex items-center justify-center gap-10">
            <button onClick={() => skipTo(-1)} disabled={playlist.length === 0} className="flex h-16 w-16 items-center justify-center rounded-full active:scale-95 transition-transform duration-150 focus:outline-none disabled:opacity-30 disabled:hover:-translate-y-0 disabled:hover:shadow-md [-webkit-app-region:no-drag]" style={{ background: "linear-gradient(180deg, #f4f4f6 0%, #dcdce0 100%)", boxShadow: ["0 3px 12px rgba(0,0,0,0.24)", "0 1px 3px rgba(0,0,0,0.12)", "inset 0 1px 0 rgba(255,255,255,0.7)", "inset 0 -1px 2px rgba(0,0,0,0.05)"].join(", ") }}><img src={btnPrev} alt="上一首" draggable={false} className="h-full w-full object-contain p-3" /></button>
            <button onClick={togglePlayback} className="flex h-24 w-24 items-center justify-center rounded-full active:scale-95 hover:-translate-y-0.5 transition-transform duration-150 focus:outline-none [-webkit-app-region:no-drag]" style={{ background: "linear-gradient(180deg, #f6f6f8 0%, #dcdce0 100%)", boxShadow: ["0 8px 28px rgba(0,0,0,0.30)", "0 3px 8px rgba(0,0,0,0.16)", "inset 0 1px 0 rgba(255,255,255,0.8)", "inset 0 -2px 4px rgba(0,0,0,0.05)"].join(", ") }}><img src={isPlaying ? btnPause : btnPlay} alt={isPlaying ? "pause" : "play"} draggable={false} className="h-full w-full object-contain p-5" /></button>
            <button onClick={() => skipTo(1)} disabled={playlist.length === 0} className="flex h-16 w-16 items-center justify-center rounded-full active:scale-95 transition-transform duration-150 focus:outline-none disabled:opacity-30 disabled:hover:-translate-y-0 disabled:hover:shadow-md [-webkit-app-region:no-drag]" style={{ background: "linear-gradient(180deg, #f4f4f6 0%, #dcdce0 100%)", boxShadow: ["0 3px 12px rgba(0,0,0,0.24)", "0 1px 3px rgba(0,0,0,0.12)", "inset 0 1px 0 rgba(255,255,255,0.7)", "inset 0 -1px 2px rgba(0,0,0,0.05)"].join(", ") }}><img src={btnNext} alt="下一首" draggable={false} className="h-full w-full object-contain p-3" /></button>
          </div>
        </div>
      </div>

      {playlist.length > 0 && (
        <div className="absolute bottom-8 left-8 z-30 flex gap-3 [-webkit-app-region:no-drag]">
          <button onClick={cyclePlayMode} className="flex h-12 w-12 items-center justify-center rounded-full active:scale-95 hover:-translate-y-0.5 transition-transform duration-150 focus:outline-none [-webkit-app-region:no-drag]" style={{ ...buttonShadowStyle, color: "#777" }} title={playMode === "sequence" ? "列表循环" : playMode === "random" ? "随机播放" : "单曲循环"}>{playModeIcon()}</button>
          <button onClick={() => setIsSettingsOpen((v) => !v)} className="flex h-12 w-12 items-center justify-center rounded-full active:scale-95 hover:-translate-y-0.5 transition-transform duration-150 focus:outline-none [-webkit-app-region:no-drag]" style={{ ...buttonShadowStyle, color: isSettingsOpen ? "#505055" : "#888" }} title="设置"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z" /></svg></button>
        </div>
      )}

      {playlist.length > 0 && (
        <button onClick={() => setIsPlaylistOpen((v) => !v)} className="absolute bottom-8 right-8 z-30 flex h-14 w-14 items-center justify-center rounded-full active:scale-95 hover:-translate-y-0.5 transition-transform duration-150 focus:outline-none [-webkit-app-region:no-drag]" style={buttonShadowStyle} title="播放列表"><svg width="22" height="20" viewBox="0 0 22 20" style={{ color: isPlaylistOpen ? "#505055" : "#888" }} className="transition-colors"><rect x="0" y="1" width="22" height="3" rx="1.5" fill="currentColor" /><rect x="0" y="8.5" width="16" height="3" rx="1.5" fill="currentColor" /><rect x="0" y="16" width="19" height="3" rx="1.5" fill="currentColor" /><path d="M17 5l3 2.5L17 10V5z" fill="currentColor" opacity="0.55" /></svg></button>
      )}

      {isSettingsOpen && (<>
        <div className="absolute inset-0 z-45 bg-black/30 animate-fade-in [-webkit-app-region:no-drag]" onClick={() => setIsSettingsOpen(false)} />
        <div className="fixed z-55 flex w-[350px] flex-col animate-slide-in-left [-webkit-app-region:no-drag] rounded-2xl shadow-2xl" style={{ top: 24, left: 24, bottom: 24, background: "#F0F0F0", borderRight: "1px solid rgba(255,255,255,0.8)" }}>
          <div className="flex items-center px-5 py-4 border-b border-gray-300 shadow-[0_1px_0_white]"><span className="flex-1 text-center text-base font-medium tracking-wider text-gray-700 [text-shadow:0_1px_1px_rgba(255,255,255,0.9)]">设置</span><button onClick={() => setIsSettingsOpen(false)} className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full text-gray-400 hover:bg-gray-300/50 hover:text-gray-600 active:scale-95 transition-all"><svg width="12" height="12" viewBox="0 0 12 12"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg></button></div>
          <div className="flex-1 overflow-y-auto p-6 playlist-scrollbar">
            <div className="pb-5 border-b border-gray-300 shadow-[0_1px_0_white]"><p className="text-xs mb-3 tracking-wide text-gray-700 [text-shadow:0_1px_1px_rgba(255,255,255,0.9)]">音量</p><div className="flex items-center gap-3"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#9a9aa0" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" /><path d="M15.54 8.46a5 5 0 010 7.07" /><path d="M19.07 4.93a10 10 0 010 14.14" /></svg><input type="range" min={0} max={1} step={0.01} value={volume} onChange={handleVolumeChange} className="h-1.5 flex-1 cursor-pointer appearance-none rounded-full [&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:w-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-gray-600 [&::-webkit-slider-thumb]:shadow-[0_2px_4px_rgba(0,0,0,0.3),inset_0_1px_0_rgba(255,255,255,0.35)] [&::-webkit-slider-thumb]:cursor-pointer [&::-webkit-slider-thumb]:transition-transform [&::-webkit-slider-thumb]:hover:scale-110 [&::-webkit-slider-thumb]:active:scale-95" style={{ background: `linear-gradient(to right, #52525B ${volume * 100}%, #D4D4D8 ${volume * 100}%)`, boxShadow: "inset 0 1px 3px rgba(0,0,0,0.2)" }} /></div></div>
            <div className="flex items-center justify-between py-5 border-b border-gray-300 shadow-[0_1px_0_white]"><p className="text-xs tracking-wide text-gray-700 [text-shadow:0_1px_1px_rgba(255,255,255,0.9)]">淡入淡出</p><Toggle value={fadeEnabled} onChange={setFadeEnabled} /></div>
            <div className="pt-5"><div className="flex items-center justify-between"><p className="text-xs tracking-wide text-gray-700 [text-shadow:0_1px_1px_rgba(255,255,255,0.9)]">音量平衡</p><Toggle value={replayGainEnabled} onChange={setReplayGainEnabled} /></div><p className="text-xs mt-1.5 leading-relaxed text-gray-500 [text-shadow:0_1px_1px_rgba(255,255,255,0.9)]">根据音频标签自动平衡音量（开发中）</p></div>
          </div>
          <div className="px-5 py-2 text-center border-t border-gray-300 shadow-[inset_0_1px_0_rgba(255,255,255,0.85)]"><p className="text-xs tracking-wide text-gray-500 [text-shadow:0_1px_1px_rgba(255,255,255,0.9)]">Smartisan Vinyl Player</p></div>
        </div>
      </>)}

      {isPlaylistOpen && (<>
        <div className="absolute inset-0 z-40 bg-black/30 animate-fade-in [-webkit-app-region:no-drag]" onClick={() => { setIsPlaylistOpen(false); setActiveMenuIndex(null); setIsBatchMode(false); setSelectedIndices(new Set()); }} />
        <div className="fixed z-50 flex w-[350px] flex-col animate-slide-in-right [-webkit-app-region:no-drag] rounded-2xl shadow-2xl" style={{ top: 24, right: 24, bottom: 24, background: "#F0F0F0", borderLeft: "1px solid rgba(255,255,255,0.8)" }}>
          <div className="flex items-center px-5 py-4" style={dividerStyle}><span className="flex-1 text-center text-base font-medium tracking-wider" style={{ color: "#4a4a50", textShadow: "0 1px 1px white" }}>{selectedPlaylistId ? selectedPlaylist?.name ?? "歌单" : "播放列表"}</span><button onClick={() => { setIsPlaylistOpen(false); setSelectedPlaylistId(null); setActiveMenuIndex(null); setIsBatchMode(false); setSelectedIndices(new Set()); }} className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full text-gray-400 hover:bg-gray-300/50 hover:text-gray-600 active:scale-95 transition-all"><svg width="12" height="12" viewBox="0 0 12 12"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg></button></div>
          {!selectedPlaylistId && (<div className="flex mx-4 mt-3 mb-0 rounded-lg p-0.5" style={{ background: "#d5d5da", boxShadow: "inset 0 1px 2px rgba(0,0,0,0.08)" }}>{(["current", "saved"] as const).map((tab) => { const active = playlistTab === tab; return (<button key={tab} onClick={() => { setPlaylistTab(tab); setActiveMenuIndex(null); setIsBatchMode(false); setSelectedIndices(new Set()); }} className="flex-1 py-1.5 text-xs font-medium rounded-md tracking-wide transition-all duration-150" style={active ? { background: "#c4c4c8", boxShadow: "inset 0 1px 2px rgba(0,0,0,0.12)", color: "#4a4a50", textShadow: "0 1px 0 rgba(255,255,255,0.4)" } : { background: "transparent", color: "#8a8a90", textShadow: "0 1px 0 rgba(255,255,255,0.5)" }}>{tab === "current" ? "当前播放" : "我的歌单"}</button>); })}</div>)}

          {!selectedPlaylistId && playlistTab === "current" && (<>
            {playlist.length > 0 && (<div className="flex items-center justify-end mt-2 mr-2" style={{ borderBottom: "1px solid #ceced4", boxShadow: "0 1px 0 rgba(255,255,255,0.85)" }}><button onClick={toggleBatchMode} className="px-3 py-1.5 mb-2 rounded text-xs font-medium tracking-wide active:scale-95 transition-all duration-150 cursor-pointer shadow-sm active:shadow-inner border border-white/50" style={isBatchMode ? { background: "#c4c4c8", color: "#4a4a50", textShadow: "0 1px 0 rgba(255,255,255,0.4)" } : { background: "#e0e0e0", color: "#55555a", textShadow: "0 1px 1px white" }}>{isBatchMode ? "退出多选" : "多选"}</button></div>)}
            <div className="flex-1 overflow-y-auto playlist-scrollbar">
              {playlist.map((track, i) => {
                const isActive = i === currentIndex;
                const isSelected = selectedIndices.has(i);
                return (<div key={track.url} className="relative">
                  <button onClick={() => { if (isBatchMode) { toggleSelectIndex(i); } else { selectAndPlay(i); } }} className="flex w-full items-center gap-3.5 px-5 py-4 text-left transition-colors hover:bg-gray-300/25" style={{ borderTop: "1px solid #ceced4", borderBottom: "1px solid rgba(255,255,255,0.85)" }}>
                    <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center">
                      {isBatchMode ? (<span className="inline-block w-4 h-4 rounded-full" style={isSelected ? { background: "#d0d0d0", boxShadow: "inset 0 2px 4px rgba(0,0,0,0.25), 0 1px 0 rgba(255,255,255,0.5)" } : { background: "#d0d0d0", boxShadow: "inset 0 2px 4px rgba(0,0,0,0.2), 0 1px 0 rgba(255,255,255,0.5)" }}>{isSelected && (<span className="inline-block w-full h-full rounded-full" style={{ background: "radial-gradient(circle at 40% 35%, #ff5555 0%, #cc2222 100%)", boxShadow: "0 0 4px #ee3333, inset 0 1px 0 rgba(255,255,255,0.3)" }} />)}</span>) : isActive ? (<span className="inline-block h-[8px] w-[8px] rounded-full" style={{ backgroundColor: "#ee3333", boxShadow: isPlaying ? "0 0 6px #ee3333, 0 0 12px rgba(238,51,51,0.4)" : "0 0 2px rgba(238,51,51,0.5)", animation: isPlaying ? "fade-in 1.2s ease-in-out infinite alternate" : "none" }} />) : (<span className="text-xs tabular-nums" style={{ color: "#b0b0b6" }}>{i + 1}</span>)}
                    </span>
                    <span className="truncate text-[15px] tracking-wide flex-1" style={{ color: isActive && !isBatchMode ? "#cc2222" : "#4a4a50", fontWeight: isActive && !isBatchMode ? 600 : 400, textShadow: "0 1px 1px white" }}>{stripExt(track.name)}</span>
                    {savedPlaylists.length > 0 && !isBatchMode && (<button onClick={(e) => { e.stopPropagation(); setActiveMenuIndex(activeMenuIndex === i ? null : i); }} className="flex-shrink-0 h-6 w-6 items-center justify-center rounded-full hover:bg-gray-300/60 active:scale-90 transition-all" style={{ color: activeMenuIndex === i ? "#505055" : "#aaaab0", display: "flex" }} title="添加到歌单"><svg width="12" height="12" viewBox="0 0 12 12"><path d="M6 1v10M1 6h10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg></button>)}
                  </button>
                  {activeMenuIndex === i && !isBatchMode && (<div className={`absolute right-4 z-[100] rounded-lg min-w-[150px] ${i < playlist.length / 2 ? "top-10" : "bottom-10"}`} style={{ background: "#f5f5f5", boxShadow: "0 8px 32px rgba(0,0,0,0.28), 0 2px 8px rgba(0,0,0,0.14), 0 0 0 1px rgba(0,0,0,0.04)", border: "1px solid rgba(255,255,255,0.8)" }}><p className="px-4 py-2.5 text-[11px] tracking-wide" style={{ color: "#9a9aa0", textShadow: "0 1px 1px white" }}>添加到歌单</p><div style={{ borderTop: "1px solid #d0d0d6", boxShadow: "0 1px 0 rgba(255,255,255,0.7)" }} />{savedPlaylists.map((sp) => (<button key={sp.id} onClick={(e) => { e.stopPropagation(); addSongToPlaylist(sp.id, track); }} className="w-full text-left px-4 py-3 text-xs tracking-wide transition-all hover:bg-gray-200" style={{ color: "#4a4a50", textShadow: "0 1px 1px white", boxShadow: "inset 0 1px 0 rgba(255,255,255,0.5)" }}>{sp.name}</button>))}</div>)}
                </div>);
              })}
            </div>
            {isBatchMode ? (<div className="relative" style={{ borderTop: "1px solid rgba(255,255,255,0.8)", boxShadow: "0 -4px 10px rgba(0,0,0,0.1)" }}><div className="flex items-center justify-between px-5 py-3" style={{ background: "#d5d5da" }}><span className="text-xs tracking-wide whitespace-nowrap" style={{ color: "#6a6a70", textShadow: "0 1px 1px white" }}>已选 {selectedIndices.size} 首</span><div className="flex items-center gap-3"><button onClick={selectedIndices.size === playlist.length ? deselectAll : selectAll} className="px-4 py-2 rounded-md text-sm font-medium text-gray-700 tracking-wide whitespace-nowrap active:scale-95 transition-all duration-150 shadow-md active:shadow-inner border border-white/60" style={{ background: "#e6e6e6", textShadow: "0 1px 1px white" }}>{selectedIndices.size === playlist.length ? "取消全选" : "全选"}</button><div className="relative"><button onClick={() => { if (savedPlaylists.length > 0) setBatchMenuOpen((v) => !v); }} disabled={selectedIndices.size === 0} className="px-4 py-2 rounded-md text-sm font-medium text-gray-700 tracking-wide whitespace-nowrap active:scale-95 transition-all duration-150 shadow-md active:shadow-inner border border-white/60 disabled:opacity-30" style={{ background: "#e6e6e6", textShadow: "0 1px 1px white" }}>添加到歌单</button>{batchMenuOpen && (<div className="absolute bottom-full right-0 z-[100] mb-2 rounded-lg min-w-[150px]" style={{ background: "#f5f5f5", boxShadow: "0 8px 32px rgba(0,0,0,0.28), 0 2px 8px rgba(0,0,0,0.14), 0 0 0 1px rgba(0,0,0,0.04)", border: "1px solid rgba(255,255,255,0.8)" }}><p className="px-4 py-2.5 text-[11px] tracking-wide" style={{ color: "#9a9aa0", textShadow: "0 1px 1px white" }}>选择目标歌单</p><div style={{ borderTop: "1px solid #d0d0d6", boxShadow: "0 1px 0 rgba(255,255,255,0.7)" }} />{savedPlaylists.map((sp) => (<button key={sp.id} onClick={() => batchAddToPlaylist(sp.id)} className="w-full text-left px-4 py-3 text-xs tracking-wide transition-all hover:bg-gray-200" style={{ color: "#4a4a50", textShadow: "0 1px 1px white", boxShadow: "inset 0 1px 0 rgba(255,255,255,0.5)" }}>{sp.name}</button>))}{savedPlaylists.length === 0 && (<p className="px-4 py-3 text-xs tracking-wide" style={{ color: "#aaaab0" }}>暂无歌单</p>)}</div>)}</div></div></div></div>) : (<div className="px-5 py-2 text-center" style={{ ...dividerStyle, boxShadow: "inset 0 1px 0 rgba(255,255,255,0.85)" }}><p className="text-xs tracking-wide" style={{ color: "#9a9aa0", textShadow: "0 1px 1px white" }}>共 {playlist.length} 首歌曲</p></div>)}
          </>)}

          {!selectedPlaylistId && playlistTab === "saved" && (<div className="flex-1 overflow-y-auto playlist-scrollbar relative">
            <button onClick={openCreatePlaylistDialog} className="flex w-full items-center gap-2 px-5 py-3 text-left transition-colors hover:bg-gray-300/25" style={{ borderBottom: "1px solid #ceced4", boxShadow: "0 1px 0 rgba(255,255,255,0.85)" }}><span className="flex h-7 w-7 items-center justify-center rounded-full flex-shrink-0" style={{ background: "linear-gradient(180deg, #f4f4f6 0%, #dcdce0 100%)", boxShadow: "0 2px 6px rgba(0,0,0,0.18), 0 1px 2px rgba(0,0,0,0.1), inset 0 1px 0 rgba(255,255,255,0.7)" }}><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="#6a6a70" strokeWidth="2" strokeLinecap="round"><path d="M7 1v12M1 7h12" /></svg></span><span className="text-sm tracking-wide" style={{ color: "#4a4a50", textShadow: "0 1px 1px white" }}>新建歌单</span></button>
            {isCreatingPlaylist && (<div className="absolute inset-0 z-10 flex items-start justify-center pt-14"><div className="absolute inset-0 bg-black/20" onClick={() => setIsCreatingPlaylist(false)} /><div className="relative w-[280px] bg-[#e8e8e8] p-6 rounded-xl flex flex-col gap-4 border border-white shadow-[0_20px_50px_rgba(0,0,0,0.4)]"><p className="text-center text-sm font-medium tracking-wider text-gray-700 [text-shadow:0_1px_1px_rgba(255,255,255,0.9)]">新建歌单</p><input type="text" value={newPlaylistName} onChange={(e) => setNewPlaylistName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") confirmCreatePlaylist(); }} placeholder="歌单名称" autoFocus className="w-full h-10 px-3 text-sm tracking-wide rounded-md outline-none placeholder-gray-400 bg-[#d1d1d1] text-gray-700 [text-shadow:0_1px_1px_rgba(255,255,255,0.9)]" style={{ boxShadow: "inset 0 3px 6px rgba(0,0,0,0.2)", borderBottom: "1px solid rgba(255,255,255,0.8)" }} /><div className="flex gap-4 mt-6"><button onClick={() => setIsCreatingPlaylist(false)} className="flex-1 py-2.5 rounded-md border border-gray-300 bg-gradient-to-b from-[#fcfcfc] to-[#e6e6e6] shadow-[0_2px_4px_rgba(0,0,0,0.1),inset_0_1px_0_white] active:shadow-[inset_0_2px_5px_rgba(0,0,0,0.2)] active:bg-[#e0e0e0] text-sm font-medium text-gray-700 [text-shadow:0_1px_1px_white] active:scale-[0.97] transition-all duration-150">取消</button><button onClick={confirmCreatePlaylist} className="flex-1 py-2.5 rounded-md border border-gray-300 bg-gradient-to-b from-[#fcfcfc] to-[#e6e6e6] shadow-[0_2px_4px_rgba(0,0,0,0.1),inset_0_1px_0_white] active:shadow-[inset_0_2px_5px_rgba(0,0,0,0.2)] active:bg-[#e0e0e0] text-sm font-medium text-gray-700 [text-shadow:0_1px_1px_white] active:scale-[0.97] transition-all duration-150">新建</button></div></div></div>)}
            {savedPlaylists.length === 0 && !isCreatingPlaylist ? (<p className="px-5 py-8 text-center text-xs tracking-wide" style={{ color: "#aaaab0", textShadow: "0 1px 1px white" }}>暂无歌单，点击上方按钮创建</p>) : (savedPlaylists.map((sp) => (<button key={sp.id} onClick={() => setSelectedPlaylistId(sp.id)} className="flex w-full items-center justify-between px-5 py-4 text-left transition-colors hover:bg-gray-300/25" style={{ borderTop: "1px solid #ceced4", borderBottom: "1px solid rgba(255,255,255,0.85)" }}><div className="flex-1 min-w-0"><p className="text-sm tracking-wide truncate" style={{ color: "#4a4a50", textShadow: "0 1px 1px white" }}>{sp.name}</p><p className="text-xs mt-0.5" style={{ color: "#9a9aa0", textShadow: "0 1px 1px white" }}>{sp.songs.length} 首歌曲</p></div><button onClick={(e) => { e.stopPropagation(); deletePlaylist(sp.id); }} className="flex-shrink-0 h-7 w-7 items-center justify-center rounded-full text-gray-400 hover:bg-red-100/60 hover:text-red-400 active:scale-90 transition-all ml-2" title="删除歌单" style={{ display: "flex" }}><svg width="12" height="12" viewBox="0 0 12 12"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg></button></button>)))}
          </div>)}

          {selectedPlaylistId && selectedPlaylist && (<>
            <div className="flex items-center justify-between px-5 py-3" style={dividerStyle}><button onClick={() => setSelectedPlaylistId(null)} className="flex items-center gap-1 text-xs tracking-wide transition-colors hover:text-gray-600" style={{ color: "#6a6a70", textShadow: "0 1px 1px white" }}><svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M7 1L3 5l4 4" /></svg>返回</button><span className="text-xs tracking-wide" style={{ color: "#9a9aa0", textShadow: "0 1px 1px white" }}>{selectedPlaylist.songs.length} 首</span></div>
            <div className="flex-1 overflow-y-auto playlist-scrollbar">
              {selectedPlaylist.songs.length === 0 ? (<p className="px-5 py-8 text-center text-xs tracking-wide" style={{ color: "#aaaab0", textShadow: "0 1px 1px white" }}>歌单为空，从当前播放列表添加歌曲</p>) : (selectedPlaylist.songs.map((song, i) => (<div key={`${song.url}-${i}`} onClick={() => { setPlaylist([...selectedPlaylist.songs]); setCurrentIndex(i); setIsPlaying(true); setIsPlaylistOpen(false); }} className="flex items-center gap-3 px-5 py-3 text-left transition-colors hover:bg-gray-300/25 cursor-pointer" style={{ borderTop: "1px solid #ceced4", borderBottom: "1px solid rgba(255,255,255,0.85)" }}><span className="text-xs tabular-nums flex-shrink-0 w-5 text-center" style={{ color: "#b0b0b6" }}>{i + 1}</span><span className="truncate text-sm tracking-wide flex-1" style={{ color: "#4a4a50", textShadow: "0 1px 1px white" }}>{stripExt(song.name)}</span><button onClick={(e) => { e.stopPropagation(); removeSongFromPlaylist(selectedPlaylist.id, i); }} className="flex-shrink-0 h-6 w-6 items-center justify-center rounded-full opacity-0 hover:opacity-100 hover:bg-red-100/60 text-gray-400 hover:text-red-400 active:scale-90 transition-all" style={{ display: "flex" }}><svg width="10" height="10" viewBox="0 0 10 10"><path d="M1 1l8 8M9 1L1 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg></button></div>)))}
            </div>
            <div className="p-4" style={{ background: "#f0f0f0", borderTop: "1px solid rgba(255,255,255,0.8)", boxShadow: "0 -4px 10px rgba(0,0,0,0.1)" }}>
              <button onClick={() => playSavedPlaylist(selectedPlaylist)} disabled={selectedPlaylist.songs.length === 0} className="w-full py-3 rounded-lg text-base font-semibold text-gray-700 tracking-wider active:scale-[0.98] transition-transform duration-150 disabled:opacity-30 shadow-md active:shadow-inner border border-white/60" style={{ background: "linear-gradient(180deg, #fdfdfd 0%, #dcdcdc 100%)", textShadow: "0 1px 1px white" }}>播放此歌单</button>
            </div>
          </>)}
        </div>
      </>)}
    </div>
  );
}
