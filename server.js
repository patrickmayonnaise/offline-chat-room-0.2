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
    settings: {
      platforms: {
        streamable: true, tiktok: false, vimeo: false,
        twitchClips: false, twitchLive: false, twitchVods: false,
        youtubeLive: true, youtubeShorts: true, youtubeVideos: true,
        directAudio: true, directVideo: true,
      },
      maxPlaylistDuration: 0, maxItemLength: 10, maxPlaylistSize: 0,
      reqCmd1: "!request", reqCmd2: "!r", anyLinkInChat: false,
      allowVoteSkip: true, skipCmd1: "!voteskip", skipCmd2: "!vs", skipAfterVotes: 7,
    },
    tmiClient: null,
  };
}

function getLiveTime(room) {
  if (!room.current) return 0;
  if (!room.isPlaying) return room.currentTime;
  return room.currentTime + (Date.now() - room.updatedAt) / 1000;
}

function serializeRoom(room) {
  return {
    id: room.id, channel: room.channel, connected: room.connected,
    isOpen: room.isOpen, autoplay: room.autoplay, playlist: room.playlist,
    history: room.history, current: room.current, isPlaying: room.isPlaying,
    currentTime: getLiveTime(room),
    skipVotesCount: room.skipVotes.size, settings: room.settings,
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
  if (host === "clips.twitch.tv" || (host === "twitch.tv" && path.includes("/clip/"))) return p.twitchClips;
  if (host === "twitch.tv" && path.startsWith("/videos/")) return p.twitchVods;
  if (host === "twitch.tv" && path.length > 1) return p.twitchLive;
  if (host === "vimeo.com") return p.vimeo;
  if (host === "streamable.com") return p.streamable;
  if (host === "tiktok.com") return p.tiktok;
  if (/\.(mp4|webm|ogg)$/i.test(path)) return p.directVideo;
  if (/\.(mp3|wav|m4a)$/i.test(path)) return p.directAudio;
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

  let oembed = "";
  if (/vimeo\.com/i.test(url)) oembed = `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(url)}`;
  else if (/tiktok\.com/i.test(url)) oembed = `https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`;

  if (oembed) {
    try {
      const res = await fetch(oembed);
      if (res.ok) {
        const data = await res.json();
        if (data.title) title = data.title;
        if (data.thumbnail_url) thumbnail = normalizeUrl(data.thumbnail_url);
      }
    } catch {}
  }
  return { title, thumbnail, directUrl };
}

async function addItemToRoom(room, rawInput, requestedBy) {
  const url = extractUrl(rawInput);
  if (!url || !room.isOpen || !isSupportedUrl(url, room.settings)) return;
  if (room.settings.maxPlaylistSize > 0 && room.playlist.length >= room.settings.maxPlaylistSize) return;

  const meta = await fetchMediaMetadata(url);
  const item = {
    id: crypto.randomUUID(),
    url,
    directUrl: meta.directUrl,
    title: meta.title,
    thumbnail: meta.thumbnail,
    requestedBy,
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
}

function playNext(room) {
  if (room.current) room.history.unshift(room.current);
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
    const user = tags["display-name"] || tags.username || "Viewer";

    const req1 = room.settings.reqCmd1.trim().toLowerCase();
    const req2 = room.settings.reqCmd2.trim().toLowerCase();
    if ((req1 && cmd === req1) || (req2 && cmd === req2)) {
      addItemToRoom(room, text, user);
      return;
    }
    if (room.settings.anyLinkInChat && extractUrl(text)) {
      addItemToRoom(room, text, user);
      return;
    }

    const skip1 = room.settings.skipCmd1.trim().toLowerCase();
    const skip2 = room.settings.skipCmd2.trim().toLowerCase();
    if (room.settings.allowVoteSkip && room.current && ((skip1 && cmd === skip1) || (skip2 && cmd === skip2))) {
      room.skipVotes.add(user.toLowerCase());
      if (room.skipVotes.size >= room.settings.skipAfterVotes) playNext(room);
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
    socket.emit("joined", { isHost: Boolean(hostToken && hostToken === room.hostToken), state: serializeRoom(room) });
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
    if (action === "skip_next") playNext(room);
    if (action === "clear_playlist") { room.playlist = []; io.to(room.id).emit("room_state", serializeRoom(room)); }
    if (action === "toggle_open") { room.isOpen = !room.isOpen; io.to(room.id).emit("room_state", serializeRoom(room)); }
    if (action === "toggle_autoplay") { room.autoplay = !room.autoplay; io.to(room.id).emit("room_state", serializeRoom(room)); }
    if (action === "update_settings") { room.settings = { ...room.settings, ...payload }; io.to(room.id).emit("room_state", serializeRoom(room)); }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("Running on port " + PORT));