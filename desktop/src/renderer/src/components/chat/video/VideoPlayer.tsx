import { formatDuration } from "../../../lib/format";
import { Icon } from "../../Icon";
import {
  FullscreenExitIcon,
  FullscreenIcon,
  PipIcon,
  VolumeOffIcon,
} from "./icons";
import { SpeedControl } from "./SpeedControl";
import { useVideoPlayer } from "./useVideoPlayer";

export interface VideoPlayerProps {
  src: string;
  name?: string;
  poster?: string;
}

export function VideoPlayer({ src, name, poster }: VideoPlayerProps) {
  const {
    t,
    buffering,
    canFullscreen,
    canPip,
    changeSpeed,
    changeVolume,
    className,
    containerRef,
    currentTime,
    duration,
    error,
    fullscreen,
    fullscreenLabel,
    loading,
    muteLabel,
    muted,
    onKeyDown,
    pipActive,
    pipLabel,
    playLabel,
    playing,
    preview,
    readDuration,
    safeDuration,
    seekStyle,
    seekTo,
    seekingRef,
    setBuffering,
    setCurrentTime,
    setError,
    setLoading,
    setPlaying,
    setPreview,
    speed,
    syncVolume,
    toggleFullscreen,
    toggleMute,
    togglePip,
    togglePlay,
    videoRef,
    wakeControls,
    setBuffered,
    volume,
    volumeStyle,
  } = useVideoPlayer(src);

  return (
    <section
      ref={containerRef}
      className={className}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the player surface is the focus target for playback shortcuts
      tabIndex={0}
      aria-label={t("chat.videoPlayer")}
      title={name}
      onKeyDown={onKeyDown}
      onPointerMove={wakeControls}
      onPointerDown={wakeControls}
      onFocus={wakeControls}
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: clicking the video toggles playback; keyboard shortcuts live on the focusable player container */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: keyboard shortcuts are handled on the focusable player container */}
      <div className="video-stage" onClick={error ? undefined : togglePlay}>
        <video
          ref={videoRef}
          className="video-el"
          src={src}
          poster={poster}
          preload="metadata"
          playsInline
          onLoadedMetadata={(event) => {
            const video = event.currentTarget;
            video.defaultPlaybackRate = speed;
            video.playbackRate = speed;
            setLoading(false);
            readDuration(video);
            setCurrentTime(video.currentTime || 0);
          }}
          onDurationChange={(event) => readDuration(event.currentTarget)}
          onCanPlay={(event) => {
            setLoading(false);
            setBuffering(false);
            readDuration(event.currentTarget);
          }}
          onPlaying={() => {
            setLoading(false);
            setBuffering(false);
          }}
          onWaiting={() => setBuffering(true)}
          onStalled={() => setBuffering(true)}
          onSeeked={() => setBuffering(false)}
          onTimeUpdate={(event) => {
            if (seekingRef.current) return;
            setCurrentTime(event.currentTarget.currentTime || 0);
          }}
          onProgress={(event) => {
            const ranges = event.currentTarget.buffered;
            if (ranges && ranges.length > 0) {
              setBuffered(ranges.end(ranges.length - 1));
            }
          }}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={(event) => {
            setPlaying(false);
            setBuffering(false);
            const end = event.currentTarget.duration;
            if (Number.isFinite(end) && end > 0) setCurrentTime(end);
          }}
          onVolumeChange={(event) => syncVolume(event.currentTarget)}
          onError={() => {
            setError(true);
            setLoading(false);
            setBuffering(false);
            setPlaying(false);
          }}
        >
          <track kind="captions" />
        </video>
        {!error && (loading || buffering) && (
          <div className="video-overlay">
            <span
              className="spinner video-spinner"
              role="status"
              aria-label={t("chat.videoLoading")}
            />
          </div>
        )}
        {!error && !loading && !buffering && !playing && (
          <div className="video-overlay">
            <span className="video-center-play" aria-hidden="true">
              <Icon name="play" size={22} />
            </span>
          </div>
        )}
        {error && (
          <div className="video-error" role="alert">
            <Icon name="alert" size={22} />
            <span>{t("chat.videoError")}</span>
            <button type="button" className="btn btn-soft btn-sm" onClick={() => {
              setLoading(true);
              setError(false);
              videoRef.current?.load();
            }}>
              <Icon name="refresh" size={15} />
              {t("common.retry")}
            </button>
          </div>
        )}
      </div>
      {!error && (
        <div className="video-controls">
          {preview !== null && safeDuration > 0 && (
            <span className="video-preview" aria-hidden="true" style={{ left: `clamp(36px, ${preview * 100}%, 100% - 36px)` }}>
              {formatDuration(preview * safeDuration)}
            </span>
          )}
          <input
            type="range"
            className="video-seek"
            min={0}
            max={safeDuration > 0 ? safeDuration : 1}
            step="any"
            value={Math.min(currentTime, safeDuration)}
            style={seekStyle}
            aria-label={t("chat.videoSeek")}
            aria-valuetext={`${formatDuration(currentTime)} / ${formatDuration(duration)}`}
            disabled={safeDuration <= 0}
            onPointerMove={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              setPreview(Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)));
            }}
            onPointerLeave={() => setPreview(null)}
            onPointerDown={() => {
              seekingRef.current = true;
            }}
            onPointerUp={() => {
              seekingRef.current = false;
            }}
            onPointerCancel={() => {
              seekingRef.current = false;
            }}
            onBlur={() => {
              seekingRef.current = false;
            }}
            onChange={(event) => seekTo(Number(event.currentTarget.value))}
          />
          <div className="video-controls-row">
            <button
              type="button"
              className="video-btn is-primary"
              aria-label={playLabel}
              title={playLabel}
              onClick={togglePlay}
            >
              <Icon name={playing ? "pause" : "play"} size={15} />
            </button>
            <button
              type="button"
              className="video-btn"
              aria-label={muteLabel}
              title={muteLabel}
              aria-pressed={muted}
              onClick={toggleMute}
            >
              {muted || volume === 0 ? <VolumeOffIcon /> : <Icon name="volume" size={18} />}
            </button>
            <input
              type="range"
              className="video-volume"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              style={volumeStyle}
              aria-label={t("chat.videoVolume")}
              onChange={(event) => changeVolume(Number(event.currentTarget.value))}
            />
            <span className="video-time">
              <span>{formatDuration(currentTime)}</span>
              <span className="video-time-sep">/</span>
              <span>{formatDuration(duration)}</span>
            </span>
            <span className="video-controls-spacer" />
            <SpeedControl speed={speed} onChange={changeSpeed} />
            {canPip && (
              <button
                type="button"
                className="video-btn"
                aria-label={pipLabel}
                title={pipLabel}
                aria-pressed={pipActive}
                onClick={togglePip}
              >
                <PipIcon />
              </button>
            )}
            {canFullscreen && (
              <button
                type="button"
                className="video-btn"
                aria-label={fullscreenLabel}
                title={fullscreenLabel}
                aria-pressed={fullscreen}
                onClick={toggleFullscreen}
              >
                {fullscreen ? <FullscreenExitIcon /> : <FullscreenIcon />}
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
