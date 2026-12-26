'use client';

import { useState, useEffect, useRef, useMemo } from 'react';
import {
  Maximize,
  RefreshCw,
  AlertCircle,
  ShieldAlert,
  Shield,
  Cpu,
  Play,
  Pause,
  Volume2,
  Volume1,
  VolumeX,
} from 'lucide-react';
import EightyTwoBadge from './EightyTwoBadge';
import {
  loadHlsJs,
  loadShakaPlayer,
  loadMpegtsJs,
  resolveChannelStreamType,
  sanitizeDrmKeys,
} from '@/lib/utils/playerScripts';

export default function StreamPlayer({ streamUrl, channels, matchTitle, matchStatus }) {
  const isUpcoming = matchStatus === 'upcoming';
  const [bypassUpcoming, setBypassUpcoming] = useState(false);
  const showUpcomingGate = isUpcoming && !bypassUpcoming;

  const [activeChannel, setActiveChannel] = useState(0);
  const [forcedProxyMap, setForcedProxyMap] = useState({});
  const [reloadNonce, setReloadNonce] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [streamStatus, setStreamStatus] = useState('loading');

  const [isPlaying, setIsPlaying] = useState(true);
  const [volume, setVolume] = useState(0.8);
  const [isMuted, setIsMuted] = useState(false);
  const [sandboxShield, setSandboxShield] = useState(false);
  const [isTheaterMode, setIsTheaterMode] = useState(false);

  const iframeRef = useRef(null);
  const videoRef = useRef(null);
  const playerRef = useRef(null);
  const hlsInstanceRef = useRef(null);
  const shakaInstanceRef = useRef(null);
  const mpegtsInstanceRef = useRef(null);
  const destroyChainRef = useRef(Promise.resolve());
  const attemptsRef = useRef(0);
  const iframeTimeoutRef = useRef(null);

  const allChannels = useMemo(() => {
    const valid = (channels || []).filter(
      (ch) =>
        ch &&
        ch.url &&
        !ch.url.toLowerCase().includes('watchfooty') &&
        !ch.name?.toLowerCase().includes('watchfooty') &&
        !ch.url.toLowerCase().includes('v3.cdnlive.tv')
    );

    if (valid.length > 0) return valid;

    if (
      streamUrl &&
      !streamUrl.toLowerCase().includes('watchfooty') &&
      !streamUrl.toLowerCase().includes('v3.cdnlive.tv')
    ) {
      return [{ name: '82 Server 1', url: streamUrl, proxiedUrl: streamUrl }];
    }

    return [];
  }, [channels, streamUrl]);

  // Reset state if channel list identity changes (e.g. navigating between matches)
  const channelsSignature = useMemo(
    () => allChannels.map((c) => c.url).join('|'),
    [allChannels]
  );

  useEffect(() => {
    setActiveChannel(0);
    setForcedProxyMap({});
    attemptsRef.current = 0;
  }, [channelsSignature]);

  const safeChannelIdx = activeChannel < allChannels.length ? activeChannel : 0;
  const currentChannel = allChannels[safeChannelIdx] || null;
  const rawChannelUrl =
    currentChannel?.url ||
    currentChannel?.proxiedUrl ||
    (streamUrl && !streamUrl.toLowerCase().includes('watchfooty') ? streamUrl : '');

  const streamType = resolveChannelStreamType(currentChannel, rawChannelUrl);
  const isDash = streamType === 'dash';
  const isHls = streamType === 'hls';
  const isFlv = streamType === 'flv';
  const isMp4 = streamType === 'mp4';
  const isDirectVideo = isHls || isDash || isFlv || isMp4;

  const canUseProxy = Boolean(
    isDash ? currentChannel?.dashProxyBase : currentChannel?.proxyUrl
  );
  const useProxy = Boolean(
    canUseProxy && (forcedProxyMap[safeChannelIdx] || currentChannel?.preferProxy)
  );

  const effectiveUrl = useMemo(() => {
    if (!rawChannelUrl) return '';
    if (!isDash && useProxy && currentChannel?.proxyUrl) {
      return currentChannel.proxyUrl;
    }
    return rawChannelUrl;
  }, [rawChannelUrl, isDash, useProxy, currentChannel?.proxyUrl]);

  const autoAdvanceSource = () => {
    attemptsRef.current += 1;
    if (attemptsRef.current >= Math.max(allChannels.length, 1)) {
      console.warn('[82 Player] All available stream servers exhausted.');
      setIsLoading(false);
      setStreamStatus('error');
      return;
    }
    setActiveChannel((prev) => (prev + 1) % Math.max(allChannels.length, 1));
  };

  const manualNextSource = () => {
    if (allChannels.length === 0) return;
    attemptsRef.current = 0;
    setStreamStatus('loading');
    setIsLoading(true);
    if (allChannels.length > 1) {
      setActiveChannel((prev) => (prev + 1) % allChannels.length);
    } else {
      setReloadNonce((n) => n + 1);
    }
  };

  const handleLoad = () => {
    setIsLoading(false);
    setStreamStatus('active');
    if (iframeTimeoutRef.current) clearTimeout(iframeTimeoutRef.current);
  };

  const handleError = () => {
    setIsLoading(false);
    if (allChannels.length > 1) {
      autoAdvanceSource();
    } else {
      setStreamStatus('error');
    }
    if (iframeTimeoutRef.current) clearTimeout(iframeTimeoutRef.current);
  };

  // Unified async-safe video engine lifecycle (DASH / HLS / FLV / MP4)
  useEffect(() => {
    if (showUpcomingGate || !isDirectVideo || !effectiveUrl || !videoRef.current) return;

    const video = videoRef.current;
    let cancelled = false;
    let handledFailure = false;
    let hasStartedPlayback = false;
    let startupTimer = null;
    let stallTimer = null;
    let cleanupListeners = () => {};

    const clearTimers = () => {
      if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = null;
      }
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };

    const markActive = () => {
      if (cancelled) return;
      hasStartedPlayback = true;
      attemptsRef.current = 0;
      clearTimers();
      setIsLoading(false);
      setStreamStatus('active');
    };

    // Sync persisted volume/mute preferences onto fresh <video> element
    try {
      video.volume = volume;
      video.muted = isMuted;
    } catch {}

    const attemptAutoPlay = () => {
      if (cancelled) return;
      const playPromise = video.play();
      if (playPromise !== undefined) {
        playPromise.catch((err) => {
          if (cancelled) return;
          if (err?.name === 'AbortError') return;
          video.muted = true;
          setIsMuted(true);
          video.play().catch(() => {});
        });
      }
    };

    const failOver = (reason) => {
      if (cancelled || handledFailure) return;
      handledFailure = true;
      clearTimers();

      // Before switching servers, retry THIS same server through the signed CORS/Header proxy if not tried yet
      if (!useProxy && canUseProxy) {
        console.warn(`[82 Player] Direct playback failed (${reason}), retrying via 82 Stream Proxy...`);
        setForcedProxyMap((prev) => ({ ...prev, [safeChannelIdx]: true }));
        return;
      }

      console.warn(`[82 Player] Stream failed (${reason}), advancing to next server...`);
      if (allChannels.length > 1) {
        autoAdvanceSource();
      } else {
        setIsLoading(false);
        setStreamStatus('error');
      }
    };

    const teardownActivePlayers = async () => {
      cleanupListeners();
      cleanupListeners = () => {};

      if (hlsInstanceRef.current) {
        try {
          hlsInstanceRef.current.destroy();
        } catch {}
        hlsInstanceRef.current = null;
      }

      if (mpegtsInstanceRef.current) {
        try {
          mpegtsInstanceRef.current.pause();
          mpegtsInstanceRef.current.unload();
          mpegtsInstanceRef.current.detachMediaElement();
          mpegtsInstanceRef.current.destroy();
        } catch {}
        mpegtsInstanceRef.current = null;
      }

      if (shakaInstanceRef.current) {
        const prevShaka = shakaInstanceRef.current;
        shakaInstanceRef.current = null;
        try {
          await prevShaka.destroy();
        } catch {}
      }

      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {}
    };

    setIsLoading(true);
    setStreamStatus('loading');
    setIsPlaying(true);

    // Watchdog: if stream hasn't started playing within 12s, try proxy or switch server
    startupTimer = setTimeout(() => {
      if (!hasStartedPlayback) {
        failOver('startup timeout (12s)');
      }
    }, 12000);

    const initPlayer = async () => {
      // Wait for any previous async destroy (especially Shaka EME MediaKeys detachment) to complete first
      await destroyChainRef.current;
      if (cancelled) return;

      await teardownActivePlayers();
      if (cancelled) return;

      if (isDash) {
        try {
          await loadShakaPlayer();
        } catch (err) {
          failOver(`shaka script load: ${err?.message || err}`);
          return;
        }
        if (cancelled) return;

        if (!window.shaka?.Player?.isBrowserSupported?.()) {
          failOver('DASH unsupported by browser');
          return;
        }

        const player = new window.shaka.Player();
        shakaInstanceRef.current = player;

        try {
          await player.attach(video);
        } catch (err) {
          failOver(`shaka attach: ${err?.message || err}`);
          return;
        }
        if (cancelled) {
          player.destroy().catch(() => {});
          return;
        }

        // Route DASH manifest + segment requests through origin-scoped signed proxy when proxy mode is active
        if (useProxy && currentChannel?.dashProxyBase) {
          let manifestOrigin = '';
          try {
            manifestOrigin = new URL(effectiveUrl).origin;
          } catch {}
          if (manifestOrigin) {
            const proxyBase = currentChannel.dashProxyBase;
            player.getNetworkingEngine()?.registerRequestFilter((_type, request) => {
              request.uris = request.uris.map((uri) => {
                try {
                  if (new URL(uri).origin === manifestOrigin) {
                    return `${proxyBase}&target=${encodeURIComponent(uri)}`;
                  }
                } catch {}
                return uri;
              });
            });
          }
        }

        const cleanDrm = sanitizeDrmKeys(currentChannel?.drm);
        player.configure({
          drm: cleanDrm
            ? {
                clearKeys: {
                  [cleanDrm.kid]: cleanDrm.key,
                },
              }
            : undefined,
          streaming: {
            bufferingGoal: 20,
            rebufferingGoal: 2,
            bufferBehind: 20,
            ignoreTextStreamFailures: true,
            gapDetectionThreshold: 0.5,
            gapJumpTimerTime: 0.25,
            stallEnabled: true,
            stallThreshold: 2.5,
            stallSkip: 0.5,
            retryParameters: {
              maxAttempts: 3,
              baseDelay: 800,
              backoffFactor: 1.5,
              timeout: 9000,
            },
          },
          manifest: {
            retryParameters: {
              maxAttempts: 2,
              baseDelay: 800,
              timeout: 9000,
            },
            dash: {
              autoCorrectDrift: true,
              ignoreMinBufferTime: true,
            },
          },
        });

        const onShakaError = (event) => {
          const error = event.detail || event;
          if (error && error.severity === 1) {
            console.info('[82 Player DASH] Recoverable error:', error.code || error);
            return;
          }
          failOver(`shaka critical error ${error?.code || 'unknown'}`);
        };
        player.addEventListener('error', onShakaError);

        const onPlaying = () => markActive();
        video.addEventListener('playing', onPlaying);
        cleanupListeners = () => {
          video.removeEventListener('playing', onPlaying);
        };

        try {
          await player.load(effectiveUrl);
          if (cancelled) return;
          setStreamStatus('active');
          attemptAutoPlay();
        } catch (err) {
          if (cancelled || err?.code === 7000) return; // 7000 = LOAD_INTERRUPTED
          failOver(`shaka load error ${err?.code || err?.message || err}`);
        }
        return;
      }

      if (isHls) {
        let hlsLibReady = false;
        try {
          await loadHlsJs();
          hlsLibReady = Boolean(window.Hls?.isSupported?.());
        } catch {
          hlsLibReady = false;
        }
        if (cancelled) return;

        if (hlsLibReady && window.Hls) {
          const hls = new window.Hls({
            enableWorker: true,
            lowLatencyMode: false,
            liveSyncDurationCount: 3,
            liveMaxLatencyDurationCount: 6,
            maxBufferLength: 30,
            maxMaxBufferLength: 60,
            maxBufferSize: 60 * 1024 * 1024,
            manifestLoadingTimeOut: 9000,
            manifestLoadingMaxRetry: 1,
            manifestLoadingRetryDelay: 700,
            levelLoadingTimeOut: 10000,
            levelLoadingMaxRetry: 2,
            levelLoadingRetryDelay: 800,
            fragLoadingTimeOut: 12000,
            fragLoadingMaxRetry: 4,
            fragLoadingRetryDelay: 1000,
          });
          hlsInstanceRef.current = hls;

          const onPlaying = () => markActive();
          video.addEventListener('playing', onPlaying);
          cleanupListeners = () => {
            video.removeEventListener('playing', onPlaying);
          };

          hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
            if (cancelled) return;
            setStreamStatus('active');
            attemptAutoPlay();
          });

          hls.on(window.Hls.Events.FRAG_BUFFERED, () => {
            if (cancelled) return;
            if (stallTimer) {
              clearTimeout(stallTimer);
              stallTimer = null;
            }
            setIsLoading(false);
          });

          hls.on(window.Hls.Events.BUFFER_STALLED, () => {
            if (cancelled) return;
            setIsLoading(true);
            if (stallTimer) clearTimeout(stallTimer);
            stallTimer = setTimeout(() => {
              failOver('HLS 20s buffer stall');
            }, 20000);
          });

          let midPlaybackNetworkRetries = 0;
          let mediaErrorRetries = 0;

          hls.on(window.Hls.Events.ERROR, (_event, data) => {
            if (cancelled || !data.fatal) return;

            if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
              // Fail fast before playback starts (CORS code 0, HTTP 403/404/503, dead host)
              if (!hasStartedPlayback) {
                failOver(`HLS startup network error (${data.details || data.response?.code || 'network'})`);
                return;
              }
              midPlaybackNetworkRetries += 1;
              if (midPlaybackNetworkRetries <= 2) {
                console.warn(`[82 Player HLS] Mid-stream network drop (${midPlaybackNetworkRetries}/2), recovering...`);
                hls.startLoad();
              } else {
                failOver(`HLS persistent network error (${data.details})`);
              }
              return;
            }

            if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
              mediaErrorRetries += 1;
              if (mediaErrorRetries <= 2) {
                console.warn(`[82 Player HLS] Media error (${mediaErrorRetries}/2), recovering...`);
                hls.recoverMediaError();
              } else {
                failOver(`HLS persistent media error (${data.details})`);
              }
              return;
            }

            failOver(`HLS fatal error (${data.details || data.type})`);
          });

          hls.loadSource(effectiveUrl);
          hls.attachMedia(video);
          return;
        }

        // Native HLS fallback (iOS Safari)
        if (video.canPlayType('application/vnd.apple.mpegurl')) {
          const onLoadedMetadata = () => {
            markActive();
            attemptAutoPlay();
          };
          const onPlaying = () => markActive();
          const onNativeError = () => failOver('native HLS error');
          const onWaiting = () => {
            if (stallTimer) clearTimeout(stallTimer);
            stallTimer = setTimeout(() => failOver('native HLS 15s stall'), 15000);
          };

          video.addEventListener('loadedmetadata', onLoadedMetadata);
          video.addEventListener('playing', onPlaying);
          video.addEventListener('error', onNativeError);
          video.addEventListener('waiting', onWaiting);
          cleanupListeners = () => {
            video.removeEventListener('loadedmetadata', onLoadedMetadata);
            video.removeEventListener('playing', onPlaying);
            video.removeEventListener('error', onNativeError);
            video.removeEventListener('waiting', onWaiting);
          };

          video.src = effectiveUrl;
          video.load();
          return;
        }

        failOver('HLS unsupported');
        return;
      }

      if (isFlv) {
        try {
          await loadMpegtsJs();
        } catch (err) {
          failOver(`mpegts script load: ${err?.message || err}`);
          return;
        }
        if (cancelled) return;

        if (!window.mpegts?.isSupported?.()) {
          failOver('FLV/TS unsupported by browser');
          return;
        }

        const isRawTs = rawChannelUrl.toLowerCase().includes('.ts');
        const flvPlayer = window.mpegts.createPlayer(
          {
            type: isRawTs ? 'mpegts' : 'flv',
            isLive: true,
            url: effectiveUrl,
          },
          {
            enableWorker: true,
            enableStashBuffer: false,
            stashInitialSize: 128,
            liveBufferLatencyChasing: true,
            liveBufferLatencyMaxLatency: 4.0,
            liveBufferLatencyMinRemain: 0.8,
          }
        );
        mpegtsInstanceRef.current = flvPlayer;

        const onPlaying = () => markActive();
        const onCanPlay = () => {
          markActive();
          attemptAutoPlay();
        };
        video.addEventListener('playing', onPlaying);
        video.addEventListener('canplay', onCanPlay);
        cleanupListeners = () => {
          video.removeEventListener('playing', onPlaying);
          video.removeEventListener('canplay', onCanPlay);
        };

        flvPlayer.on(window.mpegts.Events.ERROR, (errorType, errorDetail) => {
          failOver(`mpegts error (${errorType}: ${errorDetail})`);
        });

        flvPlayer.attachMediaElement(video);
        flvPlayer.load();
        attemptAutoPlay();
        return;
      }

      if (isMp4) {
        const onCanPlay = () => {
          markActive();
          attemptAutoPlay();
        };
        const onPlaying = () => markActive();
        const onMp4Error = () => failOver('MP4 playback error');

        video.addEventListener('canplay', onCanPlay);
        video.addEventListener('playing', onPlaying);
        video.addEventListener('error', onMp4Error);
        cleanupListeners = () => {
          video.removeEventListener('canplay', onCanPlay);
          video.removeEventListener('playing', onPlaying);
          video.removeEventListener('error', onMp4Error);
        };

        video.src = effectiveUrl;
        video.load();
      }
    };

    initPlayer();

    return () => {
      cancelled = true;
      clearTimers();
      destroyChainRef.current = destroyChainRef.current
        .catch(() => {})
        .then(() => teardownActivePlayers());
    };
  }, [
    showUpcomingGate,
    effectiveUrl,
    rawChannelUrl,
    isDirectVideo,
    isHls,
    isDash,
    isFlv,
    isMp4,
    useProxy,
    canUseProxy,
    safeChannelIdx,
    currentChannel?.dashProxyBase,
    currentChannel?.drm?.kid,
    currentChannel?.drm?.key,
    allChannels.length,
    reloadNonce,
  ]);

  // General connection timeout for iframes
  useEffect(() => {
    if (showUpcomingGate || isDirectVideo || !effectiveUrl) return;
    setIsLoading(true);
    setStreamStatus('loading');
    const timeout = setTimeout(() => {
      setIsLoading(false);
      setStreamStatus('active');
    }, 8000);
    iframeTimeoutRef.current = timeout;
    return () => clearTimeout(timeout);
  }, [showUpcomingGate, effectiveUrl, isDirectVideo, reloadNonce]);

  const reloadStream = () => {
    attemptsRef.current = 0;
    setIsLoading(true);
    setStreamStatus('loading');
    if (isDirectVideo) {
      setReloadNonce((n) => n + 1);
    } else if (iframeRef.current) {
      iframeRef.current.src = effectiveUrl;
    }
  };

  const toggleFullscreen = () => {
    const el = playerRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      document.exitFullscreen();
    } else if (el.requestFullscreen) {
      el.requestFullscreen();
    }
  };

  const handlePlayPause = () => {
    const video = videoRef.current;
    if (!video) return;
    if (isPlaying) {
      video.pause();
      setIsPlaying(false);
    } else {
      video.play().catch(() => {});
      setIsPlaying(true);
    }
  };

  const handleVolumeChange = (e) => {
    const val = parseFloat(e.target.value);
    setVolume(val);
    if (videoRef.current) {
      videoRef.current.volume = val;
      videoRef.current.muted = val === 0;
      setIsMuted(val === 0);
    }
  };

  const handleMuteToggle = () => {
    if (videoRef.current) {
      const nextMute = !isMuted;
      videoRef.current.muted = nextMute;
      setIsMuted(nextMute);
      if (nextMute) {
        setVolume(0);
      } else {
        setVolume(0.8);
        videoRef.current.volume = 0.8;
      }
    }
  };

  const engineLabel = isDash
    ? '82 DASH Ultra Player'
    : isFlv
      ? '82 Low-Latency FLV Player'
      : '82 Ultra-Low Latency Player';

  return (
    <div className="w-full space-y-4">
      {/* Player window container */}
      <div
        ref={playerRef}
        className={`relative overflow-hidden bg-black shadow-2xl transition-all duration-500 ease-out group ${
          isTheaterMode
            ? 'w-screen relative left-1/2 right-1/2 -ml-[50vw] -mr-[50vw] rounded-none border-y border-[#1e2e48] h-[45vh] sm:h-[55vh] md:h-[65vh] lg:h-[70vh] xl:h-[75vh]'
            : 'w-full rounded-2xl border border-slate-200 dark:border-[#1e2e48]'
        }`}
        style={isTheaterMode ? undefined : { aspectRatio: '16/9' }}
      >
        {/* Loading Spinner Screen */}
        {!showUpcomingGate && isLoading && streamStatus !== 'error' && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center bg-[#07090f]">
            <div className="relative flex items-center justify-center">
              <EightyTwoBadge size={64} speed={1.8} />
            </div>
            <p className="mt-4 text-xs font-black uppercase tracking-widest text-[#ff6b35] font-mono">
              82 Live Engine Initializing...
            </p>
            <p className="mt-1 text-[11px] text-slate-400">
              {isDash
                ? useProxy
                  ? 'Connecting DASH Stream via 82 Proxy'
                  : 'Connecting DASH Live Stream'
                : isHls
                  ? useProxy
                    ? 'Connecting HLS Feed via 82 Proxy'
                    : 'Connecting HLS Direct Stream Feed'
                  : isFlv
                    ? 'Connecting FLV Live Feed'
                    : 'Resolving 82 Multi-Server Feed'}
            </p>
          </div>
        )}

        {/* Stream Load Error Screen */}
        {!showUpcomingGate && streamStatus === 'error' && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-[#07090f]/98 px-6 text-center">
            <div className="mb-3.5 flex h-12 w-12 items-center justify-center rounded-2xl bg-red-500/10 border border-red-500/20">
              <AlertCircle className="h-6 w-6 text-red-400" />
            </div>
            <p className="text-sm font-bold text-white">Stream Server Unavailable</p>
            <p className="mt-1.5 text-xs text-slate-400 max-w-sm">
              The selected feed is temporarily unreachable. Switch to an alternate server or retry.
            </p>
            <div className="mt-5 flex gap-2.5">
              {allChannels.length > 1 && (
                <button
                  onClick={manualNextSource}
                  className="rounded-lg bg-gradient-to-r from-[#ff6b35] to-[#e0531f] px-4 py-2 text-xs font-black text-white hover:from-[#ff8554] hover:to-[#ff6b35] transition-all shadow-lg shadow-[#ff6b35]/25 cursor-pointer"
                >
                  Switch Server
                </button>
              )}
              <button
                onClick={reloadStream}
                className="rounded-lg bg-[#141c2e] border border-[#1e2e48] px-4 py-2 text-xs font-bold text-slate-300 hover:text-white transition-colors cursor-pointer"
              >
                Retry Feed
              </button>
            </div>
          </div>
        )}

        {/* Video Player or Iframe Embed */}
        {isDirectVideo ? (
          <video
            key={`${streamType}-${safeChannelIdx}-${useProxy ? 'p' : 'd'}-${reloadNonce}`}
            ref={videoRef}
            className="absolute inset-0 h-full w-full object-contain bg-black cursor-pointer"
            playsInline
            onClick={handlePlayPause}
            onPlay={() => {
              setIsPlaying(true);
              setIsLoading(false);
            }}
            onPause={() => setIsPlaying(false)}
            onWaiting={() => setIsLoading(true)}
            onPlaying={() => {
              setIsLoading(false);
              setIsPlaying(true);
              setStreamStatus('active');
            }}
          />
        ) : !showUpcomingGate && effectiveUrl ? (
          sandboxShield ? (
            <iframe
              key={`${effectiveUrl}-${reloadNonce}-secured`}
              ref={iframeRef}
              src={effectiveUrl}
              className="absolute inset-0 h-full w-full"
              allowFullScreen
              allow="autoplay; fullscreen; encrypted-media"
              onLoad={handleLoad}
              onError={handleError}
              sandbox="allow-scripts allow-same-origin allow-forms allow-presentation"
            />
          ) : (
            <iframe
              key={`${effectiveUrl}-${reloadNonce}-compat`}
              ref={iframeRef}
              src={effectiveUrl}
              className="absolute inset-0 h-full w-full"
              allowFullScreen
              allow="autoplay; fullscreen; encrypted-media"
              onLoad={handleLoad}
              onError={handleError}
            />
          )
        ) : null}

        {/* Play Icon Center Overlay (When Paused) */}
        {!showUpcomingGate &&
          isDirectVideo &&
          !isPlaying &&
          (!isLoading || streamStatus === 'active') &&
          streamStatus !== 'error' && (
            <div
              onClick={handlePlayPause}
              className="absolute inset-0 z-10 flex items-center justify-center bg-black/40 backdrop-blur-[1.5px] cursor-pointer animate-fade-in"
            >
              <div className="flex h-16 w-16 items-center justify-center rounded-full bg-[#ff6b35] text-white shadow-[0_0_30px_rgba(255,107,53,0.7)] border border-white/20 transform scale-100 hover:scale-110 active:scale-95 transition-all duration-300">
                <Play className="h-7 w-7 fill-white ml-1" />
              </div>
            </div>
          )}

        {/* Upcoming Status Banner overlay */}
        {showUpcomingGate && (
          <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-black/90 px-6 text-center">
            <ShieldAlert className="h-10 w-10 text-[#ff6b35] mb-3" />
            <p className="text-sm font-bold text-white">Fixture Has Not Started Yet</p>
            <p className="mt-1 text-xs text-slate-400 max-w-xs">
              Live stream feeds will synchronize automatically near kick-off.
            </p>
            {allChannels.length > 0 && (
              <button
                onClick={() => setBypassUpcoming(true)}
                className="mt-4 rounded-lg bg-[#141c2e] hover:bg-[#1e2e48] border border-[#ff6b35]/40 px-4 py-2 text-xs font-bold text-[#ff6b35] transition-colors cursor-pointer"
              >
                Check Pre-Match Feed Anyway
              </button>
            )}
          </div>
        )}

        {/* Floating details overlay (Top left) */}
        <div className="absolute top-3 left-3 z-20 flex items-center gap-2 pointer-events-none">
          <span className="rounded-full bg-black/80 backdrop-blur-md border border-[#1e2e48] px-3 py-1 text-xs font-bold text-white shadow-lg">
            {matchTitle}
          </span>
          {streamStatus === 'active' && (matchStatus === 'live' || bypassUpcoming) && (
            <span className="flex items-center gap-1.5 rounded-full bg-red-600 border border-red-500/30 px-2.5 py-1 text-[10px] font-black uppercase tracking-wider text-white shadow-lg animate-pulse">
              <span className="h-1.5 w-1.5 rounded-full bg-white" />
              82 Live Stream
            </span>
          )}
        </div>

        {/* CUSTOM VIDEO CONTROLS OVERLAY (Only for Direct Video) */}
        {!showUpcomingGate && isDirectVideo && streamStatus === 'active' && (
          <div className="absolute bottom-0 left-0 right-0 z-20 p-4 bg-gradient-to-t from-black/95 via-black/40 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-300 flex flex-col gap-2.5">
            {/* Live timeline indicator */}
            <div className="flex items-center gap-3">
              <div className="h-1.5 flex-1 rounded-full bg-slate-800 overflow-hidden relative">
                <div className="absolute inset-y-0 left-0 right-0 bg-gradient-to-r from-[#ff6b35] to-orange-500 rounded-full" />
              </div>
              <span className="flex items-center gap-1 text-[10px] font-black uppercase text-red-500 tracking-wider">
                <span className="h-1.5 w-1.5 rounded-full bg-red-500 animate-ping" />
                Live
              </span>
            </div>

            {/* Custom Control Buttons Toolbar */}
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3.5">
                <button
                  onClick={handlePlayPause}
                  className="rounded-lg bg-white/10 hover:bg-white/20 p-2 text-white transition-all active:scale-90 cursor-pointer"
                  title={isPlaying ? 'Pause' : 'Play'}
                >
                  {isPlaying ? <Pause className="h-4 w-4 fill-white" /> : <Play className="h-4 w-4 fill-white" />}
                </button>

                <div className="flex items-center gap-2 group/volume">
                  <button
                    onClick={handleMuteToggle}
                    className="rounded-lg bg-white/10 hover:bg-white/20 p-2 text-white transition-all active:scale-90 cursor-pointer"
                    title={isMuted ? 'Unmute' : 'Mute'}
                  >
                    {isMuted ? (
                      <VolumeX className="h-4 w-4 text-slate-400" />
                    ) : volume < 0.4 ? (
                      <Volume1 className="h-4 w-4" />
                    ) : (
                      <Volume2 className="h-4 w-4" />
                    )}
                  </button>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.05"
                    value={volume}
                    onChange={handleVolumeChange}
                    className="w-0 group-hover/volume:w-20 focus:w-20 transition-all duration-300 h-1 appearance-none rounded-full bg-slate-800 accent-[#ff6b35] cursor-pointer outline-none"
                  />
                </div>

                <span className="inline-flex items-center gap-1.5 rounded-md bg-[#ff6b35]/15 border border-[#ff6b35]/30 px-2 py-0.5 text-[9px] font-black uppercase tracking-widest text-[#ff6b35]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#ff6b35] animate-ping" />
                  {engineLabel}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={reloadStream}
                  className="rounded-lg bg-white/10 hover:bg-white/20 p-2 text-slate-200 hover:text-white transition-all active:scale-90 cursor-pointer"
                  title="Reload 82 Server"
                >
                  <RefreshCw className="h-4 w-4" />
                </button>
                <button
                  onClick={toggleFullscreen}
                  className="rounded-lg bg-white/10 hover:bg-white/20 p-2 text-slate-200 hover:text-white transition-all active:scale-90 cursor-pointer"
                  title="Toggle Fullscreen"
                >
                  <Maximize className="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Dynamic Security/Compatibility Alert */}
      {!isDirectVideo && sandboxShield && (
        <div className="bg-orange-50 dark:bg-[#141c2e] border border-orange-200 dark:border-[#ff6b35]/25 rounded-xl p-4 text-xs text-slate-700 dark:text-slate-300 leading-relaxed animate-fade-in space-y-2.5 shadow-sm">
          <div className="flex items-center gap-2 text-[#ff6b35] font-black">
            <Shield className="h-4 w-4 text-[#ff6b35]" />
            <span>82 Ad-Shield Active (Popup &amp; Ad Blocker)</span>
          </div>
          <p className="text-[11.5px] text-slate-600 dark:text-[#8a96b8] leading-normal">
            The stream is contained in a secure sandbox preventing unauthorized redirects and intrusive advertisements.
          </p>
        </div>
      )}

      {/* Dynamic Action Toolbar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 glass-panel p-4 rounded-xl shadow-md border border-slate-200/80 dark:border-[#1e2e48]">
        {!isDirectVideo ? (
          <div className="flex items-center gap-3 bg-slate-100 dark:bg-[#07090f] p-2.5 rounded-lg border border-slate-200 dark:border-[#1e2e48] w-full lg:w-auto shadow-inner">
            <div className="flex flex-col text-left">
              <div className="flex items-center gap-1.5">
                <span className={`h-1.5 w-1.5 rounded-full ${sandboxShield ? 'bg-green-500' : 'bg-[#ff6b35] animate-pulse'}`} />
                <span className="text-[10px] font-black uppercase tracking-wider text-slate-700 dark:text-slate-300">
                  Ad-Shield {sandboxShield ? 'ON' : 'OFF'}
                </span>
              </div>
              <span className="text-[9px] text-slate-500 dark:text-[#8a96b8] mt-0.5 leading-none block">
                {sandboxShield ? 'Blocking redirects & popups' : 'Standard playback mode'}
              </span>
            </div>
            <button
              onClick={() => setSandboxShield(!sandboxShield)}
              className={`relative inline-flex h-5 w-9 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ml-auto lg:ml-2 ${
                sandboxShield ? 'bg-green-600' : 'bg-slate-300 dark:bg-[#141c2e]'
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                  sandboxShield ? 'translate-x-4' : 'translate-x-0'
                }`}
              />
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-2.5 text-left bg-slate-100 dark:bg-[#07090f] p-2.5 rounded-lg border border-slate-200 dark:border-[#1e2e48] w-full lg:w-auto shadow-inner">
            <div className="flex flex-col text-left">
              <span className="text-[10px] font-black uppercase tracking-wider text-[#ff6b35]">
                {engineLabel}
                {useProxy ? ' · Proxy Relay' : ''}
              </span>
              <span className="text-[10px] text-slate-500 dark:text-[#8a96b8] mt-0.5 leading-none block">
                Direct live stream feed decoded with zero advertisements.
              </span>
            </div>
          </div>
        )}

        <div className="flex items-center gap-2 bg-slate-100 dark:bg-[#07090f] p-1.5 rounded-lg border border-slate-200 dark:border-[#1e2e48] w-full lg:w-auto justify-end shadow-inner">
          <button
            onClick={reloadStream}
            className="rounded-md bg-white dark:bg-[#141c2e] hover:bg-slate-50 dark:hover:bg-[#1a2540] px-3 py-1.5 text-slate-700 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white transition-all active:scale-95 flex items-center gap-1.5 text-xs font-black border border-slate-200 dark:border-[#1e2e48] shadow-sm cursor-pointer"
            title="Reload 82 Server"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Reload</span>
          </button>

          <button
            onClick={() => setIsTheaterMode(!isTheaterMode)}
            className={`rounded-md px-3 py-1.5 transition-all active:scale-95 flex items-center gap-1.5 text-xs font-black border cursor-pointer ${
              isTheaterMode
                ? 'border-[#ff6b35]/50 bg-[#ff6b35]/15 text-[#ff6b35] shadow-sm'
                : 'border-slate-200 dark:border-[#1e2e48] bg-white dark:bg-[#141c2e] hover:bg-slate-50 dark:hover:bg-[#1a2540] text-slate-700 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white shadow-sm'
            }`}
            title={isTheaterMode ? 'Exit Theater Mode' : 'Enter Theater Mode'}
          >
            <Cpu className={`h-3.5 w-3.5 ${isTheaterMode ? 'animate-pulse text-[#ff6b35]' : ''}`} />
            <span>{isTheaterMode ? 'Normal' : 'Theater'}</span>
          </button>

          <button
            onClick={toggleFullscreen}
            className="rounded-md bg-white dark:bg-[#141c2e] hover:bg-slate-50 dark:hover:bg-[#1a2540] px-3 py-1.5 text-slate-700 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white transition-all active:scale-95 flex items-center gap-1.5 text-xs font-black border border-slate-200 dark:border-[#1e2e48] shadow-sm cursor-pointer"
            title="Toggle Fullscreen"
          >
            <Maximize className="h-3.5 w-3.5" />
            <span>Fullscreen</span>
          </button>
        </div>
      </div>

      {/* Dedicated Servers Selection Panel */}
      <div className="glass-panel p-4 rounded-xl shadow-md border border-slate-200/80 dark:border-[#1e2e48]">
        {allChannels.length > 0 ? (
          <div className="flex flex-col gap-2.5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 flex-wrap">
              <span className="text-[10px] font-black uppercase tracking-wider text-slate-700 dark:text-[#8a96b8] flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-[#ff6b35]" />
                82 Stream Servers Available ({allChannels.length})
              </span>
              <span className="text-[9px] text-slate-500 dark:text-slate-500 font-semibold leading-none normal-case">
                Supported: <span className="text-[#ff6b35] font-black">HD 1080p</span> &middot;{' '}
                <span className="text-slate-400 font-bold">DASH / HLS / FLV</span>
              </span>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              {allChannels.map((ch, idx) => {
                const chType = resolveChannelStreamType(ch, ch.url);
                const badgeText =
                  chType === 'hls'
                    ? 'HLS'
                    : chType === 'dash'
                      ? 'DASH'
                      : chType === 'flv'
                        ? 'FLV'
                        : ch.quality || 'HD';
                const badgeColors =
                  chType === 'hls'
                    ? 'text-emerald-400 bg-emerald-500/15'
                    : chType === 'dash'
                      ? 'text-cyan-400 bg-cyan-500/15'
                      : chType === 'flv'
                        ? 'text-amber-400 bg-amber-500/15'
                        : 'text-[#ff6b35] bg-[#ff6b35]/15';

                return (
                  <button
                    key={`${ch.url}-${idx}`}
                    onClick={() => {
                      attemptsRef.current = 0;
                      setActiveChannel(idx);
                    }}
                    className={`inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-black transition-all cursor-pointer ${
                      safeChannelIdx === idx
                        ? 'border-[#ff6b35] bg-[#ff6b35]/15 text-[#ff6b35] shadow-md shadow-[#ff6b35]/20 scale-[1.02]'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-[#1e2e48] dark:bg-[#07090f] dark:text-slate-400 dark:hover:bg-[#141c2e] dark:hover:text-white'
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        safeChannelIdx === idx
                          ? 'bg-[#ff6b35] animate-pulse'
                          : ch.health === 'live'
                            ? 'bg-emerald-500'
                            : 'bg-slate-400 dark:bg-slate-700'
                      }`}
                    />
                    <span>{ch.name || `82 Server ${idx + 1}`}</span>
                    <span className={`text-[9px] font-black uppercase px-1.5 py-0.5 rounded ${badgeColors}`}>
                      {badgeText}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <span className="text-xs text-slate-500 font-semibold">Resolving 82 stream feeds...</span>
        )}
      </div>
    </div>
  );
}
