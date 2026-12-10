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

const rooms = new Map();

function createDefaultRoom(roomId, hostToken) {
  return {
    id: roomId, hostToken, channel: "", connected: false, isOpen: true, autoplay: true,
    playlist: [], history: [], current: null, isPlaying: false,
    currentTime: 0, updatedAt: Date.now(), skipVotes: new Set(),
    skippedCounts: new Map(),
    settings: {
      platforms: {
        streamable: true,
        youtubeLive: true, youtubeShorts: true, youtubeVideos: true,
        directAudio: true, directVideo: true,
      },
      maxPlaylistSize: 0,
      maxSkipsPerUser: 0,
      reqCmd1: "!request", reqCmd2: "!r", anyLinkInChat: false,
      allowVoteSkip: true, showVoteSkipBtn: false,
      skipCmd1: "!voteskip", skipCmd2: "!s",
      skipAfterVotes: 7, skipVotePercent: 50,
    },
    tmiClient: null,
  };
}

function getRoomPopulation(roomId) {
  return io.sockets.adapter.rooms.get(roomId)?.size || 1;
}

function getSkipThreshold(room) {
  const pct = Number(room.settings.skipVotePercent) || 0;
  if (pct > 0) {
    return Math.max(1, Math.ceil(getRoomPopulation(room.id) * (pct / 100)));
  }
  return Math.max(1, Number(room.settings.skipAfterVotes) || 1);
}

function getLiveTime(room) {
  if (!room.current) return 0;
  if (!room.isPlaying) return room.currentTime;
  return room.currentTime + (Date.now() - room.updatedAt) / 1000;
}

function stripPrivateFields(item) {
  if (!item) return null;
  const { clientToken, ...publicItem } = item;
  return publicItem;
}

function serializeRoom(room) {
  return {
    id: room.id, channel: room.channel, connected: room.connected,
    isOpen: room.isOpen, autoplay: room.autoplay,
    playlist: room.playlist.map(stripPrivateFields),
    history: room.history.map(stripPrivateFields),
    current: stripPrivateFields(room.current),
    isPlaying: room.isPlaying,
    currentTime: getLiveTime(room),
    skipVotesCount: room.skipVotes.size,
    skipThreshold: getSkipThreshold(room),
    viewerCount: getRoomPopulation(room.id),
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
  if (/\.(mp4|webm|ogg)\$/i.test(path)) return p.directVideo;
  if (/\.(mp3|wav|m4a)\$/i.test(path)) return p.directAudio;
  return false;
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

async function addItemToRoom(room, rawInput, requestedBy, clientToken = "") {
  const url = extractUrl(rawInput);
  if (!url || !room.isOpen || !isSupportedUrl(url, room.settings)) return null;
  if (room.settings.maxPlaylistSize > 0 && room.playlist.length >= room.settings.maxPlaylistSize) return null;

  if (requestedBy !== "Host" && room.settings.maxSkipsPerUser > 0) {
    const userSkips = room.skippedCounts.get(requestedBy.toLowerCase()) || 0;
    if (userSkips >= room.settings.maxSkipsPerUser) return null;
  }

  const meta = await fetchMediaMetadata(url);
  const item = {
    id: crypto.randomUUID(),
    url,
    directUrl: meta.directUrl,
    title: meta.title,
    thumbnail: meta.thumbnail,
    requestedBy,
    clientToken,
    addedAt: Date.now(),
  };

  if (!room.current) {
    room.current = item;
    room.isPlaying = true;
    room.currentTime = 0;
    room.updatedAt = Date.now();
    room.skipVotes.clear();
  } else {
    room.playlist.push(item);
  }
  io.to(room.id).emit("room_state", serializeRoom(room));
  return item;
}

function playNext(room, wasSkipped = false) {
  if (room.current) {
    if (wasSkipped && room.current.requestedBy && room.current.requestedBy !== "Host") {
      const key = room.current.requestedBy.toLowerCase();
      room.skippedCounts.set(key, (room.skippedCounts.get(key) || 0) + 1);
    }
    room.history.unshift(room.current);
  }
  room.skipVotes.clear();
  room.currentTime = 0;
  room.updatedAt = Date.now();
  if (room.playlist.length > 0 && room.autoplay) {
    room.current = room.playlist.shift();
    room.isPlaying = true;
  } else {
    room.current = null;
    room.isPlaying = false;
  }
  io.to(room.id).emit("room_state", serializeRoom(room));
}

function playPrev(room) {
  if (room.history.length === 0) return;
  if (room.current) room.playlist.unshift(room.current);
  room.current = room.history.shift();
  room.skipVotes.clear();
  room.currentTime = 0;
  room.updatedAt = Date.now();
  room.isPlaying = true;
  io.to(room.id).emit("room_state", serializeRoom(room));
}

async function connectTwitchChannel(room, channelName) {
  if (room.tmiClient) {
    await room.tmiClient.disconnect().catch(() => {});
    room.tmiClient = null;
  }
  const cleanChannel = channelName.replace(/^#/, "").trim().toLowerCase();
  if (!cleanChannel) {
    room.channel = "";
    room.connected = false;
    io.to(room.id).emit("room_state", serializeRoom(room));
    return;
  }

  const client = new tmi.Client({ channels: [cleanChannel] });
  room.tmiClient = client;
  room.channel = cleanChannel;

  client.on("connected", () => {
    room.connected = true;
    io.to(room.id).emit("room_state", serializeRoom(room));
  });
  client.on("disconnected", () => {
    room.connected = false;
    io.to(room.id).emit("room_state", serializeRoom(room));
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
      addItemToRoom(room, text, user);
      return;
    }

    if (cmd === "!remove" || cmd === "!cancel") {
      const userLower = user.toLowerCase();
      if (arg === "all") {
        const before = room.playlist.length;
        room.playlist = room.playlist.filter((i) => i.requestedBy.toLowerCase() !== userLower);
        if (room.playlist.length !== before) {
          io.to(room.id).emit("room_state", serializeRoom(room));
        }
      } else if (/^#?\d+\$/.test(arg)) {
        const pos = parseInt(arg.replace("#", ""), 10) - 1;
        if (pos >= 0 && pos < room.playlist.length && room.playlist[pos].requestedBy.toLowerCase() === userLower) {
          room.playlist.splice(pos, 1);
          io.to(room.id).emit("room_state", serializeRoom(room));
        }
      } else {
        const idx = [...room.playlist].reverse().findIndex((i) => i.requestedBy.toLowerCase() === userLower);
        if (idx !== -1) {
          const realIdx = room.playlist.length - 1 - idx;
          room.playlist.splice(realIdx, 1);
          io.to(room.id).emit("room_state", serializeRoom(room));
        }
      }
      return;
    }

    if (room.settings.anyLinkInChat && extractUrl(text)) {
      addItemToRoom(room, text, user);
      return;
    }

    const skip1 = room.settings.skipCmd1.trim().toLowerCase();
    const skip2 = room.settings.skipCmd2.trim().toLowerCase();
    if (
      room.settings.allowVoteSkip &&
      room.current &&
      ((skip1 && cmd === skip1) || (skip2 && cmd === skip2) || cmd === "!vs")
    ) {
      room.skipVotes.add("twitch:" + user.toLowerCase());
      if (room.skipVotes.size >= getSkipThreshold(room)) playNext(room, true);
      else io.to(room.id).emit("room_state", serializeRoom(room));
    }
  });

  await client.connect().catch(() => {
    room.connected = false;
    io.to(room.id).emit("room_state", serializeRoom(room));
  });
}

app.post("/api/create-room", (req, res) => {
  const sanitized = (req.body?.customName || "").trim().toLowerCase().replace(/[^a-z0-9-_]/g, "");
  const roomId = sanitized && !rooms.has(sanitized) ? sanitized : crypto.randomBytes(3).toString("hex");
  const hostToken = crypto.randomBytes(16).toString("hex");
  rooms.set(roomId, createDefaultRoom(roomId, hostToken));
  res.json({ roomId, hostToken });
});

io.on("connection", (socket) => {
  socket.on("join_room", ({ roomId, hostToken }) => {
    const room = rooms.get(roomId);
    if (!room) return socket.emit("error_msg", "Room not found or expired.");
    socket.join(roomId);
    const state = serializeRoom(room);
    socket.emit("joined", { isHost: Boolean(hostToken && hostToken === room.hostToken), state });
    socket.to(roomId).emit("room_state", state);
  });

  socket.on("disconnecting", () => {
    for (const roomId of socket.rooms) {
      if (roomId === socket.id) continue;
      const room = rooms.get(roomId);
      if (room) {
        setTimeout(() => io.to(roomId).emit("room_state", serializeRoom(room)), 50);
      }
    }
  });

  socket.on("viewer_add_link", async ({ roomId, url, clientToken }, cb) => {
    const room = rooms.get(roomId);
    if (!room || !room.isOpen) return cb && cb({ ok: false });
    const item = await addItemToRoom(room, url, "Viewer", String(clientToken || ""));
    if (cb) cb(item ? { ok: true, id: item.id } : { ok: false });
  });

  socket.on("remove_own_item", ({ roomId, id, clientToken }) => {
    const room = rooms.get(roomId);
    if (!room || !clientToken) return;
    const before = room.playlist.length;
    room.playlist = room.playlist.filter((i) => !(i.id === id && i.clientToken && i.clientToken === clientToken));
    if (room.playlist.length !== before) {
      io.to(room.id).emit("room_state", serializeRoom(room));
    }
  });

  socket.on("vote_skip", ({ roomId }) => {
    const room = rooms.get(roomId);
    if (!room || !room.current || !room.settings.allowVoteSkip || !room.settings.showVoteSkipBtn) return;
    room.skipVotes.add("web:" + socket.id);
    if (room.skipVotes.size >= getSkipThreshold(room)) playNext(room, true);
    else io.to(room.id).emit("room_state", serializeRoom(room));
  });

  socket.on("sync_playback", ({ roomId, hostToken, isPlaying, currentTime }) => {
    const room = rooms.get(roomId);
    if (!room || room.hostToken !== hostToken || !room.current) return;
    room.isPlaying = Boolean(isPlaying);
    room.currentTime = Number(currentTime) || 0;
    room.updatedAt = Date.now();
    socket.to(room.id).emit("playback_sync", {
      isPlaying: room.isPlaying,
      currentTime: room.currentTime,
    });
  });

  socket.on("host_action", async ({ roomId, hostToken, action, payload }) => {
    const room = rooms.get(roomId);
    if (!room || room.hostToken !== hostToken) return;
    if (action === "connect_channel") await connectTwitchChannel(room, payload.channel);
    if (action === "add_link") await addItemToRoom(room, payload.url, "Host");
    if (action === "skip_next") playNext(room, !payload?.natural);
    if (action === "play_prev") playPrev(room);
    if (action === "remove_item") {
      room.playlist = room.playlist.filter((i) => i.id !== payload.id);
      io.to(room.id).emit("room_state", serializeRoom(room));
    }
    if (action === "move_item") {
      const idx = room.playlist.findIndex((i) => i.id === payload.id);
      const target = idx + Number(payload.dir);
      if (idx !== -1 && target >= 0 && target < room.playlist.length) {
        const temp = room.playlist[idx];
        room.playlist[idx] = room.playlist[target];
        room.playlist[target] = temp;
        io.to(room.id).emit("room_state", serializeRoom(room));
      }
    }
    if (action === "play_from_history") {
      const idx = room.history.findIndex((i) => i.id === payload.id);
      if (idx !== -1) {
        const [picked] = room.history.splice(idx, 1);
        if (room.current) room.playlist.unshift(room.current);
        room.current = { ...picked, id: crypto.randomUUID(), addedAt: Date.now() };
        room.isPlaying = true;
        room.currentTime = 0;
        room.updatedAt = Date.now();
        room.skipVotes.clear();
        io.to(room.id).emit("room_state", serializeRoom(room));
      }
    }
    if (action === "clear_playlist") { room.playlist = []; io.to(room.id).emit("room_state", serializeRoom(room)); }
    if (action === "toggle_open") { room.isOpen = !room.isOpen; io.to(room.id).emit("room_state", serializeRoom(room)); }
    if (action === "toggle_autoplay") { room.autoplay = !room.autoplay; io.to(room.id).emit("room_state", serializeRoom(room)); }
    if (action === "update_settings") { room.settings = { ...room.settings, ...payload }; io.to(room.id).emit("room_state", serializeRoom(room)); }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("Running on port " + PORT));