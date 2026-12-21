import { readFileSync } from "node:fs";
import nodeDataChannel from "node-datachannel";
import protobuf from "protobufjs";
import { cameraFormat, startCamera } from "./camera.ts";
import { errorMessage, log } from "./log.ts";

// A huddle's audio runs on an Amazon Chime meeting. Slack only lists someone
// as a participant once their audio is connected, so the bot joins it: Chime
// signaling over a WebSocket, then a relay-only WebRTC peer. It sends no
// sound, only RTCP sender reports so the stream looks alive.
// The protocol is SignalingProtocol.proto from amazon-chime-sdk-js v3.31.0.

const Frame = protobuf
  .parse(readFileSync(new URL("./SignalingProtocol.proto", import.meta.url), "utf8"), {
    keepCase: true,
  })
  .root.lookupType("SdkSignalFrame");
const frameTypes = (Frame.lookupEnum("Type") as protobuf.Enum).values;

type SignalFrame = {
  type: string;
  error?: { status?: number; description?: string };
  joinack?: { turn_credentials?: TurnCredentials };
  suback?: { sdp_answer?: string; duplex?: string };
  audio_status?: { audio_status?: number };
  ping_pong?: { type?: string; ping_id?: number };
};

type TurnCredentials = { username: string; password: string; uris?: string[] };

export type ChimeMeeting = { MediaPlacement: { SignalingUrl: string; AudioHostUrl: string } };
export type ChimeAttendee = { AttendeeId: string; JoinToken: string };

/**
 * Audio statuses after which Chime will not take this attendee back, so
 * reconnecting with the same join token is pointless.
 */
const finalAudioStatus: Record<number, string> = {
  301: "joined from another device",
  302: "audio disconnected",
  403: "rejected",
  409: "at capacity",
  410: "meeting ended",
  411: "removed",
};

/** How the connection ended. `final` means the meeting will not take this attendee back. */
export type MediaEnd = { reason: string; final: boolean; meetingEnded: boolean };

function encode(type: string, body: Record<string, unknown> = {}) {
  const frame = Frame.encode(
    Frame.fromObject({ timestamp_ms: Date.now(), type: frameTypes[type], ...body }),
  ).finish();
  // Every signaling message is a type byte, then the protobuf frame.
  const out = new Uint8Array(frame.length + 1);
  out[0] = 0x05;
  out.set(frame, 1);
  return out;
}

function decode(data: ArrayBuffer): SignalFrame {
  return Frame.toObject(Frame.decode(new Uint8Array(data).subarray(1)), {
    enums: String,
    longs: Number,
    bytes: String,
  }) as SignalFrame;
}

function iceServers(turn: TurnCredentials) {
  return (turn.uris ?? []).flatMap((uri) => {
    const match = uri.match(/^(turns?):([^:?]+):(\d+)(?:\?transport=(\w+))?/);
    if (!match) return [];
    const [, scheme, hostname, port, transport] = match;
    const relayType =
      scheme === "turns" ? "TurnTls" : transport === "tcp" ? "TurnTcp" : "TurnUdp";
    return [
      {
        hostname: hostname!,
        port: Number(port),
        username: turn.username,
        password: turn.password,
        relayType: relayType as "TurnTls" | "TurnTcp" | "TurnUdp",
      },
    ];
  });
}

/** An RTCP sender report that says nothing has been sent. */
function senderReport(ssrc: number) {
  const packet = Buffer.alloc(28);
  packet[0] = 0x80;
  packet[1] = 200;
  packet.writeUInt16BE(6, 2);
  packet.writeUInt32BE(ssrc >>> 0, 4);
  const ntp = Date.now() / 1000 + 2_208_988_800;
  packet.writeUInt32BE(Math.floor(ntp) >>> 0, 8);
  packet.writeUInt32BE(Math.floor((ntp % 1) * 2 ** 32) >>> 0, 12);
  return packet;
}

/** Rejects after `ms`; only for racing, so losing the race is not an unhandled rejection. */
function timeout(ms: number, message: string) {
  const promise = Bun.sleep(ms).then(() => {
    throw new Error(message);
  });
  promise.catch(() => {});
  return promise;
}

/**
 * Connects the bot to a huddle's Chime meeting. Resolves once audio is
 * connected; `onEnd` fires once when the connection is over for any reason
 * other than `close()`.
 */
export async function connectMedia(
  meeting: ChimeMeeting,
  attendee: ChimeAttendee,
  onEnd: (end: MediaEnd) => void,
) {
  const url = `${meeting.MediaPlacement.SignalingUrl}?X-Chime-Control-Protocol-Version=3&X-Amzn-Chime-Send-Close-On-Error=1`;
  const socket = new WebSocket(url, ["_aws_wt_session", attendee.JoinToken]);
  socket.binaryType = "arraybuffer";
  const listeners = new Set<(frame: SignalFrame) => void>();
  let peer: InstanceType<typeof nodeDataChannel.PeerConnection> | undefined;
  let lastInboundAt = Date.now();
  let timers: ReturnType<typeof setInterval>[] = [];
  let over = false;
  let ready = false;
  let stopCamera: (() => void) | undefined;
  // Rejects when the connection dies before it is ready, failing the connect.
  const aborted = Promise.withResolvers<never>();
  aborted.promise.catch(() => {});
  const step = <T>(promise: Promise<T>) => Promise.race([promise, aborted.promise]);

  const send = (type: string, body: Record<string, unknown> = {}) => {
    if (socket.readyState !== WebSocket.OPEN) return false;
    socket.send(encode(type, body));
    return true;
  };

  const teardown = () => {
    if (over) return;
    over = true;
    stopCamera?.();
    for (const timer of timers) clearInterval(timer);
    timers = [];
    socket.onclose = null;
    try {
      socket.close();
    } catch {}
    try {
      peer?.close();
    } catch {}
  };

  const end = (reason: string, final = false, meetingEnded = false) => {
    if (over) return;
    teardown();
    if (ready) onEnd({ reason, final, meetingEnded });
    else aborted.reject(new Error(reason));
  };

  const wait = (type: string, ms = 15_000) =>
    new Promise<SignalFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(listener);
        reject(new Error(`Timed out waiting for Chime ${type}`));
      }, ms);
      const listener = (frame: SignalFrame) => {
        const failed = frame.error && frame.type !== "PING_PONG";
        if (frame.type !== type && !failed) return;
        clearTimeout(timer);
        listeners.delete(listener);
        if (frame.type === type) resolve(frame);
        else
          reject(
            new Error(`Chime ${frame.type} error ${frame.error?.status}: ${frame.error?.description ?? ""}`),
          );
      };
      listeners.add(listener);
    });

  socket.onmessage = (message) => {
    lastInboundAt = Date.now();
    let frame: SignalFrame;
    try {
      frame = decode(message.data as ArrayBuffer);
    } catch {
      return; // a newer frame type this proto does not know
    }
    if (frame.type === "PING_PONG" && frame.ping_pong?.type === "PING")
      send("PING_PONG", { ping_pong: { type: 2, ping_id: frame.ping_pong.ping_id } });
    const status = frame.audio_status?.audio_status;
    if (status !== undefined && status !== 200) {
      const final = status in finalAudioStatus;
      end(`Chime audio status ${status} (${finalAudioStatus[status] ?? "lost"})`, final, status === 410);
    }
    for (const listener of listeners) listener(frame);
  };
  socket.onclose = (event) =>
    end(`Chime signaling closed ${event.code} ${event.reason}`.trim(), event.code === 4410, event.code === 4410);

  try {
    await step(Promise.race([
      new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("Chime signaling connection failed"));
      }),
      timeout(10_000, "Timed out opening Chime signaling"),
    ]));

    send("JOIN", {
      join: {
        protocol_version: 2,
        flags: 2, // HAS_STREAM_UPDATE
        client_details: {
          app_name: "eternal-huddle",
          app_version: "1",
          device_model: process.platform,
          device_make: process.arch,
          platform_name: "Bun",
          platform_version: Bun.version,
          client_source: "amazon-chime-sdk-js",
          chime_sdk_version: "3.31.0",
        },
        audio_session_id: Math.floor(Math.random() * 2 ** 32),
        wants_compressed_sdp: false,
      },
    });
    const turn = (await step(wait("JOIN_ACK"))).joinack?.turn_credentials;
    if (!turn?.uris?.length) throw new Error("Chime JOIN_ACK carried no TURN servers");
    await step(wait("INDEX", 5_000).catch(() => undefined));

    const { PeerConnection, Audio, Video } = nodeDataChannel;
    peer = new PeerConnection("huddle", {
      iceServers: iceServers(turn),
      iceTransportPolicy: "relay",
    });
    const ssrc = (Math.random() * 2 ** 31) >>> 0;
    const audio = new Audio("0", "SendRecv");
    audio.addOpusCodec(111, "minptime=10;useinbandfec=1");
    audio.addSSRC(ssrc, "eternal-huddle", "eternal-huddle", "audio");
    // Chime will not set up a session without a video line, even an idle one.
    const videoSsrc = ssrc + 1;
    const audioTrack = peer.addTrack(audio);
    const tracks = [audioTrack];
    function addVideo(enabled: boolean) {
      const video = new Video("1", enabled ? "SendRecv" : "Inactive");
      video.addH264Codec(102, "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f");
      if (enabled) video.addSSRC(videoSsrc, "eternal-huddle", "eternal-huddle", "video");
      const track = peer!.addTrack(video);
      // node-datachannel closes native tracks when their wrappers are collected.
      tracks.push(track);
      return track;
    }
    addVideo(false);

    const gathered = new Promise<void>((resolve) =>
      peer!.onGatheringStateChange((state) => state === "complete" && resolve()),
    );
    const connected = new Promise<void>((resolve) => {
      audioTrack.onOpen(resolve);
      peer!.onStateChange((state) => {
        if (state === "connected") resolve();
        if (state === "failed" || state === "closed") end(`peer ${state}`);
      });
    });
    peer.onIceStateChange((state) => {
      if (state === "failed" || state === "closed") end(`ICE ${state}`);
    });

    peer.setLocalDescription();
    // Chime takes the whole offer at once; there is no trickle ICE.
    await step(Promise.race([gathered, Bun.sleep(10_000)]));
    const offer = peer.localDescription()?.sdp ?? "";
    if (!/typ relay/.test(offer)) throw new Error("No TURN relay candidate; Chime media is unreachable");

    async function subscribe(sdp: string, video: boolean) {
      const { width, height, fps, maxKbps } = cameraFormat;
      const audioStream = {
        media_type: 1, track_label: "AmazonChimeExpressAudio", stream_id: 1, group_id: 1,
        framerate: 15, max_bitrate_kbps: 600, avg_bitrate_bps: 400_000, attendee_id: attendee.AttendeeId,
      };
      const cameraStream = {
        media_type: 2, track_label: "AmazonChimeExpressVideo", stream_id: 2, group_id: 2,
        framerate: fps, max_bitrate_kbps: maxKbps, attendee_id: attendee.AttendeeId, width, height,
      };
      if (!send("SUBSCRIBE", {
        sub: {
          duplex: video ? 3 : 1,
          send_streams: video ? [audioStream, cameraStream] : [audioStream],
          receive_stream_ids: [0],
          sdp_offer: sdp.replace(/^o=\S+/m, "o=mozilla-chrome"),
          audio_host: meeting.MediaPlacement.AudioHostUrl,
          audio_checkin: false,
          audio_muted: false,
        },
      })) throw new Error("Chime signaling closed");
      const ack = (await step(wait("SUBSCRIBE_ACK"))).suback;
      if (over || !ack?.sdp_answer) throw new Error("Chime refused SUBSCRIBE");
      const answer = ack.sdp_answer.split("\r\n").filter((line) => !/typ srflx/.test(line)).join("\r\n");
      peer!.setRemoteDescription(answer, "answer");
      const videoAnswer = answer.split(/(?=^m=)/m).find((section) => section.startsWith("m=video"));
      const payload = videoAnswer?.match(/a=rtpmap:(\d+) H264\/90000/i)?.[1];
      if (video && (ack.duplex === "RX" || !payload || /^(m=video 0 |a=inactive|a=sendonly)/m.test(videoAnswer!)))
        throw new Error("Chime declined camera video");
      return Number(payload);
    }
    await subscribe(offer, false);
    await step(Promise.race([connected, timeout(15_000, "Chime media did not connect within 15s")]));
    if (over) throw new Error("Chime connection ended while connecting");
    ready = true;

    // As in HuddleFM, replace the video description under the same MID and
    // re-subscribe without disturbing the silent audio connection.
    let videoRtp: { payload: number; config: InstanceType<typeof nodeDataChannel.RtpPacketizationConfig> } | undefined;
    const changeVideo = async (enabled: boolean) => {
      const track = addVideo(enabled);
      const local = new Promise<string>((resolve) => {
        peer!.onLocalDescription((sdp, type) => {
          if (type === "offer") resolve(peer!.localDescription()?.sdp ?? sdp);
        });
        peer!.setLocalDescription();
      });
      const sdp = await Promise.race([local, timeout(5_000, "Timed out creating camera offer")]);
      if (over || leaving) return;
      const payload = await subscribe(sdp, enabled);
      if (!enabled || over || leaving) return;
      // Preserve the sequence number for this SSRC across off/on cycles.
      if (videoRtp?.payload !== payload) {
        videoRtp = { payload, config: new nodeDataChannel.RtpPacketizationConfig(videoSsrc, "eternal-huddle", payload, 90_000) };
      }
      const rtp = videoRtp.config;
      const packetizer = new nodeDataChannel.H264RtpPacketizer("StartSequence", rtp, 1100);
      packetizer.addToChain(new nodeDataChannel.RtcpSrReporter(rtp));
      packetizer.addToChain(new nodeDataChannel.RtcpNackResponder());
      track.setMediaHandler(packetizer);
      const openedAt = Date.now();
      return (picture: Buffer) => {
        if (!track.isOpen()) {
          if (Date.now() - openedAt > 5_000) throw new Error("Camera track did not open");
          return;
        }
        rtp.timestamp = Math.floor(performance.now() * 90) >>> 0;
        if (!track.sendMessageBinary(picture)) throw new Error("Camera track failed to send");
      };
    };

    let leaving = false;
    let elapsed: (() => number) | undefined;
    let stopFeed: (() => void) | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let changing = false;
    let videoEnabled = false;
    const retryCamera = (error: unknown) => {
      if (over || leaving) return;
      log("camera.failed", { error: errorMessage(error) });
      stopFeed?.();
      stopFeed = undefined;
      clearTimeout(retry);
      retry = setTimeout(() => {
        retry = undefined;
        void syncCamera();
      }, 15_000);
    };
    async function syncCamera() {
      if (changing || over || leaving || retry) return;
      changing = true;
      try {
        while (!over && !leaving && (Boolean(elapsed) !== videoEnabled || (elapsed && !stopFeed))) {
          const enabled = Boolean(elapsed);
          const write = await changeVideo(enabled);
          videoEnabled = enabled;
          if (over || leaving) return;
          if (write && elapsed) stopFeed = startCamera(() => elapsed!(), write, retryCamera);
        }
      } catch (error) {
        try {
          if (!over && peer?.signalingState() === "have-local-offer") peer.setLocalDescription("rollback");
        } catch {}
        retryCamera(error);
      } finally {
        changing = false;
      }
    }
    stopCamera = () => {
      leaving = true;
      clearTimeout(retry);
      stopFeed?.();
    };

    let pingId = 0;
    timers.push(
      setInterval(() => send("PING_PONG", { ping_pong: { type: 1, ping_id: ++pingId } }), 10_000),
      setInterval(() => {
        const silentMs = Date.now() - lastInboundAt;
        if (silentMs > 15_000) return end(`no Chime signaling for ${silentMs}ms`);
        try {
          audioTrack.sendMessageBinary(senderReport(ssrc));
        } catch {}
      }, 1_000),
    );

    return {
      setCamera(timer: (() => number) | undefined) {
        if (leaving || over) return;
        elapsed = timer;
        if (!timer) {
          stopFeed?.();
          stopFeed = undefined;
        }
        void syncCamera();
      },
      /** Leaves the meeting properly, so Slack sees the bot go at once. */
      async leave() {
        if (over) return;
        stopCamera?.();
        if (send("LEAVE", { leave: {} })) await wait("LEAVE_ACK", 3_000).catch(() => {});
        teardown();
      },
      /** Drops the connection without leaving, e.g. on shutdown. */
      close: teardown,
      tracks,
    };
  } catch (error) {
    teardown();
    throw error;
  }
}

export type MediaConnection = Awaited<ReturnType<typeof connectMedia>>;
