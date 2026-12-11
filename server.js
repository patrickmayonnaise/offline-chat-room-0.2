const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const tmi = require("tmi.js");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(express.json());
app.use(express.static("public"));

const DEFAULT_CHANNEL = (process.env.TWITCH_CHANNEL || "erobb221").replace(/^#/, "").trim().toLowerCase();
const HOST_KEY = process.env.HOST_KEY || "";

function createMainRoom() {
  return {
    id: "main",
    hostToken: HOST_KEY,
    channel: DEFAULT_CHANNEL,
    connected: false,
    isOpen: true,
    autoplay: true,
    playlist: [],
    history: [],
    current: null,
    isPlaying: false,
    currentTime: 0,
    updatedAt: Date.now(),
    startedAt: Date.now(),
    skipVotes: new Set(),
    endedVotes: new Set(),
    reportedDurations: new Map(),
    durationTimer: null,
    skippedCounts: new Map(),
    recentMedia: new Map(),
    settings: {
      platforms: {
        streamable: true,
        youtubeLive: true, youtubeShorts: true, youtubeVideos: true,
        directAudio: true, directVideo: true,
      },
      maxPlaylistSize: 0,
      maxPerUser: 4,
      maxDurationMinutes: 30,
      maxSkipsPerUser: 0,
      repeatCooldownMinutes: 60,
      skipLockSeconds: 15,
      reqCmd1: "!request", reqCmd2: "!r", anyLinkInChat: false,
      allowVoteSkip: true, showVoteSkipBtn: false,
      skipCmd1: "!voteskip", skipCmd2: "!s",
      skipAfterVotes: 7, skipVotePercent: 60,
    },
    tmiClient: null,
  };
}

const room = createMainRoom();

function getRoomPopulation() {
  return io.sockets.adapter.rooms.get(room.id)?.size || 1;
}

function getSkipThreshold() {
  const pct = Number(room.settings.skipVotePercent) || 0;
  if (pct > 0) {
    return Math.max(1, Math.ceil(getRoomPopulation() * (pct / 100)));
  }
  return Math.max(1, Number(room.settings.skipAfterVotes) || 1);
}

function getLiveTime() {
  if (!room.current) return 0;
  if (!room.isPlaying) return room.currentTime;
  return room.currentTime + (Date.now() - room.updatedAt) / 1000;
}

function stripPrivateFields(item) {
  if (!item) return null;
  const { clientToken, ...publicItem } = item;
  return publicItem;
}

function serializeRoom() {
  return {
    id: room.id, channel: room.channel, connected: room.connected,
    isOpen: room.isOpen, autoplay: room.autoplay,
    playlist: room.playlist.map(stripPrivateFields),
    history: room.history.map(stripPrivateFields),
    current: stripPrivateFields(room.current),
    isPlaying: room.isPlaying,
    currentTime: getLiveTime(),
    startedAt: room.startedAt,
    skipVotesCount: room.skipVotes.size,
    skipThreshold: getSkipThreshold(),
    viewerCount: getRoomPopulation(),
    settings: room.settings,
  };
}

function extractUrl(text) {
  const match = (text || "").match(/https?:\/\/[^\s]+/);
  return match ? match[0] : "";
}

function isSupportedUrl(url, settings) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/^(www\.|m\.)/, "");
  const path = parsed.pathname.toLowerCase();
  const p = settings.platforms;

  if (host === "youtube.com" || host === "music.youtube.com" || host === "youtu.be") {
    if (path.startsWith("/shorts/")) return p.youtubeShorts;
    if (path.startsWith("/live/")) return p.youtubeLive;
    return p.youtubeVideos;
  }
  if (host === "streamable.com") return p.streamable;
  if (/\.(mp4|webm|ogg)$/i.test(path)) return p.directVideo;
  if (/\.(mp3|wav|m4a)$/i.test(path)) return p.directAudio;
  return false;
}

function getMediaKey(url) {
  const ytMatch = (url || "").match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|live\/|embed\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
  if (ytMatch) return "yt:" + ytMatch[1];

  const streamableMatch = (url || "").match(/streamable\.com\/(?:e\/)?([a-zA-Z0-9]+)/i);
  if (streamableMatch) return "st:" + streamableMatch[1].toLowerCase();

  try {
    const parsed = new URL(url);
    return "url:" + parsed.hostname.toLowerCase().replace(/^www\./, "") + parsed.pathname;
  } catch {
    return "raw:" + (url || "").toLowerCase();
  }
}

function getDuplicateReason(mediaKey) {
  if (room.current && room.current.mediaKey === mediaKey) {
    return "⏳ That video is already playing";
  }
  if (room.playlist.some((i) => i.mediaKey === mediaKey)) {
    return "⏳ That video is already in the queue";
  }
  const cooldownMins = Number(room.settings.repeatCooldownMinutes) || 0;
  if (cooldownMins > 0) {
    const cooldownMs = cooldownMins * 60 * 1000;
    const now = Date.now();
    for (const [k, ts] of room.recentMedia.entries()) {
      if (now - ts >= cooldownMs) room.recentMedia.delete(k);
    }
    const lastPlayed = room.recentMedia.get(mediaKey);
    if (lastPlayed && now - lastPlayed < cooldownMs) {
      return `⏳ That video was just played (${cooldownMins}m cooldown)`;
    }
  }
  return "";
}

function normalizeUrl(u) {
  if (!u) return "";
  return u.startsWith("//") ? "https:" + u : u;
}

async function fetchMediaMetadata(url) {
  let title = url;
  let thumbnail = "";
  let directUrl = "";

  const ytMatch = url.match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|live\/|embed\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
  if (ytMatch) {
    thumbnail = `https://i.ytimg.com/vi/${ytMatch[1]}/mqdefault.jpg`;
    try {
      const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`);
      if (res.ok) {
        const data = await res.json();
        if (data.title) title = data.title;
      }
    } catch {}
    return { title, thumbnail, directUrl };
  }

  const streamableMatch = url.match(/streamable\.com\/(?:e\/)?([a-zA-Z0-9]+)/i);
  if (streamableMatch) {
    try {
      const res = await fetch(`https://api.streamable.com/videos/${streamableMatch[1]}`);
      if (res.ok) {
        const data = await res.json();
        if (data.title) title = data.title;
        if (data.thumbnail_url) thumbnail = normalizeUrl(data.thumbnail_url);
        const mp4 = data.files?.mp4?.url || data.files?.["mp4-mobile"]?.url;
        if (mp4) directUrl = normalizeUrl(mp4);
      }
    } catch {}
    return { title, thumbnail, directUrl };
  }

  return { title, thumbnail, directUrl };
}

function clearDurationTimer() {
  if (room.durationTimer) {
    clearTimeout(room.durationTimer);
    room.durationTimer = null;
  }
}

function scheduleAutoAdvance() {
  clearDurationTimer();
  if (!room.current || !room.isPlaying || !room.current.duration) return;
  const remainingSec = Math.max(1, room.current.duration - getLiveTime() + 1.5);
  const currentId = room.current.id;
  room.durationTimer = setTimeout(() => {
    if (room.current && room.current.id === currentId && room.isPlaying) {
      playNext(false);
    }
  }, remainingSec * 1000);
}

function emitNotice(msg) {
  if (msg) io.to(room.id).emit("room_notice", msg);
}

async function addItemToRoom(rawInput, requestedBy) {
  const url = extractUrl(rawInput);
  if (!url) return null;
  if (!room.isOpen) { emitNotice("🔒 Playlist is closed"); return null; }
  if (!isSupportedUrl(url, room.settings)) { emitNotice("❌ Unsupported link"); return null; }
  if (room.settings.maxPlaylistSize > 0 && room.playlist.length >= room.settings.maxPlaylistSize) {
    emitNotice("🚫 Playlist is full");
    return null;
  }

  if (requestedBy !== "Host" && room.settings.maxPerUser > 0) {
    const userCount = room.playlist.filter((i) => i.requestedBy.toLowerCase() === requestedBy.toLowerCase()).length;
    if (userCount >= room.settings.maxPerUser) {
      emitNotice(`⚠ ${requestedBy}: Max ${room.settings.maxPerUser} videos in queue per person`);
      return null;
    }
  }

  const mediaKey = getMediaKey(url);
  const dupReason = getDuplicateReason(mediaKey);
  if (dupReason) {
    emitNotice(dupReason);
    return null;
  }

  if (requestedBy !== "Host" && room.settings.maxSkipsPerUser > 0) {
    const userSkips = room.skippedCounts.get(requestedBy.toLowerCase()) || 0;
    if (userSkips >= room.settings.maxSkipsPerUser) return null;
  }

  const meta = await fetchMediaMetadata(url);
  if (getDuplicateReason(mediaKey)) return null;

  const item = {
    id: crypto.randomUUID(),
    url,
    directUrl: meta.directUrl,
    mediaKey,
    title: meta.title,
    thumbnail: meta.thumbnail,
    requestedBy,
    duration: 0,
    addedAt: Date.now(),
  };

  room.recentMedia.set(mediaKey, Date.now());

  if (!room.current) {
    room.current = item;
    room.isPlaying = true;
    room.currentTime = 0;
    room.updatedAt = Date.now();
    room.startedAt = Date.now();
    room.skipVotes.clear();
    room.endedVotes.clear();
    room.reportedDurations.clear();
    clearDurationTimer();
  } else {
    room.playlist.push(item);
  }
  io.to(room.id).emit("room_state", serializeRoom());
  return item;
}

function playNext(wasSkipped = false) {
  clearDurationTimer();
  if (room.current) {
    if (wasSkipped && room.current.requestedBy && room.current.requestedBy !== "Host") {
      const key = room.current.requestedBy.toLowerCase();
      room.skippedCounts.set(key, (room.skippedCounts.get(key) || 0) + 1);
    }
    room.recentMedia.set(room.current.mediaKey, Date.now());
    room.history.unshift(room.current);
  }
  room.skipVotes.clear();
  room.endedVotes.clear();
  room.reportedDurations.clear();
  room.currentTime = 0;
  room.updatedAt = Date.now();
  room.startedAt = Date.now();
  if (room.playlist.length > 0 && room.autoplay) {
    room.current = room.playlist.shift();
    room.isPlaying = true;
  } else {
    room.current = null;
    room.isPlaying = false;
  }
  io.to(room.id).emit("room_state", serializeRoom());
}

function playPrev() {
  if (room.history.length === 0) return;
  clearDurationTimer();
  if (room.current) room.playlist.unshift(room.current);
  room.current = room.history.shift();
  room.skipVotes.clear();
  room.endedVotes.clear();
  room.reportedDurations.clear();
  room.currentTime = 0;
  room.updatedAt = Date.now();
  room.startedAt = Date.now();
  room.isPlaying = true;
  io.to(room.id).emit("room_state", serializeRoom());
}

async function connectTwitchChannel(channelName) {
  if (room.tmiClient) {
    await room.tmiClient.disconnect().catch(() => {});
    room.tmiClient = null;
  }
  const cleanChannel = channelName.replace(/^#/, "").trim().toLowerCase();
  if (!cleanChannel) {
    room.channel = "";
    room.connected = false;
    io.to(room.id).emit("room_state", serializeRoom());
    return;
  }

  const client = new tmi.Client({ channels: [cleanChannel] });
  room.tmiClient = client;
  room.channel = cleanChannel;

  client.on("connected", () => {
    room.connected = true;
    io.to(room.id).emit("room_state", serializeRoom());
  });
  client.on("disconnected", () => {
    room.connected = false;
    io.to(room.id).emit("room_state", serializeRoom());
  });
  client.on("message", (channel, tags, message) => {
    const text = message.trim();
    const parts = text.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg = (parts[1] || "").toLowerCase();
    const user = tags["display-name"] || tags.username || "Viewer";

    const req1 = room.settings.reqCmd1.trim().toLowerCase();
    const req2 = room.settings.reqCmd2.trim().toLowerCase();
    if ((req1 && cmd === req1) || (req2 && cmd === req2)) {
      addItemToRoom(text, user);
      return;
    }

    if (cmd === "!remove" || cmd === "!cancel") {
      const userLower = user.toLowerCase();
      if (arg === "all") {
        const before = room.playlist.length;
        room.playlist = room.playlist.filter((i) => i.requestedBy.toLowerCase() !== userLower);
        if (room.playlist.length !== before) {
          io.to(room.id).emit("room_state", serializeRoom());
        }
      } else if (/^#?\d+$/.test(arg)) {
        const pos = parseInt(arg.replace("#", ""), 10) - 1;
        if (pos >= 0 && pos < room.playlist.length && room.playlist[pos].requestedBy.toLowerCase() === userLower) {
          room.playlist.splice(pos, 1);
          io.to(room.id).emit("room_state", serializeRoom());
        }
      } else {
        const idx = [...room.playlist].reverse().findIndex((i) => i.requestedBy.toLowerCase() === userLower);
        if (idx !== -1) {
          const realIdx = room.playlist.length - 1 - idx;
          room.playlist.splice(realIdx, 1);
          io.to(room.id).emit("room_state", serializeRoom());
        }
      }
      return;
    }

    if (room.settings.anyLinkInChat && extractUrl(text)) {
      addItemToRoom(text, user);
      return;
    }

    const skip1 = room.settings.skipCmd1.trim().toLowerCase();
    const skip2 = room.settings.skipCmd2.trim().toLowerCase();
    if (
      room.settings.allowVoteSkip &&
      room.current &&
      ((skip1 && cmd === skip1) || (skip2 && cmd === skip2) || cmd === "!vs")
    ) {
      const lockSec = Number(room.settings.skipLockSeconds) || 0;
      const elapsedSec = (Date.now() - room.startedAt) / 1000;
      if (lockSec > 0 && elapsedSec < lockSec) {
        const left = Math.ceil(lockSec - elapsedSec);
        emitNotice(`🔒 Skips unlock in ${left}s`);
        return;
      }
      room.skipVotes.add("twitch:" + user.toLowerCase());
      if (room.skipVotes.size >= getSkipThreshold()) playNext(true);
      else io.to(room.id).emit("room_state", serializeRoom());
    }
  });

  await client.connect().catch(() => {
    room.connected = false;
    io.to(room.id).emit("room_state", serializeRoom());
  });
}

io.on("connection", (socket) => {
  socket.on("join_room", ({ hostToken }) => {
    socket.join(room.id);
    const isHost = Boolean(HOST_KEY && hostToken && hostToken === HOST_KEY);
    const state = serializeRoom();
    socket.emit("joined", { isHost, state });
    socket.to(room.id).emit("room_state", state);
  });

  socket.on("disconnecting", () => {
    if (socket.rooms.has(room.id)) {
      setTimeout(() => io.to(room.id).emit("room_state", serializeRoom()), 50);
    }
  });

  socket.on("report_duration", ({ itemId, duration }) => {
    if (!room.current || room.current.id !== itemId) return;
    const d = Number(duration);
    if (!Number.isFinite(d) || d <= 0 || d > 43200) return;

    room.reportedDurations.set(socket.id, d);
    const vals = [...room.reportedDurations.values()].sort((a, b) => a - b);
    const medianDur = vals[Math.floor(vals.length / 2)];
    room.current.duration = medianDur;

    const maxDurSec = (Number(room.settings.maxDurationMinutes) || 0) * 60;
    if (maxDurSec > 0 && medianDur > maxDurSec && room.current.requestedBy !== "Host") {
      emitNotice(`⏱ Skipped: Video is over ${room.settings.maxDurationMinutes}m limit`);
      playNext(false);
      return;
    }

    scheduleAutoAdvance();
  });

  socket.on("media_ended", ({ itemId }) => {
    if (!room.current || room.current.id !== itemId) return;
    room.endedVotes.add(socket.id);
    const durationReady = room.current.duration > 0 && getLiveTime() >= room.current.duration - 4;
    const needed = Math.max(1, Math.ceil(getRoomPopulation() * 0.5));
    if (durationReady || room.endedVotes.size >= needed) {
      playNext(false);
    }
  });

  socket.on("vote_skip", () => {
    if (!room.current || !room.settings.allowVoteSkip || !room.settings.showVoteSkipBtn) return;
    const lockSec = Number(room.settings.skipLockSeconds) || 0;
    const elapsedSec = (Date.now() - room.startedAt) / 1000;
    if (lockSec > 0 && elapsedSec < lockSec) {
      const left = Math.ceil(lockSec - elapsedSec);
      emitNotice(`🔒 Skips unlock in ${left}s`);
      return;
    }
    room.skipVotes.add("web:" + socket.id);
    if (room.skipVotes.size >= getSkipThreshold()) playNext(true);
    else io.to(room.id).emit("room_state", serializeRoom());
  });

  socket.on("sync_playback", ({ hostToken, isPlaying, currentTime }) => {
    if (!HOST_KEY || hostToken !== HOST_KEY || !room.current) return;
    room.isPlaying = Boolean(isPlaying);
    room.currentTime = Number(currentTime) || 0;
    room.updatedAt = Date.now();
    if (room.isPlaying) scheduleAutoAdvance();
    else clearDurationTimer();
    socket.to(room.id).emit("playback_sync", {
      isPlaying: room.isPlaying,
      currentTime: room.currentTime,
    });
  });

  socket.on("host_action", async ({ hostToken, action, payload }) => {
    if (!HOST_KEY || hostToken !== HOST_KEY) return;
    if (action === "connect_channel") await connectTwitchChannel(payload.channel);
    if (action === "add_link") await addItemToRoom(payload.url, "Host");
    if (action === "skip_next") playNext(!payload?.natural);
    if (action === "play_prev") playPrev();
    if (action === "remove_item") {
      room.playlist = room.playlist.filter((i) => i.id !== payload.id);
      io.to(room.id).emit("room_state", serializeRoom());
    }
    if (action === "move_item") {
      const idx = room.playlist.findIndex((i) => i.id === payload.id);
      const target = idx + Number(payload.dir);
      if (idx !== -1 && target >= 0 && target < room.playlist.length) {
        const temp = room.playlist[idx];
        room.playlist[idx] = room.playlist[target];
        room.playlist[target] = temp;
        io.to(room.id).emit("room_state", serializeRoom());
      }
    }
    if (action === "play_from_history") {
      const idx = room.history.findIndex((i) => i.id === payload.id);
      if (idx !== -1) {
        clearDurationTimer();
        const [picked] = room.history.splice(idx, 1);
        if (room.current) room.playlist.unshift(room.current);
        room.current = { ...picked, id: crypto.randomUUID(), addedAt: Date.now(), duration: 0 };
        room.isPlaying = true;
        room.currentTime = 0;
        room.updatedAt = Date.now();
        room.startedAt = Date.now();
        room.skipVotes.clear();
        room.endedVotes.clear();
        room.reportedDurations.clear();
        io.to(room.id).emit("room_state", serializeRoom());
      }
    }
    if (action === "clear_playlist") { room.playlist = []; io.to(room.id).emit("room_state", serializeRoom()); }
    if (action === "toggle_open") { room.isOpen = !room.isOpen; io.to(room.id).emit("room_state", serializeRoom()); }
    if (action === "toggle_autoplay") { room.autoplay = !room.autoplay; io.to(room.id).emit("room_state", serializeRoom()); }
    if (action === "update_settings") { room.settings = { ...room.settings, ...payload }; io.to(room.id).emit("room_state", serializeRoom()); }
  });
});

connectTwitchChannel(DEFAULT_CHANNEL);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("Running on port " + PORT));