import { useContext, useRef, useEffect, useState } from "react";
import { motion } from "motion/react";
import { Avatar, Box, IconButton, Tooltip, alpha, useTheme } from "@mui/material";
import MicOffIcon from "@mui/icons-material/MicOff";
import MicIcon from "@mui/icons-material/Mic";
import VideocamOffIcon from "@mui/icons-material/VideocamOff";
import VideocamIcon from "@mui/icons-material/Videocam";
import PersonIcon from "@mui/icons-material/Person";
import ScreenShareIcon from "@mui/icons-material/ScreenShare";
import FullscreenIcon from "@mui/icons-material/Fullscreen";
import FullscreenExitIcon from "@mui/icons-material/FullscreenExit";
import type { MemberTileData } from "../types";
import { bindMeetingVideo } from "../videoBinding";
import { meetingManager } from "@App/libs/meeting/meetingManager";
import { useTranslation } from "react-i18next";
import { MeetingStageMotionContext } from "../meetingMotion";

interface MemberTileProps {
  tile: MemberTileData;
  isFocused: boolean;
  onFocus: () => void;
}

const avatarColors = ["#3374cd", "#167e83", "#6d62b9", "#b46143", "#377d65", "#a35679"];

function avatarLabel(name: string) {
  const text = name.trim();
  return /^[\u3400-\u9fff]{2,4}$/.test(text) ? text.slice(-2) : Array.from(text)[0]?.toUpperCase();
}

export function MemberTile({ tile, isFocused, onFocus }: MemberTileProps) {
  const theme = useTheme();
  const { t } = useTranslation();
  const motionEnabled = useContext(MeetingStageMotionContext);
  const tileRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [compact, setCompact] = useState(false);
  const [layoutMoving, setLayoutMoving] = useState(false);

  useEffect(() => {
    if (!motionEnabled) setLayoutMoving(false);
  }, [motionEnabled]);

  const label = avatarLabel(tile.name);
  const colorIndex = Array.from(tile.uniqId).reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 997, 0) % avatarColors.length;
  const selfControls = tile.isSelf && !tile.isScreen;
  const showVideo = tile.cameraOn
    && tile.videoStream != null
    && tile.videoStream.getVideoTracks().some((track) => track.readyState === "live");

  useEffect(() => {
    const video = videoRef.current;
    const stream = tile.videoStream;
    if (!video || !showVideo || !stream) {
      if (video) video.srcObject = null;
      return;
    }

    return bindMeetingVideo(video, stream);
  }, [showVideo, tile.videoStream]);

  useEffect(() => {
    const syncFullscreen = () => setIsFullscreen(document.fullscreenElement === tileRef.current);
    document.addEventListener("fullscreenchange", syncFullscreen);
    return () => document.removeEventListener("fullscreenchange", syncFullscreen);
  }, []);

  useEffect(() => {
    const element = tileRef.current;
    if (!element) return;
    const updateSize = (width: number, height: number) => {
      if (width <= 0 || height <= 0) return;
      const next = width < 210 || height < 120;
      setCompact((current) => current === next ? current : next);
    };
    const update = () => {
      const { width, height } = element.getBoundingClientRect();
      updateSize(width, height);
    };
    update();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(([entry]) => {
        if (entry) updateSize(entry.contentRect.width, entry.contentRect.height);
      });
      observer.observe(element);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  const controlSx = {
    width: 40, height: 40, p: 0, color: "#fff", bgcolor: "transparent",
    "&::before": { content: '""', position: "absolute", width: compact ? 28 : 32, height: compact ? 28 : 32, borderRadius: "50%", bgcolor: alpha("#0b1729", 0.65) },
    "&:hover": { bgcolor: "transparent" },
    "&:hover::before": { bgcolor: alpha("#0b1729", 0.82) },
    "&.Mui-disabled": { color: alpha("#fff", 0.55), bgcolor: "transparent" },
    "&.Mui-disabled::before": { bgcolor: alpha("#0b1729", 0.45) },
    "& svg": { position: "relative", fontSize: compact ? 16 : 20 },
  } as const;

  const toggleTileFullscreen = () => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
      return;
    }
    const target = tileRef.current;
    if (!target?.requestFullscreen) return;
    void target.requestFullscreen().catch(() => undefined);
  };

  return (
    <motion.div
      layout={motionEnabled}
      layoutId={motionEnabled ? `meeting-member-${tile.tileKey}` : undefined}
      onLayoutAnimationStart={() => setLayoutMoving(true)}
      onLayoutAnimationComplete={() => setLayoutMoving(false)}
      style={{ width: "100%", height: tile.isScreen || tile.isExpanded ? "100%" : undefined, minHeight: 0 }}
    >
    <Box
      ref={tileRef}
      data-testid={`meeting-member-tile-${tile.uniqId}`}
      data-camera-on={tile.cameraOn ? "true" : "false"}
      data-speaking={tile.isSpeaking ? "true" : "false"}
      data-compact={compact ? "true" : "false"}
      data-layout-moving={layoutMoving ? "true" : "false"}
      role="button"
      tabIndex={0}
      aria-label={tile.name}
      onClick={onFocus}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onFocus();
        }
      }}
      sx={{
        position: "relative",
        borderRadius: "10px",
        overflow: "hidden",
        bgcolor: theme.palette.mode === "dark" ? alpha(theme.palette.common.white, 0.08) : "#eef2f7",
        aspectRatio: tile.isScreen || tile.isExpanded ? "auto" : "16 / 9",
        height: tile.isScreen || tile.isExpanded ? "100%" : undefined,
        minHeight: 0,
        cursor: "pointer",
        "&::after": {
          content: '""', position: "absolute", inset: 0, zIndex: 4, pointerEvents: "none", borderRadius: "inherit",
          border: tile.isSpeaking ? "2px solid #19ab70" : isFocused ? `2px solid ${theme.palette.primary.main}` : "1px solid rgba(97, 115, 144, 0.09)",
        },
        // Touch users can tap a tile to focus it, then use the fullscreen action.
        "& .tile-fullscreen": { opacity: isFocused || tile.isScreen ? 1 : 0, pointerEvents: isFocused || tile.isScreen ? "auto" : "none" },
        "&:hover .tile-fullscreen, &:focus-within .tile-fullscreen, &:fullscreen .tile-fullscreen": { opacity: 1, pointerEvents: "auto" },
        "&:focus-visible": { outline: `2px solid ${theme.palette.primary.main}`, outlineOffset: 2 },
      }}
    >
      <Tooltip title={isFullscreen ? t("meeting.exitFullscreen", "退出全屏") : t("meeting.fullscreen", "全屏查看")}>
        <IconButton
          className="tile-fullscreen"
          data-testid="meeting-member-fullscreen"
          aria-label={isFullscreen ? t("meeting.exitFullscreen", "退出全屏") : t("meeting.fullscreen", "全屏查看")}
          onKeyDown={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); toggleTileFullscreen(); }}
          sx={{ ...controlSx, position: "absolute", top: compact ? 0 : 4, right: compact ? 0 : 4, zIndex: 3, visibility: layoutMoving ? "hidden" : "visible" }}
        >
          {isFullscreen ? <FullscreenExitIcon fontSize="small" /> : <FullscreenIcon fontSize="small" />}
        </IconButton>
      </Tooltip>
      {showVideo && (
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          disablePictureInPicture
          // Keep the media element renderable while the first frame arrives.
          // The avatar layer below covers it until videoReady; opacity: 0 can
          // make Chromium defer the very first remote frame indefinitely.
          style={{ width: "100%", height: "100%", objectFit: tile.isScreen ? "contain" : "cover", display: "block", background: theme.palette.mode === "dark" ? theme.palette.background.default : "#eef2f7", opacity: 1 }}
        />
      )}
      {!showVideo && (
        <Box
          sx={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            boxSizing: "border-box",
            pb: compact ? "24px" : "16px",
            bgcolor: theme.palette.mode === "dark" ? alpha(theme.palette.common.white, 0.08) : "#edf1f6",
          }}
        >
          <motion.div key={motionEnabled ? "animated" : "still"} layout={motionEnabled}>
            <Avatar sx={{
              width: compact ? 40 : 56, height: compact ? 40 : 56, color: "#fff", fontWeight: 600,
              bgcolor: tile.isSelf ? theme.palette.primary.main : avatarColors[colorIndex],
              fontSize: label?.length === 2 ? (compact ? 14 : 18) : (compact ? 18 : 24),
            }}>
              {label || <PersonIcon />}
            </Avatar>
          </motion.div>
        </Box>
      )}

      <Box
        data-testid="meeting-tile-label"
        sx={{
          position: "absolute", left: compact ? 6 : 10, bottom: compact ? 6 : 10,
          px: showVideo ? 1 : 0, py: 0.25, borderRadius: "6px",
          bgcolor: showVideo ? alpha("#0b1729", 0.68) : "transparent",
          color: showVideo ? "#fff" : "text.primary", fontSize: 12, fontWeight: 600,
          maxWidth: selfControls ? `calc(100% - ${compact ? 92 : 108}px)` : "calc(100% - 20px)",
          display: "flex", alignItems: "center", gap: 0.5, boxSizing: "border-box",
        }}
      >
        {tile.isScreen ? <ScreenShareIcon sx={{ fontSize: 16 }} /> : !tile.isSelf && (
          tile.muted
            ? <MicOffIcon titleAccess={t("meeting.mute", "静音")} sx={{ fontSize: 16, color: showVideo ? "#ffaaaa" : "error.main" }} />
            : <MicIcon titleAccess={t("meeting.unmute", "解除静音")} sx={{ fontSize: 16, color: tile.isSpeaking ? (showVideo ? "#55edac" : "#098653") : "inherit" }} />
        )}
        <Box component="span" title={tile.name} sx={{ minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          {tile.name}{tile.isScreen && ` · ${t("meeting.screenSharing", "正在共享屏幕")}`}
        </Box>
      </Box>

      {selfControls && (
        <Box sx={{ position: "absolute", right: compact ? 2 : 6, bottom: compact ? 0 : 4, display: "flex", gap: compact ? 0 : 0.5, visibility: layoutMoving ? "hidden" : "visible" }}>
          <Tooltip title={tile.microphonePending ? t("meeting.microphoneOpening", "正在开启…") : tile.microphoneError ? t("meeting.microphoneRetry", "重试麦克风") : tile.muted ? t("meeting.unmute", "解除静音") : t("meeting.mute", "静音")}>
            <span><IconButton
              data-testid="meeting-self-microphone"
              aria-label={tile.microphonePending ? t("meeting.microphoneOpening", "正在开启…") : tile.microphoneError ? t("meeting.microphoneRetry", "重试麦克风") : tile.muted ? t("meeting.unmute", "解除静音") : t("meeting.mute", "静音")}
              aria-pressed={!tile.muted && !tile.microphoneError && !tile.microphonePending}
              disabled={tile.mediaControlsDisabled || tile.microphonePending}
              onKeyDown={(event) => event.stopPropagation()}
              onClick={(event) => { event.stopPropagation(); meetingManager.setMuted(tile.microphoneError ? false : !tile.muted); }}
              sx={controlSx}
            >{tile.muted || tile.microphoneError || tile.microphonePending ? <MicOffIcon /> : <MicIcon />}</IconButton></span>
          </Tooltip>
          <Tooltip title={tile.cameraOn ? t("meeting.stopVideo", "关闭摄像头") : t("meeting.startVideo", "开启摄像头")}>
            <span><IconButton
              data-testid="meeting-self-camera"
              aria-label={tile.cameraOn ? t("meeting.stopVideo", "关闭摄像头") : t("meeting.startVideo", "开启摄像头")}
              aria-pressed={tile.cameraOn}
              disabled={tile.mediaControlsDisabled}
              onKeyDown={(event) => event.stopPropagation()}
              onClick={(event) => { event.stopPropagation(); meetingManager.setCameraOn(!tile.cameraOn); }}
              sx={controlSx}
            >{tile.cameraOn ? <VideocamIcon /> : <VideocamOffIcon />}</IconButton></span>
          </Tooltip>
        </Box>
      )}
    </Box>
    </motion.div>
  );
}
