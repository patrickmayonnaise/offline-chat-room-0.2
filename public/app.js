const params = new URLSearchParams(window.location.search);
if (params.get("host")) {
  localStorage.setItem("host_main", params.get("host"));
  window.history.replaceState({}, "", "/");
}
let hostToken = localStorage.getItem("host_main") || "";
let isHost = false;
let activeTab = "playlist";
let currentState = null;

let ytPlayer = null;
let ytSyncTimer = null;
let pendingYtInit = null;
let directMediaEl = null;
let userHasInteracted = false;
let skipToastTimer = null;
let noticeTimer = null;

document.addEventListener("click", () => {
  userHasInteracted = true;
}, { once: true });

document.addEventListener("DOMContentLoaded", () => {
  const chInput = document.getElementById("channelInput");
  if (chInput) chInput.addEventListener("keydown", (e) => { if (e.key === "Enter") connectChannel(); });
  const linkInput = document.getElementById("manualLinkInput");
  if (linkInput) linkInput.addEventListener("keydown", (e) => { if (e.key === "Enter") addManualLink(); });
});

setInterval(updateSkipDisplay, 500);

const socket = typeof io !== "undefined" ? io() : null;
if (socket) socket.emit("join_room", { hostToken });

if (socket) {
  socket.on("joined", ({ isHost: hostFlag, state }) => {
    isHost = hostFlag;
    document.getElementById("shareUrlInput").value = window.location.origin;
    if (isHost) {
      document.getElementById("channelConnectBox").classList.remove("hidden");
      document.getElementById("manualAddBox").classList.remove("hidden");
      document.getElementById("settingsBtn").classList.remove("hidden");
      document.getElementById("hostControls").classList.remove("hidden");
    }
    renderState(state);
  });

  socket.on("room_state", (state) => renderState(state));
  socket.on("room_notice", (msg) => showNotice(msg));

  socket.on("playback_sync", ({ isPlaying, currentTime }) => {
    if (isHost) return;
    applyRemoteSync(isPlaying, currentTime);
  });
}

window.onYouTubeIframeAPIReady = function () {
  if (pendingYtInit) {
    const fn = pendingYtInit;
    pendingYtInit = null;
    fn();
  }
};

function showNotice(msg) {
  const el = document.getElementById("noticeBanner");
  if (!el || !msg) return;
  el.textContent = msg;
  el.classList.remove("hidden");
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    el.classList.add("hidden");
  }, 3500);
}

function showUnmutePrompt(onUnmute) {
  const container = document.getElementById("playerContainer");
  if (!container || document.getElementById("unmuteBtn")) return;
  container.style.position = "relative";
  const btn = document.createElement("button");
  btn.id = "unmuteBtn";
  btn.textContent = "🔇 Click to Unmute";
  btn.style.cssText =
    "position:absolute;top:16px;left:50%;transform:translateX(-50%);z-index:20;background:#dc2626;color:#fff;padding:10px 18px;border-radius:8px;font-size:14px;box-shadow:0 4px 12px rgba(0,0,0,0.5);";
  btn.onclick = () => {
    userHasInteracted = true;
    onUnmute();
    btn.remove();
  };
  container.appendChild(btn);
}

function showSkipBanner(votes, threshold) {
  const container = document.getElementById("playerContainer");
  if (!container) return;
  container.style.position = "relative";
  let banner = document.getElementById("skipToast");
  if (!banner) {
    banner = document.createElement("div");
    banner.id = "skipToast";
    container.appendChild(banner);
  }
  const left = Math.max(0, threshold - votes);
  const topPos = document.getElementById("unmuteBtn") ? "64px" : "16px";
  banner.textContent = "⏭ " + left + (left === 1 ? " skip left! (" : " skips left! (") + votes + "/" + threshold + ")";
  banner.style.cssText =
    "position:absolute;top:" + topPos + ";left:50%;transform:translateX(-50%);z-index:20;background:#dc2626;color:#fff;padding:10px 18px;border-radius:8px;font-size:14px;font-weight:700;box-shadow:0 4px 12px rgba(0,0,0,0.5);pointer-events:none;";
  if (skipToastTimer) clearTimeout(skipToastTimer);
  skipToastTimer = setTimeout(() => {
    const el = document.getElementById("skipToast");
    if (el) el.remove();
  }, 3500);
}

function updateSkipDisplay() {
  const badge = document.getElementById("voteSkipBadge");
  if (!badge || !currentState) return;
  if (!currentState.current) {
    badge.textContent = "0/0";
    badge.style.color = "#fff";
    return;
  }
  const lockSec = (currentState.settings && Number(currentState.settings.skipLockSeconds)) || 0;
  const elapsed = (Date.now() - (currentState.startedAt || Date.now())) / 1000;
  if (lockSec > 0 && elapsed < lockSec) {
    const left = Math.ceil(lockSec - elapsed);
    badge.textContent = "🔒 " + left + "s";
    badge.style.color = "#facc15";
  } else {
    const threshold = currentState.skipThreshold || currentState.settings.skipAfterVotes;
    badge.textContent = currentState.skipVotesCount + "/" + threshold;
    badge.style.color = "#fff";
  }
}

function emitSync(isPlaying, currentTime) {
  if (!isHost || !socket) return;
  socket.emit("sync_playback", { hostToken, isPlaying, currentTime });
}

function applyRemoteSync(isPlaying, currentTime) {
  if (ytPlayer && typeof ytPlayer.getCurrentTime === "function") {
    const diff = Math.abs((ytPlayer.getCurrentTime() || 0) - currentTime);
    if (diff > 1.5) ytPlayer.seekTo(currentTime, true);
    if (isPlaying) {
      if (!userHasInteracted) {
        ytPlayer.mute();
        showUnmutePrompt(() => {
          if (ytPlayer) {
            ytPlayer.unMute();
            ytPlayer.setVolume(100);
          }
        });
      }
      ytPlayer.playVideo();
    } else {
      ytPlayer.pauseVideo();
    }
    return;
  }
  if (directMediaEl) {
    if (Math.abs(directMediaEl.currentTime - currentTime) > 1.0) {
      directMediaEl.currentTime = currentTime;
    }
    if (isPlaying) {
      directMediaEl.play().catch(() => {
        directMediaEl.muted = true;
        directMediaEl.play().catch(() => {});
        showUnmutePrompt(() => {
          if (directMediaEl) directMediaEl.muted = false;
        });
      });
    } else {
      directMediaEl.pause();
    }
  }
}

function cleanupPlayers() {
  if (ytSyncTimer) {
    clearInterval(ytSyncTimer);
    ytSyncTimer = null;
  }
  pendingYtInit = null;
  if (ytPlayer && typeof ytPlayer.destroy === "function") {
    ytPlayer.destroy();
  }
  ytPlayer = null;
  directMediaEl = null;
}

function sendHostAction(action, payload = {}) {
  if (socket) socket.emit("host_action", { hostToken, action, payload });
}

function sendVoteSkip() {
  if (socket) socket.emit("vote_skip");
}

function connectChannel() {
  sendHostAction("connect_channel", { channel: document.getElementById("channelInput").value });
}

function addManualLink() {
  const input = document.getElementById("manualLinkInput");
  if (isHost && input.value.trim()) {
    sendHostAction("add_link", { url: input.value.trim() });
    input.value = "";
  }
}

function copyRoomLink() {
  navigator.clipboard.writeText(window.location.origin).then(() => {
    const btn = document.getElementById("copyBtn");
    if (!btn) return;
    btn.textContent = "Copied!";
    setTimeout(() => { btn.textContent = "Copy"; }, 1500);
  }).catch(() => {});
}

function toggleSettings(show) {
  if (show && currentState && currentState.settings) {
    const s = currentState.settings;
    const p = s.platforms || {};
    for (const key of Object.keys(p)) {
      const el = document.getElementById("plat_" + key);
      if (el) el.checked = Boolean(p[key]);
    }
    document.getElementById("set_maxSize").value = s.maxPlaylistSize ?? 0;
    document.getElementById("set_maxPerUser").value = s.maxPerUser ?? 4;
    document.getElementById("set_maxDuration").value = s.maxDurationMinutes ?? 30;
    document.getElementById("set_maxSkips").value = s.maxSkipsPerUser ?? 0;
    document.getElementById("set_repeatCooldown").value = s.repeatCooldownMinutes ?? 60;
    document.getElementById("set_skipLock").value = s.skipLockSeconds ?? 15;
    document.getElementById("set_req1").value = s.reqCmd1 ?? "!request";
    document.getElementById("set_req2").value = s.reqCmd2 ?? "!r";
    document.getElementById("set_anyLink").checked = Boolean(s.anyLinkInChat);
    document.getElementById("set_allowVoteSkip").checked = Boolean(s.allowVoteSkip);
    document.getElementById("set_showVoteSkipBtn").checked = Boolean(s.showVoteSkipBtn);
    document.getElementById("set_skip1").value = s.skipCmd1 ?? "!voteskip";
    document.getElementById("set_skip2").value = s.skipCmd2 ?? "!s";
    document.getElementById("set_skipVotes").value = s.skipAfterVotes ?? 7;
    document.getElementById("set_skipPercent").value = s.skipVotePercent ?? 60;
  }
  document.getElementById("settingsModal").classList.toggle("hidden", !show);
}

function switchTab(tab) {
  activeTab = tab;
  document.getElementById("tabPlaylist").classList.toggle("active", tab === "playlist");
  document.getElementById("tabHistory").classList.toggle("active", tab === "history");
  renderList();
}

function saveSettings() {
  sendHostAction("update_settings", {
    platforms: {
      streamable: document.getElementById("plat_streamable").checked,
      youtubeLive: document.getElementById("plat_youtubeLive").checked,
      youtubeShorts: document.getElementById("plat_youtubeShorts").checked,
      youtubeVideos: document.getElementById("plat_youtubeVideos").checked,
      directAudio: document.getElementById("plat_directAudio").checked,
      directVideo: document.getElementById("plat_directVideo").checked,
    },
    maxPlaylistSize: Number(document.getElementById("set_maxSize").value),
    maxPerUser: Number(document.getElementById("set_maxPerUser").value),
    maxDurationMinutes: Number(document.getElementById("set_maxDuration").value),
    maxSkipsPerUser: Number(document.getElementById("set_maxSkips").value),
    repeatCooldownMinutes: Number(document.getElementById("set_repeatCooldown").value),
    skipLockSeconds: Number(document.getElementById("set_skipLock").value),
    reqCmd1: document.getElementById("set_req1").value,
    reqCmd2: document.getElementById("set_req2").value,
    anyLinkInChat: document.getElementById("set_anyLink").checked,
    allowVoteSkip: document.getElementById("set_allowVoteSkip").checked,
    showVoteSkipBtn: document.getElementById("set_showVoteSkipBtn").checked,
    skipCmd1: document.getElementById("set_skip1").value,
    skipCmd2: document.getElementById("set_skip2").value,
    skipAfterVotes: Number(document.getElementById("set_skipVotes").value),
    skipVotePercent: Number(document.getElementById("set_skipPercent").value),
  });
  toggleSettings(false);
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getYouTubeId(url) {
  const m = (url || "").match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|live\/|embed\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : null;
}

function mountPlayer(url, state) {
  cleanupPlayers();
  const container = document.getElementById("playerContainer");
  const itemId = state.current.id;

  const directUrl = state.current && state.current.directUrl;
  if (directUrl || /\.(mp4|webm|ogg)(\?.*)?$/i.test(url)) {
    container.innerHTML = '<video id="directMedia" style="max-width:100%;max-height:100%;" src="' + escapeHtml(directUrl || url) + '" controls autoplay></video>';
    attachDirectMediaSync(state, itemId);
    return;
  }

  if (/\.(mp3|wav|m4a)(\?.*)?$/i.test(url)) {
    container.innerHTML = '<audio id="directMedia" style="width:80%;max-width:500px;" src="' + escapeHtml(url) + '" controls autoplay></audio>';
    attachDirectMediaSync(state, itemId);
    return;
  }

  const ytId = getYouTubeId(url);
  if (ytId) {
    const watchUrl = "https://www.youtube.com/watch?v=" + ytId;
    container.innerHTML =
      '<div style="width:100%;height:100%;display:flex;flex-direction:column;">' +
      '<div id="ytPlayerMount" style="flex:1;width:100%;"></div>' +
      '<div style="background:#202225;padding:6px 12px;font-size:12px;display:flex;justify-content:space-between;align-items:center;">' +
      '<span style="color:#9ca3af;">Playing via YouTube Sync</span>' +
      '<a href="' + watchUrl + '" target="_blank" rel="noopener noreferrer" style="color:#60a5fa;font-weight:600;">Open on YouTube ↗</a>' +
      '</div></div>';

    const initYt = () => {
      const startSec = Math.floor(state.currentTime || 0);
      const shouldStartMuted = !isHost && !userHasInteracted;
      ytPlayer = new YT.Player("ytPlayerMount", {
        videoId: ytId,
        playerVars: {
          autoplay: state.isPlaying ? 1 : 0,
          mute: shouldStartMuted ? 1 : 0,
          rel: 0,
          start: startSec,
        },
        events: {
          onReady: (e) => {
            const dur = e.target.getDuration && e.target.getDuration();
            if (dur > 0 && socket) socket.emit("report_duration", { itemId, duration: dur });

            if (!isHost) {
              if (state.currentTime > 1) e.target.seekTo(state.currentTime, true);
              if (state.isPlaying) {
                if (shouldStartMuted) {
                  e.target.mute();
                  showUnmutePrompt(() => {
                    if (ytPlayer) {
                      ytPlayer.unMute();
                      ytPlayer.setVolume(100);
                    }
                  });
                }
                e.target.playVideo();
              } else {
                e.target.pauseVideo();
              }
            } else {
              let lastTime = e.target.getCurrentTime() || 0;
              ytSyncTimer = setInterval(() => {
                if (!ytPlayer || typeof ytPlayer.getCurrentTime !== "function") return;
                const nowTime = ytPlayer.getCurrentTime() || 0;
                const playerState = ytPlayer.getPlayerState();
                const playing = playerState === YT.PlayerState.PLAYING;
                const expectedDelta = playing ? 0.5 : 0;
                if (Math.abs((nowTime - lastTime) - expectedDelta) > 1.5) {
                  emitSync(playing, nowTime);
                }
                lastTime = nowTime;
              }, 500);
            }
          },
          onStateChange: (e) => {
            if (e.data === YT.PlayerState.PLAYING) {
              const dur = e.target.getDuration && e.target.getDuration();
              if (dur > 0 && socket) socket.emit("report_duration", { itemId, duration: dur });
              if (isHost) emitSync(true, e.target.getCurrentTime());
            } else if (e.data === YT.PlayerState.PAUSED) {
              if (isHost) emitSync(false, e.target.getCurrentTime());
            } else if (e.data === YT.PlayerState.ENDED) {
              if (isHost) sendHostAction("skip_next", { natural: true });
              else if (socket) socket.emit("media_ended", { itemId });
            }
          },
        },
      });
    };

    if (window.YT && window.YT.Player) initYt();
    else pendingYtInit = initYt;
    return;
  }

  const streamable = url.match(/streamable\.com\/(?:e\/)?([a-zA-Z0-9]+)/);
  if (streamable) {
    const src = "https://streamable.com/e/" + streamable[1] + "?autoplay=1";
    container.innerHTML = '<iframe src="' + src + '" style="width:100%;height:100%;border:0;" allowfullscreen></iframe>';
    return;
  }

  container.innerHTML = '<div style="text-align:center;"><p style="margin-bottom:8px;">Unsupported format:</p><a href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer" style="color:#60a5fa;">' + escapeHtml(url) + '</a></div>';
}

function attachDirectMediaSync(state, itemId) {
  directMediaEl = document.getElementById("directMedia");
  if (!directMediaEl) return;
  directMediaEl.currentTime = state.currentTime || 0;

  directMediaEl.onloadedmetadata = () => {
    if (directMediaEl && directMediaEl.duration > 0 && socket) {
      socket.emit("report_duration", { itemId, duration: directMediaEl.duration });
    }
  };

  if (isHost) {
    if (!state.isPlaying) directMediaEl.pause();
    directMediaEl.onplay = () => emitSync(true, directMediaEl.currentTime);
    directMediaEl.onpause = () => emitSync(false, directMediaEl.currentTime);
    directMediaEl.onseeked = () => emitSync(!directMediaEl.paused, directMediaEl.currentTime);
    directMediaEl.onended = () => sendHostAction("skip_next", { natural: true });
  } else {
    directMediaEl.onended = () => {
      if (socket) socket.emit("media_ended", { itemId });
    };
    if (state.isPlaying) {
      directMediaEl.play().catch(() => {
        directMediaEl.muted = true;
        directMediaEl.play().catch(() => {});
        showUnmutePrompt(() => {
          if (directMediaEl) directMediaEl.muted = false;
        });
      });
    } else {
      directMediaEl.pause();
    }
  }
}

function renderState(state) {
  const prevId = currentState && currentState.current ? currentState.current.id : null;
  const prevVotes = currentState ? currentState.skipVotesCount : 0;
  currentState = state;
  const badge = document.getElementById("statusBadge");
  badge.textContent = state.connected ? "Connected: #" + state.channel : "Connecting...";
  badge.className = state.connected ? "badge green" : "badge red";
  document.getElementById("viewerCountBadge").textContent = "👥 " + (state.viewerCount || 1);
  document.getElementById("closedBanner").classList.toggle("hidden", state.isOpen);

  const empty = document.getElementById("emptyState");
  const player = document.getElementById("playerContainer");

  if (state.current) {
    empty.classList.add("hidden");
    player.classList.remove("hidden");
    document.getElementById("nowPlayingText").textContent = state.current.title;
    document.getElementById("requestedByText").textContent = state.current.requestedBy;
    if (prevId !== state.current.id) mountPlayer(state.current.url, state);
  } else {
    cleanupPlayers();
    empty.classList.remove("hidden");
    player.classList.add("hidden");
    player.innerHTML = "";
    document.getElementById("nowPlayingText").textContent = "Nothing";
    document.getElementById("requestedByText").textContent = "No one";
  }

  document.getElementById("openToggleBtn").textContent = state.isOpen ? "Open Playlist" : "Closed Playlist";
  document.getElementById("autoplayBtn").textContent = "Autoplay: " + (state.autoplay ? "ON" : "OFF");

  const skipCmd = (state.settings && (state.settings.skipCmd2 || state.settings.skipCmd1)) || "!s";
  document.getElementById("voteSkipLabel").textContent = "Skip votes (" + skipCmd + ")";
  const threshold = state.skipThreshold || state.settings.skipAfterVotes;
  updateSkipDisplay();
  document.getElementById("voteSkipBtn").classList.toggle(
    "hidden",
    !(state.current && state.settings.allowVoteSkip && state.settings.showVoteSkipBtn)
  );

  if (state.current && state.skipVotesCount > 0 && state.skipVotesCount > prevVotes && prevId === state.current.id) {
    showSkipBanner(state.skipVotesCount, threshold);
  }

  document.getElementById("queueCount").textContent = state.playlist.length;
  renderList();
}

function renderList() {
  if (!currentState) return;
  const items = activeTab === "playlist" ? currentState.playlist : currentState.history;
  const container = document.getElementById("listContainer");
  if (!items.length) {
    container.innerHTML = '<div style="color:#6b7280;text-align:center;margin-top:24px;">Empty</div>';
    return;
  }
  container.innerHTML = items.map((item, idx) => {
    const ytId = getYouTubeId(item.url);
    const thumbUrl = item.thumbnail || (ytId ? "https://i.ytimg.com/vi/" + ytId + "/mqdefault.jpg" : "");
    const thumb = thumbUrl
      ? '<img src="' + escapeHtml(thumbUrl) + '" style="width:80px;height:45px;object-fit:cover;border-radius:4px;flex-shrink:0;background:#18191c;" />'
      : '<div style="width:80px;height:45px;border-radius:4px;flex-shrink:0;background:#18191c;display:flex;align-items:center;justify-content:center;color:#9ca3af;font-size:16px;">▶</div>';

    let controls = "";
    const id = escapeHtml(item.id);
    if (isHost && activeTab === "playlist") {
      const upBtn = idx > 0
        ? '<button class="btn-gray" style="padding:2px 5px;font-size:10px;" onclick="sendHostAction(\'move_item\',{id:\'' + id + '\',dir:-1})">▲</button>'
        : "";
      const downBtn = idx < items.length - 1
        ? '<button class="btn-gray" style="padding:2px 5px;font-size:10px;" onclick="sendHostAction(\'move_item\',{id:\'' + id + '\',dir:1})">▼</button>'
        : "";
      const delBtn = '<button class="btn-gray" style="padding:2px 6px;font-size:11px;" onclick="sendHostAction(\'remove_item\',{id:\'' + id + '\'})">✕</button>';
      controls = '<div style="display:flex;gap:3px;flex-shrink:0;">' + upBtn + downBtn + delBtn + '</div>';
    } else if (isHost && activeTab === "history") {
      controls = '<button class="btn-blue" style="padding:3px 8px;font-size:11px;flex-shrink:0;" onclick="sendHostAction(\'play_from_history\',{id:\'' + id + '\'})">▶</button>';
    }

    return '<div class="item">' + thumb +
      '<div style="min-width:0;flex:1;">' +
      '<a class="item-title" href="' + escapeHtml(item.url) + '" target="_blank" rel="noopener noreferrer">' + (idx + 1) + '. ' + escapeHtml(item.title) + '</a>' +
      '<div style="font-size:11px;color:#9ca3af;margin-top:3px;">Requested by <span style="color:#d1d5db;">' + escapeHtml(item.requestedBy) + '</span></div>' +
      '</div>' + controls + '</div>';
  }).join("");
}